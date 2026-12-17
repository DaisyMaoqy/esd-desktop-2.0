/**
 * 零依赖语法检查（阶段 0 基线）。
 * 遍历需要纳入检查的 JS 源文件，逐个执行 node --check，任何语法错误即以非零码退出。
 *
 * 为什么不用 ESLint：项目当前零 lint 依赖、且常在无网络现场维护；先用 node --check
 * 兜住「语法可解析」这条底线，不引入 node_modules 重量级依赖。后续阶段若要语义级规则，
 * 再接 ESLint 并把本脚本保留为前置快检即可。
 *
 * 用法：npm run lint
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// 显式列出纳入检查的目录/文件：业务源码 + 测试 + 工具自身。
// 刻意排除：node_modules/、dist/（含 win-unpacked）、lib/echarts.min.js（第三方压缩产物）。
// 阶段 3 补齐：core/ 与 windows/ 是阶段 1 抽出的模块，此前漏在扫描范围外，
// 等于阶段 1 之后新增的 8 个 core 模块 + broadcast.js 一直没有语法检查守护。
const targets = [
  { dir: ROOT, pattern: /^(main|preload)\.js$/ },
  { dir: path.join(ROOT, 'src'), pattern: /\.js$/ },
  { dir: path.join(ROOT, 'src', 'ui'), pattern: /\.js$/ },   // 阶段 2：前端抽离出的 UI 模块
  { dir: path.join(ROOT, 'shared'), pattern: /\.js$/ },      // 阶段 2：IPC 频道唯一真源
  { dir: path.join(ROOT, 'core'), pattern: /\.js$/ },        // 阶段 3 补齐：阶段 1 抽出的核心模块
  { dir: path.join(ROOT, 'windows'), pattern: /\.js$/ },     // 阶段 3 补齐：双窗口广播
  { dir: path.join(ROOT, 'test'), pattern: /\.test\.js$/ },
  { dir: path.join(ROOT, 'tools'), pattern: /\.js$/ }
];

function collect() {
  const files = [];
  for (const t of targets) {
    if (!fs.existsSync(t.dir)) continue;
    for (const name of fs.readdirSync(t.dir)) {
      if (!t.pattern.test(name)) continue;
      const full = path.join(t.dir, name);
      if (fs.statSync(full).isFile()) files.push(full);
    }
  }
  return files;
}

const files = collect();
let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
    console.log('  ok  ' + path.relative(ROOT, file));
  } catch (err) {
    failed++;
    const msg = (err.stderr && err.stderr.toString()) || err.message;
    console.error('  FAIL ' + path.relative(ROOT, file));
    console.error(msg.trim());
  }
}

const rel = (f) => path.relative(ROOT, f);
console.log('');
console.log('语法检查：' + (files.length - failed) + '/' + files.length + ' 通过');
if (failed > 0) {
  console.error('有 ' + failed + ' 个文件语法检查失败');
  process.exit(1);
}
