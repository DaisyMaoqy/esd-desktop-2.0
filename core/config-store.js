/**
 * core/config-store.js — 5 套配置的默认值、归一化与读取（阶段 1 从 main.js 纯搬移）
 *
 * 职责边界（刻意收窄，保证"纯搬移不改行为"）：
 *   - 收纳 5 套 DEFAULT_* 常量、ALARM_V_MAX，以及 4 个 normalize 纯函数 + float-view 归一化；
 *   - 提供统一读取 readJsonConfig(primary, legacy, normalize, defaults)：新位置优先、
 *     不存在时回退 legacy（这就是"配置迁移覆盖"的统一实现）；
 *   - **不含**广播/save/状态机同步等副作用——那些仍留在 main.js，避免引入耦合。
 *
 * normalize 函数逐字搬运自原 main.js，唯一新增行为：readJsonConfig 对 fan-threshold /
 * fan-relay / float-view 三套补上 legacy 回退（原先只有 conn/alarm 有），修复升级丢配置问题。
 */
'use strict';

const fs = require('fs');

// ---------- 默认值（原 main.js 逐字搬移） ----------
const DEFAULT_CONN_CONFIG = {
  connType: 'tcp', tcpHost: '192.168.1.233', tcpPort: 4001,
  port: '', baud: 115200, slave: 1, interval: 1000, saveCsv: false
};
const DEFAULT_ALARM_CONFIG = { beep: true, t1: 500, t2: 1000, t3: 1500 };
const ALARM_V_MAX = 3000;   // ±3000V 量程上限（与弧形色带 ARC_MAX_V 一致）
const DEFAULT_FAN_THRESHOLD = { startV: 1500, stopV: 1200, manualSet: false };
const DEFAULT_FAN_RELAY = {
  enabled: true, host: '192.168.1.233', port: 3022,
  slaveId: 1, doIndex: 1, connectTimeout: 3000, reconnectMs: 5000,
  invertLogic: true   // 现场风机接继电器常闭触点
};

// ---------- normalize 纯函数（逐字搬移） ----------
function normalizeConnConfig(src) {
  const s = src && typeof src === 'object' ? src : {};
  const cfg = { ...DEFAULT_CONN_CONFIG };
  if (s.connType === 'serial' || s.connType === 'tcp') cfg.connType = s.connType;
  if (typeof s.tcpHost === 'string' && s.tcpHost.trim()) cfg.tcpHost = s.tcpHost.trim();
  if (Number.isFinite(s.tcpPort) && s.tcpPort >= 1 && s.tcpPort <= 65535) cfg.tcpPort = Math.round(s.tcpPort);
  if (typeof s.port === 'string') cfg.port = s.port;
  if (Number.isFinite(s.baud) && s.baud > 0) cfg.baud = Math.round(s.baud);
  if (Number.isFinite(s.slave) && s.slave >= 1 && s.slave <= 15) cfg.slave = Math.round(s.slave);
  if (Number.isFinite(s.interval) && s.interval >= 200) cfg.interval = Math.round(s.interval);
  if (typeof s.saveCsv === 'boolean') cfg.saveCsv = s.saveCsv;
  return cfg;
}

function normalizeAlarmConfig(o) {
  const src = o && typeof o === 'object' ? o : {};
  // P2-8：后端兜底 clamp 到 [1, 3000]
  const positive = (v, d) => (Number.isFinite(v) && v > 0 ? Math.min(ALARM_V_MAX, Math.round(v)) : d);
  const cfg = {
    beep: typeof src.beep === 'boolean' ? src.beep : DEFAULT_ALARM_CONFIG.beep,
    t1: positive(src.t1, DEFAULT_ALARM_CONFIG.t1),
    t2: positive(src.t2, DEFAULT_ALARM_CONFIG.t2),
    t3: positive(src.t3, DEFAULT_ALARM_CONFIG.t3)
  };
  // 保证 t1 < t2 < t3；再对上界向下收敛，保持严格递增
  if (cfg.t2 <= cfg.t1) cfg.t2 = cfg.t1 + 1;
  if (cfg.t3 <= cfg.t2) cfg.t3 = cfg.t2 + 1;
  if (cfg.t3 > ALARM_V_MAX) cfg.t3 = ALARM_V_MAX;
  if (cfg.t2 >= cfg.t3) cfg.t2 = cfg.t3 - 1;
  if (cfg.t1 >= cfg.t2) cfg.t1 = cfg.t2 - 1;
  return cfg;
}

