// score.js — V3 源评分分层+自动排序（体验优化层，不改变检测/删除/保险丝逻辑）
// 读取 health/source_health.json 的实测结果 → 计算健康分 → 核心/稳定/备用/观察分层
// → 覆写每源 weight 并按权重降序重排 legado.json
//
// ⚠️ weight 到底影响什么（2026-10-28 拿 LegadoTeam/legado@master 源码核对过，别再想当然）：
//   全库搜索 `.weight` 只命中两处，都是**书源管理界面**的排序：
//     ui/book/source/manage/BookSourceActivity.kt:437,457
//     ui/book/source/manage/BookSourceViewModel.kt:225,244
//   阅读 App 的搜索并**不**按 weight 排序：
//     · 参与搜索的源集合来自 allEnabledPart（只看 enabled）
//     · 搜索范围列表按 customOrder 排（ui/book/search/SearchScope.kt:141 `list.sortedBy { it.customOrder }`）
//     · 换源列表按 SourceConfig.getSourceScore(origin) 排 —— 那是 App 端按用户实际使用行为
//       存在 SharedPreferences 的运行时评分，和 JSON 里的 weight 无关
//   所以：weight 是「书源管理界面的排序权重」，不是「搜索优先级的开关」。
//   真正改变阅读体验的杠杆是 enabled（本地健康层控制）与 quarantine（把死源移出成品）。
//   这里保留 weight 赋值与重排（对「打开书源管理时谁排前面」确实有效，成本为零），
//   但不要再对外宣称「搜索结果会自动优质源优先」——那不是这个字段干的事。
//
// 评分（100分）：搜索20 + 目录25 + 正文25 + 稳定性20 + 最近连续成功10
//   稳定性：recent≥2个样本时按窗口成功率×20，否则中性12；连续失败1次-5、2次-15、≥3次强制观察层
// 分层：≥90核心(weight500~700) / 75~89稳定(300~468) / 60~74备用(150~276) / <60观察(50)
//       连续失败≥3→观察(30) / 不可测保护池(曾经实测通过120,从未验证90 — "测不了"不判死，但必须排在备用层150之后) / 确认坏(5 → 由 quarantine.js 移出成品)
// 历史记录复用 health.json 的 recent 数组（最近5次有结论实测），不另建文件避免状态漂移
const fs = require('fs');
const { norm } = require('./src/source-id');
const {
    writeAndVerify,
    assertSumMatches,
    assertSameMultiset,
    assertFreshJsonTimestamp,
} = require('./src/artifact-guard');

// ── JS 依赖源（2026-11-10 新增）────────────────────────────────────────────
// CI 的求值 job 没有执行书源 JS 的权限（安全隔离，见 js-eval.yml），
// 所以任何在搜索/目录/正文规则里用了 JS 的源，在 CI 里**永远测不出来**。
//
// 这类源不是「坏源」也不是「可疑源」，而是「本机测不了但手机能跑」的源。
// 之前的处置是：一律落进 untestable 保护池（weight 90~130）+ 被 freshness
// 预筛剔除，等于既不给分也不给位置。
//
// 实测代价：仓库里 116 个源栽在这（filter 预筛统计），全被压在 90 档。
// 更糟的是它们会被打上「不可测」的隐性标签，看起来像劣质源。
//
// 正确处置：承认这是「能力边界」而不是「源质量」，单列一档：
//   · 不打任何 CI-* 分组标签（打了就是冤枉它）
//   · weight 给 200：高于 untestable 保护池（90~160），低于「已验证备用」（300），
//     理由是「手机端确实能跑通」值得比纯不可测高，但未经 CI 验证不该压过已验证源
//   · freshness 预筛不再剔除它们（见 freshness-audit.js 的 PRE_FILTER_KEEP_JS）
//   · health 报告里保留 jsDependent 标记，供报告读者区分
function isJsDependent(s) {
    if (!s || typeof s !== 'object') return false;
    // 逐个检查真正会发起请求的那些规则字段，而不是全文 grep：
    // bookSourceComment 里提到 "@js" 很常见（作者写说明），全文匹配会误判。
    const fields = [
        s.searchUrl,
        s.exploreUrl,
        s.header,
        s.jsLib,
        s.mainJs,
        s.loginUrl,
        s.loginCheckJs,
        s.coverDecodeJs,
    ];
    const ruleBlocks = [s.ruleSearch, s.ruleToc, s.ruleContent, s.ruleBookInfo, s.ruleExplore, s.ruleReview];
    for (const b of ruleBlocks) {
        if (b && typeof b === 'object') {
            for (const v of Object.values(b)) fields.push(v);
        }
    }
    for (const f of fields) {
        if (typeof f !== 'string' || !f) continue;
        if (/<js>|@js:|java\./i.test(f)) return true;
    }
    return false;
}

