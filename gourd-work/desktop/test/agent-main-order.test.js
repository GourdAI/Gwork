/**
 * 用户回归：智能体卡出现后，主代理「正在执行中」/思考不得留在卡片上方。
 * 直接执行生产函数，不复制生产实现；轻量 DOM 仅模拟本测试用到的节点操作。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', 'ui');
const src = fs.readFileSync(path.join(root, 'js', 'app-message.js'), 'utf8');
function extract(name, source) {
    source = source || src;
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, '生产函数缺失: ' + name);
    const closeParen = source.indexOf(')', start);
    assert.ok(closeParen > start, '生产函数参数括号缺失: ' + name);
    const open = source.indexOf('{', closeParen);
    let depth = 1;
    let i = open + 1;
    while (i < source.length && depth) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') depth--;
        i++;
    }
    assert.equal(depth, 0, '函数括号不配平: ' + name);
    return source.slice(start, i);
}

function node(classes) {
    const n = {
        nodeType: 1,
        children: [],
        parentNode: null,
        _classes: new Set(classes || []),
        _attrs: {},
        _text: '',
        get className() { return Array.from(n._classes).join(' '); },
        set className(v) {
            n._classes = new Set(String(v).split(/\s+/).filter(Boolean));
        },
        classList: {
            contains: c => n._classes.has(c),
            add: c => n._classes.add(c),
            remove: c => n._classes.delete(c)
        },
        get textContent() { return n._text + n.children.map(c => c.textContent || '').join(''); },
        set textContent(v) { n._text = String(v); },
        setAttribute(k, v) { n._attrs[k] = String(v); },
        getAttribute(k) { return n._attrs[k] == null ? null : n._attrs[k]; },
        removeAttribute(k) { delete n._attrs[k]; },
        querySelector(selector) { return find(n, selector)[0] || null; },
        querySelectorAll() { return []; },
        addEventListener() {},
        removeEventListener() {},
        appendChild(c) {
            if (c.parentNode) c.parentNode.removeChild(c);
            c.parentNode = n;
            n.children.push(c);
            return c;
        },
        insertBefore(c, ref) {
            if (c.parentNode) c.parentNode.removeChild(c);
            c.parentNode = n;
            const i = ref ? n.children.indexOf(ref) : -1;
            if (i < 0) n.children.push(c);
            else n.children.splice(i, 0, c);
            return c;
        },
        removeChild(c) {
            const i = n.children.indexOf(c);
            if (i >= 0) n.children.splice(i, 1);
            c.parentNode = null;
            return c;
        },
        remove() { if (n.parentNode) n.parentNode.removeChild(n); }
    };
    return n;
}

function find(n, selector) {
    const results = [];
    function matches(cur, one) {
        if (/^[a-z][\w-]*$/i.test(one)) return cur.nodeType === 1 && (cur.tagName || '').toLowerCase() === one.toLowerCase();
        const parts = one.trim().split(/\s+/);
        const classes = parts[parts.length - 1].match(/\.[\w-]+/g) || [];
        if (!classes.length || cur.nodeType !== 1 || !classes.every(c => cur.classList.contains(c.slice(1)))) return false;
        if (parts.length === 1) return true;
        const ancestors = parts[0].match(/\.[\w-]+/g) || [];
        for (let p = cur.parentNode; p; p = p.parentNode) {
            if (ancestors.every(c => p.classList && p.classList.contains(c.slice(1)))) return true;
        }
        return false;
    }
    function visit(cur) {
        if (selector.split(',').some(one => matches(cur, one.trim()))) results.push(cur);
        (cur.children || []).forEach(visit);
    }
    visit(n);
    return results;
}
const EMPTY = { 0: null, length: 0, first() { return this; }, on() { return this; }, remove() { return this; } };
function $(arg) {
    if (!arg) return EMPTY;
    const n = typeof arg === 'string' ? node([]) : arg;
    return {
        0: n,
        length: 1,
        addClass(c) { String(c).split(/\s+/).filter(Boolean).forEach(x => n.classList.add(x)); return this; },
        removeClass(c) { String(c).split(/\s+/).filter(Boolean).forEach(x => n.classList.remove(x)); return this; },
        before(c) { if (n.parentNode) n.parentNode.insertBefore(c, n); return this; },
        append(c) { n.appendChild(c); return this; },
        remove() { n.remove(); return this; },
        find(selector) {
            const own = selector.split(',').some(one => {
                const classes = one.match(/\.[\w-]+/g) || [];
                return classes.every(c => n.classList.contains(c.slice(1)));
            });
            const matches = own ? [n, ...find(n, selector)] : find(n, selector);
            if (!matches.length) return EMPTY;
            return {
                0: matches[0], length: matches.length,
                first() { return $(matches[0]); },
                on() { return this; }, remove() { matches.forEach(x => x.remove()); return this; }
            };
        },
        on() { return this; },
        text() { return n.textContent; },
        removeAttribute(k) { n.removeAttribute(k); return this; }
    };
}

const displaySrc = fs.readFileSync(path.join(root, 'js', 'app-turn-display.js'), 'utf8');
const displayModule = { exports: {} };
new Function('module', 'exports', 'window', 'document', 'localStorage', displaySrc)(
    displayModule, displayModule.exports, {}, { createElement: () => node([]) }, undefined);
const batch = displayModule.exports;
assert.equal(typeof batch.noteProcessInsert, 'function', '真实批次模块加载失败');

function setup() {
    const bubble = node(['msg-bubble']);
    const pointer = node(['md-content']);
    const footer = node(['msg-meta-row']);
    bubble.appendChild(pointer);
    bubble.appendChild(footer);
    const sess = {
        currentBubbleEl: pointer, currentRunId: 'run-parent', activeRunId: 'run-parent',
        reasonBuffer: '', _insSeq: 0, agentCards: {}, agentStates: {}
    };
    const deps = {
        $, window: { GourdTurnBatch: batch }, noteBatchInsert: null,
        GourdI18n: { t: k => k }, AGENT_SVG: '', activeSessionId: null,
        escapeHtml: String, ensureAssistantBubble: () => sess.currentBubbleEl,
        addCodeBlockButtons() {}, highlightCodeBlocks() {}, renderRoot: () => null,
        createThinkingBlockEl() {
            const block = node(['thinking-block']);
            const wrap = node(['thinking-block-body']);
            const inner = node(['thinking-inner-out']);
            const md = node(['md-content']);
            inner.appendChild(md); wrap.appendChild(inner); block.appendChild(wrap);
            return block;
        },
        startThinkingTimer() {}, stopThinkingTimer() {}, resetThinkingPreview() {}, removeThinking() {},
        setPreviewLine() {}, setPreviewLineIncremental() {}, thinkingPreviewTracker: () => ({}), followHolderBody() {},
        notifyBatchWindowResize() {}, scrollToBottom() {}, clearThinkTags: String,
        appendAgentResultSummary() {},
        getStreamMd(el) {
            if (el._streamMd) return el._streamMd;
            if (!el._testMd) el._testMd = {
                afterRender: null,
                active: false,
                buf: '',
                append(text) {
                    if (!this.active) { this.active = true; this.buf = ''; }
                    this.buf += text;
                    if (this.afterRender) this.afterRender();
                },
                finish() {
                    if (!this.active) return;
                    el.textContent = this.buf;
                    this.buf = ''; this.active = false;
                }
            };
            el._streamMd = el._testMd;
            return el._testMd;
        },
        processMermaidBlocks() {}, finishAgentThinkingBlock() {}, purgeEmptyMdBlocks() {},
        clearAgentState() {}, closeAgentCardBody() {}
    };
    const names = Object.keys(deps);
    const funcs = [
        'isVisuallyEmptyMd', 'advanceBodyPointer', 'insertBeforeActions', 'noteBatchInsert',
        'ensureThinkingBlockCore', 'ensureThinkingBlock', 'finishThinkingBlockCore', 'finishThinkingBlock',
        'appendReasonChunkCore', 'appendReasonChunk', 'isStaleAgentFrame', 'appendAgentBadge',
        'thinkingBodyScroll'
    ].map(name => extract(name)).join('\n');
    const api = new Function(...names, funcs + '\nreturn { advanceBodyPointer, ensureThinkingBlock, finishThinkingBlock, appendReasonChunk, appendAgentBadge, ensureThinkingBlockCore, thinkingBodyScroll };')(
        ...names.map(k => deps[k]));
    return { sess, bubble, pointer, footer, getStreamMd: deps.getStreamMd, ...api };
}
function order(t) {
    return t.bubble.children.map(n => {
        if (n === t.footer) return 'footer';
        if (n.classList.contains('agent-card')) return 'agent';
        if (n.classList.contains('thinking-block')) return 'thinking';
        if (n.classList.contains('turn-batch-header')) return 'batch';
        if (n.classList.contains('md-content')) return 'md';
        return 'other';
    });
}
function start(t, id, opts) {
    opts = opts || {};
    t.appendAgentBadge(t.sess, {
        type: 'agent_start', toolName: 'explore', text: id,
        runId: opts.runId,
        args: { invocationId: id, agentName: 'explore', runId: opts.runId }
    }, true);
}
function end(t, id, opts) {
    opts = opts || {};
    t.appendAgentBadge(t.sess, {
        type: 'agent_end', toolName: 'explore', text: '完成 ' + id,
        runId: opts.runId, status: 'completed',
        args: { invocationId: id, agentName: 'explore', runId: opts.runId }
    }, false);
}

test('空正文指针 + 两张智能体卡 + 主思考：执行盖子和思考必须在两张卡之后', () => {
    const t = setup();
    start(t, 'inv-1');
    /* 【2026-12 用户拍板】智能体卡与思考/工具同一套展示：进批次成员。
       故建卡即在其上方开盖子（此前智能体卡是批次边界、自身不成组）。 */
    assert.deepEqual(order(t), ['batch', 'agent', 'md', 'footer']);
    assert.notEqual(t.sess.currentBubbleEl, t.pointer, '旧空壳已清，主指针位于卡后');
    start(t, 'inv-2');
    assert.deepEqual(order(t), ['batch', 'agent', 'agent', 'md', 'footer'], '连续智能体之间不制造空正文段');
    t.appendReasonChunk(t.sess, '主代理继续排查');
    assert.deepEqual(order(t), ['batch', 'agent', 'agent', 'thinking', 'md', 'footer']);
    const head = t.bubble.children[0];
    assert.equal(head.getAttribute('data-batch-state'), 'running');
    assert.equal(t.bubble.children[3].getAttribute('data-turn-batch'), '1');
    t.appendReasonChunk(t.sess, '，核对边界');
    assert.equal(order(t).filter(x => x === 'thinking').length, 1, '连续思考不得重复建行');
    assert.equal(t.sess.thinkingBodyMdEl._streamMd.buf, '主代理继续排查，核对边界');
});

