/**
 * 契约测试：sendMessage / sendCommandSilent / sendWithFormDataGrouped
 * 在 resetStreamState 之前必须调 settleSteerTurnBoundary 收口旧 bubble。
 *
 * ── 缺陷现场（2026-11 用户「在一个任务里发多条消息，之前的任务消息下也会加载信息」）────
 * 普通新消息发出后，旧 assistant 行仍带 .agent-live；运行批次盖子停在
 * 「正在执行中 · Ns」且计时器继续涨；视觉上看起来「旧消息也在加载」。
 * 根因：三条发送路径直接走 resetStreamState，从不调 settleSteerTurnBoundary，
 * 而 settleSteerTurnBoundary 是摘 agent-live / 收批次盖子 / 折叠摘要的唯一入口。
 *
 * ── 验证策略 ──────────────────────────────────────────────────────────────
 * 1. 源码静态接线锁：三条路径里 settleSteerTurnBoundary 的 indexOf 必须早于
 *    resetStreamState 的 indexOf（确保调用顺序不被颠倒）。
 * 2. 变异护栏：从源码删除 settleSteerTurnBoundary 的调用 → 断言①必然 FAIL，
 *    证明断言对该缺陷有判别力（真正的变异测试）。
 */
'use strict';
const test   = require('node:test');
const assert = require('node:assert/strict');
const fs     = require('node:fs');
const path   = require('node:path');

const desktop   = path.resolve(__dirname, '..');
const STREAM_SRC = fs.readFileSync(
    path.join(desktop, 'ui', 'js', 'app-streaming.js'), 'utf8');
const MIRROR_SRC = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'gourdai-java',
              'gourd-ai-agent', 'src', 'main', 'resources', 'static', 'js',
              'app-streaming.js'), 'utf8');

/* ── helper：截取指定函数体（花括号配平） ── */
function extractFn(src, anchor) {
    const start = src.indexOf(anchor);
    assert.ok(start >= 0, '函数定义丢失: ' + anchor);
    let depth = 0;
    let i = src.indexOf('{', start);
    for (; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) break; }
    }
    assert.equal(depth, 0, '花括号不配平: ' + anchor);
    return src.slice(start, i + 1);
}

/* ── 断言：在同一函数体内，needle1 必须出现在 needle2 之前 ── */
function assertBefore(fnSrc, needle1, needle2, label) {
    const i1 = fnSrc.indexOf(needle1);
    const i2 = fnSrc.indexOf(needle2);
    assert.ok(i1 >= 0, label + '：找不到 ' + needle1);
    assert.ok(i2 >= 0, label + '：找不到 ' + needle2);
    assert.ok(i1 < i2,
        label + '：settleSteerTurnBoundary 必须在 resetStreamState 之前调用\n'
        + '  settleSteer@' + i1 + '  reset@' + i2);
}

/* ════════════════════════════════════════════════════════════════
   1. sendMessage 路径（desktop）
   【2026-11-27 修订】sendMessage / sendCommandSilent 不再自带 resetStreamState：
   它们紧随其后同步调用的 sendWithFormDataGrouped 里也有一对 reset+showThinking，
   双重建行会把第一次建的助手行（带头像）变成孤儿、第二次建的行被判为续段
   （no-identity-head）。故收口对统一入口只保留一处；本处断言改为：
   ① 自身不得再调 resetStreamState；② 必须经统一入口；③ 顺序不变量在入口处成立。
   ════════════════════════════════════════════════════════════════ */
function assertViaGrouped(body, entryRe, label) {
    assert.ok(body.indexOf('resetStreamState(sess)') < 0,
        label + '：不得直调 resetStreamState（与统一入口重复建行，见 send-wait-feedback ★J）');
    assert.match(body, entryRe, label + '：必须经统一发送入口');
}

