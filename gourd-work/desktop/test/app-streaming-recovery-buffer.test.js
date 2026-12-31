'use strict';

/* 恢复缓冲帧数/字节双上限及 overflow 后整段重建的行为回归。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const STREAMING = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-streaming.js'), 'utf8');
const HISTORY = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-history.js'), 'utf8');

function extractFn(name) {
    const source = name === 'drainGateBuffer' ? HISTORY : STREAMING;
    const start = source.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name + ' 必须存在');
    let depth = 0;
    for (let i = source.indexOf('{', start); i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error('unbalanced function: ' + name);
}

const BUFFER_BLOCK = STREAMING.slice(
    STREAMING.indexOf('var WEBGATE_MAX_RECONNECT = 10;'),
    STREAMING.indexOf('/* ---------- 归属（scope）推导：池的 key 从哪来 ---------- */')
);

function harness() {
    const timers = [];
    const requests = [];
    const loads = [];
    const rendered = [];
    const finished = [];
    const queued = [];
    const sandbox = {
        console: { warn() {}, error() {}, log() {} },
        sessionMap: {},
        window: { messageQueue: {} },
        GourdI18n: { t: k => k },
        activeSessionId: 'work-r',
        isStreaming: true,
        processMessageQueue: sid => queued.push(sid),
        ensureSidebarRefreshTimer() {},
        setBtnStopMode() {},
        appendErrorChunk() {},
        reportStreamPipelineError(where, err) { throw new Error(where + ': ' + err); },
        finishStream(sess) { sess.isStreaming = false; finished.push(sess.sessionId); },
        dispatchGateChunk(chunk) { rendered.push(chunk); },
        abortReplay(sess) {
            assert.equal(sess._gateBuffer.length, 0, 'abort/drain 前必须已清空残缺队列');
            sess._replaying = false;
            if (typeof sandbox.drainGateBuffer === 'function') sandbox.drainGateBuffer(sess);
            else sess._gateBuffering = false;
        },
        loadMessages(sess) {
            loads.push({ seq: sess.lastEventSeq, streaming: sess.isStreaming, runId: sess.activeRunId });
            sess._historyLoadXhr = {};
            sess._replaying = true;
            // 模拟真实 replaySession：从权威完整快照（含 user 与 done）替换旧流。
            const snapshot = sandbox.__snapshot || [];
            for (const chunk of snapshot) {
                rendered.push(chunk);
                const seq = Number(chunk.eventSeq || 0);
                if (seq) sess.lastEventSeq = Math.max(sess.lastEventSeq, seq);
            }
            const last = snapshot[snapshot.length - 1];
            sess.isStreaming = !!(sandbox.__running && (!last || last.type !== 'done'));
            sess._replaying = false;
            sess._historyLoadXhr = null;
            if (sandbox.__running) {
                const latest = snapshot.filter(c => c.runId).pop();
                if (latest) {
                    sess.currentRunId = latest.runId;
                    sess.activeRunId = latest.runId;
                }
            }
            sandbox.drainGateBuffer(sess);
        },
        setTimeout(fn) { const t = { fn, cleared: false }; timers.push(t); return t; },
        clearTimeout(t) { if (t) t.cleared = true; },
        $: {
            get(url) {
                const req = {
                    url, doneCb: null, failCb: null, alwaysCb: null,
                    done(cb) { this.doneCb = cb; return this; },
                    fail(cb) { this.failCb = cb; return this; },
                    always(cb) { this.alwaysCb = cb; return this; },
                    abort() { this.aborted = true; }
                };
                requests.push(req);
                return req;
            }
        }
    };
    sandbox.window.processMessageQueue = sandbox.processMessageQueue;
    vm.createContext(sandbox);
    vm.runInContext(BUFFER_BLOCK, sandbox);
    for (const name of [
        'applySequencedGateChunk', 'scheduleStreamingRecovery', 'finishGateBufferRebuild',
        'rebuildGateBufferFromSnapshot', 'recoverStreamingSession', 'drainGateBuffer'
    ]) vm.runInContext(extractFn(name), sandbox);
    return {
        sandbox, timers, requests, loads, rendered, finished, queued,
        tick() {
            const due = timers.splice(0).filter(t => !t.cleared);
            due.forEach(t => t.fn());
        }
    };
}

function session(h) {
    const sess = {
        sessionId: 'work-r', isStreaming: true, activeRunId: 'run-old',
        lastEventSeq: 1, _recovering: true, _recoverGeneration: 1,
        _gateBuffering: true, _gateBuffer: [], _gateBufferBytes: 0
    };
    h.sandbox.sessionMap[sess.sessionId] = sess;
    return sess;
}

function frame(seq, text) {
    return { type: 'text', sessionId: 'work-r', runId: 'run-old', eventSeq: seq, text: text || ('x' + seq) };
}

