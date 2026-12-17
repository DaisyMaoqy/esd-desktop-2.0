/**
 * 离子风机模拟执行器（fan-transport）
 * 不打开任何串口、不操作真实硬件：turnOn/turnOff 只做两件事——
 *   1) 把动作 + 时间 + 原因追加到本地日志 ESD-FanLog/fan.log（UTF-8，fs.appendFileSync）；
 *   2) 调用注入的 onCommandLog 回调，供主进程广播到界面 / 写 CSV 事件行。
 * 若未注入回调，则日志文件是唯一记录路径（兜底）。
 */
'use strict';

const path = require('path');
// 阶段 1：日志落盘复用 core/command-log.js（纯搬移，日志格式与回调语义不变）。
const { appendFanLogLine } = require('../core/command-log.js');

class MockFanTransport {
  /**
   * @param {object} options {onCommandLog(entry,line), logDir, now}
   */
  constructor(options) {
    const opts = options || {};
    this.now = typeof opts.now === 'function' ? opts.now : Date.now;
    this.onCommandLog = typeof opts.onCommandLog === 'function' ? opts.onCommandLog : null;
    // 默认放在当前工作目录；主进程注入 path.join(app.getAppPath(),'ESD-FanLog')。
    this.logDir = opts.logDir || path.join(process.cwd(), 'ESD-FanLog');
    this.logPath = path.join(this.logDir, 'fan.log');
    this.entries = [];
  }

  /** 写入一条模拟动作记录，返回 {ok, simulated}。 */
  _write(action, reason) {
    const ts = this.now();
    const at = new Date(ts).toLocaleString('zh-CN', { hour12: false });
    const text = reason == null ? '' : String(reason);
    const entry = {
      action: action,              // 'ON' | 'OFF'
      at: at,
      ts: ts,
      reason: text,
      simulated: true
    };
    this.entries.push(Object.assign({}, entry));
    const line = '[' + at + '] ' + (action === 'ON' ? '启动' : '停止') +
                 ' | 原因：' + text + ' | 模拟执行\n';

    // 路径一：本地日志（始终写，保证无界面时也能核对动作）。
    // 阶段 1：落盘样板抽到 core/command-log.js，行为与格式不变。
    const logError = appendFanLogLine(this.logDir, line, this.logPath);

    // 路径二：回调通知界面 / CSV；回调异常不应影响联动逻辑。
    if (this.onCommandLog) {
      try {
        this.onCommandLog(Object.assign({}, entry, logError ? { logError: logError } : {}), line);
      } catch (e) {
        // 渲染层异常忽略，动作本身已记录到日志
      }
    }

    return {
      ok: logError ? false : true,
      simulated: true,
      entry: entry,
      error: logError || ''
    };
  }

  /** 模拟启动风机。 */
  turnOn(reason) { return this._write('ON', reason); }

  /** 模拟停止风机。 */
  turnOff(reason) { return this._write('OFF', reason); }
}

module.exports = MockFanTransport;
module.exports.MockFanTransport = MockFanTransport;
