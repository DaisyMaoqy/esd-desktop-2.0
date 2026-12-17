/**
 * 悬浮窗预加载脚本：只暴露展示所需的安全 API，不含任何串口/读取逻辑。
 * 数据由主进程通过 float-data 通道推送。
 * 阶段 2：频道名统一引用 shared/ipc-channels.js 常量（字符串值不变）。
 */
'use strict';

const { contextBridge, ipcRenderer } = require('electron');
const { CH } = require('../shared/ipc-channels.js');

contextBridge.exposeInMainWorld('floatApi', {
  onData:      callback => ipcRenderer.on(CH.FLOAT_DATA, (e, d) => callback(d)),
  setIgnore:   ignore => ipcRenderer.send(CH.FLOAT_IGNORE, ignore),
  dragBy:      (dx, dy) => ipcRenderer.send(CH.FLOAT_DRAG_BY, { dx, dy }),
  // 右下角手柄拖拽缩放（上限基准尺寸 4/3）：begin 快照起点，by 上报相对起点的累计 CSS px 水平增量，end 持久化系数
  resizeBegin: () => ipcRenderer.send(CH.FLOAT_RESIZE_BEGIN),
  resizeBy:    dx => ipcRenderer.send(CH.FLOAT_RESIZE_BY, { dx }),
  resizeEnd:   () => ipcRenderer.send(CH.FLOAT_RESIZE_END),
  close:       () => ipcRenderer.send(CH.FLOAT_CLOSE),
  // 单击卡片唤出主界面 / 右键卡片弹出菜单（显示主界面、退出）
  openMain:    () => ipcRenderer.send(CH.FLOAT_OPEN_MAIN),
  showMenu:    () => ipcRenderer.send(CH.FLOAT_CONTEXT_MENU),
  // 风机联动状态（2.0 新增，只读展示）
  onFanState:  callback => ipcRenderer.on(CH.FLOAT_FAN_STATE, (e, state) => callback(state)),
  // 报警配置：悬浮球按主进程下发的 level 配色，阈值变更时据此刷新最近一帧
  onAlarmConfig: callback => ipcRenderer.on(CH.FLOAT_ALARM_CONFIG, (e, cfg) => callback(cfg))
});