test('卡片前刚收敛的旧思考不得跨卡复用', () => {
    const t = setup();
    const oldThink = node(['thinking-block']);
    t.bubble.insertBefore(oldThink, t.pointer);
    Object.assign(t.sess, {
        _lastFinishedThinkingBlockEl: oldThink,
        _lastFinishedThinkingAt: Date.now(),
        _lastThinkingRunId: 'run-parent',
        _thinkingInterruptedByAction: false
    });
    start(t, 'inv-reuse');
    assert.equal(t.sess._thinkingInterruptedByAction, true);
    t.appendReasonChunk(t.sess, '新思考');
    assert.notEqual(t.sess.thinkingBlockEl, oldThink);
    assert.ok(t.bubble.children.indexOf(t.sess.thinkingBlockEl)
        > t.bubble.children.findIndex(n => n.classList.contains('agent-card')));
});

test('主思考进行中遇到智能体：旧思考留在卡前收口，智能体卡与卡后新思考同属一组', () => {
    const t = setup();
    t.appendReasonChunk(t.sess, '主思考已开始');
    const oldThink = t.sess.thinkingBlockEl;
    const oldHeader = t.bubble.children.find(n => n.classList.contains('turn-batch-header'));
    start(t, 'inv-live');
    t.appendReasonChunk(t.sess, '智能体到后继续');
    assert.notEqual(t.sess.thinkingBlockEl, oldThink, '卡片边界结束旧思考，不能继续写回旧位置');
    /* 【2026-12 用户拍板】智能体卡入批后不再切断前后过程行：卡前旧思考与
       智能体卡、卡后新思考同属【一个】批次（此前智能体卡是边界，卡后另起盖子）。 */
    assert.deepEqual(order(t), ['batch', 'thinking', 'agent', 'thinking', 'md', 'footer']);
    assert.equal(t.bubble.children[0], oldHeader, '批次盖子仍在最前');
    assert.equal(oldHeader.getAttribute('data-batch-state'), 'running');
    assert.equal(t.bubble.children[2].getAttribute('data-turn-batch'), '1', '智能体卡是批次成员');
    assert.deepEqual(t.bubble.children.filter(n => n.getAttribute('data-turn-batch') === '1'),
        [oldThink, t.sess.agentCards['inv-live'], t.sess.thinkingBlockEl], '三行同属一批');
    assert.equal(t.sess.thinkingBodyMdEl._streamMd.buf, '智能体到后继续');
});

