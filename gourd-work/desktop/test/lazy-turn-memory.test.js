'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const modulePath = path.join(__dirname, '..', 'ui', 'js', 'app-lazy-turn.js');
const source = fs.readFileSync(modulePath, 'utf8');
const api = require(modulePath);

/* 零依赖行为 DOM：保留真实 parent/children、移动、捕获事件与属性语义。 */
function el(tag, classes, attrs) {
    const node = {
        nodeType: 1,
        tagName: String(tag || 'div').toUpperCase(),
        children: [],
        parentNode: null,
        dataset: {},
        disabled: false,
        _attrs: Object.assign({}, attrs || {}),
        _classes: new Set(classes || []),
        _listeners: {},
        classList: {
            contains: c => node._classes.has(c),
            add: c => node._classes.add(c),
            remove: c => node._classes.delete(c)
        },
        setAttribute(k, v) {
            node._attrs[k] = String(v);
            if (k === 'data-turn-process-detached') node.dataset.turnProcessDetached = String(v);
        },
        getAttribute(k) { return node._attrs[k] == null ? null : String(node._attrs[k]); },
        removeAttribute(k) {
            delete node._attrs[k];
            if (k === 'data-turn-process-detached') delete node.dataset.turnProcessDetached;
        },
        appendChild(child) {
            if (child.parentNode) child.parentNode.removeChild(child);
            node.children.push(child);
            child.parentNode = node;
            return child;
        },
        insertBefore(child, ref) {
            if (child.parentNode) child.parentNode.removeChild(child);
            const index = ref ? node.children.indexOf(ref) : -1;
            if (index < 0) node.children.push(child);
            else node.children.splice(index, 0, child);
            child.parentNode = node;
            return child;
        },
        removeChild(child) {
            const index = node.children.indexOf(child);
            if (index >= 0) node.children.splice(index, 1);
            child.parentNode = null;
            return child;
        },
        remove() { if (node.parentNode) node.parentNode.removeChild(node); },
        contains(other) {
            if (other === node) return true;
            return node.children.some(child => child.contains(other));
        },
        closest(selector) {
            let p = node;
            while (p) {
                if (selector[0] === '.' && p._classes.has(selector.slice(1))) return p;
                p = p.parentNode;
            }
            return null;
        },
        addEventListener(type, fn) { (node._listeners[type] ||= []).push(fn); },
        querySelectorAll(selector) { return queryAll(node, selector); },
        querySelector(selector) { return queryAll(node, selector)[0] || null; }
    };
    Object.defineProperty(node, 'firstElementChild', { get: () => node.children[0] || null });
    Object.defineProperty(node, 'firstChild', { get: () => node.children[0] || null });
    return node;
}

function matches(node, selector) {
    selector = selector.trim().replace(/^:scope\s*>\s*/, '');
    if (selector === '*') return true;
    const attrs = Array.from(selector.matchAll(/\[([\w-]+)(?:=["']?([^\]"']+)["']?)?\]/g));
    for (const match of attrs) {
        const actual = node.getAttribute(match[1]);
        if (actual == null || (match[2] != null && actual !== match[2])) return false;
    }
    const classes = Array.from(selector.matchAll(/\.([\w-]+)/g)).map(m => m[1]);
    return classes.every(c => node._classes.has(c));
}

function queryAll(root, selector) {
    const parts = selector.split(',').map(s => s.trim());
    const direct = parts.some(s => s.startsWith(':scope'));
    const out = [];
    function visit(parent, recurse) {
        for (const child of parent.children) {
            if (parts.some(s => matches(child, s))) out.push(child);
            if (recurse) visit(child, true);
        }
    }
    visit(root, !direct);
    return out;
}

function makeRow(runId) {
    const row = el('div', ['msg-row', 'assistant'], { 'data-run-id': runId });
    const bubble = el('div', ['msg-bubble']);
    row.appendChild(bubble);
    const toggle = el('button', ['turn-compact-toggle'], { 'aria-expanded': 'false' });
    bubble.appendChild(toggle);
    return { row, bubble, toggle };
}

function processNode(bubble, runId, actionId) {
    const card = el('div', ['tool-card'], {
        'data-turn-process': 'tool', 'data-run-id': runId, 'data-action-id': actionId
    });
    const md = el('div', ['md-content'], { 'data-md-raw': '过程全文' });
    card.appendChild(md);
    bubble.appendChild(card);
    return { card, md };
}

