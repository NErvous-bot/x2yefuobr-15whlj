// tests/repo-regression.test.js — 回归测试（纯 Node 内置 assert + fs，无外部依赖）
// 运行：node tests/repo-regression.test.js
// 本脚本在临时目录里执行破坏性测试，绝不修改生产 legado.json

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..');
let passed = 0, failed = 0;

function test(name, fn) {
    try {
        fn();
        passed++;
        console.log(`  ✅ ${name}`);
    } catch (e) {
        failed++;
        console.error(`  ❌ ${name}`);
        console.error(`     ${e.message || e}`);
    }
}

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'legado-test-'));
}

// Windows 下 git 对象文件带只读属性，直接 rmSync 会 EPERM；先清只读再删。
// 清理失败只警告，不影响断言结果。
function cleanupDir(dir) {
    const clearReadonly = d => {
        let ents = [];
        try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of ents) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) clearReadonly(p);
            else try { fs.chmodSync(p, 0o666); } catch {}
        }
    };
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
        clearReadonly(dir);
        try {
            fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
            console.warn('  （临时目录清理失败，不影响测试结果）: ' + dir);
        }
    }
}

// ============================================================
// 0. 准备：所有脚本都能 node --check 过
// ============================================================
console.log('\n=== 0. 语法检查 ===');
// 根目录所有 .js 都必须是语法合法的 CommonJS（新增脚本无需再手动登记）
const filesToCheck = fs.readdirSync(REPO).filter(f => f.endsWith('.js')).sort();
for (const f of filesToCheck) {
    test(`node --check ${f}`, () => {
        const r = spawnSync(process.execPath, ['--check', path.join(REPO, f)]);
        assert.strictEqual(r.status, 0, `语法错误: ${r.stderr?.toString() || ''}`);
    });
}
// source-audit.mjs 是 ESM，直接 --check .mjs 文件即可
test('node --check scripts/source-audit.mjs (ESM)', () => {
    const r = spawnSync(process.execPath, ['--check', 'scripts/source-audit.mjs'], { cwd: REPO, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `语法错误: ${r.stderr?.toString() || ''}`);
});

// ============================================================
// 1. 排名：两个同名不同 URL 的书源不会串用健康数据
// ============================================================
console.log('\n=== 1. 排名：URL 身份不串用 ===');
test('同名不同 URL 各自独立的诊断数据', () => {
    const tmp = makeTempDir();
    const legado = [
        { bookSourceName: '测试源', bookSourceUrl: 'https://a.example.com', weight: 500, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
        { bookSourceName: '测试源', bookSourceUrl: 'https://b.example.com', weight: 500, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
    ];
    // 关键：bySource 里 A 源有 3 条正向 diff>=0 记录（会进 HIGH_PERFORMER）
    // B 源只有 2 条负向 diff<-200 记录（应该进 SEVERE_LAGGING）
    const summary = {
        books: {
            b1: { key: 'b1', title: '书1', reference: 500, bySource: [
                { url: 'https://a.example.com', name: '测试源', observed_chapters: 498, diff: -2, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false },
                { url: 'https://b.example.com', name: '测试源', observed_chapters: 30, diff: -470, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false },
            ]},
            b2: { key: 'b2', title: '书2', reference: 600, bySource: [
                { url: 'https://a.example.com', name: '测试源', observed_chapters: 595, diff: -5, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false },
                { url: 'https://b.example.com', name: '测试源', observed_chapters: 25, diff: -575, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false },
            ]},
            b3: { key: 'b3', title: '书3', reference: 400, bySource: [
                { url: 'https://a.example.com', name: '测试源', observed_chapters: 398, diff: -2, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false },
                { url: 'https://b.example.com', name: '测试源', observed_chapters: 20, diff: -380, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false },
            ]},
        }
    };

    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado, null, 2));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'reports', 'freshness-summary.json'), JSON.stringify(summary, null, 2));

    // 复制 rank-legado.js 并在临时目录运行
    fs.copyFileSync(path.join(REPO, 'rank-legado.js'), path.join(tmp, 'rank-legado.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    const r = spawnSync(process.execPath, ['rank-legado.js'], { cwd: tmp, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `rank-legado.js 失败: ${r.stderr}`);

    const ranked = JSON.parse(fs.readFileSync(path.join(tmp, 'ranked-legado.json'), 'utf8'));
    // 两个源都应该有 _diagnosis，且 tags 不同
    const aSrc = ranked.find(s => s.bookSourceUrl === 'https://a.example.com');
    const bSrc = ranked.find(s => s.bookSourceUrl === 'https://b.example.com');
    assert.ok(aSrc && aSrc._diagnosis, 'A 源应有 _diagnosis');
    assert.ok(bSrc && bSrc._diagnosis, 'B 源应有 _diagnosis');

    // A 源 3/3 正向 diff → positiveRatio=1.0 + tested=3 → HIGH_PERFORMER
    assert.ok(aSrc._diagnosis.tags.includes('HIGH_PERFORMER'), `A 源应有 HIGH_PERFORMER，实际 tags: ${aSrc._diagnosis.tags}`);
    // B 源 3/3 diff<-200 且 confidence!==low → lagCount>=2 → SEVERE_LAGGING
    assert.ok(bSrc._diagnosis.tags.includes('SEVERE_LAGGING'), `B 源应有 SEVERE_LAGGING，实际 tags: ${bSrc._diagnosis.tags}`);
    // 关键断言：A 和 B 的 score 应该不同（A 正分，B 负分）
    assert.ok(aSrc._diagnosis.score > bSrc._diagnosis.score, `A(${aSrc._diagnosis.score}) 应比 B(${bSrc._diagnosis.score}) 分高`);
});

// ============================================================
// 2. 排名：权重上下限为 0 和 1000
// ============================================================
console.log('\n=== 2. 排名：权重 clamp ===');
test('原权重 800 + HIGH_PERFORMER → 1000 而非 1800', () => {
    const tmp = makeTempDir();
    const legado = [
        { bookSourceName: '高权重源', bookSourceUrl: 'https://hi.example.com', weight: 800, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
    ];
    // 3 本全正向 diff → HIGH_PERFORMER（加 1000 bonus）
    const summary = { books: {
        b1: { key: 'b1', title: '书1', reference: 500, bySource: [{ url: 'https://hi.example.com', name: '高权重源', observed_chapters: 498, diff: -2, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false }]},
        b2: { key: 'b2', title: '书2', reference: 600, bySource: [{ url: 'https://hi.example.com', name: '高权重源', observed_chapters: 595, diff: -5, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false }]},
        b3: { key: 'b3', title: '书3', reference: 400, bySource: [{ url: 'https://hi.example.com', name: '高权重源', observed_chapters: 398, diff: -2, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false }]},
    }};
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado, null, 2));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'reports', 'freshness-summary.json'), JSON.stringify(summary, null, 2));
    fs.copyFileSync(path.join(REPO, 'rank-legado.js'), path.join(tmp, 'rank-legado.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));

    const r = spawnSync(process.execPath, ['rank-legado.js'], { cwd: tmp, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `失败: ${r.stderr}`);
    const ranked = JSON.parse(fs.readFileSync(path.join(tmp, 'ranked-legado.json'), 'utf8'));
    const w = ranked[0].weight;
    assert.strictEqual(w, 1000, `800*1.0+1000=1800 应该被 clamp 到 1000，实际: ${w}`);
});

test('原权重 1500 → clamp 到 1000（乘倍率后）', () => {
    const tmp = makeTempDir();
    const legado = [
        { bookSourceName: '边界源', bookSourceUrl: 'https://edge.example.com', weight: 1500, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
    ];
    const summary = { books: {
        b1: { key: 'b1', title: '书1', reference: 500, bySource: [{ url: 'https://edge.example.com', name: '边界源', observed_chapters: 498, diff: -2, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false }]},
    }};
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado, null, 2));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'reports', 'freshness-summary.json'), JSON.stringify(summary, null, 2));
    fs.copyFileSync(path.join(REPO, 'rank-legado.js'), path.join(tmp, 'rank-legado.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    const r = spawnSync(process.execPath, ['rank-legado.js'], { cwd: tmp, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `失败: ${r.stderr}`);
    const ranked = JSON.parse(fs.readFileSync(path.join(tmp, 'ranked-legado.json'), 'utf8'));
    assert.ok(ranked[0].weight <= 1000, `权重 ${ranked[0].weight} 应 ≤ 1000`);
});

test('原权重 -5 → clamp 到 0', () => {
    const tmp = makeTempDir();
    const legado = [
        { bookSourceName: '负权重源', bookSourceUrl: 'https://neg.example.com', weight: -5, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
    ];
    const summary = { books: {
        b1: { key: 'b1', title: '书1', reference: 500, bySource: [{ url: 'https://neg.example.com', name: '负权重源', observed_chapters: 498, diff: -2, confidence: 'high', suspicious_truncation: false, pagination_rule_dormant: false }]},
    }};
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado, null, 2));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'reports', 'freshness-summary.json'), JSON.stringify(summary, null, 2));
    fs.copyFileSync(path.join(REPO, 'rank-legado.js'), path.join(tmp, 'rank-legado.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    const r = spawnSync(process.execPath, ['rank-legado.js'], { cwd: tmp, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `失败: ${r.stderr}`);
    const ranked = JSON.parse(fs.readFileSync(path.join(tmp, 'ranked-legado.json'), 'utf8'));
    assert.ok(ranked[0].weight >= 0, `权重 ${ranked[0].weight} 应 ≥ 0`);
});

// ============================================================
// 3. 排名：源数量 / URL / 规则不变
// ============================================================
console.log('\n=== 3. 排名：生产保护校验 ===');
test('源数量和 URL 不变', () => {
    const tmp = makeTempDir();
    const legado = [
        { bookSourceName: 'A', bookSourceUrl: 'https://a.com', weight: 500, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
        { bookSourceName: 'B', bookSourceUrl: 'https://b.com', weight: 300, ruleToc: { nextTocUrl: '/next' }, ruleSearch: { bookList: 'x' }, ruleContent: { content: 'y' }, ruleBookInfo: {} },
    ];
    const summary = { books: {
        b1: { key: 'b1', title: '书1', reference: 500, bySource: [] }, // 空 bySource → 中性分组
    }};
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado, null, 2));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'reports', 'freshness-summary.json'), JSON.stringify(summary, null, 2));
    fs.copyFileSync(path.join(REPO, 'rank-legado.js'), path.join(tmp, 'rank-legado.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    const r = spawnSync(process.execPath, ['rank-legado.js'], { cwd: tmp, encoding: 'utf8' });
    assert.strictEqual(r.status, 0, `失败: ${r.stderr}`);
    const ranked = JSON.parse(fs.readFileSync(path.join(tmp, 'ranked-legado.json'), 'utf8'));
    assert.strictEqual(ranked.length, 2, '源数量应该不变');
    const origUrls = new Set(legado.map(s => s.bookSourceUrl));
    const rankUrls = new Set(ranked.map(s => s.bookSourceUrl));
    assert.deepStrictEqual(origUrls, rankUrls, 'URL 集合应完全一致');
});

// ============================================================
// 4. 审计脚本：不再包含内部 git commit / push
// ============================================================
console.log('\n=== 4. source-audit.mjs 不再自行发布 ===');
test('不含 git commit / git push / git pull 命令', () => {
    const code = fs.readFileSync(path.join(REPO, 'scripts', 'source-audit.mjs'), 'utf8');
    // 负向断言：以下字符串都不应出现在代码里（除了注释中的说明）
    const forbidden = [
        'execSync(\'git commit',
        'execSync(\'git push',
        'execSync(\'git pull',
        'execSync(\'git add',
        /import.*execSync.*child_process/,
    ];
    for (const p of forbidden) {
        if (p instanceof RegExp) {
            assert.ok(!p.test(code), `发现不应该存在的模式: ${p}`);
        } else {
            assert.ok(!code.includes(p), `发现不应该存在的字符串: ${p}`);
        }
    }
});

// ============================================================
// 5. 健康检查：致命异常使工作流失败
// ============================================================
console.log('\n=== 5. health.js 致命异常 → exit 1 ===');
test('health.js 的 catch 是 exit(1) 不是 exit(0)', () => {
    const code = fs.readFileSync(path.join(REPO, 'health.js'), 'utf8');
    assert.ok(code.includes('process.exit(1)'), 'health.js catch 应该 exit(1)');
    assert.ok(!code.includes("process.exit(0)") || !code.includes('不影响主流程'), 'health.js 不应有伪装成功的 exit(0)');
});

// ============================================================
// 6. Android：ConcurrentHashMap + latch await 检查
// ============================================================
console.log('\n=== 6. SyncWorker.java 并发安全 ===');
test('使用 ConcurrentHashMap 保存探测结果', () => {
    const code = fs.readFileSync(path.join(REPO, 'SourceAutoSync', 'app', 'src', 'main', 'java', 'io', 'nervous', 'sourcesync', 'SyncWorker.java'), 'utf8');
    assert.ok(code.includes('ConcurrentHashMap'), '应 import ConcurrentHashMap');
    assert.ok(code.includes('new ConcurrentHashMap<>()'), 'probeResults 应用 ConcurrentHashMap 初始化');
});

test('检查 latch.await 返回值 + 超时保留历史状态', () => {
    const code = fs.readFileSync(path.join(REPO, 'SourceAutoSync', 'app', 'src', 'main', 'java', 'io', 'nervous', 'sourcesync', 'SyncWorker.java'), 'utf8');
    assert.ok(code.includes('completed = latch.await'), '应捕获 latch.await 返回值');
    assert.ok(code.includes('Thread.currentThread().interrupt()'), 'InterruptedException 应恢复中断标志');
    assert.ok(code.includes('localOk = oldH.localAvailable'), '超时未完成应保留历史状态而非默认 true');
});

