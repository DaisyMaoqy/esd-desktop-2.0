/**
 * core/fan-reconcile.js 单元测试（阶段 1）
 * 穷举对账判定边界：期望态、mismatch、缓存 stale、宽限/冷却、连续补开。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../core/fan-reconcile.js');

// ---------- isExpectedOn ----------
test('isExpectedOn：点动保持算期望开机，ON 族状态算，OFF/FAULT 不算', () => {
  assert.equal(R.isExpectedOn({ state: 'OFF' }, true), true);   // 点动保持
  for (const s of R.ON_STATES) assert.equal(R.isExpectedOn({ state: s }, false), true);
  assert.equal(R.isExpectedOn({ state: 'OFF' }, false), false);
  assert.equal(R.isExpectedOn({ state: 'FAULT' }, false), false);
  assert.equal(R.isExpectedOn({ state: 'MANUAL_OFF' }, false), false);
});

test('isManualPending：仅 pendingManual 存在时为真', () => {
  assert.equal(R.isManualPending({ pendingManual: { action: 'on' } }), true);
  assert.equal(R.isManualPending({}), false);
  assert.equal(R.isManualPending(null), false);
});

// ---------- computeMismatch ----------
test('computeMismatch：ok 且非 stale 且非 pending 时按 DO1 与期望比对', () => {
  assert.equal(R.computeMismatch({ ok: true, do1: false, pendingManual: null }, true), true);
  assert.equal(R.computeMismatch({ ok: true, do1: true, pendingManual: null }, true), false);
  assert.equal(R.computeMismatch({ ok: true, do1: true, pendingManual: null }, false), true);
  assert.equal(R.computeMismatch({ ok: true, do1: false, pendingManual: null }, false), false);
});

test('computeMismatch：读失败/stale/pending 一律不算 mismatch', () => {
  assert.equal(R.computeMismatch({ ok: false, do1: false, stale: false }, true), false);
  assert.equal(R.computeMismatch({ ok: true, do1: false, stale: true }, true), false);
  assert.equal(R.computeMismatch({ ok: true, do1: false, pendingManual: {} }, true), false);
});

// ---------- buildHardwareSnapshot ----------
test('buildHardwareSnapshot：读成功时用实时值，mismatch 正确', () => {
  const snap = R.buildHardwareSnapshot(
    { ok: true, do1: true, mask: 1, at: 'T', do2: false, do3: false, do4: false },
    { expectedOn: false, pendingManual: null, hwFailStreak: 0 }
  );
  assert.equal(snap.ok, true);
  assert.equal(snap.stale, false);
  assert.equal(snap.do1, true);
  assert.equal(snap.mismatch, true);   // 期望停机但 DO1 闭合
});

test('buildHardwareSnapshot：读失败且失败数<3 时沿用缓存并标 stale', () => {
  const snap = R.buildHardwareSnapshot(
    { ok: false, cached: { do1: true, mask: 1, at: 'OLD' }, error: 'timeout' },
    { expectedOn: false, pendingManual: null, hwFailStreak: 1 }
  );
  assert.equal(snap.ok, true);          // stale 仍视为可读展示
  assert.equal(snap.stale, true);
  assert.equal(snap.do1, true);         // 沿用缓存
  assert.equal(snap.at, 'OLD');
  assert.equal(snap.mismatch, false);   // stale 不判 mismatch
});

test('buildHardwareSnapshot：连续失败达到 3 次则升级为读取失败（非 stale）', () => {
  const snap = R.buildHardwareSnapshot(
    { ok: false, cached: { do1: true }, error: 'timeout' },
    { expectedOn: false, pendingManual: null, hwFailStreak: 3 }
  );
  assert.equal(snap.stale, false);
  assert.equal(snap.ok, false);
});

test('buildHardwareSnapshot：读失败无缓存 → ok=false', () => {
  const snap = R.buildHardwareSnapshot({ ok: false, error: 'x' }, { expectedOn: true });
  assert.equal(snap.ok, false);
  assert.equal(snap.do1, false);
});

// ---------- shouldReconcileStop ----------
test('shouldReconcileStop：期望停机 + DO1 闭合 + 数据可信 → 补停', () => {
  assert.equal(R.shouldReconcileStop(
    { ok: true, do1: true },
    { expectedOn: false, now: 10000, lastReconcileStopAt: 0, transportStatus: {} }
  ), true);
});

test('shouldReconcileStop：期望开机/DO断开/读失败 → 不补停', () => {
  const base = { now: 10000, lastReconcileStopAt: 0, transportStatus: {} };
  assert.equal(R.shouldReconcileStop({ ok: true, do1: true }, { ...base, expectedOn: true }), false);
  assert.equal(R.shouldReconcileStop({ ok: true, do1: false }, { ...base, expectedOn: false }), false);
  assert.equal(R.shouldReconcileStop({ ok: false, do1: true }, { ...base, expectedOn: false }), false);
});

test('shouldReconcileStop：冷却期内不补停', () => {
  assert.equal(R.shouldReconcileStop(
    { ok: true, do1: true },
    { expectedOn: false, now: 6000, lastReconcileStopAt: 2000, transportStatus: {} }
  ), false);
});

test('shouldReconcileStop：宽限期内（读回时间早于最后一次停机帧）不补停', () => {
  assert.equal(R.shouldReconcileStop(
    { ok: true, do1: true },
    {
      expectedOn: false, now: 10000, lastReconcileStopAt: 0,
      transportStatus: { lastOffAt: 9000, lastDoStatus: { ts: 8000 } }
    }
  ), false);
  // 读回时间已晚于停机帧 → 宽限解除，补停
  assert.equal(R.shouldReconcileStop(
    { ok: true, do1: true },
    {
      expectedOn: false, now: 10000, lastReconcileStopAt: 0,
      transportStatus: { lastOffAt: 9000, lastDoStatus: { ts: 9500 } }
    }
  ), true);
});

// ---------- evaluateReconcileStart ----------
test('evaluateReconcileStart：需连续2拍且过冷却才补开', () => {
  const base = { expectedOn: true, now: 10000, lastAt: 0, streak: 0 };
  assert.deepEqual(R.evaluateReconcileStart({ ok: true, do1: false }, base),
    { shouldStart: false, streak: 1, lastAt: 0 });
  assert.deepEqual(R.evaluateReconcileStart({ ok: true, do1: false }, { ...base, streak: 1 }),
    { shouldStart: true, streak: 0, lastAt: 10000 });
});

test('evaluateReconcileStart：期望停机/DO闭合/pending/stale 清或停计数', () => {
  const base = { expectedOn: true, now: 10000, lastAt: 0, streak: 1 };
  assert.equal(R.evaluateReconcileStart({ ok: true, do1: false }, { ...base, expectedOn: false }).streak, 0);
  assert.equal(R.evaluateReconcileStart({ ok: true, do1: true }, base).streak, 0);
  assert.equal(R.evaluateReconcileStart({ ok: true, do1: false, pendingManual: {} }, base).streak, 1); // 保持不增
  assert.equal(R.evaluateReconcileStart({ ok: false, do1: false }, base).shouldStart, false);
});

test('evaluateReconcileStart：冷却期内达标也不补开', () => {
  const r = R.evaluateReconcileStart(
    { ok: true, do1: false },
    { expectedOn: true, now: 6000, lastAt: 2000, streak: 1 }
  );
  assert.equal(r.shouldStart, false);
  assert.equal(r.streak, 2);   // 计数保留
});
