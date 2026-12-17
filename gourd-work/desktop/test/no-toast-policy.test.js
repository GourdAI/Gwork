/**
 * 「全端禁 toast」回归锁（2026-12-15 用户明令）。
 *
 * ── 用户原话 ──────────────────────────────────────────────────────────────
 * 「我之前不是说了嘛，不要再展示这些提示消息了，怎么现在还是有，抓紧排查统一删除」
 *
 * ── 为什么这次会漏 ────────────────────────────────────────────────────────
 * 移动端（gourd-work-app）早在 2026-11-30 就按同一口径把 uni.showToast 全量清零，
 * 并有 verify-mobile-fixes.cjs 的扫描锁；但 **PC 端从来没清过** —— app-base.js 的
 * showToast 一直在 body 上插 `.toast-container` > `.toast-item`，PC 上任何操作反馈
 * （开关切换 / 保存成功 / 校验失败 / 发送提示……）都会在顶部弹一条 3 秒横条。
 *
 * ── 本锁钉什么 ────────────────────────────────────────────────────────────
 *  ① 行为级（唯一真判据）：把 app-base.js 的 showToast / layAlert / fallbackAlert
 *     抽出来在【真 jQuery 语义 + 真 DOM 记账桩】里跑，断言三者【一个节点都不建】。
 *     光断言源码里「没有 toast-container 字符串」是恒真的 —— 换成 innerHTML 拼装
 *     或 createElement 就绕过去了，这里按 DOM 记账判。
 *  ② 出口封死：ui/js 全仓不得再出现 layer.msg / lay.msg（layer 系的自动消失提示条）。
 *     保留的是 layer.open（风险确认框 / 二次确认框）—— 那是用户必须做决定的门。
 *  ③ 样式同删：.toast-container / .toast-item / .kd-fallback-toast / .kd-layer-msg
 *     不得在 CSS 里复活（留着样式 = 给后来人留了「加个 div 就能弹」的入口）。
 *  ④ 护栏自检：扫描范围与 DOM 桩本身被改坏时必须判红（否则 ①②③ 是假绿灯）。
 *
 * ── 为什么 showToast 保留签名而不是删掉 ───────────────────────────────────
 * 全仓约 200 个调用点分布在 20+ 个模块里，逐个删调用会漏，还会把「操作失败」
 * 这类分支改出空函数体。保留签名 + 只写控制台：调用方的分支结构、return/rollback
 * 语义完全不变，只是界面上不再有东西。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const JS_DIR = path.join(UI, 'js');
const CSS_DIR = path.join(UI, 'css');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

/* 我们自己写的源（排除 vendored / 压缩产物，与 locale-parity 同一口径） */
function ownScripts() {
    return fs.readdirSync(JS_DIR)
        .filter(f => f.endsWith('.js') && !f.endsWith('.min.js'))
        .map(f => ({ file: f, src: read(path.join(JS_DIR, f)) }));
}
function ownCss() {
    return fs.readdirSync(CSS_DIR)
        .filter(f => f.endsWith('.css'))
        .map(f => ({ file: f, src: read(path.join(CSS_DIR, f)) }));
}

/* 剥块注释：注释里的历史说明（提到 toast-container 之类的字样）不算实现 */
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');

/* 按花括号配平抽函数体（与 send-wait-feedback.test.js 的 extractFn 同实现） */
function extractFn(src, name) {
    const clean = stripComments(src);
    const i = clean.indexOf('function ' + name + '(');
    assert.ok(i >= 0, '函数缺失: ' + name);
    const open = clean.indexOf('{', i);
    let d = 1, j = open + 1;
    while (j < clean.length && d > 0) {
        if (clean[j] === '{') d++;
        else if (clean[j] === '}') d--;
        j++;
    }
    return clean.slice(i, j);
}

/* ── DOM 记账桩：任何「建节点 / 插进 body / 写 HTML」的动作都会被记下来 ──────
   不追求 DOM 完整性，只保证「一旦实现想往界面上放东西，必然留下痕迹」。

   【为什么选择器入参也要记账】实测漏抓过两种最自然的写法：
     $('body').append('<div class="toast-item">x</div>')   ← 选择器 + HTML 字符串
     $('body').html('<div class="toast-item">x</div>')
   原桩对「选择器入参」一律返回空集合且不记账，上面两行都判绿——护栏形同虚设。
   现在：凡是带 HTML 片段的 append/html/prepend/before/after 都要留痕，
   桩自检（⑦）逐条反证，桩坏了必须判红。 */
