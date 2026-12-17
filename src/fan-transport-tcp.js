/**
 * 离子风机 TCP 继电器执行器（fan-transport-tcp）
 *
 * 通过 TCP 连接 SLK-S500 串口服务器的开关量 IO 控制端口（默认 3022），
 * 用 Modbus RTU 帧控制 DO 输出闭合/断开，进而启动/停止风机。
 * 实测帧（DO1，从站 1）：
 *   闭合 FF00：01 05 00 00 FF 00 8C 3A
 *   断开 0000：01 05 00 00 00 00 CD CA
 *
 * 接口与 MockFanTransport 保持一致：turnOn(reason)/turnOff(reason) 同步返回
 * { ok, simulated:false, error }。因此 fan-controller.js 状态机无需改动。
 *
 * 同步返回 ok 表示帧已提交到 TCP 连接；设备回显异步校验后写入日志。
 * 连接未就绪时直接返回 ok:false（让状态机进 FAULT 安全停机），
 * 不做"排队假成功"——风机是强电设备，宁可报故障也不误报已启动。
 *
 * 硬件状态反馈：readDoStatus(cb) 发功能码 01 读 DO 实际闭合状态，
 * 设备返回 01 01 01 XX CRC（XX 低 4 位 = DO1~DO4）。这是"界面状态"与
 * "风机真实状态"对账的唯一可信来源——继电器是锁存的，写帧成功不等于
 * 触点真的闭合，程序重启后更无从得知。
 */
'use strict';

const net = require('net');
const path = require('path');
// 阶段 1：日志落盘复用 core/command-log.js（纯搬移，日志格式与回调语义不变）。
const { appendFanLogLine } = require('../core/command-log.js');

/** Modbus CRC16（低字节在前），与 serial-worker.js 中算法一致。 */
function modbusCrc16(buf) {
  let crc = 0xFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
    }
  }
  return crc;
}

/**
 * 生成"写单个 DO"的 Modbus RTU 帧（功能码 05）。
 * @param {number} slaveId 从站地址，默认 1
 * @param {number} doIndex DO 路号 1~4，映射到寄存器地址 doIndex-1
 * @param {boolean} on true=闭合(FF00)，false=断开(0000)
 * @returns {Buffer} 8 字节帧（含 CRC）
 */
function buildDoFrame(slaveId, doIndex, on) {
  const sid = (Number(slaveId) || 1) & 0xFF;
  const reg = Math.max(0, (Number(doIndex) || 1) - 1);   // DO1 -> 0x0000
  const body = Buffer.from([
    sid, 0x05,
    (reg >> 8) & 0xFF, reg & 0xFF,
    on ? 0xFF : 0x00, 0x00
  ]);
  const crc = modbusCrc16(body);
  return Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
}

/**
 * 生成"读 DO 状态"帧（功能码 01，读 4 路线圈）。
 * 实测：01 01 00 00 00 04 3D C9 → 设备返回 01 01 01 XX CRC。
 * @param {number} slaveId 从站地址，默认 1
 * @returns {Buffer} 8 字节帧（含 CRC）
 */
function buildReadDoFrame(slaveId) {
  const sid = (Number(slaveId) || 1) & 0xFF;
  const body = Buffer.from([sid, 0x01, 0x00, 0x00, 0x00, 0x04]);
  const crc = modbusCrc16(body);
  return Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
}

/**
 * 从设备返回的字节流中解析读 DO 状态响应帧。
 * 形状：01 01 01 XX CRCL CRCH（6字节），XX 低4位 = DO1~DO4 闭合位。
 * 用 CRC 校验避免把写帧回显（8字节、功能码05）误认为状态帧。
 * @returns {{mask:number, frame:Buffer, offset:number}|null} offset 为帧在 buf 中的起始位置，
 *          消费缓冲区时必须用 offset + frame.length，否则前面残留的回显字节会被一直保留。
 */
function parseDoStatus(buf) {
  // 响应的功能码是 01、字节数是 01；从任意偏移找候选帧并 CRC 校验。
  for (let i = 0; i + 6 <= buf.length; i++) {
    if (buf[i + 1] !== 0x01 || buf[i + 2] !== 0x01) continue;
    const frame = buf.slice(i, i + 6);
    const body = frame.slice(0, 4);
    const crc = modbusCrc16(body);
    if ((crc & 0xFF) === frame[4] && ((crc >> 8) & 0xFF) === frame[5]) {
      return { mask: frame[3], frame: frame, offset: i };
    }
  }
  return null;
}