// ============================================================
// 7. P1 边界保护：故障注入静态审计
// ============================================================
console.log('\n=== 7. P1 边界保护代码存在性 ===');

test('fuse.js 用 git ls-tree 区分文件不存在 vs Git 异常（P1-2 最终版）', () => {
    const code = fs.readFileSync(path.join(REPO, 'fuse.js'), 'utf8');
    // 1. 用 git ls-tree 不是 git cat-file -e
    assert.ok(code.includes('git ls-tree HEAD --'), 'blobExists() 应用 git ls-tree 查询');
    assert.ok(!code.includes('git cat-file -e'), '不应再用 git cat-file -e 判定文件存在性');
    // 2. 三层判定结构
    assert.ok(code.includes('blobExists'), '应定义 blobExists 函数');
    assert.ok(code.includes('无基线报告（首次运行）'), '双缺时应明确打印首次运行');
    assert.ok(code.includes('基线状态不一致'), '应显式检查 health/legado 存在性不对称');
    // 3. catch 里 throw Git 异常不是 return false
    assert.ok(code.includes('git ls-tree 失败'), 'git 异常应 throw 报错而非伪装成不存在');
});

// 动态故障注入工具：创建带 src/source-id.js 依赖的临时 git repo
function makeTestFuseRepo({ healthContent = null, legadoContent = null } = {}) {
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fuse-test-'));
    // 准备模块依赖（fuse.js 有 require('./src/source-id')）
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    fs.writeFileSync(path.join(tmp, 'fuse.js'), fs.readFileSync(path.join(REPO, 'fuse.js'), 'utf8'));
    // 其他 fuse.js 需要的常量（ROLLBACK_FILES 等通过代码引用，不需要提前创建）
    // 初始化 git
    execSync('git init', { cwd: tmp, stdio: 'pipe' });
    execSync('git config user.email test@test.com', { cwd: tmp, stdio: 'pipe' });
    execSync('git config user.name Test', { cwd: tmp, stdio: 'pipe' });
    // 健康报告 JSON（必须有，fuse.js L99 会读）
    fs.mkdirSync(path.join(tmp, 'health'));
    fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'), healthContent || JSON.stringify({ checkedAt: 0, total: 0, available: 0 }));
    // legado.json 也必须有
    fs.writeFileSync(path.join(tmp, 'legado.json'), legadoContent || '[]');
    execSync('git add -A && git commit -m "add baseline"', { cwd: tmp, stdio: 'pipe' });
    return tmp;
}

test('动态: 真首次运行（双基线不存在）→ exit 0', () => {
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fuse-test-firstrun-'));
    try {
        // 依赖 + fuse.js
        fs.mkdirSync(path.join(tmp, 'src'));
        fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
        fs.writeFileSync(path.join(tmp, 'fuse.js'), fs.readFileSync(path.join(REPO, 'fuse.js'), 'utf8'));
        execSync('git init', { cwd: tmp, stdio: 'pipe' });
        execSync('git config user.email test@test.com', { cwd: tmp, stdio: 'pipe' });
        execSync('git config user.name Test', { cwd: tmp, stdio: 'pipe' });
        execSync('git commit --allow-empty -m "init"', { cwd: tmp, stdio: 'pipe' });
        // 故意不创建 health/source_health.json 和 legado.json
        const r = spawnSync(process.execPath, ['fuse.js'], { cwd: tmp, encoding: 'utf8' });
        assert.strictEqual(r.status, 0, `真首次运行应 exit 0，实际 exit=${r.status}`);
        assert.ok((r.stdout || '').includes('无基线报告'), '应打印首次运行提示');
    } finally { cleanupDir(tmp); }
});

