/**
 * Electron 主进程
 * 职责：创建窗口、管理串口采集子进程（spawn）、把子进程消息转发给渲染进程。
 * 串口解析放在独立 Node 子进程 src/serial-worker.js 里，避开 Electron 原生模块 ABI 问题。
 */
'use strict';

const { app, BrowserWindow, ipcMain, screen, Menu, Tray } = require('electron');
const path = require('path');
const fs = require('fs');
// 阶段 2：IPC 频道唯一真源，main / preload / float-preload 三处共用，禁止再写频道字符串字面量。
const { CH, LEGACY_NAMES } = require('./shared/ipc-channels.js');
const esdRules = require('./src/esd-rules.js');           // 判级唯一真源
const { gradeByVoltage, deriveFanStopV } = esdRules;
const { FanController } = require('./src/fan-controller.js');
const { MockFanTransport } = require('./src/fan-transport.js');
const { TcpFanTransport } = require('./src/fan-transport-tcp.js');
const { probeSensorTcp } = require('./src/sensor-tcp-probe.js');
// 阶段 1：数据路径集中到 core/paths.js（工厂注入 app/execPath，纯搬移）。
const { createPaths } = require('./core/paths.js');
const appPaths = createPaths(app, process.execPath);
// 阶段 3：统一应用日志（ESD-FanLog/app.log，1MB×3 滚动）。
// 只记连接事件/命令下发/对账补发/配置变更/异常；**采集帧不记**（1Hz 会把事件冲掉）。
// logger 自身永不抛异常，写盘失败静默降级，绝不影响联动主流程。
const { createLogger } = require('./core/logger.js');
const appLog = createLogger({ dir: () => appPaths.fanLogDir() });
// 阶段 1：5 套配置的默认值/normalize/读取集中到 core/config-store.js（纯搬移）。
const {
  DEFAULT_CONN_CONFIG, DEFAULT_ALARM_CONFIG, ALARM_V_MAX,
  DEFAULT_FAN_THRESHOLD, DEFAULT_FAN_RELAY,
  normalizeConnConfig, normalizeAlarmConfig, normalizeFanThresholdConfig,
  normalizeFanRelayConfig, normalizeFloatView, readJsonConfig
} = require('./core/config-store.js');
// 阶段 1：worker 子进程启动与 stdout 行解析集中到 core/worker-manager.js（纯搬移）。
const { createWorkerManager } = require('./core/worker-manager.js');
const workerManager = createWorkerManager({
  execPath: process.execPath,
  workerPath: path.join(__dirname, 'src', 'serial-worker.js')
});
// 阶段 1：CSV 落盘集中到 core/csv-store.js（纯搬移，保持同步写）。
// 阶段 1：双窗口广播配对抽到 windows/broadcast.js（抽取#4，频道名不改）。
const { createBroadcaster } = require('./windows/broadcast.js');
const broadcaster = createBroadcaster({
  sendToMain: (channel, payload) => sendToRenderer(channel, payload),
  sendToFloat: (channel, payload) => {
    if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send(channel, payload);
  },
  isFloatAlive: () => !!(floatWin && !floatWin.isDestroyed())
});
// 阶段 1：硬件对账判定逻辑抽到 core/fan-reconcile.js（纯函数，main.js 保留副作用）。
const fanReconcile = require('./core/fan-reconcile.js');
const { createCsvStore } = require('./core/csv-store.js');
const csvStore = createCsvStore({
  csvDir: () => appPaths.csvDir(),
  onMessage: m => {
    // 阶段 3：CSV 打开/写失败此前只在界面提示条闪 6 秒，出了现场就查不到了，这里留痕。
    if (m && m.type === 'error') appLog.error('CSV', m.msg);
    if (m && m.type === 'csv') appLog.info('CSV', '新建采集文件', { file: m.file });
    sendToRenderer(CH.WORKER_MESSAGE, m);
  },
  getFanState: () => (fanController ? fanController.getState() : null)
});

let win = null;
let worker = null;
let floatWin = null;   // 悬浮监测球窗口
// 正在走真正的退出流程：此时主窗口 close 不再被拦截（区别“关闭窗口只是隐藏”）。
let quitting = false;
let tray = null;       // 系统托盘：主窗口隐藏后仍能看到程序在运行并退出
// P1-3：主动停止/退出时置位，标记随后到达的 worker exit 是“预期内”的。
// 预期退出不得当作数据源中断，否则会重启 5s 超时定时器，在 shutdownDone 后误报 DATA_TIMEOUT/FAULT。
let expectedExit = false;

// 主窗「占比自适应」：目标宽 = max(设计物理尺寸反算的 DIP, 工作区宽 × MIN_WORKAREA_RATIO)，
// 高按 MAIN_PHYS_W:MAIN_PHYS_H 推算，再等比收进工作区（沿用 esd-multimon 的 fit 兜底）。
// 屏幕越大窗口越大、占工作区宽稳定 80%；同一物理屏不同缩放档位收敛到同一物理尺寸。
// zoom 随 dipW 同比缩放，CSS 视口宽度仍恒定 UI_BASE_W，布局比例不变、小屏不被裁切。
const MAIN_PHYS_W = 1358, MAIN_PHYS_H = 835, UI_BASE_W = 1087;
const MAIN_ASPECT = MAIN_PHYS_W / MAIN_PHYS_H;
const UI_BASE_H = UI_BASE_W / MAIN_ASPECT;   // 668.55 CSS px，与 1087×668 设计版面同宽高比
const MIN_WORKAREA_RATIO = 0.8;
// 「界面高度过于小」保护：内容区宽高比超过设计比例 ×1.2（≈1.95，如 21:9 带鱼屏 2.33）时，
// 动态布局会把版面横向拉扁、纵向挤压，改回 1087×668 等比居中保留原比例。16:9(1.78)/16:10(1.6)/4:3(1.33) 均不受影响。
const DESIGN_ASPECT = UI_BASE_W / UI_BASE_H;
const MAX_DYNAMIC_ASPECT = DESIGN_ASPECT * 1.2;
function mainMetrics() {
  const d = screen.getPrimaryDisplay();
  const scale = d.scaleFactor || 1;
  const wa = d.workArea;
  const targetW = Math.max(Math.round(MAIN_PHYS_W / scale), Math.round(wa.width * MIN_WORKAREA_RATIO));
  const targetH = Math.round(targetW / MAIN_ASPECT);
  // 外框余量（DIP）：边框/标题栏实测约 6/29（100% 时，按 scale 反算）；
  // 另有 removeMenu() 把菜单栏空间还给内容区、使 content 比构造 height 多出的固定 20 DIP。
  // 不把这两段算进 fit 与居中坐标，窗口放大到工作区 80% 后外框会顶出工作区被任务栏遮挡。
  const frameW = Math.max(2, Math.round(6 / scale));
  const frameH = Math.max(2, Math.round(29 / scale)) + 20;
  const fit = Math.min(1, (wa.width - frameW) / targetW, (wa.height - frameH) / targetH);
  const dipW = Math.max(320, Math.round(targetW * fit));
  const dipH = Math.max(240, Math.round(targetH * fit));
  return {
    scale, wa, dipW, dipH,
    zoom: dipW / UI_BASE_W,
    // x/y 是窗口外框左上角，按外框尺寸居中，保证 bounds 完整落在工作区内
    x: wa.x + Math.round((wa.width - (dipW + frameW)) / 2),
    y: wa.y + Math.round((wa.height - (dipH + frameH)) / 2)
  };
}

// 方案 A：窗口允许最大化/拖动后，把设计版面(1087×668 CSS px)等比缩放到「刚好填满内容区」。
// zoom = min(内容宽/UI_BASE_W, 内容高/UI_BASE_H)，CSS 视口宽高必 ≥ 版面宽高，.screen 由 body 居中；
// 设计尺寸下两个比值相等，与 mainMetrics().zoom 完全一致，最大化/还原切换时 zoom 连续无跳变。
// 宽高比与屏幕不符时只多出左右或上下深色留边，版面内部比例在任何工作区比例下都不变。
let mainZoom = 1;
function fitZoomToWindow(){
  if(!win || win.isDestroyed()) return;
  const [cw, ch] = win.getContentSize();
  if(!(cw > 0 && ch > 0)) return;
  const z = Math.min(cw / UI_BASE_W, ch / UI_BASE_H);
  if(z > 0){ mainZoom = z; win.webContents.setZoomFactor(z); }
}

// 双模式布局：常态/过扁窗口 = 1087×668 等比居中（跨工作区比例版式一致）；
// 仅最大化/全屏且宽高比不过大时 = 无留边动态布局（连接栏自然摆列、两模块恒 1.1:1）。
// 与 fitZoomToWindow 共用同一 zoom 公式，切换只是渲染层一次 class 变化，zoom 连续无跳变。
function broadcastLayoutMode(){
  if(!win || win.isDestroyed()) return;
  const [cw, ch] = win.getContentSize();
  const aspect = (cw > 0 && ch > 0) ? cw / ch : DESIGN_ASPECT;
  const full = win.isMaximized() || win.isFullScreen();
  const dynamic = full && aspect <= MAX_DYNAMIC_ASPECT;
  win.webContents.send(CH.LAYOUT_MODE, { dynamic, full, aspect });
}

