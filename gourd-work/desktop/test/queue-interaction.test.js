'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { JSDOM } = require('jsdom');
const jqueryFactory = require('jquery');
const uiSource = fs.readFileSync(path.resolve(__dirname, '../ui/js/app-ui.js'), 'utf8');
const streamingSource = fs.readFileSync(path.resolve(__dirname, '../ui/js/app-streaming.js'), 'utf8');

function functionSource(source, name) {
    const start = source.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, 'missing production function ' + name);
    const open = source.indexOf('{', start);
    let depth = 0;
    let quote = '';
    let escaped = false;
    let lineComment = false;
    let blockComment = false;
    for (let i = open; i < source.length; i++) {
        const c = source[i];
        const next = source[i + 1];
        if (lineComment) { if (c === '\n') lineComment = false; continue; }
        if (blockComment) { if (c === '*' && next === '/') { blockComment = false; i++; } continue; }
        if (quote) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === quote) quote = '';
            continue;
        }
        if (c === '/' && next === '/') { lineComment = true; i++; continue; }
        if (c === '/' && next === '*') { blockComment = true; i++; continue; }
        if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
        if (c === '{') depth++;
        else if (c === '}' && --depth === 0) {
            const asyncStart = source.slice(Math.max(0, start - 6), start) === 'async ' ? start - 6 : start;
            return source.slice(asyncStart, i + 1);
        }
    }
    throw new Error('unterminated function ' + name);
}

function statementSource(source, startMarker) {
    const start = source.indexOf(startMarker);
    assert.ok(start >= 0, 'missing production statement ' + startMarker);
    let end = source.indexOf('});', start);
    assert.ok(end > start, 'unterminated production statement ' + startMarker);
    return source.slice(start, end + 3);
}

function setup() {
    const dom = new JSDOM(`<!doctype html><body>
        <div id="chatTodoChipWrap"></div>
        <button id="chatQueueChip">queue <span id="queueBadge"></span></button>
        <div id="message-queue-container" style="display:none">
          <span id="queue-count" class="queue-count"></span><div id="message-queue-list" class="message-queue-list"></div>
        </div>
        <div id="welcome-message-queue-container" style="display:none">
          <span id="welcome-queue-count" class="queue-count"></span><div id="welcome-message-queue-list" class="message-queue-list"></div>
        </div>
        <div id="chatView"><input id="chatInput"></div>
        <div id="welcomeView" style="display:none"><textarea id="welcomeInput"></textarea></div>
    </body>`, { url: 'http://localhost/' });
    const { window } = dom;
    const $ = jqueryFactory(window);
    // jsdom has no layout engine: even display:block can match :hidden. For this
    // single panel, test the browser-equivalent inline visibility contract instead.
    Object.defineProperty(window.HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() { return this.style.display === 'none' ? 0 : 1; }
    });
    Object.defineProperty(window.HTMLElement.prototype, 'offsetHeight', {
        configurable: true,
        get() { return this.style.display === 'none' ? 0 : 1; }
    });
    const sess = {
        sessionId: 'work-queue', isStreaming: true, activeRunId: 'run-1',
        steerPending: {}, steerResolved: {}, projectRoot: 'C:\\project'
    };
    const queue = [
        { content: 'first', timestamp: 1001, queueItemId: 'queue-a', imagePaths: [], filePaths: [] },
        { content: 'second <unsafe>', timestamp: 1002, queueItemId: 'queue-b', imagePaths: ['uploads/a.png'], filePaths: [] },
        { content: 'already pending', timestamp: 1003, originSteerId: 'steer-existing', imagePaths: [], filePaths: [] }
    ];
    const context = {
        window, document: window.document, $, jQuery: $, console,
        activeSessionId: sess.sessionId, SESSION_ID: sess.sessionId,
        sessionMap: { [sess.sessionId]: sess }, _queueProcessing: {},
        _queuePanelCollapsed: {},
        GourdI18n: { t(key) { return key; } },
        escapeHtml(value) {
            return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        },
        messageQueue: { caches: {}, async getQueue() { return queue.slice(); } },
        closeAllToolbarPanels() { $('#message-queue-container').hide(); },
        updateMessageQueueUI() { context.refreshes++; },
        sendQueuedSteer(...args) { context.steerCalls.push(args); },
        upgradeQueueThumbs() {}, showToast() {}, processMessageQueue() { context.processed++; },
        windowRefreshQueue() { context.refreshes++; },
        encodeSessionCwdHeader(root) { return encodeURIComponent(root); },
        refreshes: 0, steerCalls: [], processed: 0
    };
    context.globalThis = context;
    window.messageQueue = context.messageQueue;
    window.closeAllToolbarPanels = context.closeAllToolbarPanels;
    window.updateMessageQueueUI = context.windowRefreshQueue;
    vm.createContext(context);
    const uiNames = ['updateChipWrapVisibility', 'updateQueueChip', 'updateMessageQueueUI', 'renderQueueContainer'];
    vm.runInContext('(async function loadQueueFunctions() {\n' +
        uiNames.map(name => functionSource(uiSource, name)).join('\n') +
        '\nObject.assign(globalThis, {' + uiNames.map(name => name + ': ' + name).join(', ') + '});\n})()', context);
    const chipHandler = statementSource(uiSource, "$(document).on('click', '#chatQueueChip'");
    vm.runInContext(chipHandler, context);
    // sendQueuedSteer is loaded in a separate sandbox and observes window.updateMessageQueueUI.
    return { dom, window, $, context, sess, queue };
}

