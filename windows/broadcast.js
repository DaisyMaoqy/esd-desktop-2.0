/**
 * windows/broadcast.js — 主窗 + 悬浮球双窗口广播配对（阶段 1，抽取#4）
 *
 * 收敛原 main.js 里"每个 broadcast 函数手写一对 webContents.send"的样板：
 *   - toMain:  仅主窗
 *   - toFloat: 仅悬浮球（内部已判 isDestroyed）
 *   - toBoth:  主窗 + 悬浮球，两个频道可不同（fan-state / float-fan-state 等）
 *
 * 依赖注入 sendToMain(channel, payload) 与 isFloatAlive()/sendToFloat(channel, payload)，
 * 本模块不碰 BrowserWindow 全局，便于用假函数单测频道配对与 payload 传递。
 * 频道名本身不改（改名属阶段 2），这里只收敛发送样板。
 */
'use strict';

function createBroadcaster(opts) {
  const o = opts || {};
  const sendToMain = typeof o.sendToMain === 'function' ? o.sendToMain : () => {};
  const sendToFloat = typeof o.sendToFloat === 'function' ? o.sendToFloat : () => {};
  const isFloatAlive = typeof o.isFloatAlive === 'function' ? o.isFloatAlive : () => false;

  function toMain(channel, payload) { sendToMain(channel, payload); }

  function toFloat(channel, payload) {
    if (!isFloatAlive()) return;
    sendToFloat(channel, payload);
  }

  function toBoth(mainChannel, floatChannel, payload) {
    sendToMain(mainChannel, payload);
    if (isFloatAlive()) sendToFloat(floatChannel, payload);
  }

  return { toMain, toFloat, toBoth };
}

module.exports = { createBroadcaster };
