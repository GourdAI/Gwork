/**
 * 共享测试桩：把「极简假 DOM」接到**真实的全局委托层**上。
 *
 * 【为什么需要它】2026-12-30 内存治理把消息流里「每张卡/每按钮一份监听器」改成
 * app-event-delegate.js 在 document 上一份委托（实测 jsEventListeners 2,479 → 17,792）。
 * 于是 turn-batch / turn-batch-window / turn-compact 三个用假 DOM 的契约测试里
 * `node.click()` 不再命中节点自身的 _listeners —— 那不是产品缺陷，是桩没有事件派发链。
 *
 * 本 helper 只做三件事，**不复制任何产品逻辑**：
 *   1. 给假 DOM 节点补 `closest(sel)`（委托层用它找宿主卡/按钮）；
 *   2. 让 `global.document.addEventListener` 真的登记委托处理器，并把 `node.click()`
 *      接到真实 app-event-delegate 的派发链上（节点自身监听 → 冒泡到 document）；
 *   3. 用 Proxy 包住 document.createElement，使**模块内部新建的节点**（摘要 toggle /
 *      批次盖子）也自动带上 closest/click —— 调用方的 el 工厂无需改动。
 *
 * 动作表（GourdMsgActions）按 app-message.js 末尾登记的同名同口径装配：批次盖子走
 * 真实 GourdTurnDisplay.toggleBatchHeader，整轮摘要是与产品一致的两句类切换。
 *
 * 用法（在 global.document 赋值之后调用一次）：
 *   require('./helpers/delegate-stub.js').install({ el: el, batch: api });
 */
'use strict';
const path = require('node:path');

const delegate = require(path.join(__dirname, '..', '..', 'ui', 'js', 'app-event-delegate.js'));

/* 假 DOM 的选择器只支持「.class」「tag.class」「[attr="v"]」这几种形态，
   与委托层实际用到的 selector 集合一致（见 app-event-delegate.js CLICK_SELECTORS）。 */
function matchesSel(node, sel) {
    if (!node || !sel) return false;
    return String(sel).split(',').map(s => s.trim()).some(one => {
        if (!one) return false;
        const m = one.match(/^([a-zA-Z]+)?((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?$/);
        if (!m) return false;
        const tag = m[1];
        if (tag && String(node.tagName || '').toLowerCase() !== tag.toLowerCase()) return false;
        const classes = (m[2] || '').split('.').filter(Boolean);
        for (const c of classes) if (!node._classes || !node._classes.has(c)) return false;
        if (m[3]) {
            const v = node.getAttribute ? node.getAttribute(m[3]) : null;
            if (m[4] !== undefined ? v !== m[4] : v == null) return false;
        }
        return !!(tag || classes.length || m[3]);
    });
}

function install(opts) {
    const batch = opts && opts.batch;
    const el = opts && opts.el;
    const doc = global.document;
    if (!doc) throw new Error('delegate-stub: 先给 global.document 赋值再 install');
    if (typeof el !== 'function') throw new Error('delegate-stub: 需要传入 el 工厂');

    /* document 级监听登记表：委托层 install 时往这里写 click/scroll。 */
    const docListeners = {};
    doc.addEventListener = function (ev, fn) { (docListeners[ev] = docListeners[ev] || []).push(fn); };
    doc.dispatchEvent = function (ev) {
        const list = docListeners[ev && ev.type] || [];
        for (const fn of list) fn(ev);
    };

    global.window = global.window || {};
    global.window.GourdTurnDisplay = batch;
    global.window.GourdMsgActions = {
        turnCompactToggle: function (btn) {
            /* 与 app-message.js 登记的实现同口径：closest('.msg-bubble') 而不是 parentNode。 */
            const bubble = btn && typeof btn.closest === 'function' ? btn.closest('.msg-bubble') : null;
            if (!bubble || !bubble.classList) return;
            const open = bubble.classList.toggle('turn-compact-open');
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
        },
        batchHeaderToggle: function (header) {
            if (batch && typeof batch.toggleBatchHeader === 'function') batch.toggleBatchHeader(header);
        },
        toggleExpanded: function (node) { if (node && node.classList) node.classList.toggle('expanded'); }
    };

    delegate.install(doc);

    function patch(node) {
        if (!node || typeof node !== 'object' || node.__delegatePatched) return node;
        try {
            Object.defineProperty(node, '__delegatePatched', { value: true, enumerable: false, configurable: true });
        } catch (e) { return node; }
        node.closest = function (sel) {
            let n = node;
            while (n) { if (matchesSel(n, sel)) return n; n = n.parentNode; }
            return null;
        };
        node.click = function () {
            // 真 DOM 语义：先跑节点自身监听（若有），再冒泡到 document 委托。
            if (node._listeners && node._listeners.click) node._listeners.click({ stopPropagation() {} });
            doc.dispatchEvent({
                type: 'click', target: node,
                stopPropagation() {}, stopImmediatePropagation() {}, preventDefault() {}
            });
        };
        return node;
    }

    /* 模块内部建节点（document.createElement）也要带派发能力。 */
    doc.createElement = function (tag) { return patch(el(tag, [])); };

    return { patch: patch, delegate: delegate, docListeners: docListeners, matchesSel: matchesSel };
}

module.exports = { install: install, matchesSel: matchesSel };