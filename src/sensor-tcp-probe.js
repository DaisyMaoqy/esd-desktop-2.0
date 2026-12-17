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

const path = require('path');
// 阶段 1：复用 core/worker-manager.js 的 spawnWorker（WORKER_ENV 唯一真源，三处共用）。
const { createWorkerManager } = require('../core/worker-manager.js');

function probeSensorTcp(cfg, deps) {
  const c = cfg || {};
  const injectedManager = deps && deps.workerManager;
  const host = String(c.tcpHost || '').trim();
  const port = Number(c.tcpPort) || 4001;
  const slave = Number(c.slave) || 1;
  const TEST_TIMEOUT_MS = Number(c.timeoutMs) > 0 ? Number(c.timeoutMs) : 5000;
  if (!host) return Promise.resolve({ ok: false, msg: '请填写串口服务器 IP', data: null });
  if (!(port > 0 && port <= 65535)) return Promise.resolve({ ok: false, msg: '端口需在 1~65535 之间', data: null });

  const workerPath = path.join(__dirname, 'serial-worker.js');
  const workerManager = injectedManager || createWorkerManager({
    execPath: process.execPath,
    workerPath: workerPath
  });

  return new Promise(resolve => {
    let settled = false, connected = false, errMsg = '', timer = null, probe = null;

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
      try { if (probe) probe.kill(); } catch (err) {}
      resolve({ ok: !!ok, msg: msg, data: data || null });
    };
    // 阶段 1：manager 已完成行缓冲 + JSON.parse，onLine 直接收 msg（原 onLine 自行 parse 的部分上移）。
    const onLine = m => {
      if (m.type === 'status' && m.connected) connected = true;
      else if (m.type === 'error') errMsg = m.msg || errMsg;
      else if (m.type === 'data' && m.data) {
        const d = m.data;
        finish(true, '已收到传感器数值：静电压 ' + d.value + ' kV｜温度 ' + d.temperature +
          ' ℃｜湿度 ' + d.humidity + ' %｜报警等级 ' + d.level, d);
      }
    };

    probe = workerManager.spawnWorker(
      ['--tcp-host', host, '--tcp-port', String(port), '--slave', String(slave), '--interval', '300'],
      {
        onLine,
        onParseError: () => {},   // 探测忽略无法解析的行（原实现 catch 后 return）
        onStderr: text => { errMsg += text; },
        onError: err => finish(false, '启动采集测试进程失败：' + err.message),
        onClose: () => { if (!settled) finish(false, diagnose()); }
      }
    );
    timer = setTimeout(() => finish(false, diagnose()), TEST_TIMEOUT_MS);
  });
}

module.exports = { probeSensorTcp };
