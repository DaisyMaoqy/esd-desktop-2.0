/**
 * 离子风机联动状态机（模拟验证版）
 *
 * 状态：OFF / START_PENDING / ON / STOP_PENDING / MANUAL_ON / MANUAL_OFF / FAULT
 * 优先级：MANUAL_OFF > FAULT > MANUAL_ON > auto
 *
 * 自动逻辑：
 *   - 红色预警（level3 或 absVolt > startV）持续 tOnMs → 发“启动”；
 *   - 电压 < stopV 持续 tOffMs → 发“停止”；
 *   - ON 超过 tMaxRunMs → 强制停机并告警；
 *   - 数据源断开超过 tDataTimeoutMs → FAULT，并安全停机。
 *
 * 所有时间来自注入的 now()（默认 Date.now），便于 QA 用假时钟做单元测试。
 * 执行器由 transport 注入（项目里是 fan-transport 的模拟适配器，不碰真实硬件）。
 */
'use strict';

const DEFAULT_RULES = require('./esd-rules.js');

const FAN_STATES = Object.freeze([
  'OFF', 'START_PENDING', 'ON', 'STOP_PENDING', 'MANUAL_ON', 'MANUAL_OFF', 'FAULT'
]);
const MODES = Object.freeze(['auto', 'manual-on', 'manual-off']);
const ON_STATES = Object.freeze(['ON', 'START_PENDING', 'STOP_PENDING', 'MANUAL_ON']);

/** 该状态是否视为“风机应处于开启”。 */
function isOnState(state) { return ON_STATES.indexOf(state) >= 0; }

class FanController {
  /**
   * @param {object} options {rules, config, transport, onStateChange, onEvent, now, setTimeout, clearTimeout}
   */
  constructor(options) {
    const opts = options || {};
    this.rules = opts.rules || DEFAULT_RULES;
    const base = (this.rules && this.rules.DEFAULT_CONFIG) || DEFAULT_RULES.DEFAULT_CONFIG;
    this.config = Object.assign({}, base, opts.config || {});
    this.transport = opts.transport || null;
    this.onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : function () {};
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : function () {};
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this._setTimeoutFn = typeof opts.setTimeout === 'function' ? opts.setTimeout : setTimeout;
    this._clearTimeoutFn = typeof opts.clearTimeout === 'function' ? opts.clearTimeout : clearTimeout;

    // 初始状态：自动模式、待机；数据源未连接（收到首帧或 status 后自动置为连接）。
    this.state = 'OFF';
    this.mode = 'auto';
    this.since = this.now();
    this.reason = '待机，等待数据';
    this.pendingSince = null;
    this.onSince = null;
    this.sourceConnected = false;
    this.disconnectedSince = null;
    this._timer = null;
    this.lastFrame = null;
    this.lastLevel = 0;
    this.lastAbsVolt = 0;
    this.lastCommand = null;
    this.lastEvent = null;
    this.lastTest = null;
    this.alarm = null;
    // 手动指令待重发：手动强开/强关/点动不受数据帧驱动，链路瞬断时软失败后
    // 不能像自动联动那样靠下一帧重试。这里暂存待发指令，由主进程 1Hz 轮询
    // 在链路恢复后调 retryPendingManual() 原样补发，避免「界面强开但指令没发出、
    // 硬件仍停」的矛盾状态。格式：{action, reason, eventType, at}
    this.pendingManual = null;
    this.shutdownDone = false;
  }

  /** 返回配置副本，供界面只读回显。 */
  getConfig() { return Object.assign({}, this.config); }

