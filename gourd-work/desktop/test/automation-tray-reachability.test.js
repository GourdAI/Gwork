'use strict';
/**
 * 【2026-12-18 回归锁】任务表单的底座（工具条 + 托盘）必须在弹层内常驻可见。
 *
 * 用户报障原文：「任务页面的这个权限控制也无法展开」。上一轮我把它归因成对话页那条
 * `overflow:hidden`（`.welcome-toolbar > .toolbar-left`），**是错的** —— 任务页托盘的类名是
 * `.composer-tray`，不在 `.toolbar-left` 里，那条规则碰不到它。真正的根因是**布局裁切**：
 *
 *   托盘在指令框**下方**，而弹层 body（#autoFormBody，`overflow-y:auto`）高度有限。
 *   指令框是自适应高度的（autoGrowPrompt，上限 320px），指令一长就把托盘顶出可视区。
 *   无头浏览器实测（真实鼠标事件 + elementFromPoint）：
 *     · 1280×860（应用默认窗口）+ 长指令：权限按钮中心被 `#autoFormFoot` 盖住 → 点不到
 *     · 1280×720 / 900×600：整个按钮落在视口外 → 连点都点不到
 *   `keepPanelInView()` 救不了：它在**面板已经打开之后**才把滚动条上推，
 *   而触发按钮在可视区外时根本走不到那一步（鸡生蛋）。
 *
 * 修法：工具条与托盘**都** sticky 到弹层 body 底部。只钉托盘会让托盘盖住正上方的工具条
 * （实测 + 号中心被 `#autoWsCurrent` 挡住）—— 修好权限控制、却把 + 号弄成同样的「展不开」。
 *
 * 本测试锁的是 CSS / JS 契约（jsdom 无布局引擎，行为面由浏览器实测覆盖：
 * 三宿主 × 3 窗口 × 指令长度 36/36、托盘可达性 16/16、交叉开面板 20/20 全通过）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.join(__dirname, '..', 'ui');
const css = fs.readFileSync(path.join(UI, 'css', 'automation.css'), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\/\*[\s\S]*?\*\//g, '');   // 注释里会引用规则原文，不剥离会误判
const jsRaw = fs.readFileSync(path.join(UI, 'js', 'app-automation.js'), 'utf8').replace(/^\uFEFF/, '');
/* ⚠ 断言 JS 契约时必须先剥离注释：本文件自己在注释里写了「刻意不用 `$(window).on('resize')`」，
   不剥离的话 doesNotMatch 会把**注释里的那句说明**当成真代码判红（自指误报）。 */
const js = jsRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function rules(source) {
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(source))) {
        const selector = m[1].trim();
        if (selector.startsWith('@')) continue;
        out.push({ selector, body: m[2] });
    }
    return out;
}

const inModal = r => r.selector.includes('.auto-modal-body');
const trayRules = rules(css).filter(r => inModal(r) && r.selector.includes('.composer-tray'));
const toolbarRules = rules(css).filter(r => inModal(r) && r.selector.includes('.auto-composer-toolbar'));

test('★ 回归锁：任务弹层内的托盘必须 sticky 贴底（否则长指令会把权限/工作空间挤出可视区）', () => {
    assert.ok(trayRules.length > 0, 'automation.css 必须有 `.auto-modal-body … .composer-tray` 规则');
    const sticky = trayRules.filter(r => /position\s*:\s*sticky/.test(r.body));
    assert.ok(sticky.length > 0,
        '弹层内托盘必须 position:sticky；否则指令框一长（上限 320px）托盘就被顶到 #autoFormBody 可视区外，' +
        '权限/工作空间/电脑控制三个触发按钮被 #autoFormFoot 盖住或落到视口外，用户点不到（=「无法展开」）。');
    for (const r of sticky) {
        assert.match(r.body, /bottom\s*:\s*0/, `sticky 托盘必须 bottom:0：${r.selector}`);
        assert.match(r.body, /background\s*:/,
            `sticky 托盘必须自带不透明底色，否则滚动内容会从它底下一字字透出来：${r.selector}`);
    }
});