// ── 官方 BookSource 字段白名单 ────────────────────────────────────────────────
// 来源：LegadoTeam/legado@master  app/src/main/java/io/legado/app/data/entities/BookSource.kt
// 共 33 个字段（含 BaseSource 的 override：jsLib / enabledCookieJar / concurrentRate /
// header / loginUrl / loginUi）。
//
// 上游（shidahuilang / tickmao / aoaostar）会在源对象里塞自己的元数据：
//   _validation_status、_response_time、_domain、normalizedName、originalName、
//   selectionScore、searchRule、tocRule、bookInfoRule、contentRule、exploreRule、
//   loginJs、enabledReview、key、tag、score ...
// Gson 解析未知字段时会忽略，不会崩，但会白白撑大 legado.json；更麻烦的是这些名字
// 和官方字段长得很像（searchRule vs ruleSearch、tocRule vs ruleToc），排查问题时极易看错。
// 所以写成品前统一裁掉，只下发白名单内的字段。
//
// 契约测试：.github/workflows/test.yml 的「官方契约检查」用 tests/official-contract.test.js
// 拉官方 BookSource.kt 逐字段比对，官方删字段/加字段都会被抓住。
const OFFICIAL_FIELDS = [
    'bookSourceUrl', 'bookSourceName', 'bookSourceGroup', 'bookSourceType', 'bookUrlPattern',
    'customOrder', 'enabled', 'enabledExplore',
    'jsLib', 'enabledCookieJar', 'concurrentRate', 'header', 'loginUrl', 'loginUi',
    'loginCheckJs', 'coverDecodeJs', 'bookSourceComment', 'variableComment',
    'lastUpdateTime', 'respondTime', 'weight',
    'exploreUrl', 'exploreScreen', 'ruleExplore',
    'searchUrl', 'ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent', 'ruleReview',
    'mainJs', 'eventListener', 'customButton',
];

// 本仓库自用、官方不认识、但链路内部依赖的字段：
//   lastUsableCheck —— filter.js 的老化复测用它算「距上次实测多少天」，
//   裁掉会让所有源被当成「从没测过」而反复复测，所以必须留。
const REPO_FIELDS = ['lastUsableCheck'];

const KEEP_FIELDS = new Set([...OFFICIAL_FIELDS, ...REPO_FIELDS]);

// 只保留白名单字段。官方字段为 null/undefined 时**不补默认值**——
// 官方 Gson 侧本来就有默认值，补上反而多出字节，还可能把 null 语义改成空串。
function sanitizeSource(s) {
    const out = {};
    for (const k of Object.keys(s || {})) if (KEEP_FIELDS.has(k)) out[k] = s[k];
    return out;
}

// 最近 N 次结果 → 末尾连续 pass / fail 计数
const consOf = (recent, tag) => { let n = 0; for (let i = recent.length - 1; i >= 0 && recent[i] === tag; i--) n++; return n; };

// ── CI 判定标签（对齐官方 CheckSourceService 的 addGroup 做法）────────────────
// 官方校验失败时会往书源分组里打「搜索失效 / 目录失效 / 正文失效 / 域名失效 / 校验超时」，
// 用户就能在 App 里按分组筛。我们此前所有判定只活在 reports/ 里，手机上只有一个 weight 数字，
// 所以用户还得自己回手机上再点一遍「校验书源」。
// 这里把 CI 的结论同样写进 bookSourceGroup：前缀统一 CI-，每轮先剥旧标签再加，
// 保证幂等、不会越积越多；用户自己建的分组原样保留。
const CI_PREFIX = 'CI-';