  /** 返回可序列化（可跨 IPC）的状态快照。 */
  getState() {
    const now = this.now();
    return {
      state: this.state,
      mode: this.mode,
      // 执行器可声明 simulated=false 表示真机；Mock/未注入仍视为模拟。
      simulated: !(this.transport && this.transport.simulated === false),
      reason: this.reason,
      statusLabel: this.statusLabel(),
      since: this.since,
      elapsedMs: Math.max(0, now - this.since),
      pendingMs: this.pendingSince == null ? 0 : Math.max(0, now - this.pendingSince),
      runMs: this.onSince == null ? 0 : Math.max(0, now - this.onSince),
      level: this.lastLevel,
      absVolt: this.lastAbsVolt,
      sourceConnected: this.sourceConnected,
      startV: this.config.startV,
      stopV: this.config.stopV,
      tOnMs: this.config.tOnMs,
      tOffMs: this.config.tOffMs,
      tMaxRunMs: this.config.tMaxRunMs,
      tDataTimeoutMs: this.config.tDataTimeoutMs,
      cmdRetry: this.config.cmdRetry,
      lastCommand: this.lastCommand ? Object.assign({}, this.lastCommand) : null,
      lastEvent: this.lastEvent ? Object.assign({}, this.lastEvent) : null,
      lastTest: this.lastTest ? Object.assign({}, this.lastTest) : null,
      pendingManual: this.pendingManual ? Object.assign({}, this.pendingManual) : null,
      alarm: this.alarm ? Object.assign({}, this.alarm) : null
    };
  }

  /** 中文短标签，供徽标直接显示。 */
  statusLabel() {
    switch (this.state) {
      case 'ON': return '运行中';
      case 'MANUAL_ON': return '强制开启';
      case 'START_PENDING':
      case 'STOP_PENDING': return '确认中';
      case 'FAULT': return '故障';
      case 'MANUAL_OFF': return '待机（闭锁）';
      default: return '待机';
    }
  }

  /** 本地化时间戳（假时钟下同样可用）。 */
  _stamp() {
    return new Date(this.now()).toLocaleString('zh-CN', { hour12: false });
  }

  /** 状态切换：仅在状态或原因变化时回调 onStateChange。 */
  _setState(next, reason) {
    const from = this.state;
    const reasonChanged = this.reason !== reason;
    this.state = next;
    this.reason = reason || '';
    this.since = this.now();
    if (from !== next || reasonChanged) {
      this.onStateChange(this.getState(), { from: from, to: next, reason: this.reason });
    }
  }

  /** 记录事件并回调 onEvent（主进程据此写 CSV 事件行、广播界面）。 */
  _emit(type, message, extra) {
    const ev = Object.assign({
      type: type,
      message: message || '',
      at: this._stamp(),
      ts: this.now(),
      state: this.state,
      mode: this.mode
    }, extra || {});
    this.lastEvent = ev;
    this.onEvent(ev, this.getState());
  }

  /**
   * 向执行器发指令；失败按 cmdRetry 次数重试，仍失败进入 FAULT。
   *
   * opts.retryOnLoss=true 时，若 transport 提供 isReady() 且当前链路未就绪
   * （串口服务器 TCP 空闲断链、正在重连），改为「软失败」：不立即进 FAULT、不写
   * COMMAND_FAILED 告警，交给调用方在下一数据帧链路恢复后原样重发本条指令。
   * 这样瞬断只造成一次延迟，不会闭锁自动联动、错过整段红色电压窗口。
   * @returns {{ok:boolean, simulated:boolean}}
   */
  _command(action, reason, eventType, opts) {
    const method = action === 'on' ? 'turnOn' : 'turnOff';
    const o = opts || {};
    let linkDown = false;
    if (o.retryOnLoss && this.transport && typeof this.transport.isReady === 'function') {
      try { linkDown = !this.transport.isReady(); } catch (e) { linkDown = false; }
    }
    const attempts = linkDown ? 1 : Math.max(1, Number(this.config.cmdRetry) || 1);
    let result = { ok: false, simulated: true, error: '未配置风机执行器' };
    let attempt = 0;
    for (; attempt < attempts; attempt++) {
      try {
        if (this.transport && typeof this.transport[method] === 'function') {
          const r = this.transport[method](reason);
          result = r && typeof r === 'object' ? r : { ok: r !== false, simulated: true };
        }
      } catch (e) {
        result = { ok: false, simulated: true, error: e.message };
      }
      if (result && result.ok !== false) break;
      // 链路未就绪时无需同步连发重试（TCP 重连是异步的），提前跳出。
      if (linkDown) break;
    }
    // 软失败：链路未就绪导致的失败，原样返回给调用方安排下一帧重发，不闭锁状态机。
    if (linkDown && result && result.ok === false) {
      const msg = (result && result.error) || '风机链路未就绪，待重连后重发';
      this.lastCommand = {
        action: action, reason: reason || '', at: this._stamp(), ts: this.now(),
        ok: false, simulated: !!(result && result.simulated), attempts: attempt + 1,
        error: msg, deferred: true
      };
      return { ok: false, simulated: !!(result && result.simulated), error: msg, deferred: true };
    }
    this.lastCommand = {
      action: action,
      reason: reason || '',
      at: this._stamp(),
      ts: this.now(),
      ok: !!(result && result.ok !== false),
      simulated: !!(result && result.simulated),
      attempts: attempt + 1,
      error: result && result.error ? result.error : ''
    };
    if (!this.lastCommand.ok) {
      this.pendingSince = null;
      this.alarm = {
        type: 'COMMAND_FAILED',
        message: this.lastCommand.error || '风机指令执行失败',
        at: this._stamp()
      };
      this._setState('FAULT', '风机执行失败：' + this.lastCommand.error);
      this._emit('FAN_FAULT', this.reason, { alarm: true });
      return result;
    }
    this._emit(eventType || (action === 'on' ? 'FAN_START' : 'FAN_STOP'), reason || '');
    return result;
  }

