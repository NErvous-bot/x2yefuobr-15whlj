// legado 书源自动维护流水线
// 流程：上游更新合并 → 域名探测 → 域名变体修复 → 阈值保护(失败保留旧版) → 写回提交
// 无任何依赖，GitHub Actions 的 Node 20 可直接运行
const fs = require('fs');
const { execSync } = require('child_process');
const { checkSource } = require('./aging-test');
// 多 UA 池：随机选，绕过部分站点的反爬 UA 黑名单（参考 tickmao AUTO_SUPPLEMENT 思路）
const UAS = [
    'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
    'Legado/3.26 (Android 14)'
];
const pickUA = () => UAS[Math.floor(Math.random() * UAS.length)];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ── 上游源清单：唯一真源是 upstreams.json ──────────────────────────────
// 此前这里有一份硬编码的 UPSTREAMS 数组，与 upstreams.json 各自维护，造成两处漏洞：
//   1) 硬编码里含 tickmao/Novel 与 aoaostar/legado —— 两者仓库内都没有 LICENSE
//      文件，upstreams.json 已标 publicPublish:false（禁止并入公开成品）；
//      但 filter.js 从不读 upstreams.json，于是授权闸门只保护了 upstream-sync.js
//      这条新路径，旧的 filter 路径照样把它们拉进成品。
//   2) 两边连 URL 都不一致：aoaostar 在 filter 里是 master 分支，
//      在 upstreams.json 里是 release 分支 —— 即使把策略接进来也会漏掉入口。
//
// 现在统一为：只从 upstreams.json 读，并执行与 upstream-sync.js 同一套闸门。
// 闸门 = enabled !== false（停用的跳过）且 publicPublish === true（无许可证的跳过）。
// 任何未来新增的上游只在一处配置，不会再出现第二条绕过路径。
const upstreamsConfig = require('./upstreams.json');

function buildUpstreams(config) {
    const list = Array.isArray(config) ? config : [];
    const urls = [];
    const blocked = [];
    for (const u of list) {
        if (!u || typeof u !== 'object') continue;
        if (u.enabled === false) {
            blocked.push({ id: u.id || '(no-id)', why: 'enabled=false' });
            continue;
        }
        if (u.publicPublish !== true) {
            blocked.push({ id: u.id || '(no-id)', why: 'publicPublish!==true (license=' + u.license + ')' });
            continue;
        }
        if (!Array.isArray(u.urls)) continue;
        for (const url of u.urls) if (typeof url === 'string' && url) urls.push(url);
    }
    return { urls, blocked };
}

const upstreamSelection = buildUpstreams(upstreamsConfig);
const UPSTREAMS = upstreamSelection.urls;
for (const b of upstreamSelection.blocked) {
    console.log('上游授权闸门：跳过 ' + b.id + '（' + b.why + '）');
}

const { norm, originOf } = require('./src/source-id');

// ── 隔离池（P0-1）：quarantine.json 里的源永久不进成品 ──
// 由 quarantine.js 维护（score.js 判定的 dead 层 = 连续 3 次 content=false）；
// 也支持人工往数组里加 {url,name,reason,since} 手工封禁。
// 为什么必须在 filter 层过滤，而不是只在成品侧删一次：
//   上游合并、extra-sources.json 策展、扩容池、upstream-removed 复活
//   这四条路径都会把已隔离的源重新带回 out，只删一次会造成「死源复活」循环。
//   （实测：264 个被隔离源里有 196 个同时躺在 extra-sources.json 里）
// 解析失败时返回空集合（不误删），但会打日志，避免静默失效。
function loadQuarantine() {
    try {
        if (!fs.existsSync('quarantine.json')) return new Set();
        const arr = JSON.parse(fs.readFileSync('quarantine.json', 'utf8'));
        const list = Array.isArray(arr) ? arr : [];
        return new Set(list.map(x => norm(typeof x === 'string' ? x : (x && x.url))).filter(Boolean));
    } catch (e) {
        console.log('⚠️ quarantine.json 解析失败，本轮不启用隔离池: ' + e.message);
        return new Set();
    }
}