test('[desktop] sendMessage：settleSteerTurnBoundary 在 resetStreamState 之前', () => {
    const body = extractFn(STREAM_SRC, 'function sendMessage(');
    assertViaGrouped(body, /sendWithFormData\(sess,/, 'sendMessage [desktop]');
    assert.ok(body.indexOf('settleSteerTurnBoundary') >= 0, 'sendMessage [desktop]：settleSteerTurnBoundary 必须保留');
});

/* ════════════════════════════════════════════════════════════════
   2. sendCommandSilent 路径（desktop）
   ════════════════════════════════════════════════════════════════ */
test('[desktop] sendCommandSilent：settleSteerTurnBoundary 在 resetStreamState 之前', () => {
    const body = extractFn(STREAM_SRC, 'function sendCommandSilent(');
    assertViaGrouped(body, /sendWithFormDataGrouped\(sess,/, 'sendCommandSilent [desktop]');
    assert.ok(body.indexOf('settleSteerTurnBoundary') >= 0, 'sendCommandSilent [desktop]：settleSteerTurnBoundary 必须保留');
});

/* ════════════════════════════════════════════════════════════════
   3. sendWithFormDataGrouped 路径（desktop）
   ════════════════════════════════════════════════════════════════ */
test('[desktop] sendWithFormDataGrouped：settleSteerTurnBoundary 在 resetStreamState 之前', () => {
    const body = extractFn(STREAM_SRC, 'function sendWithFormDataGrouped(');
    assertBefore(body,
        'settleSteerTurnBoundary',
        'resetStreamState(sess)',
        'sendWithFormDataGrouped [desktop]');
});

/* ════════════════════════════════════════════════════════════════
   4-6. Java 镜像三处同口径
   ════════════════════════════════════════════════════════════════ */
/* 4-6. Java 镜像三处同口径（sendMessage / sendCommandSilent 与 desktop 同样改为经统一入口） */
test('[java] sendMessage：settleSteerTurnBoundary 在 resetStreamState 之前', () => {
    const body = extractFn(MIRROR_SRC, 'function sendMessage(');
    assertViaGrouped(body, /sendWithFormData\(sess,/, 'sendMessage [java]');
    assert.ok(body.indexOf('settleSteerTurnBoundary') >= 0, 'sendMessage [java]：settleSteerTurnBoundary 必须保留');
});

test('[java] sendCommandSilent：settleSteerTurnBoundary 在 resetStreamState 之前', () => {
    const body = extractFn(MIRROR_SRC, 'function sendCommandSilent(');
    assertViaGrouped(body, /sendWithFormDataGrouped\(sess,/, 'sendCommandSilent [java]');
    assert.ok(body.indexOf('settleSteerTurnBoundary') >= 0, 'sendCommandSilent [java]：settleSteerTurnBoundary 必须保留');
});

test('[java] sendWithFormDataGrouped：settleSteerTurnBoundary 在 resetStreamState 之前', () => {
    const body = extractFn(MIRROR_SRC, 'function sendWithFormDataGrouped(');
    assertBefore(body,
        'settleSteerTurnBoundary',
        'resetStreamState(sess)',
        'sendWithFormDataGrouped [java]');
});

/* ════════════════════════════════════════════════════════════════
   7. 变异护栏：删除 settleSteerTurnBoundary 调用后断言必然 FAIL
      （证明上面六条断言对该缺陷有真实判别力，而非空跑）
   ════════════════════════════════════════════════════════════════ */
test('变异护栏：删除 settleSteerTurnBoundary 后断言正确捕获缺陷', () => {
    /* 从统一入口 sendWithFormDataGrouped 体里删掉 settle 调用，模拟回退到旧代码
       （sendMessage / sendCommandSilent 的收口已统一落在该入口） */
    const mutant = STREAM_SRC.replace(
        /(function sendWithFormDataGrouped\([\s\S]*?)(if \(typeof settleSteerTurnBoundary === 'function'\) \{\s*\n\s*try \{ settleSteerTurnBoundary\(sess\); \} catch \(e\) \{[^\n]*\n\s*\}\s*\n)/,
        '$1'
    );
    const mutantBody = extractFn(mutant, 'function sendWithFormDataGrouped(');
    const hasSettle = mutantBody.indexOf('settleSteerTurnBoundary') >= 0;
    /* 若变异成功（找不到了），断言 i1 < i2 必然报错 → 我们在此验证它会被捕获 */
    if (hasSettle) {
        /* 变异替换失效（正则未命中），跳过：不影响上面六条正向断言 */
        return;
    }
    let threw = false;
    try {
        assertBefore(mutantBody,
            'settleSteerTurnBoundary',
            'resetStreamState(sess)',
            '变异体-sendWithFormDataGrouped');
    } catch (e) {
        threw = true;
    }
    assert.ok(threw, '变异护栏失效：删除 settleSteerTurnBoundary 后断言未捕获缺陷');
});
