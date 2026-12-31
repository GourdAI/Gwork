/**
 * 契约测试：首屏按用户消息分批（rounds=1）+ 回放运行身份还原（2026-12-30 内存治理）。
 *
 * 用户报障：「桌面端的消息加载，会瞬时达到 2G 的内存加载……看看是不是和移动端那样
 * 根据用户消息分批加载交互更合理」。
 *
 * 本机实测（CDP 接运行中的 WebView2 + 直连内核）：
 *  · 旧首屏 rounds=5 & maxBytes=8MB：6 个 40~84MB 大会话**全部 truncated=true**，
 *    其中 3 个连「用户最后一句提问」都被预算截掉（页内 user 帧数 = 0）；
 *    work-mwrbw9tp 首屏 887 事件 → 4 行 / 4,583 元素 / DOM +34,481 / 监听器 +534。
 *  · 新首屏 rounds=1 & maxBytes=24MB：6 个会话**全部 truncated=false、user 帧恒 1**；
 *    work-mwrbw9tp 首屏 346 事件 → 2 行 / 1,857 元素 / DOM +5,748。
 *  · 回放收尾不还原 activeRunId ⇒ app-lazy-turn 的静止判定恒假：实测某历史会话
 *    activeRunId 残留 run-004468cc，sweepContainer 返回 0；置 null 后立刻卸掉
 *    1,460 个过程节点，容器元素 15,788 → 770。
 *
 * 本文件锁住这三件事的**源码形状**（行为侧由 CDP 实测与 event-delegate 契约承担）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(path.join(UI, p), 'utf8').replace(/^\uFEFF/, '');
const history = read('js/app-history.js');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');
const clean = stripComments(history);

/* 取函数体（首匹配到平衡花括号收口，剥注释后解析）。 */
function fnBody(src, name) {
    const i = src.indexOf('function ' + name + '(');
    assert.ok(i >= 0, '函数缺失: ' + name);
    const open = src.indexOf('{', i);
    let d = 1, j = open + 1;
    while (j < src.length && d > 0) {
        if (src[j] === '{') d++;
        else if (src[j] === '}') d--;
        j++;
    }
    return src.slice(open + 1, j - 1);
}

test('★ 首屏 rounds=1：一轮 = 一条用户提问 + 其后完整回答（与移动端同语义）', () => {
    assert.match(clean, /var REPLAY_PAGE_ROUNDS\s*=\s*1\s*;/,
        '首屏必须只加载最新一轮；改回 5 会让大会话首屏一次铺 3~4 万 DOM 节点');
    assert.match(clean, /var REPLAY_PAGE_MAX_BYTES\s*=\s*24\s*\*\s*1024\s*\*\s*1024\s*;/,
        '预算只当安全阀：内核按原始行字节计，8MB 实际只放行约 1MB，会截掉用户那句提问');
});

test('★ 首屏与翻页共用同一页宽常量（不得一处改一处漏）', () => {
    const load = fnBody(clean, 'loadMessages');
    const more = fnBody(clean, 'loadMoreMessages');
    assert.match(load, /REPLAY_PAGE_ROUNDS/, '初始加载必须走常量');
    assert.match(more, /REPLAY_PAGE_ROUNDS/, '上滑翻页必须走同一常量');
    assert.match(load, /REPLAY_PAGE_MAX_BYTES/);
    assert.match(more, /REPLAY_PAGE_MAX_BYTES/);
});

test('★ 普通会话保留上滑翻页：rounds=1 不得复用 scheduled 的「禁翻页」分支', () => {
    const more = fnBody(clean, 'loadMoreMessages');
    /* scheduled 会话才禁翻页（历史去右栏运行记录逐条回看）。普通会话 rounds=1 后
       更早轮次**必须**还能靠 beforeSeq 取回，否则用户只能看到最后一轮。 */
    assert.match(more, /beforeSeq/, '翻页必须带 beforeSeq 游标');
    const btn = fnBody(clean, 'updateLoadMoreBtn');
    assert.match(btn, /if \(isScheduledSessionEntry\(sess\)\)/,
        '禁翻页判定必须仍按定时任务会话身份，而不是按 rounds 值');
    assert.ok(!/REPLAY_PAGE_ROUNDS/.test(btn),
        '按钮显隐不得与页宽常量耦合：普通会话 rounds=1 后仍要出「加载更早」');
});