function makeDomProbe() {
    const created = [];
    const bodyAppended = [];
    const htmlWrites = [];
    const makeNode = tag => ({
        tagName: String(tag).toUpperCase(),
        className: '',
        innerHTML: '',
        textContent: '',
        style: {},
        children: [],
        appendChild(c) { this.children.push(c); return c; },
        setAttribute() {},
        remove() {}
    });
    const document = {
        createElement(tag) { const n = makeNode(tag); created.push(n); return n; },
        createTextNode(txt) { const n = makeNode('#text'); n.textContent = txt; created.push(n); return n; },
        body: {
            appendChild(n) { bodyAppended.push(n); return n; },
            insertBefore(n) { bodyAppended.push(n); return n; },
            insertAdjacentHTML(pos, html) { htmlWrites.push(String(html)); return n_noop(); },
            innerHTML: ''
        },
        addEventListener() {},
        removeEventListener() {}
    };
    function n_noop() { return makeNode('#frag'); }
    /* jQuery 桩：$('<div>') 建节点、.append/.html/.addClass 全部记账 */
    const $ = function (sel) {
        if (typeof sel === 'string' && sel.trim().startsWith('<')) {
            const tag = (sel.match(/<\s*([a-zA-Z][\w-]*)/) || [, 'div'])[1];
            const node = makeNode(tag);
            created.push(node);
            const api = {
                0: node, length: 1,
                addClass(c) { node.className += ' ' + c; return api; },
                attr() { return api; },
                html(h) { if (h !== undefined) node.innerHTML = h; return api; },
                text(t) { if (t !== undefined) node.textContent = t; return api; },
                css() { return api; },
                append() { bodyAppended.push(node); return api; },
                appendTo() { bodyAppended.push(node); return api; },
                prepend() { bodyAppended.push(node); return api; },
                before() { bodyAppended.push(node); return api; },
                after() { bodyAppended.push(node); return api; },
                on() { return api; },
                remove() { return api; },
                find() { return api; },
                eq() { return api; },
                show() { return api; },
                hide() { return api; },
                fadeIn() { return api; },
                fadeOut() { return api; }
            };
            return api;
        }
        /* 选择器 / 节点入参：一律当空集合（弹层宿主不存在时实现也必须不弹），
           但【写入型操作一律记账】——否则 $('body').append('<div>…</div>') 直接绕过护栏。 */
        const empty = {
            0: undefined, length: 0,
            addClass() { return empty; }, attr() { return empty; },
            html(h) { if (h !== undefined) htmlWrites.push(String(h)); return empty; },
            text() { return empty; }, css() { return empty; },
            append(c) { if (c !== undefined && c !== null) htmlWrites.push(String(c)); return empty; },
            appendTo() { return empty; },
            prepend(c) { if (c !== undefined && c !== null) htmlWrites.push(String(c)); return empty; },
            before(c) { if (c !== undefined && c !== null) htmlWrites.push(String(c)); return empty; },
            after(c) { if (c !== undefined && c !== null) htmlWrites.push(String(c)); return empty; },
            on() { return empty; }, remove() { return empty; }, find() { return empty; },
            eq() { return empty; }, show() { return empty; }, hide() { return empty; },
            fadeIn() { return empty; }, fadeOut() { return empty; }
        };
        return empty;
    };
    $.ajax = () => ({ done() { return this; }, fail() { return this; }, always() { return this; } });
    return { document, $, created, bodyAppended, htmlWrites };
}

/* 在桩环境里真跑一个函数，返回 DOM 痕迹 + 控制台日志 */
function runFn(fnSrc, fnName, extra) {
    const probe = makeDomProbe();
    const logs = [];
    const consoleStub = { log: (...a) => logs.push(a.join(' ')), warn: (...a) => logs.push(a.join(' ')), error: (...a) => logs.push(a.join(' ')) };
    const sandbox = Object.assign({
        document: probe.document,
        $: probe.$,
        jQuery: probe.$,
        console: consoleStub,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        escapeHtml: s => String(s),
        GourdI18n: { t: k => k },
        /* layer 存在且功能完整：即使实现想弹 layer.msg，桩也会把它记成「弹层调用」 */
        layer: { msg: (...a) => { logs.push('LAYER_MSG_CALLED ' + JSON.stringify(a)); }, open: () => 1, close() {} },
        layui: { layer: { msg: (...a) => { logs.push('LAYER_MSG_CALLED ' + JSON.stringify(a)); }, open: () => 1, close() {} } },
        lay: { msg: (...a) => { logs.push('LAY_MSG_CALLED ' + JSON.stringify(a)); } }
    }, extra || {});
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fnSrc + '\nthis.__fn = ' + fnName + ';', sandbox);
    sandbox.__fn('电脑控制已开启，AI 现在可以操作你的电脑', 'warning');
    return { probe, logs };
}

