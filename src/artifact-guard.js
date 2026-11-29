'use strict';
/**
 * src/artifact-guard.js — 产物自检工具
 *
 * ══ 为什么需要它（2026-11-29 事故复盘）══════════════════════════════
 *
 * 「更新书源」从 #85 到 #90 连续 6 次失败，19 天没发布成品。
 * 根因是 score.js 写 reports/source_scores.json 时漏写了一个分层
 * （js-dependent），导致各层求和 346 ≠ total 680，
 * 而 score.js 自己 exit 0 —— 它只负责写，不校验自己写出来的对不对。
 *
 * 真正发现问题的是一步之后的 verify-product.js，可它的报错指向
 * reports/source_scores.json 这个「上一轮残留的文件」，让人在先看
 * 「文件是否存在/是否陈旧」上浪费了很多时间。
 *
 * 教训可以归纳成三条，本模块逐条提供工具：
 *
 *   1. 写完立刻读回来验证（writeAndVerify）
 *      不要相信「writeFileSync 没抛错 = 写对了」。
 *
 *   2. 结构必须自洽，不能只看单点（assertSumMatches 等）
 *      「各层之和 = total」这种恒等式要在生产者侧就验，
 *      而不是留给下游猜。
 *
 *   3. 产物必须带"我是本轮生成的"证据（stamp/mtime）
 *      否则旧残留会被误读成"本轮跑成功了"。
 */

const fs = require('fs');
const path = require('path');

/**
 * 写文件并立刻读回校验。
 *
 * @param {string} file 目标路径
 * @param {string|Buffer} content 内容
 * @param {(parsed:any)=>void} [validate] 可选：解析后做结构校验，抛错即失败
 * @returns {object} 若内容是 JSON，返回粗解析对象；否则返回 { bytes }
 */
function writeAndVerify(file, content, validate) {
  fs.mkdirSync(path.dirname(file) || '.', { recursive: true });
  fs.writeFileSync(file, content);

  if (!fs.existsSync(file)) {
    throw new Error('写入后文件不存在: ' + file);
  }
  const back = fs.readFileSync(file);
  const expected = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  if (back.length !== expected.length) {
    throw new Error(
      '写入字节数不符: ' + file + ' 期望 ' + expected.length + ' 实际 ' + back.length
    );
  }

  let parsed = null;
  const text = back.toString('utf8');
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw new Error('写入的 JSON 无法解析: ' + file + ' — ' + e.message);
    }
  }

  if (typeof validate === 'function') {
    validate(parsed);
  }

  return parsed === null ? { bytes: back.length } : parsed;
}

/**
 * 断言若干项之和等于期望总数。
 * 用于「分层求和 = total」这类恒等式。
 *
 * @param {Record<string, number>} parts 各部分计数
 * @param {number} total 期望总数
 * @param {string} label 报错时的上下文
 */
function assertSumMatches(parts, total, label) {
  let sum = 0;
  const detail = [];
  for (const [k, v] of Object.entries(parts || {})) {
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error(
        (label || '求和校验') + ': 部分「' + k + '」不是非负整数: ' + String(v)
      );
    }
    sum += n;
    detail.push(k + '=' + n);
  }
  if (sum !== total) {
    throw new Error(
      (label || '求和校验') +
        ': 各部分之和 ' + sum + ' ≠ 总数 ' + total +
        '（差值 ' + (total - sum) + '）\\n  明细: ' + detail.join(' ') +
        '\\n  → 通常是新增了某个分类但忘了写进这份汇总'
    );
  }
  return { sum, detail };
}

/**
 * 断言两个集合逐元素一致（多重集语义，与顺序无关）。
 * 用于「legado.json 的源 = 报告里的源」这类双向比对。
 *
 * @param {Array<string|number>} a
 * @param {Array<string|number>} b
 * @param {string} label
 */
function assertSameMultiset(a, b, label) {
  const norm = (arr) => arr.map((x) => String(x)).sort();
  const A = norm(a);
  const B = norm(b);
  if (A.length !== B.length) {
    throw new Error(
      (label || '集合比对') + ': 长度不同 ' + A.length + ' vs ' + B.length
    );
  }
  for (let i = 0; i < A.length; i++) {
    if (A[i] !== B[i]) {
      const onlyA = A.filter((x) => !B.includes(x)).slice(0, 5);
      const onlyB = B.filter((x) => !A.includes(x)).slice(0, 5);
      throw new Error(
        (label || '集合比对') + ': 第 ' + i + ' 项不同 (' + A[i] + ' vs ' + B[i] + ')' +
        (onlyA.length ? '\\n  仅A有: ' + onlyA.join(', ') : '') +
        (onlyB.length ? '\\n  仅B有: ' + onlyB.join(', ') : '')
      );
    }
  }
}

/**
 * 校验「文件确实是本轮生成的」。
 * 避免把上一轮残留误读成本轮成果。
 *
 * @param {string} file 文件路径
 * @param {number} startedAt 本轮开始的时间戳（ms）
 * @param {number} [toleranceMs] 允许的时钟误差，默认 60 秒
 */
function assertFreshFile(file, startedAt, toleranceMs = 60000) {
  if (!fs.existsSync(file)) {
    throw new Error('产物不存在: ' + file);
  }
  const st = fs.statSync(file);
  const mtime = st.mtimeMs;
  if (mtime + toleranceMs < startedAt) {
    const ago = Math.round((startedAt - mtime) / 60000);
    throw new Error(
      '产物不是本轮生成的: ' + file + ' 最后修改于 ' + ago + ' 分钟前（本轮开始时间之后应已重写）'
    );
  }
  return { mtime, bytes: st.size };
}

/**
 * 校验 JSON 里内嵌的时间戳是本轮的。
 * 适用于产物自己记录 generatedAt 的场景。
 */
function assertFreshJsonTimestamp(obj, startedAt, field = 'generatedAt', toleranceMs = 60000) {
  const ts = obj && obj[field];
  if (typeof ts !== 'number' || !Number.isFinite(ts)) {
    throw new Error('产物缺少有效的 ' + field + '（无法判断是否本轮生成）');
  }
  if (ts + toleranceMs < startedAt) {
    const ago = Math.round((startedAt - ts) / 60000);
    throw new Error(
      '产物的 ' + field + ' 是 ' + ago + ' 分钟前的（本轮开始应已刷新）—— 疑似本轮未真正写入'
    );
  }
  if (ts > Date.now() + toleranceMs) {
    throw new Error('产物的 ' + field + ' 在未来，时钟异常');
  }
  return ts;
}

module.exports = {
  writeAndVerify,
  assertSumMatches,
  assertSameMultiset,
  assertFreshFile,
  assertFreshJsonTimestamp,
};
