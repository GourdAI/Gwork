/* 任务收尾提醒（app-task-notify.js）：三端共用消费逻辑的契约
 *
 * 用户报障「移动端任务完成后状态栏没有消息通知」，修复为内核 `session_task_finished`
 * 帧（`*` 通道）→ 各端按「窗口在后台 / 不在看这个会话」决定是否弹系统通知 + 标题未读数。
 * 本测试锁的是 PC 桌面壳 + 浏览器 Web 端共用的这段消费逻辑：
 *   1) 正在看这个会话且窗口在前台 → 不打扰（不计未读、不弹）
 *   2) 窗口在后台（hidden 或无焦点）→ 未读 +1 + 弹通知
 *   3) 在前台但看的是别的会话 → 未读 +1 + 弹通知
 *   4) 桌面壳（__GOURD_IPC__.notifyTaskFinished）优先，浏览器 Notification 不触发；无桥接时才走 Notification
 *   5) 文案按 status 取 i18n；completed 带 preview 作正文，挂起态用固定引导文案
 *   6) 重新获得焦点 / 页面可见 → 未读清零、标题还原
 *   7) app-streaming.js 必须在通用流式分支之前消费该帧，且恢复期直通（不进 _gateBuffer）
 * 用 vm 跑真实模块，document/window 用最小桩。 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-task-notify.js'), 'utf8');
const STREAMING = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-streaming.js'), 'utf8');
const BOOTSTRAP = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-bootstrap.js'), 'utf8');
const LOCALES = path.join(__dirname, '..', 'ui', 'locales');

const I18N = {
    'task_notify.completed': 'Task finished',
    'task_notify.question': 'Needs your answer',
    'task_notify.hitl': 'Awaiting approval',
    'task_notify.max_turns': 'Turn limit reached',
    'task_notify.error': 'Task failed',
    'task_notify.untitled': 'Untitled task',
    'task_notify.body_completed': 'Click to view the reply',
    'task_notify.body_question': 'Paused — answer the question to continue',
    'task_notify.body_hitl': 'Paused — approve the action to continue',
    'task_notify.body_max_turns': 'Stopped after reaching the turn limit',
    'task_notify.body_error': 'Stopped by an error'
};

/* 最小 document 桩：title 走真实的 getter/setter（模块会 hook Document.prototype.title），
 * hidden / hasFocus 可控；window 上挂 addEventListener 记录回调，便于触发 focus。 */
function makeEnv(opts) {
    const state = { hidden: !!opts.hidden, focus: opts.focus !== false, title: 'GWork - demo' };
    const listeners = {};
    const doc = {
        get hidden() { return state.hidden; },
        hasFocus: () => state.focus,
        addEventListener: () => {}
    };
    Object.defineProperty(doc, 'title', {
        configurable: true,
        get: () => state.title,
        set: (v) => { state.title = v; }
    });
    const sandbox = {
        document: doc,
        Document: function Document() {},
        console,
        Date,
        Object,
        String,
        RegExp,
        Math,
        window: null
    };
    sandbox.window = sandbox;
    sandbox.addEventListener = (name, cb) => { (listeners[name] = listeners[name] || []).push(cb); };
    sandbox.Notification = opts.Notification || undefined;
    sandbox.__GOURD_IPC__ = opts.ipc || undefined;
    sandbox.GourdI18n = { t: (k) => (k in I18N ? I18N[k] : k) };
    if (opts.activeSessionId !== undefined) sandbox.activeSessionId = opts.activeSessionId;
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    return {
        sandbox,
        state,
        fire: (name) => (listeners[name] || []).forEach((cb) => cb()),
        stats: () => sandbox.__gworkTaskNotifyStats(),
        handle: (chunk) => sandbox.handleTaskFinishedChunk(chunk)
    };
}

function chunk(sessionId, status, extra) {
    return Object.assign({ type: 'session_task_finished', sessionId, status, title: '修复登录', preview: '', createdAt: 1 }, extra || {});
}

test('正在看这个会话且窗口在前台 → 不计未读、不弹通知', () => {
    const calls = [];
    const env = makeEnv({ ipc: { notifyTaskFinished: (o) => calls.push(o) }, activeSessionId: 'work-1' });
    env.handle(chunk('work-1', 'completed', { preview: '已完成' }));
    assert.deepStrictEqual(calls, []);
    assert.equal(env.state.title, 'GWork - demo', 'title untouched');
    assert.equal(JSON.stringify(env.stats()), JSON.stringify({ unread: 0, raised: 0 }));
});

