/**
 * 静电传感器串口采集子进程
 * 在系统 Node 里运行（避开 Electron 原生模块 ABI 问题），通过 stdout 向主进程发 JSON 消息。
 *
 * 用法：
 *   node serial-worker.js --list                       列出可用串口
 *   node serial-worker.js --port COM3 [--baud 115200] [--slave 1] [--interval 1000]
 *   node serial-worker.js --mock                       模拟模式（无硬件也能验证界面）
 *
 * 消息协议（ stdout 每行一条 JSON ）：
 *   {type:'status',  connected:bool, port, msg}
 *   {type:'data',    data:{device_id,value,level,raw,temperature,humidity,date}}
 *   {type:'error',   msg}
 */
'use strict';

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const has = name => args.includes(name);

let SerialPort;
try {
  ({ SerialPort } = require('serialport'));
} catch (e) {
  // --list 和 --mock 也需要能跑，引导用户装依赖
  if (!has('--mock')) {
    console.log(JSON.stringify({ type: 'error', msg: 'serialport 模块未安装：' + e.message }));
    process.exit(1);
  }
}

// ---------- Modbus-RTU 帧处理（与 esd-demo/server.js 完全一致） ----------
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

// 读输入寄存器 0x1000 起 9 个寄存器：温度1000 湿度1002 静电压1004 传感器值1006 报警1008
function buildReadFrame(slaveId = 1) {
  const body = Buffer.from([slaveId, 0x04, 0x10, 0x00, 0x00, 0x09]);
  const crc = modbusCrc16(body);
  return Buffer.concat([body, Buffer.from([crc & 0xFF, (crc >> 8) & 0xFF])]);
}