  /**
   * 手动指令（强开/强关/点动）专用发送：链路瞬断时软失败，暂存待发指令待重发，
   * 不进 FAULT。手动操作不由数据帧驱动，没有「下一帧重试」的机会，因此由
   * 主进程 1Hz 轮询调用 retryPendingManual() 在链路恢复后补发。
   * @returns {{ok:boolean, deferred?:boolean}}
   */
  _manualCommand(action, reason, eventType) {
    const r = this._command(action, reason, eventType, { retryOnLoss: true });
    if (r && r.deferred === true) {
      this.pendingManual = {
        action: action,
        reason: reason || '',
        eventType: eventType || (action === 'on' ? 'FAN_START' : 'FAN_STOP'),
        at: this._stamp(),
        ts: this.now()
      };
      this._emit('FAN_CMD_DEFERRED',
        '风机链路重连中，' + (action === 'on' ? '启动' : '停止') + '指令待链路恢复后自动补发');
    } else if (r && r.ok !== false) {
      // 指令已成功送达，清掉可能残留的旧待发指令（新的手动操作取代旧意图）。
      this.pendingManual = null;
    }
    return r;
  }

  /**
   * 补发暂存的手动指令：链路恢复（isReady）后由主进程 1Hz 轮询驱动。
   * 只有手动模式才补发；若期间用户已切回自动或重发仍失败，保持待发等下一次。
   * @returns {{ok:boolean}|null} null 表示无待发指令或链路仍未就绪
   */
  retryPendingManual() {
    const p = this.pendingManual;
    if (!p) return null;
    // 切回自动后不再补发手动意图（auto 分支已清 pendingManual，这里再兜一层）。
    if (this.mode === 'auto') { this.pendingManual = null; return null; }
    if (this.transport && typeof this.transport.isReady === 'function') {
      try { if (!this.transport.isReady()) return null; } catch (e) { return null; }
    }
    // 链路就绪：用普通 _command 重发（此时有 isReady 保证，不会再次 deferred）。
    const r = this._command(p.action, p.reason, p.eventType);
    if (r && r.ok !== false) {
      this.pendingManual = null;
      this._emit('FAN_MANUAL_RETRY_OK',
        '风机链路已恢复，暂存的' + (p.action === 'on' ? '启动' : '停止') + '指令补发成功');
    }
    return r;
  }

  /**
   * 换执行器/改配置前的安全停机：若当前处于开启态，用"现有" transport 发一帧停止。
   * 不改变状态机状态（随后由主进程重建 transport 并复位），仅保证旧设备不失控。
   */
  turnOffForReconfig() {
    if (!isOnState(this.state)) return { ok: true, skipped: true };
    return this._command('off', '切换继电器配置前安全停机', 'FAN_RECONFIG_STOP');
  }

