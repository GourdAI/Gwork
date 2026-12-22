/**
 * 契约测试：question_answered 帧**必须**落内容区问答记录（qa-record），不能因「没有匹配状态」被吞掉。
 *
 * 【2026-12-22 用户报障「问答卡提交后，内容区问答记录有的展示、有的不展示」】
 * 真因：handleQuestionAnsweredFrame 第一行 `if (!st) return;`（以及两个「不同题」分支 return），
 * 导致回放窗口里只有 question_answered（question 帧在上一页 / 被回放隔离跳过）或
 * probePendingQuestion 已把 _questionState 清成 null 时，这条已作答的问答在内容区**一条记录都不落**。
 * appendQuestionAnswerRecord 本身支持「无题面只渲染答案」，是调用方把它整个吞掉了。
 *
 * 口径（钉死）：
 *   1) 无状态 + 帧带 actionId      → 落记录（state 传 null，不带题面），不动状态、不调 syncQuestionCard
 *   2) 无状态 + 帧无 actionId      → 不落记录（旧帧无去重键，维持原行为）
 *   3) 状态是另一题（实时/回放）   → 落记录（state 传 null），**当前卡状态与卡片一律不动**
 *   4) 同题（实时）                → 落记录（带 state）、清状态、syncQuestionCard
 *   5) 回放 + 帧无 actionId        → 不落记录、不动状态（旧帧无去重键）
 *   6) 记录渲染抛错                → 不得向外抛（主链路不塌），同题时状态照常清
 *   7) 回放 + 状态无 actionId + 帧带 actionId → 落记录（无题面）、不动状态（codereview 补漏）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'ui', 'js', 'app-message.js');

function loadHandler() {
    const src = fs.readFileSync(SRC, 'utf8');
    const lines = src.split(/\r?\n/);            // 文件可能是 CRLF：按行切，别用 '\n}\n' 硬匹配
    const startIdx = lines.findIndex((l) => l.startsWith('function handleQuestionAnsweredFrame'));
    assert.ok(startIdx >= 0, 'handleQuestionAnsweredFrame 必须存在于 app-message.js');
    let endIdx = -1;
    for (let i = startIdx + 1; i < lines.length; i++) {
        if (lines[i] === '}') { endIdx = i; break; }   // 函数体顶格收尾
    }
    assert.ok(endIdx > startIdx, '必须能定位到函数结尾');
    const fnSrc = lines.slice(startIdx, endIdx + 1).join('\n');
    const factory = new Function(
        'appendQuestionAnswerRecord', 'syncQuestionCard', 'activeSessionId', 'sessionMap', 'console',
        fnSrc + '\nreturn handleQuestionAnsweredFrame;'
    );
    return factory;
}

function makeEnv(opts) {
    opts = opts || {};
    const calls = { record: [], sync: 0 };
    const handler = loadHandler()(
        function (sess, state, chunk) {
            calls.record.push({ sess: sess, state: state, actionId: chunk && chunk.actionId });
            if (opts.recordThrows) throw new Error('boom');
        },
        function () { calls.sync += 1; },
        opts.activeSessionId === undefined ? 'S1' : opts.activeSessionId,
        {},
        { error: function () { /* 静默 */ } }
    );
    return { handler: handler, calls: calls };
}

function chunk(actionId) {
    return { type: 'question_answered', toolName: 'ask_user', actionId: actionId, args: { answers: [{ index: 0, text: '方案A', skipped: false, custom: false }] } };
}

test('★ 无状态 + 帧带 actionId：必须落记录（不带题面），且不动状态/不重绘卡', () => {
    const env = makeEnv();
    const sess = { sessionId: 'S1', _questionState: null };
    env.handler(sess, chunk('A1'));
    assert.equal(env.calls.record.length, 1, '无状态时也必须落一条问答记录');
    assert.equal(env.calls.record[0].state, null, '无匹配状态时 state 必须传 null（不带题面，防张冠李戴）');
    assert.equal(env.calls.record[0].actionId, 'A1');
    assert.equal(sess._questionState, null, '不得凭空造状态');
    assert.equal(env.calls.sync, 0, '无卡可同步：不得调 syncQuestionCard');
});

test('★ 无状态 + 帧无 actionId：不落记录（旧帧无去重键，维持原行为）', () => {
    const env = makeEnv();
    const sess = { sessionId: 'S1', _questionState: null };
    env.handler(sess, chunk(''));
    assert.equal(env.calls.record.length, 0);
    assert.equal(env.calls.sync, 0);
});

