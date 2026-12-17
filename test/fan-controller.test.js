/**
 * fan-controller.js 状态机单元测试（阶段 0，零依赖 node:test）
 * 用假时钟 + 内存假执行器驱动，绝不写日志、绝不碰真实硬件。
 * 重点回归踩坑产物：确认期、迟滞、超时、手动闭锁、FAULT 自愈、软失败补发、会话复位。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const FanController = require('../src/fan-controller.js');

// ---------- 测试替身 ----------
function fakeClock(start) {
  let t = start == null ? 1000 : start;
  return {
    now: () => t,
    advance: (ms) => { t += ms; },
    set: (v) => { t = v; }
  };
}

/**
 * 内存假执行器：可控链路是否就绪、是否强制失败，记录每次下发。
 * ready=false 模拟串口服务器 TCP 空闲断链；fail=true 模拟帧提交失败。
 */
function fakeTransport(opts) {
  const o = opts || {};
  const tr = {
    calls: [],
    ready: o.ready !== false,
    fail: !!o.fail,
    warmups: 0,
    isReady() { return this.ready; },
    warmUp() { this.warmups++; },
    turnOn(reason) {
      this.calls.push({ action: 'on', reason });
      return { ok: this.ready && !this.fail, simulated: false, error: this.fail ? 'fake fail' : '' };
    },
    turnOff(reason) {
      this.calls.push({ action: 'off', reason });
      return { ok: this.ready && !this.fail, simulated: false, error: this.fail ? 'fake fail' : '' };
    }
  };
  return tr;
}

function makeCtrl(opts) {
  const o = opts || {};
  const clock = o.clock || fakeClock();
  const transport = o.transport || fakeTransport();
  const events = [];
  const ctrl = new FanController({
    config: o.config || {},
    transport: transport,
    now: clock.now,
    // 数据源超时定时器由测试手动推进假时钟后调 checkSourceTimeout，避免真实异步。
    setTimeout: () => 1,
    clearTimeout: () => {},
    onEvent: (ev) => events.push(typeof ev === 'string' ? ev : ev.type),
    onStateChange: () => {}
  });
  return { ctrl, clock, transport, events };
}

/** 推一帧：level 与 absVolt 分开传，便于构造“红色预警=level3”与“低压”场景。 */
function frame(ctrl, clock, absVolt, level) {
  return ctrl.onFrame({ v: absVolt }, level == null ? 0 : level, absVolt);
}

function lastCall(tr) { return tr.calls[tr.calls.length - 1]; }

// ---------- 阈值判级 → 状态迁移 ----------
test('初始状态：自动模式待机、数据源未连接', () => {
  const { ctrl } = makeCtrl();
  assert.equal(ctrl.state, 'OFF');
  assert.equal(ctrl.mode, 'auto');
  assert.equal(ctrl.sourceConnected, false);
  assert.equal(ctrl.statusLabel(), '待机');
});

test('OFF → START_PENDING → ON（红色持续 tOnMs 后发启动帧）', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);            // t=1000 红色，进入确认期
  assert.equal(ctrl.state, 'START_PENDING');
  assert.equal(transport.calls.length, 0);
  clock.advance(99);
  frame(ctrl, clock, 1600, 3);            // 未到 100ms，不触发
  assert.equal(ctrl.state, 'START_PENDING');
  clock.advance(1);
  frame(ctrl, clock, 1600, 3);            // 满 100ms
  assert.equal(ctrl.state, 'ON');
  assert.equal(lastCall(transport).action, 'on');
});

test('START_PENDING 电压回落 → 取消启动，不发帧', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(200);
  frame(ctrl, clock, 1000, 0);            // 红色消失
  assert.equal(ctrl.state, 'OFF');
  assert.equal(transport.calls.length, 0);
});

test('ON → STOP_PENDING → OFF（低压持续 tOffMs 后发停机帧）', () => {
  const cfg = { tOffMs: 300 };
  const { ctrl, clock, transport } = makeCtrl({ config: cfg });
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  clock.advance(1);
  frame(ctrl, clock, 1000, 0);            // 低压，进入停止确认
  assert.equal(ctrl.state, 'STOP_PENDING');
  clock.advance(299);
  frame(ctrl, clock, 1000, 0);
  assert.equal(ctrl.state, 'STOP_PENDING');
  clock.advance(1);
  frame(ctrl, clock, 1000, 0);
  assert.equal(ctrl.state, 'OFF');
  assert.equal(lastCall(transport).action, 'off');
});

test('STOP_PENDING 电压回升 → 取消停机', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);
  frame(ctrl, clock, 1000, 0);            // STOP_PENDING
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // 电压回升
  assert.equal(ctrl.state, 'ON');
  assert.equal(transport.calls.length, 1); // 只有那一帧启动
});

