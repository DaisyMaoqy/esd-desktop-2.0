// 防回归：阶段 2 起 preload 的 GET 类方法全部改为 ipcRenderer.invoke（返回 Promise）。
// invoke 不再像旧的 send+once 那样 reply 到广播频道，因此前端每次调用都必须消费返回值
// （.then(...) 或 await），否则会出现「配置已保存但弹窗不回显」这类静默故障。
// 本测试静态扫描前端脚本，确保所有 invoke 型 API 调用都取了返回值。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

/** 从 preload.js 提取所有 invoke 型方法名（这些方法返回 Promise）。 */
function invokeMethods() {
  const src = read('preload.js');
  const names = [];
  const re = /^\s+([A-Za-z_]\w*)\s*:[^\n]*ipcRenderer\.invoke\(/gm;
  let m;
  while ((m = re.exec(src)) !== null) names.push(m[1]);
  return names;
}

/** 在前端脚本中找出所有 api.<name>( 调用，返回 {line, text, consumed}。 */
function findCalls(file, names) {
  const lines = read(file).split(/\r?\n/);
  const hits = [];
  names.forEach(name => {
    const re = new RegExp('api\\.' + name + '\\s*\\(');
    lines.forEach((text, i) => {
      if (!re.test(text)) return;
      // 消费返回值：同行 await，或同行/下一行出现 .then(
      const consumed =
        /\bawait\s+api\./.test(text) ||
        /\.then\s*\(/.test(text) ||
        (lines[i + 1] !== undefined && /^\s*\.then\s*\(/.test(lines[i + 1]));
      hits.push({ file, name, line: i + 1, text: text.trim(), consumed });
    });
  });
  return hits;
}

test('preload 至少导出 7 个 invoke 型方法（阶段 2 改造基线）', () => {
  const names = invokeMethods();
  assert.ok(names.length >= 7, 'invoke 方法数异常：' + names.join(','));
});

test('前端所有 invoke 型 API 调用都必须消费返回值（.then 或 await）', () => {
  const names = invokeMethods();
  const files = ['src/ui/main-ui.js', 'src/ui/float-ui.js'];
  const all = files.flatMap(f => findCalls(f, names));

  const bad = all.filter(h => !h.consumed);
  assert.deepEqual(
    bad.map(h => `${h.file}:${h.line} api.${h.name}() → ${h.text}`),
    [],
    '以下调用未消费 invoke 返回值，弹窗/界面将无法回显（invoke 不再 reply 到广播频道）'
  );
});

test('配置回显入口仍然存在（relay / threshold / alarm 三个弹窗）', () => {
  const src = read('src/ui/main-ui.js');
  ['relayFillForm', 'thresholdFillForm', 'alarmFillForm'].forEach(fn => {
    assert.ok(new RegExp('function\\s+' + fn + '\\s*\\(').test(src), '缺少回显函数 ' + fn);
  });
});