// 上游脏分组名：从上游合并进来的书源有时带着无意义的分组名（实测成品里
// 173 个源的分组是 "6666666666666666"，还有 "0206" / "0905校验" 这类批次编号）。
// 这些名字来自上游某次批量导出的中间产物，对用户没有任何筛选价值：
// 在阅读 App 的「分组」里它们只表现为一坨同名条目，等于分组功能失效。
//
// 判定用保守的形态规则，不做白名单（避免误伤用户自定义的正常分组名）：
//   · 纯数字且长度 >= 6（"0206" 4 位保留，它像年份/批次，可能是用户有意的）
//   · 单个字符重复 >= 8 次（"6666666666666666" 命中）
// 只有命中这两条才丢弃，其它一律原样保留。
function isJunkGroupName(name) {
    const s = String(name || '').trim();
    if (!s) return false;
    if (/^\d{6,}$/.test(s)) return true;
    if (s.length >= 8 && new RegExp('^' + s[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '+$').test(s)) return true;
    return false;
}

function stripCIGroups(group) {
    return String(group || '')
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith(CI_PREFIX) && !isJunkGroupName(s))
        .join(',');
}

function ciTagsOf(v) {
    const tags = [];
    if (!v) return tags;
    // 只在「有结论」的实测上打标。
    // health===null 表示这一轮压根测不了（js 规则 / 反爬 / 超时），它的 content 也是 false，
    // 但那是「不知道」不是「坏了」。若把这类也算进去，578 个不可测源会集体被打成
    // CI-校验失败，分组就废了（实测过一次：696 个源里 579 个被打标，其中 339 个是冤枉的）。
    const hasVerdict = v.health !== null && v.health !== undefined;
    if (hasVerdict && v.content === false) {
        const n = String(v.note || '');
        if (/^(搜索|书籍页)/.test(n)) tags.push('CI-搜索失效');
        else if (/^目录/.test(n)) tags.push('CI-目录失效');
        else if (/^正文/.test(n)) tags.push('CI-正文失效');
        else tags.push('CI-校验失败');
    }
    // 第④关：发现页不通（源本身可用，只是发现页刷不出来）
    if (v.explore === false) tags.push('CI-发现失效');
    return tags;
}

// 当前正在评分的源对象。用于识别「JS 依赖」这类能力边界。
//
// 为什么用模块级变量而不是给 grade() 加第二个参数：
// tests/repo-regression.test.js 里有多条断言用正则 /function grade\(v\)/
// 从源码里抠出函数体、再用 new Function 重建来单测分级逻辑。
// 一旦改签名，这些断言全部失效（实测挂了 5 条）。
//
// 同时注意：重建后的函数运行在独立作用域，拿不到本文件的模块级变量。
// 所以 grade() 体内**不得直接引用外部标识符**，需要的判断全部内联。
let _gradingSource = null;