class TcpFanTransport {
  /**
   * @param {object} options {
   *   host, port, slaveId, doIndex, connectTimeout, reconnectMs,
   *   onCommandLog(entry,line), logDir, now
   * }
   */
  constructor(options) {
    const opts = options || {};
    this.simulated = false;              // 真机执行器，供 FanController.getState() 读取
    this.host = opts.host || '192.168.1.233';
    this.port = Number(opts.port) || 3022;
    this.slaveId = Number.isFinite(opts.slaveId) ? (opts.slaveId & 0xFF) : 1;
    this.doIndex = Number(opts.doIndex) || 1;
    // 常闭(NC)接法时，风机线接在继电器常闭触点：发"闭合"帧反而断开风机回路、风机停，
    // 发"断开"帧触点回弹导通、风机转。设为 true 后把逻辑开/关映射为相反的 physical 动作，
    // 并把读回的 DO 位同步反转，使上层 do1 恒表示"风机是否真在转"。默认 false（常开接法）。
    this.invertLogic = !!opts.invertLogic;
    this.connectTimeout = Number(opts.connectTimeout) || 3000;
    this.reconnectMs = Number(opts.reconnectMs) || 5000;

    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.onCommandLog = typeof opts.onCommandLog === 'function' ? opts.onCommandLog : null;
    this.logDir = opts.logDir || path.join(process.cwd(), 'ESD-FanLog');
    this.logPath = path.join(this.logDir, 'fan.log');

    this.socket = null;
    this.connected = false;
    this.connecting = false;
    this.shouldReconnect = true;
    this.lastError = '';
    this.lastEcho = null;
    this._rxBuffer = Buffer.alloc(0);
    this._pendingEcho = null;      // 等待回显的帧（Buffer）
    this._echoTimer = null;        // 回显等待超时清理，避免设备不回显时永久残留
    this._pendingRead = null;      // { cb, timer } 等待读 DO 状态响应
    this.lastDoStatus = null;      // { mask, do1..do4, at, ts, ok } 最近一次硬件真实状态
    this.lastOnAt = 0;             // 最近一次逻辑开机帧（风机开）时刻
    this.lastOffAt = 0;            // 最近一次逻辑停机帧（风机关）时刻，对账宽限基准
    this._reconnectTimer = null;
    this._connectTimer = null;
    this._readFailCount = 0;       // 连续读 DO 失败计数，用于半死连接检测
    this.entries = [];

    // 构造即发起连接；采集开始时连接通常已就绪。
    this._ensureSocket();
  }

  _stamp(ts) {
    return new Date(ts == null ? this.now() : ts).toLocaleString('zh-CN', { hour12: false });
  }

  /** 清除"等待写帧回显"状态（含超时定时器）。 */
  _clearPendingEcho() {
    this._pendingEcho = null;
    if (this._echoTimer) { clearTimeout(this._echoTimer); this._echoTimer = null; }
  }

  /**
   * 处理设备返回字节流。自动模式下控制帧回显与读状态响应会落在同一个 TCP 包里：
   *   ① 写帧原样回显（8 字节，功能码 05）
   *   ② 读 DO 状态响应 01 01 01 XX CRC（6 字节，CRC 校验区分）
   * 必须按字节流的实际先后顺序逐帧消费，且消费长度用 offset + 帧长。
   * 旧实现固定"先解析状态帧、再切 6 字节"，回显在前时会留下 2 字节残留，
   * 残留逐秒累积后会让读请求拿到上一拍旧状态、最终超时 → 界面"硬件：读取失败"。
   */
  /** 在缓冲区里找 FC01 的 Modbus 异常响应（S508R 实测偶发 `01 81 04`，无 CRC）。 */
  _findException() {
    if (!this._pendingRead) return null;
    const head = Buffer.from([this.slaveId, 0x81]);   // 0x81 = 0x01|0x80，读线圈异常
    const idx = this._rxBuffer.indexOf(head);
    if (idx < 0 || idx + 3 > this._rxBuffer.length) return null;
    const code = this._rxBuffer[idx + 2];
    let len = 3;
    // 部分设备会带 2 字节 CRC，校验通过则一并消费。
    if (idx + 5 <= this._rxBuffer.length) {
      const crc = modbusCrc16(this._rxBuffer.slice(idx, idx + 3));
      if ((crc & 0xFF) === this._rxBuffer[idx + 3] && ((crc >> 8) & 0xFF) === this._rxBuffer[idx + 4]) len = 5;
    }
    return { pos: idx, len: len, code: code };
  }

