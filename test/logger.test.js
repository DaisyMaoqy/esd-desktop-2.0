/**
 * core/logger.js 单元测试（阶段 3）
 * 覆盖：行格式、字段序列化、单行压平、级别过滤、按大小滚动与归档上限、
 * 写盘失败静默降级（永不抛异常）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLogger, formatLine, oneLine, formatFields } = require('../core/logger.js');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esd-applog-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const FIXED = new Date(2026, 11, 17, 16, 20, 31, 123);   // 2026-12-17 16:20:31.123

test('formatLine：时间/级别/标签/消息格式固定', () => {
  const line = formatLine(FIXED, 'info', '采集', '开始采集');
  assert.equal(line, '[2026-12-17 16:20:31.123] [INFO] [采集] 开始采集');
});

test('formatLine：带字段时追加 | k=v', () => {
  const line = formatLine(FIXED, 'warn', '风机', '补发停机', { host: '192.168.1.233', port: 3022 });
  assert.equal(line, '[2026-12-17 16:20:31.123] [WARN] [风机] 补发停机 | host=192.168.1.233 port=3022');
});

test('oneLine：换行压成空格，保证一行一条', () => {
  assert.equal(oneLine('第一行\n第二行\r\n第三行'), '第一行 第二行 第三行');
  assert.equal(oneLine(null), '');
  assert.equal(oneLine(undefined), '');
});

test('formatFields：undefined 字段跳过，空对象不加竖线', () => {
  assert.equal(formatFields({ a: 1, b: undefined, c: 'x' }), ' | a=1 c=x');
  assert.equal(formatFields({}), '');
  assert.equal(formatFields(null), '');
});

test('写入：落盘内容与 formatLine 一致且以换行结尾', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED });
  assert.equal(log.info('采集', '开始采集', { mock: false }), true);
  const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
  assert.equal(text, '[2026-12-17 16:20:31.123] [INFO] [采集] 开始采集 | mock=false\n');
}));

test('写入：多条追加不覆盖，目录不存在自动创建', () => withTmp((dir) => {
  const sub = path.join(dir, 'nested', 'ESD-FanLog');
  const log = createLogger({ dir: sub, now: () => FIXED });
  log.info('A', 'one');
  log.info('B', 'two');
  const lines = fs.readFileSync(path.join(sub, 'app.log'), 'utf8').split('\n');
  assert.equal(lines.length, 3);            // 两条 + 末尾空串
  assert.ok(lines[0].includes('[A] one'));
  assert.ok(lines[1].includes('[B] two'));
}));

test('级别过滤：低于 minLevel 不落盘且返回 false', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED, level: 'warn' });
  assert.equal(log.debug('T', 'd'), false);
  assert.equal(log.info('T', 'i'), false);
  assert.equal(log.warn('T', 'w'), true);
  assert.equal(log.error('T', 'e'), true);
  const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
  assert.ok(!text.includes('] d'));
  assert.ok(!text.includes('] i'));
  assert.ok(text.includes('[WARN]'));
  assert.ok(text.includes('[ERROR]'));
}));

test('默认级别 info：debug 被丢弃', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED });
  assert.equal(log.debug('T', 'noise'), false);
  assert.equal(fs.existsSync(path.join(dir, 'app.log')), false);
}));

test('未知级别按 info 处理', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED });
  assert.equal(log.log('weird', 'T', 'x'), true);
  assert.ok(fs.readFileSync(path.join(dir, 'app.log'), 'utf8').includes('[INFO]'));
}));

test('滚动：超过 maxBytes 后归档为 app.log.1，新文件继续写', () => withTmp((dir) => {
  // 每行约 68 字节、maxBytes=200：第 3 行写入前触发滚动（136+68>200），
  // 之后 app.log.1 = 前两行、app.log = 后两行。只写 4 行以保证只发生一次滚动，
  // 否则多次滚动会把最早的 line-0 挤进更旧的归档甚至删除（那是下一条用例的范畴）。
  const log = createLogger({ dir, now: () => FIXED, maxBytes: 200 });
  for (let i = 0; i < 4; i++) log.info('T', 'line-' + i + '-padding-padding-padding');
  assert.equal(fs.existsSync(path.join(dir, 'app.log')), true);
  assert.equal(fs.existsSync(path.join(dir, 'app.log.1')), true);
  // 归档里是较早的两行，当前文件是较新的两行
  const archived = fs.readFileSync(path.join(dir, 'app.log.1'), 'utf8');
  assert.ok(archived.includes('line-0'));
  assert.ok(archived.includes('line-1'));
  const current = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
  assert.ok(current.includes('line-2'));
  assert.ok(current.includes('line-3'));
  // 当前文件不得超上限
  assert.ok(fs.statSync(path.join(dir, 'app.log')).size <= 200);
}));

test('滚动：归档个数不超过 maxFiles，最旧的被删除', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED, maxBytes: 120, maxFiles: 2 });
  for (let i = 0; i < 40; i++) log.info('T', 'x'.repeat(40) + i);
  const names = fs.readdirSync(dir).sort();
  assert.deepEqual(names, ['app.log', 'app.log.1', 'app.log.2']);
  // 最早的 line-0 已被挤掉
  const all = names.map(n => fs.readFileSync(path.join(dir, n), 'utf8')).join('');
  assert.ok(!all.includes('x'.repeat(40) + '0\n'));
}));

test('滚动：单行本身超过 maxBytes 时仍会滚动，不撑破上限', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED, maxBytes: 80 });
  log.info('T', 'a'.repeat(60));
  log.info('T', 'b'.repeat(60));
  assert.equal(fs.existsSync(path.join(dir, 'app.log.1')), true);
}));

test('写盘失败：静默返回 false，绝不抛异常', () => withTmp((dir) => {
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');   // dir 指向一个文件 → mkdirSync 失败
  const log = createLogger({ dir: blocker, now: () => FIXED });
  let threw = false;
  let r = null;
  try { r = log.error('T', 'boom'); } catch (e) { threw = true; }
  assert.equal(threw, false);
  assert.equal(r, false);
}));

test('写盘失败：onError 收到异常但不外抛；onError 自身抛错也被吞掉', () => withTmp((dir) => {
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'x');
  let seen = null;
  const log = createLogger({ dir: blocker, now: () => FIXED, onError: e => { seen = e; } });
  assert.equal(log.info('T', 'x'), false);
  assert.ok(seen instanceof Error);

  const log2 = createLogger({ dir: blocker, now: () => FIXED, onError: () => { throw new Error('cb'); } });
  let threw = false;
  try { log2.info('T', 'x'); } catch (e) { threw = true; }
  assert.equal(threw, false);
}));

test('dir 为函数时每次写入取值（支持运行期目录变化）', () => withTmp((dir) => {
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  let cur = a;
  const log = createLogger({ dir: () => cur, now: () => FIXED });
  log.info('T', 'to-a');
  cur = b;
  log.info('T', 'to-b');
  assert.ok(fs.readFileSync(path.join(a, 'app.log'), 'utf8').includes('to-a'));
  assert.ok(fs.readFileSync(path.join(b, 'app.log'), 'utf8').includes('to-b'));
}));

test('fileName 可覆盖；logPath 返回实际路径', () => withTmp((dir) => {
  const log = createLogger({ dir, fileName: 'custom.log', now: () => FIXED });
  log.info('T', 'x');
  assert.equal(log.logPath(), path.join(dir, 'custom.log'));
  assert.equal(fs.existsSync(path.join(dir, 'custom.log')), true);
}));

test('消息含换行时落盘仍是一行一条', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED });
  log.error('worker', '第一行\n第二行');
  const text = fs.readFileSync(path.join(dir, 'app.log'), 'utf8');
  assert.equal(text.split('\n').length, 2);   // 一行内容 + 末尾空串
  assert.ok(text.includes('第一行 第二行'));
}));

test('标签为空时用 - 占位', () => withTmp((dir) => {
  const log = createLogger({ dir, now: () => FIXED });
  log.info('', 'x');
  assert.ok(fs.readFileSync(path.join(dir, 'app.log'), 'utf8').includes('[-] x'));
}));
