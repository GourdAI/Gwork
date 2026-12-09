/* 侧栏「分区搜索」契约的唯一口径实现（无 node:test 依赖，可被任意进程 require）。
   抽成独立模块的原因同 sidebar-proj-overflow-check.js：变异 harness 需要在子进程里复用
   同一份 checkAll；若把它留在 test 文件里，子进程 require 会连带执行 test() → 递归分叉。
   覆盖范围（2026-12 codereview 指出的测试缺口）：
     ① 两区互不影响（作用域按 id 隔离，只操作本区 box）
     ② 就地过滤不重建（输入只写内存态 + applySidebarSectionFilter，不 updateHistoryUI）
     ③ 无命中时标题行 + 搜索框常驻（否则没法清关键字）
     ④ Escape 关框 / 清除关键字小按钮 / Ctrl+K 聚焦或打开
     ⑤ 顶部全局搜索框已删除
     ⑥ 关闭复原干净（restoreSection 只清 inline，不用 .show()）
     ⑦ CSS：hover 显现 + .active 常显 + data-acts-hidden 隐藏清空/展开 + 触摸兜底
     ⑧ i18n 键齐全
   使用方：sidebar-section-search.test.js（主断言 + 变异必红）。 */
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DESKTOP = path.resolve(__dirname, '..', '..');
const LOCALES = path.join(DESKTOP, 'ui', 'locales');
const I18N_KEYS = ['search', 'search_clear', 'section_recent', 'section_groups', 'clear_all_recent', 'clear_all_workspaces'];

/* 抠出源码里真实存在的片段（抠不到即失败，防改名后空转） */
function slice(src, from, to) {
    const a = src.indexOf(from);
    assert.ok(a >= 0, '源码缺少片段: ' + from);
    const b = src.indexOf(to, a);
    assert.ok(b >= 0, '源码缺少片段: ' + to);
    return src.slice(a, b);
}

/* 纯函数级：把 sidebarSearchToggle / sidebarSearchSetKw / restoreSection / applySectionFilter
   原样抠出来，用最小桩执行——验证「只动本区」「就地过滤不重建」「关闭复原不写 .show()」。 */
function makeFns(hist, ui) {
    const toggleSrc = slice(hist, 'function sidebarSearchToggle(id) {', 'window.sidebarSearchToggle = sidebarSearchToggle;');
    const setKwSrc = slice(hist, 'function sidebarSearchSetKw(id, value) {', 'window.sidebarSearchSetKw = sidebarSearchSetKw;');
    const applySrc = slice(ui, 'function restoreSection($box) {', '/* app-history.js 的输入委派按区块调用');
    const stateSrc = slice(hist, 'var _sidebarSearch = {', 'function sidebarSearching(id)');
    return {
        toggleSrc, setKwSrc, applySrc,
        /* 构造一个带计数桩的沙箱：记录 updateHistoryUI 调用次数、applySidebarSectionFilter 的调用 id。 */
        sandbox() {
            const log = { redraws: 0, applied: [] };
            const scope = {
                _sidebarSearch: { recent: { open: false, kw: '' }, groups: { open: false, kw: '' } },
                historyList: null,
                requestAnimationFrame: (fn) => fn(),
                updateHistoryUI: () => { log.redraws++; },
                window: {}
            };
            const factory = new Function('scope', 'log',
                'var _sidebarSearch = scope._sidebarSearch; var historyList = scope.historyList; var requestAnimationFrame = scope.requestAnimationFrame;' +
                'var updateHistoryUI = scope.updateHistoryUI; var window = scope.window;' +
                stateSrc + toggleSrc + setKwSrc +
                'scope.sidebarSearchState = sidebarSearchState; scope.sidebarSearchKw = sidebarSearchKw; scope.sidebarSearchToggle = sidebarSearchToggle; scope.sidebarSearchSetKw = sidebarSearchSetKw;' +
                'return { sidebarSearchState: sidebarSearchState, sidebarSearchKw: sidebarSearchKw, sidebarSearchToggle: sidebarSearchToggle, sidebarSearchSetKw: sidebarSearchSetKw };');
            const fns = factory(scope, log);
            scope.window.applySidebarSectionFilter = (id) => { log.applied.push(id); };
            scope.window.sidebarSearchKw = fns.sidebarSearchKw;
            return { fns, scope, log };
        }
    };
}

