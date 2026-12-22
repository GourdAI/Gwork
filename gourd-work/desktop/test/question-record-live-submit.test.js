/**
 * 契约测试：桌面端**本机提交**问答后，内容区必须落下问答记录（qa-record）。
 *
 * 【2026-12-22 用户报障（桌面端）：「卡能答，答完内容区没有问答记录」】
 * 真因（真实源码实跑复现）：handleQuestionResponse 的 onDone 里
 *     appendQuestionAnswerRecord(sess, st, { actionId, args: { answers: buildQuestionAnswersPayload(st) } })
 * 多包了一层 —— buildQuestionAnswersPayload() 返回的是 `{answers:[...]}`（对象），
 * 于是 args.answers 不是数组；而 appendQuestionAnswerRecord 第一道门禁就是
 *     if (!Array.isArray(answers) || answers.length === 0) return;
 * 记录被**静默丢弃**。随后 onDone 把 _questionState 清成 null，
 * 迟到的 question_answered 帧在旧实现里又因 `if (!st) return` 一条不落 ——
 * 「有没有记录」完全取决于 WS 帧与 HTTP 响应谁先到（竞态），所以是「有的展示、有的不展示」。
 *
 * 口径（钉死）：
 *   1) onDone 交给记录渲染的 args.answers **必须是数组**，且长度 = 题数；
 *   2) 走真实 appendQuestionAnswerRecord：必须真的产出 .qa-record 元素（innerHTML 含答案）；
 *   3) 提交后状态必须清空、卡片必须重绘；
 *   4) 响应非 200 时不得落记录（提交失败由 onFail 回退）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const SRC = path.join(__dirname, '..', 'ui', 'js', 'app-message.js');
const src = fs.readFileSync(SRC, 'utf8').replace(/^﻿/, '');

function extractFn(name) {
    const idx = src.indexOf('function ' + name + '(');
    assert.ok(idx >= 0, '源码必须含 ' + name);
    const start = src.indexOf('{', idx);
    let depth = 0;
    for (let i = start; i < src.length; i++) {
        const ch = src[i];
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) return src.slice(idx, i + 1); }
    }
    throw new Error('无法定位 ' + name + ' 结尾');
}

/** 真实源码三件套：提交入口 + payload 组装 + 记录渲染（后者带假 DOM/jQuery 壳） */
function makeEnv(opts) {
    opts = opts || {};
    const inserted = [];
    const calls = { sync: 0, cleared: false };

    const fakeEl = {
        attrs: {},
        className: '',
        innerHTML: '',
        setAttribute(k, v) { this.attrs[k] = v; }
    };
    const $ = function (sel) {
        if (typeof sel === 'string' && sel.charAt(0) === '<') {
            return { addClass: (c) => { fakeEl.className = c; return [fakeEl]; } };
        }
        return { find: () => ({ length: opts.dedupeHit ? 1 : 0 }), append: () => {}, before: () => {} };
    };

    const appendQuestionAnswerRecord = new Function(
        '$', 'renderRoot', 'escapeHtml', 'GourdI18n', 'QUESTION_RECORD_SVG',
        'formatQuestionAnswerForRecord', 'ensureAssistantBubble', 'insertBeforeActions',
        'advanceBodyPointer', 'isDetachedRenderTarget', 'document', 'scrollToBottom',
        'activeSessionId',
        extractFn('appendQuestionAnswerRecord') + '\nreturn appendQuestionAnswerRecord;'
    )(
        $, () => ({ nodeType: 1 }), (s) => String(s == null ? '' : s),
        { t: (k) => k }, '<svg></svg>',
        (q, item) => ({ title: (item && item.text) || '', desc: '', supplement: '', skipped: !!(item && item.skipped), custom: !!(item && item.custom) }),
        () => {}, (sess, el) => { inserted.push(el); }, () => {},
        () => true, { contains: () => false }, () => {}, 'S1'
    );

    const buildQuestionAnswersPayload = new Function(
        'skippedAnswer', 'questionIsMultiSelect',
        extractFn('buildQuestionAnswersPayload') + '\nreturn buildQuestionAnswersPayload;'
    )(
        (i) => ({ index: i, text: '', skipped: true, custom: false }),
        () => false
    );

    /* spy：真实记录函数外面包一层，只为观察 onDone 到底把什么 chunk 交给它（口径锁）。
       渲染仍走真实实现，被吞掉时 inserted 会是 0 条 —— 两条防线互相独立。 */
    const recordCalls = [];
    const recordSpy = function (sess, state, chunk) {
        recordCalls.push({ state: state, chunk: chunk });
        return appendQuestionAnswerRecord(sess, state, chunk);
    };

    const handleQuestionResponse = new Function(
        'harvestQuestionInputOnSubmit', 'activeSessionId', 'syncQuestionCard', 'resetStreamState',
        'setBtnStopMode', 'showThinking', 'buildQuestionAnswersPayload', 'postChatInput',
        'appendQuestionAnswerRecord', 'onFinishStream', 'console',
        extractFn('handleQuestionResponse') + '\nreturn handleQuestionResponse;'
    )(
        () => {}, 'S1', () => { calls.sync += 1; }, () => {},
        () => {}, () => {}, buildQuestionAnswersPayload,
        function (sess, fields, files, hooks) {
            calls.fields = fields;
            if (opts.busy) { hooks.onDone({ code: 200, data: 'busy' }); return; }
            if (opts.fail) { hooks.onFail({ status: 500 }); return; }
            hooks.onDone(opts.resp === undefined ? { code: 200 } : opts.resp);
        },
        recordSpy, () => {}, { error: () => {} }
    );

    return { handleQuestionResponse, appendQuestionAnswerRecord, recordCalls, inserted, calls, fakeEl };
}

