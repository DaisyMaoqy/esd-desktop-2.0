'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { CH, LEGACY, resolveChannel } = require('../shared/ipc-channels.js');

const ROOT = path.join(__dirname, '..');

test('频道常量值唯一，无重复字符串', () => {
  const vals = Object.values(CH);
  assert.equal(new Set(vals).size, vals.length, '存在重复的频道字符串');
});

test('中文频道已改英文名，旧名映射正确', () => {
  assert.equal(CH.START, 'esd:start');
  assert.equal(CH.STOP, 'esd:stop');
  assert.equal(LEGACY['start采集'], 'esd:start');
  assert.equal(LEGACY['stop采集'], 'esd:stop');
  assert.equal(resolveChannel('start采集'), 'esd:start');
  assert.equal(resolveChannel('stop采集'), 'esd:stop');
  assert.equal(resolveChannel('esd:start'), 'esd:start', '新名应原样返回');
  assert.equal(resolveChannel('unknown-channel'), 'unknown-channel', '未知名原样返回');
});

test('GET 请求频道与广播频道分离（invoke 改造前提）', () => {
  assert.notEqual(CH.FAN_GET_STATE, CH.FAN_STATE);
  assert.notEqual(CH.FAN_GET_HARDWARE, CH.FAN_HARDWARE_STATUS);
  assert.notEqual(CH.FAN_THRESHOLD_GET, CH.FAN_THRESHOLD_CONFIG);
  assert.notEqual(CH.FAN_RELAY_GET_CONFIG, CH.FAN_RELAY_CONFIG);
  assert.notEqual(CH.CONN_GET_CONFIG, CH.CONN_CONFIG);
  assert.notEqual(CH.ALARM_GET_CONFIG, CH.ALARM_CONFIG);
});

// 防回归：main / preload / float-preload 三处不得再出现频道字符串字面量，
// 必须引用 shared/ipc-channels.js 常量。允许白名单仅为兼容注释性出现。
const IPC_FILES = [
  'main.js', 'preload.js', path.join('src', 'float-preload.js')
];
const CHANNEL_LITERALS = [
  'start采集', 'stop采集', 'list-ports', 'ports-list', 'sensor-tcp-test',
  'worker-message', 'toggle-float', 'fan-set-mode', 'fan-test', 'fan-command',
  'fan-get-state', 'fan-state', 'fan-config', 'fan-get-hardware', 'fan-hardware-status',
  'fan-threshold-get', 'fan-threshold-set', 'fan-threshold-reset', 'fan-threshold-config',
  'fan-relay-get-config', 'fan-relay-set-config', 'fan-relay-test', 'fan-relay-config',
  'conn-get-config', 'conn-set-config', 'conn-config',
  'alarm-get-config', 'alarm-set-config', 'alarm-config', 'alarm-beep',
  'ui-fit-zoom', 'layout-mode',
  'float-data', 'float-ignore', 'float-drag-by', 'float-resize-begin', 'float-resize-by',
  'float-resize-end', 'float-close', 'float-open-main', 'float-context-menu',
  'float-fan-state', 'float-fan-hardware', 'float-alarm-config'
];

test('三处 IPC 文件不再硬编码频道字符串字面量（兼容注册除外）', () => {
  const allowed = new Set(['start采集', 'stop采集']); // main.js 的旧名兼容注册
  const hits = [];
  for (const rel of IPC_FILES) {
    const full = path.join(ROOT, rel);
    const src = fs.readFileSync(full, 'utf8');
    // 去掉整行注释，避免注释里的旧名说明误报
    const code = src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    for (const lit of CHANNEL_LITERALS) {
      if (allowed.has(lit)) continue;
      if (code.includes("'" + lit + "'") || code.includes('"' + lit + '"')) {
        hits.push(rel + ' → ' + lit);
      }
    }
  }
  assert.deepEqual(hits, [], '发现残留频道字面量:\n' + hits.join('\n'));
});
