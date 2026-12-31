'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const streaming = fs.readFileSync(path.resolve(__dirname, '../ui/js/app-streaming.js'), 'utf8');
const history = fs.readFileSync(path.resolve(__dirname, '../ui/js/app-history.js'), 'utf8');
const base = fs.readFileSync(path.resolve(__dirname, '../ui/js/app-base.js'), 'utf8');

function extract(name, source = streaming) {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name + ' missing');
    const open = source.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < source.length; i++) {
        if (source[i] === '{') depth++;
        if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
    }
    throw new Error('unterminated ' + name);
}

function harness(state) {
    const calls = { queue: [], attachments: [], normal: [], steer: 0, toasts: [] };
    const sess = { sessionId: 'work-enter', ...state };
    const input = { value: 'next message' };
    const context = {
        inChatMode: true, chatInput: input, welcomeInput: input,
        pendingFiles: [], activeSessionId: sess.sessionId, SESSION_ID: sess.sessionId,
        sessionMap: { [sess.sessionId]: sess }, currentChatIndex: 0,
        MAX_ATTACHMENTS: 10,
        getInputText() { return input.value.trim(); },
        subagentNames() { return []; },
        isBareSubagentSelection() { return false; },
        getSkillChips() { return []; },
        getPendingQuestionState() { return null; },
        recordQueue(target, text, imagePaths, filePaths) {
            calls.queue.push({ target, text, imagePaths, filePaths });
        },
        messageQueue: {
            add(sessionId, text, imagePaths, filePaths) {
                return Promise.resolve();
            }
        },
        withUploadedAttachments(target, text, done) {
            calls.attachments.push({ target, text });
            done({ imagePaths: ['u/a.png'], filePaths: [] });
        },
        updateMessageQueueUI() {},
        sendBlockedWithAttachments(target, text) { calls.attachments.push({ target, text }); },
        sendQueuedSteer() { calls.steer++; },
        sendWithFormData(target, text, files) { calls.normal.push({ target, text, files }); },
        GourdI18n: { t(key) { return key; } },
        showToast(key) { calls.toasts.push(key); },
        $: { extend(target, value) { return Object.assign(target, value); } },
        foldLongInputToAttachment() { return false; },
        appendUserMessage() {}, registerPendingEchoId() {}, setActiveSession() {},
        switchToChatMode() {}, saveChatToHistory() {}, ensureSidebarRefreshTimer() {},
        setBtnStopMode() {}, settleSteerTurnBoundary() {}, clearInput() {}, clearAttachmentPreview() {},
        window: { appMode: 'chat' }, console
    };
    context.window.messageQueue = context.messageQueue;
    vm.createContext(context);
    vm.runInContext(extract('queueRunningText').replace(
        'function queueRunningText(sess, text, imagePaths, filePaths, toastKey) {',
        'function queueRunningText(sess, text, imagePaths, filePaths, toastKey) { recordQueue(sess, text, imagePaths, filePaths);'
    ) + '\n' + extract('sendBlockedWithAttachments') + '\n' + extract('sendMessage'), context);
    return { context, sess, input, calls };
}

for (const [name, state] of [
    ['正在流式执行', { isStreaming: true }],
    ['首条消息仍在等待发送确认', { isStreaming: false, _awaitingSendAck: true }]
]) {
    test(name + '：Enter 与斜杠命令只入队，绝不直发插话', () => {
        const t = harness(state);
        t.context.sendMessage();
        assert.equal(t.calls.queue.length, 1);
        assert.equal(t.calls.queue[0].text, 'next message');
        assert.equal(t.calls.steer, 0);
        assert.equal(t.calls.normal.length, 0);
        assert.equal(t.calls.attachments.length, 0);

        t.input.value = '/clear';
        t.context.sendMessage();
        assert.equal(t.calls.queue.length, 2);
        assert.equal(t.calls.queue[1].text, '/clear');
        assert.equal(t.calls.steer, 0);
        assert.equal(t.calls.normal.length, 0);
    });
}

test('执行中带附件：先走既有落盘路径，再入队；命令带附件保留现场', () => {
    const t = harness({ isStreaming: true });
    t.context.pendingFiles.push({ name: 'a.png', type: 'image' });
    t.context.sendMessage();
    assert.equal(t.calls.attachments.length, 1);
    assert.equal(t.calls.attachments[0].text, 'next message');
    assert.equal(t.calls.queue.length, 1);
    assert.equal(t.calls.queue[0].text, 'next message');
    assert.deepEqual(t.calls.queue[0].imagePaths, ['u/a.png']);
    assert.equal(t.calls.steer, 0);

    t.input.value = '/clear';
    t.context.sendMessage();
    assert.equal(t.calls.attachments.length, 1);
    assert.deepEqual(t.calls.toasts, ['streaming.command_attachment_unsupported']);
    assert.equal(t.context.pendingFiles.length, 1);

    vm.runInContext('withUploadedAttachments = function(sess, text, cb) { cb({imagePaths:["u/a.png"],filePaths:[]}); };', t.context);
    t.context.sendBlockedWithAttachments(t.sess, 'look');
    assert.equal(t.calls.queue.length, 2);
    assert.equal(t.calls.queue[1].text, 'look');
});

test('连续异步入队不吞消息、不清后续草稿，回调不串会话', async () => {
    const t = harness({ isStreaming: true });
    const resolves = [];
    let adds = 0;
    t.context.messageQueue.add = t.context.window.messageQueue.add = () => {
        adds++;
        return new Promise(resolve => { resolves.push(resolve); });
    };
    t.context.clearInput = () => { t.input.value = ''; };
    t.context.clearAttachmentPreview = () => {};
    t.context.queueRunningText(t.sess, 'first message');
    t.context.queueRunningText(t.sess, 'first message');
    assert.equal(adds, 2, 'a slow request must not swallow the next Enter');
    t.input.value = 'new draft';
    resolves.forEach(resolve => resolve());
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(t.input.value, 'new draft', 'the old response must not clear the new draft');

    t.context.messageQueue.add = t.context.window.messageQueue.add = () => Promise.resolve();
    t.context.activeSessionId = 'other-session';
    t.context.queueRunningText(t.sess, 'background session');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(t.input.value, 'new draft', 'an inactive session must never consume the visible composer');

    t.context._pendingFilesVersion = 1;
    t.context.activeSessionId = t.sess.sessionId;
    t.input.value = 'with attachment';
    t.context.queueRunningText(t.sess, 'with attachment', ['uploads/a.png'], []);
    t.input.value = 'attachment draft';
    t.context._pendingFilesVersion = 2;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(t.input.value, 'attachment draft', 'an old attachment response must not clear a new attachment');
});

test('空闲发送仍走普通发送；Tab 不再占用为队列快捷键；旧运行提示栏彻底移除', () => {
    const t = harness({ isStreaming: false, _awaitingSendAck: false });
    t.context.sendMessage();
    assert.equal(t.calls.normal.length, 1);
    assert.equal(t.calls.queue.length, 0);
    assert.equal(t.calls.steer, 0);
    assert.doesNotMatch(history, /e\.key === 'Tab'[\s\S]{0,180}sendMessage\(/);
    assert.doesNotMatch(history + streaming, /sendMessage\((?:true|false)\)/);
    assert.doesNotMatch(base + history + streaming, /chatRunHint|run_hint_steer|run_hint_queue/);
    assert.equal(JSON.parse(fs.readFileSync(path.resolve(__dirname, '../ui/locales/zh-CN.json'), 'utf8')).app.placeholder_chat_running,
        'Enter 加入队列 · Shift+Enter 换行…');
});