test('动态: 损坏的 health JSON → fail-closed exit 1（不是 MODULE_NOT_FOUND）', () => {
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fuse-test-corrupt-'));
    try {
        fs.mkdirSync(path.join(tmp, 'src'));
        fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
        fs.writeFileSync(path.join(tmp, 'fuse.js'), fs.readFileSync(path.join(REPO, 'fuse.js'), 'utf8'));
        execSync('git init', { cwd: tmp, stdio: 'pipe' });
        execSync('git config user.email test@test.com', { cwd: tmp, stdio: 'pipe' });
        execSync('git config user.name Test', { cwd: tmp, stdio: 'pipe' });
        fs.mkdirSync(path.join(tmp, 'health'));
        fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'), '{ INVALID JSON');
        fs.writeFileSync(path.join(tmp, 'legado.json'), '[{"bookSourceUrl":"https://example.com","bookSourceName":"test"}]');
        execSync('git add -A && git commit -m "add baseline"', { cwd: tmp, stdio: 'pipe' });
        const r = spawnSync(process.execPath, ['fuse.js'], { cwd: tmp, encoding: 'utf8' });
        assert.ok(r.status === 1, `损坏基线应 exit 1，实际 exit=${r.status}; stderr=${r.stderr?.slice(0, 200)}`);
        // 关键断言：排除 MODULE_NOT_FOUND，确认是目标保护逻辑触发
        const combined = (r.stdout || '') + '\n' + (r.stderr || '');
        assert.ok(!combined.includes('MODULE_NOT_FOUND'), '不应是模块缺失导致的失败');
        assert.ok(combined.includes('解析失败') || combined.includes('拒绝发布'), 
                  `应包含目标错误信息，实际输出: ${combined.slice(0, 300)}`);
    } finally { cleanupDir(tmp); }
});

test('动态: 单基线缺失（health 有 legado 无）→ fail-closed exit 1', () => {
    const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fuse-test-missing-'));
    try {
        fs.mkdirSync(path.join(tmp, 'src'));
        fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
        fs.writeFileSync(path.join(tmp, 'fuse.js'), fs.readFileSync(path.join(REPO, 'fuse.js'), 'utf8'));
        execSync('git init', { cwd: tmp, stdio: 'pipe' });
        execSync('git config user.email test@test.com', { cwd: tmp, stdio: 'pipe' });
        execSync('git config user.name Test', { cwd: tmp, stdio: 'pipe' });
        // 只有 health/source_health.json，故意不创建 legado.json
        fs.mkdirSync(path.join(tmp, 'health'));
        fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'), JSON.stringify({ checkedAt: 0, total: 0, available: 0 }));
        execSync('git add -A && git commit -m "partial baseline"', { cwd: tmp, stdio: 'pipe' });
        // fuse.js 会在运行时读取工作区 legado.json（不存在）也没关系，blobExists 返回 false
        const r = spawnSync(process.execPath, ['fuse.js'], { cwd: tmp, encoding: 'utf8' });
        assert.ok(r.status === 1, `单基线缺失应 exit 1，实际 exit=${r.status}`);
        assert.ok((r.stdout || '').includes('基线状态不一致') || (r.stderr || '').includes('基线状态不一致'), 
                  `应检测到状态不一致，stdout=${r.stdout?.slice(0,200)} stderr=${r.stderr?.slice(0,200)}`);
    } finally { cleanupDir(tmp); }
});

test('filter.js alive() 探测替代 upstream-removed（P1-1 生效）', () => {
    const code = fs.readFileSync(path.join(REPO, 'filter.js'), 'utf8');
    // 1. 应有 alive() / originOf() 调用
    assert.ok(code.includes('alive(') || code.includes('originOf('), '应有 alive() 或 originOf() 调用');
    // 2. 应有"保留旧源"分支（alive === true）
    assert.ok(code.includes('canonicalizeUrl'), '应有 canonicalizeUrl 用于回填旧源');
    // 3. upstream-removed 不再出现在自动写入的删除理由里（只在 legacy 读取里）
    // 简单验证：filter.js 没有"upstream-removed"作为 reason 赋值
    const noUpstreamAssign = !/reason\s*[:=]\s*['"]upstream-removed['"]/.test(code);
    assert.ok(noUpstreamAssign, 'filter.js 不应再写入 upstream-removed 作为 reason');
});

test('fuse.js 白名单不再包含 upstream-removed（P1-1）', () => {
    const code = fs.readFileSync(path.join(REPO, 'fuse.js'), 'utf8');
    // 匹配 new Set([...]) 或 [...] 两种可能
    const match = code.match(/LEGAL_DELETION_REASONS\s*=\s*(?:new\s+Set\()?\[([^\]]+)\]/);
    assert.ok(match, '应定义 LEGAL_DELETION_REASONS');
    assert.ok(!match[1].includes('upstream-removed'), '白名单不应包含 upstream-removed');
    // 应保留另外三个合法理由
    assert.ok(match[1].includes('probe-dead'), '白名单应包含 probe-dead');
    assert.ok(match[1].includes('aging-failed'), '白名单应包含 aging-failed');
    assert.ok(match[1].includes('canon-merged'), '白名单应包含 canon-merged');
});

// ============================================================
// 8. smoke-p0.js 必须通过真实断言
// ============================================================
// 9. score.js 单次失败 vs 稳定死亡
// ============================================================
console.log('\n=== 9. score.js 单次失败不直接打 weight 5（行为级） ===');
const { grade, consOf } = require('../score.js');

test('单次 content=false + 本轮 fail 追加到 recent → watch/50（不进 dead）', () => {
    // 真实 health.js 行为：本轮 content=false 会 push 'fail' 到 recent 再写回
    // 所以单次失败的真实状态是 recent 末尾多一个 fail，不是只有历史 pass
    const v = { health: 75, search: true, toc: true, content: false, recent: ['pass', 'pass', 'pass', 'fail'] };
    const g = grade(v);
    assert.notStrictEqual(g.layer, 'dead', '单次失败（即使已追加 fail）不应进 dead');
    assert.notStrictEqual(g.weight, 5, 'weight 不应是 5');
    // base=20+25+0=45, stab=round(3/4*20)=15-5(consFail=1)=10, streak=0, score=55 → watch/50
    assert.strictEqual(g.layer, 'watch', '应为 watch 层');
    assert.strictEqual(g.weight, 50, 'weight 应为 50');
});

test('连续 2 次失败（本轮也 content=false，consFail=2 < 3）→ 不进 dead', () => {
    // 真实状态：content=false + recent 末尾两个 fail（health.js 会把本轮 fail push 到 recent）
    // consFail=2 < 3 → 不触发 dead guard，走正常评分
    const v = { health: 30, search: false, toc: false, content: false, recent: ['pass', 'pass', 'fail', 'fail'] };
    const g = grade(v);
    assert.notStrictEqual(g.layer, 'dead', 'consFail=2 < 3 不应进 dead');
    // base=0, stab=round(2/4*20)=10-15(consFail=2)=-5→0, streak=0(末尾fail), score=0 → watch/50
    assert.strictEqual(g.layer, 'watch', '应为 watch 层（consFail=2 惩罚但不强制观察）');
    assert.strictEqual(g.weight, 50, 'weight 应为 50');
});

test('连续 3 次 fail + content=false → dead/weight5（稳定死亡）', () => {
    const v = { health: 20, search: false, toc: false, content: false, recent: ['pass', 'fail', 'fail', 'fail'] };
    const g = grade(v);
    assert.strictEqual(g.layer, 'dead', '3 次连续 fail + content=false → dead');
    assert.strictEqual(g.weight, 5, 'weight 应为 5');
});

test('连续 3 次 fail 但 content=true → watch/30（强制观察，不进 dead）', () => {
    const v = { health: 50, search: true, toc: true, content: true, recent: ['pass', 'fail', 'fail', 'fail'] };
    const g = grade(v);
    assert.notStrictEqual(g.layer, 'dead', 'content=true 不进 dead 即使 consFail>=3');
    assert.strictEqual(g.layer, 'watch', '应为 watch 层');
    assert.strictEqual(g.weight, 30, 'consFail>=3 → weight 30');
});

test('不可测池区分：曾有 pass→120，从未验证→90（且均低于备用层 150）', () => {
    const v1 = { health: null, recent: ['pass'] };
    const v2 = { health: null, recent: [] };
    assert.strictEqual(grade(v1).weight, 120, '曾实测通过 weight=120');
    assert.strictEqual(grade(v2).weight, 90, '从未验证 weight=90');
    assert.strictEqual(grade(null).weight, 90, 'null weight=90');
    // 回归防线：不可测池不得高于备用层下界（旧值 440/380 曾让未验证源排在已验证稳定源之前）
    assert.ok(grade(v1).weight < 150, 'untestable 必须低于 backup 下界 150');
    assert.ok(grade(v2).weight < 150, 'untestable 必须低于 backup 下界 150');
});

// 9b. 正文质量降权（2026-12-16）：三关全过但正文「试读墙/需登录/半截/塞引流广告」→ 只降不判死
test('正文质量干净 → 不扣分', () => {
    const v = { health: 85, search: true, toc: true, content: true, chapters: 300, contentLen: 5000, recent: ['pass','pass','pass','pass','pass'], contentQuality: [] };
    const g = grade(v);
    assert.strictEqual(g.layer, 'core', '干净正文应进 core');
    assert.strictEqual(g.weight, 700, '干净满分 weight=700');
});
test('正文含试读墙+半截+引流 → 降档到 backup，不判死', () => {
    const v = { health: 85, search: true, toc: true, content: true, chapters: 300, contentLen: 5000, recent: ['pass','pass','pass','pass','pass'], contentQuality: ['paywall','truncated','ad'] };
    const g = grade(v);
    assert.notStrictEqual(g.layer, 'dead', '质量差但正文可达，不应判死');
    assert.notStrictEqual(g.weight, 5, 'weight 不应是 5');
    assert.strictEqual(g.layer, 'backup', '扣分后应降到 backup');
    assert.ok(g.weight < 300, '扣分后 weight 应低于 core/stable 上界');
    assert.ok(String(g.usableWhy || '').includes('试读墙'), 'usableWhy 应记录扣分依据');
});
test('正文需登录 → 降档，不判死', () => {
    const v = { health: 85, search: true, toc: true, content: true, chapters: 300, contentLen: 5000, recent: ['pass','pass','pass','pass','pass'], contentQuality: ['login'] };
    const g = grade(v);
    assert.notStrictEqual(g.layer, 'dead', '需登录不判死');
    assert.strictEqual(g.layer, 'stable', 'login 单项扣 12 → 88 分，应 stable');
    assert.ok(String(g.usableWhy || '').includes('需登录'), 'usableWhy 应记录 login');
});

// ============================================================
// 10. rules.js 误伤校验无正则 lastIndex 漏计
// ============================================================
console.log('\n=== 10. rules.js 正则误伤校验 ===');
test('rules.js 误伤校验不用全局正则 /g flag（防 lastIndex 状态漏计）', () => {
    const code = require('fs').readFileSync(path.join(REPO, 'rules.js'), 'utf8');
    // 找到候选规则误伤校验的 for 循环段落
    const m = code.match(/let fp = 0[\s\S]{0,400}?for\s*\(\s*const\s+p\s+of\s+cleanParas\s*\)/);
    assert.ok(m, '找到误伤校验循环');
    // 确认循环前没有 const re = new RegExp(c.pat, 'g')
    assert.ok(!/const\s+re\s*=\s*new\s+RegExp\(\s*c\.pat\s*,\s*['"]g['"]\s*\)/.test(m[0]),
        '误伤校验循环前不应有带 g flag 的全局正则');
});

test('动态: 多段重复匹配不漏计（全局正则 lastIndex 漏计验证）', () => {
    // 模拟原始有 bug 的写法 vs 修复后的写法
    const pats = ['<script>', '<iframe>'];
    const paras = [
        '这里有个<script>标签',
        '另一段也有<script>在里面',
        '第三段是<iframe>嵌入',
        '纯文本段落没有标记',
        '又一个<script>出现在这里'
    ];

    // 旧写法（bug）：循环外 new RegExp(c.pat, 'g')
    let fpBuggy = 0;
    for (const pat of pats) {
        const re = new RegExp(pat, 'g'); // 全局正则 → lastIndex 状态泄漏
        for (const p of paras) if (re.test(p)) fpBuggy++;
    }

    // 新写法（修复）：每段 new RegExp(c.pat)
    let fpFixed = 0;
    for (const pat of pats) {
        for (const p of paras) {
            const re = new RegExp(pat); // 无 g flag → 每次从头匹配
            if (re.test(p)) fpFixed++;
        }
    }

    // 期望值：<script> 匹配段 1/2/5（3段），<iframe> 匹配段 3（1段），总计 4 段
    assert.strictEqual(fpFixed, 4, '修复后应计 4 段误伤（3段<script> + 1段<iframe>）');
    assert.ok(fpBuggy <= fpFixed, '修复后计数应≥旧写法计数（旧写法漏计）');
    assert.ok(fpBuggy < 4, '旧写法的 lastIndex 状态确实导致漏计（验证 bug 存在）');
});

// ============================================================
console.log('\n=== 8. smoke-p0.js 真实运行 ===');
test('smoke-p0.js exit 0（所有断言通过）', () => {
    const r = spawnSync(process.execPath, ['smoke-p0.js'], { cwd: REPO, encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(r.status, 0, `smoke-p0.js 退出码 ${r.status}，stderr: ${r.stderr?.slice(0, 500)}`);
});

// ============================================================
// 11. 测试器能力：java.encodeURI(key) 槽位（阶段三 P1）
// ============================================================
console.log('\n=== 11. 测试器 java.encodeURI(key) 槽位 ===');
const { parseSearch, selectAll } = require('../aging-test.js');
const BASE = 'https://fixture.example.com';

test('搜索URL含 {{java.encodeURI(key,"gbk")}} → 不再误判"搜索无{{key}}槽位"', () => {
    const r = parseSearch('/s.php?action=search&wd={{java.encodeURI(key,"gbk")}}&page={{page}}', BASE, '都市');
    assert.ok(!r.skip, '不应 skip，实际: ' + r.skip);
    // 都市 的 GBK 字节：都=B6BC、市=CAD0；URLSearchParams 会按 UTF-8 反解成乱码，故直接查原始 URL
    assert.ok(r.opt.url.includes('wd=%B6%BC%CA%D0'), 'wd 应为 GBK 百分号编码，实际: ' + r.opt.url);
    assert.ok(r.opt.url.includes('page=1'), 'page 槽位应替换为 1，实际: ' + r.opt.url);
});

test('搜索URL含 {{java.encodeURI(key)}} → 默认 UTF-8 编码', () => {
    const r = parseSearch('/api/search?q={{java.encodeURI(key)}}', BASE, '都市');
    assert.ok(!r.skip, '不应 skip，实际: ' + r.skip);
    assert.strictEqual(new URL(r.opt.url).searchParams.get('q'), '都市', '应为 UTF-8 编码后可被 searchParams 还原');
});

test('POST body 含 {{java.encodeURI(key)}} → 可实测且方法为 POST', () => {
    const r = parseSearch('/api/search/list,{"method":"post","body":"name={{java.encodeURI(key)}}&type=3"}', BASE, '都市');
    assert.ok(!r.skip, '不应 skip，实际: ' + r.skip);
    assert.strictEqual(r.opt.method, 'POST');
    assert.strictEqual(r.opt.body.toString('utf8'), 'name=' + encodeURIComponent('都市') + '&type=3');
});

test('负向对照：真正无关键词槽位的静态页仍判不可测', () => {
    const r = parseSearch('/search/{{page}}_2.html', BASE, '都市');
    assert.strictEqual(r.skip, '搜索无{{key}}槽位', '无 key 槽位必须仍判不可测，实际: ' + JSON.stringify(r));
});

// ── JS 求值权限闸门的回归测试 ──────────────────────────────────────────────
// 执行书源 <js> 脚本需要显式授权（HEALTH_JS_SCOPE=1），生产 job 默认禁止。
// 这组测试先验证「闸门本身」，再在授权状态下验证求值能力。

test('未授权时 <js> 一律不执行（生产 job 的 fail-closed 行为）', () => {
    const saved = process.env.HEALTH_JS_SCOPE;
    delete process.env.HEALTH_JS_SCOPE;
    try {
        const r = parseSearch('<js>java.put("url","https://x.example.com/s?wd="+key)</js>', BASE, '都市');
        assert.ok(r.skip, '未授权必须 skip，实际: ' + JSON.stringify(r));
        assert.match(r.skip, /JS求值已禁用/, '理由应说明禁用原因，实际: ' + JSON.stringify(r.skip));
        // 关键：绝不能因为禁用就把脚本源码当 URL 拼出去
        assert.ok(!r.opt, '未授权不得产出任何 URL');
    } finally {
        if (saved !== undefined) process.env.HEALTH_JS_SCOPE = saved;
    }
});

// 以下三条需要授权才能跑：临时打开 HEALTH_JS_SCOPE，结束后恢复
function withJsScope(fn) {
    const saved = process.env.HEALTH_JS_SCOPE;
    process.env.HEALTH_JS_SCOPE = '1';
    try {
        return fn();
    } finally {
        if (saved === undefined) delete process.env.HEALTH_JS_SCOPE;
        else process.env.HEALTH_JS_SCOPE = saved;
    }
}

test('负向对照：需要联网的 <js> 搜索URL仍判不可测（不得拼出假地址）', () => withJsScope(() => {
    // 能求值的脚本应当可实测，但这条样本用了 java.ajax（需要联网），
    // 仍必须判不可测 —— 且理由要精确到「需要联网」，不能退化成含糊的「含js」。
    // 真正的红线是：绝不把脚本源码当 URL 拼出去。
    const r = parseSearch('/<js>java.ajax(baseUrl)</js>', BASE, '都市');
    assert.ok(r.skip, '需要联网的 JS 必须判不可测，实际: ' + JSON.stringify(r));
    assert.match(r.skip, /需要联网/, '理由应明确指出需要联网，实际: ' + JSON.stringify(r.skip));
}));

test('离线可求值的 <js> 搜索URL现在能实测（JS 引擎的正面能力）', () => withJsScope(() => {
    // 纯本地脚本：只做字符串拼装，应解出带关键词的真实 URL
    const r = parseSearch(
        "@js:java.put('url','https://x.example.com/search?wd='+key);",
        BASE,
        '都市'
    );
    assert.ok(r.opt, '纯本地 JS 应可解出 URL，实际: ' + JSON.stringify(r));
    assert.ok(
        r.opt.url.includes(encodeURIComponent('都市')),
        'URL 应已内联关键词，实际: ' + r.opt.url
    );
}));

test('JS 求值后丢了关键词 → 判不可测（防假地址）', () => withJsScope(() => {
    // 脚本只 java.put('key') 却没把 key 拼进 URL，产出的 URL 不含关键词，
    // 直接拿去请求会得到假结果 —— 必须判不可测而不是当成可实测。
    const r = parseSearch(
        "@js:java.put('url','https://x.example.com/search');",
        BASE,
        '都市'
    );
    assert.strictEqual(r.skip, 'JS求值后URL未含关键词', '实际: ' + JSON.stringify(r));
}));

test('动态脚本 token（java.connect）不得被拼进 URL，应判不可测', () => {
    const r = parseSearch('{{String(java.connect("https://x.example.com").raw().request().url())}}search.html', BASE, '都市');
    assert.strictEqual(r.skip, '搜索URL/body含动态语法', '动态脚本必须判不可测，实际: ' + JSON.stringify(r));
});

test('cookie.removeCookie 前缀槽位求值为空串 → 仍可实测', () => {
    const r = parseSearch('{{cookie.removeCookie(source.getKey())}}/s.php?action=search,{"method":"POST","body":"wd={{key}}&page={{page}}"}', BASE, '都市');
    assert.ok(!r.skip, '不应 skip，实际: ' + r.skip);
    assert.strictEqual(r.opt.url, BASE + '/s.php?action=search', 'URL 不应残留 mustache，实际: ' + r.opt.url);
    assert.strictEqual(r.opt.method, 'POST');
});

test('url=source.getKey();cookie.removeCookie(url) 槽位求值为空串 → 仍可实测', () => {
    const r = parseSearch('{{url=source.getKey();cookie.removeCookie(url)}}/search?q={{key}}', BASE, '都市');
    assert.ok(!r.skip, '不应 skip，实际: ' + r.skip);
    assert.ok(!r.opt.url.includes('{{'), 'URL 不应残留 mustache，实际: ' + r.opt.url);
});

test('page 算术槽位 {{(page-1)*10}} 求值为 0（第 1 页）', () => {
    const r = parseSearch('{{(page-1)*10}}/list?q={{key}}', BASE, '都市');
    assert.ok(!r.skip, '不应 skip，实际: ' + r.skip);
    assert.ok(r.opt.url.includes('/0/list'), '应替换为 0，实际: ' + r.opt.url);
});

test('负向对照：未知 {{...}} 脚本槽位判不可测（防拼出假地址→假死）', () => {
    const r = parseSearch('{{someUnknownFn(key)}}/search?q={{key}}', BASE, '都市');
    assert.strictEqual(r.skip, '搜索URL/body含未支持动态语法', '未知脚本必须判不可测，实际: ' + JSON.stringify(r));
});

test('table 无 tbody 时按 HTML5 补隐式 tbody（防"搜索无结果"误判）', () => {
    const html = '<table class="grid"><tr><th>文章名称</th></tr><tr><td><a href="/read/1/">书A</a></td></tr><tr><td><a href="/read/2/">书B</a></td></tr></table>';
    const r = selectAll(html, 'tbody@tr');
    assert.ok(r && r.items.length === 3, '应命中表头+2行，实际: ' + (r && r.items.length));
});

// ============================================================
// 12. 测试器能力：bookList 静态规则 !N 排除 与 tag.class（阶段三 P2）
// ============================================================
console.log('\n=== 12. 测试器 !N 排除 / tag.class ===');
const ROWS_HTML = '<table><tbody><tr><th>表头</th></tr><tr><td><a href="/r/1">书1</a></td></tr><tr><td><a href="/r/2">书2</a></td></tr></tbody></table>';

test('!0 排除首项：tbody@tr!0 跳过表头，剩 2 行', () => {
    const r = selectAll(ROWS_HTML, 'tbody@tr!0');
    assert.ok(r && r.items.length === 2, '应剩 2 行，实际: ' + (r && r.items.length));
    assert.ok(!r.items[0].includes('表头'), '首项不应是表头，实际: ' + r.items[0]);
});

test('!-1 从末尾排除：tbody@tr!-1 只剩表头+第1行', () => {
    const r = selectAll(ROWS_HTML, 'tbody@tr!-1');
    assert.ok(r && r.items.length === 2, '应剩 2 行，实际: ' + (r && r.items.length));
    assert.ok(r.items[0].includes('表头'), '首项应是表头');
});

test('tag.class 命中：div.bk 只取 class 含 bk 的 div', () => {
    const html = '<div class="wrap"><div class="bk hot"><a href="/b/1">书A</a></div><div class="other"><a href="/b/2">书B</a></div><div class="notbk"><a href="/b/3">书C</a></div></div>';
    const r = selectAll(html, 'div.bk');
    assert.ok(r && r.items.length === 1, '应只命中 1 个，实际: ' + (r && r.items.length));
    assert.ok(r.items[0].includes('/b/1'), '应命中 class="bk hot" 那个，实际: ' + r.items[0].slice(0, 80));
});

test('负向对照：div.bk 无匹配时返回空列表而非"不可测"', () => {
    const html = '<div class="wrap"><p>x</p></div>';
    const r = selectAll(html, 'div.bk');
    assert.ok(r, 'tag.class 应被识别（不可测会返回 null）');
    assert.strictEqual(r.items.length, 0, '无匹配应为空列表，实际: ' + r.items.length);
});

test('兼容性：div.0 仍按"第 0 个 div"解析，不被误认成 class="0"', () => {
    const html = '<div id="d0">甲</div><div id="d1">乙</div>';
    const r = selectAll(html, 'div.0');
    assert.ok(r && r.items.length === 1, '应只取 0 号 div，实际: ' + (r && r.items.length));
    assert.ok(r.items[0].includes('甲'), '应命中第 0 个 div');
});

// ============================================================
// 13. 同步 App：清理仓库已剔除的源
// ============================================================
console.log('\n=== 13. 同步 App：清理已下架源 ===');
const SYNC_WORKER = path.join(REPO, 'SourceAutoSync', 'app', 'src', 'main', 'java', 'io', 'nervous', 'sourcesync', 'SyncWorker.java');

test('通过官方 bookSources/delete 清理仓库已剔除的源', () => {
    const code = fs.readFileSync(SYNC_WORKER, 'utf8');
    assert.ok(code.includes('/bookSources/delete'), '应使用官方删除路由 bookSources/delete');
    assert.ok(code.includes('private JSONArray diffSources('), '应定义 diffSources 对比旧清单');
    assert.ok(code.includes('mergePending(diffSources(oldArr, finalSources), finalSources)'), '应在写入成功后对比旧清单');
    assert.ok(code.includes('deleteSources(authority, merged)'), '应调用 deleteSources 清理');
    assert.ok(code.includes('pending-delete.json'), '删除失败清单应落盘，下次同步重试');
    assert.ok(code.includes('keep.contains(url)'), '重新收录的源不得因旧失败记录被误删');
    // 删除必须在「写入回查通过」之后：避免新数据没落库就把旧源删掉
    // P0（2026-10-28）后回查对象改成增量集 toWrite（规则未变的源不写也不查），
    // 但「先回查再删除」的顺序约束不变。
    assert.ok(code.indexOf('verifyWritten(authority, toWrite)') < code.indexOf('deleteSources(authority, merged)'),
        '删除应在写入回查通过之后执行');
});

// ============================================================
// 16. P0：同步器 read-merge-write（保住手机端校验态与本地偏好）
// ============================================================
console.log('\n=== 16. 同步器 read-merge-write ===');

test('写入改为增量：先用 last.json 比规则指纹，未变的不查不写', () => {
    const code = fs.readFileSync(SYNC_WORKER, 'utf8');
    assert.ok(code.includes('private JSONArray planWrites('), '应有 planWrites 规划增量集');
    assert.ok(code.includes('private String sourceSignature('), '应有 sourceSignature 规则指纹');
    assert.ok(code.includes('sourceSignature(incoming).equals(sourceSignature(old))'),
        '应与 last.json 里的旧对象比对指纹');
    // 旧的「无条件全量写 finalSources」循环必须消失，否则校验态每天被重置
    assert.ok(!/for \(int i = 0; i < total; i \+= BATCH\) \{\s*\n\s*JSONArray part = new JSONArray\(\);\s*\n\s*for \(int j = i; j < Math\.min\(i \+ BATCH, total\); j\+\+\) \{\s*\n\s*part\.put\(finalSources\.get\(j\)\)/.test(code),
        '不得再对 finalSources 做无条件全量写入');
    assert.ok(code.includes('JSONArray toWrite = planWrites(authority, finalSources, oldArr)'),
        'writeViaProvider 应只写 planWrites 的结果');
});

test('合并保留用户本地偏好（LOCAL_KEEP），不含 enabled', () => {
    const code = fs.readFileSync(SYNC_WORKER, 'utf8');
    const m = code.match(/private static final String\[\] LOCAL_KEEP = \{([\s\S]*?)\};/);
    assert.ok(m, '应定义 LOCAL_KEEP');
    const fields = (m[1].match(/"([A-Za-z]+)"/g) || []).map((s) => s.replace(/"/g, ''));
    for (const k of ['customOrder', 'enabledExplore', 'bookSourceComment', 'variableComment', 'respondTime', 'eventListener', 'customButton']) {
        assert.ok(fields.includes(k), 'LOCAL_KEEP 应包含 ' + k);
    }
    // enabled 由本地健康层决定，保留旧值会挡住「断网禁用」
    assert.ok(!fields.includes('enabled'), 'LOCAL_KEEP 不应包含 enabled（该由 applyLocalHealth 决定）');
    assert.ok(code.includes('private JSONObject mergeSource('), '应有 mergeSource');
    assert.ok(code.includes('for (String k : LOCAL_KEEP) {'), 'mergeSource 应回填 LOCAL_KEEP');
});

test('权重按档位比较，避免每天权重微调触发全量重写', () => {
    const code = fs.readFileSync(SYNC_WORKER, 'utf8');
    assert.ok(code.includes('private static int weightBucket('), '应有 weightBucket');
    assert.ok(code.includes('weightBucket(s.optInt("weight", 0))'), 'sourceSignature 应含权重档位');
    // 签名里绝不能出现 weight 字面量字段（否则等于每天全量写）
    const sig = code.match(/private static final String\[\] SIG_FIELDS = \{([\s\S]*?)\};/);
    assert.ok(sig, '应定义 SIG_FIELDS');
    assert.ok(!/"weight"/.test(sig[1]), 'SIG_FIELDS 不得包含 weight');
    assert.ok(!/"lastUpdateTime"/.test(sig[1]), 'SIG_FIELDS 不得包含 lastUpdateTime');
    assert.ok(/"ruleContent"/.test(sig[1]), 'SIG_FIELDS 必须包含 ruleContent（真正的规则体）');
});

test('单源查询抽出 queryOne，回查复用（避免两套解析逻辑漂移）', () => {
    const code = fs.readFileSync(SYNC_WORKER, 'utf8');
    assert.ok(code.includes('private JSONObject queryOne('), '应有 queryOne');
    assert.ok(code.includes('return queryOne(authority, sample) != null;'), 'verifyOne 应复用 queryOne');
});

test('App 版本号已递增（APK 可覆盖升级）', () => {
    const g = fs.readFileSync(path.join(REPO, 'SourceAutoSync', 'app', 'build.gradle'), 'utf8');
    const m = g.match(/versionCode\s+(\d+)/);
    assert.ok(m && Number(m[1]) >= 23, 'versionCode 应 ≥ 23，实际: ' + (m && m[1]));
});

test('sign.js 校验签名私钥与 App 内置公钥配对', () => {
    const code = fs.readFileSync(path.join(REPO, 'sign.js'), 'utf8');
    const app = fs.readFileSync(SYNC_WORKER, 'utf8');
    const m = code.match(/APP_PUB_B64\s*=\s*'([^']+)'/);
    assert.ok(m, 'sign.js 应定义 APP_PUB_B64');
    assert.ok(app.includes(m[1]), 'sign.js 的 APP_PUB_B64 必须与 SyncWorker.PUB_B64 完全一致');
    assert.ok(code.includes('createPublicKey(key)'), '应从私钥导出公钥并比对');
});

// ============================================================
// 14. 成人向 RSS 源不得进入公开仓库
// ============================================================
console.log('\n=== 14. 成人向 RSS 源不入公开仓库 ===');
test('rssSources.json 不在仓库内，且已被 .gitignore 拦截', () => {
    assert.ok(!fs.existsSync(path.join(REPO, 'rssSources.json')),
        '成人向订阅源不得进入公开仓库（本地副本应放在 rssSources.local.json）');
    const gi = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8');
    assert.ok(gi.includes('rssSources.json'), '.gitignore 应阻止该文件被误提交');
});

// ============================================================
// 15. upstream-sync：候选筛选 / 成人分流 / harvested 合并
// ============================================================
console.log('\n=== 15. upstream-sync 纯函数 ===');
const US = require(path.join(REPO, 'upstream-sync.js'));
const DAY = 864e5;
const T0 = Date.now();
const mkSrc = (url, name, ageDays, extra) => Object.assign({
    bookSourceUrl: url,
    bookSourceName: name,
    searchUrl: '/search?q={{key}}',
    lastUpdateTime: T0 - ageDays * DAY,
}, extra || {});

test('成人判定：名称/URL/分组 任一命中', () => {
    assert.strictEqual(US.adultOf({ bookSourceName: '🔞黄区' }), true);
    assert.strictEqual(US.adultOf({ bookSourceUrl: 'https://po18.example.com' }), true);
    assert.strictEqual(US.adultOf({ bookSourceGroup: '18+' }), true);
    assert.strictEqual(US.adultOf({ bookSourceName: '起点中文', bookSourceUrl: 'https://qidian.com' }), false);
    assert.strictEqual(US.adultOf(null), false);
});

test('候选筛选：去过期 / 去无 searchUrl / 去已存在 / 按更新时间降序 / 截断 cap', () => {
    const all = [
        mkSrc('https://a.example.com', 'A', 10),
        mkSrc('https://b.example.com', 'B', 200),
        { bookSourceUrl: 'https://c.example.com', bookSourceName: 'C', lastUpdateTime: T0 },
        mkSrc('https://d.example.com', 'D', 1),
        mkSrc('https://e.example.com', 'E', 5),
    ];
    const out = US.selectCandidates(all, new Set(['https://a.example.com']), { maxAgeDays: 120, cap: 2, now: T0 });
    assert.deepStrictEqual(out.map(x => x.bookSourceName), ['D', 'E'],
        '应排除 a(已存在)/b(超120天)/c(无searchUrl)，剩余按更新时间降序并截断到 2');
});

test('harvested 合并：已进主库 / 已隔离的绝不回填，并按上限截断', () => {
    const existing = [mkSrc('https://x.example.com', 'X', 30), mkSrc('https://y.example.com', 'Y', 10)];
    const added = [mkSrc('https://z.example.com', 'Z', 1), mkSrc('https://y.example.com', 'Y2', 0)];
    const out = US.mergeHarvested(existing, added,
        new Set(['https://x.example.com']), new Set(['https://y.example.com']), 10);
    assert.deepStrictEqual(out.map(s => s.bookSourceName), ['Z'],
        'x 已进主库、y 已隔离（existing 与 added 两个方向都要剔除），只剩 z');
});

test('harvested 合并：超过上限时按活跃度截断（新的留下）', () => {
    const existing = [mkSrc('https://o1.example.com', 'O1', 300), mkSrc('https://o2.example.com', 'O2', 200)];
    const added = [mkSrc('https://n1.example.com', 'N1', 1)];
    const out = US.mergeHarvested(existing, added, new Set(), new Set(), 2);
    assert.strictEqual(out.length, 2, '上限 2');
    assert.deepStrictEqual(out.map(s => s.bookSourceName), ['N1', 'O2'], '最旧的 O1 被挤出');
});

test('upstreams.json 结构合法：每条都有 license 与 urls，且 license 值在已知集合内', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'upstreams.json'), 'utf8'));
    assert.ok(Array.isArray(cfg) && cfg.length > 0, 'upstreams.json 应是非空数组');
    // 已知的合法 license 声明。'NONE' 表示上游仓库内确实没有 LICENSE 文件，
    // 由下面的 publicPublish 规则约束其不得并入公开成品。
    const KNOWN_LICENSES = ['MIT', 'MPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'Apache-2.0', 'BSD-3-Clause', 'NONE'];
    for (const u of cfg) {
        assert.ok(u.id, '每条都要有 id');
        assert.ok(Array.isArray(u.urls) && u.urls.length > 0, u.id + ' 缺少 urls');
        assert.ok(typeof u.license === 'string' && u.license.length > 0, u.id + ' 缺少 license 字段');
        // 原断言为 assert.ok(!/^MIT$/i.test(u.license) || true, ...)：
        // `|| true` 让它在任何输入下都通过，等于什么都没检查。改为真正的集合校验。
        assert.ok(
            KNOWN_LICENSES.includes(u.license),
            u.id + ' 的 license 不在已知集合内: ' + JSON.stringify(u.license) +
            '（已知: ' + KNOWN_LICENSES.join('/') + '）'
        );
        assert.ok(u.adult === false, u.id + ' 公开仓库里的上游不得标记成人源');
    }
});

test('upstreams.json：无 LICENSE 的上游必须关闭自动收录（publicPublish=false）', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'upstreams.json'), 'utf8'));
    for (const u of cfg) {
        assert.strictEqual(typeof u.publicPublish, 'boolean', u.id + ' 必须显式声明 publicPublish');
        if (u.license === 'NONE') {
            assert.strictEqual(u.publicPublish, false, u.id + ' 无 LICENSE 却允许自动并入公开成品');
        }
    }
    assert.ok(cfg.some(u => u.license === 'NONE'), '本仓库确实存在无 LICENSE 上游，规则必须生效');
});

// P1 回归：旧采集路径（filter.js）必须与新采集路径（upstream-sync.js）共用同一套授权闸门。
// 背景：filter.js 曾硬编码一份 UPSTREAMS 数组，内含 tickmao/Novel 与 aoaostar/legado
// （两者仓库内都没有 LICENSE 文件），而它从不读 upstreams.json —— 于是
// upstream-sync.js 里的 publicPublish 闸门只保护了新路径，旧路径照样把无授权上游
// 拉进公开成品。这条测试锁死「filter.js 不得再出现硬编码上游 URL」。
test('filter.js 不再硬编码上游 URL，授权闸门对新旧路径统一生效', () => {
    const src = fs.readFileSync(path.join(REPO, 'filter.js'), 'utf8');

    // ① filter.js 必须从 upstreams.json 读取配置（唯一真源）
    assert.ok(
        /require\(\s*'\.\/upstreams\.json'\s*\)/.test(src),
        'filter.js 必须 require(./upstreams.json) 作为上游清单的唯一真源'
    );

    // ② filter.js 必须检查 publicPublish（与 upstream-sync.js 同一闸门）
    assert.ok(
        src.includes('publicPublish'),
        'filter.js 必须检查 publicPublish，否则无 LICENSE 的上游可从旧路径进入成品'
    );

    // ③ 不得再出现任何硬编码的上游仓库 URL（tickmao / aoaostar / jiwangyihao / shidahuilang）
    const hardcodedRepoUrls = src.match(
        /https?:\/\/[^\s'"]*(?:tickmao|aoaostar|jiwangyihao|shidahuilang)[^\s'"]*/g
    );
    assert.strictEqual(
        hardcodedRepoUrls, null,
        'filter.js 里不得出现硬编码上游仓库 URL，实际发现: ' + JSON.stringify(hardcodedRepoUrls)
    );
});

// 同一上游的所有入口必须被同一闸门覆盖：此前 aoaostar 在 filter.js 用 master 分支、
// 在 upstreams.json 用 release 分支，两边不一致会导致策略接进来也漏掉一个入口。
test('upstreams.json 覆盖同一上游的所有已知入口分支', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'upstreams.json'), 'utf8'));
    const aoaostar = cfg.find(u => u.id === 'aoaostar');
    assert.ok(aoaostar, 'aoaostar 上游应登记在 upstreams.json');
    const joined = aoaostar.urls.join(' ');
    assert.ok(/\/release\/sources\//.test(joined), 'aoaostar 应覆盖 release 分支入口');
    assert.ok(/\/master\/sources\//.test(joined), 'aoaostar 应覆盖 master 分支入口（历史 filter.js 曾用它）');
});

test('上游同步结论：流程成功 ≠ 质量成功（outcome 语义）', () => {
    assert.strictEqual(US.summarizeOutcome([], 0), 'empty-config', '空配置');
    assert.strictEqual(US.summarizeOutcome([{ outcome: 'updated' }, { outcome: 'no-new' }], 3), 'updated', '有准入且无失败');
    assert.strictEqual(US.summarizeOutcome([{ outcome: 'updated' }, { outcome: 'failed' }], 3), 'partial-failed', '有准入但有上游失败');
    assert.strictEqual(US.summarizeOutcome([{ outcome: 'failed' }, { outcome: 'failed' }], 0), 'all-failed', '全部上游失败');
    assert.strictEqual(US.summarizeOutcome([{ outcome: 'no-new' }, { outcome: 'not-modified' }], 0), 'no-change', '没崩但零产出');
    assert.strictEqual(US.summarizeOutcome([{ outcome: 'no-new' }, { outcome: 'failed' }], 0), 'no-change', '部分失败且零产出');
});

// ============================================================
// 隔离池（quarantine.js）阈值语义
// 背景：阈值曾把「历史名单 + 本轮新增」与总量比，历史累积到 237 后，
// 第 63 轮仅新增 23 个就 260/719 > 30% 被误拦，整条流水线红灯。
// 语义固定为：只看本轮新增占比；历史规模只观察；成品下限由 MIN_KEEP 保底。
// ============================================================
function runQuarantineIn(opts, dir) {
    const o = opts || {};
    const tmp = dir || makeTempDir();
    fs.copyFileSync(path.join(REPO, 'quarantine.js'), path.join(tmp, 'quarantine.js'));
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    fs.mkdirSync(path.join(tmp, 'health'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'legado.json'), typeof o.legado === 'string' ? o.legado : JSON.stringify(o.legado || []));
    fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'),
        o.healthRaw !== undefined ? o.healthRaw : JSON.stringify({ sources: {} }));
    if (o.quarantine !== null && o.quarantine !== undefined) {
        fs.writeFileSync(path.join(tmp, 'quarantine.json'),
            typeof o.quarantine === 'string' ? o.quarantine : JSON.stringify(o.quarantine));
    }
    const r = spawnSync(process.execPath, ['quarantine.js'], { cwd: tmp, encoding: 'utf8' });
    const readOrNull = f => { try { return JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8')); } catch { return null; } };
    const res = {
        status: r.status, stdout: r.stdout || '', stderr: r.stderr || '',
        out: readOrNull('legado.json'), q: readOrNull('quarantine.json'), tmp,
    };
    if (!dir) cleanupDir(tmp);
    return res;
}

function stageQuarantine(legado, quarantine, health) {
    return runQuarantineIn({ legado, quarantine, healthRaw: JSON.stringify({ sources: health || {} }) });
}

test('隔离池：历史 237 条 + 本轮新增 23 条（总量 719）不应被误拦', () => {
    const legado = [];
    for (let i = 0; i < 719; i++) {
        legado.push({ bookSourceName: 'S' + i, bookSourceUrl: 'https://s' + i + '.example.com', weight: i < 23 ? 5 : 300 });
    }
    const quarantine = [];
    for (let i = 0; i < 237; i++) quarantine.push({ url: 'https://q' + i + '.example.com', name: 'Q' + i, reason: 'stable-dead', since: 1 });
    const r = stageQuarantine(legado, quarantine);
    assert.strictEqual(r.status, 0, '历史名单累积不应阻断发布: ' + r.stderr);
    assert.strictEqual(r.out.length, 696, '23 个本轮死亡源应被移出成品，实际: ' + r.out.length);
    assert.strictEqual(r.q.length, 260, '名单应为 237+23，实际: ' + r.q.length);
});

test('隔离池：本轮新增 250 条（总量 719，34.8%）仍必须拒绝执行', () => {
    const legado = [];
    for (let i = 0; i < 719; i++) {
        legado.push({ bookSourceName: 'S' + i, bookSourceUrl: 'https://s' + i + '.example.com', weight: i < 250 ? 5 : 300 });
    }
    const r = stageQuarantine(legado, []);
    assert.strictEqual(r.status, 1, '单轮批量判死应阻断');
    assert.match(r.stderr, /本轮新增隔离 250/, '错误信息应说明本轮新增数量，实际: ' + r.stderr);
    assert.strictEqual(r.out.length, 719, '拒绝时不得改动成品');
});

// 2026-11 语义变更：解除依据从「health/source_health.json 的 content===true」
// 改为「quarantine-release.json（低权限 job 真实复测产出）」。
//
// 原因：原依据是死代码。health[k] 要求 k 出现在 health/source_health.json 的
// sources 里，而 health.js 只测 legado.json 内的源（health.js:142），carried 也
// 只沿用 inLib 内的源（health.js:126-128）；隔离源恰恰已被踢出 legado.json 且被
// filter.js 每轮拦回流 ⇒ health[k] 恒 undefined ⇒ 解除分支永不触发。
// 实测 main 上 releasedThisRound 恒为 []，名单累积 303 条只进不出。
//
// 故本组测试断言：health 证明复活不再能解除（旧接口已废弃），
// 只有 quarantine-release.json 里的 URL 才解除，且仍受 30% 上限约束。
test('隔离池：health 报告 content===true 不再解除隔离（旧接口已废弃）', () => {
    const legado = [];
    for (let i = 0; i < 120; i++) legado.push({ bookSourceName: 'A' + i, bookSourceUrl: 'https://a' + i + '.example.com', weight: 300 });
    const quarantine = [
        { url: 'https://alive.example.com', name: '健康说复活', reason: 'stable-dead', since: 1 },
        { url: 'https://stilldead.example.com', name: '仍死', reason: 'stable-dead', since: 1 },
    ];
    const tmp = makeTempDir();
    fs.copyFileSync(path.join(REPO, 'quarantine.js'), path.join(tmp, 'quarantine.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    fs.mkdirSync(path.join(tmp, 'health'));
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado));
    fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'),
        JSON.stringify({ sources: { 'https://alive.example.com': { content: true } } }));
    fs.writeFileSync(path.join(tmp, 'quarantine.json'), JSON.stringify(quarantine));
    const r = spawnSync(process.execPath, ['quarantine.js'], { cwd: tmp, encoding: 'utf8' });
    const q = JSON.parse(fs.readFileSync(path.join(tmp, 'quarantine.json'), 'utf8'));
    cleanupDir(tmp);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(q.map(x => x.name), ['健康说复活', '仍死'],
        'health 不再具备解除权（它测不到隔离源），两条都应保留');
    assert.ok(/无隔离池复测报告，跳过解除/.test(r.stdout),
        '应明确提示未读到复测报告: ' + r.stdout);
});

test('隔离池：quarantine-release.json 复测通过 → 解除隔离', () => {
    const legado = [];
    for (let i = 0; i < 120; i++) legado.push({ bookSourceName: 'A' + i, bookSourceUrl: 'https://a' + i + '.example.com', weight: 300 });
    const quarantine = [
        { url: 'https://alive.example.com', name: '复测复活', reason: 'stable-dead', since: 1 },
        { url: 'https://stilldead.example.com', name: '仍死', reason: 'stable-dead', since: 1 },
    ];
    const tmp = makeTempDir();
    fs.copyFileSync(path.join(REPO, 'quarantine.js'), path.join(tmp, 'quarantine.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    fs.mkdirSync(path.join(tmp, 'health'));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado));
    fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'), JSON.stringify({ sources: {} }));
    fs.writeFileSync(path.join(tmp, 'quarantine.json'), JSON.stringify(quarantine));
    // 复测报告：只把 alive 报为通过；同时混入一个名单外的陌生 URL，必须被忽略
    fs.writeFileSync(path.join(tmp, 'reports', 'quarantine-release.json'), JSON.stringify({
        generatedAt: Date.now(),
        release: ['https://alive.example.com', 'https://not-in-list.example.com/evil'],
    }));
    const r = spawnSync(process.execPath, ['quarantine.js'], { cwd: tmp, encoding: 'utf8' });
    const q = JSON.parse(fs.readFileSync(path.join(tmp, 'quarantine.json'), 'utf8'));
    cleanupDir(tmp);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(q.map(x => x.name), ['仍死'],
        '只解除复测通过的源，且陌生 URL 不得凭空进入名单');
    assert.ok(/已恢复并解除隔离/.test(r.stdout), '应输出解除日志: ' + r.stdout);
});

test('隔离池：复测报告超过名单 30% → 按上限截断（防批量放生）', () => {
    const legado = [];
    for (let i = 0; i < 120; i++) legado.push({ bookSourceName: 'A' + i, bookSourceUrl: 'https://a' + i + '.example.com', weight: 300 });
    // 名单仅 2 条，30% → 向上取整为 1，报告却报 3 条通过
    const quarantine = [
        { url: 'https://q1.example.com', name: 'Q1', reason: 'stable-dead', since: 1 },
        { url: 'https://q2.example.com', name: 'Q2', reason: 'stable-dead', since: 1 },
    ];
    const tmp = makeTempDir();
    fs.copyFileSync(path.join(REPO, 'quarantine.js'), path.join(tmp, 'quarantine.js'));
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(tmp, 'src', 'source-id.js'));
    fs.mkdirSync(path.join(tmp, 'health'));
    fs.mkdirSync(path.join(tmp, 'reports'));
    fs.writeFileSync(path.join(tmp, 'legado.json'), JSON.stringify(legado));
    fs.writeFileSync(path.join(tmp, 'health', 'source_health.json'), JSON.stringify({ sources: {} }));
    fs.writeFileSync(path.join(tmp, 'quarantine.json'), JSON.stringify(quarantine));
    fs.writeFileSync(path.join(tmp, 'reports', 'quarantine-release.json'), JSON.stringify({
        generatedAt: Date.now(),
        release: ['https://q1.example.com', 'https://q2.example.com', 'https://q3.example.com'],
    }));
    const r = spawnSync(process.execPath, ['quarantine.js'], { cwd: tmp, encoding: 'utf8' });
    const q = JSON.parse(fs.readFileSync(path.join(tmp, 'quarantine.json'), 'utf8'));
    cleanupDir(tmp);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(q.length, 1, '2 条名单的 30% = 1，只应解除 1 条');
    assert.ok(/按上限截断/.test(r.stdout), '应提示已截断: ' + r.stdout);
});

test('隔离池：健康报告损坏 → 只收不放，且不阻断发布', () => {
    const legado = [];
    for (let i = 0; i < 120; i++) legado.push({ bookSourceName: 'S' + i, bookSourceUrl: 'https://s' + i + '.example.com', weight: i < 3 ? 5 : 300 });
    const quarantine = [{ url: 'https://q1.example.com', name: '历史项', reason: 'stable-dead', since: 1 }];
    const r = runQuarantineIn({ legado, quarantine, healthRaw: '{这不是合法 JSON' });
    assert.strictEqual(r.status, 0, '健康报告损坏不应阻断隔离（只做收回）: ' + r.stderr);
    assert.strictEqual(r.q.length, 4, '历史 1 + 本轮 3，且历史项不得被解除，实际: ' + r.q.length);
    assert.ok(r.stdout.includes('健康报告不可读'), '应明确提示未做解除: ' + r.stdout);
});

test('隔离池：名单损坏 → fail-closed 拒绝执行', () => {
    const legado = [{ bookSourceName: 'A', bookSourceUrl: 'https://a.example.com', weight: 300 }];
    const r = runQuarantineIn({ legado, quarantine: '[{坏掉的名单' });
    assert.strictEqual(r.status, 1, '名单损坏必须拒绝，不能静默覆盖');
    assert.match(r.stderr, /quarantine\.json 解析失败/, '错误信息应指向名单文件');
});

test('隔离池：重复执行幂等（第二次不重复计数、不重复删除）', () => {
    const legado = [];
    for (let i = 0; i < 120; i++) legado.push({ bookSourceName: 'S' + i, bookSourceUrl: 'https://s' + i + '.example.com', weight: i < 3 ? 5 : 300 });
    const dir = makeTempDir();
    const a = runQuarantineIn({ legado, quarantine: [] }, dir);
    assert.strictEqual(a.status, 0, a.stderr);
    assert.strictEqual(a.q.length, 3, '首次应收 3 个');
    const b = runQuarantineIn({ legado: a.out, quarantine: a.q }, dir);
    cleanupDir(dir);
    assert.strictEqual(b.status, 0, b.stderr);
    assert.strictEqual(b.q.length, 3, '第二次名单不应增长，实际: ' + b.q.length);
    assert.strictEqual(b.out.length, a.out.length, '第二次成品不应再减少');
});

// ============================================================
// 17. P0：成品字段白名单（只下发官方 BookSource 认识的字段）
// ============================================================
console.log('\n=== 17. 成品字段白名单 ===');
const { sanitizeSource, OFFICIAL_FIELDS, REPO_FIELDS } = require(path.join(REPO, 'score.js'));

test('白名单固定 33 个官方字段（与 LegadoTeam/legado BookSource.kt 对齐）', () => {
    assert.strictEqual(OFFICIAL_FIELDS.length, 33, '官方 BookSource 共 33 个字段，实际: ' + OFFICIAL_FIELDS.length);
    for (const k of ['ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent', 'mainJs', 'header', 'jsLib', 'enabledCookieJar', 'concurrentRate', 'loginUrl', 'loginUi']) {
        assert.ok(OFFICIAL_FIELDS.includes(k), '白名单应包含官方字段 ' + k);
    }
});

test('sanitizeSource 裁掉上游私有元数据', () => {
    const src = {
        bookSourceUrl: 'https://a.example.com',
        bookSourceName: 'A',
        ruleSearch: { bookList: '.x' },
        weight: 300,
        // 上游 shidahuilang / tickmao 塞进来的元数据
        _validation_status: 'valid',
        _response_time: 1200,
        normalizedName: 'a',
        originalName: 'A',
        selectionScore: 9,
        searchRule: { bookList: '.y' },   // 和官方 ruleSearch 长得像，必须裁掉
        tocRule: '.z',                    // 和官方 ruleToc 长得像，必须裁掉
        enabledReview: true,
    };
    const out = sanitizeSource(src);
    assert.deepStrictEqual(Object.keys(out).sort(),
        ['bookSourceName', 'bookSourceUrl', 'ruleSearch', 'weight'],
        '只应保留白名单字段，实际: ' + Object.keys(out).sort().join(','));
    assert.ok(!('_validation_status' in out), '_validation_status 属于上游元数据');
    assert.ok(!('searchRule' in out), 'searchRule 是上游拼写，官方叫 ruleSearch');
});

test('sanitizeSource 保留本仓库自用的 lastUsableCheck', () => {
    assert.ok(REPO_FIELDS.includes('lastUsableCheck'), 'filter.js 的老化复测依赖该字段');
    const out = sanitizeSource({ bookSourceUrl: 'https://a.example.com', lastUsableCheck: 123 });
    assert.strictEqual(out.lastUsableCheck, 123, '不能被裁掉，否则老化复测会反复重测');
});

test('sanitizeSource 不补默认值（空对象进 → 空对象出）', () => {
    assert.deepStrictEqual(sanitizeSource({}), {}, '不应凭空补官方默认值');
    assert.deepStrictEqual(sanitizeSource(null), {}, 'null 应安全返回空对象');
});

// ============================================================
// 18. 对齐官方校验：checkKeyWord / 发现页入口 / CI 分组标签
// ============================================================
console.log('\n=== 18. 对齐官方校验（关键词 / 发现页 / CI 标签） ===');
const AT = require(path.join(REPO, 'aging-test.js'));
const S2 = require(path.join(REPO, 'score.js'));

test('checkKeyWordOf 采用官方采纳条件（不含 http / :: / ++ / --）', () => {
    assert.strictEqual(AT.checkKeyWordOf({ ruleSearch: { checkKeyWord: '我的模拟长生路' } }), '我的模拟长生路');
    assert.strictEqual(AT.checkKeyWordOf({ ruleSearch: { checkKeyWord: '  ' } }), null, '空串不采纳');
    assert.strictEqual(AT.checkKeyWordOf({ ruleSearch: { checkKeyWord: 'http://x' } }), null, '含 http 不采纳');
    assert.strictEqual(AT.checkKeyWordOf({ ruleSearch: { checkKeyWord: 'a::b' } }), null, '含 :: 不采纳');
    assert.strictEqual(AT.checkKeyWordOf({ ruleSearch: { checkKeyWord: '@js:xx' } }), '@js:xx', 'js 前缀不在官方排除列表里');
    assert.strictEqual(AT.checkKeyWordOf({ ruleSearch: {} }), null);
    assert.strictEqual(AT.checkKeyWordOf(null), null);
});

test('exploreKinds 兼容官方三种形态（文本 / JSON / js）', () => {
    // ① 官方文本格式：分类名::url模板，行间用换行或 &&（实测绝大多数源用这个）
    assert.deepStrictEqual(
        AT.exploreKinds('玄幻::/sort/1_{{page}}/\n都市::/sort/2_{{page}}/'),
        ['/sort/1_{{page}}/', '/sort/2_{{page}}/']);
    assert.deepStrictEqual(AT.exploreKinds('A::/a&&B::/b'), ['/a', '/b']);
    // ② JSON 数组形态
    assert.deepStrictEqual(
        AT.exploreKinds('[{"title":"X","url":"https://a.com/x"},{"title":"Y","url":"https://a.com/y"}]'),
        ['https://a.com/x', 'https://a.com/y']);
    assert.deepStrictEqual(
        AT.exploreKinds('[{"title":"按钮","type":"text","url":"x"}]'), [],
        'type 不是 url 的是按钮/开关，不该拿去请求');
    // ③ 脚本生成 → 静态解析不了，返回空
    assert.deepStrictEqual(AT.exploreKinds('@js:s=[];push=(t,u)=>{}'), []);
    assert.deepStrictEqual(AT.exploreKinds('<js>var a=1</js>'), []);
    assert.deepStrictEqual(AT.exploreKinds(''), []);
    assert.deepStrictEqual(AT.exploreKinds(null), []);
});

test('发现页判定区分「确定失效」与「测不了」（后者不打 CI-发现失效）', () => {
    const code = fs.readFileSync(path.join(REPO, 'health.js'), 'utf8');
    assert.ok(code.includes('const definite = /^(无发现入口|exploreRule为空|发现页404'),
        '应有一份「确定失效」白名单正则');
    assert.ok(code.includes('explore = definite ? false : null'),
        '确定失效→false，测不了→null（js 生成/网络抖动/选择器超出能力）');
});

test('stripCIGroups 只剥 CI- 前缀与上游脏分组，用户自己的分组原样保留', () => {
    // 用户自定义的普通分组必须原样保留
    assert.strictEqual(S2.stripCIGroups('备用, 精品 ,CI-发现失效'), '备用,精品');
    assert.strictEqual(S2.stripCIGroups('CI-搜索失效'), '');
    assert.strictEqual(S2.stripCIGroups(undefined), '');

    // 上游脏分组名：实测成品里 173 个源的分组是 "6666666666666666"，
    // 来自上游某次批量导出的中间产物，对 App 里的分组筛选没有任何价值。
    assert.strictEqual(S2.stripCIGroups('6666666666666666,CI-正文失效'), '');
    assert.strictEqual(S2.stripCIGroups('6666666666666666'), '');
    assert.strictEqual(S2.stripCIGroups('aaaaaaaa,备用'), '备用', '单字符重复 8 次以上视为脏名');
    assert.strictEqual(S2.stripCIGroups('1234567890'), '', '纯数字且长度 >=6 视为脏名');

    // 不能误伤：这些必须保留
    assert.strictEqual(S2.stripCIGroups('0206'), '0206', '4 位批次号保留（可能是用户有意分组）');
    assert.strictEqual(S2.stripCIGroups('0905校验'), '0905校验', '带文字的批次号保留');
    assert.strictEqual(S2.stripCIGroups('星辰整理5.0'), '星辰整理5.0');
    assert.strictEqual(S2.stripCIGroups('小说 书源'), '小说 书源');
});

test('isJunkGroupName 的判定边界', () => {
    assert.strictEqual(S2.isJunkGroupName('6666666666666666'), true);
    assert.strictEqual(S2.isJunkGroupName('aaaaaaa'), false, '7 个 a 不够 8，保留');
    assert.strictEqual(S2.isJunkGroupName('aaaaaaaa'), true, '正好 8 个命中');
    assert.strictEqual(S2.isJunkGroupName('12345'), false, '5 位数字保留');
    assert.strictEqual(S2.isJunkGroupName('123456'), true, '6 位数字命中');
    assert.strictEqual(S2.isJunkGroupName(''), false);
    assert.strictEqual(S2.isJunkGroupName('备用'), false);
});

test('ciTagsOf：不可测（health=null）不打标，只有真失败才打', () => {
    // 不可测：content 也是 false，但这是「不知道」不是「坏了」
    assert.deepStrictEqual(S2.ciTagsOf({ health: null, content: false, note: '搜索HTTP 403' }), [],
        'health=null 一律不打标，否则 578 个不可测源会被集体误标');
    assert.deepStrictEqual(S2.ciTagsOf({ health: 40, content: false, note: '搜索HTTP 403' }), ['CI-搜索失效']);
    assert.deepStrictEqual(S2.ciTagsOf({ health: 40, content: false, note: '目录为空' }), ['CI-目录失效']);
    assert.deepStrictEqual(S2.ciTagsOf({ health: 40, content: false, note: '正文不足200字（实得0）' }), ['CI-正文失效']);
    assert.deepStrictEqual(S2.ciTagsOf({ health: 40, content: false, note: '书籍页404' }), ['CI-搜索失效']);
    assert.deepStrictEqual(S2.ciTagsOf({ health: 100, content: true, explore: false }), ['CI-发现失效']);
    assert.deepStrictEqual(S2.ciTagsOf({ health: 100, content: true, explore: true }), []);
});

test('score.js 打标前会先剥旧标签（幂等，不累积）', () => {
    const code = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    assert.ok(code.includes('const baseGroup = stripCIGroups(s.bookSourceGroup)'),
        '应先剥掉上一轮的 CI- 标签');
    assert.ok(code.includes("[baseGroup].concat(tags)"), '再把本轮标签拼回去');
});

test('发现页只对「三关全过且配了 exploreUrl」的源实测（不浪费预算）', () => {
    const code = fs.readFileSync(path.join(REPO, 'health.js'), 'utf8');
    assert.ok(code.includes('if (r.usable === true && s.exploreUrl)'),
        '应同时判断 usable===true 与 s.exploreUrl');
    assert.ok(code.includes('const { checkSource, checkExplore }'),
        'health.js 应引入 checkExplore');
});

// ============================================================
// 19. 回归评审点名的边界：先算后写 / weight 语义 / 发现页四态
// ============================================================
console.log('\n=== 19. 评审边界（先算后写 / weight 语义 / 发现页四态） ===');

function stageQuarantineRaw(legado, quarantine) {
    const dir = makeTempDir();
    fs.copyFileSync(path.join(REPO, 'quarantine.js'), path.join(dir, 'quarantine.js'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.copyFileSync(path.join(REPO, 'src', 'source-id.js'), path.join(dir, 'src', 'source-id.js'));
    fs.mkdirSync(path.join(dir, 'health'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'legado.json'), JSON.stringify(legado));
    fs.writeFileSync(path.join(dir, 'health', 'source_health.json'), JSON.stringify({ sources: {} }));
    fs.writeFileSync(path.join(dir, 'quarantine.json'), JSON.stringify(quarantine || []));
    return dir;
}

test('隔离池：拒绝发布（成品 <100）时必须一个字节都没写盘', () => {
    // 造 120 个源，其中 110 个已经在既有隔离名单里 → 本轮新增隔离 0（避开 30% 比例闸门），
    // 但成品只剩 10 个 < MIN_KEEP(100) → 必须走到数量闸门
    const legado = [];
    const quarantine = [];
    for (let i = 0; i < 120; i++) {
        const url = 'https://s' + i + '.example.com';
        legado.push({ bookSourceName: 'S' + i, bookSourceUrl: url, weight: 300 });
        if (i < 110) quarantine.push({ url, name: 'S' + i, reason: 'stable-dead', since: 1 });
    }
    const dir = stageQuarantineRaw(legado, quarantine);
    const crypto = require('crypto');
    const hashOf = (f) => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex');
    const hLegado = hashOf('legado.json');
    const hQ = hashOf('quarantine.json');

    const r = spawnSync(process.execPath, ['quarantine.js'], { cwd: dir, encoding: 'utf8' });

    assert.strictEqual(r.status, 1, '成品 <100 应拒绝，实际 status=' + r.status);
    assert.match(r.stderr, /未改动任何文件/, '错误信息应声明未改动文件，实际: ' + r.stderr.slice(0, 120));
    assert.strictEqual(hashOf('legado.json'), hLegado, 'legado.json 必须保持原样（先算后写）');
    assert.strictEqual(hashOf('quarantine.json'), hQ, 'quarantine.json 必须保持原样');
    assert.ok(!fs.existsSync(path.join(dir, 'reports', 'quarantine.json')),
        '拒绝时不应留下 reports/quarantine.json');
    cleanupDir(dir);
});

test('score.js 不再宣称 weight 影响搜索排序（已按官方源码更正）', () => {
    const code = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    assert.ok(!code.includes('手机端搜索结果优质源自动排前'),
        '该说法与官方源码不符：weight 只用于书源管理界面排序');
    assert.ok(code.includes('SearchScope.kt:141'), '注释应给出官方源码出处');
    assert.ok(code.includes('SourceConfig.getSourceScore'), '应说明换源排序用的是 App 端运行时评分');
});

test('README 记录了 weight 的真实语义并留了更正记录', () => {
    const md = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
    assert.ok(md.includes('weight 到底影响什么'), '应有专门小节');
    assert.ok(md.includes('SearchScope.kt:141'), '应引用官方源码行号');
    assert.ok(md.includes('历史更正'), '应保留一条更正记录');
    assert.ok(!md.includes('让已验证的优质源优先'), '旧的模糊说法应被替换');
});

test('health.js 的发现页统计是四态互斥（可用/失效/测不了/未配置）', () => {
    const code = fs.readFileSync(path.join(REPO, 'health.js'), 'utf8');
    for (const k of ['exploreOk', 'exploreBad', 'exploreUnknown', 'exploreAbsent']) {
        assert.ok(code.includes(k + ':'), 'summary 应包含 ' + k);
    }
    assert.ok(code.includes('四态互斥'), '注释应声明四态互斥');
});

// ============================================================
// 20. 选择器引擎扩能（对齐 legado 新写法，空结果不回判死源）
// ============================================================
console.log('\n=== 20. 选择器引擎扩能 ===');

const SEL_HTML = `
<div class="searchresult"><div class="bk"><a href="/b/1">书一</a></div><div class="bk"><a href="/b/2">书二</a></div></div>
<div class="panel-body"><ul><li><a href="/c/1">c1</a></li><li><a href="/c/2">c2</a></li></ul></div>
<div class="panel-body"><ul><li><a href="/c/3">c3</a></li></ul></div>
<div class="panel-body"><ul><li><a href="/c/4">c4</a></li></ul></div>
<div id="content" class="showtxt">正文内容在这里</div>
<div class="pt-card pt-card-2"><li>tag多词</li></div>
<div class="p2"><li>p0</li></div><div class="p2"><li>p1</li></div><div class="p2"><li>p2</li></div><div class="p2"><li>p3</li></div>
`;
const sel = (rule) => AT.selectAll(SEL_HTML, rule);

test('选择器：> 子代写法（按后代处理）', () => {
    const r = sel('.panel-body > ul > li');
    assert.ok(r && r.items.length === 4, '应取到 4 个 li，实际 ' + (r && r.items.length));
});

test('选择器：.class.N 点索引（含负数）', () => {
    const r = sel('.panel-body.2@li@a');
    assert.ok(r && r.items.length === 1 && r.items[0].includes('/c/4'), '第 3 个 panel-body 的 a，实际 ' + JSON.stringify(r && r.items));
});

test('选择器：[class="x"] 属性选择器', () => {
    const r = sel('[class="searchresult"]');
    assert.ok(r && r.items.length === 1, '应命中 1 个');
});

test('选择器：tag#id.class（如 div#content.showtxt）', () => {
    const r = sel('div#content.showtxt');
    assert.ok(r && r.items.length === 1 && r.items[0].includes('正文内容'), '实际 ' + JSON.stringify(r && r.items));
});

test('选择器：class.a b 多词类名', () => {
    const r = sel('class.pt-card pt-card-2@li');
    assert.ok(r && r.items.length === 1, '应命中 class 同时含两个词的元素');
});

test('选择器：!0:1:2 多索引排除', () => {
    const r = sel('.p2!0:1:2@li');
    assert.ok(r && r.items.length === 1 && r.items[0].includes('p3'), '排除前 3 个后只剩 p3，实际 ' + JSON.stringify(r && r.items));
});

test('选择器：@css: 前缀走同一套引擎', () => {
    const r = sel('@css:.bk a');
    assert.ok(r && r.items.length === 2, '应取到 2 个 a');
});

test('安全阀：用了新写法但取不到元素 → 返回 null（不可测），而不是空数组（会被判死源）', () => {
    assert.strictEqual(sel('@css:.definitely-not-exist a'), null, '@css: 取不到应 null');
    assert.strictEqual(sel('.panel-body > ul > li.zzz-not-exist'), null, '> 写法取不到应 null');
    assert.strictEqual(sel('div#no-such-id.zzz'), null, 'idclass 取不到应 null');
});

test('回归：老写法行为不变（.class 取不到仍是空数组）', () => {
    const r = sel('.nonexist-xyz@li');
    assert.ok(r && r.items.length === 0, '旧写法保持「空数组」语义，不被安全阀改写');
});

// ============================================================
// 22. 第②关（目录）必须与第③关（正文）一样支持换书重试
// ============================================================
console.log('\n=== 22. 第②关换书重试（目录关与正文关口径对齐） ===');

test('第②关在目录为空时会换书重试，而不是直接判死', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    const a = code.indexOf('// 第②关：目录 ≥1 章');
    const b = code.indexOf('// 第②关补充：分页链接轻量验证');
    assert.ok(a >= 0 && b > a, '应能定位到第②关代码块');
    const tocBlock = code.slice(a, b);
    assert.ok(/for \(const alt of bookCandidates\.slice\(1\)\)/.test(tocBlock),
        '目录关必须遍历候选书换书重试（与正文关同形）');
    assert.ok(/换书后通过/.test(tocBlock), '换书通过应有明确 reason 文案');
});

test('第②关换书后仍失败 → skip（不判死），不是 usable=false', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    const a = code.indexOf('// 第②关：目录 ≥1 章');
    const b = code.indexOf('// 第②关补充：分页链接轻量验证');
    const tocBlock = code.slice(a, b);
    assert.ok(/triedToc\.length/.test(tocBlock), '应记录换书尝试');
    assert.ok(/res\.usable = 'skip'/.test(tocBlock),
        '连换多本都目录为空时保持 skip（规则超纲或站点抖动都可能，不能判死）');
});

// ============================================================
// 23. 选择器引擎能力（2026-10-31 扩能回归）
// ============================================================
// 背景：694 个源里 534 个（76.9%）被判 untestable，其中最大几块是
// 「引擎不认识这种写法」（bookList 94 / chapterList 38 / content 14）。
// 这一节把新支持的写法逐个钉住，防止以后重构时又退回「不可测」。
console.log('\n=== 23. 选择器引擎能力（JSONPath / 伪类 / XPath / 并集） ===');

const at = require(path.join(REPO, 'aging-test.js'));
const E = at.selectAll;

test('JSONPath 递归下降 $..key[*]（实测 13 个源用这个取书列表）', () => {
    const body = JSON.stringify({ result: { books: [{ n: 'x' }, { n: 'y' }] } });
    const r = E(body, '$..books[*]');
    assert.ok(r && r.items.length === 2, '$..books[*] 应取到 2 条');
});

test('JSONPath $.[*] / $[*] 两种去点号写法', () => {
    const body = JSON.stringify([{ a: 1 }, { b: 2 }]);
    for (const rule of ['$.[*]', '$[*]']) {
        const r = E(body, rule);
        assert.ok(r && r.items.length === 2, rule + ' 应取到 2 条');
    }
});

test('JSONPath @JSON: 前缀（大小写不敏感）', () => {
    const body = JSON.stringify({ data: { content: [{ x: 1 }, { x: 2 }] } });
    const r = E(body, '@JSON:$.data.content[*]');
    assert.ok(r && r.items.length === 2, '@JSON: 前缀应被识别为 JSONPath');
});

test('JSONPath 多索引 [0,1]', () => {
    const body = JSON.stringify({ Novels: [{ n: 1 }, { n: 2 }, { n: 3 }] });
    const r = E(body, '$.Novels[0,1]');
    assert.ok(r && r.items.length === 2, '[0,1] 应取前两条');
});

test('JSONPath 过滤 [?( @.field )]（只支持字段存在形态）', () => {
    const body = JSON.stringify({ list: [{ novelName: 'a' }, { other: 1 }] });
    const r = E(body, '$.*[?(@.novelName)]');
    assert.ok(r && r.items.length === 1, '应只留含 novelName 的那条');
});

test('伪类 :lt / :gt / :eq（实测 tbody tr:lt(5)）', () => {
    const html = '<tbody>' + Array.from({ length: 6 }, (_, i) => `<tr><td>${i}</td></tr>`).join('') + '</tbody>';
    assert.ok(E(html, 'tbody tr:lt(5)').items.length === 5, ':lt(5) 应取前 5');
    assert.ok(E(html, 'tr:gt(3)').items.length === 2, ':gt(3) 应取第 4 条起');
    assert.ok(E(html, 'tr:eq(2)').items.length === 1, ':eq(2) 应只取第 3 条');
});

test('伪类 :nth-child / :first-child / :last-child', () => {
    const html = '<div>' + Array.from({ length: 6 }, (_, i) => `<i>${i}</i>`).join('') + '</div>';
    assert.ok(E(html, 'i:nth-child(2)').items.length === 1, ':nth-child(2) 取第 2 个');
    assert.ok(E(html, 'i:nth-child(n+3)').items.length === 4, ':nth-child(n+3) 从第 3 个起');
    assert.ok(E(html, 'i:first-child').items.length === 1, ':first-child');
    assert.ok(E(html, 'i:last-child').items.length === 1, ':last-child');
});

test('区间切片 [a:b]（实测 class.common-bookele[0:4]）', () => {
    const html = '<div class="common-bookele"></div>'.repeat(6);
    assert.ok(E(html, 'class.common-bookele[0:4]').items.length === 4, '[0:4] 应取 4 条');
    assert.ok(E(html, 'class.common-bookele[0:-1]').items.length === 5, '[0:-1] 应去掉最后一条');
});

test('XPath 多级路径 //a/b/c 与双谓词', () => {
    const html = '<div class="tb_con"><table><tr><td><a href="/a">A</a></td></tr><tr><td><a href="/b">B</a></td></tr></table></div>'
        + '<div class="tb_con"><table><tr><td><a href="/c">C</a></td></tr></table></div>';
    assert.ok(E(html, "//div[@class='tb_con']/table/tr").items.length === 3, '多级路径');
    assert.ok(E(html, '//div[@class="tb_con"][position()>1]//tr').items.length === 1, '双谓词 + position()>1');
    const hrefs = E(html, "//div[@class='tb_con']/table/tr/td/a@href");
    assert.deepEqual(hrefs.items, ['/a', '/b', '/c'], 'XPath 取 @attr 应逐条返回');
});

test('逗号并集 .a,.b > li > a（Jsoup 并集语义，不是备选链）', () => {
    const html = '<div class="volume_tit">卷名</div>'
        + '<ul class="mulu_list"><li><a href="/1">一</a></li><li><a href="/2">二</a></li></ul>';
    const r = E(html, '.volume_tit,.mulu_list > li > a');
    assert.ok(r && r.items.length === 3, '并集应合并两边结果（1 + 2 = 3）');
});

test('排除后缀 !N 在多段规则里生效（class.left@li!-1）', () => {
    const html = '<div class="left"><ul><li>1</li><li>2</li><li>3</li></ul></div>';
    const r = E(html, 'class.left@li!-1');
    assert.ok(r && r.items.length === 2, 'class.left@li!-1 应取 3 条再排除最后一条 = 2');
});

test('扩能后旧写法不受影响（.class / id. / tag. / tag.class）', () => {
    const html = '<div class="bk"><span>t</span></div>';
    assert.ok(E(html, '.bk').items.length === 1, '.class');
    assert.ok(E(html, 'class.bk').items.length === 1, 'class.');
    assert.ok(E(html, 'tag.span').items.length === 1, 'tag.');
    assert.ok(E(html, 'div.bk').items.length === 1, 'tag.class');
});

// ============================================================
// 24. IP 受限 / 后段受限 两个新档位
// ============================================================
console.log('\n=== 24. IP受限 / 后段受限 权重档位 ===');

test('doSearch 把 401/403/429/503 标成 ipBlocked（而不是笼统 untestable）', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    assert.ok(/sp\.status === 403/.test(code), '应显式处理 403');
    assert.ok(/ipBlocked: true/.test(code), '应返回 ipBlocked 标记');
});

test('ipBlocked 必须从 doSearch 一路传到 checkSource 的返回值', () => {
    // run 72 实测踩到的坑：doSearch 返回了 ipBlocked，
    // 但 checkSource 的 `if (r1.skip) { res.reason = r1.skip; return res; }`
    // 只复制了 reason，把 ipBlocked 丢了 —— 于是 94 个源 note 显示「IP受限」
    // 而 health 报告里 ipBlocked 全是 0，分档权重完全没生效。
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    const skipLines = [...code.matchAll(/if \(r1\.skip\) \{[^}]*\}/g)].map((m) => m[0]);
    assert.ok(skipLines.length >= 3, '应有 3 处 r1.skip 分支（三关键词重试）');
    for (const line of skipLines) {
        assert.ok(/res\.ipBlocked = true/.test(line),
            '每处 skip 分支都必须透传 ipBlocked，少一处就会有源漏掉分档：' + line.slice(0, 80));
    }
});

