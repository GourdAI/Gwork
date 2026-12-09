/* 侧栏项目内会话「溢出折叠」契约的唯一口径实现（无 node:test 依赖，可被任意进程 require）。
   抽成独立模块的原因：变异 harness 需要在子进程里复用同一份 checkAll；若把它留在
   test 文件里，子进程 require 会连带执行 test() → 递归分叉（实测 26s 内指数级派生）。
   使用方：sidebar-proj-overflow.test.js（主断言 + 变异必红）。 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DESKTOP = path.resolve(__dirname, '..', '..');
const HIST = path.join(DESKTOP, 'ui', 'js', 'app-history.js');
const CSS = path.join(DESKTOP, 'ui', 'css', 'app.css');
const LOCALES = path.join(DESKTOP, 'ui', 'locales');
/* ---- 纯函数级：用最小桩执行 app-history.js 里的折叠口径 ----
   不加载整份 317KB 模块（它依赖 jQuery/全局宿主），而是把与折叠相关的几个声明
   原样抠出来在沙箱里跑：抠取按「源码里真实存在的片段」做，抠不到即失败（防改名后空转）。 */
function slice(src, from, to) {
    const a = src.indexOf(from);
    assert.ok(a >= 0, '源码缺少片段: ' + from);
    const b = src.indexOf(to, a);
    assert.ok(b >= 0, '源码缺少片段: ' + to);
    return src.slice(a, b);
}

function renderFn(src) {
    /* buildSidebar 内对单个项目会话的渲染逻辑（含打标与按钮输出），整块抽成可独立调用的函数。
       口径必须与真实源码一字不差：直接按真实语句取块，任何改动都会让下面的断言变红。 */
    const a = src.indexOf('if (pm.count > 0) {');
    const b = src.indexOf("html += '</div>';", a);
    assert.ok(a >= 0 && b > a, '源码缺少项目会话渲染块');
    const block = src.slice(a, b + "html += '</div>';".length) + '\n}'; // 补回 if (pm.count > 0) { 的闭合
    return new Function('pm', 'currentChatIndex', 'PROJ_SESSION_PREVIEW', 'sidebarItemHtml',
        'sessionContainerKeyFlat', 'withSessionContainer', 'projSessionsOverflow', '_projShowAll',
        'projShowMoreBtnHtml',
        'var html = "";\n' + block + '\nreturn html;');
}