test('3000 条普通小帧仍完整保留，字节预算不改变既有帧数场景', () => {
    const h = harness();
    const sess = session(h);
    for (let seq = 2; seq <= 3001; seq++) assert.equal(h.sandbox.queueGateBuffer(sess, frame(seq)), true);
    assert.equal(sess._gateBuffer.length, 3000);
    assert.ok(sess._gateBufferBytes > 0 && sess._gateBufferBytes <= h.sandbox.GATE_BUFFER_MAX_BYTES);
    assert.equal(sess._gateBufferRebuildRequired, undefined);
    assert.equal(h.sandbox.GATE_BUFFER_MAX, 3000);
    assert.ok(h.sandbox.GATE_BUFFER_MAX_BYTES >= 16 * 1024 * 1024);
});

test('超长 full_text 整帧拒绝；overflow 后旧 epoch 不再积累或漂移', () => {
    const h = harness();
    const sess = session(h);
    assert.equal(h.sandbox.queueGateBuffer(sess, frame(2, 'prefix')), true);
    const huge = Object.assign(frame(3), { full_text: '汉'.repeat(h.sandbox.GATE_BUFFER_MAX_BYTES) });
    assert.equal(h.sandbox.queueGateBuffer(sess, huge), false);
    assert.equal(sess._gateBuffer.length, 0, '不得保留半截前缀，也不得把超大帧留在 replay');
    assert.equal(sess._gateBufferBytes, 0);
    assert.equal(sess._gateBufferOverflowed, true);
    assert.equal(sess._gateBufferRebuildRequired, true);
    const epoch = sess._gateBufferEpoch;
    assert.equal(h.sandbox.queueGateBuffer(sess, frame(4, 'old-epoch-tail')), false);
    assert.equal(h.sandbox.queueGateBuffer(sess, { type: 'done', sessionId: 'work-r', eventSeq: 5 }), false);
    assert.equal(sess._gateBufferEpoch, epoch, '冻结后同 epoch 不得反复 reset/漂移');
    assert.equal(h.rendered.length, 0);
});

test('帧数 overflow 与字节 overflow 同样冻结，且不出现 MAX_SAFE_INTEGER 游标', () => {
    const h = harness();
    const sess = session(h);
    for (let seq = 2; seq <= 3001; seq++) h.sandbox.queueGateBuffer(sess, frame(seq));
    assert.equal(sess._gateBuffer.length, 3000);
    assert.equal(h.sandbox.queueGateBuffer(sess, frame(3002)), false);
    assert.equal(sess._gateBufferRebuildRequired, true);
    assert.equal(sess._gateBuffer.length, 0);
    assert.equal(sess.lastEventSeq, 1);
    assert.notEqual(sess._replayResumeAfter, Number.MAX_SAFE_INTEGER);
});

test('未 overflow 的正常恢复仍按序 flush，中间帧与 done 各消费一次', () => {
    const h = harness();
    const sess = session(h);
    h.sandbox.queueGateBuffer(sess, frame(4, 'tail'));
    h.sandbox.queueGateBuffer(sess, frame(3, 'middle'));
    h.sandbox.queueGateBuffer(sess, frame(3, 'middle-duplicate'));
    h.sandbox.recoverStreamingSession(sess);
    assert.equal(h.requests.length, 1);
    h.requests[0].doneCb({ data: { events: [frame(2, 'first')], hasMore: false, running: true } });
    h.requests[0].alwaysCb();
    assert.deepEqual(h.rendered.map(c => c.eventSeq), [2, 3, 4]);
    assert.equal(sess.lastEventSeq, 4);
    assert.equal(sess._gateBufferBytes, 0);
    assert.equal(sess._recovering, false);
    assert.equal(sess.isStreaming, true);
});

test('overflow 新 epoch 统一 reset 后走完整快照，旧 streaming 正确终态且不重复 user/done', () => {
    const h = harness();
    const sess = session(h);
    sess._resumePromise = { abort() { this.aborted = true; } };
    const oldRequest = sess._resumePromise;
    h.sandbox.queueGateBuffer(sess, Object.assign(frame(2), { full_text: 'x'.repeat(h.sandbox.GATE_BUFFER_MAX_BYTES + 1) }));
    h.sandbox.__snapshot = [
        { type: 'user', sessionId: 'work-r', eventSeq: 1, text: 'question' },
        frame(2, 'complete answer'),
        { type: 'done', sessionId: 'work-r', runId: 'run-old', eventSeq: 3 }
    ];
    h.sandbox.__running = false;

    h.sandbox.recoverStreamingSession(sess);
    assert.equal(h.loads.length, 1, '必须走 loadMessages 整段重建，不得 afterSeq 残篇恢复');
    assert.equal(h.requests.length, 0);
    assert.equal(h.loads[0].seq, 0, '新 epoch 不得沿用旧游标');
    assert.equal(oldRequest.aborted, true, '旧 epoch 请求必须失效');
    assert.equal(sess._gateBufferRebuildPending, true);
    // 新 epoch 已由权威快照接管；新旧帧都不得趁间隙混入或被收尾静默丢弃。
    assert.equal(h.sandbox.queueGateBuffer(sess, frame(99, 'stale')), false);
    sess._gateBuffer = [];
    sess._gateBufferBytes = 0;
    h.tick();

    assert.equal(sess._gateBufferRebuildRequired, false);
    assert.equal(sess._gateBufferRebuildPending, false);
    assert.equal(sess._gateBuffer.length, 0);
    assert.equal(sess._gateBufferBytes, 0);
    assert.equal(sess.isStreaming, false, '服务端已 done 的旧流必须终态收口');
    assert.equal(sess.activeRunId, null);
    assert.equal(sess.lastEventSeq, 3);
    assert.equal(h.rendered.filter(c => c.type === 'user').length, 1);
    assert.equal(h.rendered.filter(c => c.type === 'done').length, 1);
    assert.equal(h.loads.length, 1, '完成观察不得重复回放');
    assert.deepEqual(h.queued, ['work-r']);
});