  /** 运行超时：强制停机 + 告警。 */
  _timeoutStop() {
    this.pendingSince = null;
    const reason = '运行超过 ' + (this.config.tMaxRunMs / 1000).toFixed(0) + 's，强制停机';
    this.alarm = { type: 'MAX_RUN_TIMEOUT', message: reason, at: this._stamp() };
    this._setState('OFF', reason);
    this.onSince = null;
    this._command('off', reason, 'FAN_TIMEOUT');
    this._emit('FAN_TIMEOUT_ALARM', reason, { alarm: true });
  }

  /**
   * 每帧调用：frame 为原始数据帧，level/absVolt 由 esd-rules 算好后传入。
   * 使用时间戳判定“持续满足”，单个毛刺峰不会立刻触发。
   */
  onFrame(frame, level, absVolt) {
    if (!frame || typeof frame !== 'object') return this.getState();
    this.lastFrame = frame;
    const lv = Number(level);
    this.lastLevel = Number.isFinite(lv) ? lv : 0;
    const av = Number(absVolt);
    this.lastAbsVolt = Number.isFinite(av) ? av : 0;

    // 收到数据即视为数据源在线（也可由主进程的 status 消息显式通知）。
    if (!this.sourceConnected) this.onSourceStatus(true);

    // 链路保活：只要继电器 TCP 不在就绪态，每帧尝试重连（幂等）。
    // 串口服务器常在待机空闲后踢掉连接，等 START_PENDING 才 warmUp 只有 100ms 窗口、
    // 来不及完成三次握手；提前到每帧探测可让链路在红色预警确认期内就恢复。
    if (this.transport && typeof this.transport.isReady === 'function' &&
        typeof this.transport.warmUp === 'function') {
      try {
        if (!this.transport.isReady()) this.transport.warmUp();
      } catch (e) { /* warmUp 内部已吞异常，这里再兜一层 */ }
    }

    const now = this.now();
    const red = this.lastLevel === 3 || this.rules.shouldStart(this.lastAbsVolt, this.config);
    const low = this.rules.shouldStop(this.lastAbsVolt, this.config);

    // 指令失败型 FAULT 自愈：继电器瞬时断链（待机空闲被串口服务器踢掉等）会让启动/停止帧
    // 发送失败而进 FAULT，但传感器数据源始终在线，旧逻辑要死等 faultRecoverMs（8s）才解除，
    // 往往把整段红色电压窗口耗光——表现为「待机后/多次联动后重新触发联动失败」。
    // 现在：数据源在线 + alarm 为 COMMAND_FAILED 时，只要继电器链路已恢复（transport.isReady()）
    // 就立即自愈；链路仍未恢复则保留 8s 兜底自愈，避免设备永久离线时死等。
    // 数据源超时型 FAULT（DATA_TIMEOUT）因 sourceConnected=false 不会误伤。
    if (this.state === 'FAULT' && this.sourceConnected && this.alarm &&
        this.alarm.type === 'COMMAND_FAILED') {
      const elapsed = now - this.since;
      const recoverMs = Number(this.config.faultRecoverMs) || 8000;
      let linkReady = false;
      if (this.transport && typeof this.transport.isReady === 'function') {
        try { linkReady = !!this.transport.isReady(); } catch (e) { linkReady = false; }
      }
      // 最短驻留 200ms，避免刚进 FAULT 的同一瞬间又自愈造成抖动刷屏。
      if (elapsed >= 200 && (linkReady || elapsed >= recoverMs)) {
        this.alarm = null;
        this._setState('OFF', '风机通信恢复，故障闭锁自动解除，重新等待判级');
        this._emit('FAULT_CLEARED', '风机指令通信恢复，故障自动解除，联动继续');
      }
    }

    // 手动强制关闭闭锁自动逻辑；故障态也闭锁自动逻辑。
    if (this.mode === 'manual-off' || this.state === 'FAULT') return this.getState();
    // 手动强制开启：保持开启，不参与自动判级。
    if (this.mode === 'manual-on') {
      if (this.state !== 'MANUAL_ON') this._setState('MANUAL_ON', '强制开启（手动）');
      return this.getState();
    }

    // 自动模式下的最长运行时间保护（含停止确认阶段）。
    if (this.state === 'ON' || this.state === 'STOP_PENDING') {
      if (this.onSince != null && now - this.onSince >= this.config.tMaxRunMs) {
        this._timeoutStop();
        return this.getState();
      }
    }

    switch (this.state) {
      case 'OFF':
        if (red) {
          this.pendingSince = now;
          this._setState('START_PENDING', '红色预警确认中：' + this.lastAbsVolt.toFixed(0) + ' V');
          this._emit('START_PENDING',
            '检测到红色预警，开始 ' + (this.config.tOnMs / 1000).toFixed(1) + 's 确认',
            { absVolt: this.lastAbsVolt });
        }
        break;

      case 'START_PENDING':
        if (!red) {
          this.pendingSince = null;
          this._setState('OFF', '红色预警消失，取消启动');
          this._emit('START_CANCELLED', '电压回落，未达到持续确认时间');
        } else if (now - this.pendingSince >= this.config.tOnMs) {
          const reason = '红色预警持续 ' + this.lastAbsVolt.toFixed(0) + ' V';
          // retryOnLoss：链路未就绪时返回 deferred 软失败，不进 FAULT。
          const r = this._command('on', reason, 'FAN_START', { retryOnLoss: true });
          if (r && r.deferred === true) {
            // 链路重连中：保持 PENDING、重置确认计时，下一帧原样重发启动指令。
            this.pendingSince = now;
            this._emit('FAN_CMD_DEFERRED', '风机链路重连中，启动指令延后重发');
            break;
          }
          // 风险 #6：硬失败（非软失败）时 _command 已进入 FAULT 闭锁，
          // 此处不得再 _setState('ON') 覆盖，否则"指令失败即闭锁"语义被破坏。
          if (r && r.ok === false) break;
          this.pendingSince = null;
          this._setState('ON', reason);
          this.onSince = now;
        }
        break;

      case 'ON':
        if (low) {
          this.pendingSince = now;
          this._setState('STOP_PENDING', '电压恢复确认中：' + this.lastAbsVolt.toFixed(0) + ' V');
          this._emit('STOP_PENDING',
            '电压低于停止阈值，开始 ' + (this.config.tOffMs / 1000).toFixed(1) + 's 恢复确认',
            { absVolt: this.lastAbsVolt });
        }
        break;

      case 'STOP_PENDING':
        if (!low) {
          this.pendingSince = null;
          this._setState('ON', '电压回升，取消停止');
          this._emit('STOP_CANCELLED', '电压高于停止阈值，风机继续运行');
        } else if (now - this.pendingSince >= this.config.tOffMs) {
          const reason = '电压恢复至 ' + this.lastAbsVolt.toFixed(0) + ' V 持续确认';
          // retryOnLoss：链路未就绪时软失败，保持 STOP_PENDING 下一帧重发，不进 FAULT。
          const r = this._command('off', reason, 'FAN_STOP', { retryOnLoss: true });
          if (r && r.deferred === true) {
            this.pendingSince = now;
            this._emit('FAN_CMD_DEFERRED', '风机链路重连中，停止指令延后重发');
            break;
          }
          // 风险 #6：硬失败时 _command 已进入 FAULT，不得再覆盖为 OFF。
          if (r && r.ok === false) break;
          this.pendingSince = null;
          this._setState('OFF', reason);
          this.onSince = null;
        }
        break;

      default:
        break;
    }
    return this.getState();
  }