// 悬浮球「占比自适应」：与主窗保持设计时的相对比例（FLOAT_PHYS_W/MAIN_PHYS_W ≈ 14.7%），
// 基准宽(DIP) = max(设计基准/scale, 工作区宽 × MIN_WORKAREA_RATIO × FLOAT_PHYS_W/MAIN_PHYS_W)。
// 屏幕/工作区越大悬浮球越大，同一物理屏不同缩放档位也收敛到同一物理尺寸；
// zoom 随 dipW 同比缩放，CSS 视口仍恒定 FLOAT_PHYS_W×FLOAT_PHYS_H，float.html 布局零改动；
// float-drag-by 的「CSS px → DIP」换算同样复用 floatZoom，拖拽仍与鼠标 1:1。
//
// 用户放大系数 floatUserScale ∈ [1, 4/3]：右下角手柄拖拽在「占比基准」之上最多再放大 1/3，
// 持久化到 ESD-CONFIG/float-view-config.json。换显示器/改缩放时基准按新占比重算、系数保留叠加，
// 尺寸 floatDipW = round(基准 × 系数)，zoom 随之同比，CSS 视口仍恒定 → 内容与拖拽手感都不变。
const FLOAT_PHYS_W = 200;   // 设计基准（也等于 CSS 视口宽）
const FLOAT_PHYS_H = 112;
const FLOAT_ASPECT = FLOAT_PHYS_W / FLOAT_PHYS_H;
const FLOAT_MAX_USER_SCALE = 4 / 3;   // 最多在占比基准上再放大 1/3
let floatDipW = FLOAT_PHYS_W, floatDipH = FLOAT_PHYS_H, floatBaseW = FLOAT_PHYS_W;
let floatZoom = 1, floatScale = 1, floatUserScale = 1;
function floatViewCfgPath(){ return appPaths.floatViewConfigPath(); }
function loadFloatUserScale(){
  // 阶段 1：改用统一 readJsonConfig，并补齐 float-view 缺失的 legacy 回退。
  const cfg = readJsonConfig(
    floatViewCfgPath(),
    appPaths.legacyConfigPath(appPaths.FILES.floatView),
    o => normalizeFloatView(o, FLOAT_MAX_USER_SCALE),
    { userScale: 1 }
  );
  return cfg.userScale;
}
function saveFloatUserScale(s){
  try {
    const p = floatViewCfgPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ userScale: Math.round(s * 1000) / 1000 }, null, 2), 'utf8');
    appLog.info('配置', '保存悬浮球缩放', { userScale: Math.round(s * 1000) / 1000 });
  } catch (e) {
    appLog.error('配置', '保存悬浮球缩放失败', { error: e.message });
  }
}
floatUserScale = loadFloatUserScale();
function recomputeFloatMetrics(){
  const d = screen.getPrimaryDisplay();
  floatScale = d.scaleFactor || 1;
  const wa = d.workArea;
  floatBaseW = Math.max(Math.round(FLOAT_PHYS_W / floatScale),
                        Math.round(wa.width * MIN_WORKAREA_RATIO * (FLOAT_PHYS_W / MAIN_PHYS_W)));
  floatDipW = Math.round(floatBaseW * floatUserScale);
  floatDipH = Math.round(floatDipW / FLOAT_ASPECT);
  floatZoom = floatDipW / FLOAT_PHYS_W;
}

// ---------- 数据根目录 ----------
// 打包后统一放 exe 同级目录，双击免安装版运行即可在程序旁直接看到 CSV / 配置 / 日志；
// 开发时仍放项目根目录，方便就地查看。
// 阶段 1：路径真源已迁至 core/paths.js，此处保留同名薄封装，main.js 其余调用点零改动。
function dataRoot() { return appPaths.dataRoot(); }
// 更早版本把数据放在 userData（%APPDATA%\<应用名>）；仅用于「读取回退」，
// 避免升级后用户已保存的报警配置丢失（首次保存时即写入 exe 同级新位置）。
function legacyRoot() { return appPaths.legacyRoot(); }

// ---------- 传感器连接配置（ESD-CONFIG/connection-config.json） ----------
// 顶部连接区（连接类型/服务器IP/端口/从站/轮询/CSV/串口/波特率）此前不保存，
// 重启后全部回到界面默认值。现在「开始采集」时随本次使用的参数写盘，
// 下次启动自动回显；广播 conn-config 供主界面回填与后续会话同步。
function connectionConfigPath() {
  return appPaths.connectionConfigPath();
}
let connConfig = loadConnConfig();
function loadConnConfig() {
  // 阶段 1：改用统一 readJsonConfig（原 conn 已有 legacy 回退，行为一致）。
  return readJsonConfig(
    connectionConfigPath(),
    path.join(legacyRoot(), 'ESD-CONFIG', 'connection-config.json'),
    normalizeConnConfig,
    DEFAULT_CONN_CONFIG
  );
}
function broadcastConnConfig() {
  sendToRenderer(CH.CONN_CONFIG, connConfig);
}
function saveConnConfig(cfg) {
  connConfig = normalizeConnConfig(cfg);
  try {
    const p = connectionConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(connConfig, null, 2), 'utf8');
    appLog.info('配置', '保存连接配置', {
      connType: connConfig.connType,
      target: connConfig.connType === 'tcp'
        ? connConfig.tcpHost + ':' + connConfig.tcpPort
        : connConfig.port,
      slave: connConfig.slave,
      interval: connConfig.interval,
      saveCsv: connConfig.saveCsv
    });
  } catch (err) {
    appLog.error('配置', '保存连接配置失败', { error: err.message });
    sendToRenderer(CH.WORKER_MESSAGE, { type: 'error', msg: '保存连接配置失败：' + err.message });
  }
  broadcastConnConfig();
}

// ---------- CSV 本地存储 ----------
// 阶段 1：CSV 逻辑已迁至 core/csv-store.js，以下薄封装保证 main.js 其余调用点零改动。
function openCsv() { return csvStore.openCsv(); }
function closeCsv() { return csvStore.closeCsv(); }
function appendCsv(d) { return csvStore.appendCsv(d); }
function writeFanEventRow(state, event) { return csvStore.writeFanEventRow(state, event); }

// ---------- 报警配置（主进程持有真源，广播到两个窗口） ----------
// 打包后放 exe 同级的 ESD-CONFIG 目录；开发时放项目根目录。
// 阈值同时用于判级（gradeByVoltage）与风机启动线（fanController.config.startV），
// 保证"红色阈值 = 风机触发线"这一 2.0 语义在阈值可配置后依然成立。
function alarmConfigPath() {
  return appPaths.alarmConfigPath();
}

let alarmConfig = loadAlarmConfig();
function loadAlarmConfig() {
  // 阶段 1：改用统一 readJsonConfig（原 alarm 已有 legacy 回退，行为一致）。
  return readJsonConfig(
    alarmConfigPath(),
    path.join(legacyRoot(), 'ESD-CONFIG', 'alarm-config.json'),
    normalizeAlarmConfig,
    DEFAULT_ALARM_CONFIG
  );
}

// 上一帧报警等级，用于蜂鸣边沿触发（主进程判级，故边沿状态也在主进程维护）
let lastAlarmLevel = 0;

// 把报警阈值映射成 esd-rules 的 levels 参数
function alarmLevels(cfg) {
  return { level1: cfg.t1, level2: cfg.t2, level3: cfg.t3 };
}

// P1-2：停止线派生规则 deriveFanStopV 定义在 esd-rules.js（判级唯一真源），此处直接使用。
// 红色阈值即风机启动线；停止线按 t3 同步下移，恒满足 1 <= stopV < startV，杜绝振荡。

// ---------- 风机阈值配置（启动线/停止线可独立配置） ----------
// manualSet=false（默认）：启动线跟随报警红色阈值 t3、停止线按 t3 派生；
// manualSet=true：一旦用户在界面手改过风机阈值，即脱离 t3 独立保存，互不影响。
function fanThresholdConfigPath() {
  return appPaths.fanThresholdConfigPath();
}
let fanThresholdConfig = loadFanThresholdConfig();
function loadFanThresholdConfig() {
  // 阶段 1：改用统一 readJsonConfig，并补齐 fan-threshold 缺失的 legacy 回退。
  return readJsonConfig(
    fanThresholdConfigPath(),
    path.join(legacyRoot(), 'ESD-CONFIG', 'fan-threshold-config.json'),
    normalizeFanThresholdConfig,
    DEFAULT_FAN_THRESHOLD
  );
}

/** 把当前生效的风机阈值写入状态机：跟随模式用 t3 派生，手动模式用独立值。 */
function syncFanThresholdsToController() {
  if (fanThresholdConfig.manualSet) {
    fanController.config.startV = fanThresholdConfig.startV;
    fanController.config.stopV = fanThresholdConfig.stopV;
  } else {
    fanController.config.startV = alarmConfig.t3;
    fanController.config.stopV = deriveFanStopV(alarmConfig.t3);
  }
}

/** 广播配置到两个窗口 + 同步风机启动线/停止线。 */
function applyAlarmConfig(cfg, broadcast) {
  alarmConfig = normalizeAlarmConfig(cfg);
  // 仅当风机阈值处于"跟随"模式时，报警 t3 变更才连带改启动/停止线。
  syncFanThresholdsToController();
  if (broadcast) {
    broadcastAlarmConfig();
    // P1-4：阈值变更可能改了 startV/stopV，命令级同步广播 fan-state，
    // 让主界面 fanbar 的启动线/停止线立即刷新（不等下一次状态变化）。
    broadcastFanState(fanController.getState());
    broadcastFanThresholdConfig();
  }
}

function broadcastFanThresholdConfig() {
  sendToRenderer(CH.FAN_THRESHOLD_CONFIG, {
    startV: fanController.config.startV,
    stopV: fanController.config.stopV,
    manualSet: fanThresholdConfig.manualSet
  });
}

function broadcastAlarmConfig() {
  broadcaster.toBoth(CH.ALARM_CONFIG, CH.FLOAT_ALARM_CONFIG, alarmConfig);
}

// ---------- 离子风机联动（模拟验证版） ----------
// 点动开豁免：点一下开保持，直到点动关/切模式/停机/新一轮采集复位。
// 声明提前到 broadcastFanState 之前，避免状态机初始化回调先广播时触发暂时性死区。
let testHoldOn = false;

