'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { CH, LEGACY, LEGACY_NAMES, resolveChannel } = require('../shared/ipc-channels.js');

const ROOT = path.join(__dirname, '..');

test('频道常量值唯一，无重复字符串', () => {
  const vals = Object.values(CH);
  assert.equal(new Set(vals).size, vals.length, '存在重复的频道字符串');
});

test('中文频道已改英文名，旧名映射正确', () => {
  assert.equal(CH.START, 'esd:start');
  assert.equal(CH.STOP, 'esd:stop');
  assert.equal(LEGACY_NAMES.START, 'start采集');
  assert.equal(LEGACY_NAMES.STOP, 'stop采集');
  assert.equal(LEGACY[LEGACY_NAMES.START], 'esd:start');
  assert.equal(LEGACY[LEGACY_NAMES.STOP], 'esd:stop');
  assert.equal(resolveChannel('start采集'), 'esd:start');
  assert.equal(resolveChannel('stop采集'), 'esd:stop');
  assert.equal(resolveChannel('esd:start'), 'esd:start', '新名应原样返回');
  assert.equal(resolveChannel('unknown-channel'), 'unknown-channel', '未知名原样返回');
});

test('旧名与新名必须不同值（兼容注册不得与新名撞车）', () => {
  // 回归背景：main.js 曾用 ipcMain.on(LEGACY['start采集'], ...) 做兼容注册，
  // 而 LEGACY[...] 的值就是 CH.START，等于在同一频道注册两次 handler，
  // 导致点一次「开始采集」执行两次（建两个 CSV、worker 启停两次）。
  assert.notEqual(LEGACY_NAMES.START, CH.START, '旧名与新名同值，兼容注册会重复注册');
  assert.notEqual(LEGACY_NAMES.STOP, CH.STOP, '旧名与新名同值，兼容注册会重复注册');
  const legacyVals = Object.values(LEGACY_NAMES);
  const chVals = Object.values(CH);
  for (const v of legacyVals) {
    assert.ok(!chVals.includes(v), '旧名 ' + v + ' 与某个 CH 频道撞值');
  }
});

test('main.js 的 IPC 注册不得出现同一频道重复注册', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const names = {};
  for (const [k, v] of Object.entries(CH)) names['CH.' + k] = v;
  for (const [k, v] of Object.entries(LEGACY_NAMES)) names['LEGACY_NAMES.' + k] = v;
  // LEGACY['旧名'] 形式：其值是映射后的**新名**，必须一并纳入重复检测，
  // 否则「用 LEGACY[...] 注册」这类写法会绕过守护（历史缺陷正是这种写法）。
  for (const [k, v] of Object.entries(LEGACY)) names["LEGACY['" + k + "']"] = v;

  const seen = new Map();
  // 匹配三种形式：CH.X / LEGACY_NAMES.X / LEGACY['旧名']
  const re = /ipcMain\.(on|handle)\(\s*(CH\.[A-Z_]+|LEGACY_NAMES\.[A-Z_]+|LEGACY\['[^']+'\])\s*,/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const kind = m[1];
    const expr = m[2].trim();
    const channel = names[expr];
    if (channel === undefined) continue;
    const key = kind + ':' + channel;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  const dups = [...seen.entries()].filter(([, n]) => n > 1);
  assert.deepEqual(dups, [], '发现同一频道重复注册（会一次点击触发多次 handler）:\n' +
    dups.map(([k, n]) => '  ' + k + ' × ' + n).join('\n'));
});

test('main.js 兼容注册监听的是旧名本身，不是映射后的新名', () => {
  const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  assert.ok(/ipcMain\.on\(\s*LEGACY_NAMES\.START\s*,/.test(src),
    'main.js 应使用 LEGACY_NAMES.START 注册旧名兼容');
  assert.ok(/ipcMain\.on\(\s*LEGACY_NAMES\.STOP\s*,/.test(src),
    'main.js 应使用 LEGACY_NAMES.STOP 注册旧名兼容');
  assert.ok(!/ipcMain\.(on|handle)\(\s*LEGACY\[/.test(src),
    'main.js 不得用 LEGACY[...] 注册——那是映射后的新名，会与 CH.* 重复注册');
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