function grade(v) {
    // 内联 JS 依赖判定：不能调用外部的 isJsDependent()，
    // 否则 new Function 重建时找不到该标识符。
    // 同理，_gradingSource 也必须在函数内用 typeof 探测后再取，
    // 不能直接引用——重建后的函数作用域里没有这个模块级变量。
    const _src = typeof _gradingSource === 'undefined' ? null : _gradingSource;
    let jsDep = false;
    if (_src) {
        const f = [
            _src.searchUrl,
            _src.exploreUrl,
            _src.header,
            _src.jsLib,
            _src.mainJs,
            _src.loginUrl,
            _src.loginCheckJs,
            _src.coverDecodeJs,
        ];
        for (const b of [
            _src.ruleSearch,
            _src.ruleToc,
            _src.ruleContent,
            _src.ruleBookInfo,
            _src.ruleExplore,
            _src.ruleReview,
        ]) {
            if (b && typeof b === 'object') for (const x of Object.values(b)) f.push(x);
        }
        for (const x of f) {
            if (typeof x === 'string' && x && /<js>|@js:|java\./i.test(x)) {
                jsDep = true;
                break;
            }
        }
    }
    // v: health.json 源条目 → { score, layer, weight }
    //
    // ── JS 依赖源的单列处置（2026-11-10）────────────────────────────────
    // 实测全库 680 个源里有 394 个用了 JS（@js / <js> / java.*），其中：
    //   · 172 个 health=null（CI 求值 job 无执行权限，必然测不出）
    //   · 30 个居然有实测结果（说明这些源的 JS 只在发现页/封面等非主链路，
    //        搜索+目录+正文仍能纯静态跑通）
    //   · 192 个不在 health 报告里（本轮 filter 新并入，还没轮到测）
    //
    // 所以不能「有 JS 就降级」——那会把 30 个实测通过的源一起冤枉。
    // 分层判据改成「状态」而不是「有无 JS」：
    //   a) 有实测结果的 → 照常按分数分层，JS 只是备注（下面照常走）
    //   b) 无实测结果 + 有 JS → 单列 js-dependent 档，weight 200
    //      （高于 untestable 保护池 90~160，低于已验证备用 300：
    //        手机端确实能跑，但没经过 CI 验证，不该压过已验证源）
    //   c) 无实测结果 + 无 JS → 维持原 untestable 保护池 90~120
    if (!v || v.health === null || v.health === undefined) {
        if (jsDep) {
            // 但「历史上曾实测通过」的 JS 源不能压到 200 —— 那是已证明能跑通的，
            // 压下去等于用 JS 标记抹掉实测证据。实测救了 2 个（本轮统计）。
            const passedBefore = Array.isArray(v && v.recent) && v.recent.includes('pass');
            return {
                score: null,
                layer: 'js-dependent',
                weight: passedBefore ? 260 : 200,
                jsDependent: true,
                jsVerifiedBefore: passedBefore,
            };
        }
        // 不可测保护池：曾经实测通过(recent有pass)→120，从未验证→90。
        // 必须低于备用层下界 150：旧值 440/380 高于 stable 下界 300，会让「从没验证过
        // 的源」排在「已验证稳定」的源前面，与「不判死但也不置顶」的设计意图相反。
        //
        // ── IP受限单独成档（2026-10-31）──────────────────────────────────────
        // ipBlocked = CI 的 IP 被站点拉黑（401/403/429/503），与源质量无关：
        // 用户手机 IP 不在黑名单里，源多半是好的。
        // 实测本仓库 94 个源卡在这（当时全被压成 90，排在「已验证备用」的 150 之后）。
        // 分档后：曾经通过过的 160（略高于备用层下界，承认它历史上是活源）；
        //         从未验证过的 130（排在备用层之后，但不与「规则超纲」的 90 同档）。
        // 上限刻意压在 stable 下界（300）之下：CI 看不见的东西，不该排到已验证源前面。
        const verified = Array.isArray(v && v.recent) && v.recent.includes('pass');
        if (v && v.ipBlocked === true) {
            return { score: null, layer: 'untestable', weight: verified ? 160 : 130, ipBlocked: true };
        }
        return { score: null, layer: 'untestable', weight: verified ? 120 : 90 };
    }
    const recent = Array.isArray(v.recent) ? v.recent : [];
    const consFail = consOf(recent, 'fail');
    // 稳定死亡：连续失败≥3 或最近全 fail 且本轮 content=false；才打入 dead 层
    // 单次 content=false（如网站临时抖动）→ 不提前返回，让正常评分流程处理（base 少 25 分 + consFail 惩罚）
    if (v.content === false && (consFail >= 3 || (consFail > 0 && consFail === recent.length && recent.length >= 2)))
        return { score: v.health, layer: 'dead', weight: 5 };
    const base = (v.search ? 20 : 0) + (v.toc ? 25 : 0) + (v.content ? 25 : 0);
    let stab = recent.length < 2 ? 12 : Math.round(recent.filter(x => x === 'pass').length / recent.length * 20);
    if (consFail === 1) stab -= 5; else if (consFail === 2) stab -= 15;
    const consPass = consOf(recent, 'pass');
    const streak = consPass >= 3 ? 10 : consPass === 2 ? 7 : consPass === 1 ? 4 : 0;

    // ── 实际可用性扣分（2026-11-10，饱和修复）──────────────────────────
    // 实测发现：base 上限 70 + stab 上限 20 + streak 上限 10 = 恰好 100。
    // 于是「三关全过 + 连续 5 次 pass」的源必然 score=100 —— 155 个 core
    // 源全部同分，评分在满分端完全饱和，排序只能靠原始顺序，等于没有区分度。
    //
    // 更糟的是它把真问题盖住了：实测 161 个「三关全过」里，
    // 「🎃第一版主🎃#10」chapters=1、「🎃吾爱文学🎃」chapters=9、
    // 「琦书网」chapters=5 —— 目录只有个位数章节的源，和真正
    // 7000 章的源拿一样的 100 分、一样进核心层。
    // 用户在手机上打开这种源只会搜到一两个条目，这就是「不踏实」的来源。
    //
    // 处置：按「实测到的实际产出」扣分，只降不判死。
    //   · 目录 < 10 章        → -18（几乎不可用，明显是空壳/占位）
    //   · 目录 < 50 章        →  -8（能搜到但内容极少）
    //   · 正文长度 < 300 字符 → -15（拿到了页面但正文规则基本没取到内容）
    //   · 正文长度 < 1000     →  -5（正文偏短，可能是试读/摘要）
    // 这几条都是 health.js 已经实测出来的事实，不需要新增探测。
    const chaptersSeen = Number(v.chapters || 0);
    const contentLenSeen = Number(v.contentLen || 0);
    let usable = 0;
    const usableNotes = [];
    if (chaptersSeen > 0 && chaptersSeen < 10) { usable -= 18; usableNotes.push('目录仅' + chaptersSeen + '章'); }
    else if (chaptersSeen > 0 && chaptersSeen < 50) { usable -= 8; usableNotes.push('目录仅' + chaptersSeen + '章'); }
    if (contentLenSeen > 0 && contentLenSeen < 300) { usable -= 15; usableNotes.push('正文仅' + contentLenSeen + '字符'); }
    else if (contentLenSeen > 0 && contentLenSeen < 1000) { usable -= 5; usableNotes.push('正文偏短'); }
    // 正文质量降权（2026-12-16）：正文拿到了，但「试读墙/需登录/半截/塞引流广告」。
    // 只降不判死 —— 手机端有净化规则 + 换源能力，可能仍能读，只是不配排前面。
    const cq = Array.isArray(v.contentQuality) ? v.contentQuality : [];
    if (cq.indexOf('paywall') >= 0) { usable -= 12; usableNotes.push('试读墙'); }
    if (cq.indexOf('login') >= 0) { usable -= 12; usableNotes.push('需登录'); }
    if (cq.indexOf('truncated') >= 0) { usable -= 8; usableNotes.push('正文半截'); }
    if (cq.indexOf('ad') >= 0) { usable -= 6; usableNotes.push('引流广告'); }

    const score = Math.max(0, Math.min(100, base + stab + streak + usable));
    if (consFail >= 3) return { score, layer: 'watch', weight: 30 };
    if (usableNotes.length) {
        // 扣分依据随结果带回，便于在 source_scores.json 里追责
        var usableWhy = usableNotes.join('；');
    }

    // ── 可信度闸门（2026-11-01，评审 P1）──────────────────────────────────────
    //
    // 问题：eval job 执行的是**不可信书源脚本**，它产出的 health 报告只是
    // 「未经独立验证的数据」。而此前 score.js 里，一个源只要连续 2 次 pass
    // 就能拿到 score=97 → 直接进**核心层**、权重 500~700。
    // 也就是说：**两轮可能被污染的判定，就能把一个源顶到最前排**。
    // （实测 156 个 available 源里已有 4 个只连续 2 次 pass，正好卡在这个口径上。）
    //
    // 生产侧的完整性校验（key 集 / 去重 / URL 归属 / 时间 / broken 比例）
    // 全是**结构与一致性**检查，没有一条在验证「这个判定是真的」。
    //
    // 处置：按累计实测轮数分权，**只降不判死**。
    //   · 5 次及以上（满窗口）：行为完全不变（实测 152/156 属这一档）
    //   · 3~4 次：不给核心层，上限 stable（460）
    //   · 1~2 次：只到备用层（276）
    // 与 fuse.js 的「三振判死」同向：结论需要多轮才能升降，
    // 不允许单轮/双轮把源推到核心层。判死仍维持「连续失败≥3」不变。
    {
        const rounds = recent.length;
        let g;
        if (score >= 90) g = { score, layer: 'core', weight: Math.round(500 + (score - 90) * 20) };
        else if (score >= 75) g = { score, layer: 'stable', weight: Math.round(300 + (score - 75) * 12) };
        else if (score >= 60) g = { score, layer: 'backup', weight: Math.round(150 + (score - 60) * 9) };
        else g = { score, layer: 'watch', weight: 50 };
        if (rounds < 5 && g.layer === 'core') {
            return { score, layer: 'stable', weight: 460, cappedBy: 'rounds-' + rounds };
        }
        if (rounds < 3 && g.layer === 'stable') {
            return { score, layer: 'backup', weight: 276, cappedBy: 'rounds-' + rounds };
        }
        // 满窗口或未触发降权 → 继续走下面的既有分支（deepLimited 等）
    }

    // 后段受限（试读墙 / 深页收费）：三关名义上过了，但用户读到后面会撞墙。
    // 不判死（手机上可能仍能读，App 有 nextContentUrl 续页能力），
    // 但降一档权重，让它排在「全文可读」的源后面 —— 实测占可用源的 ~10%。
    if (v.deepLimited === true) {
        const w = score >= 90 ? 460 : score >= 75 ? 280 : 140;
        return { score, layer: score >= 90 ? 'core' : score >= 75 ? 'stable' : 'backup', weight: w, deepLimited: true };
    }
    if (score >= 90) return { score, layer: 'core', weight: Math.round(500 + (score - 90) * 20), usableWhy };
    if (score >= 75) return { score, layer: 'stable', weight: Math.round(300 + (score - 75) * 12), usableWhy };
    if (score >= 60) return { score, layer: 'backup', weight: Math.round(150 + (score - 60) * 9), usableWhy };
    return { score, layer: 'watch', weight: 50, usableWhy };
}