// 广播风机状态到主界面与悬浮球；两处 UI 只做展示，不参与判级。
// 附带 jogHold 让界面如实显示「点动试开中」，避免强关模式下风机实转却显示强制关闭。
function broadcastFanState(state) {
  const s = Object.assign({}, state, { jogHold: testHoldOn });
  broadcaster.toBoth(CH.FAN_STATE, CH.FLOAT_FAN_STATE, s);
}

// ---------- 风机继电器配置（ESD-CONFIG/fan-relay-config.json） ----------
// enabled=true 用真实 TCP 继电器执行器；false 回退到模拟执行器（无硬件也能演示）。
function fanRelayConfigPath() {
  return appPaths.fanRelayConfigPath();
}
let fanRelayConfig = loadFanRelayConfig();
function loadFanRelayConfig() {
  // 阶段 1：改用统一 readJsonConfig，并补齐 fan-relay 缺失的 legacy 回退。
  return readJsonConfig(
    fanRelayConfigPath(),
    path.join(legacyRoot(), 'ESD-CONFIG', 'fan-relay-config.json'),
    normalizeFanRelayConfig,
    DEFAULT_FAN_RELAY
  );
}

/** 按配置创建执行器：enabled=true 用 TCP 继电器，否则用模拟执行器。 */
function createFanTransport(cfg) {
  if (cfg.enabled) {
    const t = new TcpFanTransport({
      host: cfg.host,
      port: cfg.port,
      slaveId: cfg.slaveId,
      doIndex: cfg.doIndex,
      invertLogic: cfg.invertLogic,
      connectTimeout: cfg.connectTimeout,
      reconnectMs: cfg.reconnectMs,
      logDir: path.join(dataRoot(), 'ESD-FanLog'),
      onCommandLog: entry => {
        // 阶段 3：命令下发留痕（fan.log 只记动作本身，这里额外记成功/失败与原因）。
        appLog.info('风机指令', '下发 ' + (entry && entry.action ? entry.action : '?'), {
          ok: entry && entry.ok !== false,
          reason: entry && entry.reason,
          error: entry && entry.error
        });
        sendToRenderer(CH.FAN_COMMAND, entry);
      }
    });
    // 用 'log' 而非 'status'：渲染层把 status 当连接态处理（读 msg.connected），
    // 不带 connected 的 status 会把「连接中…」误打回「未连接」，造成按钮状态抖动。
    sendToRenderer(CH.WORKER_MESSAGE, {
      type: 'log',
      msg: '风机执行器：TCP 继电器 ' + cfg.host + ':' + cfg.port + ' DO' + cfg.doIndex
    });
    appLog.info('风机', '创建执行器：TCP 继电器', {
      host: cfg.host, port: cfg.port, doIndex: cfg.doIndex, slaveId: cfg.slaveId, invertLogic: cfg.invertLogic
    });
    return t;
  }
  appLog.info('风机', '创建执行器：模拟（未启用真实继电器）');
  return new MockFanTransport({
    logDir: path.join(dataRoot(), 'ESD-FanLog'),
    onCommandLog: entry => {
      appLog.info('风机指令', '下发 ' + (entry && entry.action ? entry.action : '?') + '（模拟）', {
        ok: entry && entry.ok !== false,
        reason: entry && entry.reason,
        logError: entry && entry.logError
      });
      sendToRenderer(CH.FAN_COMMAND, entry);
    }
  });
}

let fanTransport = createFanTransport(fanRelayConfig);

// 单个全局状态机实例：所有数据帧串行驱动它，避免多实例状态漂移。
const fanController = new FanController({
  rules: esdRules,
  config: {
    startV: 1500, stopV: 1200, tOnMs: 100, tOffMs: 300,
    tMaxRunMs: 60000, tDataTimeoutMs: 5000, cmdRetry: 3,
    faultRecoverMs: 8000
  },
  transport: fanTransport,
  // 点动保持的语义是「点一下保持开、状态机 state 仍是 OFF」，仅在 OFF 时才有意义。
  // 状态机一旦因「自动判级/故障/超时」离开 OFF，说明联动已正式接管风机，必须清 testHoldOn：
  // 否则联动停止回到 OFF 后 testHoldOn 残留，fanExpectedOn() 恒 true → 对账永不补停、
  // 界面误判「期望开机但实际停机」。用户主动操作（点动关/切模式/采集复位）走各自的清除点，
  // 这里兜住所有「非用户主动」的状态迁移，二者互补。
  // 注：START_PENDING 是可取消中间态（电压回落即回 OFF），保留点动豁免，故不在此清除。
  onStateChange: (state, change) => {
    // 阶段 3：状态迁移留痕。_setState 在「状态变化」或「仅原因变化」时都会回调，
    // 而部分 reason 带实时电压（如「红色预警确认中：1520 V」），可能逐帧变化；
    // 因此状态真正迁移记 info，仅原因变化降到 debug（默认 minLevel=info 会丢弃），避免 1Hz 刷屏。
    if (!change || change.from !== change.to) {
      appLog.info('风机状态', (state && state.state) + ' · ' + (state && state.mode), {
        from: change && change.from, reason: state && state.reason
      });
    } else {
      appLog.debug('风机状态', '原因变化 · ' + (state && state.state), { reason: state && state.reason });
    }
    if (testHoldOn && state.state !== 'OFF' && state.state !== 'START_PENDING') {
      clearTestHold();
      refreshHwExpected();
    }
    // 待机期间继电器 TCP 常被串口服务器空闲断开；进入启动确认期即预热重连，
    // 利用 tOnMs 确认窗口让链路就绪，避免确认期满发启动帧时「连接未就绪」误进 FAULT。
    if (state.state === 'START_PENDING' && fanTransport && typeof fanTransport.warmUp === 'function') {
      fanTransport.warmUp();
    }
    broadcastFanState(state);
  },
  onEvent: event => {
    // 阶段 3：联动事件留痕（与 CSV 事件行同源，便于无界面时回溯）。
    appLog.info('风机事件', (event && event.type) + ' · ' + (event && event.message), {
      state: event && event.state,
      mode: event && event.mode
    });
    writeFanEventRow(fanController.getState(), event);
    broadcastFanState(fanController.getState());
  }
});

// 启动时把已保存的阈值同步到风机启动线/停止线（此处 fanController 已创建）。
// 跟随模式取 t3 派生值；手动模式取用户上次保存的独立值。
syncFanThresholdsToController();

// 停止采集 / 退出时统一做安全停机，清掉数据源超时定时器。
function stopFanSafely() {
  if (!fanController || fanController.shutdownDone) return;  // 避免 quit 与 before-quit 重复写安全位
  appLog.info('风机', '安全停机开始', { state: fanController.getState().state });
  expectedExit = true;   // P1-3：接下来 worker 的 exit 是本次主动停止导致的，属预期内
  clearTestHold();       // 退出不豁免点动，确保停机帧发出、对账不再放行
  refreshHwExpected();  // 点动保持期间 expectedOn=true，退出后立即刷新，避免界面残留「状态不一致」
  fanController.onSourceStatus(false);
  fanController.shutdown();
  // 真实 TCP 执行器：停机帧已同步写出，稍等再关连接，确保数据到达设备。
  if (hwPollTimer) { clearTimeout(hwPollTimer); hwPollTimer = null; }  // 停止硬件轮询
  hwPollGen++;   // 在途读回调不再广播/排队
  // 必须捕获当前执行器：延时闭包若直接引用全局 fanTransport，
  // 用户快速「停止→开始采集」时会把新会话刚重建的执行器误销毁。
  const oldTransport = fanTransport;
  if (oldTransport && typeof oldTransport.destroy === 'function') {
    setTimeout(function () { oldTransport.destroy(); }, 200);
  }
}

/**
 * 开始采集 = 新的一次联动会话，先做会话级复位（不管上一会话风机处于什么状态）：
 *   清 testHoldOn / 对账冷却 → 重建被 destroy 的执行器 → 状态机复位到
 *   auto + OFF（清 FAULT 闭锁、退出锁）→ 重启 1Hz 读 DO 对账 → 广播状态。
 * 状态机自身不发停机帧；存在点动保持/开启态残留时由主进程直接向执行器补一帧安全对齐
 * （不经 _command，避免 TCP 未就绪时开局误进 FAULT），1Hz 对账继续兜底。
 */
function resetFanForNewSession() {
  const jogHold = testHoldOn;     // 复位前是否处于「点动开保持」（风机实际在转，state 却是 OFF）
  appLog.info('风机', '新会话复位', { jogHold: jogHold });
  clearTestHold();
  lastReconcileStopAt = 0;
  if (fanController.shutdownDone) {
    // 上次「停止采集」已 destroy 执行器；重建并挂回状态机，否则新会话控制指令无处可发。
    fanTransport = createFanTransport(fanRelayConfig);
    fanController.transport = fanTransport;
  }
  const r = fanController.resetForNewSession();
  if (hwPollTimer == null) startHardwarePolling();   // 上次停止已终止轮询链，重新起链
  // 点动开是「点一下保持开」：只清 testHoldOn 不够，硬件触点仍闭合。若把清场完全
  // 交给 1Hz 读 DO 对账，2.5s 宽限 / 5s 冷却 / 偶发读失败都会把补停拖后，风机一直转
  // 而界面已是「自动待机」，观感就是「没切自动、不会联动」。这里直接走执行器当场补一帧
  // 停机（不经状态机，TCP 未就绪只记日志、不会误进 FAULT），让自动判级从干净待机开始；
  // 1Hz 对账继续兜底。上一会话本来处于开启态时同样先对齐硬件。
  if (jogHold || r.wasOn) alignFanHardwareSafe('新一轮采集：清除点动保持/开启态，硬件安全对齐');
  refreshHwExpected();   // 旧快照的 expectedOn 还是点动保持时的 true，立即刷新
  broadcastFanState(r.state);
  if (jogHold || r.wasOn) {
    sendToRenderer(CH.WORKER_MESSAGE, {
      type: 'log', msg: jogHold
        ? '新一轮采集：已清除点动保持并复位为自动待机，硬件已当场对齐'
        : '风机联动已从上一会话的开启态复位为自动待机，硬件状态由 1Hz 对账校准'
    });
  }
}