test('★ 工具条也必须 sticky，且 bottom 走 --auto-tray-h（只钉托盘会盖住 + 号）', () => {
    assert.ok(toolbarRules.length > 0, 'automation.css 必须有 `.auto-modal-body … .auto-composer-toolbar` 规则');
    const sticky = toolbarRules.filter(r => /position\s*:\s*sticky/.test(r.body));
    assert.ok(sticky.length > 0,
        '工具条必须与托盘一起 sticky。只钉托盘时托盘会盖住正上方的工具条，' +
        '实测 1280×860 + 长指令下 + 号中心被 #autoWsCurrent 挡住 —— 把「权限展不开」换成「+ 号展不开」。');
    for (const r of sticky) {
        assert.match(r.body, /bottom\s*:\s*var\(--auto-tray-h/,
            `工具条的 bottom 必须走 var(--auto-tray-h)，写死像素会在托盘换行变高时重叠：${r.selector}`);
        assert.match(r.body, /background\s*:/, `sticky 工具条必须自带不透明底色：${r.selector}`);
    }
});

test('★ sticky 规则必须限定在弹层内 —— 欢迎页 / 对话页的托盘形态不受影响', () => {
    const stickyEverywhere = rules(css)
        .filter(r => /position\s*:\s*sticky/.test(r.body)
            && (r.selector.includes('.composer-tray') || r.selector.includes('.auto-composer-toolbar')));
    for (const r of stickyEverywhere) {
        assert.ok(r.selector.includes('.auto-modal-body'),
            `底座的 sticky 规则必须限定在 .auto-modal-body 内，否则会改到欢迎页 / 对话页：${r.selector}`);
    }
});

/**
 * 【P0 · 2026-12-18 实测发现】`position:sticky` **本身就会创建层叠上下文**（与 z-index 无关）。
 * 两件底座各自成为独立层叠上下文后，「谁在上」只按 DOM 顺序定：托盘在工具条之后 → 永远画在
 * 工具条之上。而工具条里藏着 `.plus-submenu`（技能 / 连接器二级面板，position:fixed; z-index:1200），
 * 实测 1280×860 + 长指令时面板中心与列表项全部被 composer-tray 盖住 —— 「点了技能没反应」。
 *
 * 单靠无条件 z-index 治不了：工具条抬高 → 托盘的权限下拉（向上弹、要盖住工具条）反被盖住；
 * 不抬 → 二级面板被托盘盖住。故必须**按谁开着谁来排**（`:has()` 条件提权）。
 */
test('★ 两件底座不得带无条件 z-index（sticky 自带层叠上下文，无条件提权必有一边被盖）', () => {
    for (const r of [...trayRules, ...toolbarRules]) {
        if (r.selector.includes(':has(')) continue;   // 条件提权是允许的
        assert.doesNotMatch(r.body, /z-index\s*:/,
            `底座的基础规则不得带 z-index —— sticky 已是层叠上下文，无条件提权会让另一侧的面板被盖住：${r.selector}`);
    }
});

test('★ 工具条有面板展开时必须抬到托盘之上（否则技能 / 连接器二级面板被托盘盖住）', () => {
    const hits = toolbarRules.filter(r => r.selector.includes(':has(') && /z-index\s*:\s*[1-9]/.test(r.body));
    assert.ok(hits.length > 0, '必须有一条 `.auto-composer-toolbar:has(…)` 的条件提权规则');
    const selectors = hits.map(r => r.selector).join(' ');
    for (const token of ['.plus-menu-wrap.open', '.model-selector.open']) {
        assert.ok(selectors.includes(token),
            `工具条提权必须覆盖 ${token} —— 技能/连接器二级面板（position:fixed）就住在这两个宿主里`);
    }
});

test('★ 托盘有面板展开时必须抬到工具条之上（它的下拉向上弹，要盖住工具条）', () => {
    const hits = trayRules.filter(r => r.selector.includes(':has(') && /z-index\s*:\s*[1-9]/.test(r.body));
    assert.ok(hits.length > 0, '必须有一条 `.composer-tray:has(…)` 的条件提权规则');
    const selectors = hits.map(r => r.selector).join(' ');
    for (const token of ['.access-selector.open', '.auto-ws-selector.open']) {
        assert.ok(selectors.includes(token), `托盘提权必须覆盖 ${token}`);
    }
    /* 托盘必须高于工具条：两者同时命中不可能（closeAutoPanels 互斥），
       但若数值反了，「权限下拉被工具条盖住」会重新出现。 */
    const trayZ = Math.max(...hits.map(r => Number(/z-index\s*:\s*(\d+)/.exec(r.body)[1])));
    const tbZ = Math.max(...toolbarRules
        .filter(r => r.selector.includes(':has(') && /z-index\s*:\s*(\d+)/.test(r.body))
        .map(r => Number(/z-index\s*:\s*(\d+)/.exec(r.body)[1])));
    assert.ok(trayZ > tbZ, `托盘提权（${trayZ}）必须高于工具条提权（${tbZ}）`);
});

test('★ 弹层 body 必须仍是唯一滚动容器（sticky 相对它定位）', () => {
    const m = /\.auto-modal-body\s*\{([^}]*)\}/.exec(css);
    assert.ok(m, '.auto-modal-body 规则必须存在');
    assert.match(m[1], /overflow-y\s*:\s*auto/, '弹层 body 必须保持 overflow-y:auto —— sticky 的滚动容器就是它');
});