function makeSession(runId = 'old') {
    const container = el('div', ['messages-inner']);
    const made = makeRow(runId);
    container.appendChild(made.row);
    const sess = {
        sessionId: 'sid', projectRoot: 'C:/项目', container,
        isStreaming: false, _replaying: false, activeRunId: null,
        toolCardsById: {}, toolBatchesById: {}, completedActionIds: {},
        agentStates: {}, agentCards: {}
    };
    return Object.assign({ sess, container }, made);
}

function browserHarness(overrides = {}) {
    const document = el('document');
    document.hidden = false;
    document.createElement = tag => el(tag);
    const timers = [];
    const sandbox = {
        console,
        document,
        Promise,
        encodeURIComponent,
        setTimeout(fn, delay) { const t = { fn, delay, idle: false }; timers.push(t); return t; },
        clearTimeout(t) { if (t) t.cancelled = true; },
        requestIdleCallback(fn) { const t = { fn, idle: true }; timers.push(t); return t; },
        cancelIdleCallback(t) { if (t) t.cancelled = true; }
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    Object.assign(sandbox, overrides);
    vm.createContext(sandbox);
    vm.runInContext(source, sandbox, { filename: modulePath });
    return { sandbox, api: sandbox.GourdTurnLazyTurn, document, timers };
}

function runTimers(timers) {
    for (const timer of timers.splice(0)) {
        if (!timer.cancelled) timer.fn();
    }
}

test('releaseNodePayload 真释放流式 renderer、工具完整参数、全文私有字段和预览，不序列化 DOM', () => {
    const { bubble } = makeRow('r');
    const { card, md } = processNode(bubble, 'r', 'a');
    let discarded = 0;
    let previews = 0;
    const renderer = { buf: 'full markdown', discard() { discarded++; this.buf = ''; } };
    card._streamMd = renderer;
    card._toolArgs = { content: 'x'.repeat(10000) };
    card._pendingToolBody = { huge: true };
    md._thinkingRaw = 'all thinking';
    md._reasonBuffer = 'all reason';
    Object.defineProperty(card, 'outerHTML', { get() { throw new Error('不得读取 outerHTML'); } });
    assert.equal(api.releaseNodePayload(card, () => { previews++; }), true);
    assert.equal(discarded, 1);
    assert.equal(previews, 1);
    assert.equal(card._streamMd, null);
    assert.equal(card._toolArgs, null);
    assert.equal(card._pendingToolBody, null);
    assert.equal(md._thinkingRaw, null);
    assert.equal(md._reasonBuffer, null);
    assert.equal(md.getAttribute('data-md-raw'), null);
    assert.equal(renderer.buf, '');
});

test('detachRow 真正 remove 直接过程子节点，保留最终正文/错误/变更卡且不保存节点或 HTML', () => {
    const { sess, row, bubble } = makeSession();
    const { card } = processNode(bubble, 'old', 'done-action');
    const renderer = { discardCalled: 0, discard() { this.discardCalled++; } };
    card._streamMd = renderer;
    card._toolArgs = { text: '完整参数' };
    const final = el('div', ['md-content'], { 'data-md-raw': '最终正文' });
    const error = el('div', ['err-bubble']);
    const changes = el('div', ['msg-run-changes-card']);
    bubble.appendChild(final);
    bubble.appendChild(error);
    bubble.appendChild(changes);
    Object.defineProperty(row, 'outerHTML', { get() { throw new Error('不得缓存 outerHTML'); } });
    Object.defineProperty(row, 'innerHTML', { get() { throw new Error('不得缓存 innerHTML'); } });
    sess.toolCardsById['done-action'] = card;
    sess.completedActionIds['done-action'] = true;
    const cardMap = sess.toolCardsById;
    const actionMap = sess.completedActionIds;
    const agentCard = el('div', ['agent-card'], { 'data-run-id': 'old' });
    sess.agentStates.agent = { card: agentCard, reasonBuffer: 'agent full text' };
    sess.agentCards.agent = agentCard;
    assert.equal(api.detachRow(row, sess), 1);
    assert.equal(card.parentNode, null);
    assert.equal(bubble.children.includes(card), false);
    assert.ok(bubble.children.includes(final));
    assert.ok(bubble.children.includes(error));
    assert.ok(bubble.children.includes(changes));
    assert.equal(bubble.dataset.turnProcessDetached, '1');
    assert.equal(renderer.discardCalled, 1);
    assert.equal(sess.toolCardsById, cardMap, '保留实时管线使用的 map 对象');
    assert.equal(sess.completedActionIds, actionMap);
    assert.deepEqual(Object.keys(cardMap), []);
    assert.deepEqual(Object.keys(actionMap), []);
    assert.deepEqual(Object.keys(sess.agentStates), []);
    assert.deepEqual(Object.keys(sess.agentCards), []);
    assert.equal(row._lazyTurnDetachedNodes, undefined);
    assert.equal(row._lazyTurnHtml, undefined);
    assert.equal(api.detachRow(row, sess), 0, '重复调用幂等');
});

test('shouldDetachRow 对运行中的 run、流式/回放/挂起会话及展开行一律保守跳过', () => {
    const { sess, row, bubble } = makeSession();
    processNode(bubble, 'old', 'a');
    assert.equal(api.shouldDetachRow(row, { session: sess }), true);
    sess.activeRunId = 'old';
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    sess.activeRunId = null;
    sess.isStreaming = true;
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    sess.isStreaming = false;
    sess._replaying = true;
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    sess._replaying = false;
    sess._runSuspended = true;
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    sess._runSuspended = false;
    const pending = el('div', ['hitl-pending']);
    bubble.querySelector('[data-turn-process]').appendChild(pending);
    assert.equal(api.shouldDetachRow(row, { session: sess }), false, '待审批/待回答过程必须留在 DOM');
    pending.remove();
    row.classList.add('agent-live');
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    row.classList.remove('agent-live');
    bubble.classList.add('turn-compact-open');
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    bubble.classList.remove('turn-compact-open');
    row.removeAttribute('data-run-id');
    assert.equal(api.shouldDetachRow(row, { session: sess }), false);
    row.setAttribute('data-run-id', 'old');
    assert.equal(api.shouldDetachRow(row, { session: sess }), true);
    bubble.setAttribute('data-lazy-turn-incomplete-lineage', '1');
    assert.equal(api.shouldDetachRow(row, { session: sess }), false,
        '旧日志无法精确按父归属恢复，必须保留可展开的 DOM');
});

test('APP_SCRIPTS 实际执行后的顺序为 app-streaming 后、app-bg-tasks 前', () => {
    const bootstrapPath = path.join(__dirname, '..', 'ui', 'js', 'app-bootstrap.js');
    const bootstrap = fs.readFileSync(bootstrapPath, 'utf8');
    const sandbox = {
        window: { document: {} },
        console,
        setTimeout() {},
        clearTimeout() {},
        Promise
    };
    vm.createContext(sandbox);
    /* 只执行到欢迎语函数之前，取得真实数组而不靠源码正则猜顺序。 */
    const prefix = bootstrap.slice(0, bootstrap.indexOf('    // 欢迎语：'));
    vm.runInContext(prefix + '\nwindow.__scripts = APP_SCRIPTS.slice();\n})();', sandbox);
    const scripts = sandbox.window.__scripts;
    const streaming = scripts.indexOf('/js/app-streaming.js');
    const lazy = scripts.indexOf('/js/app-lazy-turn.js');
    const bg = scripts.indexOf('/js/app-bg-tasks.js');
    assert.ok(streaming >= 0 && lazy === streaming + 1 && bg === lazy + 1);
});

test('包装 applyTurnCompact 保留原返回并在 idle 延迟卸载；页面隐藏仅调度登记会话', () => {
    const { sess } = makeSession();
    const original = { turns: 1, compacted: 1 };
    const h = browserHarness({
        sessionMap: { sid: sess },
        GourdTurnCompact: { applyTurnCompact() { return original; } }
    });
    h.sandbox.GourdTurnCompact.applyTurnCompact(sess.container, {});
    assert.equal(h.timers[0].delay, 30000);
    runTimers(h.timers);
    const other = makeSession('other');
    other.sess.activeRunId = 'other';
    h.sandbox.sessionMap.other = other.sess;
    h.document.hidden = true;
    h.document._listeners.visibilitychange[0]();
    const hiddenTasks = h.timers.filter(t => t.delay === 0 && !t.idle);
    assert.equal(hiddenTasks.length, 2);
    assert.equal(other.container._lazyTurnScheduleGeneration, 1);
});

test('按需 GET replay，隔离 SessionState 回放，仅同 runId assistant 行替换且展开', async () => {
    const { sess, row: oldRow, bubble: oldBubble } = makeSession('run-old');
    processNode(oldBubble, 'run-old', 'a');
    assert.equal(api.detachRow(oldRow, sess), 1);
    const requests = [];
    const replayCalls = [];
    let temp = null;
    let movedMd = null;
    const movedRenderer = { discard() { throw new Error('已移动节点的 renderer 不得 discard'); } };
    function SessionState(sid) {
        this.sessionId = sid;
        this.container = el('div');
        this.isStreaming = true;
        this.projectRoot = '';
        this.reasonBuffer = 'constructor buffer';
    }
    const h = browserHarness({
        sessionMap: { sid: sess }, activeSessionId: 'other',
        SessionState,
        fetch(url, options) {
            requests.push({ url, options });
            return Promise.resolve({ ok: true, json: () => Promise.resolve({
                code: 200,
                data: {
                    runIdMatched: true, truncated: false, hasMore: false,
                    events: [
                        { type: 'text', sessionId: 'sid', runId: 'sub-child', parentRunId: 'run-old',
                            args: { invocationId: 'child' } },
                        { type: 'text', sessionId: 'sid', runId: 'sub-grandchild', parentRunId: 'sub-child',
                            args: { invocationId: 'grandchild' } },
                        { type: 'done', sessionId: 'sid', runId: 'run-old' }
                    ]
                }
            }) });
        },
        replaySession(tempSess, events, prepend, keepOpen, options) {
            temp = tempSess;
            replayCalls.push({ tempSess, events, prepend, keepOpen, options });
            const target = el('div');
            const wrong = makeRow('other-run').row;
            target.appendChild(wrong);
            const replacement = makeRow('run-old').row;
            const process = processNode(replacement.querySelector('.msg-bubble'), 'run-old', 'new-a');
            movedMd = process.md;
            movedMd._streamMd = movedRenderer;
            target.appendChild(replacement);
            options.onComplete(target, true);
        }
    });
    const result = await h.api.restoreRow(oldRow);
    assert.equal(result, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.method, 'GET');
    const url = new URL(requests[0].url, 'http://local');
    assert.equal(url.pathname, '/web/chat/replay');
    assert.equal(url.searchParams.get('sessionId'), 'sid');
    assert.equal(url.searchParams.get('runId'), 'run-old');
    assert.equal(url.searchParams.has('maxBytes'), false, '单 run 全量恢复不得带字节预算');
    assert.equal(url.searchParams.get('root'), 'C:/项目');
    assert.equal(replayCalls.length, 1);
    assert.equal(replayCalls[0].prepend, false);
    assert.equal(replayCalls[0].keepOpen, false);
    assert.equal(replayCalls[0].options.isolated, true);
    assert.equal(temp._isolatedReplay, false, '临时标记在清理后释放');
    assert.equal(temp.lastEventSeq, 0);
    assert.equal(temp._replayCoverage, null);
    assert.equal(temp._gateBuffering, false);
    assert.equal(temp.projectRoot, sess.projectRoot);
    assert.equal(sess.container.children.includes(oldRow), false);
    assert.equal(sess.container.children.length, 1);
    const replacement = sess.container.children[0];
    assert.equal(replacement.getAttribute('data-run-id'), 'run-old');
    const replacementBubble = replacement.querySelector('.msg-bubble');
    assert.equal(replacementBubble.classList.contains('turn-compact-open'), true);
    assert.equal(replacementBubble.querySelector('.turn-compact-toggle').getAttribute('aria-expanded'), 'true');
    assert.equal(replacementBubble.dataset.turnProcessDetached, undefined);
    assert.equal(movedMd._streamMd, movedRenderer);
    assert.equal(temp.container, null);
    assert.deepEqual(Object.keys(temp.toolCardsById), []);
    assert.equal(h.sandbox.activeSessionId, 'other');
    assert.equal(requests[0].url.includes('other-run'), false);
});

test('runIdMatched!==true 与回放失败均保留原行、清 loading、释放临时态且可重试', async () => {
    for (const mode of ['old-kernel', 'replay-error']) {
        const { sess, row: oldRow, bubble: oldBubble, toggle } = makeSession('run-old');
        processNode(oldBubble, 'run-old', 'a');
        assert.equal(api.detachRow(oldRow, sess), 1);
        let fetchCount = 0;
        let temp = null;
        function SessionState(sid) {
            this.sessionId = sid;
            this.container = el('div');
            this.toolCardsById = {};
            this.toolBatchesById = {};
            this.completedActionIds = {};
            this.agentStates = {};
            this.agentCards = {};
        }
        const h = browserHarness({
            sessionMap: { sid: sess }, activeSessionId: 'active',
            SessionState,
            fetch() {
                fetchCount++;
                return Promise.resolve({ ok: true, json: () => Promise.resolve({
                    code: 200,
                    data: mode === 'old-kernel'
                        ? { runIdMatched: false, truncated: false, hasMore: false, events: [] }
                        : {
                            runIdMatched: true, truncated: false, hasMore: false,
                            events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }]
                        }
                }) });
            },
            replaySession(tempSess, events, prepend, keepOpen, options) {
                temp = tempSess;
                temp.reasonBuffer = 'temporary full buffer';
                temp.toolCardsById.x = {};
                options.onComplete(temp.container, false);
            }
        });
        assert.equal(await h.api.restoreRow(oldRow), false);
        assert.equal(sess.container.children[0], oldRow, '失败绝不替换旧 DOM');
        assert.equal(toggle.disabled, false);
        assert.equal(toggle.getAttribute('aria-busy'), null);
        assert.equal(toggle.classList.contains('lazy-turn-loading'), false);
        assert.equal(oldBubble._lazyTurnRestoreBusy, false);
        assert.equal(h.sandbox.activeSessionId, 'active');
        if (mode === 'replay-error') {
            assert.equal(temp.container, null);
            assert.equal(temp.reasonBuffer, '');
            assert.deepEqual(Object.keys(temp.toolCardsById), []);
        }
        assert.equal(await h.api.restoreRow(oldRow), false, '失败后不是永久 busy，可再次请求');
        assert.equal(fetchCount, 2);
    }
});