// 运行期应用继电器配置：先安全停机（避免换连接时风机失控）→ 换执行器 → 写盘 → 广播。
function applyFanRelayConfig(cfg) {
  fanRelayConfig = normalizeFanRelayConfig(cfg);
  appLog.info('配置', '应用继电器配置', {
    enabled: fanRelayConfig.enabled, host: fanRelayConfig.host, port: fanRelayConfig.port,
    doIndex: fanRelayConfig.doIndex, slaveId: fanRelayConfig.slaveId, invertLogic: fanRelayConfig.invertLogic
  });
  // 1) 若风机在开，先发停机帧到"旧"地址，否则换了 IP 后旧设备会一直转。
  try { fanController.turnOffForReconfig(); } catch (e) {
    appLog.warn('配置', '换配置前停机帧异常', { error: e.message });
  }
  // 2) 关闭旧连接
  if (fanTransport && typeof fanTransport.destroy === 'function') fanTransport.destroy();
  // 3) 用新配置重建执行器，并让状态机指向它
  fanTransport = createFanTransport(fanRelayConfig);
  fanController.transport = fanTransport;
  // 4) 写盘
  try {
    const p = fanRelayConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(fanRelayConfig, null, 2), 'utf8');
  } catch (err) {
    appLog.error('配置', '保存继电器配置失败', { error: err.message });
    sendToRenderer(CH.WORKER_MESSAGE, { type: 'error', msg: '保存继电器配置失败：' + err.message });
  }
  // 5) 广播新配置与状态（simulated 标志随之刷新）
  clearTestHold();
  broadcastFanRelayConfig();
  broadcastFanState(fanController.getState());
  startHardwarePolling();   // 执行器已换，轮询指向新连接
}

function broadcastFanRelayConfig() {
  sendToRenderer(CH.FAN_RELAY_CONFIG, fanRelayConfig);
}

// ---------- 硬件状态反馈与对账 ----------
// 继电器是锁存的：写帧成功 / 程序重启 / 异常退出 时，触点可能仍保持闭合，
// 而软件状态机 state 只是"意图"。每秒读一次 DO 真实状态，让界面显示真实值，
// 并在"软件期望停机但硬件仍闭合"时自动补发停机帧（强电安全优先）。
const HW_POLL_MS = 1000;
// 阶段 1：ON_STATES 与宽限/冷却/连续拍数常量已迁至 core/fan-reconcile.js（唯一真源）。
// testHoldOn 已在 broadcastFanState 之前声明（见文件上方），此处不再重复声明。
let lastReconcileStopAt = 0;
let lastReconcileStartAt = 0;      // 最近一次补发开机帧时刻（补开冷却基准）
let expectOnMissStreak = 0;        // 「期望开机但 DO 断开」连续拍数，达标才补开
let hwPollTimer = null;
let lastHwSnapshot = null;

/** 软件当前是否"期望风机在转"（含点动保持）。判定委托 core/fan-reconcile.js。 */
function fanExpectedOn() {
  return fanReconcile.isExpectedOn(fanController.getState(), testHoldOn);
}

/**
 * 手动指令待重发期间，软件 state 已切到强开/强关，但指令还在等继电器 TCP 重连，
 * 硬件 DO1 尚未反映新意图——这是已知暂态，不是真正的软硬件脱节。
 * 若照常判 mismatch 会弹「期望开机但风机实际已停」的误导性红色告警（用户截图场景）。
 * 这里标记豁免，改由界面显示「指令重发中」，待 1Hz 轮询补发成功后自动消除。
 */
function manualPending() {
  return fanReconcile.isManualPending(fanController.getState());
}

/** 广播硬件状态给主界面和悬浮球。 */
function broadcastFanHardware(hw) {
  lastHwSnapshot = hw;
  broadcaster.toBoth(CH.FAN_HARDWARE_STATUS, CH.FLOAT_FAN_HARDWARE, hw);
}

/** 点动豁免变化/会话复位后，立即刷新硬件快照的期望值并重算 mismatch，
 *  避免界面在下一拍轮询前短暂显示「状态不一致」。 */
function refreshHwExpected() {
  if (!lastHwSnapshot) return;
  const pending = manualPending();
  const hw = Object.assign({}, lastHwSnapshot, { expectedOn: fanExpectedOn(), pendingManual: pending });
  // 待重发期间豁免 mismatch（指令在途，非真正脱节），判定委托 core/fan-reconcile.js。
  hw.mismatch = fanReconcile.computeMismatch(hw, hw.expectedOn);
  broadcastFanHardware(hw);
}

/** 对账：期望停机但硬件 DO1 闭合 → 宽限/冷却过后补发停机帧。 */
function reconcileHardware(hw) {
  // 判定委托 core/fan-reconcile.js（含读失败/DO状态/期望态/冷却/宽限窗口）。
  // 宽限语义：只覆盖"刚发过停机帧、尚未读回该帧之后新状态"的小窗口；
  // 读回停机帧之后的状态即解除宽限，据实补停（最多滞后 1 个轮询拍）。
  const now = Date.now();
  const st = fanTransport && typeof fanTransport.status === 'function' ? fanTransport.status() : null;
  if (!fanReconcile.shouldReconcileStop(hw, {
    expectedOn: fanExpectedOn(),
    now,
    lastReconcileStopAt,
    transportStatus: st
  })) return;
  // 到这一步：软件明确期望停机，硬件却闭合，且不在宽限/冷却期 —— 强制补停。
  lastReconcileStopAt = now;
  testHoldOn = false;
  let r = null;
  try { r = fanTransport.turnOff('硬件对账：软件待机但风机实际闭合，自动补发停机'); } catch (e) {
    appLog.error('对账', '补发停机帧抛异常', { error: e.message });
  }
  const ok = !!(r && r.ok);
  // 阶段 3：对账补停是安全关键动作，必须留痕（成功/失败都要记）。
  appLog.warn('对账', '软件待机但硬件仍闭合 → 补发停机帧', {
    ok: ok, error: (r && r.error) || (ok ? '' : '连接未就绪')
  });
  sendToRenderer(CH.WORKER_MESSAGE, {
    // 成功提示用 'log' 而非 'status'：不带 connected 的 status 会被界面当成"连接断开"，
    // 把连接态打回 idle（start/stop 按钮错乱、强开/强关被误恢复显示）。失败仍走 error 提示条。
    type: ok ? 'log' : 'error',
    msg: ok ? '⚠ 检测到风机实际仍闭合（界面待机），已自动补发停机帧'
            : '⚠ 检测到风机实际仍闭合，但补发停机帧失败：' + ((r && r.error) || '连接未就绪')
  });
}

/**
 * 对账（反方向·补开）：期望开机但硬件 DO1 断开 → 连续多拍确认后自动补发开机帧。
 * 治偶发「强开/联动后界面在转、风机实际没启动」：写帧提交成功≠继电器真闭合，
 * 设备 IO 忙/丢帧/链路半死时 DO1 仍断开，旧逻辑只报"状态不一致"不自愈，只能靠
 * 用户再点一次。这里连续若干拍（见 core/fan-reconcile.js 的 RECONCILE_START_MISS）确认后补发 ON 帧并带冷却，
 * 偶发丢帧基本被下一拍自愈；补发后仍断开则保留红色告警提示用户现场检查。
 */
function reconcileStartHardware(hw) {
  // 判定与连续计数委托 core/fan-reconcile.js（连续 N 拍 + 冷却，防单拍误判/刷屏）。
  const verdict = fanReconcile.evaluateReconcileStart(hw, {
    expectedOn: fanExpectedOn(),
    now: Date.now(),
    lastAt: lastReconcileStartAt,
    streak: expectOnMissStreak
  });
  expectOnMissStreak = verdict.streak;
  if (!verdict.shouldStart) return;
  lastReconcileStartAt = verdict.lastAt;
  let r = null;
  try { r = fanTransport.turnOn('硬件对账：软件期望开机但风机实际断开，自动补发开机'); } catch (e) {
    appLog.error('对账', '补发开机帧抛异常', { error: e.message });
  }
  const ok = !!(r && r.ok);
  // 阶段 3：对账补开同样留痕（连续多拍确认后才触发，量小）。
  appLog.warn('对账', '软件期望开机但硬件断开 → 补发开机帧', {
    ok: ok, error: (r && r.error) || (ok ? '' : '连接未就绪')
  });
  sendToRenderer(CH.WORKER_MESSAGE, {
    // 同补停：成功走 log 避免误改连接态；失败走 error 提示条。
    type: ok ? 'log' : 'error',
    msg: ok ? '⚠ 检测到风机实际未启动（界面期望开机），已自动补发开机帧，若仍不转请检查继电器/接线/风机供电'
            : '⚠ 检测到风机实际未启动，但补发开机帧失败：' + ((r && r.error) || '连接未就绪')
  });
}

/**
 * 启动 1Hz 硬件状态轮询（仅真实 TCP 执行器支持读状态）。
 * 串行调度：上一次读完成/失败后才排下一轮，避免 setInterval 与 2s 读超时重叠
 * 产生"上一次读状态尚未完成"的假失败。
 * S508R 3022 口实测偶发返回 Modbus 异常 0x81/0x04，单次失败沿用上次读数并标 stale，
 * 连续 3 次才升级为"硬件：读取失败"，避免界面无意义地频繁闪黄。
 */