test('★ 指令框自适应高度上限仍在（320px），底座靠 sticky 兜底而不是靠压扁输入框', () => {
    const m = /\.auto-composer-textarea\s*\{([^}]*)\}/.exec(css);
    assert.ok(m, '.auto-composer-textarea 规则必须存在');
    assert.match(m[1], /max-height\s*:\s*320px/,
        '指令框上限必须保留 320px —— 不要用「压扁输入框」来换取底座可见，那会牺牲长指令的可读性');
});

/* ───────────────────────── JS 侧契约 ───────────────────────── */

test('★ 托盘高度必须由实测写入 --auto-tray-h（CSS 兜底值只在首帧顶一下）', () => {
    assert.match(js, /function syncTrayHeightVar\(\)/, '必须有 syncTrayHeightVar()');
    const body = js.slice(js.indexOf('function syncTrayHeightVar()'));
    assert.match(body.slice(0, body.indexOf('\n    }')),
        /offsetHeight/, '必须用 offsetHeight 量高度（getBoundingClientRect 含 transform，弹层入场动画期间会量偏）');
    assert.match(body.slice(0, body.indexOf('\n    }')),
        /setProperty\('--auto-tray-h'/, "必须把高度写进 --auto-tray-h");
    /* 三个显式触发点缺一不可：ResizeObserver 只在「尺寸变化」时异步回调。 */
    assert.match(js, /syncTrayHeightVar\(\);\s*\n\s*observeTrayResize\(\);/,
        'showForm 渲染后必须同步量一次 + 挂观察器（首帧不能等异步回调）');
    assert.match(js, /\$\('#autoWsDropdown'\)\.html\(html\);\s*\n[\s\S]{0,200}?syncTrayHeightVar\(\);/,
        'renderWorkspaceUI 改写工作空间名称后必须重量（名称长短会让托盘换行）');
});

test('★ 托盘尺寸变化必须由 ResizeObserver 接管，且不得用 $(window).on("resize")', () => {
    assert.match(js, /new ResizeObserver\(/, '必须用 ResizeObserver 观察托盘');
    assert.doesNotMatch(js, /\$\(window\)\.on\(/,
        '本页的 $(…) 只接受视图内节点（事件一律委托到 #automationView）；' +
        '传 window 会直接抛错 —— 契约测试的 vm 沙箱如实复现了（32 条生命周期用例全红）。' +
        '且 resize 只覆盖窗口尺寸，收不到文字改写 / i18n / 字体加载导致的换行。');
});

test('★ 关闭弹层必须摘掉 ResizeObserver（否则强引用已销毁的表单节点 = 内存泄漏）', () => {
    /* 判据必须钉在 **closeModal 里那一次** unobserve，不能只断言「全文出现过 unobserve」——
       observeTrayResize 换目标时也会 unobserve 一次，只数次数会让「漏掉关闭时的清理」溜过去
       （第一版就是这样：删掉 closeModal 的清理后测试仍绿，变异验证抓到的）。 */
    const close = js.slice(js.indexOf('function closeModal()'));
    const body = close.slice(0, close.indexOf('\n    function '));
    assert.match(body, /trayResizeObserver\.unobserve\(/,
        'closeModal 必须 unobserve 托盘：ResizeObserver 对已脱离文档的节点仍持强引用，' +
        '表单每次重建都会漏一批节点。');
    assert.match(body, /trayResizeObserved = null/,
        '关闭后必须把 trayResizeObserved 置空，否则下次 observeTrayResize 会对着已销毁的节点比较');
    /* 清理必须发生在 empty() 之前：节点被清空后就取不到引用了。 */
    assert.ok(body.indexOf('unobserve(') < body.indexOf("$('#autoFormBody').empty()"),
        'unobserve 必须在 $(\'#autoFormBody\').empty() 之前');
});