test('score.js：ipBlocked 档高于普通 untestable，但低于 stable 下界', () => {
    const src = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    const m = /function grade\(v\)[\s\S]*?\n\}/.exec(src);
    assert.ok(m, '应能解析 grade()');
    const consOf = (arr, k) => { let n = 0; for (let i = arr.length - 1; i >= 0; i--) { if (arr[i] === k) n++; else break; } return n; };
    const grade = new Function('consOf', m[0] + '; return grade;')(consOf);
    const ipVerified = grade({ health: null, ipBlocked: true, recent: ['pass'] });
    const ipNever = grade({ health: null, ipBlocked: true, recent: [] });
    const plainVerified = grade({ health: null, ipBlocked: false, recent: ['pass'] });
    const plainNever = grade({ health: null, ipBlocked: false, recent: [] });
    assert.equal(ipVerified.weight, 160, 'IP受限+曾通过 → 160');
    assert.equal(ipNever.weight, 130, 'IP受限+从未验证 → 130');
    assert.equal(plainVerified.weight, 120, '普通+曾通过 → 120');
    assert.equal(plainNever.weight, 90, '普通+从未验证 → 90');
    assert.ok(ipVerified.weight > plainVerified.weight, 'IP受限应高于普通不可测');
    assert.ok(ipNever.weight < 300, '仍必须低于 stable 下界 300');
});