// ── D3（Round3 补测 2026-10-20）URL 规范化：只做两类静态可确认等价的收敛 ──
// 收紧原则：宁可保留也不制造新书源故障。
//  1) 纯根路径重复斜杠（pathname 全为斜杠且 ≥2 个，如 https://x//）→ 收敛为单斜杠；
//     非根路径中的 //（/a//b）一律原样保留，仅记录到报告
//  2) query 仅由"已验证可忽略参数白名单"中的参数构成时才去除；含任何未知参数一律保留
//  #fragment 永远原样保留在成品 URL 里；但身份追踪（norm()）会去掉 fragment
//  同一 origin+pathname 不允许两个源共存（verify-product.js A2 硬断言）
//  如需同 pathname 多源：先改 norm() 加白名单，再同步硬断言
//  同规则副本另见 verify-product.js（硬断言）和 src/source-id.js（身份键定义），改动需三处同步
const CANON_TRACKING_PARAMS = {
    // 腾讯系分发渠道标记：取数走独立 searchUrl，baseUrl 上的该参数不参与请求；
    // 且全链路身份函数 norm（filter/health/score/fuse/recheck）本就忽略 query
    g_f: '腾讯分发渠道标记；搜索走独立searchUrl，全链路norm本就忽略query'
};
function canonicalizeUrl(raw) {
    const s0 = String(raw || '');
    const hi = s0.indexOf('#');
    let head = hi >= 0 ? s0.slice(0, hi) : s0;
    const frag = hi >= 0 ? s0.slice(hi) : '';
    const notes = [];
    let u;
    try { u = new URL(head); } catch (e) { return { url: s0, changed: false, notes: ['invalid-url-kept'] }; }
    if (/^\/\/+$/.test(u.pathname)) {
        head = head.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)\/{2,}/i, '$1/');
        notes.push('root-multislash-collapsed');
    } else if (/\/\//.test(u.pathname)) {
        notes.push('non-root-double-slash-kept');
    }
    if (u.search) {
        const keys = [...u.searchParams.keys()];
        if (keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(CANON_TRACKING_PARAMS, k))) {
            head = head.replace(/\?[^#]*$/, '');
            notes.push('dropped-verified-tracking:' + keys.join(','));
        } else {
            notes.push('query-has-unverified-param-kept');
        }
    }
    const url = head + frag;
    return { url, changed: url !== s0, notes };
}

async function get(u, ms, fixedUA) {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), ms || 12000);
    try {
        const r = await fetch(u, { headers: { 'User-Agent': fixedUA || pickUA() }, signal: c.signal, redirect: 'follow' });
        clearTimeout(t); return r;
    } catch (e) { clearTimeout(t); return null; }
}

// 探活：超时/403 自动换 UA 重试 1 次（参考 tickmao 错误分类重试思路）
// 返回三态：
//   true  = 明确存活（2xx/3xx/4xx except 404/410/403）
//   false = 明确死亡（404/410）
//   null  = 无法判定（网络超时 / 5xx / 403 两次后仍失败 / fetch 异常）——保守处理，不做删除依据
async function alive(o) {
    let r = await get(o, 12000);
    // 超时 / fetch 异常 → null（不能证明死了，只是连不上）
    if (!r) { await sleep(2000); r = await get(o, 12000); }
    if (!r) return null;
    // 5xx：服务器端故障，不代表源永久失效 → null
    if (r.status >= 500) return null;
    // 404/410：明确死链 → false
    if (r.status === 404 || r.status === 410) return false;
    // 403：可能反爬 UA 黑名单，换 UA 重试 1 次
    if (r.status === 403) {
        await sleep(3000);
        r = await get(o, 12000);
        if (!r) return null;          // 重试后连不上 → 还是无法判定
        if (r.status === 404 || r.status === 410) return false; // 重试后真死 → false
        if (r.status >= 500) return null;   // 重试后还是 5xx → 无法判定
        if (r.status === 403) return null;   // 两次都 403 → 无法判定（可能 IP 黑名单）
    }
    return true;
}

// 真实搜索实测：域名活着 ≠ 规则能用（盗版站常见首页正常、搜索接口已废）。
// 返回三态：true=明确可用 / false=明确不可用 / 'skip'=无法判断（POST/无{{key}}/URL异常/请求异常）。
// 扩容池只收 true，skip 进入隔离候选不误删但也不批量引入。
async function usable(s) {
    try {
        const su = String(s.searchUrl || '');
        if (/POST/i.test(su) || (su.indexOf('{{key}}') === -1 && su.indexOf('{key}') === -1)) return 'skip';
        const cut = su.indexOf(',');
        const path = (cut === -1 ? su : su.slice(0, cut))
            .replace(/\{\{key\}\}|\{key\}/g, encodeURIComponent('都市'))
            .replace(/\{\{page\}\}|\{page\}/g, '1');
        const base = originOf(s.bookSourceUrl);
        if (!base) return 'skip';
        const r = await get(new URL(path, base).href, 15000);
        if (!r || !r.ok) return false;
        const t = await r.text();
        return t.length > 500;
    } catch (e) {
        return 'skip'; // 实测器自身异常 → 无法判断，交给域名探活层
    }
}

async function pool(items, n, fn) {
    const ret = []; let i = 0;
    async function w() { while (i < items.length) { const k = i++; ret[k] = await fn(items[k], k); } }
    await Promise.all(Array.from({ length: n }, w));
    return ret;
}

async function upstreamMap() {
    const merged = new Map();
    let success = 0;
    for (const url of UPSTREAMS) {
        try {
            const tag = url.includes('tickmao') ? '[主]' : '[备]';
            console.log('拉取上游 ' + tag + ': ' + url.slice(0, 65) + '...');
            const r = await get(url, 60000);
            if (!r || !r.ok) throw new Error('HTTP ' + (r ? r.status : 'fail'));
            const arr = JSON.parse(await r.text());
            let added = 0;
            for (const s of arr) {
                const k = norm(s.bookSourceUrl);
                if (k && !merged.has(k)) { merged.set(k, s); added++; }
            }
            console.log('  → 原始 ' + arr.length + ' / 合并新增 ' + added);
            success++;
        } catch (e) {
            console.log('  ✗ 上游失败（不影响其他）: ' + e.message);
        }
    }
    if (success === 0) {
        console.log('⚠️ 所有上游均失败（不影响本次保活）');
        return null;
    }
    console.log('合并上游共 ' + merged.size + ' 个源');
    return merged;
}

