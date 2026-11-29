'use strict';
// 验证 artifact-guard 真的能抓到问题（不是摆设）
const {
  writeAndVerify,
  assertSumMatches,
  assertSameMultiset,
  assertFreshJsonTimestamp,
} = require('../src/artifact-guard');
const fs = require('fs');
const path = require('path');

const tmp = path.join(__dirname, 'guard-test-tmp');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });

let pass = 0;
let fail = 0;
const ok = (n) => { pass++; console.log('  ✅ ' + n); };
const bad = (n, m) => { fail++; console.log('  ❌ ' + n + ' → ' + m); };

function expectThrow(label, fn) {
  try {
    fn();
    bad(label, '应该抛错但没抛');
  } catch (e) {
    ok(label + '（已正确拦截: ' + e.message.split('\n')[0].slice(0, 60) + '）');
  }
}

function expectOk(label, fn) {
  try {
    fn();
    ok(label);
  } catch (e) {
    bad(label, e.message.split('\n')[0]);
  }
}

console.log('=== artifact-guard 自测 ===\n');

// ── 1. assertSumMatches ──
console.log('1) 求和校验');
expectOk('正常求和通过', () => {
  assertSumMatches({ a: 1, b: 2, c: 3 }, 6, 'test');
});
expectThrow('少算一层被拦住', () => {
  // 模拟本次事故：新增了 js-dependent 但没写进汇总
  assertSumMatches({ core: 146, stable: 15, backup: 2, watch: 4, untestable: 179, dead: 0 }, 680, 'test');
});
expectThrow('负数被拦住', () => {
  assertSumMatches({ a: -1, b: 2 }, 1, 'test');
});
expectThrow('非数字被拦住', () => {
  assertSumMatches({ a: 'x' }, 1, 'test');
});

// ── 2. assertSameMultiset ──
console.log('\n2) 多重集比对');
expectOk('相同集合（无视顺序）通过', () => {
  assertSameMultiset(['a', 'b', 'c'], ['c', 'a', 'b'], 'test');
});
expectThrow('长度不同被拦住', () => {
  assertSameMultiset(['a', 'b'], ['a'], 'test');
});
expectThrow('内容不同被拦住', () => {
  assertSameMultiset(['a', 'b'], ['a', 'c'], 'test');
});
expectThrow('重复计数不同被拦住', () => {
  assertSameMultiset(['a', 'a', 'b'], ['a', 'b', 'b'], 'test');
});

// ── 3. writeAndVerify ──
console.log('\n3) 写后读回校验');
expectOk('正常写入并读回', () => {
  writeAndVerify(path.join(tmp, 'good.json'), JSON.stringify({ x: 1 }), (p) => {
    if (p.x !== 1) throw new Error('x 不对');
  });
});
expectThrow('JSON 损坏被拦住', () => {
  writeAndVerify(path.join(tmp, 'broken.json'), '{"x": ', () => {});
});
expectThrow('validate 抛错会传播', () => {
  writeAndVerify(path.join(tmp, 'bad2.json'), JSON.stringify({ x: 2 }), () => {
    throw new Error('故意失败');
  });
});

// ── 4. assertFreshJsonTimestamp ──
console.log('\n4) 时间戳新鲜度');
expectOk('本轮时间戳通过', () => {
  const started = Date.now() - 1000;
  assertFreshJsonTimestamp({ generatedAt: Date.now() }, started, 'generatedAt', 5000);
});
expectThrow('旧时间戳被拦住（模拟残留文件）', () => {
  const started = Date.now();
  // 26 分钟前的
  assertFreshJsonTimestamp({ generatedAt: Date.now() - 26 * 60000 }, started, 'generatedAt', 5000);
});
expectThrow('未来时间戳被拦住', () => {
  assertFreshJsonTimestamp({ generatedAt: Date.now() + 600000 }, Date.now(), 'generatedAt', 5000);
});
expectThrow('缺字段被拦住', () => {
  assertFreshJsonTimestamp({}, Date.now(), 'generatedAt', 5000);
});

// ── 清理 ──
fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n===== 汇总: ' + (pass + fail) + ' 项 =====');
console.log('✅ 通过: ' + pass);
console.log('❌ 失败: ' + fail);
process.exit(fail === 0 ? 0 : 1);
