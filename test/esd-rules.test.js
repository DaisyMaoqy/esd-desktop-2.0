/**
 * esd-rules.js 单元测试（阶段 0，零依赖 node:test）
 * 覆盖：判级四档边界、自定义阈值、派生停止线约束、启动/停止判定。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const rules = require('../src/esd-rules.js');

test('gradeByVoltage：默认阈值四档边界（严格大于）', () => {
  // absVolt = |kV * 1000|；边界值不满足「>」，落在低一档。
  assert.equal(rules.gradeByVoltage(0.5).level, 0);    // 500V 不高於 t1
  assert.equal(rules.gradeByVoltage(0.5001).level, 1); // >500V
  assert.equal(rules.gradeByVoltage(1.0).level, 1);    // 1000V 不高於 t2
  assert.equal(rules.gradeByVoltage(1.0001).level, 2); // >1000V
  assert.equal(rules.gradeByVoltage(1.5).level, 2);    // 1500V 不高於 t3
  assert.equal(rules.gradeByVoltage(1.5001).level, 3); // >1500V
});

test('gradeByVoltage：取绝对值、非法值归零、等级名色一致', () => {
  assert.equal(rules.gradeByVoltage(-1.6).level, 3);   // 负高压同样判三级
  assert.equal(rules.gradeByVoltage(NaN).level, 0);
  assert.equal(rules.gradeByVoltage('abc').level, 0);
  const g = rules.gradeByVoltage(2);
  assert.equal(g.absVolt, 2000);
  assert.equal(g.levelName, rules.LEVEL_NAMES[3]);
  assert.equal(g.color, rules.LEVEL_COLORS[3]);
});

test('gradeByVoltage：自定义阈值（报警面板改阈值后生效）', () => {
  const levels = { level1: 100, level2: 200, level3: 300 };
  assert.equal(rules.gradeByVoltage(0.05, levels).level, 0);
  assert.equal(rules.gradeByVoltage(0.15, levels).level, 1);
  assert.equal(rules.gradeByVoltage(0.25, levels).level, 2);
  assert.equal(rules.gradeByVoltage(0.35, levels).level, 3);
});

test('deriveFanStopV：恒满足 1 ≤ stopV < startV', () => {
  for (let start = 2; start <= 5000; start++) {
    const stop = rules.deriveFanStopV(start);
    assert.ok(stop >= 1 && stop < start, `start=${start} stop=${stop} 越界`);
  }
});

test('deriveFanStopV：默认值与下移关系', () => {
  assert.equal(rules.deriveFanStopV(1500), 1200); // 出厂默认不变
  assert.equal(rules.deriveFanStopV(1000), 700);  // 启动线下移，停止线同步下移
  assert.equal(rules.deriveFanStopV(1), 1);       // 下限保护
  assert.equal(rules.deriveFanStopV(0), 1);
  assert.equal(rules.deriveFanStopV(NaN), 1);
});

test('shouldStart / shouldStop：严格大于 / 严格小于', () => {
  const cfg = rules.DEFAULT_CONFIG; // startV=1500, stopV=1200
  assert.equal(rules.shouldStart(1500, cfg), false);
  assert.equal(rules.shouldStart(1501, cfg), true);
  assert.equal(rules.shouldStop(1200, cfg), false);
  assert.equal(rules.shouldStop(1199, cfg), true);
  assert.equal(rules.shouldStart(NaN, cfg), false);
  assert.equal(rules.shouldStop(NaN, cfg), false);
});

test('DEFAULT_CONFIG 冻结且含自愈关键参数', () => {
  assert.equal(Object.isFrozen(rules.DEFAULT_CONFIG), true);
  assert.equal(rules.DEFAULT_CONFIG.faultRecoverMs, 8000);
  assert.equal(rules.DEFAULT_CONFIG.tDataTimeoutMs, 5000);
});