// 从站地址由调用方显式传入（原实现误用模块级 slaveId，非默认地址时报错信息会自相矛盾）
function parseDeviceFrame(res, slave) {
  if (res.length < 5) throw new Error('响应帧过短');
  if (res[1] !== 0x04) throw new Error('功能码不匹配（收到 0x' + res[1].toString(16) + '）');
  if (res[0] !== slave) throw new Error('从站地址不匹配（收到 ' + res[0] + '，期望 ' + slave + '）');
  const count = res[2];
  const data = res.slice(3, 3 + count);
  if (data.length < count) throw new Error('响应帧数据不完整');
  if (count < 18) throw new Error('数据区不足18字节');
  // CRC 校验
  const gotCrc = res[res.length - 2] | (res[res.length - 1] << 8);
  if (modbusCrc16(res.slice(0, res.length - 2)) !== gotCrc) throw new Error('CRC 校验失败');
  return {
    device_id: 'ESD-01',
    temperature: +data.readFloatBE(0).toFixed(2),
    humidity: +data.readFloatBE(4).toFixed(2),
    value: +data.readFloatBE(8).toFixed(3),      // 静电压 kV
    raw: +data.readFloatBE(12).toFixed(2),
    level: data.readUInt16BE(16),                 // 0正常 1一级 2二级 3三级
    date: new Date().toLocaleString('zh-CN', { hour12: false })
  };
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// ---------- 列出串口 ----------
async function listPorts() {
  try {
    const ports = await SerialPort.list();
    send({ type: 'ports', ports: ports.map(p => ({
      path: p.path,
      manufacturer: p.manufacturer || '',
      serialNumber: p.serialNumber || '',
      vendorId: p.vendorId || ''
    })) });
  } catch (e) {
    send({ type: 'error', msg: '列举串口失败：' + e.message });
  }
}

// ---------- 真实串口采集 ----------
let port = null;
let slaveId = parseInt(arg('--slave', '1'), 10);
const baudRate = parseInt(arg('--baud', '115200'), 10);
const interval = parseInt(arg('--interval', '1000'), 10);

async function startLive(portPath) {
  port = new SerialPort({ path: portPath, baudRate, dataBits: 8, stopBits: 1, parity: 'none', autoOpen: false });

  await new Promise((resolve, reject) => {
    port.open(err => err ? reject(err) : resolve());
  });
  send({ type: 'status', connected: true, port: portPath, msg: '已连接 ' + portPath + ' @ ' + baudRate });

  let buf = Buffer.alloc(0);
  let busy = false;

  port.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length > 4096) buf = buf.slice(buf.length - 4096);   // 防止持续垃圾数据时无限增长
    // 加固切帧：不假定缓冲区首字节就是帧头，主动搜索 [从站地址, 0x04]，
    // 按 count 推出整帧长度后用 CRC 确认；确认失败只前进 1 字节重同步，
    // 不再整段丢弃（原逻辑遇查询回显/杂散字节会把同一批里的有效响应一起丢掉，
    // 且错位时把从站地址 0x01 当成"功能码"报出，提示语严重误导排查方向）。
    for (;;) {
      if (buf.length < 5) break;
      let idx = -1;
      for (let i = 0; i + 1 < buf.length; i++) {
        if (buf[i] === slaveId && buf[i + 1] === 0x04) { idx = i; break; }
      }
      if (idx < 0) { buf = buf.slice(-3); break; }        // 无帧头，只保留可能是半帧的尾部
      if (idx > 0) buf = buf.slice(idx);                  // 丢弃帧前的回显/噪声
      const count = buf[2];
      const need = 3 + count + 2;                          // 地址 + 功能码 + 字节数 + 数据 + CRC
      if (buf.length < need) break;                        // 整帧未到齐，等下一个 data 事件
      const gotCrc = buf[need - 2] | (buf[need - 1] << 8);
      if (modbusCrc16(buf.slice(0, need - 2)) !== gotCrc) { buf = buf.slice(1); continue; }  // 假帧头，前进1字节
      const frame = buf.slice(0, need);
      buf = buf.slice(need);
      try {
        const data = parseDeviceFrame(frame, slaveId);
        send({ type: 'data', data });
      } catch (e) {
        send({ type: 'error', msg: '解析失败：' + e.message });
      }
    }
  });

  port.on('error', err => {
    send({ type: 'error', msg: '串口错误：' + err.message });
  });
  port.on('close', () => {
    send({ type: 'status', connected: false, port: portPath, msg: '串口已关闭' });
  });

  // 定时轮询：写帧前确保上一帧已处理完
  const timer = setInterval(() => {
    if (!port || !port.isOpen || busy) return;
    busy = true;
    const frame = buildReadFrame(slaveId);
    port.write(frame, err => {
      busy = false;
      if (err) send({ type: 'error', msg: '写串口失败：' + err.message });
    });
  }, interval);

  // 清理
  const cleanup = () => {
    clearInterval(timer);
    if (port && port.isOpen) port.close();
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

// ---------- 模拟模式（无硬件验证界面） ----------
// 真实数据回放：截取自现场采集 1_1_2026_05_18.csv 的 15:43:30~15:45:00，按秒取峰值帧。
// 每帧格式 [静电压(kV), 报警等级, 原始值]；kV 由原始 CSV 的静电压(V)/1000 得到，与真实通道单位一致。
// 数据来源：D:\资料20260912\测试软件和说明\静电传感器在线软件\ESD_File\1_1
const REAL_WAVE = [
  [-0.060,0,77],[-0.079,0,78],[-0.079,0,78],[-0.048,0,76],[-0.487,0,101],[-0.846,0,121],
  [-0.094,0,79],[-0.064,0,77],[-0.110,0,80],[-0.110,0,80],[-1.631,1,165],[-1.646,1,166],
  [-0.097,0,79],[-0.118,0,80],[-0.044,0,76],[-0.073,0,78],[-0.079,0,78],[-0.081,0,78],
  [-0.589,0,107],[-2.215,2,198],[-0.059,0,77],[-0.055,0,77],[0.070,0,69],[-0.057,0,77],
  [-0.093,0,79],[0.078,0,69],[0.084,0,69],[0.045,0,71],[0.055,0,70],[-0.052,0,76],
  [-0.514,0,102],[-2.632,2,222],[-0.096,0,79],[0.042,0,71],[-0.031,0,75],[-0.079,0,78],
  [-0.017,0,74],[0.016,0,72],[-0.021,0,75],[-0.036,0,75],[0.020,0,72],[0.024,0,72],
  [-0.013,0,74],[0.014,0,73],[0.023,0,72],[0.020,0,72],[-0.032,0,75],[-0.021,0,75],
  [0.019,0,72],[0.020,0,72],[-0.013,0,74],[0.028,0,72],[0.028,0,72],[-0.026,0,75],
  [-0.027,0,75],[0.015,0,73],[0.020,0,72],[-0.015,0,74],[0.013,0,73],[0.023,0,72],
  [-0.021,0,75],[-0.035,0,75],[-0.026,0,75],[0.015,0,73],[-0.019,0,74],[-0.015,0,74],
  [0.017,0,72],[0.024,0,72],[-0.028,0,75],[-0.033,0,75],[0.013,0,73],[0.020,0,72],
  [-0.020,0,75],[-0.016,0,74],[0.016,0,72],[-0.015,0,74],[-0.035,0,75],[-0.035,0,75],
  [-0.014,0,74],[-0.027,0,75],[-0.029,0,75],[-0.012,0,74],[-0.011,0,74],[-0.042,0,76],
  [-0.036,0,75],[0.014,0,73],[0.011,0,73],[-0.022,0,75],[-0.017,0,74],[0.016,0,72],
  [-0.024,0,75]
];

function startMock() {
  send({ type: 'status', connected: true, port: 'MOCK', msg: '模拟模式（真实数据回放）' });
  let i = 0;
  const emit = () => {
    const [value, level, raw] = REAL_WAVE[i % REAL_WAVE.length];
    i++;
    send({ type: 'data', data: {
      device_id: 'ESD-01',
      temperature: +(25 + Math.sin(i / 20)).toFixed(2),
      humidity: +(50 + Math.cos(i / 25)).toFixed(2),
      value,
      raw,
      level,
      date: new Date().toLocaleString('zh-CN', { hour12: false })
    }});
  };
  emit();
  const timer = setInterval(emit, 1000);
  const cleanup = () => { clearInterval(timer); process.exit(0); };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

// ---------- 入口 ----------
(async () => {
  if (has('--list')) return await listPorts();
  if (has('--mock')) return startMock();
  const portPath = arg('--port', '');
  if (!portPath) {
    send({ type: 'error', msg: '请指定 --port 串口号，或使用 --list / --mock' });
    process.exit(1);
  }
  try {
    await startLive(portPath);
  } catch (e) {
    send({ type: 'error', msg: '打开串口失败：' + e.message });
    process.exit(1);
  }
})();