test('后台智能体不提前结束主思考；下一段思考必须在卡后新建且保留卡前全文', () => {
    const t = setup();
    t.appendReasonChunk(t.sess, '主思考仍在进行');
    const oldThink = t.sess.thinkingBlockEl;
    oldThink.classList.add('streaming'); // createThinkingBlockEl 在真实生产代码中自带此类
    t.appendAgentBadge(t.sess, {
        type: 'agent_start', background: true, toolName: 'explore', text: '后台检索',
        args: { invocationId: 'inv-bg-live', agentName: 'explore' }
    }, true);
    assert.equal(t.sess.thinkingBlockEl, oldThink,
        '后台 start 不收敛主思考：app-streaming 的既有保护不能被插卡边界绕过');
    assert.equal(t.sess._lastFinishedThinkingBlockEl, null,
        '不得登记卡前旧块供五秒窗口复用');
    assert.equal(t.sess.thinkingBodyMdEl._streamMd.buf, '主思考仍在进行',
        '智能体插卡不得提前 finish 主思考渲染器');
    assert.equal(t.sess.currentBubbleEl.parentNode, t.bubble, '正文指针仍须落到卡后');
    t.appendReasonChunk(t.sess, '卡后主思考');
    assert.notEqual(t.sess.thinkingBlockEl, oldThink);
    assert.ok(!oldThink.classList.contains('streaming'), '真正续写时才收口卡前思考');
    assert.equal(oldThink.textContent, '主思考仍在进行', '卡前思考全文不得丢失');
    assert.equal(t.sess.thinkingBodyMdEl._streamMd.buf, '卡后主思考');
    /* 【2026-12 用户拍板】智能体卡不再是批次边界：卡前思考、卡、卡后思考同属一组，
       后续不再另起盖子（此前断言的是 ['batch','thinking','agent','batch','thinking',…]）。 */
    assert.deepEqual(order(t), ['batch', 'thinking', 'agent', 'thinking', 'md', 'footer']);
    assert.equal(t.bubble.children.filter(n => n.classList.contains('turn-batch-header')).length, 1,
        '整轮只有一个批次盖子：智能体卡不得切断前后过程行');
    assert.equal(t.bubble.children[2].getAttribute('data-turn-batch'), '1', '智能体卡是批次成员');
});

