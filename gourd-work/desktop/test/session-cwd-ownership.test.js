/**
 * 会话归属头（X-Session-Cwd）客户端契约 —— 2026-12-13 报障「移动端对已有任务发起新会话后，
 * 桌面端找不到历史会话」的客户端防线。
 *
 * ── 为什么客户端也要管 ────────────────────────────────────────────────────
 * 内核侧守卫（`session_has_owner`）是最终兜底：已有归属的会话不会被 header 改绑。
 * 但客户端**主动声明一个不属于某会话的根**仍然有害——它会把「当前工作区」这个无关变量
 * 带进每个 select / todos 请求，任何一次内核侧的漏判都会立刻变成错位态。因此这里锁死
 * 一条规则：**回退到当前所选工作区只允许发生在「服务端从未落盘过」的会话上**。
 *
 * ── 两个方向的误判都锁 ───────────────────────────────────────────────────
 * 1. 「不在 sessionMap 里」≠ 新会话：`inheritSelectionToSession(newSessionId)` 在
 *    `setActiveSession` **之前**调用，此时新 id 还没有 SessionState。上一版把「无
 *    SessionState」判成非新会话，于是新建会话的继承 select 全都不带归属头 → 选择写进
 *    全局 context.json，而首条消息的 /web/chat/input 绑到项目根 → 两份 context.json。
 * 2. 「有 SessionState 且 lastEventSeq===0」≠ 新会话：刚点开一个已有会话、回放帧还没
 *    到达时 lastEventSeq 仍是 0，此时改模型就会误发当前工作区的头。故再查会话表。
 *
 * 本文件用 vm 沙箱跑真实源码里的 `sessionCwdHeaders` / `isBrandNewSession`，不写文本断言。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.resolve(__dirname, '..', 'ui', 'js');
const historyJs = fs.readFileSync(path.join(UI, 'app-history.js'), 'utf8').replace(/^\uFEFF/, '');

/** 抠出两个函数的真实源码（抠不到即失败，防改名后空转）。 */
function extract(name) {
    const start = historyJs.indexOf('function ' + name + '(');
    assert.ok(start >= 0, 'app-history.js 缺少 function ' + name);
    const open = historyJs.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < historyJs.length; i++) {
        const c = historyJs[i];
        if (c === '{') depth++;
        else if (c === '}') {
            depth--;
            if (depth === 0) return historyJs.slice(start, i + 1);
        }
    }
    throw new Error('unbalanced braces in ' + name);
}

const SRC = extract('sessionCwdHeaders') + '\n' + extract('isBrandNewSession');

/** 在给定上下文里跑真实实现。返回归一化后的普通对象（vm 沙箱里的对象原型不同，
 *  直接 deepEqual 会因跨 realm 原型不等而失败）。 */
function run({ sessionMap = {}, chatHistory = [], cwd = '' } = {}) {
    const sandbox = {
        sessionMap,
        chatHistory,
        getSessionCwd: () => cwd,
        encodeSessionCwdHeader: (t) => (t == null ? '' : String(t)),
    };
    vm.runInNewContext(SRC + '\nthis.sessionCwdHeaders = sessionCwdHeaders;', sandbox);
    return (sid) => Object.assign({}, sandbox.sessionCwdHeaders(sid));
}

test('① 已有会话（有会话表条目）：一律按自己的 projectRoot 发，绝不回退到当前工作区', () => {
    const headers = run({
        sessionMap: { 'work-old': { projectRoot: '', lastEventSeq: 0 } },
        chatHistory: [{ sessionId: 'work-old' }],
        cwd: 'C:/projA',
    });
    assert.deepEqual(headers('work-old'), {},
        '全局区已有会话 projectRoot 为空时不得带上当前工作区的头（否则会被绑到 projA）');
});

test('② 已有会话（服务端已产出过帧）：同样不回退', () => {
    const headers = run({
        sessionMap: { 'work-live': { projectRoot: '', lastEventSeq: 12 } },
        chatHistory: [],
        cwd: 'C:/projA',
    });
    assert.deepEqual(headers('work-live'), {},
        'lastEventSeq>0 说明服务端已为该会话产出过帧，归属已定');
});

test('③ 有归属的会话：按自己的根发，与当前工作区无关', () => {
    const headers = run({
        sessionMap: { 'work-bound': { projectRoot: 'C:/projB', lastEventSeq: 40 } },
        chatHistory: [{ sessionId: 'work-bound' }],
        cwd: 'C:/projA',
    });
    assert.deepEqual(headers('work-bound'), { 'X-Session-Cwd': 'C:/projB' });
});

test('④ 新建会话（尚无 SessionState）：必须回退到当前工作区', () => {
    const headers = run({ sessionMap: {}, chatHistory: [], cwd: 'C:/projA' });
    assert.deepEqual(headers('work-brandnew'), { 'X-Session-Cwd': 'C:/projA' },
        'inheritSelectionToSession 在 setActiveSession 之前调用，此刻没有 SessionState —— ' +
        '不回退就会让继承的模型/思考/上下文 select 写进全局 context.json，与首条消息绑定的项目那份分裂');
});

test('⑤ 新建会话（有 SessionState 但从未落盘）：同样回退', () => {
    const headers = run({
        sessionMap: { 'work-fresh': { projectRoot: '', lastEventSeq: 0 } },
        chatHistory: [],
        cwd: 'C:/projA',
    });
    assert.deepEqual(headers('work-fresh'), { 'X-Session-Cwd': 'C:/projA' });
});

test('⑥ 未选择工作区：新会话也不带头（与发送路径「空 cwd 不带头」逐字一致）', () => {
    const headers = run({ sessionMap: {}, chatHistory: [], cwd: '' });
    assert.deepEqual(headers('work-brandnew'), {});
});

test('⑦ 空 sid 不带头', () => {
    const headers = run({ sessionMap: {}, chatHistory: [], cwd: 'C:/projA' });
    assert.deepEqual(headers(''), {});
});