// HW_FAIL_ALERT_STREAK 已迁至 core/fan-reconcile.js（唯一真源）。
let hwFailStreak = 0;
let hwPollGen = 0;
function startHardwarePolling() {
  if (hwPollTimer) { clearTimeout(hwPollTimer); hwPollTimer = null; }
  hwPollGen++;
  const gen = hwPollGen;
  if (!fanRelayConfig.enabled || !fanTransport || typeof fanTransport.readDoStatus !== 'function') {
    broadcastFanHardware({ ok: false, simulated: true, error: '模拟模式无硬件状态' });
    return;
  }
  hwFailStreak = 0;
  expectOnMissStreak = 0;   // 重启轮询后重新计数，避免沿用上一会话残值误触发补开
  const poll = function () {
    if (gen !== hwPollGen) return;   // 换执行器/重新起链后，旧链自行终止，避免轮询翻倍
    if (!fanTransport || typeof fanTransport.readDoStatus !== 'function') return;
    fanTransport.readDoStatus(function (r) {
      if (gen !== hwPollGen) return;
      if (r.ok) hwFailStreak = 0; else hwFailStreak++;
      // 阶段 3：只在「连续读失败刚升级为告警」的那一拍记一次，避免 1Hz 刷屏。
      if (!r.ok && hwFailStreak === fanReconcile.HW_FAIL_ALERT_STREAK) {
        appLog.warn('硬件', '连续读 DO 失败，升级为读取失败告警', {
          streak: hwFailStreak, error: r.error
        });
      }
      // 快照构造与 mismatch 判定委托 core/fan-reconcile.js（含 stale 沿用缓存）。
      // 最近一次自动补发时刻随快照下发，供界面 tooltip 自包含展示"已补发（时间）"。
      const hw = fanReconcile.buildHardwareSnapshot(r, {
        expectedOn: fanExpectedOn(),
        pendingManual: manualPending(),
        hwFailStreak,
        lastStartReconcileAt: lastReconcileStartAt,
        lastStopReconcileAt: lastReconcileStopAt
      });
      broadcastFanHardware(hw);
      // 状态存疑(stale)时不做补发，避免用过期读数误动作。
      if (!hw.stale) { reconcileHardware(hw); reconcileStartHardware(hw); }
      // 手动指令待重发：强开/强关/点动时若继电器 TCP 恰好在重连，指令被软失败暂存，
      // 这里借 1Hz 轮询在链路恢复后补发，避免「界面强开但风机没启动」的矛盾状态。
      // 补发成功会广播新状态；不阻塞轮询节奏。
      try {
        if (fanController && typeof fanController.retryPendingManual === 'function') {
          fanController.retryPendingManual();
        }
      } catch (e) {
        // 补发异常不影响硬件轮询链，但必须留痕（阶段 3）：否则「界面强开风机不动」无线索可查。
        appLog.error('风机', '手动指令补发异常', { error: e.message });
      }
      hwPollTimer = setTimeout(poll, HW_POLL_MS);
    });
  };
  hwPollTimer = setTimeout(poll, 0);
}

// 切模式 / 停止采集 / 退出时清除点动保持，允许对账纠正遗留闭合。
function clearTestHold() { testHoldOn = false; }

/**
 * 尽力发一帧停机把硬件对齐到"待机"：直接走执行器，不经状态机 _command，
 * 因此连接未就绪时只记日志、不会把状态机误推进 FAULT；1Hz 对账仍保留兜底。
 */
function alignFanHardwareSafe(reason) {
  if (!fanTransport || typeof fanTransport.turnOff !== 'function') return null;
  try {
    const r = fanTransport.turnOff(reason);
    appLog.info('风机', '硬件安全对齐（补停机帧）', { reason: reason, ok: !!(r && r.ok) });
    return r;
  } catch (e) {
    appLog.warn('风机', '硬件安全对齐抛异常', { reason: reason, error: e.message });
    return null;
  }
}

// 启动硬件状态轮询（1Hz）——放在变量/函数定义之后，避免暂时性死区。
startHardwarePolling();

// 关键：以纯 Node 模式运行子进程的 WORKER_ENV 已随 worker-manager 迁至 core/（阶段 1）。

function createWindow() {
  // 双目标固定：物理内容区 1358x835（与现场截图一致）+ CSS 视口 1087x668。
  // 这样任意系统缩放下：窗口不会超出屏幕、CSS 布局恒定、字体物理大小恒定。
  // 实现：窗口 DIP = 物理目标 / scaleFactor，再用 zoomFactor 把 CSS 视口拉回 1087x668。
  //   scale=1    → DIP 1358x835, zoom 1.2493
  //   scale=1.25 → DIP 1086x668, zoom 0.9991
  //   scale=1.5  → DIP 905x557,  zoom 0.8326
  //   scale=2    → DIP 679x418,  zoom 0.6247
  // 旧方案按 scale 反算锁死物理尺寸，150% 下 CSS 视口缩水到约 905x558 导致排版错乱；
  // 只固定 CSS 视口(DIP)则 200% 下窗口物理膨胀到 2176x1336 超出屏幕被裁切。本版双锁解决。
  const m = mainMetrics();
  const { dipW, dipH } = m;
  win = new BrowserWindow({
    x: m.x, y: m.y,
    width: dipW,
    height: dipH,
    resizable: true,
    maximizable: true,
    title: '静电传感器实时监测工具 2.0',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  win.setContentSize(dipW, dipH);
  win.removeMenu();   // 隐藏 Windows 默认菜单栏（File/Edit/View…），界面不需要
  fitZoomToWindow();
  win.loadFile(path.join(__dirname, 'src', 'index.html'));
  // 某些 Electron 版本在 loadFile 时会重置 zoom，加载完成后再确保一次。
  // 参照 esd-multimon：每次加载按当前窗口内容区动态重算，避免 Chromium 按来源记住上次缩放比例。
  win.webContents.on('did-finish-load', () => {
    if (win && !win.isDestroyed()) {
      fitZoomToWindow();
      broadcastLayoutMode();   // 初始化布局模式（加载完成后渲染层监听已就绪）
      win.webContents.send(CH.ALARM_CONFIG, alarmConfig);
      broadcastFanThresholdConfig();
      broadcastConnConfig();   // 回显上次保存的连接参数
    }
  });
  // P2-18：拦截 Ctrl+滚轮缩放，防止 zoom 被写进 Preferences 破坏双锁排版
  // （body 无滚动需求，拦截不影响任何功能）。
  win.webContents.on('mouse-wheel', (e) => { e.preventDefault(); });
  // 方案 A：尺寸/最大化/全屏变化后重算 zoom，保持 1087×668 版面等比居中。
  // Windows 的 resize 事件可能早于 webContents 内容区更新，故按 60/300/900ms 多次重算
  // （fitZoomToWindow 幂等，重复调用无副作用）；渲染层 resize 也会触发 'ui-fit-zoom' 兜底。
  // 同一批延迟里同步广播布局模式：isMaximized()/getContentSize() 在事件当下可能尚未就绪。
  const scheduleFitZoom = () => {
    [60, 300, 900].forEach(ms => setTimeout(() => {
      fitZoomToWindow();
      broadcastLayoutMode();
    }, ms));
  };
  ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']
    .forEach(ev => win.on(ev, scheduleFitZoom));
  // 像微信：点“×”只隐藏主窗口，程序与悬浮球继续在后台运行；
  // 只有从悬浮球右键“退出”才走真正关闭流程（quitting=true 时放行）。
  win.on('close', e => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
  });
  // 仅真正销毁时置空；hide 不会触发 closed
  win.on('closed', () => { win = null; });
  // 开发时可打开：win.webContents.openDevTools();
}

// 显示/唤出主窗口：点击悬浮球或菜单“显示主界面”时调用
function showMainWindow() {
  if (quitting) return;
  if (!win || win.isDestroyed()) {
    createWindow();
  } else {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
}

// 真正退出：停止采集、关闭 CSV、关掉悬浮球与主窗口，再退出程序
function quitApp() {
  if (quitting) return;
  quitting = true;
  appLog.info('生命周期', '用户退出程序');
  stopWorker();
  closeCsv();
  stopFanSafely();
  if (tray) { tray.destroy(); tray = null; }
  if (floatWin && !floatWin.isDestroyed()) floatWin.close();
  if (win && !win.isDestroyed()) win.close();
  app.quit();
}

// 系统托盘：主窗口点 × 只隐藏，进程与悬浮球继续在后台监测；
// 托盘提供常驻入口和“退出程序”，避免用户找不到进程而反复双击 exe 叠出多套实例。
function createTray() {
  if (tray) return;
  app.getFileIcon(process.execPath, { size: 'small' }).then(icon => {
    if (quitting) return;
    tray = new Tray(icon);
    tray.setToolTip('静电传感器实时监测工具 2.0');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示主界面', click: showMainWindow },
      { type: 'separator' },
      { label: '退出程序', click: quitApp }
    ]));
    tray.on('click', showMainWindow);
  }).catch(() => { /* 取图标失败不影响主流程 */ });
}