function makeState() {
    return {
        actionId: 'A1',
        submitted: false,
        current: 0,
        questions: [{ header: '选哪个方案', options: [{ label: '方案A' }, { label: '方案B' }] }],
        answers: [{ text: '方案A', skipped: false, custom: false }],
        drafts: {}, detailOpen: {}
    };
}

test('★ 本机提交成功：必须真的落一条 .qa-record（innerHTML 含答案）', () => {
    const env = makeEnv();
    const sess = { sessionId: 'S1', _questionState: null };
    const st = makeState();
    sess._questionState = st;
    env.handleQuestionResponse(sess, st);

    assert.equal(env.inserted.length, 1, '提交成功后内容区必须落一条问答记录（旧实现为 0 条）');
    const el = env.inserted[0];
    assert.equal(el.className, 'qa-record');
    assert.equal(el.attrs['data-action-id'], 'A1', '记录必须带 actionId（帧到达时按它去重）');
    assert.ok(el.innerHTML.includes('方案A'), '记录必须渲染出答案文本');
    assert.equal(sess._questionState, null, '提交成功后必须清状态');
    assert.ok(env.calls.sync >= 1, '必须重绘卡片（收卡）');
});

test('★ onDone 交给记录渲染的 chunk：args.answers 必须是数组（不得再包一层）', () => {
    const env = makeEnv();
    const sess = { sessionId: 'S1', _questionState: makeState() };
    const st = sess._questionState;
    env.handleQuestionResponse(sess, st);

    assert.equal(env.recordCalls.length, 1, 'onDone 必须调用一次记录渲染');
    const chunk = env.recordCalls[0].chunk;
    assert.ok(chunk && chunk.args, '必须带 args');
    assert.ok(Array.isArray(chunk.args.answers),
        'args.answers 必须是数组 —— 旧实现多包一层变成 {answers:{answers:[...]}}，记录被第一道门禁静默丢弃');
    assert.equal(chunk.args.answers.length, st.questions.length, '答案条数必须等于题数');
    assert.equal(chunk.actionId, 'A1', '必须带 actionId（迟到的 question_answered 帧靠它去重）');
    assert.equal(env.recordCalls[0].state, st, '必须把当前 state 交给记录（题面从它取）');

    // 提交请求体口径不得被本次修复带偏：仍是 {answers:[...]}（走 JSON.stringify(payload)）
    const body = JSON.parse(env.calls.fields.questionAnswer);
    assert.ok(Array.isArray(body.answers) && body.answers.length === 1, 'questionAnswer 请求体仍是 {answers:[...]}');
    assert.equal(body.answers[0].text, '方案A');
    assert.equal(env.calls.fields.actionId, 'A1', '有 actionId 时必须随提交带上（后端据此回显到应答帧）');
});

/* 新口径的核心路径：没有匹配状态时记录函数必须能「只渲染答案」。
   always 测试把记录函数 stub 掉了，这里用真实实现钉死「state=null 不崩、不渲染题面行」。 */
test('★ 真实记录函数 + state=null：只渲染答案、不渲染题面行、不崩', () => {
    const env = makeEnv();
    const sess = { sessionId: 'S1' };
    env.appendQuestionAnswerRecord(sess, null, {
        actionId: 'A9',
        args: { answers: [{ index: 0, text: '方案A', skipped: false, custom: false }] }
    });
    assert.equal(env.inserted.length, 1, '无题面也必须落记录');
    const el = env.inserted[0];
    assert.equal(el.attrs['data-action-id'], 'A9');
    assert.ok(el.innerHTML.includes('方案A'), '必须渲染出答案文本');
    assert.ok(!el.innerHTML.includes('qa-record-q'), 'state=null 时不得渲染题面行（宁可少题面，不可张冠李戴）');
});

/* 幂等是「onDone 落一条 + 迟到的帧不再落」不重复的唯一保证，必须钉死。 */
test('★ 幂等：DOM 里已有同 actionId 记录时不得重复落', () => {
    const env = makeEnv({ dedupeHit: true });
    const sess = { sessionId: 'S1', _questionState: makeState() };
    env.handleQuestionResponse(sess, sess._questionState);
    assert.equal(env.recordCalls.length, 1, 'onDone 仍会调用记录渲染');
    assert.equal(env.inserted.length, 0, '但同 actionId 已存在 → 不得重复插入');
});

test('★ 响应非 200：不得落记录（提交失败由 onFail 回退，卡片恢复可答）', () => {
    const env = makeEnv({ resp: { code: 500 } });
    const sess = { sessionId: 'S1', _questionState: makeState() };
    const st = sess._questionState;
    env.handleQuestionResponse(sess, st);
    assert.equal(env.recordCalls.length, 0, '失败响应不得调用记录渲染');
    assert.equal(env.inserted.length, 0, '失败响应不得落记录');
    assert.equal(sess._questionState, st, '失败时状态不得被清（卡片仍可重试）');
});