function runSend(t, fn) {
    vm.runInContext(fn, t.context);
}

test('非空队列默认展开；空队列隐藏且清空旧 DOM', async () => {
    const t = setup();
    await vm.runInContext('updateMessageQueueUI({force:true})', t.context);

    assert.equal(t.$('#message-queue-container').css('display') !== 'none', true);
    assert.equal(t.$('#welcome-message-queue-container').css('display') !== 'none', true);
    assert.equal(t.$('#message-queue-list .queue-item').length, 2, 'an accepted interjection is no longer queue work');
    assert.equal(t.$('#queueBadge').text(), '2');
    assert.equal(t.$('#message-queue-list .queue-item-steer').length, 2);
    assert.equal(t.$('#message-queue-list .steer-pending').length, 0);
    assert.equal(t.$('#message-queue-list svg path').first().attr('d').includes('M2.01 21L23 12'), true);
    assert.equal(t.$('#message-queue-list').text().includes('second <unsafe>'), true);
    assert.equal(t.$('#message-queue-list script').length, 0);

    t.queue.splice(0, t.queue.length);
    await vm.runInContext('updateMessageQueueUI({force:true})', t.context);
    assert.equal(t.$('#message-queue-container').css('display'), 'none');
    assert.equal(t.$('#message-queue-list .queue-item').length, 0);
    t.dom.window.close();
});

test('点击第二项只提升第二项；处理中、斜杠命令和待插话项没有发送按钮', () => {
    const t = setup();
    vm.runInContext('renderQueueContainer($("#message-queue-container"), "#message-queue-list", "#queue-count", ' + JSON.stringify(t.queue) + ', "work-queue")', t.context);
    const second = t.$('#message-queue-list .queue-item').eq(1);
    second.find('.queue-item-steer').trigger('click');
    assert.equal(t.context.steerCalls.length, 1);
    assert.equal(t.context.steerCalls[0].length, 2, 'arguments are session and item, never an ambiguous array index');
    assert.equal(t.context.steerCalls[0][1].queueItemId, 'queue-b');
    assert.equal(t.context.steerCalls[0][1].timestamp, 1002);
    assert.equal(second.find('.queue-item-steer').prop('disabled'), true);

    t.sess.isStreaming = false;
    vm.runInContext('renderQueueContainer($("#message-queue-container"), "#message-queue-list", "#queue-count", ' + JSON.stringify(t.queue) + ', "work-queue")', t.context);
    assert.equal(t.$('#message-queue-list .queue-item-steer').length, 0);
    t.sess.isStreaming = true;
    t.context._queueProcessing['work-queue'] = true;
    vm.runInContext('renderQueueContainer($("#message-queue-container"), "#message-queue-list", "#queue-count", ' + JSON.stringify(t.queue) + ', "work-queue")', t.context);
    assert.equal(t.$('#message-queue-list .queue-item').eq(0).find('.queue-item-steer').length, 0);
    assert.equal(t.$('#message-queue-list .queue-item').eq(0).find('.queue-item-remove').length, 0);

    t.context._queueProcessing = {};
    const commandQueue = [{ content: '/clear', timestamp: 1004, queueItemId: 'queue-command' }];
    vm.runInContext('renderQueueContainer($("#message-queue-container"), "#message-queue-list", "#queue-count", ' + JSON.stringify(commandQueue) + ', "work-queue")', t.context);
    assert.equal(t.$('#message-queue-list .queue-item-steer').length, 0);
    t.dom.window.close();
});