// ---------- 悬浮监测球窗口 ----------
// 无边框、透明、置顶、可拖拽；透明区鼠标穿透，仅卡片区可交互。
// 只做 UI 渲染 —— 数据由主进程在收到采集数据时通过 float-data 推送，不额外读取串口。
function createFloatWin() {
  if (floatWin && !floatWin.isDestroyed()) { floatWin.show(); return; }
  recomputeFloatMetrics();   // P1-5：每次创建都按当前 scale 反算 DIP/zoom
  // 首次出现默认停靠主屏右下角：用 workArea（已扣除任务栏）算位置，创建时直接传入 x/y，
  // 避免先居中再移动造成闪烁。workArea 与窗口 x/y 同为 DIP，无需再做 DPI 换算。
  const area = screen.getPrimaryDisplay().workArea;
  const margin = Math.round(24 / floatScale);   // 右下角物理留白恒 24px
  const initX = Math.round(area.x + area.width - floatDipW - margin);
  const initY = Math.round(area.y + area.height - floatDipH - margin);
  floatWin = new BrowserWindow({
    x: initX,
    y: initY,
    width: floatDipW,
    height: floatDipH,
    frame: false,                 // 无边框
    transparent: true,            // 透明背景
    alwaysOnTop: true,            // 置顶
    resizable: false,
    movable: true,
    skipTaskbar: true,            // 不在任务栏显示
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'src', 'float-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  // 更强的置顶层级，全屏应用之上也可见
  floatWin.setAlwaysOnTop(true, 'screen-saver');
  floatWin.loadFile(path.join(__dirname, 'src', 'float.html'));
  floatWin.webContents.setZoomFactor(floatZoom);   // P1-5：loadFile 后立即锁 CSS 视口
  floatWin.setContentSize(floatDipW, floatDipH);
  floatWin.webContents.on('did-finish-load', () => {
    if (floatWin && !floatWin.isDestroyed()) {
      floatWin.webContents.setZoomFactor(floatZoom);   // 防 loadFile 重置 zoom，再锁一次
      floatWin.webContents.send(CH.FLOAT_ALARM_CONFIG, alarmConfig);
    }
  });
  // 默认整窗鼠标穿透并转发 mousemove，由渲染进程按卡片区域动态切换
  floatWin.setIgnoreMouseEvents(true, { forward: true });
  floatWin.on('closed', () => {
    floatWin = null;
    // 主窗口已点 × 隐藏（或已销毁）时，再关闭悬浮球就再无可见界面，直接退出程序。
    if (!quitting && (!win || win.isDestroyed() || !win.isVisible())) quitApp();
  });
}

// 悬浮窗显示/隐藏切换（默认不显示，由主界面按钮开启）
function toggleFloatWin() {
  if (floatWin && !floatWin.isDestroyed()) {
    if (floatWin.isVisible()) floatWin.hide(); else floatWin.show();
  } else {
    createFloatWin();
  }
}

// 向悬浮窗推送一帧数据（kV 原值，换算在渲染层做，与主界面一致）
function sendToFloat(data) {
  if (floatWin && !floatWin.isDestroyed()) floatWin.webContents.send(CH.FLOAT_DATA, data);
}

// ---------- 采集子进程管理 ----------
function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function stopWorker() {
  if (worker && !worker.killed) {
    appLog.info('采集', '停止采集子进程', { pid: worker.pid });
    worker.kill('SIGTERM');
    worker = null;
  }
}

function startWorker(args) {
  expectedExit = false;   // P1-3：新一轮采集开始，之后的 worker 退出不再是“预期内”
  lastAlarmLevel = 0;     // 每次启动采集重置蜂鸣边沿：停止瞬间若正处红色，重启后仍能重新响
  stopWorker();
  appLog.info('采集', '启动采集子进程', { args: (args || []).join(' ') });
  // 阶段 1：spawn + stdout 行解析交给 core/worker-manager.js；业务分发原样保留在回调中。
  worker = workerManager.spawnWorker(args, {
    onLine: msg => {
      if (msg.type === 'status') {
        // 阶段 3：连接事件留痕（连接/断开都是现场排障的关键节点）。
        appLog.info('采集', msg.connected ? '数据源已连接' : '数据源已断开', {
          port: msg.port, msg: msg.msg
        });
        fanController.onSourceStatus(!!msg.connected);  // 数据源在线/离线通知
        if (!msg.connected) lastAlarmLevel = 0;          // 断开后重置蜂鸣边沿
      }
      // 阶段 3：worker 主动上报的 error / warn 留痕；data 帧刻意不记（1Hz 太吵）。
      if (msg.type === 'error') appLog.error('采集', 'worker 上报错误', { msg: msg.msg });
      if (msg.type === 'warn') appLog.warn('采集', 'worker 上报告警', { msg: msg.msg, level: msg.level, miss: msg.miss });
      if (msg.type === 'data' && msg.data) {
        // 判级唯一真源：按用户配置的阈值判级，覆盖设备上报 level
        const g = gradeByVoltage(msg.data.value, alarmLevels(alarmConfig));
        msg.data.level = g.level;
        // 蜂鸣边沿：等级变化（升级或降级）都响，黄1声/橙2声/红3声随指令带上等级；持续同级、降到 0（正常）不响
        if (g.level !== lastAlarmLevel && g.level >= 1 && alarmConfig.beep) {
          sendToRenderer(CH.ALARM_BEEP, { level: g.level, absVolt: g.absVolt });
        }
        lastAlarmLevel = g.level;
        fanController.onFrame(msg.data, g.level, g.absVolt);
        appendCsv(msg.data);          // 主进程直接落盘，不依赖界面
        sendToFloat(msg.data);        // 推送到悬浮监测球（含 level，悬浮球据此配色）
      }
      sendToRenderer(CH.WORKER_MESSAGE, msg);
    },
    onParseError: line => {
      appLog.warn('采集', 'worker 消息解析失败', { line: line });
      sendToRenderer(CH.WORKER_MESSAGE, { type: 'error', msg: '消息解析失败：' + line });
    },
    onStderr: text => {
      appLog.error('采集', 'worker stderr', { text: text.trim() });
      sendToRenderer(CH.WORKER_MESSAGE, { type: 'error', msg: '[worker] ' + text.trim() });
    },
    onExit: code => {
      // P1-6 worker 重启竞态：仅当退出的正是当前全局引用指向的进程时才处理。
      // 旧进程 exit 不得清空已被新进程替换的 worker 引用，也不得误触发风机数据源中断。
      if (!worker || worker.pid !== exitedPid) return;
      appLog.info('采集', '采集子进程退出', { code: code, expected: expectedExit });
      // P1-3：仅“意外退出”才当作数据源中断。主动停止时 stopFanSafely() 已置 expectedExit=true，
      // 此处跳过 onSourceStatus(false)，避免重启 5s 定时器 → 6 秒后误报 DATA_TIMEOUT/FAULT。
      if (!expectedExit) fanController.onSourceStatus(false);
      sendToRenderer(CH.WORKER_MESSAGE, { type: 'status', connected: false, msg: '采集进程已退出（code ' + code + '）' });
      worker = null;
    }
  });
  // P1-6：捕获本次子进程身份，供 onExit 回调做竞态判定（闭包引用 exitedPid）。
  const exitedPid = worker.pid;
}

// ---------- IPC ----------
// 阶段 3：版本信息（界面「关于」用）。app.getVersion() 读 package.json 的 version，
// 是唯一真源——发版只需改 package.json，界面与日志自动跟随，不会出现两处版本号不一致。
ipcMain.handle(CH.APP_VERSION, () => ({
  version: app.getVersion(),
  electron: process.versions.electron,
  node: process.versions.node,
  packaged: app.isPackaged
}));

// 方案 A 收敛保险：渲染层 resize 时通知主进程按「当前内容区绝对尺寸」重算 zoom。
// 直接用 fitZoomToWindow()（幂等），不用「当前 zoom × 视口比值」增量式公式：
// setZoomFactor 后渲染层视口更新有延迟，连续 resize 会被重复乘系数导致 zoom 发散。
ipcMain.on(CH.UI_FIT_ZOOM, () => {
  if(!win || win.isDestroyed()) return;
  fitZoomToWindow();
});

ipcMain.on(CH.LIST_PORTS, () => {
  // 列举串口用一个短命子进程，结果一次性回传。
  // 阶段 1：改用 core/worker-manager.js 的 spawnWorker（onLine 收集 ports，onClose 回传）。
  let ports = [];
  workerManager.spawnWorker(['--list'], {
    onLine: m => { if (m.type === 'ports') ports = m.ports; },
    onClose: () => { if (win) win.webContents.send(CH.PORTS_LIST, ports); }
  });
});

// ---------- 串口服务器 TCP「测试连接」 ----------
// 探测逻辑抽在 src/sensor-tcp-probe.js：复用真实采集子进程（同一套采集帧/切帧/解析），
// 短命跑一次，收到一帧合法传感器数据即成功；超时或连接失败给出可排查的诊断。
ipcMain.handle(CH.SENSOR_TCP_TEST, (e, cfg) => probeSensorTcp(cfg));

function handleStartSession(e, cfg) {
  appLog.info('采集', '开始采集', {
    mock: !!cfg.mock, connType: cfg.connType, saveCsv: !!cfg.saveCsv
  });
  if (cfg.saveCsv) openCsv(); else closeCsv();
  // 连接参数随每次开始采集写盘，重启后界面自动回显（ESD-CONFIG/connection-config.json）。
  // 模拟模式（cfg.mock）不保存，避免把演示参数写进真实连接配置。
  if (!cfg.mock) { try { saveConnConfig(cfg); } catch (e2) {
    appLog.error('配置', '保存连接配置抛异常', { error: e2.message });
  } }
  // 新会话一律复位到「自动 + 待机」，并修好上次停止采集留下的执行器/轮询/退出锁。
  resetFanForNewSession();
  let args;
  if (cfg.mock) {
    args = ['--mock'];
  } else if (cfg.connType === 'tcp') {
    // 串口服务器 TCP 透明传输：IP + 端口 + 从站地址（波特率由串口服务器侧配置，不在此传）
    args = ['--tcp-host', cfg.tcpHost,
            '--tcp-port', String(cfg.tcpPort || 4001),
            '--slave', String(cfg.slave || 1),
            '--interval', String(cfg.interval || 1000)];
  } else {
    args = ['--port', cfg.port, '--baud', String(cfg.baud || 115200), '--slave', String(cfg.slave || 1),
            '--interval', String(cfg.interval || 1000)];
  }
  startWorker(args);
}
function handleStopSession() {
  appLog.info('采集', '停止采集');
  stopWorker();
  stopFanSafely();   // 先写安全停机事件行，再关文件
  const done = closeCsv();   // P2-1：回传最终计数
  if (done) {
    appLog.info('CSV', '采集文件已关闭', { file: done.file, count: done.count });
    sendToRenderer(CH.WORKER_MESSAGE, Object.assign({ type: 'csv-done' }, done));
  }
}
ipcMain.on(CH.START, handleStartSession);
ipcMain.on(CH.STOP, handleStopSession);
// 旧中文频道兼容注册（保留一个大版本周期，下个大版本删除）：旧版 preload 或外部脚本仍可用旧名。
// 必须监听「旧名本身」而非 LEGACY[...]（映射后的新名），否则会与上面两行在同一频道重复注册，
// 导致点一次「开始采集」执行两次（建两个 CSV、worker 启停两次）。
ipcMain.on(LEGACY_NAMES.START, handleStartSession);
ipcMain.on(LEGACY_NAMES.STOP, handleStopSession);

// ---------- 风机联动 IPC ----------
/**
 * 停止采集后恢复风机手动可控性。
 *
 * 背景（现场缺陷）：「停止采集」会停掉 1Hz 硬件轮询并在 200ms 后 destroy 执行器，
 * 但界面仍开放强开/强关/点动。此时点强开：_command 判定链路未就绪 → _ensureSocket
 * 发起异步 TCP 连接、同步返回失败 → deferred 软失败并暂存 pendingManual；而唯一的
 * 补发驱动 retryPendingManual() 只在硬件轮询里跑，轮询已停 → 指令永久挂起。
 * 表现为「点第一次风机不动、点第二次（连接已建立）才开」。
 *
 * 这里在手动指令前把执行器与轮询一并恢复，首次指令即使仍 deferred，也会在链路
 * 就绪后由 1Hz 轮询自动补发（对账还会兜底补开/补停），用户只需点一次。
 *
 * 安全要点：必须同时清掉 shutdownDone——否则退出时 stopFanSafely() 会因幂等保护
 * 直接 return，导致「手动开着风机、退出却漏发安全停机帧」。
 */
function ensureFanControllable() {
  if (!fanController) return;
  let rebuilt = false;
  if (fanController.shutdownDone) {
    // 上次「停止采集」已 destroy 执行器；重建并挂回状态机，否则手动指令无处可发。
    fanTransport = createFanTransport(fanRelayConfig);
    fanController.transport = fanTransport;
    fanController.shutdownDone = false;   // 让退出时的安全停机帧能正常发出
    rebuilt = true;
    appLog.info('风机', '手动指令前重建执行器并清 shutdownDone');
  }
  if (hwPollTimer == null) startHardwarePolling();   // 恢复补发与对账驱动
  if (rebuilt) {
    sendToRenderer(CH.WORKER_MESSAGE, {
      type: 'log',
      msg: '已恢复风机链路，手动指令将在链路就绪后自动补发'
    });
  }
}

ipcMain.on(CH.FAN_SET_MODE, (e, mode) => {
  appLog.info('风机', '用户切模式', { mode: mode });
  ensureFanControllable();   // 停止采集后执行器已销毁，先恢复链路与补发轮询
  const hadJog = testHoldOn;   // 切模式前是否处于「点动试开」（硬件实际闭合）
  clearTestHold();   // 切模式后不再豁免点动，允许对账纠正遗留闭合
  const prev = fanController.getState();
  const st = fanController.setMode(mode);
  // 切回自动且来源不是开启态时，setMode 按设计不发帧（强关/故障/待机都认为已停）。
  // 这里尽力补一帧停机让硬件当场对齐，避免「强开→强关→自动」连切后残留闭合
  // 只能等下一拍对账，观感上像"切换失败"。失败不影响状态机与界面。
  // 退出点动试开时同样要当场对齐：期间硬件真闭合、setMode 却认为已停而不发帧，
  // 只靠 1Hz 对账补停会拖过宽限/冷却，界面已显示新模式而风机还在转。
  const fromJog = hadJog && mode !== 'manual-on';   // 切强开本就要开机，无需对齐
  const toAutoIdle = mode === 'auto' && st.state === 'OFF' && fanReconcile.ON_STATES.indexOf(prev.state) < 0;
  if (fromJog || toAutoIdle) {
    alignFanHardwareSafe(fromJog ? '退出点动试开，硬件安全对齐' : '切回自动模式，硬件安全对齐');
  }
  refreshHwExpected();
  broadcastFanState(st);
});
ipcMain.on(CH.FAN_TEST, (e, action) => {
  appLog.info('风机', '用户点动', { action: action });
  ensureFanControllable();   // 停止采集后执行器已销毁，先恢复链路与补发轮询
  const result = fanController.test(action);
  // 点动是瞬时动作、不改变状态机 state；用 testHoldOn 标记豁免，避免对账把点动开的风机立刻停掉。
  // 强关模式下也允许临时试开（现场试接线）：自动判级仍被强关闭锁，mode/state 不变，
  // 恢复由点动关 / 切模式 / 停止采集 / 新一轮采集复位统一清场并补停机帧。
  if (result && result.ok !== false) testHoldOn = (action === 'on');
  refreshHwExpected();
  broadcastFanState(fanController.getState());
  if (e && e.reply) e.reply(CH.FAN_COMMAND, result);
});
// 阶段 2：GET 类由 send+once 改为 invoke+handle，请求频道与广播频道分离，消除 once 监听泄漏。
ipcMain.handle(CH.FAN_GET_STATE, () => {
  return Object.assign({}, fanController.getState(), { jogHold: testHoldOn });
});
ipcMain.handle(CH.FAN_GET_HARDWARE, () => {
  return lastHwSnapshot || { ok: false, simulated: !fanRelayConfig.enabled, error: '尚未读取到硬件状态' };
});
ipcMain.handle(CH.FAN_GET_CONFIG, () => {
  return fanController.getConfig();
});

// ---------- 风机阈值 IPC（启动线/停止线） ----------
ipcMain.handle(CH.FAN_THRESHOLD_GET, () => {
  return {
    startV: fanController.config.startV,
    stopV: fanController.config.stopV,
    manualSet: fanThresholdConfig.manualSet,
    followStartV: alarmConfig.t3,
    followStopV: deriveFanStopV(alarmConfig.t3)
  };
});
function saveFanThreshold(cfg) {
  fanThresholdConfig = normalizeFanThresholdConfig(cfg);
  syncFanThresholdsToController();
  appLog.info('配置', '保存风机阈值', {
    startV: fanThresholdConfig.startV, stopV: fanThresholdConfig.stopV, manualSet: fanThresholdConfig.manualSet
  });
  // 无论跟随/手动都写盘：跟随模式也要记住 manualSet=false，避免下次误判为已手改。
  try {
    const p = fanThresholdConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(fanThresholdConfig, null, 2), 'utf8');
  } catch (err) {
    appLog.error('配置', '保存风机阈值失败', { error: err.message });
    sendToRenderer(CH.WORKER_MESSAGE, { type: 'error', msg: '保存风机阈值失败：' + err.message });
  }
  broadcastFanThresholdConfig();
  broadcastFanState(fanController.getState());
}
ipcMain.on(CH.FAN_THRESHOLD_SET, (e, cfg) => { saveFanThreshold(cfg); });
// 恢复跟随报警阈值：清掉手改标记并写盘。
ipcMain.on(CH.FAN_THRESHOLD_RESET, () => {
  saveFanThreshold({ startV: alarmConfig.t3, stopV: deriveFanStopV(alarmConfig.t3), manualSet: false });
});

// ---------- 风机继电器配置 IPC ----------
ipcMain.handle(CH.FAN_RELAY_GET_CONFIG, () => {
  return fanRelayConfig;
});
ipcMain.on(CH.FAN_RELAY_SET_CONFIG, (e, cfg) => {
  applyFanRelayConfig(cfg);
});
// 测试连接：临时连目标 IP:端口，只探测 TCP 能否建立，不发任何控制帧。
ipcMain.handle(CH.FAN_RELAY_TEST, async (e, cfg) => {
  const c = normalizeFanRelayConfig(Object.assign({}, fanRelayConfig, cfg || {}));
  return await new Promise(resolve => {
    let settled = false;
    let iv = null;
    let timer = null;
    const probe = new TcpFanTransport({
      host: c.host, port: c.port, slaveId: c.slaveId, doIndex: c.doIndex,
      connectTimeout: c.connectTimeout, reconnectMs: 60000,
      logDir: path.join(dataRoot(), 'ESD-FanLog'),
      onCommandLog: null
    });
    const finish = (ok, msg) => {
      if (settled) return;
      settled = true;
      if (iv) clearInterval(iv);
      if (timer) clearTimeout(timer);
      if (probe && typeof probe.destroy === 'function') probe.destroy();
      appLog.info('配置', '继电器测试连接', { ok: !!ok, host: c.host, port: c.port, msg: msg });
      resolve({ ok: !!ok, msg: msg });
    };
    timer = setTimeout(() => {
      finish(false, '连接超时（' + c.connectTimeout + 'ms），请检查 IP/端口/防火墙');
    }, c.connectTimeout + 400);
    iv = setInterval(() => {
      if (probe.connected) finish(true, '连接成功 ' + c.host + ':' + c.port);
      else if (probe.lastError) finish(false, probe.lastError);
    }, 50);
  });
});

// ---------- 传感器连接配置 IPC ----------
ipcMain.handle(CH.CONN_GET_CONFIG, () => { return connConfig; });
ipcMain.on(CH.CONN_SET_CONFIG, (e, cfg) => { saveConnConfig(cfg); });

// ---------- 报警配置 IPC ----------
ipcMain.handle(CH.ALARM_GET_CONFIG, () => { return alarmConfig; });
ipcMain.on(CH.ALARM_SET_CONFIG, (e, cfg) => {
  applyAlarmConfig(cfg, true);
  lastAlarmLevel = 0;   // 阈值变更可能改变等级，重置边沿避免误响/漏响
  appLog.info('配置', '保存报警配置', {
    beep: alarmConfig.beep, t1: alarmConfig.t1, t2: alarmConfig.t2, t3: alarmConfig.t3
  });
  try {
    const p = alarmConfigPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(alarmConfig, null, 2), 'utf8');
  } catch (err) {
    appLog.error('配置', '保存报警配置失败', { error: err.message });
    sendToRenderer(CH.WORKER_MESSAGE, { type: 'error', msg: '保存报警配置失败：' + err.message });
  }
});