test('truncated/hasMore/错误码/跨 SID 或跨 run 响应全部拒绝，原行与恢复按钮保持可用', async () => {
    const badPayloads = [
        { code: 200, data: { runIdMatched: true, truncated: true, hasMore: false,
            events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }] } },
        { code: 200, data: { runIdMatched: true, truncated: false, hasMore: true,
            events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }] } },
        { code: 500, data: { runIdMatched: true, truncated: false, hasMore: false,
            events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }] } },
        { code: 200, data: { runIdMatched: true, truncated: false, hasMore: false,
            events: [{ type: 'done', sessionId: 'other', runId: 'run-old' }] } },
        { code: 200, data: { runIdMatched: true, truncated: false, hasMore: false,
            events: [{ type: 'done', sessionId: 'sid', runId: 'other' }] } },
        { code: 200, data: { runIdMatched: true, truncated: false, hasMore: false,
            events: [{ type: 'text', sessionId: 'sid', runId: 'sub-unknown', args: { invocationId: 'unknown' } }] } },
        { code: 200, data: { runIdMatched: true, truncated: false, hasMore: false,
            events: [{ type: 'text', sessionId: 'sid', runId: 'sub-child', parentRunId: 'other' }] } },
        { code: 200, data: { runIdMatched: true,
            events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }] } }
    ];
    for (const payload of badPayloads) {
        const { sess, row, bubble, toggle } = makeSession('run-old');
        processNode(bubble, 'run-old', 'a');
        api.detachRow(row, sess);
        let replayed = 0;
        const h = browserHarness({
            sessionMap: { sid: sess }, activeSessionId: 'other', isStreaming: true,
            SessionState: function () { throw new Error('无效响应不得创建临时会话'); },
            fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve(payload) }),
            replaySession() { replayed++; }
        });
        assert.equal(await h.api.restoreRow(row), false);
        assert.equal(replayed, 0);
        assert.equal(sess.container.children[0], row);
        assert.equal(toggle.disabled, false);
        assert.equal(toggle.getAttribute('aria-busy'), null);
        assert.equal(h.sandbox.activeSessionId, 'other');
        assert.equal(h.sandbox.isStreaming, true);
    }
});