function checkAll(dir) {
    const hist = fs.readFileSync(path.join(dir, 'ui', 'js', 'app-history.js'), 'utf8');
    const ui = fs.readFileSync(path.join(dir, 'ui', 'js', 'app-ui.js'), 'utf8');
    const css = fs.readFileSync(path.join(dir, 'ui', 'css', 'app.css'), 'utf8');
    const html = fs.readFileSync(path.join(dir, 'ui', 'index.html'), 'utf8');
    const fails = [];
    const must = (cond, msg) => { if (!cond) fails.push(msg); };
    /* 先剥注释再解析：规则前的块注释会被一起捕获进选择器串，导致「规则明明在却断言找不到」 */
    const cssNoCmt = css.replace(/\/\*[\s\S]*?\*\//g, '');

    /* ⑤ 顶部全局搜索框必须已删除（不能留着第二个入口） */
    must(!/id="sidebarSearchBar"/.test(html) && !/id="sidebarSearchBar"/.test(hist), 'index.html / app-history.js 不得再有全局 #sidebarSearchBar');
    must(!/id="sidebarSearchInput"/.test(html), 'index.html 不得再有全局 #sidebarSearchInput');

    /* ① 作用域隔离：状态按 id 分桶；toggle 只改本区（状态通过沙箱内的 sidebarSearchState 读取，
       不能读 scope 上的副本——var 拷贝后函数内改动不会写回副本） */
    must(/var _sidebarSearch = \{ recent: \{ open: false, kw: '' \}, groups: \{ open: false, kw: '' \} \};/.test(hist),
        '搜索状态必须按 recent / groups 分桶');
    must(/if \(!_sidebarSearch\[id\]\) _sidebarSearch\[id\] = \{ open: false, kw: '' \};/.test(hist), '未知 id 必须惰性建桶');
    const { sandbox } = makeFns(hist, ui);
    let sb = sandbox();
    const st = (id) => sb.fns.sidebarSearchState(id);
    sb.fns.sidebarSearchToggle('recent');
    must(st('recent').open === true && st('groups').open === false, 'toggle(recent) 只打开 recent 区');
    must(sb.log.redraws === 1, 'toggle 打开必须整表重绘一次（折叠段要进 DOM）');
    sb.fns.sidebarSearchToggle('groups');
    must(st('groups').open === true && st('recent').open === true, '两框可同时打开');
    sb.fns.sidebarSearchSetKw('recent', 'abc');
    must(st('recent').kw === 'abc' && st('groups').kw === '', 'setKw(recent) 只写 recent 的关键字');
    must(sb.log.redraws === 2, '输入关键字不得重绘（就地过滤）');
    must(JSON.stringify(sb.log.applied) === '["recent"]', '输入后只对本区调用 applySidebarSectionFilter');
    sb.fns.sidebarSearchSetKw('recent', 'abc');
    must(JSON.stringify(sb.log.applied) === '["recent"]', '关键字未变化不得重复过滤');
    sb.fns.sidebarSearchToggle('recent');
    must(st('recent').open === false && st('recent').kw === '', '关闭搜索框必须清空关键字');
    must(st('groups').open === true, '关闭 recent 不影响 groups');

    /* ② 输入不得重绘：input/keyup 委派只能走 sidebarSearchSetKw（就地），Escape 走 toggle */
    const inputHandler = slice(hist, "$(document).on('input', '.sidebar-section-search-input'", "$(document).on('click', '.sidebar-search-clear'");
    must(!/updateHistoryUI/.test(inputHandler), '输入事件委派不得 updateHistoryUI（会丢焦点/光标）');
    must(/e\.key === 'Escape'\) \{ sidebarSearchToggle\(/.test(inputHandler), 'Escape 必须关闭本区搜索框');

    /* ③ 无命中：标题行 + 搜索框常驻，只隐藏清空/展开全部（data-acts-hidden） */
    const syncFn = slice(hist, 'function syncWsGroupFilterVisibility() {', '/* 分区搜索框输入：捕获阶段收口');
    must(/var filtering = sidebarBoxFiltering\(groupsBox\);/.test(syncFn) && /var recentFiltering = sidebarBoxFiltering\(recentBox\);/.test(syncFn),
        '过滤态必须按区块分别判定（groups / recent 各自）');
    must(/historyList\.classList\.toggle\('sidebar-filtering', filtering\)/.test(syncFn), '.sidebar-filtering 只跟工作空间区的过滤态');
    must(/secTitle\.setAttribute\('data-acts-hidden', flags\[r\] \? '1' : '0'\)/.test(syncFn),
        '无命中时标题行 data-acts-hidden 按本区标记（标题行与搜索框本身常驻）');
    /* 只禁「选择器本身就是 .sidebar-section-title（可带 [data-section]）」的 display:none 规则；
       隐藏其子按钮（.sidebar-section-clear-btn / #expandAllBtn）的规则不在此列。 */
    must(!/^[^{}\n]*\.sidebar-section-title(\[data-section="[^"]*"\])?\s*\{[^}]*display:\s*none/m.test(cssNoCmt),
        'CSS 不得整段隐藏标题行（否则搜索框没了无法清关键字）');

    /* ④ Ctrl+K：已有搜索框聚焦，否则打开 recent 区 */
    const ctrlK = slice(ui, "e.key === 'k' || e.key === 'K'", "// Escape: close modals");
    must(/document\.querySelector\('\.sidebar-section-search-input'\)/.test(ctrlK) && /opened\.focus\(\)/.test(ctrlK), 'Ctrl+K 已有搜索框时必须聚焦');
    must(/window\.sidebarSearchToggle\('recent'\)/.test(ctrlK), 'Ctrl+K 无搜索框时打开 recent 区');

    /* ⑥ 关闭复原：restoreSection 只清 inline，不用 .show()（否则撑开溢出折叠） */
    const applySrc = slice(ui, 'function restoreSection($box) {', 'function applySectionFilter(id) {');
    must(!/\.show\(\)/.test(applySrc), 'restoreSection 不得用 .show()（会写 inline display:flex 撑开溢出折叠）');
    must(/\.css\('display', ''\)/.test(applySrc), 'restoreSection 必须清 inline display');
    must(/\$box\.removeAttr\('data-filtering'\)/.test(applySrc), 'restoreSection 必须移除 data-filtering');
    must(/applySectionFilter\('recent'\);\s*applySectionFilter\('groups'\);/.test(ui), 'reapplySidebarFilter 必须两区各自重放');
    must(/window\.applySidebarSectionFilter = function\(id\) \{ applySectionFilter\(id\); \};/.test(ui), 'applySidebarSectionFilter 必须按 id 委派');

    /* 清除关键字小按钮：清 input、setKw('')、回焦 */
    const clearHandler = slice(hist, "$(document).on('click', '.sidebar-search-clear'", '/* 分区清空');
    must(/input\.value = ''; sidebarSearchSetKw\(id, ''\); input\.focus\(\);/.test(clearHandler), '清除按钮必须清 input + setKw(空) + 回焦');

    /* 渲染：搜索框画在标题行之后、body 之前；open 时「对话」区全量渲染且不带折叠 */
    must(/html \+= recentHeaderHtml\(\);\s*html \+= sidebarSearchBarHtml\('recent'\);\s*html \+= '<div class="sidebar-recent"/.test(hist),
        'recent 区顺序必须：标题行 → 搜索框 → body');
    must(/html \+= sidebarSectionHead\('groups'[^\n]*\n\s*html \+= sidebarSearchBarHtml\('groups'\);\s*html \+= '<div class="sidebar-groups"/.test(hist),
        'groups 区顺序必须：标题行 → 搜索框 → body');
    must(/var showN = \(_recentExpanded \|\| sidebarSearchOpen\('recent'\)\) \? recentTotal : Math\.min\(RECENT_LIMIT, recentTotal\);/.test(hist),
        'recent 区搜索框打开时必须全量渲染（折叠段进 DOM 才搜得到）');
    must(/if \(sidebarSearchOpen\(id\)\) return false;/.test(hist), '搜索框打开时本区不得带 data-collapsed（CSS 会整段藏掉命中项）');
    must(/if \(!st\.open\) return '';/.test(hist), '搜索框未打开时不渲染');
    must(/if \(total > RECENT_LIMIT && !sidebarSearchOpen\('recent'\)\) \{/.test(hist), 'recent 区搜索框打开时不画「加载更多」');
    /* 「加载更多」已从标题行移到列表底部（2026-12 用户拍板：图标钮 + 毛玻璃），标题行右侧只剩 搜索 + 清空 */
    const headerFn = slice(hist, 'function recentHeaderHtml() {', '/* 「对话」区底部');
    must(!/section-more-btn/.test(headerFn), '「加载更多」不得画在标题行（只在列表底部）');
    must(/html \+= recentMoreBtnHtml\(recentTotal\);/.test(hist), '「加载更多」必须画在 .sidebar-recent 末尾（底部悬浮）');
    /* codereview P0：对话区按钮的隐藏必须跟【本区块】过滤态走。
       app-ui.js applySectionFilter 把 data-filtering="1" 写在【本区块 box】上，restoreSection 移除；
       若 CSS 改用全局 .sidebar-filtering（只跟工作空间区走），只搜工作空间时对话区按钮会被误杀。 */
    must(/\$box\.attr\('data-filtering', '1'\);/.test(ui), 'applySectionFilter 必须给本区块 box 打 data-filtering');
    must(/\.sidebar-recent\[data-filtering="1"\] > \.section-more-btn \{ display: none !important; \}/.test(cssNoCmt),
        '对话区按钮隐藏必须按 .sidebar-recent[data-filtering] 判定（不得用全局 sidebar-filtering）');
    must(!/\.sidebar-list\.sidebar-filtering[^{}]*\.section-more-btn/.test(cssNoCmt),
        '对话区按钮不得被全局 .sidebar-filtering 隐藏（只搜工作空间时会被误杀）');
    /* 两区按钮 id 全改 data-*，按 id 选会串区 */
    must(!/id="sidebarSectionSearchBtn"/.test(hist) && !/id="sidebarSectionClearBtn"/.test(hist), '两区共用按钮不得用 id（必须 data-*）');

    /* ⑦ CSS：hover 显现、.active 常显、data-acts-hidden 隐藏清空/展开、触摸兜底 */
    const rules = (sel) => {
        const out = [];
        const re = /(?<=\}|^)\s*([^{}@]+?)\s*\{([^{}]*)\}/gm;
        let m;
        while ((m = re.exec(cssNoCmt))) {
            const sels = m[1].split(',').map((s) => s.trim());
            if (sels.indexOf(sel) >= 0) out.push(m[2]);
        }
        return out.join('\n');
    };
    const base = rules('.sidebar-section-acts .sidebar-icon-btn');
    must(/opacity:\s*0/.test(base) && /visibility:\s*hidden/.test(base), '操作按钮默认隐藏（opacity+visibility 占位）');
    must(/opacity:\s*1/.test(rules('.sidebar-section-title:hover .sidebar-section-acts .sidebar-icon-btn')), '标题行 hover 必须显现按钮');
    must(/opacity:\s*1/.test(rules('.sidebar-section-acts .sidebar-icon-btn.active')), '搜索框已打开时搜索按钮必须常显（.active）');
    must(/display:\s*none/.test(rules('.sidebar-section-title[data-acts-hidden="1"] .sidebar-section-clear-btn')), '过滤态必须隐藏清空按钮');
    must(/display:\s*none/.test(rules('.sidebar-section-title[data-acts-hidden="1"] #expandAllBtn')), '过滤态必须隐藏展开全部');
    must(/@media \(hover: none\)[\s\S]{0,200}?\.sidebar-section-acts \.sidebar-icon-btn \{ opacity: 1; visibility: visible; \}/.test(cssNoCmt), '触摸设备（hover:none）按钮必须常显');
    must(/\.sidebar-search-bar\.sidebar-section-search \{ margin:/.test(cssNoCmt), '分区搜索框必须有独立样式（标题行正下方）');

    /* ⑧ i18n */
    for (const f of fs.readdirSync(LOCALES)) {
        const j = JSON.parse(fs.readFileSync(path.join(LOCALES, f), 'utf8'));
        for (const k of I18N_KEYS) {
            must(typeof j.app.sidebar[k] === 'string' && j.app.sidebar[k].length > 0, f + ' 缺 app.sidebar.' + k);
        }
        must(typeof j.app.search_history === 'string', f + ' 缺 app.search_history');
    }
    return fails;
}

module.exports = { checkAll, DESKTOP };