test('★ 回放前快照运行身份，收尾按「是否仍在跑」还原（惰性卸载的静止判定前提）', () => {
    const body = fnBody(clean, 'replaySession');
    assert.match(body, /var runIdentityBefore\s*=\s*\{\s*activeRunId:[\s\S]{0,120}currentRunId:/,
        '回放开始必须快照 activeRunId / currentRunId（onWebChunk 会用历史帧覆写它们）');
    assert.match(body, /var stillRunning\s*=\s*!!\(restoreState && \(resumeState \|\| restoreState\.wasStreaming !== false\)\)/,
        '只有「服务端仍在跑」或「prepend 期间实时流仍在跑」才保留回放写入的 runId');
    const restore = body.slice(body.indexOf('var stillRunning'));
    assert.match(restore, /sess\.activeRunId\s*=\s*runIdentityBefore\.activeRunId/);
    assert.match(restore, /sess\.currentRunId\s*=\s*runIdentityBefore\.currentRunId/);
});

test('★ 异常兜底收尾同样还原运行身份（否则半成品回放把卸载永久钉死）', () => {
    const fb = fnBody(clean, 'finishReplayFallback');
    assert.match(fb, /sess\.activeRunId\s*=\s*runIdentityBefore\.activeRunId/);
    assert.match(fb, /sess\.currentRunId\s*=\s*runIdentityBefore\.currentRunId/);
});

test('★ 每页落地后立即登记一次卸载扫描（30s 定时器会被每次翻页重置）', () => {
    const body = fnBody(clean, 'replaySession');
    assert.match(body, /GourdTurnLazyTurn\.schedule\(sess\.container,\s*0\)/,
        '翻页收尾必须 schedule(container, 0)：否则连续上滑时 30s 定时器被反复重置，永不卸载');
    /* 必须排除游离回放（lazy-turn restore 用的临时会话），否则会给临时容器留定时器 */
    const i = body.indexOf('GourdTurnLazyTurn.schedule(sess.container, 0)');
    const guard = body.slice(Math.max(0, i - 400), i);
    assert.match(guard, /!isolatedReplay/, '游离回放不得登记卸载扫描');
});

test('★ 运行身份还原不得破坏「服务端仍在跑」的续流（resumeState 分支保留 runId）', () => {
    const body = fnBody(clean, 'replaySession');
    /* resumeState 来自 keepOpen.running：本轮真的在跑，runId 必须留，
       否则新 run 的 done 会被当 stale 吞掉（app-streaming.js 的 stale 判定）。 */
    assert.match(body, /var restoreState = resumeState \|\| liveState;/);
    const seg = body.slice(body.indexOf('var stillRunning'), body.indexOf('var stillRunning') + 600);
    assert.match(seg, /if \(!stillRunning\)/, '还原必须是条件的，不能无条件清 runId');
});

/* 回放有**三个**出口：正常收尾 replayDoneCore、异常兜底 finishReplayFallback、
   中止 abortReplay（切会话 / 驱逐 / 门禁重建）。前两个在 app-history.js 的闭包里，
   第三个在 app-base.js，拿不到 runIdentityBefore —— 必须经会话字段传递，
   否则「回放中途被中止」的会话带着历史 runId 停在静止态，过程 DOM 永不卸载。 */
test('★ 中止回放（abortReplay）是第三出口，同样必须还原运行身份', () => {
    const body = fnBody(clean, 'replaySession');
    assert.match(body, /sess\._replayRunIdentity\s*=\s*runIdentityBefore/,
        '快照必须挂到会话上，否则 app-base.js 的 abortReplay 无从还原');

    const base = stripComments(read('js/app-base.js'));
    const abort = fnBody(base, 'abortReplay');
    const seg = abort.slice(abort.indexOf('sess._replayRunIdentity'));
    assert.match(abort, /var identityBefore = sess\._replayRunIdentity/);
    assert.match(abort, /if \(identityBefore && !sess\.isStreaming\)/,
        '仍在跑时不得覆盖实时 runId；静止态才还原');
    assert.match(seg, /sess\.activeRunId\s*=\s*identityBefore\.activeRunId/);
    assert.match(seg, /sess\.currentRunId\s*=\s*identityBefore\.currentRunId/);
    assert.match(abort, /sess\._replayRunIdentity\s*=\s*null/,
        '用完即清，避免过期快照被下一次中止误用');
});

test('★ 另两个出口收口后清掉快照，避免过期身份被 abortReplay 误用', () => {
    const done = fnBody(clean, 'replaySession');
    const at = done.indexOf('var stillRunning');
    assert.ok(at >= 0);
    assert.match(done.slice(at, at + 700), /sess\._replayRunIdentity\s*=\s*null/);
    const fb = fnBody(clean, 'finishReplayFallback');
    assert.match(fb, /sess\._replayRunIdentity\s*=\s*null/);
});
/* agent_end 去重表键是 runId|agent_end|invocationId。整页重建（初始加载）会把真实容器
   整体换掉并按落盘帧重放同一 run 的 end，残留键会把回放的 end 判成「已消费」吞掉，
   新建的卡永远停在 streaming/loading。prepend 只往现有 DOM 前面插，旧的卡仍在，
   绝不能作废它们的幂等键；游离按需回放用全新临时会话，本来就没有旧键。 */
test('★ 整页重建必须作废 agent_end 去重表，prepend 与游离回放不得作废', () => {
    const body = fnBody(clean, 'replaySession');
    assert.match(body, /if \(!prepend && !isolatedReplay\) sess\._handledAgentFrames = null/,
        '只有整页重建能作废去重表；prepend / 游离回放作废会吞掉旧卡迟到的重复 end');
    const legacy = fnBody(clean, 'loadMessagesLegacy');
    assert.match(legacy, /sess\._handledAgentFrames = null/,
        'legacy 纯文本整页替换同样必须作废');
});