test('请求后切换活动会话或替换 sessionMap 登记对象，迟到回放绝不提交', async () => {
    for (const mode of ['active-changed', 'session-replaced', 'row-removed']) {
        const { sess, row, bubble, toggle } = makeSession('run-old');
        processNode(bubble, 'run-old', 'a');
        api.detachRow(row, sess);
        let temp;
        const h = browserHarness({
            sessionMap: { sid: sess }, activeSessionId: 'other', isStreaming: false,
            SessionState: function (sid) { this.sessionId = sid; this.container = el('div'); },
            fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({
                code: 200, data: { runIdMatched: true, truncated: false, hasMore: false,
                    events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }] }
            }) }),
            replaySession(tempSess, events, prepend, keepOpen, options) {
                temp = tempSess;
                if (mode === 'active-changed') h.sandbox.activeSessionId = 'new-active';
                if (mode === 'session-replaced') h.sandbox.sessionMap.sid = { sessionId: 'sid' };
                if (mode === 'row-removed') row.remove();
                const target = el('div');
                target.appendChild(makeRow('run-old').row);
                options.onComplete(target, true);
            }
        });
        assert.equal(await h.api.restoreRow(row), false);
        assert.equal(temp.container, null);
        if (mode !== 'row-removed') assert.equal(sess.container.children[0], row);
        assert.equal(toggle.disabled, false);
        assert.equal(h.sandbox.activeSessionId, mode === 'active-changed' ? 'new-active' : 'other');
        assert.equal(h.sandbox.isStreaming, false);
    }
});

