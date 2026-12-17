/**
 * core/paths.js 单元测试（阶段 1）
 * 用假 app 对象覆盖打包/开发两种模式，验证路径与原 main.js 实现逐字一致。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { createPaths } = require('../core/paths.js');

const EXE = path.join('D:', 'apps', 'esd', '静电传感器监测工具 2.0.exe');
const APP_DIR = path.join('E:', 'mqy', 'git', 'esd-desktop-2.0');
const USER_DATA = path.join('C:', 'Users', 'tester', 'AppData', 'Roaming', 'esd-monitor');

function fakeApp(isPackaged) {
  return {
    isPackaged,
    getAppPath: () => APP_DIR,
    getPath: (name) => (name === 'userData' ? USER_DATA : '')
  };
}

test('开发模式：dataRoot/legacyRoot 均为项目根', () => {
  const p = createPaths(fakeApp(false), EXE);
  assert.equal(p.dataRoot(), APP_DIR);
  assert.equal(p.legacyRoot(), APP_DIR);
  assert.equal(p.csvDir(), path.join(APP_DIR, 'ESD-CSV'));
  assert.equal(p.fanLogDir(), path.join(APP_DIR, 'ESD-FanLog'));
});

test('打包模式：dataRoot=exe同级，legacyRoot=userData', () => {
  const p = createPaths(fakeApp(true), EXE);
  assert.equal(p.dataRoot(), path.dirname(EXE));
  assert.equal(p.legacyRoot(), USER_DATA);
  assert.equal(p.csvDir(), path.join(path.dirname(EXE), 'ESD-CSV'));
});

test('5 套配置路径在 dataRoot/ESD-CONFIG 下', () => {
  const p = createPaths(fakeApp(true), EXE);
  const root = path.dirname(EXE);
  assert.equal(p.connectionConfigPath(), path.join(root, 'ESD-CONFIG', 'connection-config.json'));
  assert.equal(p.alarmConfigPath(), path.join(root, 'ESD-CONFIG', 'alarm-config.json'));
  assert.equal(p.fanThresholdConfigPath(), path.join(root, 'ESD-CONFIG', 'fan-threshold-config.json'));
  assert.equal(p.fanRelayConfigPath(), path.join(root, 'ESD-CONFIG', 'fan-relay-config.json'));
  assert.equal(p.floatViewConfigPath(), path.join(root, 'ESD-CONFIG', 'float-view-config.json'));
});

test('legacy 配置路径在 userData/ESD-CONFIG 下', () => {
  const p = createPaths(fakeApp(true), EXE);
  assert.equal(
    p.legacyConfigPath('alarm-config.json'),
    path.join(USER_DATA, 'ESD-CONFIG', 'alarm-config.json')
  );
});

test('FILES 文件名清单可复用且不遗漏', () => {
  const p = createPaths(fakeApp(false), EXE);
  assert.equal(Object.keys(p.FILES).length, 5);
  assert.equal(p.FILES.floatView, 'float-view-config.json');
});