/* ══ ① 行为级：三个提示出口一个节点都不建 ═══════════════════════════════ */

test('① app-base.js 的 showToast / layAlert / fallbackAlert 不得在界面上产生任何节点', () => {
    const base = read(path.join(JS_DIR, 'app-base.js'));
    for (const name of ['showToast', 'layAlert', 'fallbackAlert']) {
        const fnSrc = extractFn(base, name);
        const { probe, logs } = runFn(fnSrc, name);

        assert.deepEqual(probe.created.map(n => n.tagName), [],
            name + ' 不得 createElement / $("<tag>") 建任何节点');
        assert.deepEqual(probe.bodyAppended.map(n => n.tagName), [],
            name + ' 不得往 body（或任何宿主）插节点');
        assert.equal(probe.document.body.innerHTML, '',
            name + ' 不得写 body.innerHTML');
        assert.deepEqual(probe.htmlWrites, [],
            name + ' 不得用 $(\'body\').append(html) / .html() / insertAdjacentHTML 往界面上写内容');
        assert.ok(!logs.some(l => /LAYER_MSG_CALLED|LAY_MSG_CALLED/.test(l)),
            name + ' 不得回落 layer.msg / lay.msg：' + logs.filter(l => /LAYER_MSG/.test(l)).join(' | '));
        /* 只写控制台：这是保留签名后唯一允许的副作用 */
        assert.ok(logs.length >= 1, name + ' 应把消息写进控制台（便于排查），实际一条都没写');
    }
});

test('② 提示消息的实现必须是「只写控制台」——不得含任何 DOM / 弹层 API', () => {
    const base = stripComments(read(path.join(JS_DIR, 'app-base.js')));
    for (const name of ['showToast', 'layAlert', 'fallbackAlert']) {
        const body = extractFn(base, name);
        for (const banned of ['createElement', "$('<", 'innerHTML', 'appendChild', 'append(', 'lay.msg', 'layer.msg', 'insertAdjacent']) {
            assert.ok(!body.includes(banned),
                name + ' 不得含 ' + banned + '（提示消息一律不上界面）：' + body.replace(/\s+/g, ' ').slice(0, 120));
        }
    }
});

/* ══ ② 出口封死：全仓不得再有 layer.msg / lay.msg ═══════════════════════ */