test('完成前取消临时 rAF 与代际，迟到 onComplete 不泄漏回调也不替换原行', async () => {
    const { sess, row, bubble, toggle } = makeSession('run-old');
    processNode(bubble, 'run-old', 'a');
    api.detachRow(row, sess);
    let complete;
    let temp;
    let rafId = 0;
    const cancelled = [];
    let finishCalls = 0;
    let queueCalls = 0;
    const h = browserHarness({
        sessionMap: { sid: sess }, activeSessionId: 'other', isStreaming: true,
        SessionState: function (sid) { this.sessionId = sid; this.container = el('div'); },
        cancelAnimationFrame(id) { cancelled.push(id); },
        finishStream() { finishCalls++; },
        processMessageQueue() { queueCalls++; },
        fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({
            code: 200, data: { runIdMatched: true, truncated: false, hasMore: false,
                events: [{ type: 'done', sessionId: 'sid', runId: 'run-old' }] }
        }) }),
        replaySession(tempSess, events, prepend, keepOpen, options) {
            temp = tempSess;
            temp._replayRafId = ++rafId;
            temp.contentRafId = ++rafId;
            temp.reasonRafId = ++rafId;
            temp.lastEventSeq = 99;
            temp._replayCoverage = { runs: { old: true } };
            complete = options.onComplete;
            options.onComplete(el('div'), false);
        }
    });
    assert.equal(await h.api.restoreRow(row), false);
    assert.equal(sess.container.children[0], row);
    assert.deepEqual(cancelled, [1, 2, 3]);
    assert.equal(temp.container, null);
    assert.equal(temp.lastEventSeq, 0);
    assert.equal(temp._replayCoverage, null);
    const target = el('div');
    target.appendChild(makeRow('run-old').row);
    complete(target, true);
    complete(target, true);
    assert.equal(sess.container.children[0], row, '失败后的迟到成功回调不得提交');
    assert.equal(finishCalls, 0);
    assert.equal(queueCalls, 0);
    assert.equal(toggle.disabled, false);
    assert.equal(h.sandbox.activeSessionId, 'other');
    assert.equal(h.sandbox.isStreaming, true);
});

test('捕获点击只在 detached 且即将展开时触发恢复；运行态不发请求', async () => {
    const { sess, bubble, toggle } = makeSession('r');
    processNode(bubble, 'r', 'a');
    assert.equal(api.detachRow(bubble.parentNode, sess), 1);
    let fetches = 0;
    const h = browserHarness({
        sessionMap: { sid: sess },
        fetch() { fetches++; return new Promise(() => {}); }
    });
    const listener = h.document._listeners.click[0];
    let prevented = 0;
    let stopped = 0;
    listener({ target: toggle, preventDefault() { prevented++; }, stopImmediatePropagation() { stopped++; } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetches, 1);
    assert.equal(prevented, 1);
    assert.equal(stopped, 1);
    sess.isStreaming = true;
    listener({ target: toggle, preventDefault() { prevented++; }, stopImmediatePropagation() { stopped++; } });
    assert.equal(fetches, 1, 'busy 防重入');
    /* 新事件在 busy 清除后仍受运行态门禁。 */
    bubble._lazyTurnRestoreBusy = false;
    toggle.disabled = false;
    listener({ target: toggle, preventDefault() { prevented++; }, stopImmediatePropagation() { stopped++; } });
    assert.equal(fetches, 1);
});
