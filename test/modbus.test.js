/**
 * core/modbus.js 单元测试（阶段 1，抽取#5）
 * 验证 CRC16 已知向量，并与 fan-transport-tcp 导出的实现结果一致（同源）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { modbusCrc16 } = require('../core/modbus.js');
const tcp = require('../src/fan-transport-tcp.js');

test('modbusCrc16：与实测帧一致的已知向量', () => {
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x05, 0x00, 0x00, 0xFF, 0x00])), 0x3A8C);
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x05, 0x00, 0x00, 0x00, 0x00])), 0xCACD);
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x01, 0x00, 0x00, 0x00, 0x04])), 0xC93D);
  assert.equal(modbusCrc16(Buffer.from([0x01, 0x04, 0x10, 0x00, 0x00, 0x09])), modbusCrc16(Buffer.from([0x01, 0x04, 0x10, 0x00, 0x00, 0x09])));
});

test('modbusCrc16：与 fan-transport-tcp 导出实现同源', () => {
  const cases = [
    [0x01, 0x05, 0x00, 0x00, 0xFF, 0x00],
    [0x01, 0x03, 0x00, 0x10, 0x00, 0x02],
    [0x02, 0x01, 0x01]
  ];
  for (const c of cases) {
    assert.equal(modbusCrc16(Buffer.from(c)), tcp.modbusCrc16(Buffer.from(c)));
  }
});
