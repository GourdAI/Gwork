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

    /* ⑤ 文案按 locale 现填（展开=收起文案；折叠=「还有 N 条」） */
    must(/projShowLessLabel\(\)/.test(hist) && /projShowMoreLabel\(parseInt\(moreBtns\[mb\]\.getAttribute\('data-rest'\), 10\)/.test(hist),
        '按钮文案必须按 aria-expanded 与 data-rest 现填');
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
    must(/display:\s*none\s*!important/.test(rules('.sidebar-list.sidebar-filtering .proj-show-more')), '过滤态必须隐藏「展开更多」');
    const chev = rules('.proj-show-more[aria-expanded="true"] .proj-show-more-chevron');
    must(/transform:\s*rotate\(/.test(chev), 'aria-expanded=true 时箭头必须旋转（展开↔收起双态）');
    const btnCss = rules('.proj-show-more');
    must(/transition:/.test(btnCss) && /display:\s*flex/.test(btnCss), '按钮必须 flex 布局且有过渡');
    /* 按钮不可 overflow:hidden：渐隐条 ::before 是 top:-14px 悬在盒外，加了就被整个裁掉
       （浏览器实证：before 存在但不可见，上一轮截图里的「渐隐」是误读）。 */
    must(!/overflow:\s*hidden/.test(btnCss), '按钮不得 overflow:hidden（会裁掉盒外的 ::before 渐隐条）');
    must(/overflow:\s*hidden/.test(rules('.proj-show-more-text')), '文字子元素必须自己承担省略（overflow:hidden）');
    must(/color:\s*var\(--accent\)/.test(rules('.proj-show-more:hover')), '按钮悬停必须变主题色');
    const before = rules('.proj-show-more::before');
    must(/linear-gradient\(/.test(before) && /var\(--bg-sidebar\)/.test(before), '按钮上方必须有与侧栏同色的渐隐条');
    must(/opacity:\s*0/.test(rules('.proj-show-more:hover::before')), '悬停按钮时渐隐条必须移开');
    /* 按钮不得是 .sidebar-item（否则搜索过滤器会把它当会话行按标签过滤掉） */
    must(!/class="sidebar-item proj-show-more/.test(hist), '「展开更多」按钮不能带 .sidebar-item');
    return fails;
}


module.exports = { checkAll, DESKTOP, HIST, CSS };