test('score.js：deepLimited（试读墙）降一档但不判死', () => {
    const src = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    const m = /function grade\(v\)[\s\S]*?\n\}/.exec(src);
    const consOf = (arr, k) => { let n = 0; for (let i = arr.length - 1; i >= 0 && arr[i] === k; i--) n++; return n; };
    const grade = new Function('consOf', m[0] + '; return grade;')(consOf);
    // ⚠️ 这里必须给满 5 轮 recent：2026-11-01 加了「可信度闸门」，
    //   轮数不足会先被闸门降到 stable（460），与 deepLimited 的降权叠在一起就测不准。
    const base = { health: 92, search: true, toc: true, content: true, recent: ['pass', 'pass', 'pass', 'pass', 'pass'] };
    const normal = grade(Object.assign({}, base, { deepLimited: false }));
    const limited = grade(Object.assign({}, base, { deepLimited: true }));
    assert.equal(normal.weight, 700, '正常满来源 → 700');
    assert.equal(limited.weight, 460, '后段受限 → 降一档到 460');
    assert.equal(limited.layer, 'core', '但仍在核心层，不判死');
});

// ── 可信度闸门（2026-11-01，评审 P1）──────────────────────────────────────
//
// 背景：eval job 执行的是不可信书源脚本，健康报告是「未经独立验证的数据」。
// 生产侧校验全是结构与一致性（key 集/去重/URL 归属/时间/比例），
// 没有一条在验证「这个判定是真的」。
// 而此前一个源只要连续 2 次 pass 就能拿 score=97 → 直接进核心层 500~700。
// 也就是「两轮可能被污染的判定就能把一个源顶到最前排」。
console.log('\n=== 26. 可信度闸门（轮数不足不得推核心层） ===');