test('③ ui/js 全仓不得出现 layer.msg / lay.msg（layer 系自动消失提示条）', () => {
    const offenders = [];
    for (const { file, src } of ownScripts()) {
        const clean = stripComments(src);
        const lines = clean.split(/\r?\n/);
        lines.forEach((line, i) => {
            if (/\b(?:layer|lay)\.msg\s*\(/.test(line)) offenders.push(file + ':' + (i + 1) + '  ' + line.trim());
        });
    }
    assert.deepEqual(offenders, [],
        '提示消息出口复活（用户明令全端禁 toast）：\n  ' + offenders.join('\n  '));
});

test('④ ui/js 全仓不得再自建 toast 节点（toast-container / toast-item / kd-fallback-toast）', () => {
    const offenders = [];
    for (const { file, src } of ownScripts()) {
        const clean = stripComments(src);
        const lines = clean.split(/\r?\n/);
        lines.forEach((line, i) => {
            if (/\b(?:toast-container|toast-item|kd-fallback-toast)\b/.test(line)) {
                offenders.push(file + ':' + (i + 1) + '  ' + line.trim());
            }
        });
    }
    assert.deepEqual(offenders, [],
        '自建 toast 节点复活：\n  ' + offenders.join('\n  '));
});

/* ══ ③ 样式同删 ═══════════════════════════════════════════════════════ */

test('⑤ CSS 里不得复活提示消息样式（.toast-container / .toast-item / .kd-fallback-toast / .kd-layer-msg）', () => {
    const offenders = [];
    for (const { file, src } of ownCss()) {
        const clean = stripComments(src);
        const lines = clean.split(/\r?\n/);
        lines.forEach((line, i) => {
            if (/\.(?:toast-container|toast-item|kd-fallback-toast|kd-layer-msg)\b/.test(line)) {
                offenders.push(file + ':' + (i + 1) + '  ' + line.trim());
            }
        });
    }
    assert.deepEqual(offenders, [],
        '提示消息样式复活：\n  ' + offenders.join('\n  '));
});

/* ══ ④ 保留项：确认框不是提示消息，必须还在 ═══════════════════════════ */

test('⑥ 保留的两类弹窗必须还在（风险确认框 layer.open + .access-confirm / 二次确认 layConfirm）', () => {
    const base = stripComments(read(path.join(JS_DIR, 'app-base.js')));
    assert.match(base, /function layConfirm\(/, '二次确认框（用户必须做决定的门）不得被误删');
    assert.match(base, /lay\.open\(/, 'layConfirm 必须仍走 layer.open');
    /* 【2026-12-17】风险确认框本体已收敛到公共层 app-composer-kit.js（聊天页开关与
       定时任务页开关共用同一份），断言跟随**归属**而不是文件位置：
       - 公共层必须仍走 layer.open（保留的是「用户必须做决定的门」，不是提示条）；
       - app-computer-use.js 不得自己再造一个确认框（否则两页确认门会漂移）。 */
    const kit = stripComments(read(path.join(JS_DIR, 'app-composer-kit.js')));
    assert.match(kit, /layer\.open\(/, '电脑控制风险确认框必须仍走 layer.open');
    assert.match(kit, /access-confirm/, '风险确认框内容必须仍挂 .access-confirm');
    assert.match(kit, /access-allow-btn" disabled/, '确认按钮初始必须禁用（勾选才放开）');
    const computer = stripComments(read(path.join(JS_DIR, 'app-computer-use.js')));
    assert.doesNotMatch(computer, /layer\.open\(/, '确认框本体只能在公共层，本文件不得再造一份');
    assert.match(computer, /GourdComposerKit\.openComputerConfirm/, '本文件必须复用公共层确认门');
    const appCss = stripComments(read(path.join(CSS_DIR, 'app.css')));
    assert.match(appCss, /\.access-confirm\s*\{/, '.access-confirm 样式不得被误删');
});

/* ══ ⑤ 护栏自检：扫描范围 / DOM 桩被改坏时必须判红 ══════════════════════ */

test('⑦ 护栏自检：扫描范围与 DOM 记账桩都真的在生效（否则 ①–⑤ 是假绿灯）', () => {
    const scripts = ownScripts();
    assert.ok(scripts.length >= 30, 'ui/js 源文件数量异常（仅 ' + scripts.length + '），扫描范围可能被改坏');
    assert.ok(scripts.some(s => s.file === 'app-base.js'), 'app-base.js 必须落在扫描范围内');
    assert.ok(ownCss().length >= 5, 'ui/css 文件数量异常');

    /* DOM 桩必须能抓到「建节点 / 插 body / 写 innerHTML / 调 layer.msg」这四类动作。
       桩一旦失效（返回空集合、不记账），行为级断言就恒真 —— 这里逐条反证。 */
    const leaky = [
        'function __probe(){ var el = document.createElement("div"); document.body.appendChild(el); }',
        'function __probe(){ document.body.innerHTML = "<div class=\\"toast-item\\">x</div>"; }',
        'function __probe(){ var $n = $("<div>"); $n.addClass("toast-item"); $("body").append($n); }',
        'function __probe(){ layer.msg("x", { time: 3000 }); }',
        'function __probe(){ lay.msg("x"); }',
        /* 2026-12-15 实测漏抓的两种最自然写法（曾判绿 → 护栏形同虚设），必须留痕 */
        'function __probe(){ $("body").append(\'<div class="toast-item">x</div>\'); }',
        'function __probe(){ $("body").html(\'<div class="toast-item">x</div>\'); }',
        'function __probe(){ document.body.insertAdjacentHTML("beforeend", "<div class=\\"toast-item\\">x</div>"); }'
    ];
    for (const src of leaky) {
        const { probe, logs } = runFn(src, '__probe');
        const caught = probe.created.length > 0
            || probe.bodyAppended.length > 0
            || probe.document.body.innerHTML !== ''
            || probe.htmlWrites.length > 0
            || logs.some(l => /LAYER_MSG_CALLED|LAY_MSG_CALLED/.test(l));
        assert.ok(caught, 'DOM 桩漏抓了「上界面」动作（护栏形同虚设）：' + src);
    }

    /* 反向：确实什么都不做的实现不能被误判为「上了界面」 */
    const { probe, logs } = runFn('function __probe(msg){ console.log("[toast] " + msg); }', '__probe');
    assert.equal(probe.created.length, 0);
    assert.equal(probe.bodyAppended.length, 0);
    assert.equal(probe.document.body.innerHTML, '');
    assert.equal(probe.htmlWrites.length, 0);
    assert.ok(!logs.some(l => /LAYER_MSG_CALLED|LAY_MSG_CALLED/.test(l)));
});