test('★ 实时帧属于另一题：落记录，但当前待答卡状态与卡片一律不动', () => {
    const env = makeEnv();
    const st = { actionId: 'B', questions: [{ header: '当前题' }] };
    const sess = { sessionId: 'S1', _questionState: st };
    env.handler(sess, chunk('A'));
    assert.equal(env.calls.record.length, 1, '另一题的闭环帧也必须落记录');
    assert.equal(env.calls.record[0].state, null, '不同题不得借用当前 state 的题面');
    assert.equal(sess._questionState, st, '当前卡状态必须原样保留');
    assert.equal(env.calls.sync, 0, '不得重绘/收起当前卡');
});

test('★ 回放帧属于另一题：同样落记录，且不动当前卡', () => {
    const env = makeEnv();
    const st = { actionId: 'B', questions: [{ header: '当前题' }] };
    const sess = { sessionId: 'S1', _questionState: st, _replaying: true };
    env.handler(sess, chunk('A'));
    assert.equal(env.calls.record.length, 1);
    assert.equal(env.calls.record[0].state, null);
    assert.equal(sess._questionState, st, '回放隔离：当前卡不得被历史帧清掉');
    assert.equal(env.calls.sync, 0);
});

test('★ 同题（实时）：带题面落记录 + 清状态 + 重绘卡', () => {
    const env = makeEnv();
    const st = { actionId: 'A', questions: [{ header: '题面' }] };
    const sess = { sessionId: 'S1', _questionState: st };
    env.handler(sess, chunk('A'));
    assert.equal(env.calls.record.length, 1);
    assert.equal(env.calls.record[0].state, st, '同题必须带 state（记录要题面）');
    assert.equal(sess._questionState, null, '闭环后必须清状态');
    assert.equal(env.calls.sync, 1, '活动会话必须重绘（收卡）');
});

test('★ 回放 + 身份无法比对（帧或状态无 actionId）：不落记录、不动状态', () => {
    const env = makeEnv();
    const st = { actionId: '', questions: [] };
    const sess = { sessionId: 'S1', _questionState: st, _replaying: true };
    env.handler(sess, chunk(''));
    assert.equal(env.calls.record.length, 0);
    assert.equal(sess._questionState, st);
    assert.equal(env.calls.sync, 0);
});

/* 【codereview 补漏】上一版把「回放 + 身份无法比对」整格 return 掉，于是
   「回放期 + 状态没有 actionId（老 question 帧）+ 应答帧带 actionId」这一格仍然一条记录都不落，
   与「帧带 actionId 就必落」的口径自相矛盾。记录与状态必须解耦：记录照落（无题面），状态不动。 */
test('★ 回放 + 状态无 actionId + 帧带 actionId：必须落记录（无题面），且不动当前卡', () => {
    const env = makeEnv();
    const st = { actionId: '', questions: [{ header: '老帧题面' }] };
    const sess = { sessionId: 'S1', _questionState: st, _replaying: true };
    env.handler(sess, chunk('A1'));
    assert.equal(env.calls.record.length, 1, '帧带 actionId（有去重键）就必落记录');
    assert.equal(env.calls.record[0].state, null, '身份对不上：不得借用当前 state 的题面');
    assert.equal(sess._questionState, st, '回放隔离：当前卡状态原样保留');
    assert.equal(env.calls.sync, 0, '不得重绘/收起当前卡');
});

/* 实时侧同一格（状态无 actionId + 帧带 actionId）：记录照落、状态照清（旧口径就是无条件清）。 */
test('★ 实时 + 状态无 actionId + 帧带 actionId：落记录（无题面）并清状态', () => {
    const env = makeEnv();
    const st = { actionId: '', questions: [{ header: '老帧题面' }] };
    const sess = { sessionId: 'S1', _questionState: st };
    env.handler(sess, chunk('A1'));
    assert.equal(env.calls.record.length, 1);
    assert.equal(env.calls.record[0].state, null, 'state.actionId 为空 ≠ 帧 actionId：不得带题面');
    assert.equal(sess._questionState, null, '实时帧维持旧行为：无条件收卡');
    assert.equal(env.calls.sync, 1);
});

test('★ 记录渲染抛错：不得向外抛；同题时状态照常清、卡照常收', () => {
    const env = makeEnv({ recordThrows: true });
    const st = { actionId: 'A', questions: [] };
    const sess = { sessionId: 'S1', _questionState: st };
    assert.doesNotThrow(() => env.handler(sess, chunk('A')), '记录渲染异常不得打断主链路');
    assert.equal(sess._questionState, null);
    assert.equal(env.calls.sync, 1);
});

test('★ 非活动会话同题闭环：清状态但不重绘卡（syncQuestionCard 只服务活动会话）', () => {
    const env = makeEnv({ activeSessionId: 'OTHER' });
    const st = { actionId: 'A', questions: [] };
    const sess = { sessionId: 'S1', _questionState: st };
    env.handler(sess, chunk('A'));
    assert.equal(env.calls.record.length, 1);
    assert.equal(sess._questionState, null);
    assert.equal(env.calls.sync, 0);
});
