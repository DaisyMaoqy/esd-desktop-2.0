/**
 * 预加载脚本：用 contextBridge 向渲染进程暴露安全 API。
 * 渲染进程不能直接访问 Node / child_process，所有串口操作都通过主进程代理。
 *
 * 阶段 2：频道名统一引用 shared/ipc-channels.js（唯一真源）；
 * 7 处 GET 由 send+once 改为 invoke（主进程 ipcMain.handle 配对），
 * 消除 once 监听泄漏风险（原 fanGetHardware 未 removeListener）。
 * 对外 esdApi 方法名与 Promise 返回类型保持不变，前端 HTML 无需改动。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { CH } = require('./shared/ipc-channels.js');

contextBridge.exposeInMainWorld('esdApi', {
  // 列举串口（fire-and-forget + 广播回传，保持 send/on 模式）
  listPorts: () => ipcRenderer.send(CH.LIST_PORTS),
  onPorts: callback => ipcRenderer.on(CH.PORTS_LIST, (e, ports) => callback(ports)),

  // 启动/停止采集（中文旧频道已改 esd:start / esd:stop）
  start: cfg => ipcRenderer.send(CH.START, cfg),
  stop: () => ipcRenderer.send(CH.STOP),
  // 串口服务器 TCP 测试连接（invoke/handle 配对）
  sensorTcpTest: cfg => ipcRenderer.invoke(CH.SENSOR_TCP_TEST, cfg),

  // 接收采集子进程消息（status / data / error）——广播，保留 on
  onMessage: callback => ipcRenderer.on(CH.WORKER_MESSAGE, (e, msg) => callback(msg)),

  // 悬浮窗显示/隐藏切换
  toggleFloat: () => ipcRenderer.send(CH.TOGGLE_FLOAT),

  // 离子风机联动：模式切换 / 点动测试（命令类，保持 send；fan-command 回执由主进程 reply）
  fanSetMode: mode => ipcRenderer.send(CH.FAN_SET_MODE, mode),
  fanTest: action => ipcRenderer.send(CH.FAN_TEST, action),
  // GET 类改 invoke：请求频道与广播频道分离，不再用 once 抢占广播频道
  fanGetState: () => ipcRenderer.invoke(CH.FAN_GET_STATE),
  fanGetConfig: () => ipcRenderer.invoke(CH.FAN_GET_CONFIG),
  onFanState: callback => ipcRenderer.on(CH.FAN_STATE, (e, state) => callback(state)),
  // 风机阈值（启动线/停止线）
  fanThresholdGet: () => ipcRenderer.invoke(CH.FAN_THRESHOLD_GET),
  onFanThreshold: callback => ipcRenderer.on(CH.FAN_THRESHOLD_CONFIG, (e, cfg) => callback(cfg)),
  fanThresholdSet: cfg => ipcRenderer.send(CH.FAN_THRESHOLD_SET, cfg),
  fanThresholdReset: () => ipcRenderer.send(CH.FAN_THRESHOLD_RESET),
  // 硬件真实状态（1Hz 轮询读 DO）
  onFanHardware: callback => ipcRenderer.on(CH.FAN_HARDWARE_STATUS, (e, hw) => callback(hw)),
  fanGetHardware: () => ipcRenderer.invoke(CH.FAN_GET_HARDWARE),

  // 风机继电器配置
  fanRelayGetConfig: () => ipcRenderer.invoke(CH.FAN_RELAY_GET_CONFIG),
  onFanRelayConfig: callback => ipcRenderer.on(CH.FAN_RELAY_CONFIG, (e, cfg) => callback(cfg)),
  fanRelaySetConfig: cfg => ipcRenderer.send(CH.FAN_RELAY_SET_CONFIG, cfg),
  fanRelayTest: cfg => ipcRenderer.invoke(CH.FAN_RELAY_TEST, cfg),

  // 传感器连接配置
  connGetConfig: () => ipcRenderer.invoke(CH.CONN_GET_CONFIG),
  onConnConfig: callback => ipcRenderer.on(CH.CONN_CONFIG, (e, cfg) => callback(cfg)),
  connSetConfig: cfg => ipcRenderer.send(CH.CONN_SET_CONFIG, cfg),

  // 报警配置
  getAlarmConfig: () => ipcRenderer.invoke(CH.ALARM_GET_CONFIG),
  setAlarmConfig: cfg => ipcRenderer.send(CH.ALARM_SET_CONFIG, cfg),
  onAlarmConfig: callback => ipcRenderer.on(CH.ALARM_CONFIG, (e, cfg) => callback(cfg)),
  // 主进程判级后推送的蜂鸣指令
  onBeep: callback => ipcRenderer.on(CH.ALARM_BEEP, (e, info) => callback(info)),
  // 主世界 resize 回报真实 CSS 视口（须由主世界脚本调用）
  reportViewport: (iw, ih) => ipcRenderer.send(CH.UI_FIT_ZOOM, { iw, ih }),
  // 双模式布局推送
  onLayoutMode: callback => ipcRenderer.on(CH.LAYOUT_MODE, (e, mode) => callback(mode)),
  // 阶段 3：版本信息（invoke/handle 配对），供界面显示版本号
  getAppVersion: () => ipcRenderer.invoke(CH.APP_VERSION)
});
