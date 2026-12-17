/**
 * core/command-log.js 单元测试（阶段 1）
 * 验证 fan.log 落盘内容与格式逐字不变、默认路径、写失败返回 logError。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { appendFanLogLine } = require('../core/command-log.js');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esd-log-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('appendFanLogLine：写入默认 fan.log，内容逐字一致', () => withTmp((dir) => {
  const line = '[2026/12/17 10:00:00] 启动 | 原因：测试 | 模拟执行\n';
  const err = appendFanLogLine(dir, line);
  assert.equal(err, null);
  assert.equal(fs.readFileSync(path.join(dir, 'fan.log'), 'utf8'), line);
}));

test('appendFanLogLine：多次追加不覆盖', () => withTmp((dir) => {
  appendFanLogLine(dir, 'line1\n');
  appendFanLogLine(dir, 'line2\n');
  assert.equal(fs.readFileSync(path.join(dir, 'fan.log'), 'utf8'), 'line1\nline2\n');
}));

test('appendFanLogLine：可覆盖 logPath', () => withTmp((dir) => {
  const custom = path.join(dir, 'custom.log');
  appendFanLogLine(dir, 'x\n', custom);
  assert.equal(fs.readFileSync(custom, 'utf8'), 'x\n');
}));

test('appendFanLogLine：写盘失败返回 logError 而非抛出', () => withTmp((dir) => {
  // 把 logDir 指向一个已存在的文件，mkdirSync 会失败。
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  const err = appendFanLogLine(blocker, 'line\n');
  assert.equal(typeof err, 'string');
  assert.ok(err.length > 0);
}));
