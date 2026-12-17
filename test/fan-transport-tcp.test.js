/**
 * fan-transport-tcp.js 纯函数单元测试（阶段 0，零依赖 node:test）
 * 只测 CRC / 帧构造 / 状态帧解析——不建 TCP 连接、不连任何设备、不写日志。
 * 强电安全底线：任何测试都不得把帧发往真实 IP。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  modbusCrc16,
  buildDoFrame,
  buildReadDoFrame,
  parseDoStatus
} = require('../src/fan-transport-tcp.js');

function hex(buf) { return Buffer.from(buf).toString('hex').toUpperCase(); }

test('modbusCrc16：标准 Modbus CRC16 已知向量', () => {
  // 与项目注释中的实测帧一致的 CRC（低字节在前）。
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x05, 0x00, 0x00, 0xFF, 0x00])), 0x3A8C);
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x05, 0x00, 0x00, 0x00, 0x00])), 0xCACD);
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x04])), 0xC93D);
});

test('buildDoFrame：DO1 闭合/断开帧字节与实测一致', () => {
  assert.equal(hex(buildDoFrame(1, 1, true)), '01050000FF008C3A');
  assert.equal(hex(buildDoFrame(1, 1, false)), '010500000000CDCA');
});

test('buildDoFrame：DO 路号映射到寄存器地址 doIndex-1', () => {
  // DO2 → 寄存器 0x0001，从站 2。
  const f = buildDoFrame(2, 2, true);
  assert.equal(f[0], 2);        // 从站
  assert.equal(f[1], 0x05);     // 写单线圈
  assert.equal(f[2], 0x00);     // 地址高字节
  assert.equal(f[3], 0x01);     // 地址低字节 = DO2-1
  assert.equal(f[4], 0xFF);     // 闭合
});

test('buildReadDoFrame：读 4 路线圈帧字节与实测一致', () => {
  assert.equal(hex(buildReadDoFrame(1)), '0101000000043DC9');
});

test('parseDoStatus：解析单行状态帧并返回 mask', () => {
  const body = Buffer.from([0x01, 0x01, 0x01, 0x01]); // 从站1/功能码01/字节数01/mask=DO1闭合
  const crc = modbusCrc16(body);
  const resp = Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
  const r = parseDoStatus(resp);
  assert.ok(r, '应解析出状态帧');
  assert.equal(r.mask, 0x01);
  assert.equal(r.offset, 0);
  assert.equal(r.frame.length, 6);
});

test('parseDoStatus：跳过前置写帧回显，用 offset 定位状态帧', () => {
  const echo = buildDoFrame(1, 1, true); // 8 字节写帧回显（功能码 05）
  const body = Buffer.from([0x01, 0x01, 0x01, 0x02]); // mask=DO2
  const crc = modbusCrc16(body);
  const status = Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
  const r = parseDoStatus(Buffer.concat([echo, status]));
  assert.ok(r);
  assert.equal(r.offset, echo.length, 'offset 必须跳过回显字节，否则缓冲区会一直残留');
  assert.equal(r.mask, 0x02);
});

test('parseDoStatus：CRC 损坏的帧被丢弃（不误判回显/干扰）', () => {
  const bad = Buffer.from([0x01, 0x01, 0x01, 0x01, 0x00, 0x00]);
  assert.equal(parseDoStatus(bad), null);
});

test('parseDoStatus：无状态帧时返回 null', () => {
  assert.equal(parseDoStatus(Buffer.from([0x01, 0x05, 0x00, 0x00])), null);
  assert.equal(parseDoStatus(Buffer.alloc(0)), null);
});
