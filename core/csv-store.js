/**
 * core/csv-store.js — CSV 采集数据落盘（阶段 1 从 main.js 纯搬移）
 *
 * 职责边界（保证"纯搬移不改行为"）：
 *   - 开/追加/事件行/关，全部保持同步写（appendFileSync），与现状逐字一致；
 *   - 通知（worker-message: csv/error）、行数计数、closeCsv 返回值全部保持。
 *
 * 刻意不改的点：方案风险 #1 的"同步改异步队列"属行为变更，且无 GUI 实测环境验证风险高，
 * 作为独立可回滚改进项另议，不在本次纯搬移中混入。
 *
 * 依赖注入：csvDir 来自 core/paths.js；onMessage 通知渲染层；getFanState 延迟取风机状态
 * （调用时 fanController 已创建，避免初始化顺序问题）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

function pad(n, len) { return String(n).padStart(len || 2, '0'); }

/** CSV 单元格转义（含逗号/引号/换行时加引号）。 */
function csvCell(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function createCsvStore(opts) {
  const o = opts || {};
  const csvDir = o.csvDir;
  const now = typeof o.now === 'function' ? o.now : () => new Date();
  const onMessage = typeof o.onMessage === 'function' ? o.onMessage : () => {};
  const getFanState = typeof o.getFanState === 'function' ? o.getFanState : () => null;

  let csvPath = null;   // null 表示未启用
  let csvRowCount = 0;  // 本次采集写入的数据行数（不含表头与风机事件行）

  function openCsv() {
    const dir = csvDir();
    try { fs.mkdirSync(dir, { recursive: true }); }
    catch (e) { onMessage({ type: 'error', msg: '创建CSV目录失败：' + e.message }); return; }
    const d = now();
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_` +
                  `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}_${pad(d.getMilliseconds(), 3)}`;
    csvPath = path.join(dir, `ESD_${stamp}.csv`);
    csvRowCount = 0;
    const header = '\uFEFF时间,报警等级,静电压(V),原始值,温度(℃),湿度(%),风机状态,控制模式,触发事件\n';
    try {
      fs.writeFileSync(csvPath, header, 'utf8');
      onMessage({ type: 'csv', file: csvPath });
    } catch (e) {
      csvPath = null;
      onMessage({ type: 'error', msg: '创建CSV文件失败：' + e.message });
    }
  }

  function closeCsv() {
    const done = csvPath ? { file: csvPath, count: csvRowCount } : null;
    csvPath = null; csvRowCount = 0;
    return done;
  }

  function appendCsv(d) {
    if (!csvPath || !d) return;
    const volt = typeof d.value === 'number' ? (d.value * 1000).toFixed(1) : '';
    const raw = d.raw != null ? d.raw : '';
    const temp = d.temperature != null ? d.temperature : '';
    const hum = d.humidity != null ? d.humidity : '';
    const fan = getFanState();
    const line = `${d.date || ''},${d.level || 0},${volt},${raw},${temp},${hum},` +
                 `${csvCell(fan ? fan.state : '')},${csvCell(fan ? fan.mode : '')},${csvCell(fan ? fan.reason : '')}\n`;
    try { fs.appendFileSync(csvPath, line, 'utf8'); csvRowCount++; }
    catch (e) {
      onMessage({ type: 'error', msg: '写入CSV失败：' + e.message });
      closeCsv();
    }
  }

  function writeFanEventRow(state, event) {
    if (!csvPath || !state || !event) return;
    const text = event.type + ' · ' + (event.message || state.reason || '');
    const line = `,,,,,,${csvCell(state.state)},${csvCell(state.mode)},${csvCell(text)}\n`;
    try { fs.appendFileSync(csvPath, line, 'utf8'); }
    catch (e) { /* 事件行写入失败不影响联动逻辑 */ }
  }

  return { openCsv, closeCsv, appendCsv, writeFanEventRow, csvCell, pad };
}

module.exports = { createCsvStore, csvCell, pad };