// ---------- 悬浮窗 IPC ----------
ipcMain.on(CH.TOGGLE_FLOAT, toggleFloatWin);
ipcMain.on(CH.FLOAT_CLOSE, () => {
  if (quitting) return;
  // 主窗口已点 × 隐藏（或已销毁）时，关掉悬浮球就再无可见界面，直接退出程序；
  // 主窗口仍可见时只收起悬浮球，不打断监测。
  if (!win || win.isDestroyed() || !win.isVisible()) { quitApp(); return; }
  if (floatWin && !floatWin.isDestroyed()) floatWin.hide();
});
// 透明区穿透：ignore=true 并 forward，渲染进程仍能收到 mousemove 以判断何时恢复交互
ipcMain.on(CH.FLOAT_IGNORE, (e, ignore) => {
  if (floatWin && !floatWin.isDestroyed()) floatWin.setIgnoreMouseEvents(!!ignore, { forward: true });
});
// 拖拽：按渲染进程报告的增量移动窗口。
// 必须用 setBounds 每次显式写死宽高：setPosition 在 DPI 缩放（如 125%）下
// 逐帧移动会让窗口尺寸累积放大，导致悬浮球越拖越大并露出主界面。
ipcMain.on(CH.FLOAT_DRAG_BY, (e, d) => {
  if (!floatWin || floatWin.isDestroyed() || !d) return;
  // P1-5：渲染层上报 CSS px 增量，只在主进程乘一次 floatZoom 转 DIP；渲染层不得自行换算。
  const [x, y] = floatWin.getPosition();
  floatWin.setBounds({
    x: Math.round(x + d.dx * floatZoom),
    y: Math.round(y + d.dy * floatZoom),
    width: floatDipW,
    height: floatDipH
  });
});