test('上一轮已登记卡片的迟到 start 被幂等拦截，不得切开新一轮正在输出的正文', () => {
    const t = setup();
    const oldCard = node(['agent-card']);
    oldCard.setAttribute('data-run-id', 'run-old');
    t.sess.agentCards['inv-stale'] = oldCard;
    t.sess.activeRunId = 'run-parent';
    t.sess.currentRunId = 'run-old'; // onWebChunk 会先被迟到帧自己的 runId 覆写
    t.pointer.textContent = '新一轮未收尾正文';
    t.sess.reasonBuffer = t.pointer.textContent;
    let finishes = 0;
    t.pointer._streamMd = { active: true, finish() { finishes++; this.active = false; } };
    start(t, 'inv-stale');
    assert.equal(finishes, 0, '陈旧 start 不得收敛新一轮正文渲染器');
    assert.equal(t.sess.currentBubbleEl, t.pointer, '陈旧 start 不得推进新一轮正文指针');
    assert.equal(t.sess.reasonBuffer, '新一轮未收尾正文', '待渲染正文不得被清空');
    assert.equal(t.sess.agentCards['inv-stale'], oldCard, '旧卡登记不得被迟到 start 覆盖');
    assert.equal(t.sess.agentStates['inv-stale'], undefined, '不得给迟到 start 另建输出状态');
});

test('重复 start 不得重复落卡或重置同一智能体的输出状态', () => {
    const t = setup();
    start(t, 'inv-duplicate');
    const card = t.sess.agentCards['inv-duplicate'];
    const state = t.sess.agentStates['inv-duplicate'];
    const pointer = t.sess.currentBubbleEl;
    start(t, 'inv-duplicate');
    assert.equal(t.bubble.children.filter(n => n.classList.contains('agent-card')).length, 1);
    assert.equal(t.sess.agentCards['inv-duplicate'], card);
    assert.equal(t.sess.agentStates['inv-duplicate'], state);
    assert.equal(t.sess.currentBubbleEl, pointer, '重放开始帧不得再次推进主正文');
});