test('运行超过 tMaxRunMs → 强制停机 + MAX_RUN_TIMEOUT 告警', () => {
  const cfg = { tMaxRunMs: 1000 };
  const { ctrl, clock, transport } = makeCtrl({ config: cfg });
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON, onSince=1100
  clock.advance(1000);
  frame(ctrl, clock, 1600, 3);            // 超时
  assert.equal(ctrl.state, 'OFF');
  assert.equal(ctrl.alarm && ctrl.alarm.type, 'MAX_RUN_TIMEOUT');
  assert.equal(lastCall(transport).action, 'off');
});

// ---------- 手动闭锁 ----------
test('manual-off 闭锁自动逻辑并下发停机帧', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  ctrl.setMode('manual-off');
  assert.equal(ctrl.state, 'MANUAL_OFF');
  assert.equal(lastCall(transport).action, 'off');
  clock.advance(500);
  frame(ctrl, clock, 1600, 3);            // 红色也不得自动起机
  assert.equal(ctrl.state, 'MANUAL_OFF');
});

test('manual-on 保持开启且不参与自动判级', () => {
  const { ctrl, clock, transport } = makeCtrl();
  ctrl.setMode('manual-on');
  assert.equal(ctrl.state, 'MANUAL_ON');
  assert.equal(lastCall(transport).action, 'on');
  frame(ctrl, clock, 1000, 0);            // 低压也不得自动停机
  assert.equal(ctrl.state, 'MANUAL_ON');
});

test('FAULT 闭锁 MANUAL_ON，但 MANUAL_OFF 可越权', () => {
  const { ctrl, transport } = makeCtrl({ transport: fakeTransport({ fail: true }) });
  ctrl.setMode('manual-on');              // 帧提交失败 → FAULT
  assert.equal(ctrl.state, 'FAULT');
  const before = transport.calls.length;
  ctrl.setMode('manual-on');              // 再次强开被闭锁
  assert.equal(ctrl.state, 'FAULT');
  assert.equal(transport.calls.length, before);
  ctrl.setMode('manual-off');             // 强关越权
  assert.equal(ctrl.state, 'MANUAL_OFF');
});

// ---------- 数据源超时 / 自愈 ----------
test('数据源断开超过 tDataTimeoutMs → FAULT 且安全停机', () => {
  const cfg = { tDataTimeoutMs: 5000 };
  const clock = fakeClock();
  const { ctrl, transport } = makeCtrl({ config: cfg, clock });
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  ctrl.onSourceStatus(false);
  clock.advance(4999);
  assert.equal(ctrl.checkSourceTimeout(), false);
  clock.advance(1);
  assert.equal(ctrl.checkSourceTimeout(), true);
  assert.equal(ctrl.state, 'FAULT');
  assert.equal(ctrl.alarm.type, 'DATA_TIMEOUT');
  assert.equal(lastCall(transport).action, 'off'); // 开启态才补发停机
});

test('数据源恢复 → 解除 FAULT 闭锁', () => {
  const clock = fakeClock();
  const { ctrl } = makeCtrl({ clock });
  ctrl.onSourceStatus(false);
  clock.advance(5000);
  ctrl.checkSourceTimeout();
  assert.equal(ctrl.state, 'FAULT');
  ctrl.onSourceStatus(true);
  assert.equal(ctrl.state, 'OFF');
  assert.equal(ctrl.alarm, null);
});

// ---------- 硬失败闭锁（风险 #6 回归） ----------
test('START_PENDING 指令硬失败 → 保持 FAULT，不被覆盖为 ON', () => {
  const clock = fakeClock();
  // ready=true 但 fail=true：isReady() 为真 → 不是软失败，重试后硬失败进 FAULT。
  const { ctrl, transport } = makeCtrl({ clock, transport: fakeTransport({ ready: true, fail: true }) });
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);   // 启动帧硬失败
  assert.equal(ctrl.state, 'FAULT');
  assert.equal(ctrl.alarm && ctrl.alarm.type, 'COMMAND_FAILED');
});

test('STOP_PENDING 指令硬失败 → 保持 FAULT，不被覆盖为 OFF', () => {
  const clock = fakeClock();
  const transport = fakeTransport();
  const { ctrl } = makeCtrl({ clock, transport });
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);   // ON
  transport.fail = true;         // 之后停机帧硬失败（ready 仍 true）
  frame(ctrl, clock, 1000, 0);   // 进入 STOP_PENDING
  clock.advance(300);
  frame(ctrl, clock, 1000, 0);   // 停机帧硬失败
  assert.equal(ctrl.state, 'FAULT');
});

// 白盒注入失败型 FAULT：单独验证自愈逻辑本身（与上面的闭锁回归互补）。
function enterCommandFailedFault(ctrl, clock) {
  ctrl.sourceConnected = true;
  ctrl.state = 'FAULT';
  ctrl.alarm = { type: 'COMMAND_FAILED', message: 'fake fail', at: clock.now() };
  ctrl.since = clock.now();
  ctrl.pendingSince = null;
}

