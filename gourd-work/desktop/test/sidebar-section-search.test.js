/* 契约：侧栏「分区搜索」——「对话」「工作空间」各自一个搜索框（标题行正下方），只搜本区块，
   两框可同时打开互不影响；输入就地过滤不重建；无命中时标题行 + 搜索框常驻；Escape 关框；
   Ctrl+K 聚焦/打开；顶部全局搜索框已删除。
   口径实现全部在 test/helpers/sidebar-section-search-check.js 的 checkAll(dir)（无 node:test
   依赖，可被子进程 require）；本文件只做：① 主断言 ② 变异必红 ③ 子进程复用自检。 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { checkAll, DESKTOP } = require('./helpers/sidebar-section-search-check.js');

test('侧栏分区搜索：全部口径', () => {
    const fails = checkAll(DESKTOP);
    assert.deepStrictEqual(fails, [], fails.join('\n'));
});

/* ---- 变异：每条变异都必须让 checkAll 变红（证明断言不是摆设）。
   沙箱手法同 sidebar-proj-overflow.test.js：复制 ui/ 到临时目录，只在沙箱里变异，
   权威源零写入（node --test 按文件并行，直接改权威源会让别的测试读到被改坏的文件）。 */
const os = require('node:os');
function makeSandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gourd-sbss-'));
    fs.cpSync(path.join(DESKTOP, 'ui'), path.join(dir, 'ui'), { recursive: true });
    return dir;
}
const HIST = 'js/app-history.js';
const UI = 'js/app-ui.js';
const CSS = 'css/app.css';
const HTML = 'index.html';
const MUTANTS = [
    /* 状态隔离 */
    ['两区共用一个状态桶', HIST, "var _sidebarSearch = { recent: { open: false, kw: '' }, groups: { open: false, kw: '' } };", "var _sidebarSearch = { recent: { open: false, kw: '' } }; var _g = { open: false, kw: '' };", /搜索状态必须按 recent \/ groups 分桶/],
    ['惰性建桶丢失（未知 id 崩）', HIST, "if (!_sidebarSearch[id]) _sidebarSearch[id] = { open: false, kw: '' };", "", /未知 id 必须惰性建桶/],
    /* toggle 行为 */
    ['关闭搜索框不清关键字', HIST, "if (!st.open) st.kw = '';", "", /关闭搜索框必须清空关键字/],
    ['打开搜索框不重绘（折叠段搜不到）', HIST, "st.open = !st.open;\n    if (!st.open) st.kw = '';\n    updateHistoryUI();", "st.open = !st.open;\n    if (!st.open) st.kw = '';", /toggle 打开必须整表重绘一次/],
    /* 输入就地过滤 */
    ['输入触发重绘（丢焦点）', HIST, "if (changed && typeof window.applySidebarSectionFilter === 'function') window.applySidebarSectionFilter(id);", "if (changed) { updateHistoryUI(); }", /输入关键字不得重绘/],
    ['输入不分 changed（每次都过滤）', HIST, "if (changed && typeof window.applySidebarSectionFilter === 'function') window.applySidebarSectionFilter(id);", "if (typeof window.applySidebarSectionFilter === 'function') window.applySidebarSectionFilter(id);", /关键字未变化不得重复过滤/],
    ['输入委派里 updateHistoryUI', HIST, "$(document).on('input', '.sidebar-section-search-input', function () {\n    sidebarSearchSetKw(this.getAttribute('data-search-section'), this.value);\n});", "$(document).on('input', '.sidebar-section-search-input', function () {\n    sidebarSearchSetKw(this.getAttribute('data-search-section'), this.value);\n    updateHistoryUI();\n});", /输入事件委派不得 updateHistoryUI/],
    ['Escape 不关框', HIST, "if (e.key === 'Escape') { sidebarSearchToggle(this.getAttribute('data-search-section')); return; }", "", /Escape 必须关闭本区搜索框/],
    ['清除按钮不清关键字', HIST, "if (input) { input.value = ''; sidebarSearchSetKw(id, ''); input.focus(); }", "if (input) { input.value = ''; input.focus(); }", /清除按钮必须清 input/],
    /* 过滤态按区判定 */
    ['过滤态改回全局口径', HIST, "var recentFiltering = sidebarBoxFiltering(recentBox);", "var recentFiltering = sidebarBoxFiltering(recentBox) || sidebarBoxFiltering(groupsBox);", /两框可同时打开|过滤态必须按区块分别判定/],
    ['标题行 data-acts-hidden 不打标', HIST, "if (secTitle) secTitle.setAttribute('data-acts-hidden', flags[r] ? '1' : '0');", "", /无命中时标题行 data-acts-hidden/],
    /* Ctrl+K */
    ['Ctrl+K 不聚焦已有框', UI, "var opened = document.querySelector('.sidebar-section-search-input');\n        if (opened) {\n            opened.focus();", "var opened = null;\n        if (opened) {\n            opened.focus();", /Ctrl\+K 已有搜索框时必须聚焦/],
    ['Ctrl+K 无框时不打开', UI, "window.sidebarSearchToggle('recent');", "", /Ctrl\+K 无搜索框时打开 recent 区/],
    /* 关闭复原 */
    ['restoreSection 用 .show() 复原（撑开溢出折叠）', UI, "$box.find('.sidebar-item, .proj-node, .proj-sessions, .ws-flat, .ws-group, .ws-group-global')\n            .css('display', '');", "$box.find('.sidebar-item, .proj-node, .proj-sessions, .ws-flat, .ws-group, .ws-group-global')\n            .show();", /restoreSection 不得用 \.show\(\)|restoreSection 必须清 inline display/],
    ['restoreSection 不移除 data-filtering', UI, "$box.removeAttr('data-filtering');", "", /restoreSection 必须移除 data-filtering/],
    ['reapply 只重放一区', UI, "applySectionFilter('recent');\n        applySectionFilter('groups');", "applySectionFilter('recent');", /reapplySidebarFilter 必须两区各自重放/],
    /* 渲染顺序与全量渲染 */
    ['recent 搜索框画在标题行之前', HIST, "html += recentHeaderHtml();\n        html += sidebarSearchBarHtml('recent');", "html += sidebarSearchBarHtml('recent');\n        html += recentHeaderHtml();", /recent 区顺序必须/],
    ['groups 搜索框画在 body 之后', HIST, "html += sidebarSearchBarHtml('groups');\n        html += '<div class=\"sidebar-groups\"'", "html += '<div class=\"sidebar-groups\"'\n        html += sidebarSearchBarHtml('groups');", /groups 区顺序必须/],
    ['recent 区搜索框打开仍折叠渲染', HIST, "var showN = (_recentExpanded || sidebarSearchOpen('recent')) ? recentTotal : Math.min(RECENT_LIMIT, recentTotal);", "var showN = _recentExpanded ? recentTotal : Math.min(RECENT_LIMIT, recentTotal);", /recent 区搜索框打开时必须全量渲染/],
    ['搜索框打开仍带 data-collapsed', HIST, "if (sidebarSearchOpen(id)) return false;", "", /搜索框打开时本区不得带 data-collapsed/],
    ['搜索框未打开也渲染', HIST, "if (!st.open) return '';", "", /搜索框未打开时不渲染/],
    ['搜索态仍画「展开更多」', HIST, "if (total > RECENT_LIMIT && !sidebarSearchOpen('recent')) {", "if (total > RECENT_LIMIT) {", /recent 区搜索框打开时不画「加载更多」/],
    /* 「加载更多」不得回到标题行（2026-12 用户拍板：底部图标钮） */
    ['加载更多塞回标题行', HIST, "function recentHeaderHtml() {\n    return sidebarSectionHead('recent', 'app.sidebar.section_recent',", "function recentHeaderHtml() {\n    return sidebarSectionHead('recent', 'app.sidebar.section_recent',\n        '<button type=\"button\" class=\"section-more-btn\" data-act=\"recent-toggle\"></button>' +", /「加载更多」不得画在标题行/],
    ['加载更多不画在列表底部', HIST, "html += recentMoreBtnHtml(recentTotal);", "", /「加载更多」必须画在 \.sidebar-recent 末尾/],
    /* codereview P0：对话区按钮隐藏必须按本区块 data-filtering，不得用全局 sidebar-filtering */
    ['对话区按钮改回全局 sidebar-filtering 隐藏（P0 回归）', CSS, '.sidebar-groups[data-filtering="1"] .proj-show-more,\n.sidebar-recent[data-filtering="1"] > .section-more-btn { display: none !important; }', '.sidebar-list.sidebar-filtering .proj-show-more,\n.sidebar-list.sidebar-filtering .section-more-btn { display: none !important; }', /对话区按钮不得被全局 \.sidebar-filtering 隐藏|对话区按钮隐藏必须按/],
    ['applySectionFilter 不打 data-filtering', UI, "$box.attr('data-filtering', '1');", "", /applySectionFilter 必须给本区块 box 打 data-filtering/],
    /* 两区按钮改回 id（串区） */
    ['搜索按钮改回 id', HIST, "+ ' data-section-search=\"' + id + '\" data-i18n-title=\"app.sidebar.search\"", "+ ' id=\"sidebarSectionSearchBtn\" data-section-search=\"' + id + '\" data-i18n-title=\"app.sidebar.search\"", /两区共用按钮不得用 id/],
    /* 顶部全局搜索框复活 */
    ['index.html 复活全局搜索框', HTML, '<body data-theme="light">', '<body data-theme="light">\n<div id="sidebarSearchBar"></div>', /不得再有全局 #sidebarSearchBar/],
    /* CSS */
    ['操作按钮默认常显', CSS, ".sidebar-section-acts .sidebar-icon-btn { opacity: 0; visibility: hidden;", ".sidebar-section-acts .sidebar-icon-btn { opacity: 1; visibility: visible;", /操作按钮默认隐藏/],
    ['hover 不显现', CSS, ".sidebar-section-title:hover .sidebar-section-acts .sidebar-icon-btn,\n.sidebar-section-title:focus-within .sidebar-section-acts .sidebar-icon-btn,\n.sidebar-section-acts .sidebar-icon-btn.active { opacity: 1; visibility: visible; }", ".sidebar-section-title:focus-within .sidebar-section-acts .sidebar-icon-btn,\n.sidebar-section-acts .sidebar-icon-btn.active { opacity: 1; visibility: visible; }", /标题行 hover 必须显现按钮/],
    ['active 不常显（关不掉搜索框）', CSS, ".sidebar-section-acts .sidebar-icon-btn.active { opacity: 1; visibility: visible; }", ".sidebar-section-acts .sidebar-icon-btnactivex { opacity: 1; visibility: visible; }", /搜索框已打开时搜索按钮必须常显/],
    ['过滤态不隐藏清空按钮', CSS, ".sidebar-section-title[data-acts-hidden=\"1\"] .sidebar-section-clear-btn,\n.sidebar-section-title[data-acts-hidden=\"1\"] #expandAllBtn { display: none; }", ".sidebar-section-title[data-acts-hidden=\"1\"] #expandAllBtn { display: none; }", /过滤态必须隐藏清空按钮/],
    ['过滤态不隐藏展开全部', CSS, ".sidebar-section-title[data-acts-hidden=\"1\"] .sidebar-section-clear-btn,\n.sidebar-section-title[data-acts-hidden=\"1\"] #expandAllBtn { display: none; }", ".sidebar-section-title[data-acts-hidden=\"1\"] .sidebar-section-clear-btn { display: none; }", /过滤态必须隐藏展开全部/],
    ['触摸设备按钮不常显', CSS, "@media (hover: none) {\n    .sidebar-section-acts .sidebar-icon-btn { opacity: 1; visibility: visible; }\n}", "", /触摸设备/],
    ['分区搜索框样式丢失', CSS, ".sidebar-search-bar.sidebar-section-search { margin: 2px 4px 6px; }", "", /分区搜索框必须有独立样式/]
];

for (const [name, relFile, from, to, expect] of MUTANTS) {
    test('变异必红：' + name, () => {
        const sandbox = makeSandbox();
        let fails = [];
        try {
            const file = path.join(sandbox, 'ui', relFile);
            /* 沙箱副本先归一成 LF 再匹配：仓库 blob 是 LF，Windows 本地靠 autocrlf 才是 CRLF。 */
            const orig = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
            assert.ok(orig.indexOf(from) >= 0, '变异锚点不存在: ' + from.slice(0, 60));
            fs.writeFileSync(file, orig.replace(from, to));
            fails = checkAll(sandbox);
        } finally {
            fs.rmSync(sandbox, { recursive: true, force: true });
        }
        assert.ok(fails.some((f) => expect.test(f)), '变异未被捕获: ' + name + ' fails=' + JSON.stringify(fails));
    });
}

/* 变异 harness 自检：checkAll 必须能被独立进程 require 并返回 0 条失败。
   helper 模块不含 test()，子进程 require 不会递归执行测试。 */
test('checkAll 可被外部进程复用（变异 harness 自检）', () => {
    const helper = path.join(__dirname, 'helpers', 'sidebar-section-search-check.js');
    const script = path.join(__dirname, '..', '..', '.tmp', 'check-all-section-search-probe.js');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, 'const m=require(' + JSON.stringify(helper) + ');process.stdout.write(String(m.checkAll(' + JSON.stringify(DESKTOP) + ').length));');
    try {
        const out = execFileSync(process.execPath, [script], { encoding: 'utf8' });
        assert.strictEqual(out.trim(), '0');
    } finally {
        fs.rmSync(script, { force: true });
    }
});