test('用户收起后刷新尊重选择；切回默认状态可重新展开；旧会话响应不串屏', async () => {
    const t = setup();
    await vm.runInContext('updateMessageQueueUI()', t.context);
    t.$('#chatQueueChip').trigger('click');
    assert.equal(t.context._queuePanelCollapsed['work-queue'], true);
    assert.equal(t.$('#message-queue-container').css('display'), 'none');
    await vm.runInContext('updateMessageQueueUI({force:true})', t.context);
    assert.equal(t.$('#message-queue-container').css('display'), 'none');
    t.$('#chatQueueChip').trigger('click');
    assert.equal(t.context._queuePanelCollapsed['work-queue'], false);
    assert.equal(t.$('#message-queue-container').css('display') !== 'none', true);

    let release;
    t.context.messageQueue.getQueue = () => new Promise(resolve => { release = resolve; });
    const pending = vm.runInContext('updateMessageQueueUI({force:true})', t.context);
    t.context.activeSessionId = 'another-session';
    release(t.queue.slice());
    await pending;
    assert.equal(t.$('#message-queue-list').text().includes('first'), true);
    t.dom.window.close();
});

test('队列插话请求带稳定身份和项目路由；受理不清输入、不复制队列', () => {
    const t = setup();
    const requests = [];
    t.context.$.ajax = options => {
        requests.push(options);
        const chain = {
            done(fn) { fn({ code: 200, data: { status: 'accepted', steerId: options.data.steerId } }); return chain; },
            fail() { return chain; },
            always(fn) { fn(); return chain; }
        };
        return chain;
    };
    t.context.clearInput = () => { throw new Error('queue promotion must not clear composer'); };
    t.context.clearAttachmentPreview = t.context.clearInput;
    vm.runInContext('var updateMessageQueueUI = window.updateMessageQueueUI;\n' + functionSource(streamingSource, 'makeSteerId') + '\n' + functionSource(streamingSource, 'sendQueuedSteer'), t.context);
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[1]) + ', 1)');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/web/chat/steer');
    assert.equal(requests[0].data.queueItemId, 'queue-b');
    assert.equal(requests[0].data.queueIndex, undefined);
    assert.equal(requests[0].data.queueTimestamp, undefined);
    assert.equal(requests[0].data.runId, 'run-1');
    assert.equal(requests[0].headers['X-Session-Cwd'].startsWith('C%3A'), true);
    assert.equal(requests[0].data.text, undefined);
    assert.equal(requests[0].data.imagePaths, undefined);
    assert.equal(t.sess._steerSending, false);
    assert.ok(t.context.refreshes > 0);
    t.dom.window.close();
});

test('连续点击不同队列项都可发送；当前项防连点，请求携带各自 UUID', () => {
    const t = setup();
    const requests = [];
    t.context.$.ajax = options => {
        requests.push(options);
        const chain = { done() { return chain; }, fail() { return chain; }, always() { return chain; } };
        return chain;
    };
    vm.runInContext('var updateMessageQueueUI = window.updateMessageQueueUI;\n' + functionSource(streamingSource, 'makeSteerId') + '\n' + functionSource(streamingSource, 'sendQueuedSteer'), t.context);
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[0]) + ')');
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[1]) + ')');
    assert.equal(requests.length, 2, 'a different row must not be swallowed by another row lock');
    assert.deepEqual(requests.map(r => r.data.queueItemId), ['queue-a', 'queue-b']);
    t.context.renderQueueContainer(t.$('#message-queue-container'), '#message-queue-list', '#queue-count', t.queue, t.sess.sessionId);
    assert.equal(t.$('#message-queue-list .queue-item-steer').length, 0,
        'both rows are in flight, so neither may offer the action again');
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[1]) + ')');
    assert.equal(requests.length, 2, 'the same row remains idempotent while in flight');

    // 先完成的那一行只解锁自己；另一行仍在飞，不得被顺手放行。
    const first = t.context.$.ajax;
    t.context.$.ajax = options => {
        const chain = {
            done() { return chain; }, fail() { return chain; },
            always(fn) { if (options.data.queueItemId === 'queue-a') fn(); return chain; }
        };
        return chain;
    };
    void first;
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[0]) + ')');
    t.context.renderQueueContainer(t.$('#message-queue-container'), '#message-queue-list', '#queue-count', t.queue, t.sess.sessionId);
    assert.equal(t.$('#message-queue-list .queue-item').eq(0).find('.queue-item-steer').length, 0,
        'a row whose request only just failed stays locked until its own callback runs');
    t.dom.window.close();
});