// 主流程：只有直接 node score.js 才执行评分+改写 legado.json
if (require.main === module) {
try {
    const list = JSON.parse(fs.readFileSync('legado.json', 'utf8'));
    const healthReport = JSON.parse(fs.readFileSync('health/source_health.json', 'utf8'));
    const H = healthReport.sources || {};
    // 长期不可测标记回填（2026-12-22）：untestableStreak 由 health.js 产出、
    // export-health-json 导出，但 update.yml 导入重建的字段白名单还没包含它
    // （连接器无 workflows 权限，改不了 update.yml），字段在导入时被丢弃。
    // 这里从同轮求值产物 js-eval-result.json 把 streak 合并回健康报告并补
    // summary.longUntestable；只标记报告，不参与评分/权重。产物不存在
    // （本地单独跑 score.js）则跳过。update.yml 白名单补齐后本段可删。
    try {
        if (fs.existsSync('js-eval-result.json')) {
            const evalRows = JSON.parse(fs.readFileSync('js-eval-result.json', 'utf8')).results || [];
            let filled = 0;
            for (const r of evalRows) {
                const v = H[r.url];
                if (v && Number.isFinite(r.untestableStreak)) {
                    v.untestableStreak = Math.max(0, Math.floor(r.untestableStreak));
                    filled++;
                }
            }
            if (filled > 0) {
                healthReport.summary = healthReport.summary || {};
                healthReport.summary.longUntestable =
                    Object.values(H).filter((v) => (v.untestableStreak || 0) >= 4).length;
                fs.writeFileSync('health/source_health.json', JSON.stringify(healthReport));
                console.log('长期不可测标记回填: ' + filled + ' 源，longUntestable=' + healthReport.summary.longUntestable);
            }
        }
    } catch (e) {
        console.warn('长期不可测标记回填跳过（不影响评分）: ' + e.message);
    }

    const layers = { core: [], stable: [], backup: [], watch: [], untestable: [], 'js-dependent': [], dead: [] };
    const tagCount = {};
    let tagged = 0;
    for (const s of list) {
        const k = norm(s.bookSourceUrl);
        const v = H[k];
        // 把源对象一并传进去：需要它来识别「JS 依赖」这类能力边界，
        // 单看 health 条目分不清「测不出来」和「本来就没测」。
        _gradingSource = s;
        const g = grade(v);
        _gradingSource = null;
        s.weight = g.weight;

        // CI 判定标签：先剥掉上一轮留下的 CI- 标签，再按本轮结论补上（幂等，不累积）
        const baseGroup = stripCIGroups(s.bookSourceGroup);
        // JS 依赖且 CI 无实测结果 → 不打任何 CI- 标签。
        // 打了就是冤枉它：测不出来是 CI 的能力边界，不是源的毛病。
        const tags = (g.layer === 'js-dependent') ? [] : ciTagsOf(v);
        const mergedGroup = [baseGroup].concat(tags).filter(Boolean).join(',');
        if (mergedGroup) s.bookSourceGroup = mergedGroup;
        else delete s.bookSourceGroup;
        if (tags.length) {
            tagged++;
            for (const t of tags) tagCount[t] = (tagCount[t] || 0) + 1;
        }

        (layers[g.layer] || layers.watch).push({ name: String(s.bookSourceName || '').slice(0, 16), score: g.score, layer: g.layer, weight: g.weight, url: k });
    }

    // 按权重降序重排（验证过的高分源在前，保护池居中，确认坏沉底）
    list.sort((a, b) => (b.weight || 0) - (a.weight || 0));

    // 字段白名单裁剪：只留官方 BookSource 认识的字段 + 本仓库自用字段
    const beforeBytes = Buffer.byteLength(JSON.stringify(list));
    const kept = list.map(sanitizeSource);
    const afterBytes = Buffer.byteLength(JSON.stringify(kept));
    fs.writeFileSync('legado.json', JSON.stringify(kept));
    if (afterBytes < beforeBytes) {
        console.log('字段白名单: ' + (beforeBytes / 1048576).toFixed(2) + ' MB → ' +
            (afterBytes / 1048576).toFixed(2) + ' MB（裁掉 ' +
            (100 - afterBytes / beforeBytes * 100).toFixed(1) + '% 的上游元数据字段）');
    }

    // 评分明细留档
    //
    // ⚠ 2026-11-29 修：这里原先把 layers 逐字段硬编码，
    // 导致新增的 js-dependent 层没被写进报告 → 各层求和 346 ≠ total 680，
    // verify-product.js 的「scores 条目数与 legado.json 一致」断言因此失败，
    // update.yml 从 #85 起连续 6 次阻断在第 12 步，19 天没有发布成品。
    //
    // 现在改为直接序列化整个 layers 对象：今后再加分层也不会漏。
    // 顺序固定为固定键 + 其余键，保证报告 diff 稳定。
    const LAYER_ORDER = ['core', 'stable', 'backup', 'watch', 'js-dependent', 'untestable', 'dead'];
    const orderedLayers = {};
    for (const k of LAYER_ORDER) {
        if (Array.isArray(layers[k])) orderedLayers[k] = layers[k];
    }
    for (const k of Object.keys(layers)) {
        if (!(k in orderedLayers) && Array.isArray(layers[k])) orderedLayers[k] = layers[k];
    }
    const flat = Object.values(orderedLayers).flat();
    const scoresReport = { generatedAt: Date.now(), layers: orderedLayers, total: flat.length };
    const scoresStartedAt = Date.now();

    // ── 三重自检（写完立刻读回来验，不等下游发现）───────────────
    //  1) 各层之和 = total          —— 抓「新增分类漏写汇总」
    //  2) 报告里的源 = legado 里的源 —— 抓「报告与成品脱节」
    //  3) 时间戳是本轮的            —— 抓「写了但实际没生效/被旧文件覆盖」
    // 任一条不过就地 exit 1，报错信息直接指出是哪条恒等式破了。
    try {
        writeAndVerify(
            'reports/source_scores.json',
            JSON.stringify(scoresReport, null, 1),
            (parsed) => {
                if (!parsed || typeof parsed !== 'object') {
                    throw new Error('解析结果不是对象');
                }
                // 1) 分层求和
                const counts = {};
                for (const [k, v] of Object.entries(parsed.layers || {})) {
                    if (!Array.isArray(v)) throw new Error('分层「' + k + '」不是数组');
                    counts[k] = v.length;
                }
                assertSumMatches(counts, parsed.total, 'score.js 分层求和');

                // 2) 与 legado.json 双向比对（按 bookSourceUrl 多重集）
                const urls = Object.values(parsed.layers).flat().map((x) => x && x.url);
                if (urls.some((u) => !u)) {
                    throw new Error('分层里有条目缺少 url 字段，无法与成品比对');
                }
                assertSameMultiset(
                    urls.map(norm),
                    list.map((s) => norm(s.bookSourceUrl)),
                    'score.js 报告 vs legado.json'
                );

                // 3) 时间戳是本轮的
                assertFreshJsonTimestamp(parsed, scoresStartedAt, 'generatedAt', 5000);
            }
        );
    } catch (e) {
        console.error('× score.js 产物自检失败 —— 拒绝产出有问题的报告');
        console.error('  ' + e.message);
        process.exit(1);
    }

    // 中文摘要表
    const L = [];
    L.push('━━━━━━━━━━━━━━━━━━━━ 源评分分层 ━━━━━━━━━━━━━━━━━━━━');
    L.push('核心源  ' + layers.core.length + ' 个（≥90分）');
    for (const x of layers.core.slice(0, 10).sort((a, b) => b.weight - a.weight))
        L.push('  ' + String(x.weight).padStart(5) + '  ' + x.name + (x.score !== null && x.score !== undefined ? '  ' + x.score + '分' : ''));
    if (layers.core.length > 10) L.push('  ...等 ' + layers.core.length + ' 个');
    L.push('稳定源  ' + layers.stable.length + ' 个（75~89分，weight 300~468）');
    L.push('备用源  ' + layers.backup.length + ' 个（60~74分，weight 150~276）');
    L.push('观察    ' + layers.watch.length + ' 个（<60分或连续失败，weight 30~50）');
    const uv = layers.untestable.filter(x => x.weight === 120).length;
    L.push('不可测保护池  ' + layers.untestable.length + ' 个（曾实测通过 ' + uv + ' 个weight120 / 从未验证 ' + (layers.untestable.length - uv) + ' 个weight90，不判死但排在备用层之后）');
    L.push('确认坏  ' + layers.dead.length + ' 个（weight 5，由 quarantine.js 移出成品，不进手机）');
    const tagLine = Object.entries(tagCount).sort((a, b) => b[1] - a[1])
        .map(([t, n]) => t + ' ' + n + ' 个').join(' / ');
    L.push('CI 判定标签  ' + tagged + ' 个源被打标' + (tagLine ? '（' + tagLine + '）' : '') + '，手机端可按分组筛');
    L.push('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(L.join('\n'));
    process.exit(0);
} catch (e) {
    console.error('× 源评分异常，拒绝发布（防止旧报告残留）: ' + e.message);
    process.exit(1);
}
} // end require.main === module

// 测试用导出（grade/consOf 不依赖文件 IO，require 时只加载函数不执行主流程）
module.exports = { grade, consOf, sanitizeSource, stripCIGroups, isJunkGroupName, ciTagsOf, OFFICIAL_FIELDS, REPO_FIELDS, KEEP_FIELDS };
