/**
 * 静电判级规则（唯一真源）
 * 主进程与风机联动状态机共用同一组阈值、等级名称与颜色；
 * 渲染层只读主进程下发的 level，不再各自维护阈值常量。
 */
'use strict';

// 阈值集中在一处：等级判级阈值 500/1000/1500 V，风机启动/停止阈值 1500/1200 V。
const THRESHOLDS = Object.freeze({
  level1: 500,
  level2: 1000,
  level3: 1500,
  fanStart: 1500,
  fanStop: 1200
});

const LEVEL_NAMES = Object.freeze(['正常', '一级报警', '二级报警', '三级报警']);
const LEVEL_COLORS = Object.freeze(['#00d9ff', '#ffd23f', '#ff9f40', '#ff6273']);

// P1-2：由风机启动线（红阈值 t3）派生停止线。
// 迟滞取出厂默认 THRESHOLDS.level3 − THRESHOLDS.fanStop = 1500 − 1200 = 300V，
// 保证 t3=1500 时 stopV 仍为 1200（默认行为不变）；t3 降低时 stopV 同步下移，
// 恒满足 1 <= stopV < startV，杜绝「启动线<停止线」导致的反复启停振荡。
const FAN_STOP_MAX = THRESHOLDS.fanStop;
const FAN_STOP_HYSTERESIS = THRESHOLDS.level3 - THRESHOLDS.fanStop;   // 300
function deriveFanStopV(startV) {
  const s = Number(startV);
  if (!Number.isFinite(s) || s <= 1) return 1;
  const stop = Math.min(FAN_STOP_MAX, s - FAN_STOP_HYSTERESIS);
  return Math.max(1, Math.min(stop, s - 1));   // 不为负、不小于 1、恒 < startV
}

// 风机联动默认参数（状态机默认值取自这里，保证阈值只有一处定义）。
const DEFAULT_CONFIG = Object.freeze({
  startV: THRESHOLDS.fanStart,
  stopV: THRESHOLDS.fanStop,
  // 确认期缩短到 100/300ms：接近立即响应，同时仍过滤单帧静电毛刺。
  // 强开/强关/点动不走确认期，本来就立即执行。
  tOnMs: 100,
  tOffMs: 300,
  tMaxRunMs: 60000,
  tDataTimeoutMs: 5000,
  cmdRetry: 3,
  // 指令失败型 FAULT（COMMAND_FAILED）的自动恢复冷却：数据源在线且距故障超过此时长后，
  // 状态机自行解除闭锁、回到待机重新参与判级，避免继电器瞬时断链导致联动永久失效。
  // 继电器 TCP 断链后 5s 自动重连，8s 留足重连窗口。数据源超时型 FAULT 不受此影响。
  faultRecoverMs: 8000
});

/**
 * 按静电压（kV）判定报警等级。
 * 规则：|V| = |valueKV * 1000|；>t3 → 3 红 / >t2 → 2 橙 / >t1 → 1 黄 / else → 0 蓝。
 * @param {number} valueKV 静电压，单位 kV
 * @param {object} levels 可选阈值 {level1,level2,level3}；不传则用默认 THRESHOLDS。
 *                        报警设置面板改阈值后，主进程把配置阈值传进来，判级随之变化。
 * @returns {{absVolt:number, level:number, levelName:string, color:string}}
 */
function gradeByVoltage(valueKV, levels) {
  const kv = Number(valueKV);
  const safeKV = Number.isFinite(kv) ? kv : 0;
  const absVolt = Math.abs(safeKV * 1000);
  const t1 = levels && Number.isFinite(levels.level1) ? levels.level1 : THRESHOLDS.level1;
  const t2 = levels && Number.isFinite(levels.level2) ? levels.level2 : THRESHOLDS.level2;
  const t3 = levels && Number.isFinite(levels.level3) ? levels.level3 : THRESHOLDS.level3;
  let level = 0;
  if (absVolt > t3) level = 3;
  else if (absVolt > t2) level = 2;
  else if (absVolt > t1) level = 1;
  return {
    absVolt: absVolt,
    level: level,
    levelName: LEVEL_NAMES[level],
    color: LEVEL_COLORS[level]
  };
}

/**
 * 是否满足风机启动条件：absVolt > cfg.startV（默认 1500）。
 * @param {number} absVolt 电压绝对值（V）
 * @param {object} cfg 联动配置，可含 startV
 * @returns {boolean}
 */
function shouldStart(absVolt, cfg) {
  const startV = cfg && Number.isFinite(cfg.startV) ? cfg.startV : DEFAULT_CONFIG.startV;
  const v = Number(absVolt);
  return Number.isFinite(v) && v > startV;
}

/**
 * 是否满足风机停止条件：absVolt < cfg.stopV（默认 1200）。
 * @param {number} absVolt 电压绝对值（V）
 * @param {object} cfg 联动配置，可含 stopV
 * @returns {boolean}
 */
function shouldStop(absVolt, cfg) {
  const stopV = cfg && Number.isFinite(cfg.stopV) ? cfg.stopV : DEFAULT_CONFIG.stopV;
  const v = Number(absVolt);
  return Number.isFinite(v) && v < stopV;
}

module.exports = {
  gradeByVoltage: gradeByVoltage,
  shouldStart: shouldStart,
  shouldStop: shouldStop,
  deriveFanStopV: deriveFanStopV,
  THRESHOLDS: THRESHOLDS,
  LEVEL_NAMES: LEVEL_NAMES,
  LEVEL_COLORS: LEVEL_COLORS,
  DEFAULT_CONFIG: DEFAULT_CONFIG
};