test('窗口在后台（hidden）→ 未读 +1、标题加前缀、桌面壳弹通知', () => {
    const calls = [];
    const env = makeEnv({ hidden: true, ipc: { notifyTaskFinished: (o) => calls.push(o) }, activeSessionId: 'work-1' });
    env.handle(chunk('work-1', 'completed', { preview: '已完成 3 个修改' }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].title, 'Task finished · 修复登录');
    assert.equal(calls[0].body, '已完成 3 个修改');
    assert.equal(calls[0].sessionId, 'work-1');
    assert.equal(env.state.title, '(1) GWork - demo');
    assert.equal(JSON.stringify(env.stats()), JSON.stringify({ unread: 1, raised: 1 }));
});

test('在前台但看的是别的会话 → 仍计未读并弹通知', () => {
    const calls = [];
    const env = makeEnv({ ipc: { notifyTaskFinished: (o) => calls.push(o) }, activeSessionId: 'work-other' });
    env.handle(chunk('work-1', 'completed'));
    assert.equal(calls.length, 1);
    assert.equal(env.state.title, '(1) GWork - demo');
});

test('失焦但页面可见（点了别的窗口）→ 视为后台，弹通知', () => {
    const calls = [];
    const env = makeEnv({ focus: false, ipc: { notifyTaskFinished: (o) => calls.push(o) }, activeSessionId: 'work-1' });
    env.handle(chunk('work-1', 'completed'));
    assert.equal(calls.length, 1);
});

test('挂起态文案：question / hitl 用引导语，不带 preview', () => {
    const calls = [];
    const env = makeEnv({ hidden: true, ipc: { notifyTaskFinished: (o) => calls.push(o) } });
    env.handle(chunk('work-1', 'question', { preview: '不该出现' }));
    env.handle(chunk('work-2', 'hitl'));
    env.handle(chunk('work-3', 'max_turns'));
    env.handle(chunk('work-4', 'error', { preview: 'No model configured' }));
    assert.deepStrictEqual(calls.map((c) => [c.title, c.body]), [
        ['Needs your answer · 修复登录', 'Paused — answer the question to continue'],
        ['Awaiting approval · 修复登录', 'Paused — approve the action to continue'],
        ['Turn limit reached · 修复登录', 'Stopped after reaching the turn limit'],
        ['Task failed · 修复登录', 'No model configured']
    ]);
    assert.equal(env.state.title, '(4) GWork - demo', 'unread accumulates');
});

test('无标题回落 untitled；completed 无 preview 用通用正文', () => {
    const calls = [];
    const env = makeEnv({ hidden: true, ipc: { notifyTaskFinished: (o) => calls.push(o) } });
    env.handle(chunk('work-1', 'completed', { title: '', preview: '' }));
    assert.equal(calls[0].title, 'Task finished · Untitled task');
    assert.equal(calls[0].body, 'Click to view the reply');
});

test('重新获得焦点 / 页面可见 → 未读清零、标题还原（幂等）', () => {
    const env = makeEnv({ hidden: true, ipc: { notifyTaskFinished: () => {} } });
    env.handle(chunk('work-1', 'completed'));
    assert.equal(env.state.title, '(1) GWork - demo');
    env.state.hidden = false;
    env.fire('visibilitychange');
    assert.equal(env.state.title, 'GWork - demo');
    env.fire('focus');
    assert.equal(env.state.title, 'GWork - demo');
    assert.equal(JSON.stringify(env.stats()), JSON.stringify({ unread: 0, raised: 1 }));
});

test('无桌面桥接时走浏览器 Notification；permission=default 只请求授权不补发', () => {
    const shown = [];
    let requested = 0;
    function FakeNotification(title, opts) { shown.push([title, opts.body, opts.tag]); this.close = () => {}; }
    FakeNotification.permission = 'granted';
    FakeNotification.requestPermission = () => { requested++; };
    const env = makeEnv({ hidden: true, Notification: FakeNotification });
    env.handle(chunk('work-1', 'completed', { preview: 'ok' }));
    assert.equal(shown.length, 1);
    assert.equal(shown[0][2], 'gwork-task-finished');
    assert.equal(requested, 0, 'granted → no request');

    function PendingNotification() { throw new Error('must not construct'); }
    PendingNotification.permission = 'default';
    PendingNotification.requestPermission = () => { requested++; };
    const env2 = makeEnv({ hidden: true, Notification: PendingNotification });
    env2.handle(chunk('work-1', 'completed'));
    assert.equal(requested, 1, 'default → request once, nothing shown');

    function DeniedNotification() { throw new Error('must not construct'); }
    DeniedNotification.permission = 'denied';
    const env3 = makeEnv({ hidden: true, Notification: DeniedNotification });
    env3.handle(chunk('work-1', 'completed'));
    assert.equal(env3.state.title, '(1) GWork - demo', 'denied → still counts unread, just no toast');
});