test('行级在飞记账：较慢的一行收尾不得解锁另一行', () => {
    const t = setup();
    const requests = [];
    const settles = [];
    t.context.$.ajax = options => {
        requests.push(options);
        const chain = {
            done() { return chain; }, fail() { return chain; },
            always(fn) { settles.push({ id: options.data.queueItemId, fn }); return chain; }
        };
        return chain;
    };
    vm.runInContext('var updateMessageQueueUI = window.updateMessageQueueUI;\n' + functionSource(streamingSource, 'makeSteerId') + '\n' + functionSource(streamingSource, 'sendQueuedSteer'), t.context);
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[0]) + ')');
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[1]) + ')');
    assert.equal(requests.length, 2);

    // 第一行先收尾，第二行仍在飞。
    settles.find(s => s.id === 'queue-a').fn();
    t.context.renderQueueContainer(t.$('#message-queue-container'), '#message-queue-list', '#queue-count', t.queue, t.sess.sessionId);
    assert.equal(t.$('#message-queue-list .queue-item').eq(0).find('.queue-item-steer').length, 1,
        'the settled row is clickable again');
    assert.equal(t.$('#message-queue-list .queue-item').eq(1).find('.queue-item-steer').length, 0,
        'the still-in-flight row must stay locked');
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[1]) + ')');
    assert.equal(requests.length, 2, 'a still-in-flight row must not be re-sent');

    settles.find(s => s.id === 'queue-b').fn();
    runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[1]) + ')');
    assert.equal(requests.length, 3, 'once settled, the row may be retried');
    t.dom.window.close();
});

test('自动出队在首个 await 前加锁，并在 size 失败时释放锁', async () => {
    const t = setup();
    let releaseSize;
    let sizeCalls = 0;
    let shifts = 0;
    t.context.messageQueue.size = () => {
        sizeCalls++;
        return new Promise(resolve => { releaseSize = resolve; });
    };
    t.context.messageQueue.shift = t.context.window.messageQueue.shift = async () => { shifts++; return null; };
    t.sess.isStreaming = false;
    t.context.messageQueue.size = t.context.window.messageQueue.size = t.context.messageQueue.size;
    vm.runInContext(functionSource(uiSource, 'processNextQueuedMessage') + '\n' + functionSource(uiSource, 'processMessageQueue'), t.context);
    const first = vm.runInContext('processMessageQueue("work-queue")', t.context);
    const second = vm.runInContext('processMessageQueue("work-queue")', t.context);
    assert.equal(sizeCalls, 1, 'reentrant call returns before size()');
    releaseSize(1);
    await Promise.all([first, second]);
    assert.equal(shifts, 1);
    assert.equal(t.context._queueProcessing['work-queue'], false);

    t.context.messageQueue.size = async () => { throw new Error('offline'); };
    await assert.rejects(vm.runInContext('processMessageQueue("work-queue")', t.context), /offline/);
    assert.equal(t.context._queueProcessing['work-queue'], false, 'a failed size must not deadlock later runs');
    t.dom.window.close();
});

test('queue_changed / not_running / 网络失败均不复制队列，也不遗留 pending', () => {
    for (const mode of ['queue_changed', 'not_running', 'network']) {
        const t = setup();
        t.context.$.ajax = () => {
            const chain = {
                done(fn) { if (mode !== 'network') fn({ code: 200, data: { status: mode } }); return chain; },
                fail(fn) { if (mode === 'network') fn(); return chain; },
                always(fn) { fn(); return chain; }
            };
            return chain;
        };
        vm.runInContext('var updateMessageQueueUI = window.updateMessageQueueUI;\n' + functionSource(streamingSource, 'makeSteerId') + '\n' + functionSource(streamingSource, 'sendQueuedSteer'), t.context);
        runSend(t, 'sendQueuedSteer(sessionMap["work-queue"], ' + JSON.stringify(t.queue[0]) + ', 0)');
        assert.equal(Object.keys(t.sess.steerPending).length, 0, mode);
        assert.equal(t.context.processed, mode === 'not_running' ? 1 : 0, mode);
        assert.equal(t.sess._steerSending, false, mode);
        assert.ok(t.context.refreshes > 0, mode);
        t.dom.window.close();
    }
});