test('旧正文在卡前保留且收敛，新正文指针在卡后', () => {
    const t = setup();
    t.pointer.textContent = '卡片前正文';
    t.sess.reasonBuffer = '待渲染尾部';
    t.pointer._streamMd = {
        active: true,
        finish() { t.pointer.textContent += t.sess.reasonBuffer; this.active = false; }
    };
    start(t, 'inv-text');
    /* 【2026-12 用户拍板】智能体卡入批 → 建卡即在其上方开盖子（旧正文仍是边界，
       批次盖子必须插在旧正文【之后】、卡【之前】，不得越到气泡最顶）。 */
    assert.deepEqual(order(t), ['md', 'batch', 'agent', 'md', 'footer']);
    assert.equal(t.sess.reasonBuffer, '');
    assert.equal(t.bubble.children[0].textContent, '卡片前正文待渲染尾部');
    assert.equal(t.bubble.children[2].getAttribute('data-turn-batch'), '1', '智能体卡是批次成员');
});

test('正文 → 智能体 → 正文：新旧正文分别在卡片两侧且不丢尾部', () => {
    const t = setup();
    t.getStreamMd(t.pointer).append('卡前未提交尾部');
    start(t, 'inv-text');
    assert.equal(t.pointer.textContent, '卡前未提交尾部', '换正文容器前必须提交旧缓冲');
    t.getStreamMd(t.sess.currentBubbleEl).append('卡后正文');
    const cardAt = t.bubble.children.indexOf(t.sess.agentCards['inv-text']);
    assert.ok(t.bubble.children.indexOf(t.pointer) < cardAt, '旧正文在卡前');
    assert.ok(cardAt < t.bubble.children.indexOf(t.sess.currentBubbleEl), '新正文不得绕回卡前');
    assert.equal(t.sess.currentBubbleEl._streamMd.buf, '卡后正文');
});

test('start → end → start 复用卡后空壳；重复 end 不得重复建卡或挪动主输出', () => {
    const t = setup();
    start(t, 'inv-life');
    const pointerAfterStart = t.sess.currentBubbleEl;
    end(t, 'inv-life');
    assert.equal(t.sess.currentBubbleEl, pointerAfterStart, 'end 必须复用 start 已建的空正文指针');
    /* 【2026-12 用户拍板】智能体卡入批：盖子常驻在卡上方，end 不删盖子也不新增。 */
    assert.deepEqual(order(t), ['batch', 'agent', 'md', 'footer']);
    const stateAfterEnd = t.sess._agentStateLast;
    end(t, 'inv-life');
    assert.equal(t.bubble.children.filter(n => n.classList.contains('agent-card')).length, 1);
    assert.equal(t.bubble.children.filter(n => n.classList.contains('turn-batch-header')).length, 1,
        '重复 end 不得重复建盖子');
    assert.equal(t.sess.currentBubbleEl, pointerAfterStart);
    assert.equal(t.sess._agentStateLast, stateAfterEnd, '重复 end 不得污染并行智能体归属');
    start(t, 'inv-life-next');
    assert.deepEqual(order(t), ['batch', 'agent', 'agent', 'md', 'footer']);
    assert.equal(t.bubble.children.filter(n => n.classList.contains('turn-batch-header')).length, 1,
        '连续智能体同属一个批次，不另起盖子');
});

test('无本地卡片的显式旧 run start 整体忽略；同帧回放仍允许补建历史卡', () => {
    const t = setup();
    t.sess.activeRunId = 'run-current';
    t.sess.currentRunId = 'run-old'; // 模拟 onWebChunk 已按迟到帧覆写
    let finishes = 0;
    t.pointer._streamMd = { active: true, finish() { finishes++; this.active = false; } };
    start(t, 'inv-lost-old', { runId: 'run-old' });
    assert.equal(finishes, 0);
    assert.equal(t.sess.currentBubbleEl, t.pointer);
    assert.equal(t.sess.agentCards['inv-lost-old'], undefined);
    assert.equal(t.bubble.children.filter(n => n.classList.contains('agent-card')).length, 0);
    t.sess._replaying = true;
    start(t, 'inv-history', { runId: 'run-old' });
    assert.equal(t.bubble.children.filter(n => n.classList.contains('agent-card')).length, 1,
        '回放历史轮不能因 activeRunId 暂属别轮而丢卡');
    t.appendReasonChunk(t.sess, '回放卡后的思考');
    assert.deepEqual(order(t), ['agent', 'thinking', 'md', 'footer']);
});