// 死域名的变体：换协议(http/https)、加/去 www —— 盗版站最常见的"搬家"方式
// https 源只迁 https（禁止降级到明文），http 源优先迁 https（借机升级协议）
function variants(o) {
    const u = new URL(o);
    const h = u.hostname.replace(/^www\./, '');
    const protos = u.protocol === 'https:' ? ['https:'] : ['https:', 'http:'];
    const out = [];
    for (const p of protos) for (const n of [h, 'www.' + h]) {
        const v = p + '//' + n;
        if (v !== o) out.push(v);
    }
    return out;
}

(async () => {
    const file = 'legado.json';
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    let merged = 0, repaired = 0;

    // 0) 本地策展源：extra-sources.json（人工整理、已去重落地在仓库里的源）
    //    上游列表之外的自有来源：只补进「当前 legado.json 还没有」的 norm 身份键，
    //    补进来后依靠上面的「已有源保留」语义长期存在，不依赖任何上游继续提供。
    let localAdded = 0;
    // 本地注入源（两种，语义完全一致：只补进「当前 legado.json 还没有」的 norm 身份键）
    //   extra-sources.json  人工策展
    //   harvested.json      upstream-sync.js 自动扒来、且已过三关准入的源
    try {
        const have = new Set(list.map(s => norm(s.bookSourceUrl)).filter(Boolean));
        for (const extraFile of ['extra-sources.json', 'harvested.json']) {
            if (!fs.existsSync(extraFile)) continue;
            let extra;
            try { extra = JSON.parse(fs.readFileSync(extraFile, 'utf8')); }
            catch (e2) { console.log('⚠️ ' + extraFile + ' 解析失败，跳过: ' + e2.message); continue; }
            if (!Array.isArray(extra)) continue;
            let added = 0;
            for (const s of extra) {
                const k = norm(s && s.bookSourceUrl);
                if (!k || have.has(k)) continue;
                list.push(s);
                have.add(k);
                added++;
            }
            if (added) console.log('并入本地注入源 ' + added + ' 个（' + extraFile + '）');
            localAdded += added;
        }
    } catch (e) {
        console.log('⚠️ 本地注入源读取失败，跳过: ' + e.message);
    }

    // Phase B-1 基线：读 HEAD legado.json 做 diff，供删除清单和 fuse.js 裁决使用
    // 与 fuse.js 保持同样的三态语义（git ls-tree 模式）：
    //   HEAD:legado.json exit 0 + 空输出 → 真不存在（首次运行，空 oldLegado）
    //   HEAD:legado.json exit 0 + 非空输出 → 存在，正常读取
    //   任何非零 exit 或 JSON.parse 失败 → fail-closed exit 1
    let oldLegado = [], oldKeys = new Set();
    try {
        let treeOut;
        try { treeOut = execSync('git ls-tree HEAD -- legado.json', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); }
        catch (e) { throw new Error('git ls-tree legado.json 失败 (exit=' + e.status + '): ' + e.message); }
        if (treeOut.trim().length === 0) {
            // 真首次运行 → 空 oldLegado（不阻断）
            console.log('Phase B-1: HEAD 无 legado.json 基线，首次运行');
        } else {
            oldLegado = JSON.parse(execSync('git show HEAD:legado.json', { maxBuffer: 64e6 }).toString());
            oldKeys = new Set(oldLegado.map(s => norm(s.bookSourceUrl)).filter(Boolean));
        }
    } catch (e) {
        console.error('× filter.js 故障: 读取 HEAD legado.json 失败（不是首次运行），拒绝发布: ' + e.message);
        process.exit(1);
    }
    const deletionManifest = {};  // key=norm(url), value={name, reason, evidence}

    // 1) 上游合并：同名源取 lastUpdateTime 更新的版本（作者修复的规则自动进来）
    //    自研源（如番茄镜像）跳过合并，防止自定义 weight/规则被上游覆盖
    const isOwn = s => /taijiwang/.test(s.bookSourceUrl || '');
    const up = await upstreamMap();
    if (up) {
        for (const s of list) {
            if (isOwn(s)) continue;
            const u = up.get(norm(s.bookSourceUrl));
            if (u && (u.lastUpdateTime || 0) > (s.lastUpdateTime || 0)) { delete s.lastUsableCheck; Object.assign(s, u); merged++; }
        }
        console.log('上游合并更新 ' + merged + ' 个源');
    }

    // 1.5) 人工修复登记：source-repairs.json（AI/人工分诊后确认的修复，2026-12-22 引入）
    //      action=add   身份键不在库里时整源补入（如域名搬家后的新身份键）
    //      action=patch 按身份键覆盖指定字段（如搜索模板改版只重写 ruleSearch）
    //      放在上游合并之后，避免修复被上游旧规则覆盖；patch 须带 lastUpdateTime。
    try {
        if (fs.existsSync('source-repairs.json')) {
            const repairs = JSON.parse(fs.readFileSync('source-repairs.json', 'utf8'));
            let applied = 0;
            for (const r of (Array.isArray(repairs) ? repairs : [])) {
                // 验证状态（2026-12-22 P0）：status=pending 且过了 verifyAfter 还没验证 → 警告，不擅自删除修复。
                // 无状态字段的旧条目照常应用（向后兼容）。
                if (r.status === 'pending' && r.verifyAfter && Date.now() > Date.parse(r.verifyAfter)) {
                    console.log('⚠️ 修复登记待验证已过期: ' + (r.name || r.bookSourceUrl || '') + '（verifyAfter=' + r.verifyAfter + '，请看最新一轮 eval 结果后更新 status）');
                } else if (r.status === 'failed') {
                    console.log('⚠️ 修复登记已标记验证失败: ' + (r.name || r.bookSourceUrl || '') + '（仍应用中，请决定回滚或再修）');
                }
                if (r.action === 'add' && r.source && r.source.bookSourceUrl) {
                    const k = norm(r.source.bookSourceUrl);
                    if (k && !list.some(s => norm(s.bookSourceUrl) === k)) { list.push(r.source); applied++; }
                } else if (r.action === 'patch' && r.bookSourceUrl && r.patch) {
                    const k = norm(r.bookSourceUrl);
                    const t = list.find(s => norm(s.bookSourceUrl) === k);
                    if (t) { Object.assign(t, r.patch); applied++; }
                }
            }
            if (applied) console.log('人工修复登记应用 ' + applied + ' 条（source-repairs.json）');
        }
    } catch (e) {
        console.log('⚠️ source-repairs.json 读取失败，跳过: ' + e.message);
    }

    // 2) 域名探测
    const origins = [...new Set(list.map(s => originOf(s.bookSourceUrl)).filter(Boolean))];
    console.log('探测 ' + origins.length + ' 个域名...');
    // 只把 alive() === false（明确死亡 404/410）的进 dead 列表
    // alive() === null（无法判定：超时/5xx/403）保守保留，不进 dead，不误删
    const dead = new Set(
        (await pool(origins, 12, o => alive(o).then(a => [o, a]))).filter(x => x[1] === false).map(x => x[0])
    );

    // 3) 修复尝试：死域名逐个试变体，任何一个活着就整体迁移过去
    for (const d of [...dead]) {
        for (const v of variants(d)) {
            if (await alive(v)) {
                for (const s of list) {
                    if (originOf(s.bookSourceUrl) === d) {
                        s.bookSourceUrl = String(s.bookSourceUrl).split(d).join(v);
                        if (s.searchUrl) s.searchUrl = String(s.searchUrl).split(d).join(v);
                        s.lastUpdateTime = Date.now();
                    }
                }
                dead.delete(d); repaired++;
                console.log('修复: ' + d + ' → ' + v);
                break;
            }
        }
    }

    // Phase B-1: 记录域名探活剔除（probe-dead）
    for (const s of list) {
        if (dead.has(originOf(s.bookSourceUrl))) {
            const k = norm(s.bookSourceUrl);
            if (k) deletionManifest[k] = { name: s.bookSourceName || '', reason: 'probe-dead', evidence: 'domain dead: ' + originOf(s.bookSourceUrl) };
        }
    }
    let out = list.filter(s => !dead.has(originOf(s.bookSourceUrl)));
    const removed = list.length - out.length;
    console.log('存活 ' + out.length + ' / ' + list.length + '，剔除 ' + removed + ' 个');
    if (dead.size) console.log('最终死域名:\n' + [...dead].join('\n'));

    // 2.9) 人工确认死亡名单：dead-sources.json 中列出的源无条件剔除。
    //      用途：站点改版导致正文规则永久失效（域名活着、搜索/目录正常，但章节页不再返回正文），
    //      测试器每轮都判"坏"，源既不会恢复、也没有任何自动路径能删掉它，
    //      fuse 会永远 BLOCKED 导致成品发不出去。此时由人工确认后登记到该文件。
    //      同时写入 deletionManifest（reason=manual-confirmed），fuse 白名单认这个理由；
    //      下面 upstream-removed 的 alive() 复活逻辑会因为已有 manifest 记录而跳过它。
    let manualRemoved = 0;
    try {
        const deadFile = 'dead-sources.json';
        if (fs.existsSync(deadFile)) {
            const deadList = JSON.parse(fs.readFileSync(deadFile, 'utf8'));
            if (Array.isArray(deadList) && deadList.length) {
                const manual = new Map();
                for (const d of deadList) {
                    const k = norm(d && d.url);
                    if (k) manual.set(k, d);
                }
                const before = out.length;
                out = out.filter(s => {
                    const k = norm(s.bookSourceUrl);
                    const d = k ? manual.get(k) : null;
                    if (!d) return true;
                    deletionManifest[k] = {
                        name: s.bookSourceName || d.name || '',
                        reason: 'manual-confirmed',
                        evidence: (d.reason || '人工确认不可用') + ' @ ' + (d.confirmedAt || '')
                    };
                    return false;
                });
                manualRemoved = before - out.length;
                if (manualRemoved) console.log('人工确认死亡剔除 ' + manualRemoved + ' 个（dead-sources.json）');
            }
        }
    } catch (e) {
        console.log('⚠️ dead-sources.json 读取失败，跳过人工剔除: ' + e.message);
    }

    // 3.1) 老化剔除·先实测再删：>365天未更新 ≈ 作者弃坑（盗版站规则寿命普遍不到半年）。
    //      名单内最老 8% 且 90 天未实测的源，先做三关真实实测：
    //      ①搜索"都市"出书 ②目录≥1章 ③第一章正文≥200字。
    //      全过 → 豁免保留（90天免复测）；任一关确定坏 → 剔除；
    //      规则不可测（js/XPath等）或网络失败 → 豁免不误删，由域名探活层兜底真死源。
    //      活跃度（≤45天有更新）仅记日志，不影响去留。上游合并刷新过的源清掉复测标记。
    //      30% 阈值闸门只管探活死（防网络抖动误判），老化剔除单独限额不占闸门。
    const NOW = Date.now();
    const AGED = 365 * 864e5, AGED_CAP = 0.08, RETEST = 90 * 864e5;
    const agedList = out.filter(s => NOW - (s.lastUpdateTime || 0) > AGED)
                        .sort((a, b) => (a.lastUpdateTime || 0) - (b.lastUpdateTime || 0));
    const agedCand = agedList.filter(s => NOW - (s.lastUsableCheck || 0) > RETEST)
                             .slice(0, Math.floor(out.length * AGED_CAP));
    let agedRemoved = 0, agedExempt = 0, actCnt = 0, staleCnt = 0, skipCnt = 0;
    if (agedCand.length) {
        console.log('老化复测 ' + agedCand.length + ' 个（>365天未更新，先实测再删：搜索→目录→正文）');
        const results = await pool(agedCand, 8, s => checkSource(s).then(r => [s, r]));
        const kill = new Set();
        for (const [s, r] of results) {
            const nm = ((s.bookSourceName || '') + ' ' + s.bookSourceUrl).slice(0, 60);
            s.lastUsableCheck = NOW;
            if (r.usable === true) {
                agedExempt++;
                if (r.activity === '活跃') actCnt++; else if (r.activity === '停滞') staleCnt++;
                console.log('  ✓ 豁免[' + r.activity + '·' + r.chapters + '章·正文' + r.contentLen + '字] ' + nm);
            } else if (r.usable === 'skip') {
                agedExempt++; skipCnt++;
                console.log('  - 不可测豁免[' + r.reason + '] ' + nm);
            } else {
                const k = norm(s.bookSourceUrl);
                kill.add(k); agedRemoved++;
                deletionManifest[k] = { name: s.bookSourceName || '', reason: 'aging-failed', evidence: r.reason || '三关实测失败' };
                console.log('  ✗ 实测剔除[' + r.reason + '] ' + nm);
            }
        }
        if (agedRemoved) out = out.filter(s => !kill.has(norm(s.bookSourceUrl)));
        console.log('老化复测: 豁免 ' + agedExempt + '（活跃 ' + actCnt + ' / 停滞 ' + staleCnt + ' / 未知 ' + (agedExempt - actCnt - staleCnt - skipCnt) + ' / 不可测 ' + skipCnt + '）剔除 ' + agedRemoved + '（名单余 ' + (agedList.length - agedRemoved) + ' 个后续轮次继续）');
    }

    // 3.5) 自动扩容：从上游实时筛一小批新源（硬过滤 → 探活 → 每轮最多15个，宁缺毋滥）
    let added = 0;
    // 3.6) 广撒网筛番茄镜像：从所有上游专挑番茄相关源，单独探活（最多10个）
    let fanqieAdded = 0;
    if (up) {
        const BAD = /manhua|comic|漫画|有声|听书|audio|qidian\.com|起点|sex|nsfw|成人|18plus/i;
        const FANQIE_HINT = /fanqie|番茄|fanqienovel|taohua|39xs|tomato|fq\.|fq-/i;
        const have = new Set(out.map(s => norm(s.bookSourceUrl)));

        // 通用扩容池
        const cand = [];
        const fanqieCand = [];
        for (const s of up.values()) {
            const k = norm(s.bookSourceUrl);
            if (!k || have.has(k) || !s.searchUrl) continue;
            const tag = (s.bookSourceName || '') + ' ' + (s.bookSourceUrl || '') + ' ' + (s.bookSourceGroup || '');
            if (BAD.test(tag)) continue;
            if (FANQIE_HINT.test(tag)) {
                // 番茄相关源只走探活过 + 至少有个像样的 searchUrl
                fanqieCand.push(s);
            } else {
                cand.push(s);
            }
        }

        // 通用：优先上游最近更新的，探活+搜索实测各一道，前 60 个候选
        cand.sort((a, b) => (b.lastUpdateTime || 0) - (a.lastUpdateTime || 0));
        const ok = (await pool(cand.slice(0, 60), 10,
            s => alive(originOf(s.bookSourceUrl)).then(a => a && usable(s).then(u => u === true ? s : null)).catch(() => null))).filter(Boolean);
        for (const s of ok.slice(0, 15)) { out.push(s); added++; }
        console.log('扩容: 候选 ' + cand.length + ' / 探活+实测明确可用 ' + ok.length + ' / 新增 ' + added);

        // 番茄专项：广撒网，每个候选单独探活（不批量并发避免触反爬）
        // 优先级：_validation_status === 'valid' > 最近更新 > 默认
        fanqieCand.sort((a, b) => {
            const va = (a._validation_status === 'valid') ? 1 : 0;
            const vb = (b._validation_status === 'valid') ? 1 : 0;
            if (va !== vb) return vb - va;
            return (b.lastUpdateTime || 0) - (a.lastUpdateTime || 0);
        });
        let fanqieProbed = 0;
        for (const s of fanqieCand.slice(0, 30)) {
            if (!await alive(originOf(s.bookSourceUrl))) continue;
            if (await usable(s) !== true) continue;
            // 已存在的跳过
            if (out.some(x => norm(x.bookSourceUrl) === norm(s.bookSourceUrl))) continue;
            out.push(s); fanqieAdded++; fanqieProbed++;
            if (fanqieAdded >= 10) break; // 番茄兜底每轮最多新增 10 个
        }
        console.log('番茄广撒网: 候选 ' + fanqieCand.length + ' / 新增 ' + fanqieAdded);
    }

    // 3.8) URL 规范化 + 安全去重（D3，Round3 补测）
    //      两级去重：① canonicalizeUrl() 后完整 URL 相同 → 合并；
    //                ② norm() 身份键相同 → verify-product A2 硬断言拦截（不允许静默合并）
    //      确定性保留规则（不可随机、不可静默）：
    //      ① 健康历史连续：规范化前 norm 已等于规范键的一方优先（避免实测历史断档）
    //      ② lastUpdateTime 较新者 ③ 规则字段更完整者 ④ 先出现者
    //      所有规范化/合并/保留冲突逐日落 reports/canonical-merge.json
    const canonLog = {
        generatedAt: Date.now(),
        rules: { rootMultislash: 'collapse-root-only', nonRootDoubleSlash: 'keep-and-report', fragment: 'always-preserved', query: { dropOnlyWhenAllParamsVerified: true, verifiedTrackingParams: CANON_TRACKING_PARAMS } },
        normalized: [], merged: [], advisories: []
    };
    let canonChanged = 0, canonMerged = 0;
    const ruleSize = s => ['ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent'].reduce((n, f) => n + JSON.stringify(s[f] || {}).length, 0);
    const canonSeen = new Map();   // 规范完整URL → 在 canonOut 中的下标
    const canonOrig = [];          // 与 canonOut 平行：规范前原始 URL
    const canonOut = [];
    for (const s of out) {
        const origUrl = s.bookSourceUrl;
        const c = canonicalizeUrl(origUrl);
        if (c.changed) {
            canonChanged++;
            s.bookSourceUrl = c.url;
            canonLog.normalized.push({ name: s.bookSourceName, from: origUrl, to: c.url, rules: c.notes });
        }
        if (c.notes.some(x => x.endsWith('-kept'))) canonLog.advisories.push({ type: c.notes.join(','), name: s.bookSourceName, url: c.url });
        if (canonSeen.has(c.url)) {
            const idx = canonSeen.get(c.url);
            const keeper = canonOut[idx], newOne = s;
            const ck = norm(c.url);
            const contKeeper = norm(canonOrig[idx]) === ck ? 1 : 0;
            const contNew = norm(origUrl) === ck ? 1 : 0;
            let takeNew = false, basis;
            if (contNew !== contKeeper) { takeNew = contNew > contKeeper; basis = 'health-history-continuity'; }
            else if ((newOne.lastUpdateTime || 0) !== (keeper.lastUpdateTime || 0)) { takeNew = (newOne.lastUpdateTime || 0) > (keeper.lastUpdateTime || 0); basis = 'lastUpdateTime'; }
            else if (ruleSize(newOne) !== ruleSize(keeper)) { takeNew = ruleSize(newOne) > ruleSize(keeper); basis = 'rule-completeness'; }
            else { basis = 'first-occurrence'; }
            const dropped = takeNew ? keeper : newOne;
            const kept = takeNew ? newOne : keeper;
            // 必须在 canonOrig[idx] 被覆盖前取双方原始 URL
            const keptOrig = takeNew ? origUrl : canonOrig[idx];
            const droppedOrig = takeNew ? canonOrig[idx] : origUrl;
            if (takeNew) { canonOut[idx] = s; canonOrig[idx] = origUrl; }
            canonMerged++;
            canonLog.merged.push({
                canonicalUrl: c.url, basis,
                kept: { name: kept.bookSourceName, origUrl: keptOrig, healthKey: norm(keptOrig) },
                dropped: { name: dropped.bookSourceName, origUrl: droppedOrig, healthKey: norm(droppedOrig) },
                healthKeyMoved: norm(keptOrig) !== norm(droppedOrig)
            });
            // Phase B-1: URL规范化合并丢弃
            const dk = norm(droppedOrig);
            if (dk) deletionManifest[dk] = { name: dropped.bookSourceName || '', reason: 'canon-merged', evidence: 'merged into ' + c.url + ' basis=' + basis };
        } else {
            canonSeen.set(c.url, canonOut.length);
            canonOrig.push(origUrl);
            canonOut.push(s);
        }
    }
    // 保留型冲突报告：去 www 后同主机的兄弟源（未做存活等价验证，不自动合并）
    const hostGroups = {};
    for (const s of canonOut) {
        try { const h = new URL(String(s.bookSourceUrl).split('#')[0]).hostname.replace(/^www\./, ''); (hostGroups[h] = hostGroups[h] || new Set()).add(s.bookSourceUrl); } catch (e) {}
    }
    for (const [h, set] of Object.entries(hostGroups)) {
        if (set.size > 1) canonLog.advisories.push({ type: 'www-or-host-variant-kept', host: h, urls: [...set] });
    }
    out = canonOut;
    // 仅在确有改写/合并时落报告，避免纯时间戳 churn 把"无变化"轮变成提交轮；
    // advisory（保留型冲突）在首轮随报告一并落库，新变体通常伴随新一轮改写/合并出现
    if (canonChanged > 0 || canonMerged > 0) {
        fs.mkdirSync('reports', { recursive: true });
        fs.writeFileSync('reports/canonical-merge.json', JSON.stringify(canonLog, null, 1));
        console.log('URL规范化: 改写 ' + canonChanged + ' 个 / 安全合并 ' + canonMerged + ' 个 / 保留型冲突 ' + canonLog.advisories.length + ' 个（明细见 reports/canonical-merge.json）');
    } else {
        console.log('URL规范化: 无改写无合并（保留型冲突 ' + canonLog.advisories.length + ' 个不产生提交）');
    }

    // 3.9) 隔离池过滤（P0-1）：quarantine.json 里的源不得进入成品。
    //      放在阈值保护和「无变化」判定之前，保证「只有隔离发生变化」的轮次也能正常写回。
    const BAN = loadQuarantine();
    let quarantined = 0;
    if (BAN.size) {
        const beforeQ = out.length;
        out = out.filter(s => !BAN.has(norm(s.bookSourceUrl)));
        quarantined = beforeQ - out.length;
        if (quarantined) console.log('隔离池过滤 ' + quarantined + ' 个（quarantine.json 共 ' + BAN.size + ' 条）');
    }

    // 4) 阈值保护：单次剔除超 30% 视为 Actions 网络抖动，放弃写入（旧版本保留）
    if (list.length > 0 && removed > list.length * 0.3) {
        console.log('⚠️ 本次剔除超过 30%，疑似运行环境网络抖动，放弃写入，旧版本保留。');
        return;
    }
    if (merged === 0 && repaired === 0 && removed === 0 && manualRemoved === 0 && agedRemoved === 0 && added === 0 && fanqieAdded === 0 && canonChanged === 0 && canonMerged === 0 && localAdded === 0 && quarantined === 0) {
        console.log('无变化，不提交');
        return;
    }
    fs.writeFileSync(file, JSON.stringify(out));
    console.log('legado.json 已更新（合并 ' + merged + ' / 修复 ' + repaired + ' / 剔除 ' + removed + '+' + agedRemoved + '+' + manualRemoved + '（探活+老化+人工）/ 隔离 ' + quarantined + ' / 新增 ' + added + ' / 番茄+' + fanqieAdded + ' / 本地策展+' + localAdded + ' / URL规范化改写 ' + canonChanged + ' 合并 ' + canonMerged + '）');

    // ── 来源溯源表（2026-11-10，合规用）────────────────────────────────
    // 背景：仓库是 public，而 legado.json 是历史累计产物，里面混着
    // 无 LICENSE 文件上游（tickmao/Novel、aoaostar/legado）并入的条目。
    // 书源本身不携带上游标记，所以「某个源是哪来的」此前无从判断。
    //
    // 做法：每轮把「仍然存在的源」与「各上游当前清单」求交集，
    // 把命中结果落成 reports/source-provenance.json。
    // 这是纯观测文件，不参与成品，也不改变任何筛选行为。
    // 下游可据此生成「可公开子集」：把 license=NONE 上游命中的 URL 剔除。
    //
    // 注意：只能识别「当前上游清单里仍有的」。上游已下架的条目认不出来，
    // 这部分属于无法自证的历史遗留，不在这里假装已解决。
    try {
        const provenance = { generatedAt: Date.now(), byUrl: {}, unlockedOverlap: 0 };
        const mineKeys = new Set(out.map((s) => norm(s.bookSourceUrl)).filter(Boolean));
        const upstreamsConf = Array.isArray(upstreamsConfig) ? upstreamsConfig : [];
        const http = require('http');
        const https = require('https');
        for (const u of upstreamsConf) {
            if (!u || !Array.isArray(u.urls) || u.enabled === false) continue;
            const locked = u.publicPublish !== true;
            for (const url of u.urls) {
                try {
                    const body = await new Promise((resolve, reject) => {
                        const mod = url.startsWith('https') ? https : http;
                        const req = mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 20000 }, (res) => {
                            if (res.statusCode !== 200) { res.resume(); return resolve(null); }
                            let buf = '';
                            res.setEncoding('utf8');
                            res.on('data', (c) => { buf += c; });
                            res.on('end', () => resolve(buf));
                        });
                        req.on('timeout', () => { req.destroy(); resolve(null); });
                        req.on('error', () => resolve(null));
                    });
                    if (!body) continue;
                    const parsed = JSON.parse(body);
                    const arr = Array.isArray(parsed) ? parsed : (parsed.sources || parsed.data || []);
                    for (const s of arr) {
                        const k = norm(s && s.bookSourceUrl);
                        if (!k || !mineKeys.has(k)) continue;
                        provenance.byUrl[k] = { id: u.id, license: u.license, publicPublish: u.publicPublish === true };
                        if (locked) provenance.unlockedOverlap++;
                    }
                    break; // 一个上游拿到清单即可，不必把备用 URL 全拉
                } catch (e) { /* 单个上游失败不影响主流程 */ }
            }
        }
        fs.writeFileSync('reports/source-provenance.json', JSON.stringify(provenance, null, 1));
        console.log('来源溯源：' + Object.keys(provenance.byUrl).length + ' 个源可定位上游，其中来自无授权上游 ' + provenance.unlockedOverlap + ' 个');
    } catch (e) {
        console.warn('来源溯源失败（不影响成品）：' + e.message);
    }

    // Phase B-1 → Phase D-1: 对比 HEAD legado.json 补删除清单 + 存活保留
    // P1-1 修复：上游不再提供 ≠ 源已失效。对每个 missing 源先 alive() 探测 origin：
    //   域名还活着 → 保留旧源（加回 out，不出现在 deletionManifest）
    //   域名死了 → 写 deletionManifest reason=probe-dead（替代之前的 upstream-removed）
    //   alive() 异常 → 保守保留旧源（fail-open for source retention）
    const outKeys = new Set(out.map(s => norm(s.bookSourceUrl)).filter(Boolean));
    const missing = [...oldKeys].filter(k => !outKeys.has(k) && !deletionManifest[k]);
    let revived = 0, reclassed = 0, aliveProbeFail = 0;
    if (missing.length) {
        // 从 oldLegado 提取完整对象，建立 k→{old,url,name} 映射
        const lookup = {};
        for (const s of oldLegado) { const k = norm(s.bookSourceUrl); if (k) lookup[k] = s; }
        // 并发 alive 探测
        const probeResults = await pool(missing, 8, async k => {
            const oldS = lookup[k];
            if (!oldS) return { k, alive: null };  // 没找到原始对象（罕见）→ 保守保留
            const o = originOf(oldS.bookSourceUrl);
            if (!o) return { k, alive: null };
            let a; try { a = await alive(o); } catch (_) { a = null; }
            return { k, alive: a, origin: o, oldS };
        });
        for (const { k, alive: a, origin, oldS } of probeResults) {
            if (a === true) {
                // 域名活着 → 保留旧源（规范化后加回 out，避免与现有源重复）
                const canonOrig = canonicalizeUrl(oldS.bookSourceUrl || '');
                const keep = { ...oldS, bookSourceUrl: canonOrig.url };
                if (!out.some(x => norm(x.bookSourceUrl) === k)) { out.push(keep); revived++; }
            } else if (a === false) {
                // 域名死了 → 改写为 probe-dead（不再用 upstream-removed）
                deletionManifest[k] = {
                    name: oldS ? (oldS.bookSourceName || '') : '',
                    reason: 'probe-dead',
                    evidence: 'upstream-removed + domain dead: ' + (origin || '(unknown)')
                };
                reclassed++;
            } else {
                // alive() 异常或 oldS 找不到 → 保守保留旧源，不写入删除清单
                if (oldS) {
                    const canonOrig = canonicalizeUrl(oldS.bookSourceUrl || '');
                    const keep = { ...oldS, bookSourceUrl: canonOrig.url };
                    if (!out.some(x => norm(x.bookSourceUrl) === k)) { out.push(keep); revived++; }
                }
                aliveProbeFail++;
            }
        }
        console.log('upstream-removed 处置: ' + missing.length + ' 个消失源 → 保留存活 ' + revived + ' / 域名真死改 probe-dead ' + reclassed + ' / 探测异常保留 ' + aliveProbeFail);
    }
    // 为所有 deletionManifest 条目补 name（如果之前没记录）
    for (const [k, v] of Object.entries(deletionManifest)) {
        if (!v.name) {
            const inOld = oldLegado.find(s => norm(s.bookSourceUrl) === k);
            if (inOld) v.name = inOld.bookSourceName || '';
        }
    }
    fs.mkdirSync('reports', { recursive: true });
    fs.writeFileSync('reports/deletion-manifest.json', JSON.stringify(deletionManifest, null, 1));
    const nTotal = Object.keys(deletionManifest).length;
    if (nTotal) console.log('删除清单: ' + nTotal + ' 个（probe-dead/aging-failed/canon-merged 明细见 reports/deletion-manifest.json）');

    // 如果有 revived 的源 → out 长度变了，更新写回文件
    if (revived > 0 || missing.length > 0) {
        fs.writeFileSync(file, JSON.stringify(out));
        console.log('legado.json 已更新（保留存活上游消失源 ' + revived + ' 个，最终 ' + out.length + ' 个源）');
    }
})();