/** 归一化并校验：1 <= stopV < startV <= 3000。 */
function normalizeFanThresholdConfig(o) {
  const src = o && typeof o === 'object' ? o : {};
  const clamp = (v, d) => (Number.isFinite(v) && v > 0 ? Math.min(ALARM_V_MAX, Math.round(v)) : d);
  let startV = clamp(src.startV, DEFAULT_FAN_THRESHOLD.startV);
  let stopV = clamp(src.stopV, DEFAULT_FAN_THRESHOLD.stopV);
  if (stopV >= startV) stopV = Math.max(1, startV - 1);
  return { startV: startV, stopV: stopV, manualSet: !!src.manualSet };
}

/** 归一化继电器配置；非法字段回退默认，保证界面填错也不会写坏配置。 */
function normalizeFanRelayConfig(src) {
  const cfg = { ...DEFAULT_FAN_RELAY };
  const s = src && typeof src === 'object' ? src : {};
  if (typeof s.enabled === 'boolean') cfg.enabled = s.enabled;
  if (typeof s.host === 'string' && s.host.trim()) cfg.host = s.host.trim();
  if (Number.isFinite(s.port) && s.port > 0 && s.port <= 65535) cfg.port = Math.round(s.port);
  if (Number.isFinite(s.slaveId) && s.slaveId > 0 && s.slaveId <= 255) cfg.slaveId = Math.round(s.slaveId) & 0xFF;
  if (Number.isFinite(s.doIndex) && s.doIndex >= 1 && s.doIndex <= 4) cfg.doIndex = Math.round(s.doIndex);
  if (Number.isFinite(s.connectTimeout) && s.connectTimeout > 0) cfg.connectTimeout = Math.round(s.connectTimeout);
  if (Number.isFinite(s.reconnectMs) && s.reconnectMs > 0) cfg.reconnectMs = Math.round(s.reconnectMs);
  if (typeof s.invertLogic === 'boolean') cfg.invertLogic = s.invertLogic;
  return cfg;
}

/** float-view 归一：userScale clamp 到 [1, maxScale]。 */
function normalizeFloatView(o, maxScale) {
  const s = Number(o && o.userScale);
  if (!Number.isFinite(s)) return { userScale: 1 };
  return { userScale: Math.max(1, Math.min(maxScale, s)) };
}

/**
 * 统一读取：新位置优先；不存在时回退 legacy；都没有或解析失败则返回 defaults 副本。
 * 这正是配置迁移覆盖的统一实现——给任意一套配置传 legacy 路径即可获得回退能力。
 * @returns {object} normalize 后的配置对象
 */
function readJsonConfig(primaryPath, legacyPath, normalize, defaults) {
  try {
    const src = fs.existsSync(primaryPath)
      ? primaryPath
      : (legacyPath && fs.existsSync(legacyPath) ? legacyPath : null);
    if (src) return normalize(JSON.parse(fs.readFileSync(src, 'utf8')));
  } catch (e) {
    // 配置损坏时回退默认值，不影响启动
  }
  return { ...defaults };
}

module.exports = {
  DEFAULT_CONN_CONFIG,
  DEFAULT_ALARM_CONFIG,
  ALARM_V_MAX,
  DEFAULT_FAN_THRESHOLD,
  DEFAULT_FAN_RELAY,
  normalizeConnConfig,
  normalizeAlarmConfig,
  normalizeFanThresholdConfig,
  normalizeFanRelayConfig,
  normalizeFloatView,
  readJsonConfig
};
