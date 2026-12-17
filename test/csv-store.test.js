/**
 * core/csv-store.js 单元测试（阶段 1）
 * 验证 CSV 表头/数据行/事件行格式逐字不变、行数计数、closeCsv 返回值。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCsvStore, csvCell } = require('../core/csv-store.js');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esd-csv-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function makeStore(dir, opts) {
  const o = opts || {};
  const msgs = [];
  const store = createCsvStore({
    csvDir: () => dir,
    now: () => new Date(2026, 11, 17, 10, 20, 30, 456),
    onMessage: m => msgs.push(m),
    getFanState: o.getFanState || (() => ({ state: 'ON', mode: 'auto', reason: '测试中' }))
  });
  return { store, msgs };
}

test('csvCell：含逗号/引号/换行时加引号并转义双引号', () => {
  assert.equal(csvCell('abc'), 'abc');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('a"b'), '"a""b"');
  assert.equal(csvCell('a\nb'), '"a\nb"');
  assert.equal(csvCell(null), '');
});

test('openCsv：创建带 BOM 表头的文件，文件名含时间戳', () => withTmp((dir) => {
  const { store, msgs } = makeStore(dir);
  store.openCsv();
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^ESD_20261217_102030_456\.csv$/);
  const content = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  assert.ok(content.startsWith('\uFEFF时间,报警等级,静电压(V)'));
  assert.ok(msgs.some(m => m.type === 'csv' && m.file));
}));

test('appendCsv：数据行格式与风机状态列正确，行数计数', () => withTmp((dir) => {
  const { store } = makeStore(dir);
  store.openCsv();
  store.appendCsv({ date: '10:20:31', value: 1.5, raw: 1500, temperature: 25, humidity: 60, level: 3 });
  store.appendCsv({ date: '10:20:32', value: 0.3, level: 0 });
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  // 表头 + 2 数据行
  assert.equal(lines.length, 3);
  assert.ok(lines[1].startsWith('10:20:31,3,1500.0,1500,25,60,ON,auto,测试中'));
  assert.ok(lines[2].startsWith('10:20:32,0,300.0,,,'));
  const done = store.closeCsv();
  assert.equal(done.count, 2);           // 只算数据行，不含表头
  assert.equal(done.file, file);
}));

test('writeFanEventRow：事件行前6列留空，后3列填风机信息', () => withTmp((dir) => {
  const { store } = makeStore(dir);
  store.openCsv();
  store.writeFanEventRow(
    { state: 'OFF', mode: 'manual-off', reason: 'x' },
    { type: 'FAN_MANUAL_OFF', message: '手动强关' }
  );
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  assert.equal(lines[1], ',,,,,,OFF,manual-off,FAN_MANUAL_OFF · 手动强关');
}));

test('未 open 时 append/事件行为 no-op，close 返回 null', () => {
  const { store } = makeStore('/nonexistent');
  assert.doesNotThrow(() => store.appendCsv({ value: 1 }));
  assert.doesNotThrow(() => store.writeFanEventRow({}, {}));
  assert.equal(store.closeCsv(), null);
});

test('closeCsv 后再 open，行数重新计数', () => withTmp((dir) => {
  const { store } = makeStore(dir);
  store.openCsv();
  store.appendCsv({ value: 1 });
  store.closeCsv();
  store.openCsv();
  store.appendCsv({ value: 2 });
  store.appendCsv({ value: 3 });
  assert.equal(store.closeCsv().count, 2);
}));
