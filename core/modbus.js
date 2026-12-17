/**
 * core/modbus.js — Modbus-RTU CRC16 唯一真源（阶段 1，抽取#5）
 *
 * 原 serial-worker.js 与 fan-transport-tcp.js 各有一份算法逐字相同的 modbusCrc16。
 * 抽到这里，两处 require。帧构造不在此合并：worker 用读寄存器(0x04)、
 * transport 用写/读线圈(0x05/0x01)，语义不同，各自保留。
 */
'use strict';

/** Modbus CRC16（低字节在前）。 */
function modbusCrc16(buf) {
  let crc = 0xFFFF;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1);
    }
  }
  return crc;
}

module.exports = { modbusCrc16 };
