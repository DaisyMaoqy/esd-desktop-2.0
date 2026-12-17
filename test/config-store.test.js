/**
 * core/config-store.js 单元测试（阶段 1）
 * 覆盖 5 套 normalize 的 clamp/递增/回退约束，以及 readJsonConfig 的迁移回退逻辑。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const store = require('../core/config-store.js');

// ---------- normalize 纯函数 ----------
test('normalizeConnConfig：端口/从站/轮询 clamp，非法字段回退', () => {
  const d = store.DEFAULT_CONN_CONFIG;
  assert.deepEqual(store.normalizeConnConfig({}), d);
  const c = store.normalizeConnConfig({
    connType: 'bad', tcpHost: '  1.2.3.4  ', tcpPort: 70000,
    slave: 99, interval: 50, baud: 0, saveCsv: 'yes'
  });
  assert.equal(c.connType, 'tcp');            // 非法枚举回退
  assert.equal(c.tcpHost, '1.2.3.4');         // trim
  assert.equal(c.tcpPort, d.tcpPort);         // 越界回退默认
  assert.equal(c.slave, d.slave);
  assert.equal(c.interval, d.interval);       // <200 回退默认
  assert.equal(c.baud, d.baud);
  assert.equal(c.saveCsv, d.saveCsv);         // 非 boolean 回退
  assert.equal(store.normalizeConnConfig({ tcpPort: 4001, slave: 15, interval: 200 }).tcpPort, 4001);
});

test('normalizeAlarmConfig：clamp 到 [1,3000] 且严格递增 t1<t2<t3', () => {
  const c = store.normalizeAlarmConfig({ t1: 5000, t2: 5000, t3: 5000 });
  assert.ok(c.t1 < c.t2 && c.t2 < c.t3);
  assert.ok(c.t3 <= store.ALARM_V_MAX);
  const c2 = store.normalizeAlarmConfig({ t1: 900, t2: 100, t3: 200 });
  assert.ok(c2.t1 < c2.t2 && c2.t2 < c2.t3, '乱序输入必须被纠正为严格递增');
  assert.deepEqual(store.normalizeAlarmConfig({}), store.DEFAULT_ALARM_CONFIG);
});

test('normalizeFanThresholdConfig：1 <= stopV < startV <= 3000', () => {
  for (const src of [{}, { startV: 1500, stopV: 1500 }, { startV: 10, stopV: 9 }, { startV: 5000, stopV: 4000 }]) {
    const c = store.normalizeFanThresholdConfig(src);
    assert.ok(c.stopV >= 1 && c.stopV < c.startV && c.startV <= 3000, JSON.stringify(c));
  }
  assert.equal(store.normalizeFanThresholdConfig({ startV: 1000, stopV: 700, manualSet: true }).manualSet, true);
});

test('normalizeFanRelayConfig：端口/从站/DO路号 clamp，非法回退默认', () => {
  const d = store.DEFAULT_FAN_RELAY;
  assert.deepEqual(store.normalizeFanRelayConfig({}), d);
  const c = store.normalizeFanRelayConfig({ enabled: false, port: 70000, slaveId: 999, doIndex: 9, host: '  ' });
  assert.equal(c.enabled, false);
  assert.equal(c.port, d.port);
  assert.equal(c.doIndex, d.doIndex);
  assert.equal(c.host, d.host);
  assert.equal(store.normalizeFanRelayConfig({ slaveId: 255 }).slaveId, 255);
});

test('normalizeFloatView：userScale clamp 到 [1,maxScale]', () => {
  assert.equal(store.normalizeFloatView({}, 4 / 3).userScale, 1);
  assert.equal(store.normalizeFloatView({ userScale: 99 }, 4 / 3).userScale, 4 / 3);
  assert.equal(store.normalizeFloatView({ userScale: 0.5 }, 4 / 3).userScale, 1);
  assert.equal(store.normalizeFloatView({ userScale: 1.2 }, 4 / 3).userScale, 1.2);
});

// ---------- readJsonConfig：迁移回退 ----------
function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'esd-cfg-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const norm = (o) => ({ v: Number(o && o.v) || 0 });
const def = { v: 1 };

test('readJsonConfig：新位置优先于 legacy', () => withTmp((dir) => {
  const primary = path.join(dir, 'primary.json');
  const legacy = path.join(dir, 'legacy.json');
  fs.writeFileSync(primary, JSON.stringify({ v: 2 }));
  fs.writeFileSync(legacy, JSON.stringify({ v: 9 }));
  assert.equal(store.readJsonConfig(primary, legacy, norm, def).v, 2);
}));

test('readJsonConfig：新位置缺失时回退 legacy（补齐 3 套的关键）', () => withTmp((dir) => {
  const primary = path.join(dir, 'primary.json');
  const legacy = path.join(dir, 'legacy.json');
  fs.writeFileSync(legacy, JSON.stringify({ v: 7 }));
  assert.equal(store.readJsonConfig(primary, legacy, norm, def).v, 7);
}));

test('readJsonConfig：都没有返回 defaults 副本；损坏文件也回退 defaults', () => withTmp((dir) => {
  const primary = path.join(dir, 'primary.json');
  assert.deepEqual(store.readJsonConfig(primary, null, norm, def), def);
  fs.writeFileSync(primary, '{bad json');
  assert.deepEqual(store.readJsonConfig(primary, null, norm, def), def);
}));

test('readJsonConfig：normalize 在读取后生效', () => withTmp((dir) => {
  const primary = path.join(dir, 'p.json');
  fs.writeFileSync(primary, JSON.stringify({ t1: 900, t2: 100, t3: 200 }));
  const c = store.readJsonConfig(primary, null, store.normalizeAlarmConfig, store.DEFAULT_ALARM_CONFIG);
  assert.ok(c.t1 < c.t2 && c.t2 < c.t3);
}));