test('可信度闸门：1/2/3/4 轮都进不了核心层，满 5 轮才 core', () => {
    const src = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    const m = /function grade\(v\)[\s\S]*?\n\}/.exec(src);
    const consOf = (arr, k) => { let n = 0; for (let i = arr.length - 1; i >= 0 && arr[i] === k; i--) n++; return n; };
    const grade = new Function('consOf', m[0] + '; return grade;')(consOf);
    const mk = (n) => ({ health: 95, search: true, toc: true, content: true, recent: Array(n).fill('pass') });

    const g1 = grade(mk(1));
    assert.equal(g1.layer, 'backup', '1 轮只能到备用层');
    assert.ok(g1.weight <= 276, '1 轮权重不超过备用层上界');

    const g2 = grade(mk(2));
    assert.equal(g2.layer, 'stable', '2 轮最多到稳定层（这是本次修补的关键：此前会进 core）');
    assert.ok(g2.weight <= 460, '2 轮权重被封顶在 460');

    const g3 = grade(mk(3));
    assert.equal(g3.layer, 'stable', '3 轮仍不得进 core');
    const g4 = grade(mk(4));
    assert.equal(g4.layer, 'stable', '4 轮仍不得进 core');

    const g5 = grade(mk(5));
    assert.equal(g5.layer, 'core', '满 5 轮才允许进 core');
    assert.equal(g5.weight, 700, '满窗口满分源 → 700');
});

