'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const base = fs.readFileSync(path.join(__dirname, '../ui/js/app-base.js'), 'utf8');
function block(src, start, end) {
    const a = src.indexOf(start), b = src.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, start);
    return src.slice(a, b);
}
function harness(streaming = false) {
    const calls = [];
    const old = { parentNode: null };
    const container = {
        innerHTML: '<div>detached</div>',
        get firstChild() { return null; }
    };
    const sess = {
        sessionId: 'old', container, isStreaming: streaming,
        _fchHosts: { run: old }, _fchCards: { run: { el: old } },
        pendingToolCard: { detached: true }, toolCardsById: { a: {} }, agentStates: { a: {} },
        _gateBufferBytes: 12345, _gateBuffer: [{ text: 'old' }],
        _historyLoadGeneration: 7,
        _historyLoadXhr: { abort() { calls.push('history-abort'); } },
        _resumePromise: { abort() { calls.push('resume-abort'); } },
        _recoverRetryTimer: { name: 'retry' },
        _gateBufferRebuildRequired: true, _gateBufferRebuildPending: true,
        _gateBufferRebuildTimer: { name: 'rebuild' },
        _replayLoadMoreAnchorTimer: { name: 'anchor' },
        _loadMoreObserver: { dispose() { calls.push('observer-dispose'); } }
    };
    const sandbox = {
        window: {}, console, activeSessionId: 'current', sessionMap: { old: sess },
        _replayLoadMoreAnchorOwners: { old: {} },
        clearTimeout: t => calls.push('clear-timeout:' + t.name),
        clearInterval: t => calls.push('clear-interval:' + t.name),
        clearHistoryLoadingTimer: sid => calls.push('loading-timer:' + sid),
        $: () => ({ prev: () => ({ remove: () => calls.push('remove-load-more') }) }),
        abortReplay: () => calls.push('abort'),
        resetStreamState: (_, opts) => { calls.push('reset'); assert.equal(opts.destroying, true); },
        discardSessionStreamMd: () => calls.push('md'),
        discardAttachmentMetaSession: () => calls.push('attach'),
        disposePreviewIframes: () => calls.push('iframe'),
        invalidateFileChangesView: s => { s._fchDomReleased = true; s._fchViewEpoch = 1; calls.push('invalidate'); }
    };
    sandbox.window = sandbox;
    sandbox.window.GourdBgTasks = { evictSessionDom: () => calls.push('bg') };
    vm.createContext(sandbox);
    vm.runInContext(block(base, 'function sessionDomIsActive', 'function evictInactiveSessions'), sandbox);
    return { sandbox, sess, container, calls };
}
test('空壳释放与显式删除都清理 DOM 持有者、分页资源和在途请求', () => {
    const h = harness();
    assert.equal(h.sandbox.releaseSessionDom(h.sess, 'old'), false, '普通淘汰仍保护活跃恢复');
    assert.equal(h.sandbox.releaseSessionDom(h.sess, 'old', true), true, '显式删除必须走强制释放');
    assert.equal(h.container.innerHTML, '');
    assert.deepEqual(Object.keys(h.sess._fchHosts), []);
    assert.deepEqual(Object.keys(h.sess._fchCards), []);
    assert.equal(h.sess.pendingToolCard, null);
    assert.equal(h.sess._gateBufferBytes, 0);
    assert.equal(h.sess._fchDomReleased, true);
    assert.ok(h.calls.includes('reset') && h.calls.includes('md') && h.calls.includes('iframe'));
    assert.equal(h.sess._historyLoadGeneration, 8, '迟到历史响应必须失效');
    assert.equal(h.sess._historyLoadXhr, null);
    assert.equal(h.sess._gateBufferRebuildRequired, false);
    assert.equal(h.sess._gateBufferRebuildPending, false);
    assert.ok(h.calls.includes('history-abort') && h.calls.includes('resume-abort'));
    assert.ok(h.calls.includes('clear-timeout:retry') && h.calls.includes('clear-timeout:rebuild'));
    assert.ok(h.calls.includes('clear-interval:anchor') && h.calls.includes('observer-dispose'));
    assert.ok(h.calls.includes('remove-load-more'), '容器外的分页按钮也必须释放');
    assert.equal(h.sandbox._replayLoadMoreAnchorOwners.old, undefined);
    assert.equal(h.sandbox.releaseSessionDom(h.sess, 'old', true), true, '清理可重复调用');
});
test('运行中的后台会话绝不被普通释放清掉', () => {
    const h = harness(true);
    assert.equal(h.sandbox.releaseSessionDom(h.sess, 'old'), false);
    assert.equal(h.container.innerHTML, '<div>detached</div>');
    assert.equal(h.sess.pendingToolCard.detached, true);
    assert.equal(h.calls.length, 0);
});
test('保留数收紧后仍保护当前和后台会话，最老空壳也不会被跳过', () => {
    const released = [];
    const sessions = {};
    for (let i = 0; i < 3; i++) sessions['s' + i] = { sessionId: 's' + i, container: { children: [] }, lastActiveAt: i };
    sessions.current = { sessionId: 'current', container: { children: [] }, lastActiveAt: 0 };
    sessions.s0.isStreaming = true;
    const sandbox = { window: {}, console, sessionMap: sessions, activeSessionId: 'current', KEEP_ALIVE_SESSIONS: 1,
        releaseSessionDom: s => released.push(s.sessionId) };
    vm.createContext(sandbox);
    // 【codereview 2026-12-30】evictInactiveSessions 依赖 isVisuallyEmptyShell（判空口径与 CSS :empty 对齐），
    // 该函数定义在它之前；截取起点必须一并覆盖，否则沙箱里是 ReferenceError。
    vm.runInContext(block(base, 'function sessionDomIsActive', 'function releaseSessionDom') + block(base, 'function isVisuallyEmptyShell', '/* ===== Per-Session Input Draft'), sandbox);
    sandbox.evictInactiveSessions();
    assert.deepEqual(released, ['s1']);
});

/* agent_end 去重表必须与 DOM 同生共死：releaseSessionDom 之后重新进入会话走的是
   完整回放重建，同一 run 的 end 帧会再次到达；留着旧键会把回放的 end 判成「已消费」
   直接 return，新建的卡永远停在 streaming/loading。 */
test('整体释放必须作废 agent_end 去重表（否则回放重建的卡永远收不了 end）', () => {
    const h = harness();
    h.sess._handledAgentFrames = { 'run-1|agent_end|inv-1': true };
    assert.equal(h.sandbox.releaseSessionDom(h.sess, 'old', true), true);
    assert.equal(h.sess._handledAgentFrames, null, '去重表必须随 DOM 一起作废');
});