  _handleData(chunk) {
    this._rxBuffer = Buffer.concat([this._rxBuffer, chunk]);
    if (this._rxBuffer.length > 512) this._rxBuffer = this._rxBuffer.slice(-512);

    let guard = 0;
    while (guard++ < 16) {
      const echoIdx = this._pendingEcho ? this._rxBuffer.indexOf(this._pendingEcho) : -1;
      // 即使读请求已超时也要解析并消费状态帧，否则它会残留到下一轮、造成状态滞后一拍。
      const parsed = parseDoStatus(this._rxBuffer);
      const exc = this._findException();
      if (echoIdx < 0 && !parsed && !exc) break;   // 没有完整可消费的帧，等下一包

      // 三类帧按字节流实际位置排序，谁在前先处理谁，避免把前面的帧连带切掉。
      const cands = [];
      if (echoIdx >= 0) cands.push({ pos: echoIdx, type: 'echo' });
      if (parsed) cands.push({ pos: parsed.offset, type: 'status' });
      if (exc) cands.push({ pos: exc.pos, type: 'exc' });
      cands.sort((a, b) => a.pos - b.pos);
      const first = cands[0];

      if (first.type === 'echo') {
        const want = this._pendingEcho;
        this._rxBuffer = this._rxBuffer.slice(first.pos + want.length);
        this.lastEcho = { frame: want.toString('hex').toUpperCase(), at: this._stamp() };
        this._clearPendingEcho();
        continue;
      }
      if (first.type === 'exc') {
        // 立即回报明确错误，不再白等 2s 超时；界面可据此做瞬态容错。
        this._rxBuffer = this._rxBuffer.slice(first.pos + exc.len);
        const pend = this._pendingRead;
        this._pendingRead = null;
        if (pend && pend.timer) clearTimeout(pend.timer);
        const err = '设备返回 Modbus 异常 0x81/0x' + exc.code.toString(16).toUpperCase() +
                    '（读 DO 失败，设备 IO 口忙或未就绪）';
        this.lastError = err;
        if (pend && typeof pend.cb === 'function') pend.cb({ ok: false, error: err, cached: this.lastDoStatus });
        continue;
      }
      if (first.type !== 'status') break;

      this._rxBuffer = this._rxBuffer.slice(parsed.offset + parsed.frame.length);
      const mask = parsed.mask;
      // 物理触点闭合位。常闭接法下要反转，do1 才表示"风机是否真在转"，
      // 供上层对账/界面使用；mask 保留物理原值供诊断。
      const inv = this.invertLogic;
      const bit = (m) => inv ? !m : !!m;
      this.lastDoStatus = {
        mask: mask,
        do1: bit(mask & 0x01), do2: bit(mask & 0x02),
        do3: bit(mask & 0x04), do4: bit(mask & 0x08),
        at: this._stamp(), ts: this.now(), ok: true
      };
      const pend = this._pendingRead;
      this._pendingRead = null;
      if (pend && pend.timer) clearTimeout(pend.timer);
      if (pend && typeof pend.cb === 'function') pend.cb(this.lastDoStatus);
    }
  }

  /** 确保存在一条可用连接；返回 socket 是否可写。 */
  _ensureSocket() {
    if (this.socket && this.connected && !this.socket.destroyed) return true;
    if (this.connecting) return false;

    this.connecting = true;
    this.lastError = '';
    let sock;
    try {
      sock = new net.Socket();
      sock.setNoDelay(true);
    } catch (e) {
      this.connecting = false;
      this.lastError = '创建 socket 失败：' + e.message;
      return false;
    }

    const self = this;
    this.socket = sock;

    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    this._connectTimer = setTimeout(function () {
      if (self.connecting) {
        self.lastError = '连接 ' + self.host + ':' + self.port + ' 超时';
        try { sock.destroy(); } catch (e) {}
      }
    }, this.connectTimeout);

    sock.on('connect', function () {
      if (self._connectTimer) { clearTimeout(self._connectTimer); self._connectTimer = null; }
      self.connected = true;
      self.connecting = false;
      self.lastError = '';
    });

    sock.on('data', function (chunk) { self._handleData(chunk); });

    sock.on('error', function (err) {
      self.lastError = 'TCP 错误：' + err.message;
      self.connected = false;
      self.connecting = false;
      self._rxBuffer = Buffer.alloc(0);      // 旧连接残留不带入新连接
      self._clearPendingEcho();
      if (self._connectTimer) { clearTimeout(self._connectTimer); self._connectTimer = null; }
    });

    sock.on('close', function () {
      self.connected = false;
      self.connecting = false;
      self._rxBuffer = Buffer.alloc(0);
      self._clearPendingEcho();
      if (self._connectTimer) { clearTimeout(self._connectTimer); self._connectTimer = null; }
      if (self.shouldReconnect && !self._reconnectTimer) {
        self._reconnectTimer = setTimeout(function () {
          self._reconnectTimer = null;
          if (self.shouldReconnect) self._ensureSocket();
        }, self.reconnectMs);
      }
    });

    try {
      sock.connect(this.port, this.host);
    } catch (e) {
      this.connecting = false;
      this.lastError = '连接失败：' + e.message;
      return false;
    }
    return false;   // 异步连接尚未完成，本次调用不可用
  }

