/**
 * core/worker-manager.js 单元测试（阶段 1）
 * 用假 spawn（EventEmitter）验证参数/env/事件接线，用纯函数验证行缓冲解析。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createWorkerManager, createLineDecoder, makeWorkerEnv } = require('../core/worker-manager.js');

// ---------- WORKER_ENV ----------
test('makeWorkerEnv：注入 ELECTRON_RUN_AS_NODE=1 且保留其它环境变量', () => {
  const env = makeWorkerEnv({ PATH: '/bin', ELECTRON_RUN_AS_NODE: '0' });
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.PATH, '/bin');
});

// ---------- 行解码器 ----------
test('createLineDecoder：完整多行一次解析', () => {
  const got = [];
  const d = createLineDecoder(m => got.push(m));
  d.write('{"type":"a"}\n{"type":"b"}\n');
  assert.deepEqual(got, [{ type: 'a' }, { type: 'b' }]);
});

test('createLineDecoder：跨 chunk 的半行正确拼接', () => {
  const got = [];
  const d = createLineDecoder(m => got.push(m));
  d.write('{"type":"data","v":');
  assert.equal(got.length, 0);            // 半行不触发
  d.write('42}\n');
  assert.deepEqual(got, [{ type: 'data', v: 42 }]);
});

test('createLineDecoder：跳过空行，解析失败走 onParseError', () => {
  const got = [], bad = [];
  const d = createLineDecoder(m => got.push(m), line => bad.push(line));
  d.write('\n{bad json}\n{"ok":1}\n');
  assert.deepEqual(got, [{ ok: 1 }]);
  assert.deepEqual(bad, ['{bad json}']);
});

test('createLineDecoder：无 onParseError 时非法 JSON 静默', () => {
  const got = [];
  const d = createLineDecoder(m => got.push(m));
  assert.doesNotThrow(() => d.write('not json\n{"ok":1}\n'));
  assert.deepEqual(got, [{ ok: 1 }]);
});

test('createLineDecoder：reset 丢弃半行缓冲', () => {
  const got = [];
  const d = createLineDecoder(m => got.push(m));
  d.write('{"a":');   // 半行残留
  d.reset();          // 丢弃
  d.write('{"b":2}\n');
  assert.deepEqual(got, [{ b: 2 }]);   // 旧半行不再与新行拼接
});

// ---------- spawnWorker 接线 ----------
function fakeSpawn() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 12345;
  return child;
}

test('spawnWorker：用 execPath/workerPath/args 与 WORKER_ENV 起进程', () => {
  const calls = [];
  const mgr = createWorkerManager({
    execPath: '/path/to/node.exe',
    workerPath: '/app/src/serial-worker.js',
    env: { FOO: 'bar' },
    spawn: (exec, args, opts) => { calls.push({ exec, args, opts }); return fakeSpawn(); }
  });
  mgr.spawnWorker(['--mock'], {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exec, '/path/to/node.exe');
  assert.deepEqual(calls[0].args, ['/app/src/serial-worker.js', '--mock']);
  assert.equal(calls[0].opts.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(calls[0].opts.env.FOO, 'bar');
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
});

test('spawnWorker：stdout 行转发到 onLine，stderr 转发到 onStderr', () => {
  let child;
  const mgr = createWorkerManager({
    workerPath: 'w.js',
    spawn: () => (child = fakeSpawn())
  });
  const lines = [], errs = [];
  mgr.spawnWorker([], { onLine: m => lines.push(m), onStderr: s => errs.push(s) });
  child.stdout.emit('data', Buffer.from('{"type":"status","connected":true}\n'));
  child.stderr.emit('data', Buffer.from('boom\n'));
  assert.deepEqual(lines, [{ type: 'status', connected: true }]);
  assert.deepEqual(errs, ['boom\n']);
});

test('spawnWorker：exit/close/error 事件转发', () => {
  let child;
  const mgr = createWorkerManager({ workerPath: 'w.js', spawn: () => (child = fakeSpawn()) });
  const seen = [];
  mgr.spawnWorker([], {
    onExit: c => seen.push(['exit', c]),
    onClose: c => seen.push(['close', c]),
    onError: e => seen.push(['error', e.message])
  });
  child.emit('exit', 0);
  child.emit('close', 1);
  child.emit('error', new Error('spawn fail'));
  assert.deepEqual(seen, [['exit', 0], ['close', 1], ['error', 'spawn fail']]);
});

test('spawnWorker：未注册回调时不附加多余监听器', () => {
  let child;
  const mgr = createWorkerManager({ workerPath: 'w.js', spawn: () => (child = fakeSpawn()) });
  mgr.spawnWorker([], {});
  assert.equal(child.stdout.listenerCount('data'), 0);
  assert.equal(child.stderr.listenerCount('data'), 0);
  assert.equal(child.listenerCount('exit'), 0);
});
