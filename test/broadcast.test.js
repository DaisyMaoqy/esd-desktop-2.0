/**
 * windows/broadcast.js 单元测试（阶段 1，抽取#4）
 * 验证主窗/悬浮球配对发送、频道名不同、悬浮球销毁时不发送。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createBroadcaster } = require('../windows/broadcast.js');

function makeSpy(alive) {
  const main = [], float = [];
  const bc = createBroadcaster({
    sendToMain: (c, p) => main.push([c, p]),
    sendToFloat: (c, p) => float.push([c, p]),
    isFloatAlive: () => alive
  });
  return { bc, main, float };
}

test('toBoth：主窗与悬浮球各发一次，频道名可不同', () => {
  const { bc, main, float } = makeSpy(true);
  const payload = { state: 'ON' };
  bc.toBoth('fan-state', 'float-fan-state', payload);
  assert.deepEqual(main, [['fan-state', payload]]);
  assert.deepEqual(float, [['float-fan-state', payload]]);
});

test('toBoth：悬浮球销毁时只发主窗', () => {
  const { bc, main, float } = makeSpy(false);
  bc.toBoth('alarm-config', 'float-alarm-config', { t3: 1500 });
  assert.equal(main.length, 1);
  assert.equal(float.length, 0);
});

test('toMain / toFloat：单发目标正确', () => {
  const { bc, main, float } = makeSpy(true);
  bc.toMain('conn-config', { a: 1 });
  bc.toFloat('float-data', { v: 2 });
  assert.deepEqual(main, [['conn-config', { a: 1 }]]);
  assert.deepEqual(float, [['float-data', { v: 2 }]]);
});

test('toFloat：悬浮球未存活时静默', () => {
  const { bc, float } = makeSpy(false);
  assert.doesNotThrow(() => bc.toFloat('float-data', {}));
  assert.equal(float.length, 0);
});