test('可信度闸门只降不判死：判死仍要连续失败≥3', () => {
    const src = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    const m = /function grade\(v\)[\s\S]*?\n\}/.exec(src);
    const consOf = (arr, k) => { let n = 0; for (let i = arr.length - 1; i >= 0 && arr[i] === k; i--) n++; return n; };
    const grade = new Function('consOf', m[0] + '; return grade;')(consOf);
    const base = { health: 30, search: true, toc: false, content: false };
    // 单轮失败：不判死
    const one = grade(Object.assign({}, base, { recent: ['fail'] }));
    assert.notEqual(one.layer, 'dead', '单轮失败不得判死');
    // 连续 3 轮失败：判死（口径不变）
    const three = grade(Object.assign({}, base, { recent: ['fail', 'fail', 'fail'] }));
    assert.equal(three.layer, 'dead', '连续 3 次失败仍判死');
    assert.equal(three.weight, 5, '判死权重仍为 5');
});

test('可信度闸门不得误伤满窗口源（现有生产数据行为不变）', () => {
    // 实测：156 个 available 源里 152 个已有 5 轮历史，闸门对它们必须是零影响
    const src = fs.readFileSync(path.join(REPO, 'score.js'), 'utf8');
    const m = /function grade\(v\)[\s\S]*?\n\}/.exec(src);
    const consOf = (arr, k) => { let n = 0; for (let i = arr.length - 1; i >= 0 && arr[i] === k; i--) n++; return n; };
    const grade = new Function('consOf', m[0] + '; return grade;')(consOf);
    const full = grade({ health: 100, search: true, toc: true, content: true, recent: ['pass', 'pass', 'pass', 'pass', 'pass'] });
    assert.ok(!full.cappedBy, '满窗口源不应带 cappedBy 标记');
    assert.equal(full.layer, 'core');
});