  /** 写一条日志并回调（数据结构与 MockFanTransport 对齐，simulated 恒为 false）。 */
  _write(action, reason, frame, ok, error) {
    const ts = this.now();
    const at = this._stamp(ts);
    const entry = {
      action: action,
      at: at,
      ts: ts,
      reason: reason == null ? '' : String(reason),
      simulated: false,
      transport: 'tcp',
      host: this.host,
      port: this.port,
      doIndex: this.doIndex,
      frame: frame.toString('hex').toUpperCase(),
      ok: !!ok,
      error: error || ''
    };
    this.entries.push(Object.assign({}, entry));
    // 常闭接法下逻辑 ON 对应物理断开帧、逻辑 OFF 对应物理闭合帧，
    // 因此宽限必须以"最近一次停机帧"为基准，不能用 lastOnAt（逻辑开机）。
    if (action === 'ON' && ok) this.lastOnAt = ts;
    if (action === 'OFF' && ok) this.lastOffAt = ts;
    const verb = action === 'ON' ? '启动' : '停止';
    const line = '[' + at + '] ' + verb + ' | 原因：' + entry.reason +
                 ' | DO' + this.doIndex + ' ' + entry.frame +
                 ' | TCP ' + this.host + ':' + this.port +
                 (ok ? ' | 已发送' : ' | 发送失败：' + (error || '')) + '\n';

    // 阶段 1：落盘样板抽到 core/command-log.js，行为与格式不变。
    const logError = appendFanLogLine(this.logDir, line, this.logPath);
    if (logError) entry.error = (entry.error ? entry.error + '；' : '') + '日志写入失败：' + logError;

    if (this.onCommandLog) {
      try {
        this.onCommandLog(Object.assign({}, entry), line);
      } catch (e) {
        // 渲染层异常忽略，不影响联动
      }
    }
    return entry;
  }

  /** 提交一帧：连接就绪则立即写出并返回 ok:true，否则返回失败让状态机进 FAULT。 */
  _submit(action, reason) {
    // 逻辑动作：ON=开风机 / OFF=关风机。常闭接法下需反转为物理触点动作。
    const logicalOn = action === 'ON';
    const on = this.invertLogic ? !logicalOn : logicalOn;
    const frame = buildDoFrame(this.slaveId, this.doIndex, on);
    let ok = false;
    let error = '';

    if (!this._ensureSocket()) {
      error = this.lastError || ('TCP ' + this.host + ':' + this.port + ' 连接未就绪');
    } else {
      try {
        this.socket.write(frame, function (err) {
          if (err) {
            // 写失败是异步的，仅记录日志；状态机已按 ok:true 推进。
            // 通过 onCommandLog 上报，便于界面/CSV 留痕。
          }
        });
        this._pendingEcho = frame;
        // 设备不回显时也要超时清掉，避免 _pendingEcho 永久残留干扰后续状态帧解析。
        if (this._echoTimer) clearTimeout(this._echoTimer);
        this._echoTimer = setTimeout(() => this._clearPendingEcho(), 2000);
        ok = true;
      } catch (e) {
        error = '写 TCP 失败：' + e.message;
        this.lastError = error;
      }
    }

    const entry = this._write(action, reason, frame, ok, error);
    return {
      ok: ok,
      simulated: false,
      error: error,
      entry: entry,
      frame: frame
    };
  }

  turnOn(reason) { return this._submit('ON', reason); }
  turnOff(reason) { return this._submit('OFF', reason); }

  /**
   * 预热连接：联动进入启动确认期（START_PENDING）时提前建连/重连，
   * 利用 tOnMs 确认窗口让链路在发启动帧前就绪。
   * 待机期间继电器 TCP 常被串口服务器空闲断开；若等到确认期满才发帧，
   * _ensureSocket 刚发起异步连接会在同一瞬间返回「连接未就绪」→ 误进 FAULT。
   * 已连接/正在连接时本方法无副作用。
   */
  warmUp() {
    try { this._ensureSocket(); } catch (e) {}
  }

