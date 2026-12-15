/**
 * 串口服务器 TCP「测试连接」探测器
 *
 * 直接复用真实采集子进程 src/serial-worker.js（同一套采集帧、切帧、解析逻辑），
 * 以 --tcp-host/--tcp-port/--slave 短命跑一次：收到一帧合法传感器数据即判定成功并
 * kill 子进程；超时或连接失败时给出可排查的诊断信息。
 *
 * 之所以复用 worker 而不是另写一份 socket 代码：测试连接必须和"开始采集"完全同源，
 * 否则会出现"测试通过但采集不到"的假阳性。
 *
 * @param {{tcpHost:string, tcpPort:number, slave:number, timeoutMs?:number}} cfg
 * @returns {Promise<{ok:boolean, msg:string, data:object|null}>}
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const WORKER_ENV = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };

function probeSensorTcp(cfg) {
  const c = cfg || {};
  const host = String(c.tcpHost || '').trim();
  const port = Number(c.tcpPort) || 4001;
  const slave = Number(c.slave) || 1;
  const TEST_TIMEOUT_MS = Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : 5000;
  if (!host) return Promise.resolve({ ok: false, msg: '请填写串口服务器 IP', data: null });
  if (!(port > 0 && port <= 65535)) return Promise.resolve({ ok: false, msg: '端口需在 1~65535 之间', data: null });

  const workerPath = path.join(__dirname, 'serial-worker.js');
  const probe = spawn(process.execPath,
    [workerPath, '--tcp-host', host, '--tcp-port', String(port),
     '--slave', String(slave), '--interval', '300'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: WORKER_ENV });

  return new Promise(resolve => {
    let settled = false, out = '', connected = false, errMsg = '', timer = null;

    const diagnose = () => {
      const prefix = connected
        ? '已连上 ' + host + ':' + port + '，但 ' + (TEST_TIMEOUT_MS / 1000) + 's 内未收到传感器数据'
        : '无法连接 ' + host + ':' + port;
      const hint = connected
        ? '（请检查从站地址、传感器接在哪个 400X 端口、串口服务器侧串口参数及现场接线）'
        : '（请检查 IP、端口与防火墙）';
      return prefix + (errMsg ? '：' + errMsg.trim() : '') + hint;
    };
    const finish = (ok, msg, data) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { probe.kill(); } catch (err) {}
      resolve({ ok: !!ok, msg: msg, data: data || null });
    };
    const onLine = line => {
      if (!line.trim()) return;
      let m;
      try { m = JSON.parse(line); } catch (err) { return; }
      if (m.type === 'status' && m.connected) connected = true;
      else if (m.type === 'error') errMsg = m.msg || errMsg;
      else if (m.type === 'data' && m.data) {
        const d = m.data;
        finish(true, '已收到传感器数值：静电压 ' + d.value + ' kV｜温度 ' + d.temperature +
          ' ℃｜湿度 ' + d.humidity + ' %｜报警等级 ' + d.level, d);
      }
    };

    probe.stdout.on('data', chunk => {
      out += chunk.toString();
      const lines = out.split('\n');
      out = lines.pop();
      lines.forEach(onLine);
    });
    probe.stderr.on('data', chunk => { errMsg += chunk.toString(); });
    probe.on('error', err => finish(false, '启动采集测试进程失败：' + err.message));
    probe.on('close', () => { if (!settled) finish(false, diagnose()); });
    timer = setTimeout(() => finish(false, diagnose()), TEST_TIMEOUT_MS);
  });
}

module.exports = { probeSensorTcp };
