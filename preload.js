/**
 * 预加载脚本：用 contextBridge 向渲染进程暴露安全 API。
 * 渲染进程不能直接访问 Node / child_process，所有串口操作都通过主进程代理。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('esdApi', {
  // 列举串口
  listPorts: () => ipcRenderer.send('list-ports'),
  onPorts: callback => ipcRenderer.on('ports-list', (e, ports) => callback(ports)),

  // 启动/停止采集
  start: cfg => ipcRenderer.send('start采集', cfg),
  stop: () => ipcRenderer.send('stop采集'),
  // 串口服务器 TCP 测试连接：连一次并发采集帧，返回是否收到传感器数值（invoke/handle 配对）
  sensorTcpTest: cfg => ipcRenderer.invoke('sensor-tcp-test', cfg),

  // 接收采集子进程消息（status / data / error）
  onMessage: callback => ipcRenderer.on('worker-message', (e, msg) => callback(msg)),

  // 悬浮窗显示/隐藏切换
  toggleFloat: () => ipcRenderer.send('toggle-float'),

  // 离子风机联动（模拟演示）：模式切换 / 点动测试 / 状态查询 / 参数回显
  fanSetMode: mode => ipcRenderer.send('fan-set-mode', mode),
  fanTest: action => ipcRenderer.send('fan-test', action),
  // 主进程用 e.reply('fan-state'/'fan-config') 回传，故用 send + once 配对（invoke 需 ipcMain.handle）
  fanGetState: () => new Promise(resolve => {
    const handler = (e, state) => { ipcRenderer.removeListener('fan-state', handler); resolve(state); };
    ipcRenderer.once('fan-state', handler);
    ipcRenderer.send('fan-get-state');
  }),
  fanGetConfig: () => new Promise(resolve => {
    const handler = (e, cfg) => { ipcRenderer.removeListener('fan-config', handler); resolve(cfg); };
    ipcRenderer.once('fan-config', handler);
    ipcRenderer.send('fan-config');
  }),
  onFanState: callback => ipcRenderer.on('fan-state', (e, state) => callback(state)),
  // 风机阈值（启动线/停止线）：读、写、恢复跟随报警阈值
  fanThresholdGet: () => new Promise(resolve => {
    const handler = (e, cfg) => { ipcRenderer.removeListener('fan-threshold-config', handler); resolve(cfg); };
    ipcRenderer.once('fan-threshold-config', handler);
    ipcRenderer.send('fan-threshold-get');
  }),
  onFanThreshold: callback => ipcRenderer.on('fan-threshold-config', (e, cfg) => callback(cfg)),
  fanThresholdSet: cfg => ipcRenderer.send('fan-threshold-set', cfg),
  fanThresholdReset: () => ipcRenderer.send('fan-threshold-reset'),
  // 硬件真实状态（1Hz 轮询读 DO）：与软件意图状态区分，用于显示"风机实际在不在转"
  onFanHardware: callback => ipcRenderer.on('fan-hardware-status', (e, hw) => callback(hw)),
  fanGetHardware: () => new Promise(resolve => {
    ipcRenderer.once('fan-hardware-status', (e, hw) => resolve(hw));
    ipcRenderer.send('fan-get-hardware');
  }),

  // 风机继电器配置（IP/端口/DO 路号，界面内可改 + 测试连接）
  fanRelayGetConfig: () => new Promise(resolve => {
    const handler = (e, cfg) => { ipcRenderer.removeListener('fan-relay-config', handler); resolve(cfg); };
    ipcRenderer.once('fan-relay-config', handler);
    ipcRenderer.send('fan-relay-get-config');
  }),
  onFanRelayConfig: callback => ipcRenderer.on('fan-relay-config', (e, cfg) => callback(cfg)),
  fanRelaySetConfig: cfg => ipcRenderer.send('fan-relay-set-config', cfg),
  // 测试连接：临时连一次目标 IP:端口，返回结果（invoke/handle 配对）
  fanRelayTest: cfg => ipcRenderer.invoke('fan-relay-test', cfg),

  // 传感器连接配置（连接类型/IP/端口/从站/轮询/CSV/串口/波特率）：主进程持有真源
  connGetConfig: () => new Promise(resolve => {
    const handler = (e, cfg) => { ipcRenderer.removeListener('conn-config', handler); resolve(cfg); };
    ipcRenderer.once('conn-config', handler);
    ipcRenderer.send('conn-get-config');
  }),
  onConnConfig: callback => ipcRenderer.on('conn-config', (e, cfg) => callback(cfg)),
  connSetConfig: cfg => ipcRenderer.send('conn-set-config', cfg),

  // 报警配置（蜂鸣开关 + 黄橙红阈值）：主进程持有真源
  getAlarmConfig: () => new Promise(resolve => {
    const handler = (e, cfg) => { ipcRenderer.removeListener('alarm-config', handler); resolve(cfg); };
    ipcRenderer.once('alarm-config', handler);
    ipcRenderer.send('alarm-get-config');
  }),
  setAlarmConfig: cfg => ipcRenderer.send('alarm-set-config', cfg),
  onAlarmConfig: callback => ipcRenderer.on('alarm-config', (e, cfg) => callback(cfg)),
  // 主进程判级后推送的蜂鸣指令（进入红色边沿触发，渲染层只负责播放）
  onBeep: callback => ipcRenderer.on('alarm-beep', (e, info) => callback(info)),
  // 方案 A：主世界 resize 时回报真实 CSS 视口，主进程据此等比重算 zoom（见 main.js 'ui-fit-zoom'）。
  // 必须由主世界脚本调用：preload 隔离世界收不到窗口 resize 事件。
  reportViewport: (iw, ih) => ipcRenderer.send('ui-fit-zoom', { iw, ih }),
  // 双模式布局：主进程在最大化/全屏/宽高比变化时推送模式，渲染层据此切换 .screen 布局
  onLayoutMode: callback => ipcRenderer.on('layout-mode', (e, mode) => callback(mode))
});