/* 去重表只该登记 end。把 start 也写进去时，一次 start 建卡后该键永久命中，
   任何合法重建（end 删掉活跃登记后的续帧、DOM 卸载重挂后的回放补卡）都会被吞掉。 */
test('start 不得写进去重表：同一 start 在活跃登记被移除后仍可重建卡片', () => {
    const t = setup();
    start(t, 'inv-rebuild');
    const handled = t.sess._handledAgentFrames || {};
    assert.equal(Object.keys(handled).filter(k => k.includes('|agent_start|')).length, 0,
        'start 帧不得登记去重键');
    // 模拟 end 已收卡（agentCards 登记被删）后，同 invocationId 的 start 续帧到达。
    delete t.sess.agentCards['inv-rebuild'];
    const before = t.bubble.children.filter(n => n.classList.contains('agent-card')).length;
    start(t, 'inv-rebuild');
    assert.equal(t.bubble.children.filter(n => n.classList.contains('agent-card')).length, before + 1,
        '登记已移除时 start 必须能重建，不能被自己的去重键吞掉');
    assert.ok(t.sess.agentCards['inv-rebuild'], '重建后必须重新登记，供后续工具帧嵌套');
});

test('end 仍登记去重键：卡片登记删除后迟到的重复 end 不再造卡', () => {
    const t = setup();
    start(t, 'inv-end-once');
    end(t, 'inv-end-once');
    const handled = t.sess._handledAgentFrames || {};
    assert.ok(Object.keys(handled).some(k => k.includes('|agent_end|inv-end-once')),
        'end 必须登记，否则迟到重放会补出一张完成卡');
    const count = t.bubble.children.filter(n => n.classList.contains('agent-card')).length;
    end(t, 'inv-end-once');
    assert.equal(t.bubble.children.filter(n => n.classList.contains('agent-card')).length, count);
});

/* 滚动改委托后，写入对象靠 wrap._thinkingHolder 反查。只在新建路径打标时，
   五秒窗口内**复用**刚收敛的块会把「用户已上翻」写进上一个 holder，
   本轮跟随判定失效。这里直接驱动真实的 ensureThinkingBlockCore 复用分支验证。 */
test('思考块复用路径必须重打 _thinkingHolder：滚动状态写进当前 holder', () => {
    const t = setup();
    const opts = {
        placeBlock(el, cur) { t.bubble.insertBefore(el, cur); },
        placeFresh(el) { t.bubble.insertBefore(el, t.footer); }
    };
    const block = t.ensureThinkingBlockCore(t.sess, t.sess, opts);
    const wrap = t.sess.thinkingBodyWrapEl;
    assert.ok(wrap, '新建路径必须留下 thinkingBodyWrapEl');
    assert.equal(wrap._thinkingHolder, t.sess, '新建路径打标');

    // 收敛 → 进入五秒复用窗口（同 run、无工具派发）。
    t.sess._thinkingInterruptedByAction = false;
    t.finishThinkingBlock(t.sess);
    assert.ok(t.sess._lastFinishedThinkingBlockEl, '收敛后应登记可复用块');
    const reused = t.ensureThinkingBlockCore(t.sess, t.sess, opts);
    assert.equal(reused, block, '五秒窗口内必须复用同一块，而不是新建');
    assert.equal(t.sess.thinkingBodyWrapEl._thinkingHolder, t.sess,
        '复用路径必须重打 holder，否则滚动状态写错对象');

    // 真实滚动实现按 holder 反查：距底 > 60 即认定用户上翻。
    const w = t.sess.thinkingBodyWrapEl;
    w.scrollHeight = 500; w.clientHeight = 100; w.scrollTop = 0;
    t.thinkingBodyScroll(w);
    assert.equal(t.sess.thinkingUserScrolledUp, true, '上翻状态必须落在当前 holder 上');
    w.scrollTop = 400;
    t.thinkingBodyScroll(w);
    assert.equal(t.sess.thinkingUserScrolledUp, false, '滚回底部必须恢复跟随');
});