// ---------- 悬浮球右下角手柄拖拽缩放 ----------
// 在「占比基准」之上最多再放大 1/3（floatUserScale ∈ [1,4/3]）。缩放时同步更新 DIP 尺寸与 zoom，
// CSS 视口恒 200×112 → float.html 布局与拖拽换算零改动，字号物理倍率随放大等比提升。
// 起点快照用「起点 zoom」把累计 CSS px 增量换回 DIP，保证整段拖拽连续无跳变。
let floatResizeStart = null;
function clampFloatBounds(x, y, w, h){
  const area = screen.getPrimaryDisplay().workArea;
  const m = Math.round(24 / floatScale);
  return {
    x: Math.round(Math.max(area.x + m, Math.min(x, area.x + area.width - w - m))),
    y: Math.round(Math.max(area.y + m, Math.min(y, area.y + area.height - h - m))),
    width: w, height: h
  };
}
function applyFloatUserScale(scale, anchor){
  floatUserScale = Math.max(1, Math.min(FLOAT_MAX_USER_SCALE, scale));
  floatDipW = Math.round(floatBaseW * floatUserScale);
  floatDipH = Math.round(floatDipW / FLOAT_ASPECT);
  floatZoom = floatDipW / FLOAT_PHYS_W;
  if (floatWin && !floatWin.isDestroyed()){
    floatWin.webContents.setZoomFactor(floatZoom);
    // 以缩放起点的左上角为锚：放大时向右下扩展；贴右下角时由 clamp 自然改为向左上扩展，不越界。
    floatWin.setBounds(clampFloatBounds(anchor.x, anchor.y, floatDipW, floatDipH));
  }
}
ipcMain.on(CH.FLOAT_RESIZE_BEGIN, () => {
  if (!floatWin || floatWin.isDestroyed()) return;
  const [x, y] = floatWin.getPosition();
  floatResizeStart = { x, y, dipW: floatDipW, zoom: floatZoom, base: floatBaseW };
});
ipcMain.on(CH.FLOAT_RESIZE_BY, (e, d) => {
  if (!floatResizeStart || !floatWin || floatWin.isDestroyed() || !d) return;
  // 累计 CSS px 水平增量 × 起点 zoom = DIP 增量；目标宽 clamp 到 [基准, 基准×4/3]。
  const targetW = floatResizeStart.dipW + (Number(d.dx) || 0) * floatResizeStart.zoom;
  applyFloatUserScale(targetW / floatResizeStart.base, floatResizeStart);
});
ipcMain.on(CH.FLOAT_RESIZE_END, () => {
  floatResizeStart = null;
  saveFloatUserScale(floatUserScale);
});
// 单击悬浮球卡片：唤出主界面（透明区穿透，只有卡片区能收到点击）
ipcMain.on(CH.FLOAT_OPEN_MAIN, showMainWindow);
// 右键悬浮球卡片：弹出原生菜单
ipcMain.on(CH.FLOAT_CONTEXT_MENU, () => {
  if (!floatWin || floatWin.isDestroyed()) return;
  const menu = Menu.buildFromTemplate([
    { label: '显示主界面', click: showMainWindow },
    { type: 'separator' },
    { label: '退出程序', click: quitApp }
  ]);
  menu.popup({ window: floatWin });
});

// ---------- 生命周期 ----------
// P1-5 / P2-17 共用唯一的 display-metrics-changed 回调：主窗与悬浮球一起重算，
// 跨不同 DPI 显示器或运行中改缩放都不漂移（不再另起悬浮球专用监听）。
function onDisplayMetricsChanged(){
  // 主窗（P2-17）：与 createWindow 共用 mainMetrics()，含工作区 fit 兜底后重算
  const m = mainMetrics();
  if(win && !win.isDestroyed()){
    const maximized = win.isMaximized() || win.isFullScreen();
    // 最大化/全屏时不改窗口尺寸，只按新内容区重算 zoom（否则会把用户最大化状态强行拉回设计尺寸）。
    if(!maximized) win.setContentSize(m.dipW, m.dipH);
    fitZoomToWindow();
    broadcastLayoutMode();   // 换显示器/改缩放后宽高比可能变，重判是否该回退等比版式
    // 换到更小的工作区时，只有窗口确实越界才重新居中，不打扰用户拖过的位置。
    if(!maximized){
      const b = win.getBounds(), wa = m.wa;
      if(b.x < wa.x || b.y < wa.y || b.x + b.width > wa.x + wa.width || b.y + b.height > wa.y + wa.height){
        win.setPosition(m.x, m.y);
      }
    }
  }
  // 悬浮球（P1-5）
  recomputeFloatMetrics();
  if(floatWin && !floatWin.isDestroyed()){
    const area = screen.getPrimaryDisplay().workArea;
    const margin = Math.round(24 / floatScale);
    floatWin.webContents.setZoomFactor(floatZoom);
    const b = floatWin.getBounds();
    floatWin.setBounds({
      x: Math.round(Math.max(area.x, Math.min(b.x, area.x + area.width - floatDipW - margin))),
      y: Math.round(Math.max(area.y, Math.min(b.y, area.y + area.height - floatDipH - margin))),
      width: floatDipW, height: floatDipH
    });
    floatWin.webContents.send(CH.FLOAT_ALARM_CONFIG, alarmConfig);
    floatWin.webContents.send(CH.FLOAT_FAN_STATE, fanController.getState());   // 仅 2.0
  }
}

// 单实例锁：重复双击 exe 只唤出已有窗口，避免多套主进程/渲染进程/采集子进程叠加拖垮内存。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
}

if (gotLock) {
  app.whenReady().then(() => {
    // 阶段 3：启动留痕（版本号 + 数据目录 + 是否打包），现场排查先看这一行。
    appLog.info('生命周期', '应用启动', {
      version: app.getVersion(),
      packaged: app.isPackaged,
      dataRoot: dataRoot(),
      electron: process.versions.electron,
      node: process.versions.node
    });
    // screen 模块只能在 app ready 之后访问；悬浮球 DPI 参数与显示器变化监听都在这里初始化。
    recomputeFloatMetrics();
    screen.on('display-metrics-changed', onDisplayMetricsChanged);
    createWindow();
    createFloatWin();   // 应用启动时显示悬浮监测球
    createTray();       // 托盘常驻入口：显示主界面 / 退出程序
    app.on('activate', () => {
      showMainWindow();
      if (!floatWin || floatWin.isDestroyed()) createFloatWin(); else floatWin.show();
    });
  });
}
// 主窗口关闭只是隐藏、悬浮球常驻，正常情况下不会触发；兜底处理异常路径。
app.on('window-all-closed', () => {
  if (quitting) return;
  appLog.info('生命周期', 'window-all-closed（兜底退出）');
  stopWorker();
  closeCsv();
  stopFanSafely();
  if (process.platform !== 'darwin') app.quit();
});
// 任何退出路径（含系统关机、Cmd+Q）都放行窗口关闭并清理采集资源
app.on('before-quit', () => {
  quitting = true;
  appLog.info('生命周期', '退出前清理', { fanState: fanController ? fanController.getState().state : '' });
  if (tray) { tray.destroy(); tray = null; }
  stopWorker();
  closeCsv();
  stopFanSafely();
});