// ── 来源授权治理（2026-11-01，评审 P3）────────────────────────────────────
//
// 背景：仓库是 Public，成品是公开分发的书源合集。部分上游没有 LICENSE
// （tickmao/Novel、aoaostar/legado），「个人自用」不等于获得再分发授权。
// filter.js 已有 publicPublish 闸门，这条把它钉成断言，防止以后被改松。
console.log('\n=== 27. 来源授权治理（无许可证上游不得进公开成品） ===');

test('upstreams.json：无许可证上游必须标 publicPublish:false', () => {
    const up = JSON.parse(fs.readFileSync(path.join(REPO, 'upstreams.json'), 'utf8'));
    const noLicense = up.filter((u) => String(u.license || 'NONE').toUpperCase() === 'NONE');
    assert.ok(noLicense.length > 0, '应至少有一个无许可证上游（用于验证闸门真的在起作用）');
    for (const u of noLicense) {
        assert.equal(u.publicPublish, false,
            '无许可证上游必须 publicPublish:false，实际: ' + u.id + '=' + u.publicPublish);
    }
});

test('filter.js 读 upstreams.json 并据此拒绝无许可证上游', () => {
    const code = fs.readFileSync(path.join(REPO, 'filter.js'), 'utf8');
    assert.ok(/upstreams\.json/.test(code), 'filter.js 必须读 upstreams.json');
    assert.ok(/publicPublish\s*!==\s*true/.test(code),
        'filter.js 必须按 publicPublish !== true 拒绝（不是按 license 字段名猜）');
    assert.ok(/授权闸门/.test(code), '应有可读的闸门日志');
});

test('成品里不得出现无许可证上游的专有分组标签', () => {
    // 这两个上游当前 publicPublish:false，若 filter 闸门失效，它们的分组会漏进成品
    const up = JSON.parse(fs.readFileSync(path.join(REPO, 'upstreams.json'), 'utf8'));
    const blocked = up.filter((u) => u.publicPublish !== true).map((u) => u.id);
    if (!blocked.length) return; // 没有受限上游就无需检查
    const legado = JSON.parse(fs.readFileSync(path.join(REPO, 'legado.json'), 'utf8'));
    const hits = legado.filter((s) => blocked.some((b) => String(s.bookSourceGroup || '').includes(b)));
    assert.equal(hits.length, 0, '成品里出现了受限上游的分组标签: ' + hits.map((s) => s.bookSourceName).join(', '));
});

test('aging-test 第③关会做后段抽样（80% 处一章）并标注，不判死', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    assert.ok(/cl\.items\.length \* 0\.8/.test(code), '应取目录 80% 处的章节');
    assert.ok(/deepLimited = true/.test(code), '应设置 deepLimited 标记');
    assert.ok(/PAYWALL_RE/.test(code), '应有付费墙特征识别');
    // 关键：后段受限不能让整源变 unusable
    const seg = code.slice(code.indexOf('第③关补充：抽样后段章节'), code.indexOf('return res;', code.indexOf('第③关补充：抽样后段章节')));
    assert.ok(!/res\.usable = false/.test(seg), '后段抽样不得把源判死');
});

// ============================================================
// 25. 搜索无结果 ≠ 源坏了：多关键词兜底 + 参数失配探测
// ============================================================
// 背景（run 74 的真实误判链）：
//   发布保险丝以「⭕️PO文学 (po18to.com) 稳定死亡·硬回归」BLOCKED，回滚了成品。
//   复查 5/5 全是「搜索无结果」。但实测发现：
//     searchkey=都市  → 0 条
//     searchkey=重生  → 100 条
//   站点没变、参数名没变，只是**这个站没有「都市」这个分类**。
//   测试器只试 2 个关键词（checkKeyWord 或 都市/重生），覆盖面太窄 ⇒ 误判成坏源。
//   这类误判会升级成硬回归，把整轮发布冻结 —— 代价极高。
console.log('\n=== 25. 搜索无结果的多关键词兜底 ===');

test('搜索全空时会再试一批常用关键词，而不是直接判死', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    const seg = code.slice(code.indexOf('if (!r1.bl.items.length) {'), code.indexOf('const buRule'));
    assert.ok(/FALLBACK_KWS/.test(code), '应有关键词兜底列表');
    assert.ok(seg.indexOf('FALLBACK_KWS') >= 0, '兜底必须发生在「搜索无结果」分支里');
    const kws = /const FALLBACK_KWS = \[([^\]]*)\]/.exec(code);
    assert.ok(kws, '应能解析关键词列表');
    const list = kws[1].split(',').map((x) => x.trim().replace(/['"]/g, '')).filter(Boolean);
    assert.ok(list.length >= 6, '关键词至少 6 个（当前 ' + list.length + '），太少了覆盖不够');
});

test('关键词兜底命中后要记下有效词（searchKeyWord）', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    assert.ok(/res\.searchKeyWord = usedKw/.test(code),
        '命中时应记录哪个关键词有效，便于后续把 checkKeyWord 写回源');
});

test('关键词全失败后才进入参数探测（顺序不能反）', () => {
    const code = fs.readFileSync(path.join(REPO, 'aging-test.js'), 'utf8');
    const seg = code.slice(code.indexOf('if (!r1.bl.items.length) {'), code.indexOf('const buRule'));
    const kwIdx = seg.indexOf('FALLBACK_KWS');
    const probeIdx = seg.indexOf('probeKeywordParams');
    assert.ok(kwIdx >= 0 && probeIdx > kwIdx,
        '参数探测必须排在关键词兜底之后（关键词更常见，参数名变更更少见）');
});

test('src/search-probe.js 提供参数探测与改写（单一实现）', () => {
    const p = path.join(REPO, 'src', 'search-probe.js');
    assert.ok(fs.existsSync(p), 'search-probe.js 应存在');
    const probe = require(p);
    for (const fn of ['parseSearchUrl', 'currentParamName', 'probeKeywordParams', 'rewriteParam']) {
        assert.equal(typeof probe[fn], 'function', '应导出 ' + fn);
    }
    // parseSearchUrl 要能容忍伪 JSON（单引号）—— 实测源里全是这种写法
    const { path: pth, opt } = probe.parseSearchUrl("/modules/article/search.php,{\n'charset':'utf-8',\n'method':'POST',\n'body':'searchkey={{key}}'\n}");
    assert.equal(pth, '/modules/article/search.php', 'path 应被正确切开');
    assert.equal(opt.method, 'POST', '伪JSON 选项应被解析');
    assert.equal(probe.currentParamName(pth, opt), 'searchkey', '应识别出当前参数名');
    // rewriteParam 只换参数名，不动其它内容
    const rw = probe.rewriteParam("/search.php?searchkey={{key}}", 'keyword');
    assert.equal(rw, '/search.php?keyword={{key}}', '改写应只替换参数名');
});

// ============================================================
// 汇总
// ============================================================
console.log(`\n===== 回归测试汇总: ${passed + failed} 项 =====`);
console.log(`✅ 通过: ${passed}`);
console.log(`❌ 失败: ${failed}`);
console.log(failed === 0 ? '\n🎉 全部回归测试通过！' : '\n⚠️ 有测试失败，请排查');
process.exit(failed === 0 ? 0 : 1);