test('去重按 (sessionId, runId, status) 身份：同一帧两次只算一次，同毫秒不同会话各算各的', () => {
    const calls = [];
    const env = makeEnv({ hidden: true, ipc: { notifyTaskFinished: (o) => calls.push(o) } });
    const c = chunk('work-1', 'completed', { runId: 'run-a' });
    env.handle(c);
    env.handle(c);
    // 同一毫秒内另一个会话收尾（并行任务）：不能被时间窗吞掉
    env.handle(chunk('work-2', 'completed', { runId: 'run-b' }));
    // 同会话同 run 但状态不同（理论上不会，防御口径）：算另一条
    env.handle(chunk('work-1', 'error', { runId: 'run-a' }));
    assert.equal(calls.length, 3);
    assert.equal(env.stats().unread, 3);
});

test('app-streaming.js：session_task_finished 在通用分支之前消费；恢复期直通不进 _gateBuffer', () => {
    const dispatch = STREAMING.slice(STREAMING.indexOf('function dispatchGateChunk(chunk) {'));
    const branch = dispatch.indexOf("chunk.type === 'session_task_finished'");
    assert.ok(branch > 0, 'dispatchGateChunk 必须有 session_task_finished 分支');
    const listHint = dispatch.indexOf("chunk.type === 'session_list_changed'");
    const sidGuard = dispatch.indexOf('if (!sid) return; // 无 sessionId 的消息丢弃');
    assert.ok(branch < sidGuard && listHint < sidGuard, '两个提示帧分支都必须在 sessionId 守卫与通用流式分支之前');
    const handlerAt = dispatch.indexOf('window.handleTaskFinishedChunk(chunk)');
    assert.ok(handlerAt > branch && handlerAt < listHint, '分支内调用 app-task-notify.js 的入口');
    const ret = dispatch.slice(handlerAt).indexOf('return;');
    assert.ok(ret > 0 && ret < 200, '消费后必须 return，不得放行到通用分支');
    // 恢复期直通：与 running 翻转帧同一豁免
    assert.match(STREAMING, /var isTaskFinishedHint = chunk\.type === 'session_task_finished';/);
    assert.match(STREAMING, /if \(gateSess && !isRunningHint && !isTaskFinishedHint && \(gateSess\._replaying/);
});

test('app-bootstrap.js：app-task-notify.js 已登记进脚本装配表（桌面壳与浏览器同一入口）', () => {
    assert.match(BOOTSTRAP, /'\/js\/app-task-notify\.js'/);
    const at = BOOTSTRAP.indexOf("'/js/app-task-notify.js'");
    const streamingAt = BOOTSTRAP.indexOf("'/js/app-streaming.js'");
    assert.ok(streamingAt > 0 && streamingAt < at, 'app-streaming.js 先于 notify 加载（dispatch 时入口已就位即可，顺序不敏感，但保持流式模块在前的既有惯例）');
});

test('12 份语言包都有 task_notify 全部 11 个键（locale-parity 之外的消费方契约）', () => {
    const required = ['completed', 'question', 'hitl', 'max_turns', 'error', 'untitled',
        'body_completed', 'body_question', 'body_hitl', 'body_max_turns', 'body_error'];
    for (const f of fs.readdirSync(LOCALES)) {
        const pack = JSON.parse(fs.readFileSync(path.join(LOCALES, f), 'utf8'));
        assert.ok(pack.task_notify, f + ': task_notify 块缺失');
        for (const k of required) {
            assert.equal(typeof pack.task_notify[k], 'string', f + ': task_notify.' + k + ' 缺失');
            assert.ok(pack.task_notify[k].length > 0, f + ': task_notify.' + k + ' 为空');
        }
    }
});