  /**
   * 切换控制模式：auto / manual-on / manual-off。
   * MANUAL_OFF 可越权 FAULT；FAULT 闭锁 MANUAL_ON。
   */
  setMode(mode) {
    if (MODES.indexOf(mode) < 0) return this.getState();
    const now = this.now();
    this.pendingSince = null;
    this.mode = mode;

    if (mode === 'manual-off') {
      const wasOn = isOnState(this.state);
      this._setState('MANUAL_OFF', '强制关闭（手动闭锁）');
      this.alarm = null;
      if (wasOn || this.state === 'MANUAL_ON') {
        // retryOnLoss：链路未就绪时软失败，不进 FAULT；暂存停机指令，链路恢复后补发。
        // 强电安全优先：MANUAL_OFF 必须确保停机帧最终发出，不能因瞬断而丢失。
        this._manualCommand('off', '手动强制关闭', 'FAN_MANUAL_OFF');
      } else {
        this.pendingManual = null;
      }
      this._emit('MODE_CHANGE', '控制模式：强制关闭（闭锁自动逻辑）');
    } else if (mode === 'manual-on') {
      if (this.state === 'FAULT') {
        this._emit('MODE_BLOCKED', '故障状态下强制开启被闭锁，请先恢复数据源或切强制关闭');
      } else {
        this.onSince = now;
        this._setState('MANUAL_ON', '强制开启（手动）');
        // retryOnLoss：链路瞬断时软失败，暂存开机指令待重发，避免界面显示强开、
        // 风机却没启动的矛盾（用户截图「强开但硬件已停止」的根因）。
        this._manualCommand('on', '手动强制开启', 'FAN_MANUAL_ON');
      }
      this._emit('MODE_CHANGE', '控制模式：强制开启');
    } else {
      // auto：从手动状态回到自动时先安全复位，再由下一帧数据驱动。
      const wasOn = isOnState(this.state);
      this.onSince = null;
      // 自动模式是"由电压判级驱动"，没在采集就不会有数据帧，风机保持待机是预期行为；
      // 把这一点写进原因，避免被误认为切换失败。
      this._setState('OFF', this.sourceConnected
        ? '切换自动模式，等待判级'
        : '切换自动模式，等待采集数据（需先开始采集）');
      this.pendingManual = null;   // 切回自动后不再补发任何手动指令
      if (wasOn) this._command('off', '切换自动模式，安全复位', 'FAN_RESET');
      this._emit('MODE_CHANGE', '控制模式：自动');
    }
    return this.getState();
  }