test('失败型 FAULT：链路恢复 + 最短驻留 200ms 后立即自愈', () => {
  const clock = fakeClock();
  const transport = fakeTransport({ ready: false });
  const { ctrl, events } = makeCtrl({ clock, transport });
  enterCommandFailedFault(ctrl, clock);

  transport.ready = true;                 // 继电器链路恢复
  clock.advance(199);
  frame(ctrl, clock, 0, 0);               // 未到 200ms 驻留，不自愈
  assert.equal(ctrl.state, 'FAULT');
  clock.advance(1);
  frame(ctrl, clock, 0, 0);               // 满 200ms → 立即自愈（不等 8s）
  assert.equal(ctrl.state, 'OFF');
  assert.ok(events.includes('FAULT_CLEARED'));
});

test('失败型 FAULT：链路仍断但满 faultRecoverMs 兜底自愈', () => {
  const cfg = { faultRecoverMs: 8000 };
  const clock = fakeClock();
  const transport = fakeTransport({ ready: false }); // 链路始终未恢复
  const { ctrl } = makeCtrl({ config: cfg, clock, transport });
  enterCommandFailedFault(ctrl, clock);

  clock.advance(7999);
  frame(ctrl, clock, 0, 0);               // 链路仍断，未到 8s
  assert.equal(ctrl.state, 'FAULT');
  clock.advance(1);
  frame(ctrl, clock, 0, 0);               // 8s 兜底解除，避免设备永久离线死等
  assert.equal(ctrl.state, 'OFF');
});


// ---------- 软失败补发 ----------
test('链路瞬断手动强开：软失败暂存，不进 FAULT', () => {
  const { ctrl, transport, events } = makeCtrl({ transport: fakeTransport({ ready: false }) });
  ctrl.setMode('manual-on');
  assert.equal(ctrl.state, 'MANUAL_ON');  // 界面状态照常，不被闭锁
  assert.notEqual(ctrl.state, 'FAULT');
  assert.ok(ctrl.pendingManual && ctrl.pendingManual.action === 'on');
  assert.ok(events.includes('FAN_CMD_DEFERRED'));
});

test('retryPendingManual：链路恢复后补发并清空待发指令', () => {
  const transport = fakeTransport({ ready: false });
  const { ctrl, events } = makeCtrl({ transport });
  ctrl.setMode('manual-on');              // 软失败暂存
  assert.equal(transport.calls.length, 1);

  assert.equal(ctrl.retryPendingManual(), null); // 链路仍断，不补发
  assert.equal(transport.calls.length, 1);

  transport.ready = true;
  const r = ctrl.retryPendingManual();
  assert.equal(r.ok, true);
  assert.equal(transport.calls.length, 2);
  assert.equal(lastCall(transport).action, 'on');
  assert.equal(ctrl.pendingManual, null);
  assert.ok(events.includes('FAN_MANUAL_RETRY_OK'));
});

test('切回自动后不再补发手动指令', () => {
  const transport = fakeTransport({ ready: false });
  const { ctrl } = makeCtrl({ transport });
  ctrl.setMode('manual-on');
  assert.ok(ctrl.pendingManual);
  ctrl.setMode('auto');
  assert.equal(ctrl.pendingManual, null);
  assert.equal(ctrl.retryPendingManual(), null);
});

// ---------- 会话复位 / 安全停机 ----------
test('resetForNewSession：无条件复位且不发帧', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  const before = transport.calls.length;
  const r = ctrl.resetForNewSession();
  assert.equal(r.wasOn, true);
  assert.equal(ctrl.state, 'OFF');
  assert.equal(ctrl.mode, 'auto');
  assert.equal(ctrl.sourceConnected, false);
  assert.equal(transport.calls.length, before); // 有意不发帧
});

test('turnOffForReconfig：开启态用现有执行器发停机，不改变状态', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  const r = ctrl.turnOffForReconfig();
  assert.equal(r.ok, true);
  assert.equal(lastCall(transport).action, 'off');
  assert.equal(ctrl.state, 'ON');         // 状态留给主进程重建后复位
});

test('shutdown：清理定时器并发最终停机', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  ctrl.onSourceStatus(false);            // 起一个假定时器
  ctrl.shutdown();
  assert.equal(ctrl.state, 'OFF');
  assert.equal(ctrl.shutdownDone, true);
  assert.equal(ctrl.pendingManual, null);
  assert.equal(lastCall(transport).action, 'off');
});

test('点动不进入 FAULT、不改变自动状态', () => {
  const { ctrl, clock, transport } = makeCtrl();
  frame(ctrl, clock, 1600, 3);
  clock.advance(100);
  frame(ctrl, clock, 1600, 3);            // ON
  ctrl.test('on');
  assert.equal(ctrl.state, 'ON');
  assert.equal(ctrl.lastTest.ok, true);
  assert.equal(ctrl.test('bad').ok, false);
  assert.equal(transport.calls.length, 2); // 启动 + 点动
});