test('完整快照仍 running 时恢复新 epoch 流态，不错误 finish 旧 run', () => {
    const h = harness();
    const sess = session(h);
    h.sandbox.queueGateBuffer(sess, Object.assign(frame(2), { full_text: 'x'.repeat(h.sandbox.GATE_BUFFER_MAX_BYTES + 1) }));
    h.sandbox.__snapshot = [frame(2, 'continued')];
    h.sandbox.__running = true;
    h.sandbox.recoverStreamingSession(sess);
    h.tick();
    assert.equal(sess.isStreaming, true);
    assert.equal(sess._recovering, false);
    assert.equal(sess._gateBufferRebuildRequired, false);
    assert.equal(h.finished.length, 0, '运行中快照不得制造 done/finish');
    assert.equal(sess.activeRunId, 'run-old', '运行中必须保留权威 runId 供中断/插话使用');
    assert.deepEqual(h.queued, [], '运行中不得提前派发下一条用户消息');
});

test('旧 afterSeq 响应在 overflow 后不得消费残缺缓冲，必须改走权威快照', () => {
    const h = harness();
    const sess = session(h);
    h.sandbox.recoverStreamingSession(sess);
    assert.equal(h.requests.length, 1);
    const old = h.requests[0];
    h.sandbox.queueGateBuffer(sess, Object.assign(frame(3), {
        full_text: 'x'.repeat(h.sandbox.GATE_BUFFER_MAX_BYTES + 1)
    }));
    h.sandbox.__snapshot = [frame(2, 'complete')];
    old.doneCb({ data: { events: [frame(2, 'partial')], hasMore: false, running: true } });
    h.tick();
    assert.equal(h.loads.length, 1, '旧响应只复用已排定的唯一权威重建');
    assert.equal(sess._gateBufferRebuildPending, true);
    assert.equal(sess._gateBuffering, true);
    assert.equal(sess._recovering, false);
    h.tick();
    assert.equal(sess._gateBufferRebuildRequired, false);
});

test('旧请求失败与重建同步异常均保留冻结态，并可再次发起完整重建', async () => {
    const h = harness();
    const sess = session(h);
    h.sandbox.recoverStreamingSession(sess);
    const old = h.requests[0];
    h.sandbox.queueGateBuffer(sess, Object.assign(frame(3), {
        full_text: 'x'.repeat(h.sandbox.GATE_BUFFER_MAX_BYTES + 1)
    }));
    old.failCb();
    assert.equal(h.loads.length, 0, '已有重建调度时旧 fail 不得并发拉快照');
    assert.equal(sess._recovering, false);
    assert.equal(sess._gateBuffering, true);
    h.tick();
    assert.equal(h.loads.length, 1, '到期调度仍发起唯一一次权威快照');
    h.tick();
    assert.equal(sess._gateBufferRebuildRequired, false);

    const again = session(h);
    h.sandbox.queueGateBuffer(again, Object.assign(frame(3), {
        full_text: 'x'.repeat(h.sandbox.GATE_BUFFER_MAX_BYTES + 1)
    }));
    const before = h.loads.length;
    const workingLoad = h.sandbox.loadMessages;
    h.sandbox.loadMessages = () => {
        h.sandbox.loadMessages = workingLoad; // 仅首次同步失败，退避后可成功
        throw new Error('offline');
    };
    h.sandbox.reportStreamPipelineError = () => {};
    h.sandbox.recoverStreamingSession(again);
    assert.equal(h.loads.length, before);
    assert.equal(again._gateBufferRebuildRequired, true);
    assert.equal(again._gateBufferRebuildPending, false);
    assert.equal(again._gateBuffering, true);
    assert.equal(again._gateBufferRebuildTimer !== null, true);
    h.sandbox.recoverStreamingSession(again); // 同步异常内部收口，不冒泡给重连入口
    await h.tick(); // 同步失败后由已安排的 1s 重建定时器自动重试
    assert.equal(h.loads.length, before + 1, '失败定时器必须真正重试: ' + JSON.stringify({
        loads: h.loads,
        timers: h.timers.map(t => ({ cleared: t.cleared })),
        pending: again._gateBufferRebuildPending,
        recovering: again._recovering,
        required: again._gateBufferRebuildRequired
    }));
    await h.tick();
    assert.equal(again._gateBufferRebuildRequired, false);
});