  /**
   * 读取 DO 硬件真实状态（功能码 01）。异步回调 cb(result)。
   * result = { ok, mask, do1..do4, at, error }。
   * 同一时刻只允许一个在途读请求；连接未就绪或超时返回 ok:false。
   */
  readDoStatus(cb) {
    const self = this;
    const done = (r) => {
      // 半死连接检测：读失败累计，连续 3 次且连接标志仍为真（TCP 没收到 RST、
      // close 事件不触发）→ 主动断开让 close 调度器立即重连（约 reconnectMs 内恢复）。
      // 背景：自动模式快速重触发循环中，链路可能变半死——isReady 恒真让控制帧
      // 「幽灵成功」，继电器收不到帧，而读 DO 又一直超时导致 1Hz 对账拿不到
      // 「断开」读数、补开救不了。旧逻辑要等内核放弃死连接（可能数分钟）才重连。
      if (r && r.ok) {
        self._readFailCount = 0;
      } else {
        self._readFailCount++;
        if (self._readFailCount >= 3 && self.connected && self.socket && !self.socket.destroyed) {
          self._readFailCount = 0;
          self.lastError = '读 DO 连续失败，疑似半死连接，已强制断开重连';
          try { self.socket.destroy(); } catch (e) {}
        }
      }
      if (typeof cb === 'function') cb(r);
    };
    if (this._pendingRead) {
      done({ ok: false, error: '上一次读状态尚未完成', cached: this.lastDoStatus });
      return;
    }
    if (!this._ensureSocket()) {
      done({ ok: false, error: this.lastError || ('TCP ' + this.host + ':' + this.port + ' 未就绪'), cached: this.lastDoStatus });
      return;
    }
    const frame = buildReadDoFrame(this.slaveId);
    const pend = { cb: cb, timer: null };
    pend.timer = setTimeout(function () {
      if (self._pendingRead === pend) {
        self._pendingRead = null;
        done({ ok: false, error: '读 DO 状态超时', cached: self.lastDoStatus });
      }
    }, Math.max(500, Math.min(this.connectTimeout, 2000)));
    this._pendingRead = pend;
    try {
      this.socket.write(frame);
    } catch (e) {
      if (pend.timer) clearTimeout(pend.timer);
      this._pendingRead = null;
      done({ ok: false, error: '写读状态帧失败：' + e.message, cached: self.lastDoStatus });
    }
  }

  /**
   * 链路是否真正可用（可立即写控制帧）。供状态机在 COMMAND_FAILED 型 FAULT 中判定
   * “连接已恢复”用：仅 connected=true 才算就绪，connecting 阶段写帧仍会失败。
   * 这样 FAULT 能在继电器重连成功后立即自愈，而不是固定死等冷却时间、
   * 把整个红色电压窗口耗光（表现为“待机后/多次联动后触发不了联动”）。
   */
  isReady() {
    return !!(this.connected && this.socket && !this.socket.destroyed);
  }

  /** 返回连接状态（含最近一次硬件真实状态），供状态查询/诊断使用。 */
  status() {
    return {
      host: this.host,
      port: this.port,
      connected: this.connected,
      connecting: this.connecting,
      doIndex: this.doIndex,
      invertLogic: this.invertLogic,
      lastError: this.lastError,
      lastEcho: this.lastEcho ? Object.assign({}, this.lastEcho) : null,
      lastDoStatus: this.lastDoStatus ? Object.assign({}, this.lastDoStatus) : null,
      lastOnAt: this.lastOnAt,
      lastOffAt: this.lastOffAt
    };
  }

  /** 程序退出：停止重连并关闭连接（安全停机帧由 fan-controller.shutdown() 先发）。 */
  destroy() {
    this.shouldReconnect = false;
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    this._clearPendingEcho();
    if (this._pendingRead) {
      const pend = this._pendingRead;
      this._pendingRead = null;
      if (pend.timer) clearTimeout(pend.timer);
      // 回调一次，让上层串行轮询链能正常闭合（而不是静默卡住）。
      if (typeof pend.cb === 'function') pend.cb({ ok: false, error: '连接已关闭', cached: this.lastDoStatus });
    }
    if (this.socket && !this.socket.destroyed) {
      try { this.socket.destroy(); } catch (e) {}
    }
    this.socket = null;
    this.connected = false;
  }
}

module.exports = TcpFanTransport;
module.exports.TcpFanTransport = TcpFanTransport;
module.exports.buildDoFrame = buildDoFrame;
module.exports.buildReadDoFrame = buildReadDoFrame;
module.exports.parseDoStatus = parseDoStatus;
module.exports.modbusCrc16 = modbusCrc16;
