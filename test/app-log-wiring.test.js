/**
 * main.js 应用日志接线防回归测试（阶段 3）
 *
 * logger 本身由 test/logger.test.js 覆盖；这里守的是「main.js 有没有把关键节点接上日志」
 * 与「有没有把 1Hz 采集帧写进日志」——这两件事都无法用 node:test 跑 main.js（依赖 Electron 全局）
 * 验证，只能静态扫描。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/** 去掉整行注释，避免注释里的关键词误报。 */
function codeOnly(src) {
  return src.split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
}
const CODE = codeOnly(MAIN);

test('main.js 引入并实例化了 core/logger.js', () => {
  assert.ok(CODE.includes("require('./core/logger.js')"), '未 require core/logger.js');
  assert.ok(/const\s+appLog\s*=\s*createLogger\(/.test(CODE), '未创建 appLog 实例');
});

test('日志目录走 paths.fanLogDir()（与 fan.log 同目录），不硬编码路径', () => {
  assert.ok(/createLogger\(\{\s*dir:\s*\(\)\s*=>\s*appPaths\.fanLogDir\(\)\s*\}\)/.test(CODE),
    'appLog 未使用 appPaths.fanLogDir() 作为目录');
});

test('关键节点均有日志：采集启停 / 风机状态 / 对账 / 配置 / 生命周期', () => {
  const required = [
    ['采集', '开始采集'],
    ['采集', '停止采集'],
    ['风机状态', null],
    ['对账', null],
    ['配置', null],
    ['生命周期', null]
  ];
  for (const [tag] of required) {
    assert.ok(CODE.includes("appLog.") && CODE.includes("'" + tag + "'"),
      '缺少标签为「' + tag + '」的日志调用');
  }
});

test('对账补停/补开必须留痕（安全关键动作）', () => {
  assert.ok(CODE.includes("'软件待机但硬件仍闭合 → 补发停机帧'"), '补停未留痕');
  assert.ok(CODE.includes("'软件期望开机但硬件断开 → 补发开机帧'"), '补开未留痕');
});

test('手动指令补发异常必须留痕（否则「强开风机不动」无线索可查）', () => {
  assert.ok(CODE.includes("'手动指令补发异常'"), 'retryPendingManual 异常未留痕');
});

test('CSV 写失败必须留痕（此前只在界面提示条闪 6 秒）', () => {
  assert.ok(/appLog\.error\('CSV'/.test(CODE), 'CSV 错误未留痕');
});

test('采集帧不写日志：data 分支内不得出现 appLog 调用', () => {
  // 取 onLine 回调里 msg.type === 'data' 的分支块，确认其中没有 appLog。
  const start = CODE.indexOf("if (msg.type === 'data' && msg.data)");
  assert.ok(start > 0, '未找到 data 分支');
  const end = CODE.indexOf('sendToRenderer(CH.WORKER_MESSAGE, msg);', start);
  assert.ok(end > start, '未找到 data 分支结束位置');
  const block = CODE.slice(start, end);
  assert.equal(block.includes('appLog'), false, '采集帧分支内出现了日志调用（1Hz 会把事件冲掉）');
});

test('状态回调仅在状态真正迁移时记 info（防 1Hz 刷屏）', () => {
  assert.ok(/onStateChange:\s*\(state,\s*change\)\s*=>/.test(CODE),
    'onStateChange 未接收 change 参数，无法区分「状态迁移」与「仅原因变化」');
  assert.ok(CODE.includes('change.from !== change.to'), '未按状态迁移判定日志级别');
  assert.ok(/appLog\.debug\('风机状态'/.test(CODE), '仅原因变化未降到 debug');
});

test('硬件读失败只在升级为告警的那一拍记一次（防 1Hz 刷屏）', () => {
  assert.ok(CODE.includes('fanReconcile.HW_FAIL_ALERT_STREAK'),
    '未用 HW_FAIL_ALERT_STREAK 判定升级拍，可能每拍刷屏');
});

test('日志调用不得改变控制流：appLog 调用不参与 return/条件判断', () => {
  // appLog.xxx(...) 永不抛异常，因此不应出现在 if(...) 条件里。
  const bad = CODE.match(/if\s*\([^)]*appLog\.[a-z]+\([^)]*\)[^)]*\)/g);
  assert.equal(bad, null, '发现把 appLog 调用用作条件判断: ' + (bad || []).join(' | '));
});