function checkAll(dir) {
    const hist = fs.readFileSync(path.join(dir, 'ui', 'js', 'app-history.js'), 'utf8');
    const css = fs.readFileSync(path.join(dir, 'ui', 'css', 'app.css'), 'utf8');
    const fails = [];
    const must = (cond, msg) => { if (!cond) fails.push(msg); };

    /* ① 阈值 */
    must(/var PROJ_SESSION_PREVIEW = 10;/.test(hist), 'PROJ_SESSION_PREVIEW 必须为 10');

    /* ② 渲染口径：抽出真实逻辑跑一遍 */
    const body = renderFn(hist);
    const item = (i, ov) => '<div class="sidebar-item' + (ov ? ' proj-overflow-row' : '') + '" data-idx="' + i + '"></div>';
    const btn = (rest) => '<button class="proj-show-more" data-rest="' + rest + '" aria-expanded="false"></button>';
    /* run(count, active, manual)：manual 传 undefined=默认态 / true=手动展开 / false=手动收起 */
    const run = (count, active, manual) => {
        const pm = { start: 0, count, sessionKey: 'k', path: 'p' };
        const withC = (k, fn) => fn();
        const showAllMap = {};
        if (manual !== undefined) showAllMap.p = manual;
        const out = body(pm, active, 10, item, () => 'flat', withC, (c) => c > 10, showAllMap, btn);
        return {
            overflow: /class="proj-sessions overflow"/.test(out),
            rows: (out.match(/class="sidebar-item/g) || []).length,
            hidden: (out.match(/proj-overflow-row/g) || []).length,
            btn: out.indexOf('class="proj-show-more"') >= 0,
            rest: /data-rest="(\d+)"/.exec(out),
            expanded: /class="proj-show-more"[^>]*aria-expanded="true"/.test(out)
        };
    };
    let r = run(7, -1, undefined);
    must(!r.overflow && r.rows === 7 && r.hidden === 0 && !r.btn, '≤10 条：不折叠、无按钮');
    r = run(10, -1, undefined);
    must(!r.overflow && !r.btn, '恰好 10 条：不折叠、无按钮');
    r = run(23, -1, undefined);
    must(r.overflow && r.rows === 23 && r.hidden === 13 && r.btn && r.rest && r.rest[1] === '13' && !r.expanded,
        '23 条：容器 overflow、23 行全在 DOM、后 13 行打标、按钮 data-rest=13 且折叠态');
    r = run(23, 17, undefined);
    must(!r.overflow && r.hidden === 0 && r.btn && r.expanded, '活动会话落在溢出区(17)：强制全露 + 按钮为「收起」态');
    r = run(23, 3, undefined);
    must(r.overflow && r.hidden === 13, '活动会话在预览区(3)：正常折叠（不误展开）');
    r = run(23, -1, true);
    must(!r.overflow && r.hidden === 0 && r.expanded, '用户手动展开：全露 + 按钮「收起」态');
    /* 收起必须真的收起：活动会话在溢出区时，用户点「收起」→ manual=false → 折叠生效、按钮回到「展开更多」。
       否则 idxActive 会把 showAll 立刻顶回 true，按钮点了没反应（codereview 实证缺陷）。 */
    r = run(23, 17, false);
    must(r.overflow && r.hidden === 13 && r.btn && !r.expanded, '活动会话在溢出区(17)时手动收起：必须真的折叠 + 按钮回到「展开更多」态');

    /* ③ sidebarItemHtml 的 overflow 形参只加类，不改 data-idx（下标契约不能动） */
    const fnHead = hist.slice(hist.indexOf('function sidebarItemHtml(i, overflow) {'));
    must(/function sidebarItemHtml\(i, overflow\) \{/.test(hist), 'sidebarItemHtml 必须接收 overflow 形参');
    must(/if \(overflow\) cls \+= ' proj-overflow-row';/.test(fnHead.slice(0, 800)), 'overflow 只能追加 .proj-overflow-row 类');
    must(/data-idx="' \+ i \+ '"'/.test(fnHead.slice(0, 1600)), 'data-idx 仍必须是 chatHistory 原下标');

    /* ④ 点击委派：切换 _projShowAll 后整表重绘（文案/aria 由重绘统一给出，不做半套 DOM 改写） */
    must(/\$\(document\)\.on\('click', '\.proj-show-more',[\s\S]{0,400}?_projShowAll\[p\] = /.test(hist), '「展开更多」点击必须切换 _projShowAll');
    must(/\$\(document\)\.on\('click', '\.proj-show-more',[\s\S]{0,500}?updateHistoryUI\(\)/.test(hist), '点击后必须 updateHistoryUI 重绘');

    /* ⑤ 文案按 locale 现填（展开=收起文案；折叠=「还有 N 条」）；
       2026-12 起按钮改为图标钮，文字只进 title / aria-label（不再有 .proj-show-more-text）。 */
    must(/projShowLessLabel\(\)/.test(hist) && /projShowMoreLabel\(parseInt\(moreBtns\[mb\]\.getAttribute\('data-rest'\), 10\)/.test(hist),
        '按钮文案必须按 aria-expanded 与 data-rest 现填');
    must(/moreBtns\[mb\]\.setAttribute\('title', moreLabel\);/.test(hist)
        && /moreBtns\[mb\]\.setAttribute\('aria-label', moreLabel\);/.test(hist),
        '图标钮文案必须写进 title + aria-label（不显示文字但读屏/悬停可达）');
    must(/SIDEBAR_MORE_CHEVRON_SVG = '<svg class="proj-show-more-chevron"/.test(hist),
        '按钮必须是 chevron 图标（svg），不再是文字');
    must(!/proj-show-more-text/.test(hist), '图标钮不得再有文字子元素（文案只进 title/aria-label）');
    /* 「对话」区底部图标钮：文案同样只进 title / aria-label（悬停可见、读屏可播报） */
    const recentBtnFn = slice(hist, 'function recentMoreBtnHtml(total) {', '/* 是否存在收起状态的项目');
    must(/class="section-more-btn"/.test(recentBtnFn) && /title="' \+ escAttr\(label\) \+ '" aria-label="' \+ escAttr\(label\) \+ '"/.test(recentBtnFn),
        '对话区按钮文案必须写进 title + aria-label');
    must(/SIDEBAR_MORE_CHEVRON_SVG/.test(recentBtnFn), '对话区按钮必须复用同一个 chevron 图标');
    for (const f of fs.readdirSync(LOCALES)) {
        const j = JSON.parse(fs.readFileSync(path.join(LOCALES, f), 'utf8'));
        must(typeof j.app.sidebar.show_more === 'string' && j.app.sidebar.show_more.indexOf('{0}') >= 0, f + ' 缺 app.sidebar.show_more(含 {0})');
        must(typeof j.app.sidebar.show_less === 'string', f + ' 缺 app.sidebar.show_less');
    }

    /* ⑥ 搜索过滤态标记：由 syncWsGroupFilterVisibility 在「过滤器写了 inline display:none」时打 */
    must(/historyList\.classList\.toggle\('sidebar-filtering', filtering\)/.test(hist), '必须给 #historyList 打 .sidebar-filtering');
    /* ⑥b 非过滤态必须清掉溢出行的 inline display：清空搜索 / 文件夹名命中时过滤器对所有
       .sidebar-item 调 jQuery .show()，写上 inline display:flex；CSS 隐藏规则（:not([style*=display])）
       压不过它，不清就复活。且必须放在「无分组早退」之前，不能依赖分组存在。 */
    const syncFn = slice(hist, 'function syncWsGroupFilterVisibility() {', 'for (var i = 0; i < groups.length; i++) {');
    must(/if \(!filtering\) \{[\s\S]{0,400}?\.proj-sessions\.overflow \.sidebar-item\.proj-overflow-row\[style\*="display"\][\s\S]{0,200}?\.style\.display = ''/.test(syncFn),
        '非过滤态必须清掉溢出行的 inline display');
    /* 统一视图（2026-12）起 syncWsGroupFilterVisibility 不再有「无分组早退」：最近区 / .ws-flat 的显隐
       收敛与分组无关，早退已整体移除。口径改为：若早退存在则清 inline 必须在它之前；若不存在则直接满足
       （更强的保证）。 */
    const earlyReturnAt = syncFn.indexOf('if (!groups.length) return;');
    must(earlyReturnAt === -1 || syncFn.indexOf('if (!filtering) {') < earlyReturnAt, '清 inline 必须在「无分组早退」之前（或早退已移除）');
    must(!/return;/.test(syncFn.slice(syncFn.indexOf('var filtering ='), syncFn.indexOf('if (!filtering) {'))), '清 inline 之前（filtering 判定之后）不得有任何早退 return');

    /* ⑦ CSS：隐藏规则、过滤态解除、按钮隐藏、箭头旋转、渐隐、悬停淡出。
       先剥注释再解析：规则前的块注释会被一起捕获进选择器串，导致「规则明明在却断言
       找不到」（本测试首轮即踩中——而且变异因此「假捕获」：把规则删掉与不删都红）。 */
    const cssNoCmt = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = (sel) => {
        const out = [];
        /* 不在匹配里吞掉前一条规则的「}」：吞掉后下一条规则开头已无 } 可锚定，正则会
           隔一条跳一条（实测只命中一半规则）。改为用 lookbehind 锚定，或行首/分号。 */
        const re = /(?<=\}|^)\s*([^{}@]+?)\s*\{([^{}]*)\}/gm;
        let m;
        while ((m = re.exec(cssNoCmt))) {
            const sels = m[1].split(',').map((s) => s.trim());
            if (sels.indexOf(sel) >= 0) out.push(m[2]);
        }
        return out.join('\n');
    };
    /* 隐藏规则口径（codereview 两轮实证后的定稿）：
       · 不能带 !important —— 会把过滤态写的 inline display:none 压掉，未命中的溢出行全露（搜 s15 露 13 条）；
       · 不能不带 :not([style*="display"]) —— 压不过 jQuery .show() 写的 inline display:flex，
         清空搜索 / 文件夹名命中后溢出行复活（23 行全露）。
       CSS 只隐藏「无 inline display」的行；过滤态/手动展开的 inline 由 JS 清（见 ⑥b）。 */
    const hideRule = rules('.proj-sessions.overflow .sidebar-item.proj-overflow-row:not([style*="display"])');
    must(/display:\s*none/.test(hideRule) && !/!important/.test(hideRule), 'CSS 必须只隐藏「无 inline display」的溢出行，且不得 !important');
    must(rules('.proj-sessions.overflow .sidebar-item.proj-overflow-row') === '', '不得存在不带 :not([style*="display"]) 的溢出隐藏规则（会与 inline display 较劲）');
    /* 过滤态必须有一条更高特异性的 flex 规则：命中行的 inline 会被 toggle(true) 清空，又落回
       隐藏规则——没有这条，搜溢出区里的会话永远搜不到（浏览器实证：搜 s15 → 0 条）。
       且不得 !important：要让未命中行的 inline display:none 仍然赢。 */
    const filterShow = rules('.sidebar-list.sidebar-filtering .proj-sessions.overflow .sidebar-item.proj-overflow-row');
    must(/display:\s*flex/.test(filterShow) && !/!important/.test(filterShow), '过滤态必须有「露出溢出行」规则（flex，不带 !important）');
    /* 过滤态隐藏按钮——【必须按区块】判定（codereview P0 回归）：全局 .sidebar-filtering 只跟
       工作空间区走，用它藏对话区按钮会让「只搜工作空间」时对话区按钮凭空消失。
       口径：app-ui.js applySectionFilter 就地写在本区块 box 上的 data-filtering="1"。 */
    must(/display:\s*none\s*!important/.test(rules('.sidebar-groups[data-filtering="1"] .proj-show-more')),
        '工作空间区过滤态必须隐藏「展开更多」（按 .sidebar-groups[data-filtering] 判定）');
    must(/display:\s*none\s*!important/.test(rules('.sidebar-recent[data-filtering="1"] > .section-more-btn')),
        '对话区过滤态必须隐藏「加载更多」（按 .sidebar-recent[data-filtering] 判定）');
    /* 反向锁：不得再用全局 .sidebar-filtering 藏对话区按钮（否则只搜工作空间就误杀对话区） */
    must(!/\.sidebar-list\.sidebar-filtering[^{}]*\.section-more-btn/.test(cssNoCmt),
        '对话区按钮不得被全局 .sidebar-filtering 隐藏（只搜工作空间时会被误杀）');
    const chev = rules('.proj-show-more[aria-expanded="true"] .proj-show-more-chevron');
    must(/transform:\s*rotate\(/.test(chev), 'aria-expanded=true 时箭头必须旋转（展开↔收起双态）');
    must(/transform:\s*rotate\(/.test(rules('.section-more-btn[aria-expanded="true"] .proj-show-more-chevron')),
        '对话区按钮 aria-expanded=true 时箭头必须旋转');

    /* ⑦b 「加载更多」= 列表底部悬浮的半透明毛玻璃图标钮（2026-12 用户拍板，取代原「占一行的文字按钮」）。
       两个入口（.proj-show-more / .section-more-btn）必须共用同一套外观：
       绝对定位贴底 + 圆形图标 + backdrop-filter 毛玻璃 + 半透明底 + chevron 图标。 */
    const btnCss = rules('.proj-show-more');
    const secCss = rules('.section-more-btn');
    for (const [name, rule] of [['项目内按钮', btnCss], ['对话区按钮', secCss]]) {
        must(/position:\s*absolute/.test(rule) && /bottom:\s*\d+px/.test(rule), name + '必须绝对定位悬浮在列表底部（不占行高）');
        must(/backdrop-filter:\s*blur\(/.test(rule), name + '必须有 backdrop-filter 毛玻璃');
        must(/color-mix\(in srgb, var\(--bg-sidebar\) \d+%, transparent\)/.test(rule), name + '底色必须是半透明（color-mix + transparent）');
        must(/border-radius:\s*999px/.test(rule) && /width:\s*\d+px/.test(rule) && /height:\s*\d+px/.test(rule), name + '必须是圆形图标钮');
        must(/display:\s*flex/.test(rule) && /transition:/.test(rule), name + '必须 flex 布局且有过渡');
        /* 按钮不可 overflow:hidden：悬浮钮与渐隐条都在容器内，裁掉会连按钮一起裁 */
        must(!/overflow:\s*hidden/.test(rule), name + '不得 overflow:hidden');
        /* codereview P3：按钮元素自身必须 pointer-events:none，命中区交给 ::before ——
           否则按钮上沿会拦掉最后一行中段下缘的点击（实测点行中点偏下 3px 命中的是按钮）。 */
        must(/pointer-events:\s*none/.test(rule), name + '自身必须 pointer-events:none（不得拦掉最后一行的点击）');
    }
    /* 命中区必须由 ::before 承担且向下延伸（只覆盖不与最后一行重叠的部分） */
    const hitCss = rules('.proj-show-more::before');
    must(/pointer-events:\s*auto/.test(hitCss) && /bottom:\s*-\d+px/.test(hitCss) && /height:/.test(hitCss),
        '命中区必须由 ::before 承担并向下延伸（按钮上沿点击穿透到会话行）');
    must(/pointer-events:\s*auto/.test(rules('.section-more-btn::before')), '对话区按钮命中区必须由 ::before 承担');
    must(rules('.proj-show-more-text') === '', '图标钮不得再有文字子元素样式（文字只进 title/aria-label）');
    must(/color:\s*var\(--accent\)/.test(rules('.proj-show-more:hover')), '按钮悬停必须变主题色');
    must(/color:\s*var\(--accent\)/.test(rules('.section-more-btn:hover')), '对话区按钮悬停必须变主题色');
    /* 底部渐隐 + 留白：挂在【确有按钮】的容器上（:has），按钮消失（过滤态）时一并撤掉。
       留白与渐隐高度的具体像素【不锁】（视觉调优不该让测试变红）；只锁语义：
       容器要 relative、要有底部留白、渐隐条要与侧栏同色且【必须 mask 掉按钮背后那一段】
       ——渐隐条若横贯按钮背后，backdrop-filter 模糊的是「渐隐条 + 文字」，毛玻璃直接失效
       （codereview P1）。 */
    const anchorCss = rules('.proj-sessions:has(> .proj-show-more)');
    must(/position:\s*relative/.test(anchorCss) && /padding-bottom:\s*[1-9]\d*px/.test(anchorCss),
        '有按钮的 .proj-sessions 必须 relative + 底部留白（按钮骑在最后一行下缘才看得出毛玻璃）');
    const anchorRecent = rules('.sidebar-recent:has(> .section-more-btn)');
    must(/position:\s*relative/.test(anchorRecent) && /padding-bottom:\s*[1-9]\d*px/.test(anchorRecent),
        '有按钮的 .sidebar-recent 必须 relative + 底部留白（按钮骑在最后一行下缘才看得出毛玻璃）');
    const fade = rules('.proj-sessions:has(> .proj-show-more)::after');
    must(/linear-gradient\(/.test(fade) && /var\(--bg-sidebar\)/.test(fade), '列表底部必须有与侧栏同色的渐隐条');
    for (const [name, f] of [['项目内渐隐条', fade], ['对话区渐隐条', rules('.sidebar-recent:has(> .section-more-btn)::after')]]) {
        must(/mask:\s*linear-gradient\(to right/.test(f), name + '必须用 mask 在中间挖空按钮背后那一段（否则毛玻璃被渐隐条吃掉）');
        must(/pointer-events:\s*none/.test(f), name + '不得拦截点击');
    }
    /* codereview P2：悬停/聚焦按钮时渐隐条必须让开（按钮 :hover 影响不到祖先伪元素，必须用 :has） */
    must(/opacity:\s*0/.test(rules('.proj-sessions:has(> .proj-show-more:hover)::after')),
        '悬停项目内按钮时渐隐条必须让开（:has 写祖先侧）');
    must(/opacity:\s*0/.test(rules('.sidebar-recent:has(> .section-more-btn:hover)::after')),
        '悬停对话区按钮时渐隐条必须让开（:has 写祖先侧）');
    /* 展开态不再有「下面还有」的暗示 → 渐隐条撤掉 */
    must(/display:\s*none/.test(rules('.proj-sessions:has(> .proj-show-more[aria-expanded="true"])::after')),
        '展开态必须撤掉渐隐条（已无「下面还有」暗示，留着只会淡掉最后一行文字）');
    /* 过滤态撤留白/渐隐：按【本区块】判定，不得用全局 .sidebar-filtering */
    must(/padding-bottom:\s*0/.test(rules('.sidebar-groups[data-filtering="1"] .proj-sessions:has(> .proj-show-more)')),
        '工作空间区过滤态必须撤掉底部留白');
    must(/padding-bottom:\s*0/.test(rules('.sidebar-recent[data-filtering="1"]:has(> .section-more-btn)')),
        '对话区过滤态必须撤掉底部留白');
    must(/display:\s*none/.test(rules('.sidebar-groups[data-filtering="1"] .proj-sessions:has(> .proj-show-more)::after')),
        '工作空间区过滤态必须撤掉渐隐条（按钮已隐藏，不留死白）');
    must(/display:\s*none/.test(rules('.sidebar-recent[data-filtering="1"]:has(> .section-more-btn)::after')),
        '对话区过滤态必须撤掉渐隐条（按钮已隐藏，不留死白）');

    /* ⑦c 对话区「加载更多」必须在列表底部（body 末尾），不得再挤在标题行里 */
    must(/html \+= recentMoreBtnHtml\(recentTotal\);/.test(hist), '对话区「加载更多」必须渲染在 .sidebar-recent 末尾（底部）');
    const headerFn = slice(hist, 'function recentHeaderHtml() {', '/* 「对话」区底部');
    must(!/section-more-btn/.test(headerFn), '「加载更多」不得再塞进标题行右侧槽位');
    /* 按钮不得是 .sidebar-item（否则搜索过滤器会把它当会话行按标签过滤掉） */
    must(!/class="sidebar-item proj-show-more/.test(hist), '「展开更多」按钮不能带 .sidebar-item');
    return fails;
}


module.exports = { checkAll, DESKTOP, HIST, CSS };