  /**
   * 点动测试：只发一次指令并记录 lastTest，不改变 this.state / 自动逻辑。
   * @param {string} action 'on' | 'off'
   */
  test(action) {
    if (action !== 'on' && action !== 'off') return { ok: false, simulated: true, error: '无效的点动动作' };
    const reason = action === 'on' ? '点动测试开启' : '点动测试关闭';
    // retryOnLoss：链路瞬断时软失败返回，不误进 FAULT。点动是瞬时试机动作，
    // 不像手动强开那样暂存补发（补发需要主进程 testHoldOn 豁免配合，易引入
    // 对账误停）；没生效时界面如实显示 ok:false，用户再点一次即可。
    const result = this._command(action, reason,
      action === 'on' ? 'FAN_TEST_ON' : 'FAN_TEST_OFF', { retryOnLoss: true });
    this.lastTest = {
      action: action,
      at: this._stamp(),
      ok: !!(result && result.ok !== false),
      deferred: !!(result && result.deferred === true),
      simulated: !!(result && result.simulated)
    };
    // 强关模式下也允许点动开临时试机（现场试接线）：这里不补发恢复帧，
    // 由主进程的 testHoldOn 豁免与切模式/停止采集/新一轮采集的恢复路径统一清场。
    // 自动判级仍被强关闭锁，点动只是临时手动试开，不改变 mode / state。
    return result;
  }

