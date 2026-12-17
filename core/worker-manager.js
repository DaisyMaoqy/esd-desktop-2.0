/**
 * core/worker-manager.js — 采集子进程启动与 stdout 行解析（阶段 1 纯搬移）
 *
 * 消掉三处重复的 spawn + ELECTRON_RUN_AS_NODE + 行缓冲 JSON.parse：
 *   - main.js startWorker（采集）
 *   - main.js list-ports（列举串口）
 *   - src/sensor-tcp-probe.js（TCP 测试连接）
 *
 * 职责边界（保证"纯搬移不改行为"）：
 *   - 本模块只负责「起进程 + 切行 + JSON.parse + 事件转发」；
 *   - 业务分发（判级/蜂鸣/CSV/float/状态机通知）仍在各调用方，通过回调注入。
 *
 * 行缓冲逻辑与原实现逐字一致：buf += chunk；按 \n 切分，最后一段留作半行；
 * 空行跳过；JSON.parse 失败走可选 onParseError（缺省则静默）。
 */
'use strict';

const { spawn: defaultSpawn } = require('child_process');

/** WORKER_ENV 唯一真源：以纯 Node 模式运行 worker，避开 Electron 原生模块 ABI 问题。 */
function makeWorkerEnv(env) {
  return { ...(env || process.env), ELECTRON_RUN_AS_NODE: '1' };
}

/**
 * 纯行解码器：把可能跨 chunk 的 stdout 字节流切成完整行并 JSON.parse。
 * @param {(msg:object, rawLine:string)=>void} onLine 解析成功回调
 * @param {(rawLine:string, err:Error)=>void} [onParseError] 解析失败回调（缺省静默）
 * @returns {{write:(chunk:any)=>void, reset:()=>void}}
 */
function createLineDecoder(onLine, onParseError) {
  let buf = '';
  return {
    write(chunk) {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          onLine(JSON.parse(line), line);
        } catch (e) {
          if (typeof onParseError === 'function') onParseError(line, e);
        }
      }
    },
    reset() { buf = ''; }
  };
}

/**
 * 创建 worker 管理器（工厂注入 execPath/workerPath/spawn，便于测试与复用）。
 * @param {object} opts {execPath, workerPath, spawn?, env?}
 */
function createWorkerManager(opts) {
  const o = opts || {};
  const execPath = o.execPath || process.execPath;
  const workerPath = o.workerPath;
  const spawnFn = typeof o.spawn === 'function' ? o.spawn : defaultSpawn;
  const WORKER_ENV = makeWorkerEnv(o.env);

  /**
   * 启动一个 worker 子进程并接线事件。
   * @param {string[]} args 传给 worker 的参数
   * @param {object} handlers {onLine, onParseError, onStderr, onExit, onClose, onError}
   * @returns {ChildProcess} 子进程句柄
   */
  function spawnWorker(args, handlers) {
    const h = handlers || {};
    const child = spawnFn(execPath, [workerPath, ...(args || [])], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: WORKER_ENV
    });
    if (typeof h.onLine === 'function') {
      const decoder = createLineDecoder(h.onLine, h.onParseError);
      child.stdout.on('data', chunk => decoder.write(chunk));
    }
    if (typeof h.onStderr === 'function') {
      child.stderr.on('data', chunk => h.onStderr(chunk.toString()));
    }
    if (typeof h.onExit === 'function') child.on('exit', h.onExit);
    if (typeof h.onClose === 'function') child.on('close', h.onClose);
    if (typeof h.onError === 'function') child.on('error', h.onError);
    return child;
  }

  return { spawnWorker, WORKER_ENV, createLineDecoder };
}

module.exports = { createWorkerManager, createLineDecoder, makeWorkerEnv };
