/**
 * IPC 频道唯一真源（阶段 2）。
 *
 * main.js / preload.js / src/float-preload.js 三处共用本表，消除频道名
 * 在「主进程 / 预加载 / 渲染层」三处硬编码造成的漂移风险。
 *
 * 设计取舍（见架构优化方案 v1.6）：
 * 1. 仅把两个中文频道改为英文 esd: 名（start采集→esd:start、stop采集→esd:stop），
 *    因其跨进程/编码场景确有隐患，且为方案明确要求；旧名在 main 侧保留兼容注册一轮。
 * 2. 其余频道字符串值保持原样，只做常量化，不改任何运行时字符串——
 *    改名收益为零、真机回归风险不为零（强电控制软件稳定性优先）。
 * 3. GET 类请求频道与广播推送频道分离（如 fan-get-state 请求 / fan-state 广播），
 *    preload 的 7 处 send+once 改为 invoke，主进程对应改 ipcMain.handle。
 */
'use strict';

// 所有 IPC 频道字符串。value 即实际频道名，改动前务必三处同步并真机回归。
const CH = Object.freeze({
  // ---- 通用 / 布局 ----
  UI_FIT_ZOOM: 'ui-fit-zoom',
  LAYOUT_MODE: 'layout-mode',
  APP_VERSION: 'app-version',            // 阶段 3：请求(invoke/handle)，供界面「关于」显示版本号

  // ---- 串口 / 采集子进程 ----
  LIST_PORTS: 'list-ports',
  PORTS_LIST: 'ports-list',
  SENSOR_TCP_TEST: 'sensor-tcp-test',
  START: 'esd:start',                    // 旧名 'start采集'（兼容见 LEGACY）
  STOP: 'esd:stop',                      // 旧名 'stop采集'（兼容见 LEGACY）
  WORKER_MESSAGE: 'worker-message',

  // ---- 悬浮窗（主界面侧） ----
  TOGGLE_FLOAT: 'toggle-float',

  // ---- 风机联动：命令 / 状态 ----
  FAN_SET_MODE: 'fan-set-mode',
  FAN_TEST: 'fan-test',
  FAN_COMMAND: 'fan-command',
  FAN_GET_STATE: 'fan-get-state',        // 请求(invoke/handle)
  FAN_STATE: 'fan-state',                // 广播(on)，携带 jogHold
  FAN_GET_CONFIG: 'fan-config',          // 请求/响应同名，无广播
  FAN_GET_HARDWARE: 'fan-get-hardware',  // 请求(invoke/handle)
  FAN_HARDWARE_STATUS: 'fan-hardware-status', // 广播(on)

  // ---- 风机阈值 ----
  FAN_THRESHOLD_GET: 'fan-threshold-get',
  FAN_THRESHOLD_SET: 'fan-threshold-set',
  FAN_THRESHOLD_RESET: 'fan-threshold-reset',
  FAN_THRESHOLD_CONFIG: 'fan-threshold-config', // 广播(on)

  // ---- 风机继电器 ----
  FAN_RELAY_GET_CONFIG: 'fan-relay-get-config',
  FAN_RELAY_SET_CONFIG: 'fan-relay-set-config',
  FAN_RELAY_TEST: 'fan-relay-test',
  FAN_RELAY_CONFIG: 'fan-relay-config',  // 广播(on)

  // ---- 传感器连接配置 ----
  CONN_GET_CONFIG: 'conn-get-config',
  CONN_SET_CONFIG: 'conn-set-config',
  CONN_CONFIG: 'conn-config',            // 广播(on)

  // ---- 报警配置 ----
  ALARM_GET_CONFIG: 'alarm-get-config',
  ALARM_SET_CONFIG: 'alarm-set-config',
  ALARM_CONFIG: 'alarm-config',          // 广播(on)
  ALARM_BEEP: 'alarm-beep',

  // ---- 悬浮球（float-preload） ----
  FLOAT_DATA: 'float-data',
  FLOAT_IGNORE: 'float-ignore',
  FLOAT_DRAG_BY: 'float-drag-by',
  FLOAT_RESIZE_BEGIN: 'float-resize-begin',
  FLOAT_RESIZE_BY: 'float-resize-by',
  FLOAT_RESIZE_END: 'float-resize-end',
  FLOAT_CLOSE: 'float-close',
  FLOAT_OPEN_MAIN: 'float-open-main',
  FLOAT_CONTEXT_MENU: 'float-context-menu',
  FLOAT_FAN_STATE: 'float-fan-state',
  FLOAT_FAN_HARDWARE: 'float-fan-hardware',
  FLOAT_ALARM_CONFIG: 'float-alarm-config'
});

// 旧频道名本身（main 侧兼容注册时监听的就是这些字符串）。
// 注意：main.js 必须用本表注册，**不能**用 LEGACY[...]——那是映射后的新名，
// 会与 CH.START / CH.STOP 在同一频道上重复注册，导致一次点击触发两次 handler。
const LEGACY_NAMES = Object.freeze({
  START: 'start采集',
  STOP: 'stop采集'
});

// 旧名 → 新名映射（仅供 resolveChannel 把历史频道名解析为当前频道名）。
const LEGACY = Object.freeze({
  [LEGACY_NAMES.START]: CH.START,
  [LEGACY_NAMES.STOP]: CH.STOP
});

/** 把可能的历史频道名解析为当前频道名；未知名原样返回。 */
function resolveChannel(name) {
  return Object.prototype.hasOwnProperty.call(LEGACY, name) ? LEGACY[name] : name;
}

module.exports = { CH, LEGACY, LEGACY_NAMES, resolveChannel };
