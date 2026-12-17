/**
 * 打包清单防回归测试（阶段 3 发布工程）
 *
 * 背景：build.files 原本是「全量包含 + 少量排除」，只排除了 dist/ 与运行期数据目录，
 * 导致 test/、tools/ 与两份内部文档（架构优化方案.md / 完整链路逻辑.md）都被打进安装包。
 * 现场交付物里带着内部方案文档与测试代码并不合适。
 *
 * 这里守两件事：
 *   1. 不该进包的东西确实被排除；
 *   2. 运行时必需的东西**没有**被误排除（排除规则写错会直接让现场程序起不来）。
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const build = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).build;
const files = build.files;

/** 判断某个路径是否被 files 规则排除（electron-builder 语义：后者覆盖前者，`!` 为排除）。 */
function isExcluded(rel) {
  // 逐条匹配：命中排除规则即视为排除。
  return files.some(rule => {
    if (typeof rule !== 'string' || !rule.startsWith('!')) return false;
    const pat = rule.slice(1);
    if (pat.endsWith('/**')) {
      const dir = pat.slice(0, -3);
      return rel === dir || rel.startsWith(dir + '/');
    }
    return rel === pat;
  });
}

test('运行期数据目录与构建产物必须排除', () => {
  ['dist', 'ESD-CSV', 'ESD-CONFIG', 'ESD-FanLog', 'build.log'].forEach(p => {
    assert.ok(isExcluded(p), p + ' 未被排除，会被打进安装包');
  });
});

test('测试、工具与内部文档必须排除', () => {
  ['test', 'tools', '架构优化方案.md', '完整链路逻辑.md', 'package-lock.json'].forEach(p => {
    assert.ok(isExcluded(p), p + ' 未被排除，不应随交付物发给现场');
  });
});

test('运行时必需文件不得被排除（排除规则写错会让现场程序起不来）', () => {
  const required = [
    'main.js', 'preload.js', 'package.json',
    'core/paths.js', 'core/config-store.js', 'core/worker-manager.js',
    'core/csv-store.js', 'core/fan-reconcile.js', 'core/modbus.js',
    'core/command-log.js', 'core/logger.js',
    'shared/ipc-channels.js', 'windows/broadcast.js',
    'src/index.html', 'src/float.html', 'src/float-preload.js',
    'src/ui/main.css', 'src/ui/main-ui.js', 'src/ui/float.css', 'src/ui/float-ui.js',
    'src/serial-worker.js', 'src/fan-controller.js', 'src/fan-transport.js',
    'src/fan-transport-tcp.js', 'src/esd-rules.js', 'src/sensor-tcp-probe.js',
    'lib/echarts.min.js'
  ];
  const wrong = required.filter(p => isExcluded(p));
  assert.deepEqual(wrong, [], '以下运行时必需文件被误排除：' + wrong.join(', '));
});

test('音频资源不得被排除（src/*.png 规则只应排除 png）', () => {
  ['src/audio/didi.mp3', 'src/audio/dididi.mp3', 'src/audio/di.mp3'].forEach(p => {
    assert.equal(isExcluded(p), false, p + ' 被误排除，报警蜂鸣会失效');
  });
});

test('asar 保持关闭（serialport 原生模块需要散文件布局）', () => {
  assert.equal(build.asar, false);
});

test('安装包文件名带版本号（现场能分清装了哪一版）', () => {
  assert.ok(build.win.artifactName.includes('${version}'),
    'artifactName 未包含 ${version}，安装包文件名无法区分版本');
});

test('dist:release 必须先过测试再打包', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  assert.ok(scripts['dist:release'].includes('npm run check'),
    'dist:release 未前置 npm run check，可能打出未经测试的包');
});

test('test 脚本必须显式限定 test/ 目录（自动发现会误扫 dist 里的打包副本）', () => {
  const scripts = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
  const t = scripts.test;
  // 裸 `node --test` 会自动发现整个项目下的 *.test.js，包含 dist/win-unpacked/resources/app/test/
  // 里的打包副本——那是一份可能过期的拷贝，会让测试数翻倍、结果不可信。
  assert.ok(/test[\\/]?\*?\.?test\.js|test\/\*\.test\.js/.test(t),
    'test 脚本未显式指定 test/ 目录：' + t);
  assert.equal(/^node\s+--test\s*$/.test(t.trim()), false,
    'test 脚本是裸 node --test，会扫描 dist 里的打包副本');
});
