/**
 * core/logger.js — 统一应用日志（阶段 3 新增）
 *
 * 背景：现状只有 ESD-FanLog/fan.log（风机指令），worker stderr、配置保存失败、
 * CSV 写失败、生命周期事件均无落盘痕迹，现场出问题只能靠界面提示条回看。
 *
 * 职责边界：
 *   - 只提供「一行一条、按大小滚动、永不抛异常」的追加写能力；
 *   - **不决定记什么**——记什么由调用方（main.js）决定。本模块不做业务判断。
 *   - 采集帧（1Hz）刻意不进日志：太吵，会把真正的事件冲掉。
 *
 * 设计要点：
 *   - 工厂函数 createLogger(opts)，dir/now/level 全部注入，脱离 Electron 可单测；
 *   - 同步 appendFileSync：与 fan.log 一致，量极小（不记采集帧），无需异步队列；
 *   - 滚动策略：写前判断 size + 本行字节 > maxBytes 即滚动，app.log → app.log.1 → …
 *     最多保留 maxFiles 个归档（app.log.1 ~ app.log.N），更旧的直接删除；
 *   - 任何失败（目录不可写、磁盘满、权限）都**静默降级**：返回 false，绝不抛异常，
 *     绝不影响主流程（强电控制软件，日志绝不能反过来搞崩联动）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** 级别权重：低于 minLevel 的日志直接丢弃。 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const DEFAULT_MAX_BYTES = 1024 * 1024;   // 1MB
const DEFAULT_MAX_FILES = 3;             // 归档个数：app.log.1 ~ app.log.3

function pad(n, len) { return String(n).padStart(len || 2, '0'); }

/** 本地时间戳：2026-12-17 16:20:31.123（便于按时间排序与人工排查）。 */
function formatTs(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/**
 * 把任意值压成单行：换行/回车替换为空格，保证「一行一条」，
 * 否则一条带换行的异常消息会把日志切成多行、破坏 grep 与滚动判断。
 */
function oneLine(v) {
  const s = v == null ? '' : String(v);
  return s.replace(/[\r\n]+/g, ' ').trim();
}

/** 附加字段序列化：{host:'1.2.3.4', port:3022} → " | host=1.2.3.4 port=3022"。 */
function formatFields(fields) {
  if (!fields || typeof fields !== 'object') return '';
  const parts = [];
  for (const k of Object.keys(fields)) {
    const v = fields[k];
    if (v === undefined) continue;
    parts.push(k + '=' + oneLine(v));
  }
  return parts.length ? ' | ' + parts.join(' ') : '';
}

/**
 * 构造一行日志（不含结尾换行）。
 * 格式：[时间] [级别] [标签] 消息 | 字段
 */
function formatLine(ts, level, tag, message, fields) {
  return `[${formatTs(ts)}] [${String(level).toUpperCase()}] [${oneLine(tag) || '-'}] ` +
         `${oneLine(message)}${formatFields(fields)}`;
}

/**
 * @param {object} [opts]
 * @param {string|function} [opts.dir]      日志目录（函数则每次写入时取值，便于目录随运行期变化）
 * @param {string} [opts.fileName]          日志文件名，默认 app.log
 * @param {number} [opts.maxBytes]          单文件上限，默认 1MB
 * @param {number} [opts.maxFiles]          归档个数上限，默认 3
 * @param {function} [opts.now]             返回 Date，默认 () => new Date()
 * @param {string} [opts.level]             最低级别，默认 info
 * @param {function} [opts.onError]         写盘失败回调（仅通知，不抛）
 */
function createLogger(opts) {
  const o = opts || {};
  const dirOf = typeof o.dir === 'function' ? o.dir : () => (o.dir || path.join(process.cwd(), 'ESD-FanLog'));
  const fileName = o.fileName || 'app.log';
  const maxBytes = Number(o.maxBytes) > 0 ? Math.floor(Number(o.maxBytes)) : DEFAULT_MAX_BYTES;
  const maxFiles = Number.isFinite(Number(o.maxFiles)) && Number(o.maxFiles) >= 1
    ? Math.floor(Number(o.maxFiles)) : DEFAULT_MAX_FILES;
  const now = typeof o.now === 'function' ? o.now : () => new Date();
  const minLevel = LEVELS[o.level] || LEVELS.info;
  const onError = typeof o.onError === 'function' ? o.onError : null;

  function logPath() { return path.join(dirOf(), fileName); }

  /** 滚动：app.log.N 删除 → 依次后移 → app.log 变 app.log.1。 */
  function rotate(target) {
    const oldest = target + '.' + maxFiles;
    try { if (fs.existsSync(oldest)) fs.unlinkSync(oldest); } catch (e) { /* 删不掉不阻塞 */ }
    for (let i = maxFiles - 1; i >= 1; i--) {
      const from = target + '.' + i;
      const to = target + '.' + (i + 1);
      try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch (e) { /* 单步失败不阻塞 */ }
    }
    try { if (fs.existsSync(target)) fs.renameSync(target, target + '.1'); } catch (e) { /* 同上 */ }
  }

  /**
   * 写一条日志。
   * @returns {boolean} 是否真正落盘（级别被过滤或写盘失败均返回 false，永不抛异常）
   */
  function log(level, tag, message, fields) {
    try {
      const lv = LEVELS[level] ? level : 'info';
      if (LEVELS[lv] < minLevel) return false;
      const line = formatLine(now(), lv, tag, message, fields) + '\n';
      const dir = dirOf();
      const target = path.join(dir, fileName);
      fs.mkdirSync(dir, { recursive: true });
      // 写前判断：当前大小 + 本行字节数超过上限即滚动，避免单行超长把文件撑破上限。
      let size = 0;
      try { size = fs.statSync(target).size; } catch (e) { size = 0; }
      if (size > 0 && size + Buffer.byteLength(line, 'utf8') > maxBytes) rotate(target);
      fs.appendFileSync(target, line, 'utf8');
      return true;
    } catch (e) {
      if (onError) { try { onError(e); } catch (e2) { /* 回调异常同样吞掉 */ } }
      return false;
    }
  }

  return {
    log,
    debug: (tag, msg, f) => log('debug', tag, msg, f),
    info: (tag, msg, f) => log('info', tag, msg, f),
    warn: (tag, msg, f) => log('warn', tag, msg, f),
    error: (tag, msg, f) => log('error', tag, msg, f),
    logPath,
    formatLine,
    formatTs,
    oneLine,
    formatFields
  };
}

module.exports = {
  createLogger,
  formatLine,
  formatTs,
  oneLine,
  formatFields,
  LEVELS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES
};
