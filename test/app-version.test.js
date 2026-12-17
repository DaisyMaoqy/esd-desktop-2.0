/**
 * 版本号显示防回归测试（阶段 3）
 *
 * 目标：现场装了哪个版本一眼能分清。风险点有三处必须一致：
 *   package.json version（唯一真源）→ main.js ipcMain.handle → preload invoke → 前端消费返回值。
 * 任一处漏接，页脚就不显示版本号，且不会有任何报错。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { CH } = require('../shared/ipc-channels.js');

test('package.json version 是合法语义化版本号', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'version 不是 x.y.z 形式：' + pkg.version);
});

test('频道常量存在且未被其它频道占用', () => {
  assert.equal(typeof CH.APP_VERSION, 'string');
  const vals = Object.values(CH);
  assert.equal(new Set(vals).size, vals.length, '频道字符串重复');
});

test('main.js 用 ipcMain.handle 注册版本查询，且版本取自 app.getVersion()', () => {
  const code = read('main.js');
  assert.ok(code.includes('ipcMain.handle(CH.APP_VERSION'), 'main.js 未注册 APP_VERSION handler');
  assert.ok(code.includes('app.getVersion()'), '版本未取自 app.getVersion()（应读 package.json 唯一真源）');
});

test('main.js 不硬编码版本号字符串', () => {
  const pkg = JSON.parse(read('package.json'));
  const code = read('main.js')
    .split('\n').filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
  assert.equal(code.includes("'" + pkg.version + "'"), false,
    'main.js 硬编码了版本号 ' + pkg.version + '，应统一走 app.getVersion()');
  assert.equal(code.includes('"' + pkg.version + '"'), false,
    'main.js 硬编码了版本号 ' + pkg.version + '，应统一走 app.getVersion()');
});

test('preload 以 invoke 暴露 getAppVersion', () => {
  const src = read('preload.js');
  assert.ok(/getAppVersion\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\(CH\.APP_VERSION\)/.test(src),
    'preload 未以 invoke 暴露 getAppVersion');
});

test('前端消费 getAppVersion 的返回值（invoke 不再 reply 到广播频道）', () => {
  const src = read('src/ui/main-ui.js');
  const idx = src.indexOf('api.getAppVersion(');
  assert.ok(idx > 0, 'main-ui.js 未调用 api.getAppVersion()');
  const around = src.slice(idx, idx + 200);
  assert.ok(/\.then\s*\(/.test(around), 'getAppVersion 调用未消费返回值，页脚将拿不到版本号');
});

test('页脚存在版本号容器且失败时静默', () => {
  assert.ok(read('src/index.html').includes('id="appVersion"'), 'index.html 缺少 #appVersion 容器');
  const src = read('src/ui/main-ui.js');
  const idx = src.indexOf('api.getAppVersion(');
  const around = src.slice(idx, idx + 400);
  assert.ok(/\.catch\s*\(/.test(around), '取版本失败未静默处理，可能抛未捕获异常');
});

test('版本号容器为空时不占位（避免页脚多出一截空白）', () => {
  assert.ok(read('src/ui/main.css').includes('#appVersion:empty'), '缺少 #appVersion:empty 规则');
});
