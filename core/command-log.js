/**
 * core/command-log.js — 风机指令日志 fan.log 落盘（阶段 1 纯搬移）
 *
 * 消掉两份复制的 fs 落盘样板：
 *   - src/fan-transport.js   MockFanTransport._write
 *   - src/fan-transport-tcp.js TcpFanTransport._write
 *
 * 职责边界（保证行为逐字不变）：
 *   本模块只做「mkdir → appendFileSync fan.log」并返回 logError（失败原因）。
 *   日志行内容构造、entry 结构、onCommandLog 回调及错误如何合并回 entry，
 *   全部留给各 transport 原样保留——两处的回调语义不同（Mock 在 entry 带 logError，
 *   TCP 把错误追加进 entry.error），不能在这里统一。
 */
'use strict';

const fs = require('fs');
const path = require('path');

/**
 * 追加一条指令日志到 fan.log。
 * @param {string} logDir 日志目录
 * @param {string} line 已构造好的日志行（含结尾 \n）
 * @param {string} [logPath] 覆盖默认 <logDir>/fan.log
 * @returns {string|null} 写盘失败原因，成功为 null
 */
function appendFanLogLine(logDir, line, logPath) {
  const target = logPath || path.join(logDir, 'fan.log');
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(target, line, 'utf8');
    return null;
  } catch (e) {
    return e.message;
  }
}

module.exports = { appendFanLogLine };