  /**
   * 数据源连接状态通知：断开超过 tDataTimeoutMs 进 FAULT 并安全停机。
   * @param {boolean} connected
   */
  onSourceStatus(connected) {
    const isConnected = !!connected;
    this.sourceConnected = isConnected;
    if (this._timer != null) {
      this._clearTimeoutFn(this._timer);
      this._timer = null;
    }
    if (isConnected) {
      this.disconnectedSince = null;
      if (this.state === 'FAULT') {
        this.alarm = null;
        if (this.mode === 'manual-on') {
          this._setState('MANUAL_ON', '数据源恢复，手动强制开启');
          this._manualCommand('on', '数据源恢复后强制开启', 'FAN_MANUAL_ON');
        } else if (this.mode === 'manual-off') {
          this._setState('MANUAL_OFF', '数据源恢复，保持手动闭锁');
        } else {
          this._setState('OFF', '数据源恢复，自动模式待机');
        }
        this._emit('FAULT_CLEARED', '数据源恢复，故障闭锁解除');
      }
      return this.getState();
    }

    this.disconnectedSince = this.now();
    this._emit('SOURCE_LOST', '数据源连接中断，开始 ' +
      (this.config.tDataTimeoutMs / 1000).toFixed(1) + 's 超时计时');
    const self = this;
    this._timer = this._setTimeoutFn(function () {
      self._timer = null;
      self.checkSourceTimeout();
    }, this.config.tDataTimeoutMs);
    return this.getState();
  }

  /**
   * 检查数据源超时（定时器自动调用，也可由单测在推进假时钟后手动调用）。
   * @returns {boolean} 是否本次触发了 FAULT
   */
  checkSourceTimeout() {
    if (this.sourceConnected || this.disconnectedSince == null) return false;
    if (this.now() - this.disconnectedSince < this.config.tDataTimeoutMs) return false;
    if (this.state === 'FAULT') return false;
    const wasOn = isOnState(this.state);
    this.pendingSince = null;
    this.alarm = {
      type: 'DATA_TIMEOUT',
      message: '数据源超过 ' + (this.config.tDataTimeoutMs / 1000).toFixed(1) + 's 未更新',
      at: this._stamp()
    };
    this._setState('FAULT', '数据源超时未更新，联动进入故障');
    if (wasOn) this._command('off', '数据源超时安全停机', 'FAN_FAULT_STOP');
    this._emit('FAN_FAULT', this.alarm.message, { alarm: true });
    return true;
  }

  /**
   * 新一轮采集的会话复位：无条件回到「自动模式 + 待机」，清掉上一会话
   * 残留的手动闭锁、故障闭锁、点动记录、数据源超时定时器与退出锁。
   *
   * 有意不发任何硬件帧：硬件触点是否真的停机，由主进程 1Hz 读 DO 的
   * 对账闭环（期望停机但 DO 闭合 → 自动补停）负责；若在此直接发帧，
   * TCP 尚未就绪时 _command 重试失败会把新会话开局就推进 FAULT。
   *
   * @returns {{state:object, wasOn:boolean}} wasOn 表示复位前是否处于开启态
   */
  resetForNewSession() {
    if (this._timer != null) {
      this._clearTimeoutFn(this._timer);
      this._timer = null;
    }
    const wasOn = isOnState(this.state);
    this.mode = 'auto';
    this.state = 'OFF';
    this.reason = '新一轮采集：自动模式待机';
    this.since = this.now();
    this.pendingSince = null;
    this.onSince = null;
    this.disconnectedSince = null;
    this.sourceConnected = false;
    this.alarm = null;
    this.lastTest = null;
    this.pendingManual = null;   // 新会话不补发上一会话的手动指令
    this.shutdownDone = false;
    this._emit('SESSION_RESET', '新一轮采集：风机联动已复位为自动模式');
    return { state: this.getState(), wasOn: wasOn };
  }

  /**
   * 退出安全位：无条件写一条“停止”到模拟执行器日志，清理定时器。
   * @returns {{ok:boolean, simulated:boolean}}
   */
  shutdown() {
    if (this._timer != null) {
      this._clearTimeoutFn(this._timer);
      this._timer = null;
    }
    this.sourceConnected = false;
    this.pendingSince = null;
    this.pendingManual = null;   // 退出不再补发手动指令
    const result = this._command('off', '程序退出安全位', 'FAN_SHUTDOWN');
    this.onSince = null;
    this._setState('OFF', '已停机（退出安全位）');
    this.shutdownDone = true;
    this._emit('SHUTDOWN', '风机联动已关闭，安全位已写入日志');
    return result;
  }
}

module.exports = FanController;
module.exports.FanController = FanController;
module.exports.FAN_STATES = FAN_STATES;
module.exports.MODES = MODES;
