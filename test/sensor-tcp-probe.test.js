/**
 * src/sensor-tcp-probe.js 单元测试（阶段 1 回归）
 * 注入假 workerManager，验证重构后对外行为（成功/失败诊断/参数）不变，不连真实硬件。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { probeSensorTcp } = require('../src/sensor-tcp-probe.js');

/** 假 manager：记录 spawnWorker 的 args/handlers，返回一个可触发 kill 的假子进程。 */
function fakeManager(behavior) {
  const rec = { args: null, handlers: null, killed: false };
  const child = { kill: () => { rec.killed = true; } };
  const mgr = {
    spawnWorker(args, handlers) {
      rec.args = args;
      rec.handlers = handlers;
      if (behavior) behavior(handlers, rec);
      return child;
    }
  };
  return { mgr, rec };
}

test('缺 IP / 非法端口：同步返回失败，不起进程', async () => {
  const { mgr, rec } = fakeManager();
  const r1 = await probeSensorTcp({ tcpHost: '', tcpPort: 4001 }, { workerManager: mgr });
  assert.equal(r1.ok, false);
  const r2 = await probeSensorTcp({ tcpHost: '1.2.3.4', tcpPort: 99999 }, { workerManager: mgr });
  assert.equal(r2.ok, false);
  assert.equal(rec.args, null, '非法参数不应启动 worker');
});

test('收到 data 帧 → 成功，并 kill 子进程', async () => {
  const { mgr, rec } = fakeManager((h) => {
    // 真实 stdout 是异步事件：等 spawnWorker 返回、probe 赋值后再触发。
    queueMicrotask(() => {
      h.onLine({ type: 'status', connected: true });
      h.onLine({ type: 'data', data: { value: 1.5, temperature: 25, humidity: 60, level: 3 } });
    });
  });
  const r = await probeSensorTcp({ tcpHost: '1.2.3.4', tcpPort: 4001, slave: 2 }, { workerManager: mgr });
  assert.equal(r.ok, true);
  assert.match(r.msg, /1\.5 kV/);
  assert.equal(r.data.level, 3);
  assert.equal(rec.killed, true);
});

test('参数透传：--tcp-host/--tcp-port/--slave/--interval', async () => {
  const { mgr, rec } = fakeManager((h) => {
    h.onLine({ type: 'data', data: { value: 1, temperature: 20, humidity: 50, level: 0 } });
  });
  await probeSensorTcp({ tcpHost: '10.0.0.1', tcpPort: 5000, slave: 3 }, { workerManager: mgr });
  assert.deepEqual(rec.args, ['--tcp-host', '10.0.0.1', '--tcp-port', '5000', '--slave', '3', '--interval', '300']);
});

test('close 且未收到数据 → 失败诊断含 IP/端口', async () => {
  const { mgr } = fakeManager((h) => { h.onClose(0); });
  const r = await probeSensorTcp({ tcpHost: '1.2.3.4', tcpPort: 4001 }, { workerManager: mgr });
  assert.equal(r.ok, false);
  assert.match(r.msg, /无法连接 1\.2\.3\.4:4001/);
});

test('error 事件 → 失败诊断含原因', async () => {
  const { mgr } = fakeManager((h) => { h.onError(new Error('spawn fail')); });
  const r = await probeSensorTcp({ tcpHost: '1.2.3.4', tcpPort: 4001 }, { workerManager: mgr });
  assert.equal(r.ok, false);
  assert.match(r.msg, /spawn fail/);
});

test('stderr 累积进诊断信息', async () => {
  const { mgr } = fakeManager((h) => {
    h.onStderr('ECONNREFUSED\n');
    h.onClose(1);
  });
  const r = await probeSensorTcp({ tcpHost: '1.2.3.4', tcpPort: 4001 }, { workerManager: mgr });
  assert.equal(r.ok, false);
  assert.match(r.msg, /ECONNREFUSED/);
});
