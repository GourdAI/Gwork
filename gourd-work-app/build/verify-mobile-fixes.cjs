'use strict';
/* ===== build/verify-mobile-fixes.cjs =====
 * gourd-work-app 的两处纯逻辑回归（uni-app x 组件无法在本机装载，
 * 故直接取源码中的真实实现执行，不用副本）：
 *
 *  1) 会话列表排序：sortInWorkspace 必须「置顶优先 + 时间倒序」。
 *     旧实现只比 pinned、其余 return 0，跨工作区 concat 后行序退化成
 *     「按 root 堆叠」，同一屏里"刚刚"和旧时间交错 —— 用户报障
 *     「消息加载有点杂乱无章」。
 *
 *  2) user 回显去重：内核广播 user 帧后，发送端必须按 clientMessageId
 *     精确跳过自己的气泡；他人的消息必须保留（PC 能看到手机发的话）。
 *
 * 运行：node build/verify-mobile-fixes.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
// 顶层 vm：第 56 节等处的沙箱跑真实 hook 要用（早先只在某一节块内 require，出了块就 ReferenceError）
const vm = require('node:vm');

const SRC_PATH = path.join(__dirname, '..', 'hooks', 'useConversations.ts');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

/** 从 TS 源码里截出某个函数/常量的完整定义（按大括号配平），不依赖行号。 */
function extractBlock(needle) {
    const start = SRC.indexOf(needle);
    if (start === -1) throw new Error('not found in useConversations.ts: ' + needle);
    let depth = 0;
    let seen = false;
    for (let i = SRC.indexOf('{', start); i < SRC.length; i++) {
        const c = SRC[i];
        if (c === '{') { depth++; seen = true; }
        else if (c === '}') {
            depth--;
            if (seen && depth === 0) return SRC.slice(start, i + 1);
        }
    }
    throw new Error('unbalanced braces for: ' + needle);
}

/** 把 TS 函数体转成可执行的 JS：去掉类型注解、接口形态。 */
function loadSortInWorkspace() {
    const block = extractBlock('function sortInWorkspace(');
    const js = block
        // 参数/返回类型注解
        .replace(/\(\s*list:\s*Conversation\[\]\s*\)\s*:\s*Conversation\[\]/g, '(list)')
        .replace(/\(\s*a:\s*Conversation\s*,\s*b:\s*Conversation\s*\)\s*:\s*number/g, '(a, b)')
        .replace(/:\s*Conversation\[\]/g, '')
        .replace(/:\s*number/g, '')
        .replace(/:\s*boolean/g, '');
    // eslint-disable-next-line no-new-func
    return new Function(js + '; return sortInWorkspace;')();
}

const sortInWorkspace = loadSortInWorkspace();

/* ---------------- 1) 排序 ---------------- */

const NOW = 1_700_000_000_000;
const mk = (id, pinned, ageMs) => ({ id, pinned, updatedAt: NOW - ageMs });

// 复刻 refreshConversations 的拼接形态：全局区在前、各项目区在后，
// 每段内部各自已按时间倒序 —— 跨段就没有时间轴了。
const globalRows = [mk('g-old', false, 3 * 86400_000), mk('g-mid', false, 3600_000)];
const projRows = [mk('p-new', false, 60_000), mk('p-newer', false, 5_000)];
const concat = globalRows.concat(projRows);

const sorted = sortInWorkspace(concat);

assert.deepEqual(sorted.map((c) => c.id), ['p-newer', 'p-new', 'g-mid', 'g-old'],
    'non-pinned rows must be ordered by updatedAt desc across workspaces, not by concat order');

// 置顶始终在前，且置顶组内部同样按时间倒序
const withPins = [
    mk('a', false, 1_000),
    mk('pin-old', true, 90 * 86400_000),
    mk('b', false, 500),
    mk('pin-new', true, 5_000),
];
assert.deepEqual(sortInWorkspace(withPins).map((c) => c.id), ['pin-new', 'pin-old', 'b', 'a'],
    'pinned rows lead, and are themselves ordered by recency');

// 不能原地改入参（refreshConversations 会把结果直接赋给 conversations.value）
const input = [mk('x', false, 10), mk('y', false, 1)];
const snapshot = input.map((c) => c.id);
sortInWorkspace(input);
assert.deepEqual(input.map((c) => c.id), snapshot, 'sortInWorkspace must not mutate its input');

// 同毫秒时必须稳定（v-for 用 id 做 key，抖动会导致行闪动）
assert.deepEqual(sortInWorkspace([mk('b', false, 0), mk('a', false, 0)]).map((c) => c.id), ['a', 'b'],
    'equal timestamps fall back to id so the order is deterministic');

/* ---------------- 2) 回显身份去重 ---------------- */

// 必须在 user 分支里、且在文本兜底之前按 clientMessageId 比对
const consumeFrame = extractBlock('function consumeFrame(');
assert.ok(/pendingClientMsgId\.get\(sessionId\)/.test(consumeFrame),
    'consumeFrame must look up the pending client message id');
assert.ok(/clientMessageId/.test(consumeFrame),
    'consumeFrame must read clientMessageId off the frame');
assert.ok(/echoMsgId === ownMsgId/.test(consumeFrame),
    'consumeFrame must compare by identity, not by text');
// 顺序：身份判定要早于「尾部同文」兜底（否则同文连发会被误吞）
const idCheckAt = consumeFrame.indexOf('echoMsgId === ownMsgId');
const textFallbackAt = consumeFrame.indexOf('pendingUserEcho.get(sessionId)');
assert.ok(idCheckAt !== -1 && textFallbackAt !== -1 && idCheckAt < textFallbackAt,
    'identity dedupe must run before the tail-text fallback');

// sendMessage 必须真的把 id 发给内核，否则身份判定永远不成立
assert.ok(/clientMsgId/.test(SRC), 'sendMessage must generate a client message id');
const payloadLine = SRC.match(/const payload: ApiBody = \{[^}]*clientMessageId[^}]*\}/);
assert.ok(payloadLine != null, 'the /web/chat/input payload must carry clientMessageId');
assert.ok(/pendingClientMsgId\.set\(id, clientMsgId\)/.test(SRC),
    'the id must be registered so the echo can be matched');

// 失败/busy/设备切换都要清理，否则会误吞后续消息
const cleanupSites = (SRC.match(/pendingClientMsgId\.delete\(/g) || []).length;
assert.ok(cleanupSites >= 3, 'pendingClientMsgId must be cleared on fail, busy and device change (found ' + cleanupSites + ')');
assert.ok(/pendingClientMsgId\.clear\(\)/.test(SRC),
    'device change must clear the whole map');

/* ---------------- 3) 字号三档 ---------------- */

const rowStyle = fs.readFileSync(
    path.join(__dirname, '..', 'components', 'app-conv-row', 'app-conv-row.uvue'), 'utf8');
const sizes = [...rowStyle.matchAll(/font-size:\s*([\d.]+)px/g)].map((m) => m[1]);
for (const s of sizes) {
    assert.ok(Number.isInteger(Number(s)), 'conversation rows must not use fractional font sizes (saw ' + s + 'px)');
}
assert.ok(sizes.includes('15') && sizes.includes('12'),
    'conversation rows use the 15/12 pair of the three-step scale');

const drawerStyle = fs.readFileSync(
    path.join(__dirname, '..', 'components', 'app-conv-drawer', 'app-conv-drawer.uvue'), 'utf8');
for (const m of drawerStyle.matchAll(/font-size:\s*([\d.]+)px/g)) {
    assert.ok(Number.isInteger(Number(m[1])),
        'the conversation drawer must not use fractional font sizes (saw ' + m[1] + 'px)');
}
assert.ok(!/font-weight:\s*650/.test(rowStyle),
    'pinning must not be expressed as a heavier weight in the row (that is what made rows look uneven)');

/* ---------------- 4) 批次盖子：运行时耗时 / i18n / 点击语义 / 状态槽 ---------------- */

const bubblePath = path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue');
const bubble = fs.readFileSync(bubblePath, 'utf8');
const dataModel = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');
const tools = fs.readFileSync(path.join(__dirname, '..', 'utils', 'tools.ts'), 'utf8');
const localeDir = path.join(__dirname, '..', 'locale');
const langFiles = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json'));

// 2) batchStartedAt 必须是活字段：数据模型透传到 ChatBlock，hook 写入 head，
//    组件每秒 tick 用 formatElapsed 展示运行中耗时（不再是「注释说有、其实没人读」）。
assert.ok(/startedAt:\s*number/.test(dataModel), 'ChatBlock must carry the live batch startedAt');
assert.ok(/head\.startedAt\s*=\s*state\.batchStartedAt/.test(SRC),
    'ensureProcessBatch must publish the batch start time onto the head block');
// PC 口径：运行中耗时走 formatBatchElapsed（<1s/Ns/Nmin Ns 整秒进位），跟排在盖子 label 内
assert.ok(/formatBatchElapsed\(item\.startedAt,\s*nowTick\.value\)/.test(bubble),
    'the running batch must render an elapsed label from its start time (PC formatBatchElapsed parity)');
assert.ok(/setInterval\(/.test(bubble) && /onUnmounted\(/.test(bubble) && /clearInterval\(/.test(bubble),
    'the elapsed ticker must be started and cleared with the component lifecycle');
assert.ok(!/state\.batchCount/.test(SRC), 'the dead batchCount counter must not survive on TurnState');
assert.ok(/export function formatElapsed\(/.test(tools), 'shared elapsed formatter must live in utils (no hooks<->components cycle)');

// 3-a) 计数文案不硬编码，12 语言全部接线。
// PC 对齐后：盖子收口 label 由 closeBatch 落「执行工具 N 次 · 思考 M 次」（chat.batch_done_count /
// chat.batch_thinking_count）。整轮摘要 2026-11 定稿：compactTurn 只落「状态+耗时」短头，
// 分类计数由 counts 驱动气泡层「图标+数字」chips（长文本拼接是窄屏折行遮挡真因，禁止回潮）。
// chat.turn.tools/reasons/agents/texts 曾是长按 chip 的 toast 文案；2026-11-30「移动端无 toast」
// 后整段移除（见 15-g3），这里不再要求它们存在。
assert.ok(!/'\s*项'|\"\s*项\"|项'\)/.test(bubble), 'the bubble must not hard-code the Chinese item unit');
assert.ok(!/parts\.push\(t\('chat\.turn\./.test(SRC) && !/msg\.summary = parts\.join/.test(SRC),
    'compactTurn must not concatenate count phrases into summary (chips render counts; long text wraps and overlaps)');
/* 【2026-11-28 问答卡压正文修复】texts 不再读 state.texts 累加器（续跑翻回时清零、卡前段
   留原位不再收口 → 永远计不回来），改按 blocks 里可见 text 段真实计数。锁新形态 + 旧形态禁用。 */
assert.ok(/texts: textSegs/.test(SRC) && /if \(item\.kind === 'text' && hasVisibleContent\(item\.body\)\) textSegs \+= 1/.test(SRC),
    'compactTurn must count visible text segments from blocks for the process-text chip');
assert.ok(!/texts: state\.texts/.test(SRC), 'compactTurn must not read state.texts (reset on resume; pre-card segment never re-closed)');
assert.ok(/chat\.batch_done_count/.test(SRC) && /chat\.batch_thinking_count/.test(SRC),
    'closeBatch must label counts via chat.batch_done_count/thinking_count (PC parity)');
assert.equal(langFiles.length, 12, 'expected 12 locale packs');
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    assert.ok(typeof pack['chat.batch_done_count'] === 'string' && /\{count\}/.test(pack['chat.batch_done_count']),
        f + ' must define chat.batch_done_count with the {count} placeholder');
}

// 3-b) 交互态与文案相符：无成员批次不绑折叠语义；body 常驻且不靠点击显隐；
//      （expanded 曾只控制 preview 消失，现已连字段一并删除——见下方 3-d）
// 分段渲染重构后 head 经 seg.head! 传入（旧模板是 item）：两种形态都合法，语义不变
assert.ok(/onToggleBatch\((?:item|seg\.head!)\)/.test(bubble) && /hasMember/.test(bubble),
    'batch header must guard the toggle against empty batches');
assert.ok(!/onToggleBlock/.test(bubble), 'row head must not claim a toggle it cannot deliver');
assert.ok(/v-if="item\.body\.length > 0"/.test(bubble) && !/item\.expanded && item\.body/.test(bubble),
    'process body stays visible; expanded must not gate it');
assert.ok(!/!item\.expanded/.test(bubble), 'row preview must not disappear on an invisible expanded flip');

// 3-c) 死类清理：__row--failed 无样式定义，不应再挂在模板上
assert.ok(!/__row--failed/.test(bubble), 'the undefined __row--failed modifier must be gone');

// 3-d) 死字段清理：ChatBlock.expanded 在模板中已无任何读取方（body/preview 常驻后），
//      类型定义与 hooks 里的死写入必须一并删除，不留「看起来还能折叠」的误导。
assert.ok(!/expanded:\s*boolean/.test(dataModel),
    'ChatBlock must not carry the unread expanded flag (no consumer since body stays visible)');
assert.ok(!/item\.expanded|block\.expanded/.test(SRC),
    'hooks must not keep dead expanded writes that no template ever reads');

console.log('PASS  batch: live elapsed ticker, shared formatter, no dead counter');
console.log('PASS  i18n: chat.turn.items + batch_done_count wired across 12 packs, no hard-coded unit');
console.log('PASS  interaction: empty batch guarded, body always visible, dead row modifier removed');
console.log('PASS  cleanup: unread ChatBlock.expanded field fully removed (type + dead writes)');

// ===== 4) 交互卡（ask 问答 / HITL 审批）：手机必须能作答，不能退回只读镜像 =====
// 背景：旧实现把 question/hitl 帧一律落成「等待在桌面客户端处理」的一次性提示行——
// 手机能看见挂起却点不了任何按钮。以下断言锁死「可作答」链路的四个关键环节。
const card = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-interact-card', 'app-interact-card.uvue'), 'utf8');
const chat = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
const bubbleSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');

// 4-a) 数据模型：交互字段齐备（缺一个 UI 就渲染不出可操作形态）
for (const field of ['interact', 'questions', 'answers', 'submitting', 'submitError', 'command', 'resolvedText']) {
    assert.ok(new RegExp(field + '\\s*:').test(dataModel), 'ChatBlock must carry ' + field);
}

// 4-b) 帧解析：question/hitl 建可作答卡，闭环帧回填答案（不再只落一行 notice）
assert.ok(/block\.interact = 'hitl'/.test(SRC) && /block\.interact = 'question'/.test(SRC),
    'question/hitl frames must build operable cards, not read-only notices');
assert.ok(/parseAskQuestions\(/.test(SRC), 'question frame args must be parsed into questions');
assert.ok(/resolvedAnswersText\(/.test(SRC) && /item\.interact = 'resolved'/.test(SRC),
    'answered frames must close the card and echo the answer text');

// 4-c) 提交链路：三项方法 + 字段名必须与内核 InputFields 完全一致
assert.ok(/questionAnswer: buildAskAnswersPayload\(block\)/.test(SRC),
    'answer submit must send questionAnswer (kernel InputFields wire name)');
assert.ok(/hitlAction: approved \? 'approve' : 'reject'/.test(SRC),
    'approval submit must send hitlAction approve/reject');
assert.ok(/payload\['actionId'\] = actionId/.test(SRC),
    'actionId must ride along so the kernel can match the exact pending card');
assert.ok(/function buildAskAnswersPayload/.test(SRC) && /skipped: !answered/.test(SRC),
    'unanswered questions must be submitted as skipped (keeps index alignment)');

// 4-d) 失败回退：提交失败必须解禁卡片，否则任务永不恢复
assert.ok(/function failInteract/.test(SRC) && /block\.submitting = false/.test(SRC) &&
    /block\.submitError = /.test(SRC), 'a failed submit must re-enable the card and keep user input');

// 4-e) 挂起卡兜底：帧窗口翻过去后靠 pendingQuestion 探针补卡
assert.ok(/probePendingQuestion/.test(SRC) && /\/web\/chat\/pendingQuestion/.test(SRC),
    'a pendingQuestion probe must backfill cards the frame replay window missed');
assert.ok(/probePendingQuestion\(id\)/.test(SRC),
    'the probe must run when a conversation is opened');
const firstScreenLoad = extractBlock('async function loadMessagesInner(');
assert.ok(/probeRunning\(id\)/.test(firstScreenLoad) && /probePendingQuestion\(id\)/.test(firstScreenLoad),
    'running and pending-question state must still be probed during open');
assert.ok(!/await\s+probe(?:Running|PendingQuestion)\(id\)/.test(firstScreenLoad),
    'status probes must not hold the first-screen history loading state');
assert.ok(firstScreenLoad.indexOf('onFrame(id,') < firstScreenLoad.indexOf('probeRunning(id)'),
    'the resident frame handler must be registered before background status probes start');

// 4-f) UI 接线：交互卡分支必须在通用过程行之前，且事件一路透传到 hook
assert.ok(/app-interact-card/.test(bubbleSrc) && /item\.interact\.length > 0/.test(bubbleSrc),
    'bubble must render the interact card for blocks carrying interact role');
assert.ok(bubbleSrc.indexOf('app-interact-card') < bubbleSrc.indexOf('app-chat-bubble__row-head'),
    'the interact card branch must precede the generic process row (else the card never renders)');
assert.ok(/@approve="onInteractApprove"/.test(chat) && /@answer="onInteractAnswer"/.test(chat) &&
    /@edit="onInteractEdit"/.test(chat), 'app-chat must forward card events to the hook');
assert.ok(/approveHitl, answerQuestion, setQuestionAnswer/.test(chat),
    'app-chat must destructure the three submit methods from useConversations');
// resolved 卡是 v-else 兜底分支（不用 interact === 'resolved' 判定），
// 因此按「三态渲染齐全」断言：question / hitl 显式分支 + resolvedText 回显出口
assert.ok(/v-if="interact === 'question'"/.test(card) && /v-else-if="interact === 'hitl'"/.test(card),
    'the card must branch on question and hitl roles');
assert.ok(/resolvedText/.test(card) && /chat\.interact\.resolved/.test(card),
    'the card must echo the answer text in its closed (resolved) role');

// 4-g) 12 语言词条齐备（缺词条界面会直接显示原始 key）
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const k of ['chat.interact.hitlTitle', 'chat.interact.askTitle', 'chat.interact.approve',
        'chat.interact.reject', 'chat.interact.submit', 'chat.interact.submitFailed']) {
        assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
    }
}
// 4-h) 审批必须本地闭环，不能【等】hitl_released。
//      【2026-11 更新】内核 handle_hitl_action 现在也广播 hitl_released（带 approved，
//      且先于已批准命令执行发出），不再是「只有切 full 一个发送点」。但本端仍不等帧：
//      提交已 200 即本地闭环（少一个网络往返，且长命令执行期间帧与 200 几乎同时到达）；
//      帧到达时分支按「卡仍待审批」幂等跳过，不覆写本端的「已同意/已拒绝」原文。
//      帧的真正受众是他端（手机批准 → 桌面收卡）。
assert.ok(/function resolveInteract/.test(SRC) && /block\.interact = 'resolved'/.test(SRC),
    'a successful submit must close the card locally');
assert.ok(/resolveInteract\(id, block, t\(approved \?/.test(SRC),
    'approval must close locally on HTTP 200 (hitl_released frame is for OTHER clients and must not overwrite this text)');
// 帧分支必须幂等：只收「仍待审批态」的卡（status 非 done/reject），不覆写本端原文。
// 【窗口 3000】分支前的注释块较长（挂起恢复/终态闸门说明），1600 字符窗口够不到守卫；
// 窗口只决定"在哪段文本里找"，放宽不改变锁的语义。
const releasedBranch = SRC.slice(SRC.indexOf("kind === 'hitl_released'"));
assert.ok(/item\.status === 'done' \|\| item\.status === 'reject'\) return/.test(releasedBranch.slice(0, 3000)),
    'hitl_released branch must skip already-resolved cards (idempotent; never overwrite local 已同意/已拒绝)');
assert.ok(/resolveInteract\(id, block, echo\)/.test(SRC),
    'question answers must close locally too (frame only overwrites with the authoritative text later)');
assert.ok(/\}, \(\): void => \{\n\s*resolveInteract/.test(SRC) || /onOk != null\) onOk\(\)/.test(SRC),
    'submitInteract must accept and invoke a success callback');

console.log('PASS  interact: ask/approval cards are operable on mobile (parse, submit, fail-recovery, probe)');

// ===== 4-i) ask 卡输入框键盘接管（2026-12-10 用户报障「点 ask 的输入框，页面会闪来闪去」+ code review）=====
// 真因：卡片输入框保留系统 adjust-position，键盘弹出时系统整页平移，与 list-view 的
// scroll-anchoring / 程序 scrollTop 抢位移。现在卡片关掉系统顶起，由 app-chat 统一接管。
// 以下断言锁死 code review 修掉的四个缺陷，任何一条回退都会让闪烁/空白/盖住输入框复发。
// （stripComments 在下方 5-a 才定义，这里自带一份同算法副本，避免 TDZ）
const stripC = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const cardCode = stripC(card);
const chatCode = stripC(chat);
const bubbleCode = stripC(bubbleSrc);

// ① 系统整页顶起必须关掉（唯一位移来源是宿主）
assert.ok(/:adjust-position="false"/.test(cardCode) && !/:adjust-position="true"/.test(cardCode),
    'the card input must stop letting the system push the whole page up');
// ② 帧必须带【具体输入框】的 id：多题卡多个输入框，旧输入框迟到的 blur 不得清掉新焦点的占位
assert.ok(/:id="inputId\(qi\)"/.test(cardCode) && /'ask-input-' \+ props\.block\.id/.test(cardCode),
    'every card input needs its own DOM id (block id + question index)');
assert.ok(/\(e: 'input-keyboard', actionId: string, inputId: string, state: string, height: number\): void/.test(cardCode)
    && /\(e: 'input-keyboard', actionId: string, inputId: string, state: string, height: number\): void/.test(bubbleCode),
    'input-keyboard must carry the focused input id through card -> bubble -> chat');
assert.ok(/cardFocusInputId = inputId/.test(chatCode) && /inputId !== cardFocusInputId\) return/.test(chatCode),
    'chat must drop frames belonging to an input that is no longer the focused one');
// ③ 输入框被摘掉/卡片卸载时必须补发 blur，否则宿主占位永久滞留（列表尾部一大块空白）
//    【必须 onBeforeUnmount】Vue 3.5 的 emit() 在 instance.isUnmounted 时直接 return，
//    onUnmounted 里 emit 是死代码。
assert.ok(/onBeforeUnmount\(\(\): void => \{[\s\S]{0,80}releaseFocusIfRemoved\(\)/.test(cardCode)
    && !/onUnmounted\(/.test(cardCode),
    'card must release keyboard focus in onBeforeUnmount (emit() is a no-op once isUnmounted is set)');
assert.ok(/watch\(interact, \(now: string, before: string\): void => \{[\s\S]{0,120}releaseFocusIfRemoved\(\)/.test(cardCode),
    'card must release keyboard focus when the question area is v-if\'d away (submit -> resolved)');
// ④ 抬升必须是「实测几何 + 只滚差值」，绝不能无条件滚到底
//    （滚到底会把用户正在看的历史拽走；卡后还有内容时输入框照样被键盘盖住；
//      每次都滚 = 与 scroll-anchoring 持续抢位移）
assert.ok(/function revealCardInput\(\)/.test(chatCode)
    && /getElementById\(cardFocusInputId\)/.test(chatCode)
    && /inputBottom \+ CARD_INPUT_GAP - visibleBottom/.test(chatCode),
    'the lift must measure the focused input and scroll only the measured delta (idempotent)');
assert.ok(!/cardScrollTimer = setTimeout[\s\S]{0,400}scrollTop\.value \+ 100000/.test(chatCode),
    'keyboard handling must never fall back to the unconditional scroll-to-bottom oscillation');
/* ④-a2 【codereview P0 · 2026-12-21】抬升门禁必须【双向】。
   上一版结论声称「已补输入框滚到可视区上方时往回滚的补正」，但代码里只有 `delta <= 1` 一个门禁：
   输入框被探针滚底顶出屏幕后 delta 为负 → 直接 return → 再没有任何路径把它拉回来
   （键盘弹着、输入框不见、点不动）。必须实测 overTop 并在 overTop > 1 时往回滚。
   同时【不能】用 `delta < 0` 当往回滚的判据：输入框位于屏幕中部时 delta 为负是正常态，
   据此回滚会把用户正在读的内容整屏拽走。 */
assert.ok(/const overTop: number = listTop \+ CARD_INPUT_GAP - inputRect\.top/.test(chatCode)
    && /if \(delta <= 1 && overTop <= 1\) return/.test(chatCode)
    && /lifting \? listScrollTop \+ delta : listScrollTop - overTop/.test(chatCode),
    'the lift must also pull the input back when it was pushed above the visible area (overTop), not only push it up');
assert.ok(!/if \(delta >= -1 && delta <= 1\) return/.test(chatCode) && !/delta < 0\)\s*\{/.test(chatCode),
    'a negative delta alone must never drive a scroll-back (an input in the middle of the screen is a normal state)');
assert.ok(/if \(delta > 1\) scrollListToTail\(\)/.test(chatCode),
    'the unsynced-baseline probe may only scroll to the tail when the input needs lifting up, never when it needs pulling back');
// ④-b 【2026-12-21 用户报障「点 ask 输入框 → 输入法闪现 → 消息内容被顶到顶部 → 无法输入文字」】
//      revealCardInput 的 next = listScrollTop + delta 是【绝对位置】，而 listScrollTop 只是
//      scroll 事件的实测缓存（切会话被清 0，initial-scroll-bottom 的首帧定位不保证派发 scroll）：
//      基线还停在 0 而真实位置在底部几千 px 时，绝对位置会【回退到会话顶部】→ 聚焦的
//      list-item 出屏被原生回收 → input 销毁 → blur → 键盘收起。必须双保险：
//        ① 基线未同步（listScrollSynced=false）时绝不按绝对值滚，改走滚底（占位已垫在列表尾）；
//        ② 未同步只在「收到真实 scroll 事件」后才转 true，切会话必须复位。
assert.ok(/if \(!listScrollSynced\) \{[\s\S]{0,260}scrollListToTail\(\)/.test(chatCode),
    'the lift must never do an absolute scroll while the scroll baseline has not been measured');
assert.ok(/listScrollTop = e\.detail\.scrollTop[\s\S]{0,200}listScrollSynced = true/.test(chatCode),
    'the measured scrollTop from a real scroll event must mark the baseline as synced');
assert.ok(/listScrollTop = 0[\s\S]{0,200}listScrollSynced = false/.test(chatCode),
    'switching conversations must invalidate the synced scroll baseline');
// ④-c 手势/惯性保护窗挡下的那次抬升必须【补排】，不能直接丢掉：
//      点输入框本身就是 touchstart/touchend（冒泡到 list-view → 松手后 300ms 惯性窗），
//      120ms 的抬升定时器正落在窗内，丢弃 = 输入框永久躺在键盘背后。
assert.ok(/if \(listTouching\.value \|\| Date\.now\(\) < listInertiaUntil\) \{[\s\S]{0,500}cardRevealRetries < CARD_REVEAL_MAX_RETRY/.test(chatCode),
    'a lift blocked by the touch/inertia window must be re-scheduled (bounded), never dropped');
/* ④-d 【codereview P0 · 2026-12-21】点 ask 卡输入框【不得】触发底部 composer 收起。
   点卡片输入框本身就是「手指落在消息列表上」（touchstart 冒泡到 list-view），
   旧实现 onListTouchStart 无条件 expanded=false → composer 的 textarea 被 v-if 摘掉 →
   系统键盘收起，紧接着卡内输入框又聚焦把键盘拉起来 = 用户看到的「输入法一闪」。
   卡片输入框聚焦期间必须放过这一下（用户此刻意图是「在卡片里打字」，不是「点空白收起」）。
   【codereview P1 · 2026-12-23】手势按下那一刻（touchstart）连 expanded 都不许碰：
   这时 focus 还没到（它在 ACTION_UP 才落地），判什么都会判错——收起只能延到松手之后。 */
{
    const from = chatCode.indexOf('function onListTouchStart(): void {');
    assert.ok(from >= 0, 'missing onListTouchStart');
    const to = chatCode.indexOf('function onListTouchEnd', from);
    const startBody = chatCode.slice(from, to > 0 ? to : from + 800);
    assert.ok(!/expanded\.value = false/.test(startBody),
        'onListTouchStart must not collapse the composer at all: the tap that focuses a card input also lands on the list (focus arrives on touchend, so any decision here is wrong)');
    assert.ok(/if \(composerCollapseTimer !== -1\) \{[\s\S]{0,120}?clearTimeout\(composerCollapseTimer\)/.test(startBody),
        'a new touch must cancel the pending composer collapse (the finger came back)');
}
/* ④-d2 【2026-12-22/23】收 composer 必须【松手之后】再判定，且延时要覆盖一次正常点击：
   一次点击 touchstart→touchend 本身就要 60~150ms，focus 在 touchend 前后才落到输入框上。
   上一版从 touchstart 起算 80ms，常常在手指还没抬起来就把 composer 收掉（textarea 卸载 →
   键盘收起 → 卡内输入框再 focus 拉起键盘 = 输入法照旧闪一下）。
   定时器还必须随组件卸载清掉（项目 timer 纪律）。 */
{
    const from = chatCode.indexOf('function onListTouchEnd(): void {');
    assert.ok(from >= 0, 'missing onListTouchEnd');
    const endBody = chatCode.slice(from, from + 1200);
    assert.ok(/if \(!expanded\.value \|\| cardInputFocused\) return/.test(endBody),
        'the collapse decision must be made on touchend and skip while a card input holds focus');
    assert.ok(/if \(cardInputFocused \|\| listTouching\.value\) return[\s\S]{0,80}?expanded\.value = false/.test(endBody),
        'the deferred collapse must re-check focus and the finger-down state at fire time');
    const delay = /composerCollapseTimer = setTimeout\([\s\S]{0,400}?\}, (\d+)\)/.exec(endBody);
    assert.ok(delay != null && Number(delay[1]) >= 150,
        'the composer collapse must wait at least a whole tap (touchstart→touchend 60~150ms) after touch end, got ' + (delay != null ? delay[1] : 'none'));
}
assert.ok(/let composerCollapseTimer: number = -1/.test(chatCode),
    'the composer collapse must be deferred through composerCollapseTimer');
assert.ok(/if \(composerCollapseTimer !== -1\) clearTimeout\(composerCollapseTimer\)/.test(chatCode)
    && /onUnmounted\(\(\): void => \{[\s\S]{0,400}?clearTimeout\(composerCollapseTimer\)/.test(chatCode),
    'the deferred composer-collapse timer must be replaced on re-entry and cleared on unmount');
/* ④-f 【2026-12-22 用户报障「移动端问答卡还是输入不了文字」】卡内输入框必须从「受控输入」
   （:value 直读会话仓库作答态：按键 → emit → app-chat → hook → 仓库 → 整片重渲染 → 属性下发）
   改成【本组件内的本地草稿】：输入框绑 drafts[qi]，@input 先写草稿再 emit 同步仓库；
   仓库 → 草稿只在没聚焦时回灌。否则这一圈六段异步里只要有一段迟到，写回原生 EditText 的
   就是用户已打内容之前的旧串（setText 抹字 + 光标跳位 + 拼音合成区被清）= 「字打不进去」。
   全仓其它输入框（composer textarea / 各弹层搜索框）都是同一个本地 ref 回路，只有它例外。 */
{
    const cardSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-interact-card', 'app-interact-card.uvue'), 'utf8');
    assert.ok(/:value="draftOf\(qi\)"/.test(cardSrc),
        'the card input must bind the component-local draft (draftOf), not the store answer');
    assert.ok(!/:value="answerOf\(qi\)\.supplement"/.test(cardSrc),
        ':value直读仓库作答态就是那条六段异步的受控回路，必须删干净');
    assert.ok(/function onSupplementInput\(index: number, event: any\): void \{[\s\S]{0,700}?setDraft\(index, value\)[\s\S]{0,700}?emit\('edit'/.test(cardSrc),
        'onSupplementInput must write the local draft FIRST, then emit the edit to the store');
    assert.ok(/const drafts: Ref<string\[\]> = ref<string\[\]>\(\[\]\)/.test(cardSrc),
        'drafts must be component-local reactive state');
    assert.ok(/function syncDrafts\(force: boolean\): void \{[\s\S]{0,400}?i === focusedIndex/.test(cardSrc),
        'the store → draft sync must skip the focused input (never clobber what the user is typing)');
    assert.ok(/function onInputBlur\(index: number\): void \{[\s\S]{0,400}?syncDraftAt\(index\)/.test(cardSrc),
        'blur must re-sync THIS question\'s draft from the store (a rejected edit must not look accepted)');
    assert.ok(!/function onInputBlur\(index: number\): void \{[\s\S]{0,400}?syncDrafts\(false\)/.test(cardSrc),
        'blur must NOT re-sync the whole draft table: a lagging store would wipe the other questions\' drafts (「字被打没了」的同一类故障)');
    assert.ok(/function syncDraftAt\(index: number\): void \{[\s\S]{0,300}?syncDraftTo\(index, list\[index\]\.supplement\)/.test(cardSrc),
        'syncDraftAt must align exactly one question against the store');
    assert.ok(/function syncDraftTo\(index: number, repo: string\): void \{[\s\S]{0,400}?if \(drafts\.value\[index\] === repo\) return/.test(cardSrc),
        'syncDraftTo must be a no-op when the draft already matches (no redundant re-render)');
}
/* ④-f2 【影响面 · 2026-12-23】全仓不得再出现第二个「受控输入」。
   问答卡之所以三轮都修不好「打不了字」，是因为它是全仓【唯一】一个 :value 绑外部状态的
   输入框；composer / 各弹层搜索框 / 定时任务表单都是本组件内的 v-model（本地 ref），
   同一条回路当帧走完，从不出问题。这里把「唯一例外」钉死：以后新写输入框必须 v-model，
   冒出第二个受控回路立刻红。注释里的 <input> 说明文字先剥掉，避免误判。 */
{
    const root = path.join(__dirname, '..');
    const skipDirs = new Set(['node_modules', 'uni_modules', 'unpackage', 'dist', '.git']);
    const ufiles = [];
    (function walk(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) { if (!skipDirs.has(ent.name)) walk(p); }
            else if (ent.name.endsWith('.uvue')) ufiles.push(p);
        }
    })(root);
    const offenders = [];
    for (const f of ufiles) {
        const src = fs.readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
        const re = /<(input|textarea)\b[^>]*?\/?>/g;
        let m;
        while ((m = re.exec(src)) !== null) {
            const tag = m[0];
            if (/\bv-model=/.test(tag)) continue;
            if (/:value="draftOf\(/.test(tag)) continue;   // 唯一受控例外：问答卡本地草稿
            offenders.push(path.relative(root, f) + ' :: ' + tag.replace(/\s+/g, ' ').slice(0, 100));
        }
    }
    assert.equal(offenders.length, 0,
        'every <input>/<textarea> must stay a component-local v-model; the ask card local draft is the only allowed controlled input. Offenders: ' + offenders.join(' | '));
}
/* ④-e 【codereview P1 · 2026-12-21】键盘接管状态必须【声明在所有读取方之前】。
   UTS 把 script 顶层 let 编成按序初始化的 val，被早于声明的函数读到就是未初始化访问。
   onListTouchStart 现在也读 cardInputFocused（判要不要收 composer），
   而它在文件里位于原声明点【之前】——靠「只在用户手势时调用」兜底是脆的，
   必须把声明整体前移到所有读取方之前。
   【必须查全部读取方】只查一个会被「挪到某个读取方前面」骗过去（反证实测过）。 */
{
    const declAt = chatCode.indexOf('let cardInputFocused: boolean = false');
    assert.ok(declAt >= 0, 'cardInputFocused must still be declared');
    for (const fn of ['onListTouchStart', 'listMayFollow', 'resetCardKbd', 'cardViewportResized',
        'applyCardKbd', 'revealCardInput', 'scheduleRevealCardInput', 'onInteractKeyboard']) {
        const at = chatCode.indexOf('function ' + fn + '(');
        assert.ok(at >= 0, 'missing reader ' + fn);
        assert.ok(declAt < at,
            'cardInputFocused must be declared before ' + fn + ' (UTS initialises top-level `let` in source order)');
    }
}
// ⑤ 占位节点常驻（无键盘时高度 0），不随键盘 v-if 增删
assert.ok(/<list-item :style="cardKbdStyle"><\/list-item>/.test(chat),
    'the keyboard spacer must stay a permanent list-item whose height comes from cardKbdStyle');
// ⑥ 卸载/切会话必须清 timer 与状态（项目 timer 纪律）
assert.ok(/function resetCardKbd\(\)/.test(chatCode) && /clearTimeout\(cardScrollTimer\)/.test(chatCode)
    && /resetCardKbd\(\)/.test(chatCode.split('watch(activeId')[1] || ''),
    'switching conversations must reset the keyboard spacer state and its pending scroll timer');
assert.ok(/onUnmounted/.test(chatCode) && /clearTimeout\(cardScrollTimer\)/.test(chatCode),
    'app-chat must clear the keyboard scroll timer on unmount');

console.log('PASS  ask-keyboard: system page push off, per-input frame ownership, focus release on removal, measured-delta lift');

// ===== 5) 二轮评审修复：续跑运行态 / 挂起文案 / 僵尸卡 / 全量词条 =====
// 5-a) resolveInteract 绝不能清 running：内核提交后立即 spawn_resume（同 runId），
//      清掉会让恢复段开头帧被「非运行态」守卫丢弃、或并进已折叠旧轮（答完回答消失）。
// 注释里就写着 running.delete（解释为什么不能清），断言前剥掉注释只查真实代码
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
const resolveFn = stripComments(extractBlock('function resolveInteract('));
assert.ok(!/(running\.delete|unmarkRunning)/.test(resolveFn),
    'resolveInteract must NOT clear running: the kernel resumes immediately after a successful submit');
// 【2026-11-28 反转】旧锁要求 appendStreamingPlaceholder（答完回答别消失）。实锤它是
// 「上条盖子 → 卡 → 下条盖子」三段竖排的真因（续跑段另起新 AI 消息，卡留在上一条，
// 与 PC 同一气泡内按锚点分段不符）。现改为把卡所在尾条翻回 processing + 清挂起摘要，
// 续跑段并回同一气泡；「回答别消失」由 S19（终态闸门）+ S23（同一气泡断言）共同守住。
assert.ok(!/appendStreamingPlaceholder/.test(resolveFn),
    'resolveInteract must flip the tail back to processing instead of opening a new AI message (resume stays in the card\'s bubble, PC anchor semantics)');
assert.ok(/msg\.status = 'processing'/.test(resolveFn) && /msg\.summary = ''/.test(resolveFn),
    'resolveInteract must reset status + clear the suspended Compact summary so the resume done recomputes it');
// submitInteract 不清 runId（spawn_resume 沿用原 runId，清掉会停不掉续跑）
const submitFn = stripComments(extractBlock('function submitInteract('));
assert.ok(!/cursor\.runId = ''/.test(submitFn),
    'submitInteract must keep the runId so an immediate Stop can interrupt the resumed run');

// 5-b) 挂起 done 不再写「等待在桌面客户端处理」（手机已可作答，文案必须与能力一致）
assert.ok(!/t\('chat\.pendingDesktop'\)/.test(SRC),
    'the suspended-done meta must not claim the task can only be handled on desktop');
assert.ok(/chat\.interact\.pendingMeta/.test(SRC) && /chat\.turn\.suspended/.test(SRC),
    'suspended done must point at the local card (or fall back to a neutral suspended word)');

// 5-c) 权威 null 收僵尸卡：他端已答/挂起过期后，本地未提交问答卡必须闭环
assert.ok(/function closeZombieQuestions/.test(SRC),
    'a null pendingQuestion probe must close stale local question cards');
const probeFn = stripComments(extractBlock('async function probePendingQuestionInner('));
assert.ok(/closeZombieQuestions\(current\)/.test(probeFn),
    'the probe must invoke zombie cleanup on authoritative null');
assert.ok(!/if \(running\.has\(id\)\) return/.test(probeFn),
    'the probe must not short-circuit on running (suspension keeps running=true; that would kill the main backfill path)');

// 5-d) 全量词条：hooks/组件引用的每个 chat.*/model.*/common.* key 必须 12 语言齐备。
//      上一轮只补了 chat.turn.items，chat.turn.running/done/tools… 23 个 key 仍缺失，
//      批次盖子与整轮摘要在真机上直接显示原始 key 文本。
const keyRe = /'((?:chat|model|common)\.[a-zA-Z0-9.]+)'/g;
const usedKeys = new Set();
for (const src of [SRC, bubble, card, chat,
    fs.readFileSync(path.join(__dirname, '..', 'components', 'app-model-sheet', 'app-model-sheet.uvue'), 'utf8')]) {
    let m;
    while ((m = keyRe.exec(src))) usedKeys.add(m[1]);
}
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const k of usedKeys) {
        assert.ok(typeof pack[k] === 'string' && pack[k].length > 0,
            f + ' missing locale key referenced by code: ' + k);
    }
}
console.log('PASS  round2: resume keeps running, suspended copy honest, zombie cards closed, all ' + usedKeys.size + ' referenced keys exist in 12 packs');

// ===== 6) 输入框多行：textarea 自动换行 + 收起态草稿多行预览 =====
const composer = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-composer', 'app-composer.uvue'), 'utf8');
assert.ok(/<textarea v-if="expanded"/.test(composer),
    'the expanded composer must be a multi-line textarea, not a single-line input');
assert.ok(/:auto-height="true"/.test(composer),
    'the composer textarea must grow with content (auto-height)');
assert.ok(/max-height:\s*132px/.test(composer),
    'the growing textarea must be capped so it cannot swallow the whole screen');
// 官方已废弃 UCSS lines：本项目是蒸汽模式（vapor），:lines 属性与 lines: 样式编译告警且不生效，
// 必须用 text 的 max-lines 组件属性（VDOM 写法回潮即真机截断静默失效）
assert.ok(/:max-lines="hasText && !voiceMode \? 3 : 1"/.test(composer),
    'the collapsed draft preview must allow up to 3 lines via the vapor text max-lines component prop');
assert.ok(!/:lines="/.test(composer) && !/^\s*lines:\s*\d/m.test(composer),
    'deprecated UCSS lines must not regress (vapor compile warning + silently ignored truncation)');
assert.ok(/#ifndef APP[\s\S]*?-webkit-line-clamp:\s*3[\s\S]*?#endif/.test(composer),
    'the H5 draft preview needs a line-clamp fallback guarded by #ifndef APP');
assert.ok(/__box--draft/.test(composer) && /__center--draft/.test(composer),
    'the collapsed bar must grow with a multi-line draft (box + center draft variants)');
console.log('PASS  composer: multi-line textarea with auto-height, capped growth, 3-line collapsed draft preview');

/* ---------------- 7) 本轮 codereview 修复回归 ---------------- */

// 7-a) 空文本 user 帧（PC 纯附件消息）不能整帧丢弃：必须先按 imagePaths/filePaths
//      组装占位文案再判空，且渲染/去重/覆盖全部用 displayText 而不是原始 text。
const userBranchAt = consumeFrame.indexOf("if (kind === 'user' || kind === 'user_input')");
assert.ok(userBranchAt !== -1, 'user branch must exist');
const userBranch = consumeFrame.slice(userBranchAt, consumeFrame.indexOf('// 过程块到来前先建运行批次盖子'));
assert.ok(/imagePaths/.test(userBranch) && /filePaths/.test(userBranch),
    'the user branch must read attachment paths for empty-text frames');
assert.ok(/const displayText/.test(userBranch) && /if \(displayText\.length === 0\) return/.test(userBranch),
    'the empty guard must run on displayText (attachment placeholder), not the raw text');
assert.ok(/emptyChatMessage\(nextMsgId\(\), 'user', displayText/.test(userBranch),
    'the rendered user row must use displayText');
assert.ok(!/row\.text = text\b/.test(userBranch),
    'echo overwrite must not write the raw (possibly empty) kernel text');
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const k of ['chat.attachmentImages', 'chat.attachmentFiles']) {
        assert.ok(typeof pack[k] === 'string' && /\{n\}/.test(pack[k]),
            f + ' must define ' + k + ' with the {n} placeholder');
    }
}

// 7-b) 身份回显覆盖必须先取登记再销账（旧实现先 delete 再 get，永远 undefined）
const getAt = userBranch.indexOf('const sentText: string | undefined = pendingUserEcho.get(sessionId)');
const delAt = userBranch.indexOf('pendingUserEcho.delete(sessionId)');
assert.ok(getAt !== -1 && delAt !== -1 && getAt < delAt,
    'the echo overwrite must read the registered text before deleting the registration');

// 7-c) 轮收口销账：done / error / markStopped 都必须清残留登记，
//      否则 echo 丢失后下一条他端 user 帧会被当成自己的回显吞掉。
assert.ok(/function clearPendingEcho\(/.test(SRC), 'a shared clearPendingEcho helper must exist');
const doneBranch = consumeFrame.slice(consumeFrame.indexOf("if (kind === 'done')"), consumeFrame.indexOf("if (kind === 'error')"));
assert.ok(/clearPendingEcho\(sessionId\)/.test(doneBranch), 'done must settle the pending echo registration');
const errBranch = consumeFrame.slice(consumeFrame.indexOf("if (kind === 'error')"));
assert.ok(/clearPendingEcho\(sessionId\)/.test(errBranch), 'error must settle the pending echo registration');
const stopFn = extractBlock('function markStopped(');
assert.ok(/clearPendingEcho\(id\)/.test(stopFn), 'manual stop must settle the pending echo registration');

// 7-d) uvue 的 class 属性不支持 {{ }} 文本插值：动态修饰类必须走 :class 绑定。
//      app-interact-card 曾用 class="...--{{ interact }}"，hitl 警示边框/resolved
//      浅底在真机上永不生效。
assert.ok(!/class="[^"]*\{\{/.test(card),
    'interact card must not interpolate inside a plain class attribute (uvue does not support it)');
assert.ok(/:class="'app-interact-card--' \+ interact"/.test(card),
    'the interact modifier class must be bound via :class');
console.log('PASS  round3: empty-text attachment frames render, echo overwrite reads before delete, turn settle clears registrations, uvue class binding fixed');

/* ---------------- 8) 侧栏浮层化 + 工作空间选择迁移 + 键盘局部抬升 ---------------- */
// 背景：旧窄屏侧栏是 swiper 整屏分页（占满全屏、误导用户），工作空间在抽屉里当选择器，
// 输入框 adjust-position=true 由系统整页顶起（hero/头部全被推出屏）。本轮对齐 workbuddy：
// 浮层抽屉（遮罩+滑入动画+任意位置右滑）、分组/工作区箭头折叠、选择移到新对话输入区、
// 键盘只抬输入区。

const homeSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'index.uvue'), 'utf8');
const drawerSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-conv-drawer', 'app-conv-drawer.uvue'), 'utf8');
const wsSheetSrc = ''; // app-ws-sheet 已删除（run-sheet 单一入口），保留变量名避免下方无关引用报错
const viewportSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useViewport.ts'), 'utf8');
const runEnvSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useRunEnv.ts'), 'utf8');
const workspacesSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useWorkspaces.ts'), 'utf8');

// 8-a) 窄屏不再整屏分页：swiper 与分页索引必须整体移除
assert.ok(!/<swiper/.test(homeSrc) && !/swiperIndex/.test(homeSrc),
	'home must not keep the full-screen swiper paging (it made the drawer cover the whole screen)');

// 8-b) 浮层抽屉：fixed 遮罩+面板、双态类名驱动滑入动画、右侧留缝宽度
assert.ok(/home__drawer-mask/.test(homeSrc) && /position: fixed/.test(homeSrc),
	'the drawer mask/panel must be fixed overlays above the main pane');
assert.ok(/translateX\(-106%\)/.test(homeSrc) && /home__drawer--on/.test(homeSrc),
	'the drawer must slide in from the left via a two-state transform transition');
assert.ok(/drawerWidth/.test(viewportSrc) && /DRAWER_WIDTH_RATIO = 0\.86/.test(viewportSrc),
	'the drawer keeps a right gap (86% viewport width) so the main page stays visible');

// 8-c) 手势：全屏任意位置右滑开抽屉；抽屉左滑关闭；返回键先收抽屉
assert.ok(/onTouchMove/.test(homeSrc) && /SWIPE_OPEN_DX/.test(homeSrc) && /gestureFired/.test(homeSrc),
	'a right-swipe anywhere must open the drawer (one fire per gesture, vertical scroll untouched)');
assert.ok(/onDrawerTouchMove/.test(homeSrc), 'swiping left on the drawer must close it');
assert.ok(/onBackPress/.test(homeSrc) && /closeDrawer\(\)/.test(homeSrc),
	'the back key must close the drawer before anything else');

// 8-d) 抽屉交互对齐 workbuddy：分组/工作区箭头折叠 + 展开动画；整行不再是选择器
assert.ok(/onTasksToggle/.test(drawerSrc) && /onSpacesToggle/.test(drawerSrc) && /toggleWs\(ws\.root\)/.test(drawerSrc),
	'group headers and workspace rows must toggle collapse/expand');
assert.ok(/app-drawer__group-arrow--closed/.test(drawerSrc) && /app-drawer__ws-icon--open/.test(drawerSrc),
	'arrows must rotate with the collapse state');
assert.ok(/app-drawer__sect--on/.test(drawerSrc) && /app-drawer__ws-sub--on/.test(drawerSrc),
	'expanded sections must animate in (opacity+translateY two-state)');
assert.ok(!/app-drawer__ws-row--on/.test(drawerSrc) && !/spaces\.setCurrent/.test(drawerSrc),
	'workspace rows must no longer act as a selector (no selected highlight / check)');
assert.ok(/@click\.stop="onNewInWorkspace\(ws\.root\)"/.test(drawerSrc),
	'the workspace + must stay a per-space new-chat entry');

// 8-e) 【2026-11 用户报障「新增任务页无法选权限、操作比较割裂」+ WorkBuddy 三张截图定稿】
//      头部 env-bar 的设备段与工作空间段都开【同一个】任务运行设置弹层（旧实现工作空间段
//      另开一个 app-ws-sheet，权限藏在第二个弹层里 → 割裂）。独立 ws-sheet 已删除。
//      composer 工具行不再放 ws chip；工作空间/权限选择经 run-sheet → env.setWorkspace / setPermission。
const envBarSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-env-bar', 'app-env-bar.uvue'), 'utf8');
const headerSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'components', 'home-header.uvue'), 'utf8');
assert.ok(!/open-ws/.test(composer) && !/showWs/.test(composer) && !/wsLabel/.test(composer),
	'the composer must not carry a workspace chip (the user moved workspace selection to the header)');
assert.ok(!/wsSelectable|open-ws/.test(envBarSrc) && (envBarSrc.match(/emit\('open-run'\)/g) || []).length === 2,
	'the header env-bar must route BOTH segments (device + workspace) to the single run sheet');
assert.ok(!/open-ws|ws-selectable/.test(headerSrc) && /@open-run="emit\('open-run'\)"/.test(headerSrc),
	'home-header must only expose open-run from the env-bar');
assert.ok(!/app-ws-sheet|openSheet\('ws'\)/.test(homeSrc),
	'home must not host a separate workspace sheet anymore (single run-sheet entry)');
assert.ok(!fs.existsSync(path.join(__dirname, '..', 'components', 'app-ws-sheet')),
	'the standalone app-ws-sheet component must be deleted (dead code after the run-sheet consolidation)');
assert.ok(/app-run-sheet/.test(homeSrc) && /@update-workspace="onUpdateWorkspace"/.test(homeSrc)
	&& /@update-device="onUpdateDevice"/.test(homeSrc) && !/@update-permission=/.test(homeSrc)
	&& /<app-plus-sheet[\s\S]*?:show-permission="true"/.test(homeSrc),
	'home must wire the run sheet to setWorkspace / setDevice, and route permission through the + sheet (show-permission=true)');
assert.ok(/beginNewSession\(true\)/.test(homeSrc) && /resetWorkspace/.test(runEnvSrc),
	'new chat must reset the workspace to the global chat area (unselected = chat)');
assert.ok(/env\.setWorkspace\(root\)/.test(homeSrc) && /@new-in-ws="onNewInWorkspace"/.test(homeSrc),
	'the sidebar + must default the new chat to that workspace');
assert.ok(!/lastWorkspace/.test(workspacesSrc),
	'the old persistent workspace-selection memory must be gone (selection now lives in the new-chat side)');

// 8-f) 键盘局部抬升：adjust-position=false + keyboardheightchange 占位 + 清零兜底
assert.ok(/:adjust-position="false"/.test(composer) && !/:adjust-position="true"/.test(composer),
	'the composer must stop letting the system push the whole page up');
assert.ok(/@keyboardheightchange="onKeyboardHeight"/.test(composer) && /__kbd/.test(composer),
	'keyboard height must lift only the composer via an equal-height spacer');
assert.ok(/@blur="onBlur"/.test(composer) && /keyboardHeight\.value = 0/.test(composer),
	'the spacer must be cleared on blur/collapse/unmount so it never strands the input mid-screen');

// 8-h) 评审修复：抽屉定时器卸载清理、内嵌弹层返回键优先、入场动画独立 timer
assert.ok(/onUnmounted/.test(homeSrc) && /clearTimeout\(drawerOpenTimer\)/.test(homeSrc) && /clearTimeout\(drawerCloseTimer\)/.test(homeSrc),
	'home must clear the drawer timers on unmount (reLaunch must not leave dangling callbacks)');
assert.ok(/defineExpose\(\{ handleBack \}\)/.test(drawerSrc) && /inst\.handleBack\(\)/.test(homeSrc),
	'the back key must let drawer-internal sheets consume the event before closing the drawer');
assert.ok(/let tasksTimer/.test(drawerSrc) && /let spacesTimer/.test(drawerSrc) && /let subTimer/.test(drawerSrc) && !/let readyTimer/.test(drawerSrc),
	'each entrance animation needs its own timer (a shared one strands a section at opacity:0)');

// 8-g) 新词条 12 语言齐备
for (const f of langFiles) {
	const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
	for (const k of ['home.ws.chatHint', 'home.ws.empty']) {
		assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
	}
}
console.log('PASS  drawer: overlay slide-in + swipe gestures, workbuddy-style collapsible groups, workspace picker moved to new-chat, keyboard lifts only the composer');

/* ---------------- 9) 语音「未授权」根治：manifest 权限层级 + 拒绝引导去设置 ---------------- */
// 真因（APK 反编译实锤）：RECORD_AUDIO 曾配在 manifest.json 的 app-android.permissions
// 顶层——官方 schema 是 app-android.distribute.permissions，云打包静默丢弃错层配置，
// APK 里根本没有 RECORD_AUDIO：系统对未声明权限直接拒绝且不弹授权框，
// 用户从安装到使用从未见过授权弹窗，每次按住说话都 toast「无法访问麦克风」。

// 9-a) manifest.json：权限必须在 distribute 下（JSONC 去注释后解析验证）
// 【2026-11-26 契约更新】值必须是 <uses-permission/> XML 片段，不是裸权限名：
// HBuilderX 预校验对 permissions.join("") 跑 isValidXml，裸名直接报「格式不正确」
// 拒绝打包；云端同样按 XML 注入 AndroidManifest，裸名被静默忽略 → APK 缺权限。
const manifestRaw = fs.readFileSync(path.join(__dirname, '..', 'manifest.json'), 'utf8');
const manifestJson = JSON.parse(manifestRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''));
const androidNode = manifestJson['app-android'];
assert.ok(androidNode && androidNode.distribute && Array.isArray(androidNode.distribute.permissions)
	&& androidNode.distribute.permissions.some((p) => typeof p === 'string'
		&& /<uses-permission\s+android:name="android\.permission\.RECORD_AUDIO"\s*\/>/.test(p)),
	'RECORD_AUDIO must live under app-android.distribute.permissions as a <uses-permission/> XML fragment (bare names fail HBuilderX precheck and are silently dropped by cloud packaging)');
assert.ok(androidNode.distribute.permissions.every((p) => typeof p === 'string' && /^<uses-permission\s/.test(p)),
	'every permission entry must be an XML fragment, never a bare permission name');
assert.ok(!Array.isArray(androidNode.permissions),
	'the mis-placed top-level app-android.permissions array must be gone');

// 9-b) 插件 AndroidManifest 兜底自带 uses-permission（manifest merge，不依赖宿主配置正确）
const pluginManifest = fs.readFileSync(path.join(__dirname, '..', 'uni_modules', 'gwork-speech', 'utssdk', 'app-android', 'AndroidManifest.xml'), 'utf8');
assert.ok(/<uses-permission android:name="android\.permission\.RECORD_AUDIO"\s*\/>/.test(pluginManifest),
	'the plugin manifest must declare RECORD_AUDIO itself so a host misconfiguration can never strip it again');
assert.ok(/android\.speech\.RecognitionService/.test(pluginManifest),
	'the Android 11+ <queries> visibility declaration must stay');

// 9-c) 已授权直录：不再每次按住都走 requestSystemPermission 框架链（个别 ROM 闪系统 UI 打断手势）
const speechAndroid = fs.readFileSync(path.join(__dirname, '..', 'uni_modules', 'gwork-speech', 'utssdk', 'app-android', 'index.uts'), 'utf8');
assert.ok(/checkSystemPermissionGranted/.test(speechAndroid),
	'granted permission must short-circuit straight into the engine (no framework permission round-trip per hold)');
assert.ok(/doNotAskAgain/.test(speechAndroid) && /gotoSystemPermissionActivity/.test(speechAndroid),
	'Android must surface doNotAskAgain and expose the settings jump');

// 9-c2) 【授权后长按不识别 · 2026-12-01 荣耀 Magic9 真机】starting 只表示「权限弹窗期间占位」，
// 引擎交给 Kotlin 前必须翻回 false——否则已授权快路径命中后 starting 恒 true，松手时
// stopListening 误判为「弹窗期间松手」走 cancelListening 静默丢弃，永不 stop、永不出字。
// 未授权路径（requestSystemPermission）不受影响 → 「首次授权能出字、之后再也不识别」是本缺陷指纹。
const beginEngineBody = (speechAndroid.match(/const beginEngine = \(\): void => \{([\s\S]*?)\n\t\}/) || [])[1] || '';
assert.ok(beginEngineBody.length > 0, 'beginEngine must exist in app-android/index.uts');
assert.ok(/starting = false\s*\n\s*GworkSpeechSession\.start\(/.test(beginEngineBody),
	'beginEngine must clear `starting` BEFORE handing the session to Kotlin (Kotlin `finished` guard takes over)');
assert.ok(!/\n\t\t\tstarting = false\n\t\t\topts\.onResult/.test(beginEngineBody),
	'`starting` must not be cleared from the terminal callbacks (too late: stopListening fires before onResult)');
// 行为级：松手 stop 不得被 starting 拦成 cancel——starting 仅在 requestSystemPermission 分支置 true 后
// 于 beginEngine 内清零；stopListening 的 starting 拦截必须保留（弹窗期间松手仍需静默放弃）
const speechStopBody = (speechAndroid.match(/export function stopListening\(\): void \{([\s\S]*?)\n\}/) || [])[1] || '';
assert.ok(/if \(starting\) \{\s*cancelListening\(\)/.test(speechStopBody),
	'stopListening must still silently abandon a session that is stuck in the permission dialog');

// 9-d) 三端接线：iOS/鸿蒙也导出 openPermissionSettings；接入层透出 permissionBlocked
const speechIos = fs.readFileSync(path.join(__dirname, '..', 'uni_modules', 'gwork-speech', 'utssdk', 'app-ios', 'index.uts'), 'utf8');
const speechHarmony = fs.readFileSync(path.join(__dirname, '..', 'uni_modules', 'gwork-speech', 'utssdk', 'app-harmony', 'index.uts'), 'utf8');
const speechSwift = fs.readFileSync(path.join(__dirname, '..', 'uni_modules', 'gwork-speech', 'utssdk', 'app-ios', 'GworkSpeechEngine.swift'), 'utf8');
const recognizer = fs.readFileSync(path.join(__dirname, '..', 'utils', 'speech-recognizer.uts'), 'utf8');
assert.ok(/export function openPermissionSettings/.test(speechIos) && /openSettingsURLString/.test(speechSwift),
	'iOS must jump to the app settings page (denied-once permissions never re-prompt)');
assert.ok(/export function openPermissionSettings/.test(speechHarmony) && /application_info_entry/.test(speechHarmony),
	'HarmonyOS must jump to the app info page in system settings');
assert.ok(/permissionBlocked/.test(recognizer) && /openSpeechPermissionSettings/.test(recognizer),
	'the recognizer layer must surface permissionBlocked and the settings jump to the host');
assert.ok(/showSpeechError/.test(composer) && /home\.voice\.permSettings/.test(composer),
	'the composer must show a go-to-settings dialog instead of a dead-end toast on permanently denied permission');

// 9-e) 权限引导词条 12 语言齐备（GWork 品牌词由 verify-i18n 另行校验）
// home.voice.permDenied 原是 toast 文案，2026-11-30「移动端无 toast」后成死 key，不再要求
for (const f of langFiles) {
	const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
	for (const k of ['home.voice.permTitle', 'home.voice.permContent', 'home.voice.permSettings', 'home.voice.permCancel']) {
		assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
	}
}
console.log('PASS  voice: RECORD_AUDIO at the correct manifest level + plugin-side declaration, granted fast-path, denied-once guidance jumps to system settings (3 platforms), 12-lang keys');

/* ---------------- 10) 本轮全量 codereview 修复回归 ---------------- */

const chatSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');

// 10-a) S-1 聊天态返回键：app-chat 暴露 handleBack（重命名>菜单>产物>加号>模型>运行环境），
//       home 返回链在 inChat 分支先经 chatRef 消化，宽窄屏都接线
assert.ok(/defineExpose\(\{ handleBack \}\)/.test(chatSrc),
	'app-chat must expose handleBack for the back-key chain (embedded sheets would otherwise become orphans above the drawer)');
const chatBack = chatSrc.slice(chatSrc.indexOf('function handleBack('));
const order = ['renameVisible', 'menuVisible', 'artifactSheetVisible', 'plusSheetVisible', 'modelSheetVisible', 'runSheetVisible']
	.map((k) => chatBack.indexOf(k));
assert.ok(order.every((v, i) => v !== -1 && (i === 0 || v > order[i - 1])),
	'chat handleBack must consume sheets top-most first: rename > menu > artifact > plus > model > run');
assert.ok((homeSrc.match(/<app-chat ref="chatRef"/g) || []).length === 2,
	'both wide and narrow app-chat instances must be wired to chatRef');
assert.ok(/chat\.handleBack\(\)/.test(homeSrc),
	'home onBackPress must let chat sheets consume the back key before opening the drawer');

// 10-b) M-1 键盘迟到帧：非聚焦态只接受 0 帧，blur/收起/卸载复位聚焦标志
assert.ok(/let inputFocused/.test(composer) && /if \(!inputFocused && e\.detail\.height > 0\) return/.test(composer),
	'late non-zero keyboardheightchange frames after blur must not re-raise the spacer');

// 10-c) M-2 欢迎态换工作空间即重拉模型清单（不等发送建会话才校正）
const runEnv = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useRunEnv.ts'), 'utf8');
const setWsFn = runEnv.slice(runEnv.indexOf('function setWorkspace('), runEnv.indexOf('function applyWorkspace('));
assert.ok(/refreshModels\(true\)/.test(setWsFn) && /boundSession\.value\.length === 0/.test(setWsFn),
	'picking a workspace in the welcome state must refresh the model list for the new root immediately');

// 10-d) M-3 子列表收起撤销在途 timer + subReady 初始 true（无挂载子列表时恒 true 不变式）
assert.ok(/const subReady: Ref<boolean> = ref<boolean>\(true\)/.test(drawerSrc),
	'subReady must start true (invariant: no mounted sub-list => flag true)');
const toggleFn = drawerSrc.slice(drawerSrc.indexOf('function toggleWs('), drawerSrc.indexOf('function handleBack('));
assert.ok(/clearTimeout\(subTimer\)/.test(toggleFn) && /subReady\.value = true/.test(toggleFn),
	'collapsing a workspace row must cancel the pending entrance timer and reset subReady');

// 10-e) M-4 关闭动画期遮罩不再拦截点击（尺寸归零），重开复位 closing
assert.ok(/drawerClosing/.test(homeSrc) && /home__drawer-mask--off/.test(homeSrc),
	'the mask must stop intercepting taps during the drawer close animation');
const openFn = homeSrc.slice(homeSrc.indexOf('function openDrawer('), homeSrc.indexOf('function closeDrawer('));
assert.ok(/drawerClosing\.value = false/.test(openFn),
	'reopening during the close animation must clear the closing flag');

// 10-f) L-7 二次补滚 timer 持句柄 + 卸载清理
assert.ok(/let scrollFixTimer/.test(chatSrc) && /clearTimeout\(scrollFixTimer\)/.test(chatSrc) && /onUnmounted/.test(chatSrc),
	'the 60ms scroll-fix timer must be held and cleared (per-frame streaming timers must not leak)');

// 10-g) L-1 展示值只读：RunEnv 展示字段不再 as Ref 双重断言
assert.ok(!/as Ref<string>/.test(runEnv) && !/as Ref<boolean>/.test(runEnv),
	'read-only display fields must be ComputedRef, not writable-Ref double assertions');
console.log('PASS  review-fixes: chat back-key chain, late keyboard frames, workspace model refresh, sub-list timer invariant, close-animation tap pass-through, scroll timer hygiene, readonly display refs');

/* ---------------- 11) iOS/鸿蒙语音核查修复：与安卓同级别的「从未弹授权/永远识别不出」根因 ---------------- */
// iOS 真因（官方 uts-for-ios §3.1）：云打包只合并插件 utssdk/app-ios/Info.plist，
// 项目根 Info.plist 是无效路径——隐私描述被静默忽略，iOS 缺 NSMicrophoneUsageDescription
// 会在 requestRecordPermission 处直接杀进程（比安卓更糟：闪退而非拒绝）。
// 鸿蒙真因（华为录音全链路方案）：writeAudio 单次仅接受 640/1280 字节，
// readData 回调块长不定，任意长度直喂会被引擎拒收——权限全对也永远识别不出字。

// 11-a) iOS 隐私描述必须在插件 app-ios/Info.plist（唯一合并路径），项目根不得再有同名文件
const iosPlistPath = path.join(__dirname, '..', 'uni_modules', 'gwork-speech', 'utssdk', 'app-ios', 'Info.plist');
assert.ok(fs.existsSync(iosPlistPath), 'the plugin app-ios/Info.plist must exist (cloud packaging merges only this path)');
const iosPlist = fs.readFileSync(iosPlistPath, 'utf8');
assert.ok(/NSMicrophoneUsageDescription/.test(iosPlist) && /NSSpeechRecognitionUsageDescription/.test(iosPlist),
	'both usage descriptions must be declared (missing mic description = crash at requestRecordPermission)');
assert.ok(!fs.existsSync(path.join(__dirname, '..', 'Info.plist')),
	'the root-level Info.plist must be gone (not an official read path; keeping it invites regression)');

// 11-b) iOS 已授权快路径 + doNotAskAgain 结构化派发（接入层不再按平台硬编码）
assert.ok(/SFSpeechRecognizer\.authorizationStatus\(\) == \.authorized/.test(speechSwift)
	&& /recordPermission == \.granted/.test(speechSwift),
	'granted permissions must short-circuit straight into beginSession (parity with the Android fast path)');
assert.ok(/doNotAskAgain/.test(speechIos) && /detail\.indexOf\('doNotAskAgain'\)/.test(speechIos),
	'the iOS entry must parse the Swift detail marker into the structured doNotAskAgain field');
assert.ok(!/#ifdef APP-IOS[\s\S]{0,200}blocked = true/.test(recognizer),
	'the recognizer must not hardcode iOS blocked=true anymore (the plugin now reports it)');

// 11-c) 鸿蒙 writeAudio 定长切块：640 字节缓冲 + 收尾补静音 + 终态清缓冲
assert.ok(/PCM_CHUNK_BYTES = 640/.test(speechHarmony) && /function feedPcm/.test(speechHarmony),
	'PCM must be chunked to the 640-byte writeAudio contract (arbitrary-length writes are rejected)');
assert.ok(/feedPcm\(new Uint8Array\(buffer\)\)/.test(speechHarmony)
	&& !/writeAudio\(sessionId, new Uint8Array\(buffer\)\)/.test(speechHarmony),
	'readData must feed through the chunker, never writeAudio the raw callback buffer');
assert.ok(/pad\.set\(pendingPcm, 0\)/.test(speechHarmony) && /resetPcm\(\)/.test(speechHarmony),
	'the tail must be silence-padded on stop and the pending buffer reset on every terminal state');
assert.ok(/1002200009/.test(speechHarmony),
	'the 5.1.0(18)+ internal-service error must be transient (retryable), not device-unsupported');
console.log('PASS  ios/harmony voice: plugin-level Info.plist (crash fix), granted fast-path + structured doNotAskAgain, 640-byte writeAudio chunking with tail flush');

/* ---------------- 12) 消息展示对齐 PC：文件变更卡 / 假附件删除 / markdown 正文 / 包体瘦身 ---------------- */
// 背景（用户四连报障）：
// a) 每条消息尾部 dump「文件变更 status=OK sessionId=… files=[{…}]」协议原文；
// b) 输入区上方常驻「照片·视频」假附件 tag（点了只写个名字，没有选图/上传链路）；
// c) AI 正文全是 markdown 原文（**加粗**、### 标题直接裸奔）；
// d) APK 20+MB：uni_modules 里躺着 uni-highlight(11.7MB)/uni-cmark(5.8MB)/uni-ai-x 全家桶没人引用。

// 12-a) 文件变更帧：不走通用 notice dump，走 applyFileChanges 紧凑卡
assert.ok(!/kind === 'file_changes' \|\|/.test(SRC) && !/\|\| kind === 'file_changes'/.test(SRC),
	'file_changes must be removed from the generic notice-kind chain (that chain dumps the raw manifest)');
assert.ok(/if \(kind === 'file_changes'\) \{\s*applyFileChanges\(conv, frame\)/.test(SRC),
	'file_changes frames must route to applyFileChanges');
assert.ok(/'changes:' \+ \(runId\.length > 0 \? runId : 'latest'\)/.test(SRC),
	'the changes card must be keyed per run so later revisions replace instead of stacking');
assert.ok(/chat\.changes\.edited/.test(SRC) && /block\.args = 'fileChanges'/.test(SRC),
	'the card must carry the edited-N-files label and the fileChanges marker');
// 空 files（possiblyIncomplete 警示快照）不落卡——桌面同款「不展示任何提示」
const applyFn = stripComments(extractBlock('function applyFileChanges('));
assert.ok(/if \(changes\.length === 0\)/.test(applyFn) && /splice\(idx, 1\)/.test(applyFn),
	'empty-files snapshots must not create a card and must retract an existing one');

// 12-b) parseFileChanges 纯函数执行：字段判型 + A/M/D 徽标 + 坏帧降级
const parseBlock = extractBlock('function parseFileChanges(')
	.replace(/\(\s*args:\s*ApiBody\s*\)\s*:\s*ChatFileChange\[\]/g, '(args)')
	.replace(/:\s*ChatFileChange\[\]/g, '').replace(/:\s*ApiBody\[\]/g, '')
	.replace(/:\s*ApiBody/g, '').replace(/:\s*string/g, '').replace(/:\s*number/g, '')
	.replace(/ as ChatFileChange/g, '').replace(/ as ApiBody\[\]/g, '');
const changeKindBlock = extractBlock('function changeKind(')
	.replace(/\(\s*raw:\s*string\s*\)\s*:\s*string/g, '(raw)').replace(/:\s*string/g, '');
const statNumberBlock = extractBlock('function statNumber(')
	.replace(/\(\s*value:\s*any \| null\s*\)\s*:\s*number/g, '(value)')
	.replace(/:\s*number/g, '').replace(/ as number/g, '');
const fieldString = (obj, key) => {
	const v = obj == null ? null : obj[key];
	return typeof v === 'string' ? v : '';
};
const parseFileChanges = new Function('fieldString',
	changeKindBlock + '\n' + statNumberBlock + '\n' + parseBlock + '\nreturn parseFileChanges;')(fieldString);
const rows = parseFileChanges({ files: [
	{ path: 'a.ts', changeType: 'MODIFIED', additions: 14, deletions: 5 },
	{ path: 'b.ts', changeType: 'ADDED', additions: 3, deletions: 0 },
	{ path: 'c.ts', changeType: 'DELETED', additions: 0, deletions: 9 },
	{ path: '', changeType: 'ADDED' },
	{ changeType: 'ADDED' },
] });
assert.deepEqual(rows.map((r) => r.kind), ['M', 'A', 'D'], 'changeType must map to M/A/D badges, pathless rows dropped');
assert.equal(rows[0].additions, 14, 'additions must survive parsing');
assert.deepEqual(parseFileChanges({}), [], 'missing files must degrade to empty');
assert.deepEqual(parseFileChanges({ files: 'oops' }), [], 'non-array files must degrade to empty');
assert.deepEqual(parseFileChanges({ files: [{ path: 'x', additions: -3, deletions: 'a' }] })[0].additions, 0,
	'bad stats must clamp to 0, never NaN on screen');

// 12-c) 气泡渲染：fileChanges 卡分支在通用行之前；折叠 3 行；不再渲染协议字段
assert.ok(bubble.indexOf("item.args === 'fileChanges' || item.changes.length > 0") < bubble.indexOf('app-chat-bubble__row-head'),
	'the changes-card branch must precede the generic process row');
assert.ok(/visibleChanges\(item\)/.test(bubble) && /item\.changes\.slice\(0, 3\)/.test(bubble),
	'the card must default to 3 rows with an expand toggle (desktop COLLAPSED_ROWS parity)');
assert.ok(/chat\.changes\.more/.test(bubble) && /chat\.changes\.collapse/.test(bubble),
	'the expand/collapse labels must be locale keys');
for (const f of langFiles) {
	const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
	for (const k of ['chat.changes.edited', 'chat.changes.more', 'chat.changes.collapse']) {
		assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
	}
	assert.ok(!('chat.segment.fileChanges' in pack), f + ' must drop the dead fileChanges notice key');
	// v1.1：假附件 key（home.plus.photo / home.plus.attached）必须死；
	// camera/album/file 三个入口复活为真实链路（base64 内联进 input），key 必须在。
	for (const k of ['home.plus.photo', 'home.plus.attached']) {
		assert.ok(!(k in pack), f + ' must drop the dead fake-attachment key ' + k);
	}
	for (const k of ['home.plus.camera', 'home.plus.album', 'home.plus.file']) {
		assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define the real-attachment entry ' + k);
	}
}

// 12-d) 附件入口 v1.1 真实链路：拍照/相册/文件 → attach-picker（压缩+base64）→ input 内联，
// 不再允许「只写名字 tag」的假附件回归。
const plusSheet = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
const connectorIconRunEnv = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useRunEnv.ts'), 'utf8');
assert.ok(/fieldString\(item, 'iconUrl'\)/.test(connectorIconRunEnv)
	&& /hydrateIconUrls\(connectors\.value,/.test(connectorIconRunEnv)
	&& /hydrateIconUrls\(skills\.value,/.test(connectorIconRunEnv)
	&& /connectors\.value = connectors\.value\.slice\(\)/.test(connectorIconRunEnv)
	&& !/\/static\/' \+ rawIconUrl/.test(connectorIconRunEnv)
	&& !/color: '#2f7df6'/.test(connectorIconRunEnv)
	&& !/color: '#6b5bd2'/.test(connectorIconRunEnv),
	'installed connector/skill mapping must keep iconUrl and hydrate builtin icons from the desktop process, never bundle them as /static/ or paint a brand-color tile');
/* 【2026-12-23 真机报障「连接器不显示图标，只剩蓝底」】
   旧断言要求这里是 rice-image + rice-icon「app」兜底 —— 真机上两者在这个 leftIcon 插槽里都不出像素
   （同插槽 view 底色 / 隔壁 rice-switch / title 的两个 text 都正常），所以断言本身写错了方向。
   终态：原生 text 字母徽标 + 原生 image 叠放；load 成功撤字母（透明 PNG 不留重影），
   error 撤 image（回落字母），两条都没来就留着字母（绝不空白块）。 */
assert.ok(/<text v-if="!connIconReady\(item\)" class="app-plus__conn-letter">\{\{ connLetter\(item\) \}\}<\/text>/.test(plusSheet)
	&& /<image v-if="connIconSrc\(item\)\.length > 0" class="app-plus__conn-img" :src="connIconSrc\(item\)"/.test(plusSheet)
	&& /@load="onConnIconLoad\(item\)"/.test(plusSheet)
	&& /@error="onConnIconError\(item\)"/.test(plusSheet),
	'plus sheet connector icon must be a native <image> stacked over a text letter badge, letter dropped on @load and kept on @error');
/* 【codereview 2026-12-23】图标 load / error 状态按「id|iconUrl」记，且两张表必须互斥 —— 两条都会退回原报障：
   ① 裸 id 当键：每次打开弹层都会 refreshConnectors()，同一连接器换了图标地址后，旧的「已 load」
      记录会把新地址的字母徽标撤掉，而新地址一 @error 又摘掉 image → 又是「蓝底什么都没有」；
   ② 两张表同时命中一个键（先 load 后 error）：connIconSrc 返回空串（不渲染 image）+ connIconReady
      返回 true（字母被撤）→ 同一个空白蓝块。 */
assert.ok(/function connIconKey\(item: ConnectorOption\): string \{[\s\S]{0,80}?item\.id \+ '\|' \+ item\.iconUrl/.test(plusSheet)
	&& /connIconFailed\.value\.indexOf\(connIconKey\(item\)\) >= 0/.test(plusSheet)
	&& /connIconLoaded\.value\.indexOf\(connIconKey\(item\)\) >= 0/.test(plusSheet)
	&& /function connLetter\(item: ConnectorOption\): string/.test(plusSheet)
	&& /function connIconSrc\(item: ConnectorOption\): string/.test(plusSheet)
	&& /function connIconReady\(item: ConnectorOption\): boolean/.test(plusSheet),
	'connector icon state must be keyed by id+iconUrl (same connector with a new icon url must retry, never inherit the old load record)');
assert.ok(/connIconLoaded\.value = connIconLoaded\.value\.concat\(\[key\]\)/.test(plusSheet)
	&& /connIconFailed\.value = connIconFailed\.value\.concat\(\[key\]\)/.test(plusSheet)
	&& /function onConnIconLoad\(item: ConnectorOption\): void \{[\s\S]{0,400}?connIconFailed\.value = connIconDrop\(connIconFailed\.value, key\)/.test(plusSheet)
	&& /function onConnIconError\(item: ConnectorOption\): void \{[\s\S]{0,400}?connIconLoaded\.value = connIconDrop\(connIconLoaded\.value, key\)/.test(plusSheet),
	'connIconLoaded / connIconFailed must stay mutually exclusive: @load drops the failed record and @error drops the loaded record (both set = letter hidden AND image removed = the blank blue tile again)');
assert.ok(/if \(!visible\) return[\s\S]{0,3000}?connIconFailed\.value = \[\]/.test(plusSheet),
	'opening the sheet must clear the failed-icon table so a one-off weak-network failure retries on the next open (the sheet instance lives for the whole app session)');
assert.ok(!/<rice-image/.test(plusSheet) && !/riceIconName\(/.test(plusSheet) && !/RICE_ICON_MAP/.test(plusSheet),
	'the plus sheet must not go back to rice-image / rice-icon font glyphs for connector icons (renders nothing in the leftIcon slot)');
	assert.ok(!/#leftIcon/.test(plusSheet) && /app-plus__conn-row/.test(plusSheet) && /mode="scaleToFill"/.test(plusSheet),
		'picker icons must sit in the title row and fill the 44px tile; leftIcon slot paints no pixels on device');
	assert.ok(/\/web\/settings\/mcp\/cli\/list/.test(connectorIconRunEnv)
		&& /fieldString\(cli, 'pick_key'\)/.test(connectorIconRunEnv)
		&& /fieldString\(cli, 'logo_url'\)/.test(connectorIconRunEnv)
		&& !/['"]cli:'/.test(connectorIconRunEnv),
		'session/task picker must merge authorized CLI connectors by kernel pick_key and logo_url, never invent a cli: prefix');
// 内置图标不得打进移动包。桌面 ui/img/connectors 是唯一真源，由桌面进程
// include_bytes 后经 /web/settings/mcp/builtin-icon 下发。移动端再复制一份就是包体积回潮。
{
	const appIcons = path.join(__dirname, '..', 'static', 'img', 'connectors');
	assert.ok(!fs.existsSync(appIcons), 'mobile package must not bundle desktop connector icons under static/img/connectors');
	const link = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
	assert.ok(/fn builtin_connector_icon_res\(/.test(link) && /wecom\.png/.test(link),
		'desktop device_link must serve builtin connector PNGs itself');
	assert.ok(!/background-color:' \+ item\.color/.test(plusSheet),
		'plus sheet connector/skill tiles must not paint a per-item brand background');
	assert.ok(/view === 'skills'[\s\S]{0,2500}?rice-switch/.test(plusSheet)
		&& !/rice-tag/.test(plusSheet),
		'skill picker must use the connector row (icon + switch), not a colored badge');
}
assert.ok(!/ATTACHMENTS/.test(plusSheet) && !/home\.plus\.photo/.test(plusSheet),
	'the plus sheet must not keep the fake attachment cards (name-only tags with no upload path)');
assert.ok(/emit\('attach', 'camera'\)/.test(plusSheet) && /emit\('attach', 'album'\)/.test(plusSheet) && /emit\('attach', 'file'\)/.test(plusSheet),
	'plus sheet must emit real attach events for camera/album/file');
for (const [label, src] of [['chat', chatSrc], ['home', homeSrc]]) {
	assert.ok(/import \{ pickCamera, pickAlbum, pickFile, mergeAttachments \} from '@\/utils\/attach-picker'/.test(src),
		label + ' must import the real attach picker (with the re-validating merge helper)');
	assert.ok(/@attach="onAttach"/.test(src) && /function onAttach\(kind: string\)/.test(src),
		label + ' must wire the attach handler');
	assert.ok(/pickCamera\(existing\)/.test(src) && /pickAlbum\(existing\)/.test(src) && /pickFile\(existing\)/.test(src),
		label + ' onAttach must dispatch to the three real pickers');
	assert.ok(/sendMessage\((?:conv|created)\.id, content, (?:undefined|created\.ready), atts,/.test(src),
		label + ' must hand pending attachments to sendMessage with a failure-restore callback');
}
// 技能 tag 链路必须保留：attachTag 唯一合法写入方是 useRunEnv 的 syncSkillTag（多选汇总）。
// 页面/组件不得直接写 attachTag——旧实现两处宿主各写一份，多选后口径必然分叉。
const runEnvForTag = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useRunEnv.ts'), 'utf8');
assert.ok(/function syncSkillTag\(\)/.test(runEnvForTag) && /attachTag\.value = [^\n]*t\('home\.skillTag'/.test(runEnvForTag),
	'the skill tag writer must live in useRunEnv.syncSkillTag (the only legitimate attachTag user)');
for (const src of [chatSrc, fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'index.uvue'), 'utf8')]) {
	assert.ok(!/attachTag\.value\s*=/.test(src),
		'pages must not write attachTag directly (multi-select summary is centralised in the hook)');
}
// attach-picker：真实上传路径三要素（base64 读取、图片压缩、大小上限）
const picker = fs.readFileSync(path.join(__dirname, '..', 'utils', 'attach-picker.ts'), 'utf8');
assert.ok(/getFileSystemManager\(\)/.test(picker) && /readFile/.test(picker) && /base64/.test(picker),
	'attach-picker must read real file bytes as base64 (inline into input, kernel saves them)');
assert.ok(/compressImage/.test(picker), 'attach-picker must compress images before inlining');
assert.ok(/uni\.chooseFile/.test(picker) && /uni\.chooseImage/.test(picker),
	'attach-picker must use system file/image pickers');

// 12-e) markdown 正文：AI 行走 app-md-text；自研纯 UTS 解析器 + 样式管道可执行断言
//（2026-11 用户拍板自研替换 uni-ai-md：原生插件标准基座不生效 + iOS 无实现）
assert.ok(/<app-md-text v-if="!message\.thinking && message\.text\.length > 0 && message\.role === 'ai'"/.test(bubble),
	'AI final text must render through app-md-text (markdown), not a raw text node');
const mdComp = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-md-text', 'app-md-text.uvue'), 'utf8');
assert.ok(/import \{ parseMarkdownBlocks \} from '@\/utils\/markdown-parse\.uts'/.test(mdComp),
	'app-md-text must drive the in-house pure-UTS parser (no native plugin)');
assert.ok(!/uni-ai-md/.test(mdComp) && !/#ifdef APP-ANDROID/.test(mdComp),
	'app-md-text must be platform-uniform (Android/iOS/Harmony/Web share one code path)');
assert.ok(/failed\.value = true/.test(mdComp) && /v-else class="app-md-text__plain"/.test(mdComp),
	'parse failure must fall back to plain text (never a blank body)');
assert.ok(/key: 'md-' \+ i\.toString\(\)/.test(mdComp),
	'block keys must be pinned by index (stable blocks must not rebuild rich-text every frame)');

// prepareMdHtml：strip TS 后直接执行
const mdUtilsSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'markdown-html.ts'), 'utf8');
const mdUtilsJs = mdUtilsSrc
	// 行尾无关（\r?\n）：源文件 LF/CRLF 均可被 strip，否则 type 别名残留导致 new Function 语法错误
	.replace(/export type MdPart = \{[\s\S]*?\}\r?\n/, '')
	.replace(/export type MdContainerEvent = \{[\s\S]*?\}\r?\n/, '')
	.replace(/export type MdCodeMatch = \{[\s\S]*?\}\r?\n/, '')
	.replace(/export type MdTableCell = \{[\s\S]*?\}\r?\n/, '')
	.replace(/export type MdTableRow = \{[\s\S]*?\}\r?\n/, '')
	.replace(/export /g, '')
	.replace(/:\s*Array<\[number, number\]>/g, '')
	.replace(/:\s*MdTableCell\[\]\[\]/g, '')
	.replace(/\bas MdTableCell\[\]\[\]/g, '')
	.replace(/:\s*MdPart\[\]/g, '')
	.replace(/:\s*MdTableRow\[\]/g, '')
	.replace(/:\s*MdTableCell\[\]/g, '')
	.replace(/\bas MdTableRow\[\]/g, '')
	.replace(/\bas MdTableCell\[\]/g, '')
	.replace(/:\s*MdContainerEvent\b/g, '')
	.replace(/\bas MdContainerEvent\b/g, '')
	.replace(/:\s*MdCodeMatch\b/g, '')
	.replace(/\bas MdCodeMatch\b/g, '')
	.replace(/:\s*MdTableRow\b/g, '')
	.replace(/\bas MdTableRow\b/g, '')
	.replace(/:\s*MdTableCell\b/g, '')
	.replace(/\bas MdTableCell\b/g, '')
	.replace(/\bas MdPart\b/g, '')
	.replace(/:\s*string\[\]/g, '')
	.replace(/:\s*number\[\]/g, '')
	.replace(/:\s*string\b/g, '').replace(/:\s*number\b/g, '').replace(/:\s*boolean\b/g, '');
const md = new Function(mdUtilsJs + '\nreturn { prepareMdHtml, findMdOpenTag, mdBlockKind, mdCodeInner, mdQuoteInner, splitRichCode, mdTableRows, mdTableCols, mdTableWidths, mdTableBodyWidth, mdCellPlain, mdCellText };')();
const styled = md.prepareMdHtml('<h2>真因</h2><p>这是 <strong>加粗</strong> 与 <code>inline</code></p><pre><code class="language-ts">const a = 1</code></pre>', false);
assert.ok(/<h2 style="[^"]*font-size:18px/.test(styled), 'h2 must get the PC-aligned 18px heading style');
assert.ok(/<strong>加粗<\/strong>/.test(styled), 'inline semantics must survive untouched');
// 【2026-11-28 用户报障「暗黑模式正文背景有黑色」】prepareMdHtml 的 pre 兜底注入
// 【禁止任何 background-color】：同一份带样式 HTML 在 native rich-text 上，十六进制
// 暗色底值解析不可靠会落成纯黑，比页面 #17171a 更黑——正文里每个围栏代码块都渲成
// 黑块（行内 code 黑胶囊的同一类真因，第十三轮已拆）。围栏的 PC 底色/圆角/内距
// 唯一载体是 app-md-text 的原生 view 容器（UCSS var(--color-code-block-bg)）。
assert.ok(!/<pre style="[^"]*background-color/.test(styled) && !/<pre style="[^"]*background-color/.test(md.prepareMdHtml('<pre><code>x</code></pre>', true)),
	'code fence fallback must inject NO background-color (native rich-text drops the hex value to pure black in dark mode)');
assert.ok(/<pre style="[^"]*border-radius:10px/.test(styled) && /<pre style="[^"]*padding-left:18px/.test(styled),
	'code fence fallback keeps PC geometry (10px radius / 16-18 padding) for the Web/degraded form');
assert.ok(/<code class="language-ts" style="[^"]*color:#24292e/.test(styled),
	'light-mode code inside pre must pin the PC dark text color (rich-text does not inherit color)');
const styledPreDark = md.prepareMdHtml('<pre><code>x</code></pre>', true);
assert.ok(/color:#d4d4d4/.test(styledPreDark),
	'dark-mode code fences must flip to the PC dark palette text (#d4d4d4)');
// 【2026-11-27 第十三轮 · 用户拍板「阴影块修改不好就去掉」】行内 code 亮暗两端
// 一律【零底色零几何】：native inline span 的 border-radius/padding 渲染不出
// （padding 还会把底色向上下撑出 4px 连成一片），自造 rgba 灰胶囊在暗色深底上
// 实测渲成黑色阴影块、亮色下直角灰块不对齐 PC 圆角——用户三轮报障的真因。
// 行内代码只靠等宽字体+字号+字色区分；围栏代码块的 PC 几何由原生 view 容器承担。
const styledInlineDark = md.prepareMdHtml('<p>这是 <code>inline</code> 代码</p>', true);
// 【2026-11-28 第十五轮 · 用户报障「阴影从哪来/圆角不对齐/换行粘连」真因】前十四轮
// 清掉的只是管道自己注入的底色/内距/圆角（四个 APK 包内实测均为 0 命中），灰底仍在
// ——来源是 native rich-text 对 <code> 标签的【引擎内置默认样式】（浅灰底+小圆角；
// 官方支持表里根本没有 code 标签）。inline 跨行时每行片段各画一段圆角灰底：首尾
// 不接、上下贴行粘连。对策：行内 code 不以 <code> 标签进 rich-text，整体转写为引擎
// 明确支持的 <span>（零内置样式）。围栏内 code 仍保留（走原生容器，不进 rich-text）。
const inlineSpan = /<span style="([^"]*)">inline<\/span>/;
const inlineStyleLight = inlineSpan.exec(styled);
const inlineStyleDark = inlineSpan.exec(styledInlineDark);
assert.ok(inlineStyleLight != null && inlineStyleDark != null,
	'inline code must render as <span>, never as a <code> tag (native rich-text paints a built-in gray chip on <code>: misaligned radius + wrapped lines glued together)');
assert.ok(!/<code[^>]*>inline<\/code>/.test(styled) && !/<code[^>]*>inline<\/code>/.test(styledInlineDark),
	'no inline <code> tag may leak into rich-text HTML (the engine chip cannot be overridden by any inline style)');
[inlineStyleLight, inlineStyleDark].forEach((m) => {
	const s = m[1];
	assert.ok(!/background-color/.test(s), 'inline code span must carry NO background (user-final: no chip at all)');
	assert.ok(!/padding/.test(s), 'inline code span must carry NO padding (native span background bleeds into adjacent lines)');
	assert.ok(!/border-radius/.test(s), 'inline code span must carry NO border-radius (native inline span cannot render it)');
	assert.ok(/font-family:monospace/.test(s), 'inline code keeps the monospace family as its only visual distinction');
});
assert.ok(/color:#1f2328/.test(inlineStyleLight[1]) && /color:#e8eaed/.test(inlineStyleDark[1]),
	'inline code must pin its own themed text color (rich-text does not inherit)');
assert.ok(/<code class="language-ts" style="[^"]*font-family:monospace/.test(styled),
	'code inside a fence keeps its <code> tag (rendered by the native container, not rich-text)');
// 【2026-11-28 用户再次报障「暗黑模式正文背景还是有黑色」· 第十四轮】pre 底色拆掉后
// 黑块仍在——native rich-text 对内联 rgba 色值同样解析不可靠，暗色下落成黑块。
// 管道里仅剩的 rgba（表头底色 .12 / 单元格四边 .38 / 分隔线 .3）全部清除。
// 总回归锁：任何主题下，整份 rich-text HTML 不得出现 background-color / border-*-color / rgba()。
const tableSrc = '<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table><hr/>';
[false, true].forEach((darkMode) => {
	const out = md.prepareMdHtml(tableSrc + '<p>这是 <code>inline</code> 与 <strong>加粗</strong></p><pre><code class="language-ts">const a = 1</code></pre>', darkMode);
	assert.ok(!/background-color/.test(out),
		'rich-text HTML must carry NO background-color at all (dark=' + darkMode + '; native rich-text drops rgba/hex backgrounds to black blocks)');
	assert.ok(!/border-(?:top|right|bottom|left)-color/.test(out) && !/border-color/.test(out),
		'rich-text HTML must carry NO border colors at all (dark=' + darkMode + '; native rich-text drops rgba borders to black blocks)');
	assert.ok(!/rgba\(/.test(out),
		'rich-text HTML must carry NO rgba() values at all (dark=' + darkMode + '; every rgba in this pipeline has rendered as a black block in dark mode)');
	assert.ok(/<th style="[^"]*font-weight:700/.test(out) && /<td style="[^"]*padding-left:8px/.test(out),
		'table keeps only padding/bold (dark=' + darkMode + ')');
});
assert.ok(/<th style="text-align:center;[^"]*font-weight:700/.test(md.prepareMdHtml('<table><thead><tr><th style="text-align:center;">A</th></tr></thead></table>', true)),
	'table header alignment style produced by the parser must survive (append, not overwrite)');
// 【第十四轮顺带修复】自闭合标签的属性注入位置：旧实现用 lastIndexOf('>') 产出
// <hr/ style="…"> 畸形标签，native rich-text 对它行为不可控。属性必须落在「/」之前。
const selfClosing = md.prepareMdHtml('<hr/><p><img src="https://x.dev/a.png" alt="a"/></p>', true);
assert.ok(selfClosing.includes('<hr style="border-top-width:0;"/>') && !/\/ style=/.test(selfClosing),
	'self-closing tags must receive style attributes before the slash (never <hr/ style=…>)');
assert.ok(selfClosing.includes('<img src="https://x.dev/a.png" alt="a" style="max-width:100%;"/>'),
	'img self-closing tag must carry max-width inside the tag before the slash');
// 列表行距（PC li margin:4px 0）：单边 margin-bottom 展开，li 之间不再贴连
assert.ok(/<li style="[^"]*margin-bottom:4px/.test(md.prepareMdHtml('<ul><li>a</li><li>b</li></ul>', false)),
	'list items must carry single-side margin-bottom (PC 4px breathing room, shorthand silently drops)');
// 块级载体分类 + 剥壳纯函数（app-md-text 原生容器渲染的数据源）
assert.equal(md.mdBlockKind('<pre><code>x</code></pre>'), 'code', 'fence blocks must classify as native code container');
assert.equal(md.mdBlockKind('<blockquote><p>q</p></blockquote>'), 'quote', 'quote blocks must classify as native quote container');
assert.equal(md.mdBlockKind('<p>x</p>'), 'rich', 'other blocks stay on rich-text');
assert.equal(md.mdCodeInner('<pre><code class="language-ts">a &lt; b &amp;&amp; c</code></pre>'), 'a < b && c',
	'code inner must strip the pre/code shell and unescape entities (&amp; last, no double-decode)');
assert.equal(md.mdQuoteInner('<blockquote><p>q</p></blockquote>'), '<p>q</p>',
	'quote inner must strip only the outermost blockquote shell');
assert.equal(md.mdQuoteInner('<blockquote><blockquote><p>q</p></blockquote></blockquote>'), '<blockquote><p>q</p></blockquote>',
	'nested quotes keep inner shells (recursion stays in the style pipeline)');
// 块间呼吸感归外层分段容器：rich-text 节点的 margin/padding/border 简写在 UCSS 下不可靠。
assert.ok(!/style="[^"]*(?:margin|padding|border):/.test(styled),
	'rich-text inline styles must not rely on unsupported shorthand (PC paragraph/list gaps would collapse)');
const mdCompSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-md-text', 'app-md-text.uvue'), 'utf8');
assert.ok(/index < segments\.length - 1 \? 'margin-bottom:7px;/.test(mdCompSrc),
	'markdown block wrapper must add a single-side margin between segments (last block excluded)');
assert.ok(/line-height:24px/.test(mdCompSrc), 'mobile body line-height must match PC breathing room');
// 【codereview 缺陷 B · 2026-11-28 彻底修复】分隔线独立成 'hr' 块走原生 view：
// 此前 hr 留在 rich-text 里且边框置 0 宽（rich-text HTML 禁止边框色）→ 什么都不画。
assert.equal(md.mdBlockKind('<hr/>'), 'hr', 'thematic break must classify as the native hr container (rich-text cannot draw the line)');
// 【2026-12-02 用户报障「表格无法左右滑动查看内容」】表格此前整块走 rich-text：气泡宽 =
// 屏宽，列多时每格被压成竖排折行、右列被裁；UCSS 无 overflow:scroll 根本滑不动。
// 现独立成 'table' 块：横向 scroll-view 承载 + 原生 view 逐格渲染（几何落原生 view）。
assert.equal(md.mdBlockKind('<table><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr></tbody></table>'), 'table',
	'table blocks must classify as the native table container (rich-text cannot scroll horizontally)');
assert.equal(md.mdBlockKind('<p>x <table></table></p>'), 'rich', 'only a block that STARTS with <table> is a table block');
const tRows = md.mdTableRows('<table><thead><tr><th>A</th><th style="text-align:center;">B</th></tr></thead><tbody><tr><td>1</td><td style="text-align:center;">2</td></tr><tr><td><strong>x</strong></td><td></td></tr></tbody></table>');
assert.ok(tRows.length === 3 && tRows[0].header === true && tRows[1].header === false && tRows[2].header === false,
	'mdTableRows must project header + body rows in order');
assert.ok(tRows[0].cells.length === 2 && tRows[0].cells[0].html === 'A' && tRows[0].cells[1].align === 'center',
	'mdTableRows must keep cell inner HTML and the parser text-align');
assert.ok(tRows[2].cells[0].html === '<strong>x</strong>' && tRows[2].cells[1].html === '',
	'mdTableRows must keep inline semantics and tolerate empty cells');
// 【2026-12-06 真机像素取证 · 列主序被证伪】列主序（每列一个 column 容器、格靠 stretch
// 对齐）只保证列宽一致，却让每列独立纵向堆叠 → 行高由该列内容决定，同一逻辑行的各格顶边
// 不在一条线上（截图取证：列 0 文字带 y=252-262，列 1/列 2 在 y=240-251，后续行全错位）。
// 正确取舍：行主序渲染（行高一致由 row 的 cross 轴 stretch 保证）+ 列宽由 mdTableWidths 算死。
// mdTableCols 降级为「按列统计」的纯函数（供 mdTableWidths 用），不再参与渲染。
const tCols = md.mdTableCols(tRows);
assert.ok(tCols.length === 2 && tCols[0].length === 3 && tCols[1].length === 3,
	'mdTableCols must transpose rows into columns (one entry per column, all rows present)');
assert.ok(tCols[1][0].align === 'center' && tCols[1][0].html === 'B' && tCols[0][1].html === '1',
	'mdTableCols must keep per-cell html and align while transposing');
assert.deepEqual(md.mdTableCols([]), [], 'mdTableCols must tolerate an empty table');
// 不规则行（某行列数多于表头）：超出首行列数的格子丢弃，与解析器按表头截齐的口径一致
const ragged = md.mdTableCols([{ header: true, cells: [{ html: 'A', align: '' }, { html: 'B', align: '' }] }, { header: false, cells: [{ html: '1', align: '' }, { html: '2', align: '' }, { html: '3', align: '' }] }]);
assert.ok(ragged.length === 2 && ragged[0].length === 2 && ragged[1].length === 2, 'mdTableCols must clip ragged rows to the header column count');
assert.ok(/<scroll-view v-else-if="seg\.kind === 'table'" class="app-md-text__table-scroll" direction="horizontal"/.test(mdCompSrc),
	'table blocks must render inside a real horizontal scroll-view (UCSS has no overflow:scroll)');
// 锁⑦（2026-12-06 反转）：表格必须【行主序】渲染，且列主序渲染不得复活。
assert.ok(/v-for="\(row, ri\) in seg\.rows"[\s\S]{0,120}class="app-md-text__trow"/.test(mdCompSrc),
	'table must render row-major (one row container per row): row-major keeps same-row cells on one baseline via cross-axis stretch');
assert.ok(/&__trow \{[^}]*flex-direction: row;[^}]*align-items: stretch;/.test(mdCompSrc),
	'table row container must be a row flex box with align-items:stretch (same-row cells must share one height)');
assert.ok(/&__table \{[^}]*flex-direction: column;/.test(mdCompSrc), 'table body must stack rows vertically');
assert.ok(!/app-md-text__tcol/.test(stripComments(mdCompSrc)) && !/tableCols\(/.test(stripComments(mdCompSrc)),
	'column-major rendering must not come back (each column stacks independently, so same-row cells land on different baselines)');
// 锁⑧（2026-12-06）：列宽必须由纯函数算死给到每一格（跨行必然等宽），不得再靠 stretch 猜。
assert.ok(/:style="tableColStyle\(seg\.rows, ci\)"/.test(mdCompSrc),
	'every cell must receive the column width style so cells in the same column are exactly equal in width');
assert.ok(/function tableColStyle\(rows: MdTableRow\[\], ci: number\): string/.test(mdCompSrc)
	&& /widthsMemo = mdTableWidths\(rows, tableAvail\.value\)/.test(mdCompSrc),
	'column widths must come from the shared mdTableWidths pure function (single implementation)');
assert.ok(/import \{[^}]*mdTableWidths[^}]*\} from '@\/utils\/markdown-html\.ts'/.test(mdCompSrc),
	'app-md-text must import mdTableWidths from the shared table projection module');
// 【codereview 自审】列号越界必须有兜底宽度（空串 = 该格既无 width 也无 shrink，会被压成竖排）
assert.ok(/return 'width:56px;flex-shrink:0;'/.test(mdCompSrc),
	'out-of-range columns must fall back to a real width (an empty style leaves the cell with no width and no flex-shrink, so it collapses into vertical wrapping)');
// 【2026-12-11 用户报障「表格内容没显示全 + 滑动时整体都在滑动」· 回归锁】
// 真因：表体写死 width:100% → 横向 scroll-view 的子节点宽恰等于视窗宽 → 可滚动范围 0，
// 右侧列被永久裁掉且滑不动；横滑手势只能被外层全屏右滑接走（整体滑动 + 侧栏被划出）。
// 锁①：表体 class 禁止再写 width:100%，宽度必须由 tableBodyStyle 内联（= 列宽之和）。
assert.ok(!/&__table \{[^}]*width: 100%;/.test(mdCompSrc),
	'table body must NOT be pinned to width:100% (a child exactly as wide as the scroll-view viewport has zero scrollable range, so the right columns stay clipped forever)');
assert.ok(/:style="tableBodyStyle\(seg\.rows\)"/.test(mdCompSrc)
	&& /function tableBodyStyle\(rows: MdTableRow\[\]\): string/.test(mdCompSrc)
	&& /bodyMemo = mdTableBodyWidth\(rows, tableAvail\.value\)/.test(mdCompSrc),
	'the table body must receive an explicit width summed from the column widths (same source as tableColStyle)');
assert.ok(/export function mdTableBodyWidth\(rows: MdTableRow\[\], avail: number = 0\): string/.test(mdUtilsSrc),
	'mdTableBodyWidth must be the shared pure source of the body width (sum of final column widths)');
assert.ok(/&__table \{[^}]*flex-shrink: 0;/.test(mdCompSrc),
	'table body must not be squeezed back to the viewport width by the scroll-view');
// 【codereview 缺陷 ② · 2026-12-12】盒模型必须显式：内联 width 已含 padding + 边框（与
// mdTableWidths 同源口径），若引擎默认 content-box 则每格实际占位多出 25px → 右侧整列被裁。
assert.ok(/&__tcell \{[^}]*box-sizing: border-box;/.test(mdCompSrc),
	'cells must declare box-sizing:border-box explicitly (the inline width already includes padding + 1px right border)');
assert.ok(/&__table \{[^}]*box-sizing: border-box;/.test(mdCompSrc),
	'the table body must declare box-sizing:border-box explicitly (the inline width already includes its 1px left border)');
// 锁②：表格内横滑必须广播给页面级手势，侧栏右滑据此让位（否则读表格必被拉出侧栏）。
assert.ok(/@touchstart="onTableTouchStart"[\s\S]{0,120}@touchmove="onTableTouchMove"/.test(mdCompSrc)
	&& /uni\.\$emit\('md-table-pan', true\)/.test(mdCompSrc),
	'table blocks must broadcast md-table-pan so the page-level right-swipe drawer gesture yields to table panning');
assert.ok(/uni\.\$on\('md-table-pan', onTablePan\)/.test(homeSrc) && /uni\.\$off\('md-table-pan', onTablePan\)/.test(homeSrc),
	'home must subscribe/unsubscribe the table-pan lock (no leaked listeners)');
assert.ok(/tablePanLocked/.test(homeSrc) && /SWIPE_EDGE_RATIO/.test(homeSrc) && /gestureVertical/.test(homeSrc),
	'the right-swipe drawer gesture must be gated by the table-pan lock, a left-edge start band and a direction lock');
assert.ok(/const SWIPE_OPEN_DX = 90/.test(homeSrc),
	'the drawer open threshold must stay at 90px (60px fired on ordinary reading scrolls)');
// 【codereview 缺陷 ③ · 2026-12-12】方向锁必须带死区：裸判 |dy| > dx 时，起手 1px 纵向抖动
// 就在第一个 touchmove 把整次手势永久锁死（右滑开侧栏偶发失灵）。
assert.ok(/const SWIPE_LOCK_MIN = 12/.test(homeSrc)
	&& /if \(Math\.abs\(dx\) < SWIPE_LOCK_MIN && Math\.abs\(dy\) < SWIPE_LOCK_MIN\) return/.test(homeSrc),
	'the direction lock must have a dead zone (a 1px vertical jitter on touch-start must not kill the whole swipe)');
// 视口未就绪（windowWidth=0）时不得判边缘带，否则 gestureX > 0 恒真 → 右滑永远开不了抽屉。
assert.ok(/windowWidth\.value > 0 && gestureX > windowWidth\.value \* SWIPE_EDGE_RATIO/.test(homeSrc),
	'the edge-band check must be skipped while the viewport width is unknown (0 width would reject every swipe)');
// 【codereview 自审 · 撤回】text-align 必须挂在文字节点上：UCSS 样式不继承，挂在单元格 view 上无效
assert.ok(/:style="cellTextStyle \+ cellStyle\(cell\)"/.test(mdCompSrc) && /:style="cellRichStyle \+ cellStyle\(cell\)"/.test(mdCompSrc),
	'text-align must stay on the text/rich-text nodes (UCSS does not inherit: text-align on the cell view would silently do nothing)');
assert.ok(!/tableColStyle\(seg\.rows, ci\) \+ cellStyle\(cell\)"/.test(mdCompSrc),
	'cellStyle must not move onto the cell view (alignment would be lost: styles do not inherit in UCSS)');
// mdTableWidths 纯函数口径：CJK 计 2、标签不计、夹在 [56,240]、同列等宽、shrink:0 不 grow；
// 传入 avail（可用宽度）时按比例伸缩——窄屏表格不再溢出被裁，宽屏表格铺满气泡。
{
	const wRows = [{ header: true, cells: [{ html: '连接器', align: '' }, { html: 'B', align: '' }] },
		{ header: false, cells: [{ html: '<strong>飞书</strong>', align: '' }, { html: '很长的一个句子用来撑宽这一列的宽度上限', align: '' }] }];
	const w = md.mdTableWidths(wRows);
	assert.ok(w.length === 2, 'mdTableWidths must emit one width per column');
	assert.ok(/^width:\d+px;flex-shrink:0;$/.test(w[0]) && /^width:\d+px;flex-shrink:0;$/.test(w[1]),
		'each column width must carry px width + flex-shrink:0 (and NO flex-grow: UCSS flex-basis defaults to none so grow cannot allocate)');
	assert.deepEqual(md.mdTableWidths(wRows), w, 'mdTableWidths must be pure (same rows -> same widths, no frame-to-frame jitter)');
	const px = w.map((s) => parseInt(s.slice(6), 10));
	assert.ok(px.every((n) => n >= 56 && n <= 240), 'column widths must stay clamped to [56,240]px: ' + px.join(','));
	// 标签不得计入语义宽度：<strong>飞书</strong> 与 飞书 必须同宽
	assert.deepEqual(md.mdTableWidths([{ header: true, cells: [{ html: '<strong>飞书</strong>', align: '' }] }]),
		md.mdTableWidths([{ header: true, cells: [{ html: '飞书', align: '' }] }]),
		'markup must not affect the measured column width (tags are not visible characters)');
	assert.equal(md.mdTableWidths([]).length, 0, 'mdTableWidths must tolerate an empty table');
	// 【2026-12-11】avail 夹逼：两列各 240px 的表在 320px 气泡里必须压进视窗（原来必然被裁）
	const wideRows = [{ header: true, cells: [{ html: '很长很长很长很长很长很长很长很长很长很长很长', align: '' }, { html: '很长很长很长很长很长很长很长很长很长很长很长', align: '' }] }];
	const squeezed = md.mdTableWidths(wideRows, 320).map((s) => parseInt(s.slice(6), 10));
	assert.ok(squeezed.reduce((a, b) => a + b, 0) <= 320,
		'columns must shrink into the available width so the table fits the bubble on a phone: got ' + squeezed.join('+'));
	assert.ok(squeezed.every((n) => n >= 56), 'squeezed columns must still respect the 56px floor');
	assert.ok(/^width:\d+px;flex-shrink:0;$/.test(md.mdTableBodyWidth(wideRows, 320)),
		'the body width must be an explicit px width (not a percentage) so the horizontal scroll-view gets a real scrollable range');
	// avail 大于自然宽度时按比例撑满气泡（贴近 PC table width:100% 的观感）
	const stretched = md.mdTableWidths(wRows, 700).map((s) => parseInt(s.slice(6), 10));
	assert.ok(stretched.reduce((a, b) => a + b, 0) > px.reduce((a, b) => a + b, 0),
		'columns must grow to fill a wider bubble instead of leaving a blank strip on the right');
	// avail 未知（0）时退回自然宽度，不抖动
	assert.deepEqual(md.mdTableWidths(wRows, 0), w, 'unknown available width must fall back to natural widths');
	// 【codereview 缺陷 ① · 2026-12-12】表体占位 = 列宽之和 + 表体左边框 1px，必须【精确】等于
	// avail：既不被裁（超出 → 末列右边缘切掉）也不留白（不足 → 右侧空白条）。这是「内容没显示全」
	// 在撑满分支下的残留真因——旧实现逐列 round/floor，列宽之和与 avail 无关。
	for (const avail of [320, 360, 500, 700, 800]) {
		const cols = md.mdTableWidths(wRows, avail).map((s) => parseInt(s.slice(6), 10));
		const body = parseInt(md.mdTableBodyWidth(wRows, avail).slice(6), 10);
		assert.equal(body, cols.reduce((a, b) => a + b, 0) + 1,
			'body width must be exactly sum(columns)+1px (left border) at avail=' + avail);
		assert.equal(body, avail,
			'the table body must fill the available width exactly at avail=' + avail + ' (got ' + body + '): over = clipped right edge, under = blank strip');
	}
	// 列多到压不下（预算 < 列数 × 56px 下限）时必须溢出给横向滚动，而不是把格压成竖排
	const manyCols = [{ header: true, cells: Array.from({ length: 8 }, (_, i) => ({ html: '列' + i, align: '' })) }];
	const many = md.mdTableWidths(manyCols, 320).map((s) => parseInt(s.slice(6), 10));
	assert.ok(many.every((n) => n >= 56), 'when the columns cannot be squeezed into the viewport, the 56px floor must win (overflow to horizontal scroll)');
	assert.ok(parseInt(md.mdTableBodyWidth(manyCols, 320).slice(6), 10) > 320,
		'a table that cannot fit must keep a body WIDER than the viewport (that is what gives the scroll-view a scrollable range)');
}
// 【codereview 缺陷 B】一句话格不得把表格拉成千像素：上限由 mdTableWidths 的 240px 夹逼保证，
// 单元格 class 不得再写 max-width（会与内联 width 在 flex-grow 撑宽时打架）。
assert.ok(!/&__tcell \{[^}]*max-width/.test(mdCompSrc),
	'the cell class must not carry max-width any more (the 240px cap now lives in the mdTableWidths inline width; a second cap would fight flex-grow)');
assert.ok(/&__table-scroll \{[^}]*width: 100%;/.test(mdCompSrc),
	'table scroll window must span the bubble width (height grows with content)');
// 【codereview 缺陷 C】格内文字由 rich-text 排版：不继承外层 view 的 font-weight（加粗写
// 在 __tcell--head 上是空操作），且内联 richStyle(14px) 会盖掉 class 里的 13px。
// 【codereview 缺陷 ① · 2026-12-05 二次修复】上一版用 <span style="font-weight:600">，
// 但官方「支持的HTML标签和属性」里 span 的样式白名单只有 color / background-color /
// text-decoration —— font-weight 不在其中，内联写上去同样被引擎丢弃，表头仍不加粗。
// 锁：表头加粗必须走引擎明确支持的 <strong> 标签，且不得再用 font-weight 内联 span。
assert.ok(/head \? '<strong>' \+ styled \+ '<\/strong>' : styled/.test(mdCompSrc),
	'header cell bold must wrap the cell HTML in <strong> (font-weight inline style is NOT in the native span style whitelist: color/background-color/text-decoration only)');
assert.ok(!/font-weight:600;">' \+ styled/.test(mdCompSrc),
	'header bold must not rely on an inline font-weight span (native engine silently drops it)');
assert.ok(/function cellHtml\(cell: MdTableCell, head: boolean\)/.test(mdCompSrc) && /cellHtml\(cell, ri === 0\)/.test(mdCompSrc),
	'cellHtml must take the header flag so only the first row of each column is bold');
assert.ok(/&__tcell--head \{[^}]*background-color: var\(--color-bg-hover\);[^}]*\}/.test(mdCompSrc) && !/__tcell--head \{[^}]*font-weight/.test(mdCompSrc),
	'header cell class must only carry the background color (font-weight on the view is a no-op for rich-text)');
assert.ok(/const cellRichStyle: ComputedRef<string> = computed<string>\(\(\): string => \{\s*return 'font-size:13px;line-height:20px;/.test(mdCompSrc),
	'cell rich-text must use a dedicated inline 13px/20px style (inline richStyle 14px would override the class font-size)');
// 【2026-12-06】cellStyle（text-align）必须留在【格内文字节点】上（UCSS 样式不继承，挂在
// 单元格 view 上对格内 text/rich-text 无效）；列宽（tableColStyle）才属于 view。
assert.ok(/:style="cellTextStyle \+ cellStyle\(cell\)"/.test(mdCompSrc) && /:style="cellRichStyle \+ cellStyle\(cell\)"/.test(mdCompSrc),
	'cell text/rich nodes must bind the dedicated 13px cell style plus text-align (inline richStyle 14px would override the class font-size)');
assert.ok(/const cellRichStyle: ComputedRef<string> = computed<string>\(\(\): string => \{\s*return 'font-size:13px;line-height:20px;/.test(mdCompSrc)
	&& /const cellTextStyle: ComputedRef<string> = cellRichStyle/.test(mdCompSrc),
	'both cell paths must share ONE 13px/20px style source (two same-valued computeds drift and misalign mixed columns)');
assert.ok(/import \{ prepareMdHtml, mdBlockKind, mdCodeInner, mdQuoteInner, splitRichCode, mdTableRows, mdTableWidths, mdTableBodyWidth, mdCellPlain, mdCellText \} from '@\/utils\/markdown-html\.ts'/.test(mdCompSrc),
	'app-md-text must consume the shared table projection helpers (single implementation)');
// 【2026-12-05 用户报障「运行态结束后折叠没内容、只剩线条」· 回归锁】
// 真因（官方文档核实）：rich-text 的 mode 默认值是 "web"（每格一个 web-view），
// 表格单元格是全仓唯一漏写 mode="native" 的 rich-text —— 格内文字渲染不出来，
// 只剩原生 view 画的 1px 边框线。
// 锁①：组件里【每一个】rich-text 都必须带 mode="native"（逐个数，不留漏网）。
const richTextTags = mdCompSrc.match(/<rich-text[\s\S]*?>/g) || [];
assert.ok(richTextTags.length > 0 && richTextTags.every((tag) => /mode="native"/.test(tag)),
	'every rich-text must set mode="native" (default is web/web-view: table cells without it render no text, leaving only border lines)');
// 锁②（codereview 反转）：表格滚动窗【禁止】再绑显式高度，也禁止量高机制复活。
// 官方 scroll-view 文档「App 平台通用注意事项」原文：「如未给 scroll-view 设置高度，
// 那么其高度默认与子内容相同」——不设高度时窗高恰等于表体高度，正是我们要的。
// 上一版显式窗高是【缺陷源】而非修复：估算封顶 420px 裁掉超长表、实测落地前首帧必裁、
// uni.getElementById 是页面级查找而几十条 AI 消息各是一个 app-md-text 实例必撞名、
// 签名只含行数漏「格内文字变长」导致流式涨字不重量继续裁行。
assert.ok(/<scroll-view v-else-if="seg\.kind === 'table'" class="app-md-text__table-scroll" direction="horizontal"\s+:show-scrollbar="false"[^>]*>/.test(mdCompSrc)
	&& !/<scroll-view v-else-if="seg\.kind === 'table'"[^>]*:style=/.test(mdCompSrc),
	'table scroll-view must NOT bind an explicit height style (default height == content height, which is exactly right for a horizontal scroller)');
assert.ok(!/tableScrollStyle|measureTable|tableHeights|tableSig|mdtb-/.test(stripComments(mdCompSrc)),
	'the explicit-height / measure machinery must stay deleted (a fixed or measured window height clips rows: horizontal scroll-view does not scroll vertically)');
// 锁③：纯文本格走原生 text（零 rich-text 实例），含标签格才用 rich-text。
assert.ok(/<text v-if="mdCellPlain\(cell\.html\)" class="app-md-text__tcell-text"/.test(mdCompSrc)
	&& /<rich-text v-else class="app-md-text__tcell-rich"[\s\S]{0,200}mode="native"/.test(mdCompSrc),
	'plain table cells must render as native text and tagged cells as mode="native" rich-text');
// 锁⑤（codereview 缺陷 ②）：表格 rich 格【禁止】挂 :user-select —— 官方属性表写明
// user-select「该属性会使节点显示为 block」。纯文本格是 inline text、rich 格被强制
// block 化，同列两种格盒模型不一致，列宽（由最宽格 stretch 决定）与折行基准会漂移。
{
	const tcellRichTag = (mdCompSrc.match(/<rich-text v-else class="app-md-text__tcell-rich"[\s\S]*?>/) || [''])[0];
	assert.ok(tcellRichTag.length > 0 && !/user-select/.test(tcellRichTag),
		'table rich-text cells must NOT set user-select (it forces the node to display:block, breaking geometry parity with the inline native-text cells in the same column)');
}
// 锁⑥（codereview 缺陷 ③）：两条路径的折行口径必须一致 —— 列宽由该列最宽格决定，
// 折行规则不同会让同列混排时列宽在两套基准间漂移。
assert.ok(/&__tcell-text \{[^}]*word-break: break-all;/.test(mdCompSrc)
	&& /&__tcell-rich \{[^}]*word-break: break-all;/.test(mdCompSrc),
	'both cell paths must share word-break: break-all (column width is set by the widest cell; divergent wrap rules make mixed columns drift)');
// 锁④（codereview 缺陷 4）：两条路径的字阶必须【同源单一定义】——两份同值 computed
// 改一处漏一处就会让同列混排的两种格字阶参差。
assert.ok(/const cellRichStyle: ComputedRef<string> = computed<string>\(\(\): string => \{\s*return 'font-size:13px;line-height:20px;/.test(mdCompSrc)
	&& /const cellTextStyle: ComputedRef<string> = cellRichStyle/.test(mdCompSrc),
	'plain-cell text style must alias cellRichStyle (single source: two same-valued computeds drift and misalign mixed columns)');
assert.ok(/&__tcell-text \{[^}]*font-size: 13px;[^}]*line-height: 20px;/.test(mdCompSrc),
	'native table cell text must carry the 13px/20px step in CSS too (matches cellRichStyle)');
// 纯函数层：纯文本判定 + 实体还原
assert.equal(md.mdCellPlain('飞书'), true, 'a cell without any tag is plain text');
assert.equal(md.mdCellPlain('<strong>x</strong>'), false, 'a cell with tags must NOT be treated as plain text');
assert.equal(md.mdCellPlain('a &lt; b'), true, 'escaped angle brackets are plain text (no bare tag)');
assert.equal(md.mdCellText('a &lt; b &amp; c'), 'a < b & c', 'plain cell text must unescape entities (&amp; last)');
// 【codereview 缺陷 ④】空单元格不得判为纯文本：空 <text></text> 会渲染零内容占位节点
// 并参与 column stretch；解析器恒产出闭合壳（流式未闭合行/缺列补齐都会产出空 td）。
assert.equal(md.mdCellPlain(''), false, 'an empty cell must NOT take the native-text path (zero-content placeholder node would still participate in column stretch)');
assert.ok(/v-else-if="seg\.kind === 'hr'" class="app-md-text__hr"/.test(mdCompSrc),
	'app-md-text must render the hr block as a native view (not rich-text)');
assert.ok(/&__hr \{[^}]*height: 1px;[^}]*margin-top: 7px;[^}]*margin-bottom: 7px;[^}]*background-color: var\(--color-border\);/.test(mdCompSrc),
	'hr native view must be a 1px line in --color-border with 7px/7px (stacks with the 7px segment gap into the PC 14px/14px)');
// 只禁「声明」形态 box-shadow:（<style> 内注释合法出现「禁止 box-shadow」字样）
assert.ok(!/box-shadow\s*:/.test(mdCompSrc.slice(mdCompSrc.indexOf('<style'))), 'md-text styles must never paint a box-shadow (user-final: no shadow on mobile)');
// 【codereview 缺陷 A · 2026-11-28 彻底修复】styleInlineCode 深度配对 + 未闭合兜底：
// 任何输入下 pre 之外不得存在 <code 开标签（引擎对 <code> 画内置灰底，inline style 盖不掉）。
{
	const stripPre = (s) => s.replace(/<pre[\s\S]*?<\/pre>/g, '');
	const noLeak = (src, name) => {
		const out = md.prepareMdHtml(src, false);
		assert.ok(!/<code/.test(stripPre(out)), name + ': no <code open tag may leak outside pre fences');
		assert.ok(!/<span[^>]*>[^<]*<\/p>/.test(out) || !/<span[^>]*>[^<]*<\/p>[^<]*<\/span>/.test(out), name + ': fallback span must not cross a paragraph boundary');
	};
	noLeak('<p><code>a<code>b</code> c</code> d</p>', 'nested code');
	noLeak('<p>x <code>abc</p><p>y</p>', 'unclosed code');
	noLeak('<p>a </code> b</p>', 'orphan close');
	noLeak('<p><code>a</p><pre><code>f</code></pre>', 'code crossing a pre boundary');
	const nested = md.prepareMdHtml('<p><code>a<code>b</code> c</code> d</p>', false);
	assert.ok(/<span[^>]*>a<span[^>]*>b<\/span> c<\/span> d/.test(nested),
		'nested inline code must recurse into well-nested spans (never cross-paired tags)');
	assert.ok(/<code[^>]*>f<\/code>/.test(md.prepareMdHtml('<p><code>a</p><pre><code>f</code></pre>', false)),
		'fence code must keep its <code> tag while the crossing inline code is rewritten');
}
const styledDark = md.prepareMdHtml('<h3>x</h3><blockquote>q</blockquote>', true);
assert.ok(/color:#e8eaed/.test(styledDark), 'dark mode headings must flip to light text');
assert.equal(md.findMdOpenTag('<codex> <code>', 'code', 0), 8, 'tag matcher must not hit prefix collisions like <codex>');
// 流式未闭合 pre：块内 code 仍按块配色（区间延伸到文末；暗色浅字）
const tailStyled = md.prepareMdHtml('<pre><code class="language-js">let x =', true);
assert.ok(/color:#d4d4d4/.test(tailStyled), 'an unclosed streaming pre must still color its code for the dark palette');
// 【2026-11-27 用户报障「代码块没有圆角」】native rich-text 的 pre 不渲染
// border-radius/padding → 围栏/引用必须由原生 view 容器承载几何。
assert.ok(/v-if="seg\.kind === 'code'" class="app-md-text__code"/.test(mdCompSrc)
	&& /v-else-if="seg\.kind === 'quote'" class="app-md-text__quote"/.test(mdCompSrc),
	'fence/quote blocks must render inside native view containers (rich-text drops radius/padding/border)');
const codeStyle = mdCompSrc.match(/&__code \{[\s\S]*?\n\t\t\}/);
// 【2026-11-27 第四轮 · 用户拍板】PC .md-content pre 只有底色+圆角+16/18 内边距，
// 【没有任何 box-shadow】（app.css 逐字核对）。此前移动端自造「代码阴影块」是
// 报障来源，已整体删除——此断言反向钉死：代码容器再引入 box-shadow 直接报错。
assert.ok(codeStyle != null && /border-radius: 10px/.test(codeStyle[0])
	&& /background-color: var\(--color-code-block-bg\)/.test(codeStyle[0])
	&& /padding-top: 16px/.test(codeStyle[0]) && /padding-left: 18px/.test(codeStyle[0])
	&& !/padding: /.test(codeStyle[0]) && /overflow: hidden/.test(codeStyle[0])
	&& !/box-shadow/.test(codeStyle[0]),
	'code container must carry PC-aligned radius/padding/themed bg WITHOUT any box-shadow (PC pre has none)');
assert.ok(!/app-md-text__code--dark/.test(mdCompSrc) && !/code-shadow/.test(mdCompSrc),
	'the fabricated code-shadow modifier/palette references must stay deleted (PC has no code shadow)');
assert.ok(!/^\s*\.theme-dark \.app-md-text[^\n]*\{/m.test(mdCompSrc),
	'no descendant .theme-dark rule blocks may remain in app-md-text (silently dead in vapor mode)');
// 【2026-11-27 用户六轮报障「暗黑模式正文背景有黑色」· 真机像素实测定案】前四轮都在
// 清 HTML 样式管道的底色（pre/inline code/表格/分隔线），第五轮给 rich-text 声明
// transparent——全部无效。真因：native rich-text（vapor C 实现）把正文节点区域刷成
// #121212（Android 深色主题默认 colorBackground），且 background-color: transparent
// 在真机上不生效（第六轮真机截图复测：段落仍 #121212 / 间隙 #17171A）。
// 【用户拍板方案】不再与原生层对抗，暗色页面底直接与原生同色：theme.scss 'bg' 与
// theme.json dark 段都 = #121212，bg-card/bg-hover 等差平移。下方两条锁钉死同值契约。
// rich-text 的 transparent 声明保留（亮色下无害；若某端原生 honoring 它则更干净）。
const richStyleRule = mdCompSrc.match(/&__rich \{[\s\S]*?\n\t\t\}/);
assert.ok(richStyleRule != null && /background-color: transparent/.test(richStyleRule[0]),
	'rich-text must declare background-color: transparent (kept from round 5; harmless, and the real fix is the #121212 dark bg below)');
// 透明声明的反面锁：rich-text 规则里禁止出现任何具体色值/主题变量当底色
// （必须透出所在容器，否则产物弹层/卡片里又会色块突兀）。
assert.ok(richStyleRule != null && !/background-color:\s*(var\(|#|rgba?\()/.test(richStyleRule[0]),
	'rich-text background must stay transparent only — never pin a concrete/theme color (it must reveal whatever container it sits in)');
assert.ok(/&__code-text \{[\s\S]*?line-height: 20px/.test(mdCompSrc)
	&& /&__code-text \{[\s\S]*?color: var\(--color-code-block-text\)/.test(mdCompSrc),
	'code text must be a native text node with explicit line-height and themed text color');
// 【第四轮真因之二】列表项内/引用内围栏代码此前整块走 rich-text（只有「恰以 <pre>
// 开头」才进原生容器）→ 亮色下直角无底色。混合块必须按 <pre> 边界拆子段。
assert.ok(/v-else-if="seg\.html\.indexOf\('<pre'\) >= 0"/.test(mdCompSrc)
	&& /in splitParts\(seg\.html\)/.test(mdCompSrc),
	'mixed blocks (fences inside lists/quotes) must split by <pre> and route code parts to the native container');
const mixedParts = md.splitRichCode('<ul><li>intro<pre><code>let x = 1</code></pre>tail</li></ul>');
assert.ok(mixedParts.length === 3 && mixedParts[0].kind === 'rich' && mixedParts[1].kind === 'code'
	&& mixedParts[1].inner === 'let x = 1' && mixedParts[2].kind === 'rich',
	'splitRichCode must carve the fence out of a list item (rich/code/rich)');
const openParts = md.splitRichCode('<p>a</p><pre><code>let x =');
assert.ok(openParts.length === 2 && openParts[1].kind === 'code' && openParts[1].inner === 'let x =',
	'an unclosed streaming fence inside a mixed block must extend to the end');
assert.equal(md.splitRichCode('<p>plain</p>').length, 1, 'no-fence html stays a single rich part');
// 【codereview 回归锁 · 嵌套围栏丢项】rich 子段必须自平衡（悬空 ul/li 补闭合），
// code 之后的 rich 子段按原栈重开容器（列表缩进保持）——旧线性切分把
// '<ul><li>intro' 悬空丢给 rich-text，不成对标签渲染异常/丢内容。
assert.equal(mixedParts[0].html, '<ul><li>intro</li></ul>',
	'the rich part before a nested fence must close the dangling containers (self-balanced HTML)');
assert.equal(mixedParts[2].html, '<ul><li>tail</li></ul>',
	'the rich part after a nested fence must reopen the containers then keep the original closings');
const twoFences = md.splitRichCode('<ul><li>a<pre><code>x</code></pre>b<pre><code>y</code></pre>c</li></ul>');
assert.equal(twoFences.length, 5, 'two fences inside one item split into rich/code/rich/code/rich');
assert.equal(twoFences[2].html, '<ul><li>b</li></ul>', 'the middle rich part must be self-balanced too');
assert.equal(twoFences[4].html, '<ul><li>c</li></ul>', 'the tail rich part must be self-balanced too');
const quoteFence = md.splitRichCode('<blockquote><p>q</p><pre><code>z</code></pre><p>r</p></blockquote>');
assert.equal(quoteFence[0].html, '<blockquote><p>q</p></blockquote>', 'quote containers must balance around fences');
assert.equal(quoteFence[2].html, '<blockquote><p>r</p></blockquote>', 'quote reopen must preserve the trailing content');
// 流式未闭栏在列表项内：尾部不得渲染「只有开标签」的空列表壳（幽灵 bullet）
const nestOpen = md.splitRichCode('<ul><li>a<pre><code>x');
assert.equal(nestOpen.length, 2, 'an unclosed nested fence must not emit an empty reopen shell');
assert.equal(nestOpen[0].html, '<ul><li>a</li></ul>', 'the balanced rich part precedes the streaming fence');
// 色板成对：code-block-bg / code-block-text / bg-code / git-* 必须 light/dark 各一份
const themeScss = fs.readFileSync(path.join(__dirname, '..', 'styles', 'theme.scss'), 'utf8');
['code-block-bg', 'code-block-text', 'bg-code', 'git-add-bg', 'git-add-text', 'git-del-bg', 'git-del-text', 'git-hunk-text'].forEach((k) => {
	const hits = (themeScss.match(new RegExp("'" + k + "':", 'g')) || []).length;
	assert.equal(hits, 2, 'palette key ' + k + ' must exist in both light and dark tables (found ' + hits + ')');
});
assert.ok(!/'code-shadow':/.test(themeScss), 'the fabricated code-shadow palette key must stay deleted');
// 【第六轮定案锁 · 暗色底 = 原生 rich-text 同色】native rich-text 在暗色下强制刷
// #121212 且不认 transparent，正文段落必然是 #121212 色块——唯一稳定的消解方式是让
// 页面底与它同色（用户拍板「全色阶平移」）。锁三层：
//   1) theme.scss dark 'bg' === #121212；2) theme.json dark 四项 === 同值；
//   3) 色阶关系保持 bg < bg-card < bg-hover（卡片/悬浮仍能从页面底里浮出来）。
const darkBgMatch = themeScss.match(/'bg': (#[0-9a-fA-F]{6}),[\s\S]*?'bg-card': (#[0-9a-fA-F]{6}),[\s\S]*?'bg-hover': (#[0-9a-fA-F]{6}),/g);
assert.ok(darkBgMatch != null && darkBgMatch.length === 2, 'theme.scss must define bg/bg-card/bg-hover in both light and dark tables');
const darkBgTriple = darkBgMatch[1];
assert.ok(/'bg': #121212/.test(darkBgTriple) && /'bg-card': #17171a/.test(darkBgTriple) && /'bg-hover': #1e1e20/.test(darkBgTriple),
	'dark bg palette must stay pinned to the native rich-text color #121212 (bg), with bg-card #17171a and bg-hover #1e1e20 (user-approved full palette shift)');
const themeJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'theme.json'), 'utf8'));
['bgColor', 'bgColorBottom', 'bgColorTop', 'navBgColor'].forEach((k) => {
	assert.equal(themeJson.dark[k], '#121212', 'theme.json dark.' + k + ' must equal theme.scss dark bg #121212 (otherwise the page/nav flashes a different dark than the body)');
});
assert.ok(/'code-block-bg': #f6f6f7/.test(themeScss) && /'code-block-bg': #0f0f11/.test(themeScss)
	&& /'code-block-text': #24292e/.test(themeScss) && /'code-block-text': #d4d4d4/.test(themeScss),
	'code palette must equal the PC --bg-code-block/--text-code values in both themes');
assert.ok(/'bg-code': #f4f4f5/.test(themeScss) && /'git-add-text': #22863a/.test(themeScss)
	&& /'git-del-text': #cb2431/.test(themeScss) && /'git-add-text': #56d364/.test(themeScss),
	'tool-detail palette must equal the PC --bg-code/--git-line-* values in both themes');
assert.ok(/&__quote-bar \{[\s\S]*?width: 3px/.test(mdCompSrc),
	'quote left bar must be a real 3px view (rich-text border-left does not render)');
assert.ok(/import \{ prepareMdHtml, mdBlockKind, mdCodeInner, mdQuoteInner, splitRichCode, mdTableRows, mdTableWidths, mdTableBodyWidth, mdCellPlain, mdCellText \} from '@\/utils\/markdown-html\.ts'/.test(mdCompSrc),
	'app-md-text must consume the shared block-kind/shell-strip/split helpers (single implementation)');

// 自研解析器：strip UTS 类型注解后直接执行（编写约束保证 TS/JS 双兼容子集）
const mdParseSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'markdown-parse.uts'), 'utf8');
// 类型剥离只作用于非注释代码：注释里有 `code`/https:// 等字样，
// 全局 /:\s*string/ 一类正则会误伤注释文本把源码撕坏。逐行判断，注释行原样保留。
const mdParseJs = mdParseSrc
	.replace(/export type MdBlock = \{[\s\S]*?\n\}/, '')
	.replace(/type MdListMark = \{[\s\S]*?\n\}/, '')
	.split('\n')
	.map((line) => {
		const t = line.trim();
		if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return line;
		return line
			.replace(/export /g, '')
			.replace(/:\s*MdBlock\[\]/g, '').replace(/:\s*MdBlock\b/g, '')
			.replace(/:\s*MdListMark\b/g, '')
			.replace(/:\s*string\[\]\[\]/g, '').replace(/:\s*string\[\]/g, '')
			.replace(/:\s*number\[\]/g, '')
			.replace(/:\s*string\b/g, '').replace(/:\s*number\b/g, '').replace(/:\s*boolean\b/g, '')
			.replace(/\bas MdBlock\b/g, '').replace(/\bas MdListMark\b/g, '');
	})
	.join('\n');
const mp = new Function(mdParseJs + '\nreturn { parseMarkdownBlocks };')();
// 块级：标题/加粗/行内 code/围栏
const doc = mp.parseMarkdownBlocks('# 标题\n\n这是 **加粗** 与 `inline`\n\n```ts\nconst a = 1\n```', true);
assert.ok(doc.length === 3, 'three blocks expected (heading/paragraph/fence), got ' + doc.length);
assert.ok(/^<h1>标题<\/h1>$/.test(doc[0].html), 'ATX heading must render as h1');
assert.ok(/<strong>加粗<\/strong>/.test(doc[1].html) && /<code>inline<\/code>/.test(doc[1].html),
	'bold and inline code must render inside paragraphs');
assert.ok(/<pre><code class="language-ts">const a = 1<\/code><\/pre>/.test(doc[2].html),
	'fenced code must keep the language class and escape-free body');
// 端到端（解析器 → 载体分类 → 剥壳）：围栏走原生容器且代码文本逐字保真
assert.equal(md.mdBlockKind(doc[2].html), 'code', 'parser fence output must classify as native code container');
assert.equal(md.mdCodeInner(doc[2].html), 'const a = 1', 'parser fence output must strip to the exact code text');
const e2eEsc = mp.parseMarkdownBlocks('```\nif (a < b && c > d) { x = "s" }\n```', true)[0].html;
assert.equal(md.mdCodeInner(e2eEsc), 'if (a < b && c > d) { x = "s" }',
	'escaped code literals must round-trip through the shell-strip exactly (no double-decode)');
const e2eStream = mp.parseMarkdownBlocks('```ts\nlet x =', false)[0];
assert.equal(md.mdBlockKind(e2eStream.html), 'code', 'streaming unclosed fence must still take the native container');
assert.equal(md.mdCodeInner(e2eStream.html), 'let x =', 'streaming unclosed fence body must strip cleanly');
// 列表（含嵌套）/引用/表格/分隔线/setext
const doc2 = mp.parseMarkdownBlocks('- a\n- b\n  - b1\n\n> 引用 **重点**\n\n| A | B |\n| --- | :-: |\n| 1 | 2 |\n\n---\n\nSetext\n===', true);
assert.ok(/<ul><li>a<\/li><li>b<ul><li>b1<\/li><\/ul><\/li><\/ul>/.test(doc2[0].html),
	'nested unordered lists must render as nested ul/li');
assert.ok(/<blockquote><p>引用 <strong>重点<\/strong><\/p><\/blockquote>/.test(doc2[1].html),
	'blockquotes must wrap parsed inner blocks');
assert.ok(/<table><thead><tr><th>A<\/th><th style="text-align:center;">B<\/th><\/tr><\/thead><tbody><tr><td>1<\/td><td style="text-align:center;">2<\/td><\/tr><\/tbody><\/table>/.test(doc2[2].html),
	'pipe tables must render with alignment styles');
assert.ok(doc2[3].html === '<hr/>', 'thematic break must render as hr');
assert.ok(doc2[4].html === '<h1>Setext</h1>', 'setext underline must render as heading');
// 有序列表 start / 删除线 / 链接与自动链接 / 图片 / 转义 / 注入防护
const doc3 = mp.parseMarkdownBlocks('3. three\n4. four\n\n~~gone~~ [官网](https://x.dev) https://auto.dev/x\n\n![图](https://x.dev/a.png) \\*literal\\* <b>raw</b> [bad](javascript:alert(1))', true);
assert.ok(/<ol start="3"><li>three<\/li><li>four<\/li><\/ol>/.test(doc3[0].html), 'ordered lists must keep the start number');
assert.ok(/<del>gone<\/del>/.test(doc3[1].html) && /<a href="https:\/\/x\.dev">官网<\/a>/.test(doc3[1].html)
	&& /<a href="https:\/\/auto\.dev\/x">https:\/\/auto\.dev\/x<\/a>/.test(doc3[1].html),
	'strikethrough, explicit links and bare autolinks must render');
assert.ok(/<img src="https:\/\/x\.dev\/a\.png" alt="图"\/>/.test(doc3[2].html), 'images must render as img tags');
assert.ok(/\*literal\*/.test(doc3[2].html) && /&lt;b&gt;raw&lt;\/b&gt;/.test(doc3[2].html),
	'backslash escapes and raw HTML must be escaped (no injection)');
assert.ok(!/javascript:/.test(doc3[2].html) && / bad<\/p>/.test(doc3[2].html),
	'javascript: links must degrade to plain label text');
// snake_case 不被下划线斜体误伤；词内 * 同理
const doc4 = mp.parseMarkdownBlocks('snake_case_name 与 *em* 和 _em_', true);
assert.ok(/snake_case_name/.test(doc4[0].html) && /<em>em<\/em>/.test(doc4[0].html),
	'intra-word underscores must stay literal while real emphasis renders');
// 流式：未闭合围栏成尾块（stable=false）；收口后 stable=true；稳定块跨帧不变
const stream1 = mp.parseMarkdownBlocks('# t\n\n```js\nlet x =', false);
assert.ok(stream1.length === 2 && stream1[0].stable === true && stream1[1].stable === false,
	'streaming: closed blocks stay stable, the open fence is the unstable tail');
assert.ok(/<pre><code class="language-js">let x =<\/code><\/pre>/.test(stream1[1].html),
	'an unclosed streaming fence must still render as a code block');
const stream2 = mp.parseMarkdownBlocks('# t\n\n```js\nlet x = 1\n```\n\n后续', false);
assert.ok(stream2[0].html === stream1[0].html && stream2[1].stable === true
	&& stream2[1].html === '<pre><code class="language-js">let x = 1</code></pre>',
	'once the fence closes it becomes a stable block with a fixed index');
const stream3 = mp.parseMarkdownBlocks('# t\n\n```js\nlet x = 1\n```\n\n后续', true);
assert.ok(stream3.every((b) => b.stable === true), 'complete=true must mark every block stable');
// 空文本/纯空白 → 空数组（组件回退纯文本分支）
assert.equal(mp.parseMarkdownBlocks('', true).length, 0, 'empty text must produce no blocks');
assert.equal(mp.parseMarkdownBlocks('  \n\n', false).length, 0, 'blank text must produce no blocks');
// CRLF 归一
assert.ok(/<p>a b<\/p>|<p>a<br\/>b<\/p>/.test(mp.parseMarkdownBlocks('a\r\nb', true)[0].html),
	'CRLF must normalize to LF before parsing');
// ---- code review 修复回归（2026-11 二轮评审，全部实证复现后修复）----
// a) 图片协议校验：javascript: 图片必须降级为 alt 文本（曾是注入口子）
assert.ok(mp.parseMarkdownBlocks('![x](javascript:alert(1))', true)[0].html === '<p>x</p>',
	'javascript: image sources must degrade to alt text (was an injection hole)');
// b) 自动链接 scheme 白名单：javascript://、data:// 伪装 scheme 不得成链
const schemeDoc = mp.parseMarkdownBlocks('<javascript://x> <data://x> <https://ok.dev>', true)[0].html;
assert.ok(!/href="javascript/.test(schemeDoc) && !/href="data/.test(schemeDoc) && /href="https:\/\/ok\.dev"/.test(schemeDoc),
	'autolinks must enforce a scheme allowlist (javascript:// masquerade must stay literal)');
// c) 中文 autolink 边界（PC gourdAutoLinkExtension 同款）：URL 不得吞掉紧随的汉字/全角标点
const cnDoc = mp.parseMarkdownBlocks('详见 https://x.dev/a，后续中文说明', true)[0].html;
assert.ok(/href="https:\/\/x\.dev\/a"/.test(cnDoc) && /，后续中文说明/.test(cnDoc) && !/href="[^"]*[\u4e00-\u9fff]/.test(cnDoc),
	'autolink must stop at CJK chars/punctuation (RFC3986 ASCII only, PC parity)');
// d) 强调闭标记前邻空白不合格：宁可不渲染也不吞错内容
const emDoc = mp.parseMarkdownBlocks('~~a ~~b~~', true)[0].html;
assert.ok(/~~a <del>b<\/del>/.test(emDoc), 'a closer preceded by whitespace must not capture earlier content');
// e) em 扫描跳过双标记：**x **y** 不得把第二个 opener 的一半错配成 em 闭标记
const dblDoc = mp.parseMarkdownBlocks('**x **y**', true)[0].html;
assert.ok(!/<em>/.test(dblDoc), 'italic scan must skip double-marker runs (no opener/closer mismatch)');
// f) 引用嵌套封顶：200 层 ">" 不得递归爆栈，超限按字面文本保真
let deepQuote = '';
for (let d = 0; d < 200; d++) deepQuote += '>';
const deepDoc = mp.parseMarkdownBlocks(deepQuote + ' x', true);
assert.ok(deepDoc.length === 1 && /^<p>&gt;/.test(deepDoc[0].html),
	'quote nesting must be capped (200-level ">" must not blow the recursion stack)');
assert.ok(/<blockquote><blockquote><p>/.test(mp.parseMarkdownBlocks('> > deep', true)[0].html),
	'shallow nested quotes must still render');
// g) 列表消费终点单一来源：mdListEnd 双实现必须已删除（漂移风险）
assert.ok(!/function mdListEnd/.test(mdParseSrc) && /endOut\.push\(i\)/.test(mdParseSrc),
	'list consumption endpoint must come from mdParseList itself (dual boundary logic removed)');
// h) 列表边界回归：嵌套/松列表/懒惰续行经 endOut 推进后行为不变
const listDoc = mp.parseMarkdownBlocks('- a\n- b\n  - b1\n\n- c\n\n尾段', true);
assert.ok(listDoc.length === 2
	&& /<ul><li><p>a<\/p><\/li><li><p>b<\/p><ul><li>b1<\/li><\/ul><\/li><li><p>c<\/p><\/li><\/ul>/.test(listDoc[0].html)
	&& listDoc[1].html === '<p>尾段</p>',
	'list blocks must consume exactly their own lines via endOut (loose list wraps items in <p>)');
const tightDoc = mp.parseMarkdownBlocks('- a\n- b\n  - b1\n\n尾段', true);
assert.ok(tightDoc.length === 2 && /<ul><li>a<\/li><li>b<ul><li>b1<\/li><\/ul><\/li><\/ul>/.test(tightDoc[0].html),
	'tight lists keep inline heads via endOut advancement');
// i) HTML 注释行不渲染（2026-11 用户报障「框里裸露 稳定块渲染缓存 注释文本」）：
//    完整注释（含跨行）整段剥离；围栏代码里的 <!-- 字面量保真；
//    流式未闭合注释暂可见（转义），闭合帧到达即消失；段落不得懒惰吸收注释行。
const cmDoc = mp.parseMarkdownBlocks('<!-- 稳定块渲染缓存 -->\n\n正文 **重点**', true);
assert.ok(cmDoc.length === 1 && cmDoc[0].html === '<p>正文 <strong>重点</strong></p>',
	'complete HTML comment lines must be stripped (never escaped into visible text)');
const cmMulti = mp.parseMarkdownBlocks('<!-- 稳定块渲染缓存\n跨行注释 -->\n尾巴', true);
assert.ok(cmMulti.length === 1 && cmMulti[0].html === '<p>尾巴</p>',
	'multi-line comments must be consumed as one unit');
const cmFence = mp.parseMarkdownBlocks('```html\n<!-- 示例注释 -->\n<div>x</div>\n```', true);
assert.ok(/&lt;!-- 示例注释 --&gt;/.test(cmFence[0].html),
	'comment literals inside code fences must stay verbatim (escaped, visible)');
const cmStream = mp.parseMarkdownBlocks('正文\n\n<!-- 未闭合注释', false);
assert.ok(cmStream.some((b) => b.html.indexOf('&lt;!--') >= 0),
	'an unclosed streaming comment stays visible (escaped) until its closer arrives');
const cmPara = mp.parseMarkdownBlocks('第一段\n<!-- 注释 -->\n第二段', true);
assert.ok(cmPara.length === 2 && cmPara[0].html === '<p>第一段</p>' && cmPara[1].html === '<p>第二段</p>',
	'paragraph lazy continuation must not absorb comment lines');
// i2) 【评审修复】注释闭合后的行尾内容不得随注释一起被吞（正文缺字比重复渲染更严重）
const cmTail = mp.parseMarkdownBlocks('<!-- c -->尾巴', true);
assert.ok(cmTail.length === 1 && cmTail[0].html === '<p>尾巴</p>',
	'text after the comment closer on the same line must survive (single-line)');
const cmTailMulti = mp.parseMarkdownBlocks('<!-- a\nb -->尾巴\n\n下一段', true);
assert.ok(cmTailMulti.length === 2 && cmTailMulti[0].html === '<p>尾巴</p>' && cmTailMulti[1].html === '<p>下一段</p>',
	'text after the closer on the closing line must survive (multi-line)');
// 无空行时尾巴与后续行按 CommonMark 段落懒惰续行合并（不丢字即可）
const cmTailLazy = mp.parseMarkdownBlocks('<!-- a\nb -->尾巴\n下一段', true);
assert.ok(cmTailLazy.length === 1 && /尾巴/.test(cmTailLazy[0].html) && /下一段/.test(cmTailLazy[0].html),
	'lazy continuation after the rewritten tail must keep both lines');
// 行尾是列表标记时按列表消费（改写后的行重新走块分派，不是只能落段落）
const cmTailList = mp.parseMarkdownBlocks('<!-- c -->- 项目', true);
assert.ok(cmTailList.length === 1 && /^<ul><li>项目<\/li><\/ul>$/.test(cmTailList[0].html),
	'the rewritten tail line must re-enter block dispatch (list marker honored)');

// 12-e1b) PC createStreamMd 借鉴（2026-11 用户拍板：稳定块缓存 + 合帧节流）
const convSrcEarly = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
// 稳定块样式缓存：三重命中校验（序号+语义HTML+主题），收口帧全量重算纠偏
assert.ok(/stableCache/.test(mdComp) && /hit!\.src === b\.html && hit!\.dark === isDark\.value/.test(mdComp),
	'stable block styling must be cached with src+dark validation (PC createStreamMd parity)');
assert.ok(/if \(props\.complete && !lastComplete\) stableCache = \[\]/.test(mdComp),
	'the settle frame must rebuild all blocks (PC finish() full re-render parity)');
// 合帧节流：delta 逐帧累积、可见写入 120ms 合并；首段立即上屏；终态/边界强制落账
assert.ok(/const TEXT_FLUSH_MS = 120/.test(convSrcEarly) && /function bufferFinalText/.test(convSrcEarly)
	&& /bufferFinalText\(conv\.id, msg, delta, block!\)/.test(convSrcEarly),
	'final-text deltas must be coalesced (~120ms) instead of per-frame view writes');
assert.ok(/const first: boolean = block\.body\.length === 0 && buf!\.pending\.length === 0/.test(convSrcEarly),
	'the first delta must paint immediately (no first-token latency from throttling)');
assert.ok(/if \(kind !== 'text'\) flushTextBuf\(sessionId\)/.test(convSrcEarly),
	'any non-text frame must flush pending text first (tool cards never precede a truncated body)');
assert.ok(/function discardPartialAttempt[\s\S]{0,300}dropTextBuf\(conv\.id\)/.test(convSrcEarly),
	'retry discard must drop (not flush) the failed attempt buffer');
assert.ok(/function resetTurnState[\s\S]{0,260}dropTextBuf\(id\)/.test(convSrcEarly),
	'turn reset must invalidate the coalescing buffer');
assert.ok(/function finishProcessingTail[\s\S]{0,300}flushTextBuf\(conv\.id\)/.test(convSrcEarly)
	&& /textBufs\.forEach\(\(buf: TextBuf, id: string\): void => \{\s*if \(buf\.msg === msg\) flushTextBuf\(id\)/.test(convSrcEarly),
	'settle paths (finishProcessingTail/compactTurn) must flush before reading msg.text');
assert.ok(/buf!\.msg = msg/.test(convSrcEarly) && /const msg: ChatMessage \| null = buf\.msg != null \? buf\.msg : lastAiMessage\(conv\)/.test(convSrcEarly),
	'flush must target the pinned message (never leak deltas into a newer bubble)');
assert.ok(/dropTextBuf\(id\)[\s\S]{0,80}offFrame\(id\)|offFrame\(id\)[\s\S]{0,80}dropTextBuf\(id\)/.test(convSrcEarly)
	&& /textBufs\.forEach\(\(_buf: TextBuf, id: string\): void => \{ dropTextBuf\(id\) \}\)/.test(convSrcEarly),
	'conversation removal and device switch must clear coalescing timers');

// 12-e2) 思考/工具【卡体】默认折叠（2026-11 用户拍板 + 澄清）：行 body 点击才展开；
// 批次盖子运行中必须默认【展开】（PC createHeader data-batch-open='true' 同款），
// closeBatch 收口后才折叠——「默认收起」曾被错误实现成开盖即折叠，
// 用户实机报障「正在执行的收起来了」，此处钉死两个方向防再回退。
const convSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
assert.ok(/head\.batchCollapsed = false/.test(convSrc),
	'running batches must be born EXPANDED (PC parity; collapse-on-birth hid the live process)');
assert.ok(/head\.batchCollapsed = true/.test(convSrc),
	'closeBatch must collapse the batch when the run settles');
assert.ok(/rowOpen: false/.test(convSrc), 'process rows must default to collapsed bodies');
assert.ok(/v-if="item\.kind !== 'text' && item\.rowOpen && item\.body\.length > 0"/.test(bubble) && /function onToggleRow\(item: ChatBlock\)/.test(bubble),
	'row bodies must render only when rowOpen (and never for text segments) and toggle via the row head tap');
assert.ok(!/v-if="item\.body\.length > 0" class="app-chat-bubble__row-body"/.test(bubble),
	'the always-expanded row body must not regress');
// 12-e3) 正文按帧时序分段（2026-11 用户报障「产物卡片跑到正文上面 + 过程框裸露 markdown 原文」）：
// ① text 帧落成独立 'text' 段块（位置=帧时序），过程帧收口当前段（closeTextSegment），
//    收口时最后一段提升为 msg.text（promoteLastTextSegment）——绝不把全部正文攒进
//    msg.text 再把过程区整体渲染在正文上方（旧实现 = 卡片上移真因）；
// ② 'text' 段块必须走 app-md-text markdown 渲染（与最终正文同管道），不得纯文本 dump。
assert.ok(/function closeTextSegment\(conv: Conversation\)/.test(convSrc)
	&& /function promoteLastTextSegment\(conv: Conversation, msg: ChatMessage\)/.test(convSrc)
	&& /if \(processKind\) \{[\s\S]{0,200}closeTextSegment\(conv\)/.test(convSrc),
	'text must segment by frame order: process frames close the active segment, settle promotes the last one to msg.text');
assert.ok(/state\.textKey/.test(convSrc) && !/state\.textBoundary/.test(convSrc),
	'the old whole-body-to-process migration (textBoundary) must be gone');
// 【⑳ Qoder 层级】渲染路径扩为三条：限高滚动窗 / 平铺批次 group（带引导线+缩进）/
// 常驻行平铺——每条都必须走 markdown 管道，计数钉死为 3。
assert.ok((bubble.match(/v-if="item\.kind === 'text' && item\.body\.length > 0" class="app-chat-bubble__process-md"/g) || []).length === 3,
	'all three render paths (windowed + batched-flat group + resident-flat) must render process text segments via markdown (app-md-text), never raw-text dump');
assert.ok((bubble.match(/<app-md-text :text="item\.body"/g) || []).length === 3,
	'process text segments must use the same markdown pipeline as the final body');
// 12-e4) 【评审修复】收口提升按「可见内容」判定：纯 HTML 注释段（渲染态为空）
// 不得被提升为 msg.text——否则气泡只剩「已完成」，真回答被 Compact 藏进过程区
assert.ok(/function hasVisibleContent\(body: string\): boolean/.test(convSrc)
	&& /item\.kind === 'text' && hasVisibleContent\(item\.body\)/.test(convSrc)
	&& /if \(hasVisibleContent\(block!\.body\)\) state\.texts \+= 1/.test(convSrc),
	'promotion/counting must skip comment-only text segments (visible-content check)');
// 12-e5) 【评审修复】'text' 过程正文段恒渲染（不随 rowOpen 折叠）：
// 滚动窗高度估算与内容签名都必须始终计入其 body，否则长正文段误走平铺撑爆气泡。
// 【2026-12-13 code review 修正】正文段在 memberWrapClass 里【豁免成员缩进】，
// 估算必须用气泡全宽 bubbleAvailWidth()，不能减成员缩进（否则折行数多估一档）。
assert.ok(/if \(item\.kind === 'text'\) \{[\s\S]{0,260}wrapLines\(Math\.min\(item\.body\.length, 2400\), bubbleAvailWidth\(\)\) \* 22/.test(bubble)
	&& /if \(item\.rowOpen \|\| item\.kind === 'text'\) w \+= Math\.min\(item\.body\.length, 2400\)/.test(bubble),
	'always-rendered text segments must count toward window height estimate and follow signature');
// 12-e6) 【2026-12-13 code review 回归锁】交互卡同样豁免成员缩进，估算必须走气泡全宽；
// 只有【套了 __member】的成员行才减成员缩进。三处宽度口径不得再混用。
assert.ok(/function interactHeight\(item: ChatBlock\): number \{\s*\n\s*const w: number = bubbleAvailWidth\(\)/.test(bubble),
	'interact cards are exempt from the member indent, so their height estimate must use the full bubble width');
assert.ok(/function detailAvailWidth\(\): number \{\s*\n\s*return Math\.max\(120, bubbleAvailWidth\(\) - 16\)/.test(bubble),
	'detailAvailWidth must subtract the member indent from the shared bubble width (single source of truth)');

// 12-f) 包体瘦身：无引用的重型模块必须不存在；manifest 锁定 arm64
// uni-ai-md（10.8MB 原生 so/har）已随自研解析器落地整体移除：标准基座不生效 + iOS 无实现
for (const dead of ['uni-ai-x', 'uni-highlight', 'uni-cmark', 'uni-icons', 'uni-popup', 'uni-transition', 'uni-upgrade-center-app', 'uts-openSchema', 'uts-progressNotification', 'uni-scss', 'uni-ai-md']) {
	assert.ok(!fs.existsSync(path.join(__dirname, '..', 'uni_modules', dead)),
		'unreferenced module ' + dead + ' must stay deleted (it inflated the APK)');
}
assert.ok(Array.isArray(androidNode.distribute.abiFilters) && androidNode.distribute.abiFilters.includes('arm64-v8a')
	&& androidNode.distribute.abiFilters.length === 1,
	'Android packaging must pin arm64-v8a only (32-bit runtime was dead weight)');
console.log('PASS  msg-display: per-run changes card (no manifest dump), real v1.1 inline attachments (picker->base64->input), markdown body via in-house pure-UTS parser + styled rich-text (all platforms, plain-text fallback), default-collapsed thinking/tool rows, 29.4MB dead modules purged + arm64-only ABI');

/* ---------------- 13) 批次限高滚动窗（2026-11 用户拍板：运行中/历史展开限高 ≈8 行内部滚动） ----------------
   PC app-turn-display.js WINDOW_MAX_PX=232 同款语义。UCSS 无 overflow:scroll，
   必须真 scroll-view；以下钉死链路四要素，防「改了但看起来没改」回归。 */
// 13-a) 分段渲染：批次盖子 + 成员成段，windowed 段进 scroll-view
assert.ok(/type BubbleSegment = \{/.test(bubble) && /const segments: ComputedRef<BubbleSegment\[\]>/.test(bubble),
	'the bubble must group blocks into batch segments (head + members)');
// 【⑳ Qoder 层级】scroll-view 外包 group 容器画引导线，v-if 移到 group 上且
// 要求有真实成员（空批次不建窗不画线）；scroll-view 本体只保留 id/class/高度绑定。
assert.ok(/v-if="seg\.windowed && seg\.members\.length > 0" class="app-chat-bubble__group"/.test(bubble)
	&& /<scroll-view :id="'tbwin-' \+ seg\.key" class="app-chat-bubble__batch-window"/.test(bubble),
	'windowed segments must render inside a real scroll-view (UCSS has no overflow:scroll), wrapped by the guide-line group');
// 【2026-11 实机报障「已处理与正在执行中之间一大段空白」】uni-app x 纵向 scroll-view
// 无确定高度时按默认高度布局，max-height 只裁内容不定容器 → 成员少时容器留白。
// 必须显式给高：windowStyle = min(内容估算+2, WINDOW_MAX_PX=232)，且 CSS 不得再依赖 max-height。
assert.ok(/const WINDOW_MAX_PX = 232/.test(bubble)
	&& /function windowStyle\(seg: BubbleSegment\): string/.test(bubble)
	&& /Math\.min\(est, WINDOW_MAX_PX\)/.test(bubble)
	&& /:style="windowStyle\(seg\)"/.test(bubble),
	'the batch window must carry an explicit content-fitted height capped at 232px (PC WINDOW_MAX_PX parity)');
// 【2026-11-27 用户报障「展开后大片空白」回归锁】估算必须与真实渲染几何同源：
// ① 展开卡体走 toolDetailHeight（同一投影行集折算，不再「每40字符一行」拍脑袋）；
// ② 内容层 tbcont- 实测真实高度，windowStyle 取 min(实测, 估算, 232) 收紧——
//    估算虚高绝不落屏成空白；③ 旧的脱节估算不得回潮。
assert.ok(/import \{ toolDetailHeight \} from '@\/utils\/tool-detail'/.test(bubble)
	&& /h \+= toolDetailHeight\(item\.bareTool, item\.body, item\.diffRaw, item\.oldRaw, item\.newRaw,/.test(bubble),
	'expanded card height must be estimated from the SAME projection the detail component renders (toolDetailHeight)');
assert.ok(/Math\.ceil\(bodyLen \/ 40\)/.test(bubble) === false,
	'the old body-length/40 heuristic (detached from real render geometry, caused the big blank gap) must stay deleted');
assert.ok(/:id="'tbcont-' \+ seg\.key"/.test(bubble)
	&& /function measureContent\(key: string\): void/.test(bubble)
	&& /measured! \+ 2 < est\) est = measured! \+ 2/.test(bubble),
	'the window content layer must be measured (tbcont-) and shrink the explicit height when the estimate overshoots');
assert.ok(/measureContent\(seg\.key\)/.test(bubble) && /winContentHeights\.value\.delete\(key\)/.test(bubble),
	'content measurement must run in the follow-watch and be cleared on batch collapse (no stale heights)');
// 【2026-12-14 用户报障「卡片显示一半」回归锁 · estHeight 落段缓存必须保持删除】
// 旧缓存三宗罪：① windowStyle 读到的可能是旧成员集的旧估算；② watch(windowSig) 重测时
// 段对象未变 windowStyle 不重跑，显式窗高停在旧值 → 卡内容长高被旧窗高裁成半张；
// ③ 折叠不清缓存，残留估算跨折叠复用。估算必须在 windowStyle / winHeightOf 内
// 按当前 members 实时求和（无缓存可污染），实测表 winContentHeights 仍允许存在（min 收紧）。
assert.ok(!/estHeight: number/.test(bubble) && !/seg\.estHeight/.test(bubble) && !/estHeight: 0 \}/.test(bubble),
	'the per-segment estHeight cache must stay deleted: a stale estimate frozen into a segment is the half-cut card (windowStyle must estimate from the CURRENT members every render)');
assert.ok(/function windowStyle\(seg: BubbleSegment\): string \{\s*\n\s*let est: number = 2\s*\n\s*seg\.members\.forEach\(\(item: ChatBlock\): void => \{ est \+= memberHeight\(item\) \}\)/.test(bubble),
	'windowStyle must re-sum memberHeight over the current members on every call (no cached estimate)');
assert.ok(/function winHeightOf\(key: string\): number/.test(bubble)
	&& /seg\.members\.forEach\(\(item: ChatBlock\): void => \{ est \+= memberHeight\(item\) \}\)/.test(bubble),
	'winHeightOf (scroll gap fallback) must use the same live estimate, not a cached segment field');
assert.ok(!/max-height: 232px/.test(bubble),
	'max-height alone leaves the scroll-view at its default height (the big blank gap between batch headers)');
// 【2026-12-14 code review 补洞回归锁 · 交互卡估算低估裁卡】两条独立的「显示一半」路径：
// ① 交互卡估算与渲染几何脱节（hitl 缺头部 mb8、问答记录整支漏估按单行算）→ 估算恒低于
//    实际渲染高 → 窗高按估算给就裁卡。resolvedItems 分支必须存在（问答记录不再落
//    resolvedText 单行分支），且估算必须用 bubbleAvailWidth（交互卡不套 __member）。
// ② windowSig 不含交互卡内容 → 多题作答/记录填充让卡长高时 watch 不触发、
//    measureContent 不重测 → 显式窗高停在旧值裁卡。签名必须计入 questions/command/
//    hitlDecision/resolvedItems。
assert.ok(/else if \(item\.resolvedItems\.length > 0\)/.test(bubble),
	'the resolved question-record card must have its own estimate branch (it renders a long record list, not a one-line resolvedText)');
assert.ok(/function interactHeight\(item: ChatBlock\): number \{\s*\n\s*const w: number = bubbleAvailWidth\(\)/.test(bubble),
	'interact cards are exempt from the __member indent, their estimate must use the full bubble width');
assert.ok(/if \(item\.interact\.length > 0\) \{\s*\n\s*w \+= item\.questions\.length \+ item\.command\.length \+ item\.hitlDecision\.length/.test(bubble)
	&& /item\.resolvedItems\.length; i\+\+\)/.test(bubble),
	'windowSig must include interact-card content (questions/command/hitlDecision/resolvedItems) so growing cards re-trigger measureContent instead of staying cut at the old window height');
// 13-b) 常驻行绝不进滚动窗：agent 徽章/无归属行独立成段
assert.ok(/item\.kind !== 'agent'/.test(bubble),
	'agent badges must never be swallowed into the batch scroll window');
// 13-c) 贴底跟随 + 上滑暂停 + 触底恢复
assert.ok(/function followBottom\(key: string\)/.test(bubble) && /winPinned/.test(bubble),
	'the window must auto-follow the bottom while pinned');
assert.ok(/@scroll="onWindowScroll\(seg\.key, \$event\)"/.test(bubble) && /@scrolltolower="onWindowLower\(seg\.key\)"/.test(bubble),
	'user scroll must pause the follow; hitting the lower edge must resume it');
assert.ok(/watch\(windowSig/.test(bubble),
	'content growth (new steps / longer bodies) must re-trigger the pinned follow');
// 13-d) scroll-top 限幅震荡（list-view 同款经验：持续递增会累计到数百万）
assert.ok(/cur > 100000 \? 100000 : 200000/.test(bubble),
	'scroll-top follow must oscillate between bounded values (never accumulate)');
console.log('PASS  batch-window: segments + capped scroll-view (232px), pinned auto-follow with scroll pause/resume, agent rows stay outside');

/* ---------------- 13-e) 过程区列对齐 + 展开缩进（2026-11 用户报障「总折叠有遮挡、
   展开后下面的缩进都在上面的前面」）：
   ① 摘要行/批次盖子文本列同列——前导件（箭头 7×7+ml0+mr6 / 图标槽 13）
     右缘恒 13px（2026-12-13 用户报障「折叠箭头有缩进」：行 pl2+箭头 ml2 归零，
     箭头左缘贴正文左缘），label 不得再各自加 margin-left；
   ② 展开的 row-body 左缩进（margin-left）必须真实生效——UCSS 下 margin/padding
     简写解析不可靠（同 margin-left:auto 教训），简写静默失效时全文从屏缘顶格、
     与上一行行头叠成一团（截图「遮挡」的来源），故钉死单边写法；
   ③ 字体图标必须进定宽槽（字形宽度随字体漂移会让同批行文本列参差）。 */
{
	const stylePart = bubble.slice(bubble.indexOf('<style'));
	// ① 盖子 label 独立规则不得带 margin-left（旧共享规则的 7px 曾让盖子比成员右缩 7px）
	const batchLabelRule = stylePart.slice(stylePart.indexOf('&__batch-label {'));
	const batchLabelBody = batchLabelRule.slice(0, batchLabelRule.indexOf('}'));
	assert.ok(!/margin-left/.test(batchLabelBody),
		'batch head label must not add margin-left: its text column must align with the compact label (leading slot ends at 13px)');
	assert.ok(/font-size: 13px/.test(batchLabelBody) && /line-height: 21px/.test(batchLabelBody),
		'batch head label must keep 13px/21px typography after the shared rule split');
	assert.ok(/&__row-label \{[\s\S]{0,120}margin-left: 7px/.test(stylePart),
		'member row label keeps margin-left 7px after the 13px icon slot (text column at member indent + 20px)');
	// 【2026-12-13 对齐修复回归锁】箭头贴正文左缘：compact/batch/row-head 左内距
	// 与 chevron margin-left 必须归零（旧 pl2+ml2=4px 左偏即「箭头有缩进」的真因）。
	const compactRule = stylePart.slice(stylePart.indexOf('&__compact {'));
	assert.ok(/padding-left: 0/.test(compactRule.slice(0, compactRule.indexOf('}'))),
		'compact toggle must have zero left padding (chevron flush with body text left edge)');
	const chevronRule = stylePart.slice(stylePart.indexOf('&__chevron {'));
	assert.ok(/margin-left: 0/.test(chevronRule.slice(0, chevronRule.indexOf('/* 右向'))),
		'chevron must have zero left margin (old ml2+pl2 made the arrow look indented vs body text)');
	const batchRowRule = stylePart.slice(stylePart.indexOf('&__batch,'));
	assert.ok(/padding-left: 0/.test(batchRowRule.slice(0, batchRowRule.indexOf('}'))),
		'batch lid / row head must have zero left padding (arrow/icon flush with their column edge)');
	// ② 展开明细已迁至 app-tool-detail 组件（PC 专用渲染器等价物）：
	//    气泡内不得回潮整段 dump 的 row-body 纯文本节点；四值简写禁令保持。
	assert.ok(!/__row-body/.test(stylePart) && !/displayText\(item\.body\)/.test(bubble),
		'the raw-dump row-body must stay deleted (expanded detail renders via app-tool-detail, PC renderer parity)');
	assert.ok(!/margin: \d+px \d+px \d+px \d+px/.test(stylePart),
		'four-value margin shorthand must not regress anywhere in the bubble (UCSS parsing is unreliable)');
	assert.ok(!/padding: \d+px \d+px;/.test(stylePart.slice(stylePart.indexOf('&__compact {'), stylePart.indexOf('&__error {'))),
		'compact/batch/row-head paddings must stay single-side (column geometry must not depend on shorthand)');
	// ③ 字体图标定宽槽存在，且模板两处（滚动窗/平铺）都不再有裸 rice-icon 行
	assert.ok(/&__row-icon \{[\s\S]{0,160}width: 13px/.test(stylePart),
		'font icons need a fixed 13px slot so the row text column never drifts with glyph width');
	assert.ok(!/<rice-icon v-else/.test(bubble) && (bubble.match(/class="app-chat-bubble__row-icon"/g) || []).length === 3,
		'all three render paths (windowed + batched-flat group + resident-flat) must wrap rice-icon in the fixed slot');
}
console.log('PASS  process-align: zero-indent leading slot flush with body text (compact/batch 13px column), single-side margins keep expanded body indented, fixed font-icon slot');

/* ---------------- 13-f) 摘要 chips 定稿（2026-11 用户拍板「前面用图标，后面加上对应数字」）：
   ① compactTurn 只落状态+耗时短头；counts 必须含 texts（过程文本 chip 数据源）；
   ② 气泡层 summaryChips 按 counts>0 出 chip（图标+数字），零计数不占位；
   ③ 摘要头 label 单行截断（white-space:nowrap，UCSS lines 已废弃），不再 flex:1 吃满整行；
   ④ chip 图标 13px 定宽 + flex-shrink:0，数字 12px——四类全出也单行放得下。 */
{
	assert.ok(/counts: \{ tools: number; reasons: number; agents: number; batches: number; texts: number \}/.test(dataModel),
		'ChatMessage.counts must carry texts (process-text chip source)');
	assert.ok(/const summaryChips: ComputedRef<SummaryChip\[\]>/.test(bubble) && /v-for="chip in summaryChips"/.test(bubble),
		'the compact row must render icon+count chips from summaryChips');
	assert.ok(/if \(c\.tools > 0\)/.test(bubble) && /if \(c\.reasons > 0\)/.test(bubble) && /if \(c\.agents > 0\)/.test(bubble) && /if \(c\.texts > 0\)/.test(bubble),
		'zero-count categories must not emit chips');
	assert.ok(/processTextIconUri/.test(bubble) && /export function processTextIconUri/.test(fs.readFileSync(path.join(__dirname, '..', 'utils', 'tool-presentation.ts'), 'utf8')),
		'the process-text chip needs its own PC-family document icon');
	const stylePart2 = bubble.slice(bubble.indexOf('<style'));
	const compactLabelRule = stylePart2.slice(stylePart2.indexOf('&__compact-label {'));
	const compactLabelBody = compactLabelRule.slice(0, compactLabelRule.indexOf('}'));
	assert.ok(/white-space: nowrap/.test(compactLabelBody) && !/flex: 1/.test(compactLabelBody) && !/lines: 1/.test(compactLabelBody),
		'compact head label must be single-line ellipsis (nowrap, not the deprecated UCSS lines) and shrink to content, leaving room for chips');
	assert.ok(/&__chip \{[\s\S]{0,200}flex-shrink: 0/.test(stylePart2) && /&__chip-icon \{[\s\S]{0,120}width: 13px/.test(stylePart2),
		'chips must not shrink and icons need the fixed 13px slot');
	// 【2026-11-30 用户明令「移动端不要有 toast 弹层」】长按 chip 的 toast 提示已整段移除：
	// chip 不再挂手势、SummaryChip 不再有 tipKey；chat.turn.* 四词条成为死 key 一并清理
	// （verify-i18n 的死 key 扫描兜底）。这里锁死「不许回来」。
	assert.ok(!/@longpress\.stop="onChipTip/.test(bubble) && !/function onChipTip/.test(bubble) && !/tipKey/.test(bubble),
		'summary chips must not bring back the long-press tooltip toast (user: no toasts on mobile)');
	for (const tipKey of ['chat.turn.tools', 'chat.turn.reasons', 'chat.turn.agents', 'chat.turn.texts']) {
		for (const f of fs.readdirSync(path.join(__dirname, '..', 'locale')).filter((n) => n.endsWith('.json'))) {
			const pack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', f), 'utf8'));
			assert.ok(!(tipKey in pack), 'locale ' + f + ' must drop the dead chip-tooltip key ' + tipKey);
		}
	}
}
console.log('PASS  summary-chips: compact head is status+elapsed only, counts render as icon+number chips (zero hidden, single-line, fixed icon slot, real long-press tooltip)');

/* ---------------- 14) 权限入口定稿（2026-11 用户拍板）：头部不露权限段；
   运行弹层里工作空间+权限模式同组一张卡；切「允许完全访问」必须二次确认 ---------------- */
// 14-a) env-bar 只剩 设备|工作空间 两段（权限段及其 danger 态彻底移除）
const envBar = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-env-bar', 'app-env-bar.uvue'), 'utf8');
assert.ok(!/permission/i.test(envBar),
	'the header env bar must not carry any permission segment (user-final: permission lives in the + sheet only)');
const header = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'components', 'home-header.uvue'), 'utf8');
// 权限已迁入＋号（app-plus-sheet）；env-bar / home-header 仍不得收权限 prop
const envBarTags = (homeSrc + chatSrc).match(/<app-env-bar[\s\S]*?>/g) || [];
for (const tag of envBarTags) {
	assert.ok(!/:permission=/.test(tag), 'app-env-bar callers must not pass permission anymore');
}
assert.ok(!/permission/.test(header), 'home-header must not carry a permission prop');
// 【2026-11-27 第十三轮 · 用户报障「暗色下菜单图标看不见」】裸 .iconfont 无 color，
// UCSS 不保证继承 → 暗色落默认深色字形隐形。菜单图标必须显式主题字色（app-chat__back 同款）。
assert.ok(/class="iconfont home-header__menu-icon"/.test(header)
	&& /&__menu-icon \{[\s\S]*?color: var\(--color-text-secondary\)/.test(header),
	'home-header menu icon must pin an explicit themed color (bare .iconfont is invisible on dark bg)');
assert.ok(/&__back \{[\s\S]*?color: var\(--color-text-secondary\)/.test(chatSrc),
	'app-chat back/menu icon must keep its explicit themed color');
// 14-b) run-sheet：【2026-12-20 用户报障「将权限控制迁移到＋号中进行交互，和电脑控制的交互一样」】
//      任务运行设置主页 = 两行各自一张卡（设备 / 工作空间），右侧灰字当前值 + ›；
//      点行进二级页（‹ 返回 + ✕ 关闭 + ✓ 当前项），选中即返回主页。
//      原第三行「权限模式」及 perm 二级页整段迁到 app-plus-sheet（与电脑控制同一套两级交互，见 14-b2）。
//      会话态设备/工作空间锁定：无箭头 + 行内灰字提示，点击不再 toast（旧 toast 让用户以为「选不了是报错」）。
const runSheet = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-run-sheet', 'app-run-sheet.uvue'), 'utf8');
assert.ok(!/app-run__group/.test(runSheet),
	'the old grouped workspace card must be gone (two separate rows like WorkBuddy)');
const mainView = runSheet.slice(runSheet.indexOf(`view === 'main'`), runSheet.indexOf(`view === 'device'`));
assert.equal((mainView.match(/<rice-cell /g) || []).length, 2,
	'the run sheet main view must be exactly two rows: device / workspace (permission moved to the + sheet)');
assert.ok(/home\.run\.device/.test(mainView) && /home\.run\.workspace/.test(mainView) && !/home\.run\.permission/.test(mainView),
	'the main view must keep only device / workspace rows');
assert.equal((mainView.match(/arrow-direction="right"/g) || []).length, 2,
	'both rows must use the right-chevron (navigate into a sub page), not a down chevron');
assert.ok(/:arrow="!lockEnv"/.test(mainView), 'locked device/workspace rows (session mode) must drop the chevron');
// 迁移必须整段完成：run-sheet 不得再残留权限二级页 / 权限文案 / 更新权限事件
assert.ok(!/view = 'perm'|view === 'perm'|PERMISSIONS|onPickPermission|home\.permission\.|permissionLabel|permissionDanger/.test(runSheet),
	'the run sheet must not keep any permission row / perm sub page after the migration');
// 二级页：show-back 由 app-sheet 提供（‹ 返回主页 + ✕ 关闭）；回一级页必须走 onBack（延后一帧）
// 否定断言必须先去注释：onBack 的说明注释里就引用了旧的 `@back="view = 'main'"` 字面量。
assert.ok(/:show-back="view !== 'main'"/.test(runSheet) && /@back="onBack"/.test(runSheet)
	&& !/@back="view = 'main'"/.test(runSheet.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')),
	'sub pages must expose a back arrow returning to the main view, routed through onBack (never a same-tick view write)');
assert.ok(!/uni\.showToast/.test(runSheet.slice(runSheet.indexOf('function onTapEnv'), runSheet.indexOf('function deviceNote'))),
	'tapping a locked env row must not toast (dead-end toast read as an error)');
/* 【2026-12-21 codereview 补漏】run-sheet 的二级页必须能逐级回退：改前宿主（app-chat.handleBack /
   首页 onBackPress）遇到 runSheetVisible 就整层收起，用户在设备 / 工作空间二级页按返回键
   「想退一步」却连一级入口一起丢了 —— app-model-sheet / app-plus-sheet 早已实现，本页是唯一漏网的。 */
assert.ok(/function handleBack\(\): boolean \{[\s\S]{0,200}?if \(view\.value === 'main'\) return false[\s\S]{0,120}?onBack\(\)[\s\S]{0,40}?return true/.test(runSheet)
	&& /defineExpose\(\{ handleBack \}\)/.test(runSheet),
	'run-sheet must expose handleBack (sub pages step back one level; only the main view hands the close back to the host)');
assert.ok(/<app-run-sheet ref="runSheetRef"/.test(chatSrc) && /run\.handleBack\(\)/.test(chatSrc),
	'app-chat must consult the run sheet handleBack before closing the whole sheet');
assert.ok(/<app-run-sheet ref="runSheetRef"/.test(homeSrc) && /activeSheet\.value === 'run'[\s\S]{0,160}?run\.handleBack\(\)/.test(homeSrc),
	'home onBackPress must consult the run sheet handleBack before closing the whole sheet');
// 14-b2) ＋号权限入口（与电脑控制同款两级交互）：一级页一行「权限」入口（右侧当前值 + ›），
//        showPermission=false（定时任务面板）整行隐藏；点进 perm 二级页（单选档位 + 当前项对勾）。
const plusMainView = plusSheet.slice(plusSheet.indexOf(`view === 'main'`), plusSheet.indexOf(`view === 'computer'`));
assert.ok(/<view v-if="showPermission" class="app-plus__opt"[^>]*>/.test(plusMainView),
	'the + sheet must expose the permission entry row, gated by showPermission');
assert.ok(/@click="openView\('perm'\)"/.test(plusMainView) && /permissionSummary/.test(plusMainView)
	&& /home\.run\.permission/.test(plusMainView) && /permissionRowDesc/.test(plusMainView),
	'the permission entry must show the description line / current value and open the perm sub page');
/* 【2026-12-21 codereview 修正 · 真机截图实锤】入口行说明必须跟着当前档位走：
   full 档若仍显示「超范围操作会先征求你的允许」，同一行右侧红字写着「允许完全访问」、
   左侧却还在说会征求允许 = 自相矛盾（v48-j2.png 就是这个画面）。 */
assert.ok(/const permissionRowDesc: ComputedRef<string>/.test(plusSheet)
	&& /permissionDanger\.value \? t\('home\.run\.permFullDesc'\) : t\('home\.run\.permissionRowHint'\)/.test(plusSheet),
	'the permission row description must follow the current mode (full must not keep claiming "asks first")');
assert.ok(/arrow-right/.test(plusMainView), 'the permission entry must use the right-chevron like the computer entry');
assert.ok(/:show-permission="true"/.test(homeSrc) && /:show-permission="true"/.test(chatSrc),
	'首页与对话页都必须挂 show-permission=true（否则手机上根本看不到权限入口）');
const permSchedSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
assert.ok(/:show-permission="false"/.test(permSchedSrc),
	'定时任务面板必须 show-permission=false：移动端任务表单 / addScheduledTask 未带任务级权限，权限页读写的是聊天会话档位');
for (const f of langFiles) {
	const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
	assert.ok(typeof pack['home.run.permissionRowHint'] === 'string' && pack['home.run.permissionRowHint'].length > 0,
		f + ' must define home.run.permissionRowHint (+ sheet permission row description)');
}
assert.ok(/<view v-else-if="view === 'perm'">/.test(plusSheet)
	&& /v-for="item in PERMISSION_ITEMS"/.test(plusSheet)
	&& /permissionLabel\(item\.name\)/.test(plusSheet) && /permissionDesc\(item\.name\)/.test(plusSheet)
	&& /v-if="item\.name === permCurrent" class="app-plus__perm-check"/.test(plusSheet),
	'the perm sub page must render the permission list with label/desc and a check mark on the current item');
assert.ok(/:show-back="view !== 'main'"/.test(plusSheet) && /@back="onBack"/.test(plusSheet),
	'the + sheet sub pages (perm/computer/...) must expose the back arrow via app-sheet');
assert.ok(/if \(!permSelectable\.value \|\| !permHasDevice\.value \|\| permOfflineBlocked\.value\) return/.test(plusSheet)
	&& /home\.permission\.title/.test(plusSheet), 'the perm sub page must guard unaccepted states and carry its own title key');
assert.ok(/t\('chat\.loginRequired'\)/.test(plusSheet) && /t\('chat\.deviceRequired'\)/.test(plusSheet)
	&& /t\('chat\.deviceOffline'\)/.test(plusSheet),
	'unaccepted reasons must be shown inline (login required / device required / device offline)');
// 14-c) 完全访问二次确认（showModal，取消停留原档）+ 提交在途禁用 + 失败行内可见，5 个 key × 12 语种齐备
assert.ok(/function onPickPermission/.test(plusSheet) && /uni\.showModal/.test(plusSheet)
	&& /home\.permission\.confirmTitle/.test(plusSheet) && /if \(r\.confirm\)/.test(plusSheet),
	'switching to full access must require an explicit confirm dialog (cancel keeps the old mode)');
assert.ok(/function submitPermission/.test(plusSheet) && /let accepted: boolean = false/.test(plusSheet)
	&& /if \(accepted\) permError\.value = t\('home\.permission\.failed'\)/.test(plusSheet),
	'only an accepted-then-failed submit may set the inline error (sync onDone(false) must not read an uninitialised const)');
assert.ok(/if \(permBusy\.value\) return/.test(plusSheet) && /app-plus__perm--busy/.test(plusSheet),
	'the perm page must block taps while a submit is in flight (double-tap would read a rolled-back prev)');
assert.ok(/v-if="permError\.length > 0"/.test(plusSheet) && /permError\.value = ''/.test(plusSheet),
	'the perm error must render inline and be cleared on re-entry (mobile has no toast)');
/* 【2026-12-20 codereview · 与 54) 三级页闪退同型的高危组合】权限/电脑控制的成功回调里
   刚写过响应式（permCurrent 读的 permission.value 是乐观同步赋值；computerAck 是勾选行
   的 class/v-if 数据源），同一 flush 里再 view='main' 卸载整页 = 「元素被置脏 + 同帧卸载」
   → vapor Track SIGSEGV。两个出口都必须走 returnToMainAfterFlush（nextTick）。 */
assert.ok(/function returnToMainAfterFlush\(\): void \{\s+nextTick\(\(\): void => \{\s+view\.value = 'main'\s+\}\)\s+\}/.test(plusSheet),
	'returnToMainAfterFlush must defer view = main to nextTick (same-flush dirty + unmount crashes the vapor renderer)');
assert.ok(/import \{ computed, nextTick, ref, watch \} from 'vue'/.test(plusSheet), 'nextTick must be imported from vue');
const permSubmitBlock = plusSheet.slice(plusSheet.indexOf('function submitPermission('), plusSheet.indexOf('function onPickPermission('));
assert.ok(/if \(ok\) \{\s+returnToMainAfterFlush\(\)\s+return\s+\}/.test(permSubmitBlock)
	&& !/view\.value = 'main'/.test(permSubmitBlock),
	'a successful permission submit must leave the page via returnToMainAfterFlush, never a same-tick view write');
const compSubmitBlock = plusSheet.slice(plusSheet.indexOf('function submitComputer('), plusSheet.indexOf('function onComputerOn('));
assert.ok(/computerAck\.value = false[\s\S]{0,400}?returnToMainAfterFlush\(\)/.test(compSubmitBlock)
	&& !/view\.value = 'main'/.test(compSubmitBlock),
	'a successful computer-use submit must clear the ack and leave the page via returnToMainAfterFlush (never a same-tick view write)');
/* 同一组合在「返回」出口也要堵死：resetSearch 会清 skillQuery / connectorQuery，而技能/连接器
   二级页的 v-for 正绑在由 query 派生的 filteredSkills / filteredConnectors 上——旧 onBack 先写
   view='main' 再 resetSearch()，同一次 flush 里 v-for 依赖被置脏 + 分支卸载，与 54) 完全同型。
   必须「先清态、下一帧再切 view」。 */
const onBackBlock = plusSheet.slice(plusSheet.indexOf('function onBack(): void {'), plusSheet.indexOf('function handleBack(): boolean'));
assert.ok(/function onBack\(\): void \{\s+resetSearch\(\)\s+nextTick\(\(\): void => \{\s+view\.value = 'main'\s+\}\)\s+\}/.test(onBackBlock),
	'onBack must clear query state first and switch view in nextTick (same-flush dirty v-for + unmount)');
assert.ok(!/view\.value = 'main'[\s\S]{0,40}?resetSearch\(\)/.test(onBackBlock),
	'onBack must not write view = main before resetSearch (that is the same-flush dirty + unmount combination)');
/* 【2026-12-20 codereview 补 · 整体不变量】上一版只逐个出口断言，漏了 openView / watch(visible) /
   onPickPermission(已是当前档) 三处仍是「同一 tick 里既写响应式又写 view」。这里对三个弹层做
   机械化的整体断言：脚本里的每一个 view 写入都必须落在 nextTick 回调里，模板里不得有内联写 view。
   【为什么必须去注释】这些说明注释里大量引用了旧的 `view.value = 'main'` / `view = 'think'` 字面量。 */
{
	const stripAll = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/<!--[\s\S]*?-->/g, '');
	const sheetFiles = [
		['app-plus-sheet', path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue')],
		['app-run-sheet', path.join(__dirname, '..', 'components', 'app-run-sheet', 'app-run-sheet.uvue')],
		['app-model-sheet', path.join(__dirname, '..', 'components', 'app-model-sheet', 'app-model-sheet.uvue')]
	];
	for (const [name, file] of sheetFiles) {
		const src = stripAll(fs.readFileSync(file, 'utf8'));
		const tpl = src.slice(0, src.indexOf('</template>'));
		const code = src.slice(src.indexOf('<script'), src.indexOf('</script>'));
		// 模板里不得内联写 view（内联赋值永远与点击同帧，且无法在脚本里加守卫）
		assert.ok(!/@click="view\s*=/.test(tpl) && !/@back="view\s*=/.test(tpl),
			name + ': the template must not write `view` inline (inline writes always land in the click frame and cannot be guarded)');
		// 脚本里每一处 view 写入前面 120 字符内必须有 nextTick(
		const writes = [...code.matchAll(/view\.value = /g)];
		assert.ok(writes.length > 0, name + ': expected at least one view write in the script');
		for (const w of writes) {
			const ctx = code.slice(Math.max(0, w.index - 120), w.index);
			assert.ok(/nextTick\(/.test(ctx),
				name + ': every `view.value = ...` must be deferred to nextTick (found one written in the same tick as its sibling state writes)');
		}
	}
}
/* 权限回读必须带回读入口 + 归属代次守卫（见 15-f 之后的断言） */
for (const f of langFiles) {
	const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
	for (const k of ['home.permission.confirmTitle', 'home.permission.confirmBody', 'home.permission.confirmOk', 'home.permission.confirmCancel', 'home.permission.failed']) {
		assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
	}
}
// 14-d) 提交链路不回退：会话内 access/select 立即持久化 + 每条 input 带 accessMode
const envHook = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useRunEnv.ts'), 'utf8');
assert.ok(/access\/select/.test(envHook) && /accessMode/.test(envHook),
	'permission changes must still persist via access/select and ride every input');
console.log('PASS  permission-ux: header segment removed, run sheet keeps device/workspace only, permission moved into the + sheet (two-level picker + check mark, full-access confirm dialog, 12 langs), access/select chain intact');
/* ---------------- 14-e) 【2026-11 用户报障「移动端审批后，PC 端审批卡一直显示、没有审批状态」】
   内核 handle_hitl_action 现在也广播 + 落盘 hitl_released（顶层 approved=true/false）。
   移动端帧分支：① 只认仍待审批的卡（已 resolved 的跳过，不覆写本端「已同意/已拒绝」原文）；
   ② approved=false → 「已拒绝：工具」+ reject 红点；approved=true → 「已同意」；
   ③ 本端刚提交后的冗余帧不得清掉续跑段已开的新盖子（lidOpen 判据与 resolveInteract 同）。 */
{
	const conv = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
	const i = conv.indexOf("if (kind === 'question_answered' || kind === 'hitl_released') {");
	assert.ok(i > 0, 'hitl_released frame branch missing');
	const branch = conv.slice(i, conv.indexOf('\tif (kind === ', i + 10) > 0 ? conv.indexOf('\n\tif (kind === ', i + 10) : undefined);
	assert.ok(/const approvedFlag = frame\['approved'\]/.test(branch), 'the branch must read the top-level approved flag');
	assert.ok(/item\.status === 'done' \|\| item\.status === 'reject'\) return/.test(branch),
		'an already-resolved card must be skipped (idempotent against the echo of our own approval)');
	assert.ok(/item\.status = isRejected \? 'reject' : 'done'/.test(branch), 'rejected decisions must land the reject status dot');
	assert.ok(/t\('chat\.interact\.approved'\)/.test(branch) && /t\('chat\.interact\.rejected'\)/.test(branch),
		'approved / rejected echo must use the dedicated words, not the generic resolved word');
	const j = branch.indexOf('const lidOpen');
	assert.ok(j > 0 && /if \(!lidOpen\) \{\s*state\.batchId = ''/.test(branch),
		'a redundant echo frame must not orphan a batch the resumed segment already opened');
}
console.log('PASS  hitl-echo(mobile): hitl_released echo closes cards idempotently, reject/approved states mapped, batch orphan guarded');

/* ---------------- 14-f) 【2026-12-10 用户报障「移动端审批显示有问题，审了啥都不知道」】
   真因：审批卡闭环后只回显一行 resolvedText（「已同意执行」），命令原文与工具名全部
   不上屏——用户批完根本不知道自己放行了什么。修法：ChatBlock 增设 hitlDecision，
   本端 approveHitl 与 hitl_released 帧分支都写它，UI 据此把闭环审批卡渲染成
   「决策 + 工具名 + 命令原文」完整记录卡；待审批卡同时补「需要授权：{工具}」标题行。
   以下断言锁死这条链路，任何一环回退都会让「审了啥都不知道」复发。 */
{
	const conv14 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
	const card14 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-interact-card', 'app-interact-card.uvue'), 'utf8');
	const bubble14 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
	const model14 = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');

	// ① 数据模型：字段必须存在，且 emptyBlock 也要初始化（漏初始化 = UTS 未定义读）
	assert.ok(/hitlDecision:\s*string/.test(model14), 'ChatBlock must carry hitlDecision');
	assert.ok(/command: '', hitlDecision: ''/.test(conv14), 'emptyBlock must initialize hitlDecision');

	// ② 两条闭环路径都必须写决策：本端提交成功 + 他端 hitl_released 帧
	assert.ok(/block\.hitlDecision = approved \? 'approved' : 'rejected'/.test(conv14),
		'the local approval submit must record the decision');
	assert.ok(/item\.hitlDecision = isRejected \? 'rejected' : 'approved'/.test(conv14),
		'the hitl_released frame branch must record the decision too (other clients decide)');
	// ③ 拒绝必须落 reject 状态（本端提交后 resolveInteract 一律置 done，必须覆写回 reject）
	assert.ok(/block\.status = approved \? 'done' : 'reject'/.test(conv14),
		'a locally rejected card must land the reject status (resolveInteract sets done unconditionally)');

	// ④ UI：闭环审批卡必须真的把命令原文 + 工具名画出来（这是报障本体）
	assert.ok(/v-else-if="hitlDecision\.length > 0"/.test(card14),
		'the closed approval card must have its own branch (never fall back to the one-line echo)');
	assert.ok(/app-interact-card__cmd--resolved/.test(card14) && /app-interact-card__tool/.test(card14),
		'the closed approval card must render the command text and the tool name');
	// ⑤ 待审批卡也要出工具名标题（批之前就知道是哪个工具）
	assert.ok(/app-interact-card__head-title/.test(card14) && /hitlTitle/.test(card14),
		'the pending approval card must show which tool is asking');

	// ⑥ 高度估算必须认识新形态，否则闭环记录卡被裁 / 留大片空白
	assert.ok(/item\.hitlDecision\.length > 0/.test(bubble14),
		'interactHeight must estimate the closed approval record card');

	// ⑦ 12 语言词条齐备（缺词条界面直接显示原始 key）
	for (const f14 of ['zh-Hans.json', 'zh-Hant.json', 'en.json', 'ja.json', 'de.json', 'el.json',
		'es.json', 'fr.json', 'pt.json', 'ro.json', 'ru.json', 'vi.json']) {
		const pack14 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', f14), 'utf8'));
		for (const k14 of ['chat.interact.approvedTool', 'chat.interact.rejectedTool', 'chat.interact.needAuthTool']) {
			assert.ok(typeof pack14[k14] === 'string' && pack14[k14].includes('{name}'),
				f14 + ' must define ' + k14 + ' with a {name} placeholder');
		}
	}

	// ⑧ 【code review P0 · 上一轮漏网】带 {name} 占位的词条必须真的能被填上参数。
	// 上一轮把标题改成 t('chat.interact.needAuthTool', { name: tool })，而本卡片的 t() 签名
	// 当时只有 (key) ——第二个实参被【静默丢弃】，vue-i18n 把 '{name}' 替换成空串，标题永久渲染成
	// 「需要授权：」「已同意执行：」，工具名一个都出不来。报障本体在这一环根本没修好，而 ①~⑦
	// 全绿（它们只查词条存在 + 源码里出现过类名/字面量，没有任何一环【执行】过带参调用）。
	// 这里做真正的语义锁：卡片里的 t() 必须能接 values 并透传给 i18n。
	const cardT = /function t\(key: string, values\?: Record<string, string>\): string \{[\s\S]*?\n\t\}/.exec(card14);
	assert.ok(cardT != null,
		'app-interact-card t() must accept an optional values bag — a single-arg t() silently drops {name} and renders 「需要授权：」');
	assert.ok(/i18n\.global\.t\(key, values\)/.test(cardT[0]),
		'app-interact-card t() must forward values to i18n (otherwise the placeholder resolves to an empty string)');
	// 词条带占位符 ⇒ 本文件里任何 t('...') 调用它的地方都必须带第二参
	for (const k14 of ['chat.interact.needAuthTool', 'chat.interact.approvedTool', 'chat.interact.rejectedTool']) {
		const bare = new RegExp('t\\(\'' + k14.replace(/\./g, '\\.') + '\'\\s*\\)').test(card14);
		assert.ok(!bare, 't(\'' + k14 + '\') must pass { name } — this locale string carries a {name} placeholder');
	}
}
console.log('PASS  hitl-record(mobile): a closed approval card echoes decision + tool + command text (pending card names the tool too); 12-lang copy');

/* ---------------- 14-g) 【code review P0 · 全仓通用锁】t() 实参个数必须与签名匹配。
   本轮真因：app-interact-card 的 t() 是单参版本，却有 5 处两参调用，第二参被静默丢弃——
   这类「签名少一个参数」的错在 JS/UTS 里【不会报错、不会警告】，编译与静态检查全绿，
   只有真机跑起来才看到文案缺一半。这里把全仓每个 .uvue 的 t() 签名与其实参个数对齐检查，
   任何新增的单参 t() 配两参调用都会当场失败。 */
{
	const roots = ['components', 'pages', 'hooks', 'utils'];
	const files = [];
	const walk = (dir) => {
		for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
			const p = path.join(dir, ent.name);
			if (ent.isDirectory()) { if (ent.name !== 'node_modules' && ent.name !== 'unpackage') walk(p); }
			else if (/\.(uvue|uts|ts)$/.test(ent.name)) files.push(p);
		}
	};
	for (const r of roots) { const d = path.join(__dirname, '..', r); if (fs.existsSync(d)) walk(d); }

	let checked = 0;
	for (const f of files) {
		const src = fs.readFileSync(f, 'utf8');
		// 只看「局部 t() 包装器」：function t(...) 或 const t = (...) => i18n...t
		const sig = /function t\(([^)]*)\)/.exec(src);
		if (sig == null) continue;
		const params = sig[1].split(',').map((s) => s.trim()).filter((s) => s.length > 0);
		if (params.length >= 2) continue;   // 已支持 values，交给 14-f ⑧ 的语义锁
		// 单参 t()：任何【裸】t('key', {...}) 两参调用都是丢参。
		// 必须排除 i18n.global.t( / obj.t( —— 那是直接调 vue-i18n 本身，本来就支持两参
		// （app-model-sheet 就是有意绕开本地单参 t() 直接用 i18n.global.t 传参，注释写明）。
		// 用 (?<![\w.$]) 而不是 \b：'.' 后面同样满足 \b，会把 i18n.global.t( 误判成裸 t(。
		const bad = src.match(/(?<![\w.$])t\('[^']*'\s*,\s*\{/g);
		assert.ok(bad == null,
			path.relative(path.join(__dirname, '..'), f) + ' calls its local single-arg t() with a values bag — ' +
			'the second argument is silently dropped and {placeholders} render empty: ' + bad);
		checked++;
	}
	assert.ok(checked > 0, 'the single-arg t() audit must actually scan files');
	console.log('  (14-g) single-arg t() audit clean: ' + checked + ' wrapper(s) with no values bag');
}

/* ---------------- 15) codereview 修复轮（P0/P1）防回归哨兵 ---------------- */
const pickerSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'attach-picker.ts'), 'utf8');
const plusSheetSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
const scheduledSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
const taskSheetSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-scheduled-task-sheet', 'app-scheduled-task-sheet.uvue'), 'utf8');
const discoverSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-discover.ts'), 'utf8');

// 15-a) P0-1 权限 per-session + 协议码：ModelConfig 带 permission；bindSession/换设备/新建对话复位；
//       accessMode 回读在欢迎态/缓存闸门之前；PERMISSIONS 用稳定码值不用中文展示名
assert.ok(/permission:\s*string/.test(envHook), 'ModelConfig must carry the per-session permission code');
assert.ok(/name: 'default'/.test(dataModel) && /name: 'full'/.test(dataModel),
    'PERMISSIONS must use stable wire codes, not localized display names');
assert.ok(!/默认权限|允许完全访问/.test(dataModel), 'no hard-coded Chinese permission labels in the data model');
const bindFn = extractBlockEnv('function bindSession(');
assert.ok(/permission\.value = cached != null \? cached\.permission : PERMISSIONS\[0\]\.name/.test(bindFn),
    'bindSession must restore the per-session permission (default when uncached), never carry the previous session over');
assert.ok(/welcomeHasLocalSelection\) return/.test(envHook), 'model gate still exists');
const applySelFn = extractBlockEnv('function applySelection(');
assert.ok(applySelFn.indexOf('accessMode') < applySelFn.indexOf('welcomeHasLocalSelection'),
    'accessMode echo must run BEFORE the welcome/cache gate (P0: full mode leaked across sessions)');
assert.ok(/permission\.value = PERMISSIONS\[0\]\.name/.test(envHook), 'device switch / new chat must reset permission to default');
assert.ok(/export function permissionLabel\(/.test(envHook), 'UI labels must go through permissionLabel (i18n), not raw codes');
assert.ok(/permissionLabel\(env\.permission\.value\)/.test(plusSheetSrc) && /permissionLabel\(item\.name\)/.test(plusSheetSrc),
    'the + sheet permission entry / picker must render the localized permission label');

// 15-b) P0-2 文本兜底仅限无 id 帧：带 id 且不等的 user 帧必须渲染（他端消息不可吞）。
// 注意第一个 pendingUserEcho.get 是身份分支的 sentText 覆盖读取，文本兜底是第二个。
// 【codereview 2026-12-14 演进】兜底条件从「无 id」升级为「无 id + 文本与登记精确相等」：
// 他端/续跑帧被旧设备端改写成别的文本且不带 id 时，不得被当本端 echo 误吞（S36 行为锁）。
// 旧断言按「声明在前、gate 在后」的顺序匹配，升级后两者合并成同一行 if（gate 在前），
// 故改为：文本兜底分支必须同时含 echoMsgId 守卫与 echo === displayText 精确匹配，
// 且两者都落在文本兜底块内（以 pendingUserEcho.delete 为块尾锚点）。
const fallbackBlock = userBranch.slice(userBranch.indexOf('const echo: string | undefined = pendingUserEcho.get(sessionId)'));
const fallbackBlockEnd = fallbackBlock.indexOf('pendingUserEcho.delete(sessionId)');
assert.ok(fallbackBlockEnd !== -1, 'text fallback branch must exist and clear the echo registration');
const fbScope = fallbackBlock.slice(0, fallbackBlockEnd);
assert.ok(fbScope.indexOf('echoMsgId.length === 0') !== -1,
    'the text fallback must be gated on echoMsgId.length === 0 (frames with a different id are foreign messages)');
assert.ok(fbScope.indexOf('echo != null && echo === displayText') !== -1,
    'the text fallback must ALSO require exact text match (a foreign/rewritten frame without an id must render, never be swallowed as the local echo — S36)');

// 15-c) P1-1/3 失败回填 + 按行 id 回滚：sendMessage 带 onFail；rollback 按 optimisticUserId 定位
assert.ok(/onFail\?: \(text: string, atts: PendingAttachment\[\]\) => void/.test(SRC),
    'sendMessage must accept an onFail restore callback');
assert.ok(/optimisticUserId\.set\(clientMsgId, userMsg\.id\)/.test(SRC),
    'the optimistic user row must be bound to the send identity');
const rollbackFn = extractBlock('function rollbackOptimisticSend(');
assert.ok(/optimisticUserId\.get\(clientMsgId\)/.test(rollbackFn) && !/userTail\.text === content/.test(rollbackFn),
    'rollback must locate the row by id, not by wire-vs-display text comparison');
assert.ok(/restore\(\)/.test(SRC) && /onFail\(rawContent, atts\)/.test(SRC),
    'busy/failure paths must hand the original text and attachments back to the page');
for (const src of [homeSrc, chat]) {
    assert.ok(/mergeAttachments\(pendingAttachments\.value/.test(src),
        'pages must merge restored/picked attachments through the re-validating merge helper');
    assert.ok(/inputWithinBudget\(content, atts\)/.test(src),
        'pages must pre-check the envelope budget BEFORE clearing draft/attachments');
}

// 15-d) P1-2 picker 互斥 + 回填重校验；P1-5 HEIC 拒绝 + 压缩改名 .jpg
assert.ok(/let picking: boolean = false/.test(pickerSrc) && /function beginPick\(/.test(pickerSrc),
    'the picker must mutex concurrent selection flows');
assert.ok(/export function mergeAttachments\(/.test(pickerSrc),
    'a re-validating merge entry must exist (count + total bytes against CURRENT selection)');
assert.ok(/isHeicPath/.test(pickerSrc) && /HEIC cannot be converted/.test(pickerSrc),
    'HEIC that cannot be transcoded must be rejected, never passed through raw (toast → silent log, 2026-11-30)');
assert.ok(/function jpegName\(/.test(pickerSrc) && /compressed \? jpegName\(path\)/.test(pickerSrc),
    'compressed JPEG output must be renamed .jpg (name must match content)');

// 15-e) P1-6 技能受理后才消费；纯附件不注入前缀
assert.ok(/rawContent\.length > 0 \? skillPrefix\(\) : ''/.test(SRC),
    'attachment-only messages must not consume the skill as an empty "/id " command');
const sendFn = extractBlock('function sendMessage(');
assert.ok(sendFn.indexOf('loaded.add(id)') < sendFn.indexOf("env.clearSelectedSkills()"),
    'skill selection must be consumed only after the kernel accepts the input');

// 15-e2) 技能/附件多选 + 加号常驻（用户报障「附件和技能不是单选的，输入文字后加号消失」）。
// runEnvSrc 在第 8 节已读入（useRunEnv.ts）。
assert.ok(/selectedSkills: Ref<string\[\]>/.test(runEnvSrc) && /function toggleSkill\(/.test(runEnvSrc),
    'useRunEnv must keep a multi-select skill array with a toggle helper');
assert.ok(/prefix \+= '\/' \+ id \+ ' '/.test(runEnvSrc),
    'skillPrefix must emit one "/<id> " segment per selected skill (desktop multi-chip parity)');
assert.ok(/env\.restoreSelectedSkills\(selectedSkillsAtSend\)/.test(sendFn) && /selectedSkillsAtSend\.join/.test(sendFn),
    'send failure must restore the skill snapshot and success must not clear a changed selection');
assert.ok(/env\.clearSelectedSkills\(\)/.test(sendFn), 'send success must consume the skill selection via the hook');
assert.ok(/selectedSkills: string\[\]/.test(plusSheetSrc) && /\(e: 'toggle-skill', id: string\)/.test(plusSheetSrc) && !/select-skill/.test(plusSheetSrc),
    'the plus sheet must toggle skills (multi-select) instead of single-select');
assert.ok(/view === 'skills'[\s\S]{0,2500}?rice-switch/.test(plusSheetSrc) && !/rice-tag/.test(plusSheetSrc),
    'the skill picker must match the connector row: icon + switch, no colored badge and no extra Done row');
assert.ok(/v-if="!processing" class="app-composer__circ app-composer__circ--gap" @click\.stop="emit\('open-plus'\)"/.test(composer) && !/v-if="!canSend"/.test(composer),
    'the expanded composer plus button must stay while typing (attachments/skills stack with text)');
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    assert.ok(typeof pack['home.plus.done'] === 'string' && pack['home.plus.done'].length > 0, f + ' must define home.plus.done');
}

// 15-f) P1-7 权限/连接器失败回滚 + 代次守卫 + 离线禁用
//      【2026-11-27 用户明令】选择类（工作空间/设备/权限/技能/连接器/外观）一律不弹「已切换」toast：
//      选择态由行内高亮/勾选体现，失败提示保留在 hook 内
assert.ok(/permissionWriteGen/.test(envHook) && /const rollback = \(\): void =>/.test(envHook),
    'permission submit must roll back local state on failure with a generation guard');
/* 【2026-12-20 codereview 补漏 · 权限谎报】上一版 rollback 只把本地值打回 prev 就完事 ——
   但 POST 可能已在内核生效（超时 / 断链 / 响应丢包），prev 是**猜测**，「界面显示 default、
   内核其实已经 full」是权限谎报（电脑控制失败后有 refreshComputerUse(true) 回读，权限这条漏了）。
   另一处同型：权限回读只挡 permissionWriteGen，而它在结算后归零，「发起后本地又切过 / 换设备 /
   切会话」时旧 GET 仍能命中闸门，把别的会话 / 别的内核的档位写进来（跨设备/跨会话串台）。
   两条都必须钉死：① rollback 里立刻回读；② 归属代次 permissionSeq 不匹配一律丢弃。 */
{
    const envNoC = envHook.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const rollbackBlock = extractBlockFrom(envHook, 'const rollback = (): void => {');
    assert.ok(/refreshPermission\(\)\.catch/.test(rollbackBlock),
        'a rolled-back permission switch must re-read the kernel truth (prev is a guess; the POST may already have landed)');
    assert.ok(/async function refreshPermission\(\): Promise<void>/.test(envNoC)
        && /refreshPermission: \(\) => Promise<void>/.test(envNoC)
        && /if \(props\.showPermission\) env\.refreshPermission\(\)/.test(plusSheet),
        'useRunEnv must expose refreshPermission and the + sheet must call it on open (permission is a session truth)');
    assert.ok(/let permissionSeq: number = 0/.test(envNoC)
        && /permissionSeq \+= 1/.test(envNoC)
        && /const scopeStamp: number = permissionSeq/.test(envNoC)
        && /if \(scopeStamp !== permissionSeq\) return/.test(envNoC),
        'refreshPermission must drop responses whose ownership generation no longer matches (device switch / logout / session switch / newer local write)');
    assert.ok(/permissionWriteGen === 0 && permStamp === permissionSeq/.test(envNoC)
        && /function applySelection\(data: ApiBody, writeGen: number, computerStamp: number, permStamp: number\)/.test(envNoC)
        && /const permStamp: number = permissionSeq/.test(envNoC),
        'the models-GET permission echo must carry the same ownership stamp (permissionWriteGen alone returns to 0 after settle and lets stale responses through)');
    // 归属代次必须在四处复位点 + 每次本地切档处推进
    assert.equal((envNoC.match(/permissionSeq \+= 1/g) || []).length, 5,
        'permissionSeq must advance at the 4 reset sites (device switch / logout / bindSession / beginNewSession) and on every local write');
}
assert.ok(/connectorSubmitGen/.test(envHook) && /lastConnectorPrev/.test(envHook),
    'connector submit must guard rapid toggles by generation and roll back to the pre-toggle snapshot');
// 会话级闸门：连接器勾选要立刻提交 mcp/select，离线 / 内核不支持时必须禁用（不给「点了又弹回」的假交互）。
// 【2026-12-24】闸门收敛进 connectorEnabled：任务级（detached）选集不提交内核、不回滚，
// 套会话级闸门会让定时任务面板一个连接器都勾不了 —— 因此必须保留「会话级仍被禁」的断言，
// 同时新增「任务级不受这两道闸门拦截」的断言，两条一起锁死，不许再各说各话。
assert.ok(/:disabled="!connectorEnabled"/.test(plusSheetSrc)
    && /return connectorSelectable\.value && deviceOnline\.value/.test(plusSheetSrc),
    'connector switches must still be gated by connectorSelectable && deviceOnline in session mode');
assert.ok(/if \(props\.detached === true\) return true/.test(plusSheetSrc),
    'detached (task-level) connector selection must not be gated by session-level gates: it never submits mcp/select');
assert.ok(/if \(!connectorEnabled\.value\) return/.test(plusSheetSrc),
    'onToggleRow must guard on connectorEnabled (a single source of truth for click + switch)');
assert.ok(/:detached="true"/.test(scheduledSrc),
    'the scheduled-task panel must pass detached=true to the + sheet (task-level connector selection)');
// 任务级权限：任务表单必须画出档位并显式提交（内核 add 对**缺字段**的任务兜底成 full —— 不传 = 静默满权限）
assert.ok(/scheduledAccess/.test(scheduledSrc) && /@pick-access="onScheduledPickAccess"/.test(scheduledSrc),
    'the scheduled-task sheet must expose a task-level access mode');
assert.ok(/ACCESS_ITEMS/.test(taskSheetSrc) && /props\.accessMode === 'full' \? 'full' : 'default'/.test(taskSheetSrc),
    'the scheduled-task sheet must always submit an explicit accessMode (default unless the user picked full)');
// 【codereview 2026-12-24 · P0 静默提权】回填必须区分「缺键」与「键存在但为空串」：
// 内核 runner 的 `unwrap_or_else(|| "full")` 只对**缺键**生效；桌面端建的默认任务落盘是
// `Some("")` → 运行时 `!= "full"` → 仍需审批（= default）。旧断言钉死「空串画成 full」，
// 用户只改个任务名就会把要审批的任务静默升成完全访问 —— 钉的是错口径，必须改掉。
assert.ok(/accessMode: strOf\(item, 'accessMode'\)/.test(discoverSrc)
    && /accessModeSet: item\['accessMode'\] != null/.test(discoverSrc),
    'the task list must read back BOTH the accessMode value and whether the key is present (kernel treats absent != empty)');
assert.ok(/const runsAsFull: boolean = storedAccess === 'full' \|\| \(!task\.accessModeSet && storedAccess\.length === 0\)/
        .test(scheduledSrc)
    && /scheduledAccess\.value = runsAsFull \? 'full' : 'default'/.test(scheduledSrc),
    'editing must back-fill by what actually RUNS: only an absent key falls back to full; empty string still requires approval');
assert.ok(!/task\.accessMode === 'default' \? 'default' : 'full'/.test(scheduledSrc),
    'the old (unsafe) back-fill that drew an empty/unknown accessMode as full must not come back');
assert.ok(/accessMode=' \+ \(task\.accessMode === 'full' \? 'full' : 'default'\)/.test(discoverSrc),
    'addScheduledTask must always send accessMode (kernel falls back to full when the field is missing)');
assert.ok(/form \+= '&accessMode=' \+ \(task\.accessMode === 'full' \? 'full' : 'default'\)/.test(discoverSrc),
    'updateScheduledTask must send accessMode too (optional patch: a field the form shows must be the field that is saved)');
// 【codereview 2026-12-24 · P1 技能选集与正文失去同步】清单晚到时的「复核」改的是页面上的
// editPrompt，而弹层只在打开那一刻读一次 initialPrompt —— 复核会让选集与正文脱钩：
// 要么前缀被静默丢掉，要么提交出重复前缀。必须钉死「拆一次就定死、不再复核」。
assert.ok(!/pendingSkillSplitRaw/.test(scheduledSrc) && !/applySkillSplitIfReady/.test(scheduledSrc),
    'the skill split must be decided once when the form opens: re-splitting after the list arrives desyncs selection from the text');
assert.ok(/function splitSkillPrefix\(raw: string\): ScheduledSkillSplit/.test(scheduledSrc)
    && /splitScheduledSkillPrefix\(raw, env\.skills\.value\.map/.test(scheduledSrc)
    && !/else if \(isSkillToken\(token\)\)/.test(scheduledSrc),
    'skill back-fill must only recognize the real list; an unloaded list must not invent hidden skill selections from slash-shaped prose');
// 【codereview 2026-12-24 · P2 误导诊断】离线与「内核不支持」是两个不同原因，
// 只读提示必须分别给出，否则用户会去查内核版本，而真因是设备掉线。
assert.ok(/connectorReadonlyText/.test(plusSheetSrc)
    && /if \(!connectorSelectable\.value\) return t\('home\.connectors\.readonly'\)/.test(plusSheetSrc)
    && /return t\('chat\.deviceOffline'\)/.test(plusSheetSrc),
    'the connector read-only hint must tell the truth: kernel-unsupported vs device-offline are different causes');
for (const [label, src] of [['home', homeSrc], ['app-chat', chat]]) {
    for (const fn of ['onUpdatePermission', 'onToggleSkill', 'onToggleConnector', 'onUpdateDevice', 'onUpdateWorkspace']) {
        if (src.indexOf('function ' + fn + '(') < 0) continue;
        const block = extractBlockFrom(src, 'function ' + fn + '(');
        assert.ok(!/uni\.showToast/.test(block), label + ' ' + fn + ' must not toast on selection (user: drop selection toasts)');
    }
    assert.ok(/env\.toggleConnector\(id\)/.test(src), label + ' toggleConnector must be called without a toast callback');
}
for (const [label, src, fn] of [['drawer', drawerSrc, 'onSelectDevice'], ['mine', fs.readFileSync(path.join(__dirname, '..', 'pages', 'mine', 'index.uvue'), 'utf8'), 'onPickTheme']]) {
    const block = extractBlockFrom(src, 'function ' + fn + '(');
    assert.ok(!/uni\.showToast/.test(block), label + ' ' + fn + ' must not toast on selection');
}
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const k of ['home.device.switched', 'home.workspace.switched', 'home.permission.switched',
        'home.skills.selected', 'home.connectors.on', 'home.connectors.off', 'conv.themeSwitched']) {
        assert.ok(!(k in pack), f + ' must drop the dead selection-toast key ' + k);
    }
}
console.log('PASS  no-selection-toasts(mobile): workspace/device/permission/skill/connector/theme selection no longer toasts; dead keys removed x12');

// 【2026-12-15 用户报障「移动端侧栏底部不要显示任何东西」】抽屉底栏（原「外观」太阳图标 + 分隔线）
// 整块删除，外观入口只在「我的 → 外观」。模板/脚本/样式三处一起断言，防止只删模板留下死代码
// 或行号式删除把邻居（menuVisible / handleBack 的 return false）带下去。
assert.ok(drawerSrc.indexOf('app-drawer__foot') < 0, 'drawer must not render a bottom foot row (user: nothing at the sidebar bottom)');
assert.ok(drawerSrc.indexOf("theme.title") < 0, 'drawer must not host the appearance sheet anymore');
assert.ok(drawerSrc.indexOf('__opt-glyph') < 0, 'drawer must drop the appearance-sheet glyph style');
assert.ok(drawerSrc.indexOf('const menuVisible: Ref<boolean> = ref<boolean>(false)') > 0, 'drawer must keep the long-press menu state');
assert.ok(drawerSrc.indexOf('themeSheetVisible') < 0, 'drawer must drop the appearance sheet state');
// 15-g) P2 词条 ×12 + 死 key 清理 + 新对话清附件
// 【2026-11-30】permDenied / heicUnsupported / unsupported / tooLarge 的 toast 已全部移除：
// attach-picker 改为静默 + console 日志，这四个 key 不再上屏 → 死 key，12 语言一并清理。
for (const f of langFiles) {
    const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const k of ['home.run.permDefault', 'home.run.permDefaultDesc', 'home.run.permFull', 'home.run.permFullDesc']) {
        assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
    }
    for (const k of ['home.msg.tooLarge', 'home.msg.permDenied', 'home.plus.heicUnsupported', 'home.plus.unsupported',
        'home.plus.tooMany', 'home.plus.tooBig', 'home.plus.totalTooBig', 'home.plus.readFailed']) {
        assert.ok(!(k in pack), f + ' must drop the dead toast key ' + k);
    }
    assert.ok(!('home.run.permissionHint' in pack), f + ' must drop the dead permissionHint key');
}

// 15-g3) 【2026-11-30 用户明令】移动端无 toast：业务源码（pages/components/hooks/utils/App.uvue）
// 不得再出现 uni.showToast。仅允许两类弹窗保留（uni.showModal）：语音权限永久被拒的「去设置」
// 引导、「允许完全访问」二次确认。uni_modules 三方库与 build/ 脚本不在扫描范围。
{
    const toastFiles = [];
    const appRootNoToast = path.join(__dirname, '..');
    (function walk(d) {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, ent.name);
            if (ent.isDirectory()) {
                if (['node_modules', 'uni_modules', 'unpackage', 'build', '.git'].includes(ent.name)) continue;
                walk(p);
            } else if (/\.(uvue|ts|uts)$/.test(ent.name) && !/\.d\.ts$/.test(ent.name)) {
                if (/uni\.showToast\(/.test(fs.readFileSync(p, 'utf8'))) toastFiles.push(path.relative(appRootNoToast, p));
            }
        }
    })(appRootNoToast);
    assert.deepEqual(toastFiles, [], 'mobile must not call uni.showToast anywhere (user: no toasts); offenders: ' + toastFiles.join(', '));
    const appUvue = fs.readFileSync(path.join(appRootNoToast, 'App.uvue'), 'utf8');
    assert.ok(!/firstBackTime/.test(appUvue) && !/uni\.exit\(\)\s*\}\s*\}\s*\)/.test(appUvue.slice(appUvue.indexOf('onLastPageBackPress'), appUvue.indexOf('onLastPageBackPress') + 400).replace(/uni\.exit\(\)/, '')),
        'the double-back-to-exit toast must stay gone (last-page back now exits directly)');
    // attach-picker：取消按 errCode 判（errMsg 只兜底）——旧实现 errMsg 不含 cancel 时
    // 「没拍照直接返回」会被误判成权限被拒并弹 toast（用户报障真因）
    assert.ok(/function isUserCancel/.test(picker) && /code === 1101001/.test(picker),
        'attach-picker must detect user cancel by errCode 1101001 (errMsg wording is unreliable on Android)');
    assert.ok(!/uni\.showToast/.test(picker), 'attach-picker must be toast-free');
    // manifest：CAMERA 权限必须与 RECORD_AUDIO 同层（app-android.distribute.permissions）
    assert.ok(androidNode.distribute.permissions.some((p) => typeof p === 'string'
        && /<uses-permission\s+android:name="android\.permission\.CAMERA"\s*\/>/.test(p)),
        'CAMERA must live under app-android.distribute.permissions as a <uses-permission/> XML fragment (camera attach path)');
    console.log('PASS  no-toasts(mobile): zero uni.showToast in app code x' + toastFiles.length + ', camera cancel by errCode, CAMERA permission declared, dead toast keys removed x12');
}
assert.ok(/pendingAttachments\.value = \[\]/.test(extractBlockHome('function onNewChat(')),
    'new chat must clear the welcome-side pending attachments');

// 15-g2) 聊天态头部「新建」必须沿用当前会话工作空间（用户报障：历史任务里点新建默认回「对话」，每次都要手动切）
{
    const chatNew = extractBlockFrom(chatSrc, 'function onNewChat(');
    assert.ok(/emit\('new-chat', conv != null && conv\.workspace !== DEFAULT_WORKSPACE \? conv\.workspace : ''\)/.test(chatNew),
        'app-chat onNewChat must emit new-chat with the active conversation workspace root (empty = global)');
    assert.ok(/\(e: 'new-chat', root: string\): void/.test(chatSrc),
        'app-chat new-chat emit must be typed with a root payload (vapor: typed emits)');
    const homeNew = extractBlockHome('function onNewChat(');
    assert.ok(/function onNewChat\(inheritRoot: string = ''\)/.test(homeNew),
        'home onNewChat must default inheritRoot to empty so the drawer big button still resets to the global workspace');
    assert.ok(/env\.beginNewSession\(true\)[\s\S]*if \(inheritRoot\.length > 0 && useWorkspaces\(\)\.projects\.value\.some\(\(item: WorkspaceOption\): boolean => item\.root === inheritRoot\)\) \{\s*env\.setWorkspace\(inheritRoot\)/.test(homeNew),
        'home onNewChat must reset via beginNewSession(true) first, then override to the inherited root only when it is still in the project list (removed project -> fall back to global, no ghost root)');
    assert.ok(!/uni\.showToast/.test(homeNew),
        'home onNewChat must not toast when the inherited workspace is gone (user: no toast for this fallback)');
    // 抽屉大按钮 / 侧栏＋语义不变：大按钮复位回「对话」，侧栏＋显式挂到该空间
    assert.ok(/@click="onNewChat"/.test(drawerSrc) && /emit\('new-chat'\)/.test(drawerSrc),
        'drawer big button must still emit new-chat without payload (reset to global)');
    assert.ok(/function onNewInWorkspace\(root: string\)[\s\S]*onNewChat\(\)[\s\S]*env\.setWorkspace\(root\)/.test(homeSrc),
        'sidebar workspace + must still reset first then set the explicit workspace');
    // 聊天态入口：两处 app-chat（宽屏/窄屏）都必须绑到同一个 onNewChat（事件 payload 透传）
    const chatBinds = homeSrc.match(/<app-chat[^>]*@new-chat="onNewChat"/g) || [];
    assert.ok(chatBinds.length === 2, 'both app-chat instances must bind @new-chat="onNewChat" (got ' + chatBinds.length + ')');
    console.log('PASS  new-chat-inherit-workspace(mobile): chat header new-chat carries the active workspace root; drawer big button still resets to global');
}

// 15-h) P1-4/8 桌面壳：恢复销账清槽位 + ack 只认本轮 + 无 id 帧尾文本兜底
// （2026-12-03 旧壳 gourd-ai-tauri 已整体删除，desktop/ui 为唯一源）
for (const shell of ['..\\..\\gourd-work\\desktop\\ui\\js\\app-streaming.js']) {
    const desktop = fs.readFileSync(path.join(__dirname, shell), 'utf8');
    assert.ok(/var isCurrentSend = recovered\.clientMessageId === sess\._pendingClientMessageId/.test(desktop),
        shell + ': recovery echo must distinguish the current send from stale ids');
    assert.ok(/if \(isCurrentSend\) \{\r?\n\s*sess\._pendingClientMessageId = null;/.test(desktop),
        shell + ': recovery must clear the slot and only confirm ack for the current send');
    assert.ok(/_lastSentWireText/.test(desktop),
        shell + ': id-less user frames need the tail-text fallback for old bundled UIs');
}
console.log('PASS  review-fixes: per-session permission codes, foreign-frame rendering, attach restore/mutex/HEIC, id-based rollback, submit rollback guards, desktop recovery settlement');

// 16) vue-i18n esm-bundler 告警治理：旗标必须字面量化（define + transform 双保险），
//     否则 9.x initFeatureFlags() 在 dev 下必打 "You are running the esm-bundler build" 告警。
{
    const viteCfg = fs.readFileSync(path.join(__dirname, '..', 'vite.config.js'), 'utf8');
    assert.ok(/__VUE_I18N_FULL_INSTALL__:\s*true/.test(viteCfg), 'define must keep the vue-i18n full-install flag');
    assert.ok(/__VUE_I18N_LEGACY_API__:\s*false/.test(viteCfg), 'legacy flag must stay false (locale/i18n.ts uses legacy:false)');
    assert.ok(/__VUE_I18N_PROD_DEVTOOLS__:\s*false/.test(viteCfg), 'prod devtools flag must stay false');
    // 【2026-12-10 真机实证黑屏根因的回归锁】
    // @intlify/core-base 9.14.4 的 esm-bundler 产物里有**裸引用**
    //   `if ((__INTLIFY_JIT_COMPILATION__ && !__INTLIFY_DROP_MESSAGE_COMPILER__))`
    // 只有第一处 `typeof __INTLIFY_JIT_COMPILATION__ !== 'boolean'` 有守卫 → 一旦这个旗标
    // 没被 define/transform 替换成字面量，打包出的 app-service.js 在**求值阶段**直接抛
    //   ReferenceError: __INTLIFY_JIT_COMPILATION__ is not defined
    // （MuMu logcat 实测：V8JSException Evaluate app-service），整个应用脚本挂掉 →
    // 表现为「启动图卡很久 → 长时间黑屏」。define 与 transform 必须同时覆盖。
    assert.ok(/__INTLIFY_JIT_COMPILATION__:\s*false/.test(viteCfg),
        'define must literalize __INTLIFY_JIT_COMPILATION__ (bare reference in @intlify crashes app-service → black screen)');
    assert.ok(/\.replace\(\/\\b__INTLIFY_JIT_COMPILATION__\\b\/g,\s*'false'\)/.test(viteCfg),
        'the transform fallback must also replace __INTLIFY_JIT_COMPILATION__ (HBuilderX define coverage is not guaranteed)');
    assert.ok(/__INTLIFY_PROD_DEVTOOLS__:\s*false/.test(viteCfg) || /__INTLIFY_PROD_DEVTOOLS__\b.*'false'/.test(viteCfg),
        'prod devtools flag for @intlify must stay false');
    assert.ok(/vueI18nFeatureFlags/.test(viteCfg) && /enforce:\s*'pre'/.test(viteCfg),
        'the transform-layer fallback plugin must stay registered (HBuilderX define coverage is not guaranteed)');

    // 行为级验证：对项目真实安装的 vue-i18n 产物跑插件同款替换，替换后 initFeatureFlags 不得再告警。
    // vm 沙箱剥掉 import/export（该函数只依赖旗标与 console/process），避免 ESM 依赖装填。
    // （vm 已在文件顶层 require('node:vm')，这里再写一次 const vm = require('vm') 只是块内遮蔽）
    const distFile = path.join(__dirname, '..', 'node_modules', 'vue-i18n', 'dist', 'vue-i18n.esm-bundler.js');
    if (fs.existsSync(distFile)) {
        // vue-i18n 9.1x 起 esm-bundler.js 可能只是一个 re-export shim
        // （36B: export * from '../dist/vue-i18n.mjs'），initFeatureFlags 实际搬到了
        // 目标文件。跟随一次相对 re-export，避免在依赖小版本漂移时误报「版本漂移」。
        let raw = fs.readFileSync(distFile, 'utf8');
        const reExport = raw.match(/export\s+\*\s+from\s+['"]([^'"]+)['"]/);
        if (raw.indexOf('function initFeatureFlags()') === -1 && reExport) {
            const resolved = path.resolve(path.dirname(distFile), reExport[1]);
            if (fs.existsSync(resolved)) raw = fs.readFileSync(resolved, 'utf8');
        }
        const start = raw.indexOf('function initFeatureFlags()');
        assert.ok(start !== -1, 'installed vue-i18n must still expose initFeatureFlags (version drift?)');
        let depth = 0, seen = false, end = -1;
        for (let i = raw.indexOf('{', start); i < raw.length; i++) {
            const c = raw[i];
            if (c === '{') { depth++; seen = true; }
            else if (c === '}') { depth--; if (seen && depth === 0) { end = i + 1; break; } }
        }
        const fnSrc = raw.slice(start, end);
        // vue-i18n 9.14+ 上游已从 initFeatureFlags 移除 esm-bundler 告警
        // （函数体变成纯 flag 赋值，不再 console.warn）。此时「基线必须复现告警」
        // 的前提不再成立；改校验等价静态不变量（旗标被字面量化 + 死函数体可置空），
        // 这正是 vueI18nFeatureFlags 插件真正要保证的东西。
        const upstreamWarns = fnSrc.includes('esm-bundler build of vue-i18n');
        // 与 vite.config.js 的 vueI18nFeatureFlags 插件同款两步：旗标字面量化 + 死函数体置空
        const replaceFlags = (s) => s
            .replace(/\b__VUE_I18N_FULL_INSTALL__\b/g, 'true')
            .replace(/\b__VUE_I18N_LEGACY_API__\b/g, 'false')
            .replace(/\b__VUE_I18N_PROD_DEVTOOLS__\b/g, 'false')
            .replace(/\b__INTLIFY_PROD_DEVTOOLS__\b/g, 'false')
            .replace(/function initFeatureFlags\(\)\s*\{[\s\S]*?\n\}/, 'function initFeatureFlags() {}');
        const runFlags = (src) => {
            const warns = [];
            const sandbox = {
                console: { warn: (m) => warns.push(String(m)) },
                process: { env: { NODE_ENV: 'development' } },
                getGlobalThis: () => sandbox
            };
            vm.createContext(sandbox);
            vm.runInContext(src + '\ninitFeatureFlags();', sandbox);
            return warns;
        };
        if (upstreamWarns) {
          assert.ok(runFlags(fnSrc).some((w) => w.includes('esm-bundler build of vue-i18n')),
              'baseline: unreplaced flags must reproduce the warning (otherwise this check is meaningless)');
        }
        // 只字面量化不够：9.1.9 的告警条件是编译期常量 typeof true === 'boolean'，恒触发；
        // 必须连同死函数体一起置空（插件第二步），告警才真正消失。
        const flagsOnly = fnSrc
            .replace(/\b__VUE_I18N_FULL_INSTALL__\b/g, 'true')
            .replace(/\b__VUE_I18N_LEGACY_API__\b/g, 'false')
            .replace(/\b__VUE_I18N_PROD_DEVTOOLS__\b/g, 'false')
            .replace(/\b__INTLIFY_PROD_DEVTOOLS__\b/g, 'false');
        if (upstreamWarns) {
          assert.ok(runFlags(flagsOnly).some((w) => w.includes('esm-bundler build of vue-i18n')),
              '9.1.9 quirk: literal flags alone still warn — gutting the dead body is mandatory');
        } else {
          // 9.14+ 无告警版：插件负责替换的旗标必须已全部字面量化（define/transform 生效）。
          // 注意 initFeatureFlags 还引用 JIT/DROP_MESSAGE 两个旗标，它们不在插件替换清单里，
          // 只校验插件明确负责的那四个。
          assert.ok(!/__VUE_I18N_FULL_INSTALL__|__VUE_I18N_LEGACY_API__|__VUE_I18N_PROD_DEVTOOLS__|__INTLIFY_PROD_DEVTOOLS__/.test(flagsOnly),
              'literal flags must be fully replaced by the feature-flags plugin');
        }
        assert.ok(runFlags(replaceFlags(fnSrc)).length === 0,
            'after literal replacement + dead-body removal initFeatureFlags must not warn');
        assert.ok(/function initFeatureFlags\(\)\s*\{\}/.test(replaceFlags(fnSrc)),
            'the dead-body removal must actually neutralize the function');
    }
}
console.log('PASS  i18n-flags: vue-i18n esm-bundler feature flags literalized (define + pre-transform fallback), warning reproduced then silenced on the installed dist');

// ===== 17) 运行中任务「一直思考中 / 消息不加载」：replay 补帧不得静默截断 =====
// 真因（2026-11 报障）：replayFrom 40 页硬上限（2 万帧）静默截断——长任务流轻松
// 超限（内核注释实测单文件 115k 行）；截断后 rebuildHistory 照样 return true、
// probeRunning 因 running=true 早退，中间整段历史永久缺失，尾部 live 帧只往
// 「思考中」占位上贴。修复三件套：无页数上限（零进展护栏）、失败可感知（返回
// boolean + 退避重试）、快照降级后游标对齐（tail=1 拿全文件 latestSeq）。
(async () => {
    const ts = require('typescript');
    const stripTs = (s) => ts.transpileModule(s, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None }
    }).outputText;
    const stripComments17 = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const hookPath17 = path.join(__dirname, '..', 'hooks', 'useConversations.ts');
    const replayFnSrc = extractBlock('async function replayFrom(');

    // 形态断言：硬上限不得回潮；必须返回成败；零进展护栏必须在
    assert.ok(!/page < 40/.test(replayFnSrc), 'the 40-page hard cap must not regress (silent truncation was the bug)');
    assert.ok(/Promise<boolean>/.test(replayFnSrc), 'replayFrom must report success/failure to its callers');
    assert.ok(/pageMax <= cursorSeq/.test(replayFnSrc), 'a zero-progress guard must replace the page cap');
    // 【2026-12-22 回前台补帧合帧】After 端点是「逐 token 原始 delta」，切后台两小时回前台实测
    // 88,336 帧 / 19 页（真实会话 work-mwpzflnn 最后 2 小时）逐帧 consumeFrame：block.body += delta
    // 的 O(L) 整段复制 + previewOf 找换行 → 后台越久越卡、杀进程重进（rounds=1 合帧）又好了。
    // 必须在补帧页内按内核 Rounds 同一判据（同 kind + 同 owner）合帧后再消费。
    assert.ok(/r\.members > 1/.test(replayFnSrc) && /head\['text'\] = r\.parts\.join\(''\)/.test(replayFnSrc)
        && /fieldString\(a, 'invocationId'\)/.test(replayFnSrc),
        'replayFrom must coalesce consecutive same-owner text/reason deltas (kernel DeltaRun::flush 同判据) before consumeFrame');
    /* 【codereview P1 · 2026-12-23】合帧的组文本必须是「string[] 分片 + 一次 join('')」，
       不能是 `runText += delta` 累加：UTS→Kotlin 的 String 不可变，`+=` 与上一版要消灭的
       `block.body += delta` 是同一笔 O(L²) 整段复制（8.8 万帧 / 51.9 万字符 ≈ 230 亿字符拷贝）。
       Node/V8 的 rope 把这一项掩盖成 45ms，真机照旧卡——所以这条锁必须钉在「不是 +=」上。 */
    assert.ok(!/\+=\s*fieldString\(frame, 'text'\)/.test(replayFnSrc) && /run\.parts\.push\(/.test(replayFnSrc),
        'the coalescing run text must accumulate into string[] parts and join once (a += loop over 88k deltas is the same O(L^2) copy the fix exists to remove)');
    // 组状态是普通对象、逐字段比对（不拼 owner 串、不改写闭包捕获的 let）
    assert.ok(/type DeltaRunState = \{/.test(SRC) && /const sameDeltaOwner = \(r: DeltaRunState/.test(replayFnSrc)
        && /const flushDeltaRun = \(r: DeltaRunState\)/.test(replayFnSrc),
        'the coalescing run state must live in a plain object passed as a parameter (DeltaRunState) and compare owner fields one by one');
    // previewOf 限窗不得「无换行即收工」：那一窗没可见内容还要往前/往后一窗找，否则预览会被丢空
    const previewFnSrc = extractBlock('function previewOf(');
    assert.ok(!/if \(nl < 0\) break/.test(previewFnSrc) && /if \(floor === 0\) break/.test(previewFnSrc)
        && /if \(cap >= text\.length\) break/.test(previewFnSrc),
        'previewOf must walk to the next window when a 4096-char window holds no newline and no visible line (a blank window must not blank the preview)');
    const rebuildFn = extractBlock('async function rebuildHistory(');
    assert.ok(/Promise<HistoryResult>/.test(rebuildFn), 'rebuildHistory must report full/partial replay state');
    assert.ok(/return \{ ok: ok, degraded: !ok \} as HistoryResult/.test(rebuildFn),
        'partial replay must be preserved instead of being replaced by a text snapshot');
    const loadInnerHistory = extractBlockFrom(fs.readFileSync(hookPath17, 'utf8'), 'function loadMessagesInner(');
    // 【2026-11-26 新契约】用户明确要求任何形态都不得出现黄色降级警告：
    // loadMessagesInner 不再写 markDegradedHistory；部分内容保留语义不变
    // （hasReplayContent 为真时绝不降级快照），空正文由收口回填兜底（S14/第19节）。
    assert.ok(!/markDegradedHistory\(id\)/.test(loadInnerHistory),
        'the degraded yellow notice must not be written from the load path (user requirement: zero warnings)');
    assert.ok(/hasReplayContent\(conversationOf\(id\)\)/.test(loadInnerHistory) && /await loadTextSnapshot\(id\)/.test(loadInnerHistory),
        'text snapshot is only allowed when no replay content was rendered');
    assert.ok(!/for \(;;\)/.test(rebuildFn), 'rebuildHistory must NOT serially back-page the whole history before first paint (the extreme-slowness bug)');
    // 【2026-12 首屏非阻塞重构】probeRunning 变成单飞包装（返回在途 Promise），
    // 真正的探测体改名 probeRunningInner：下面的委托/轻量探针断言随之指向内层实现。
    const probeRunFn = extractBlock('async function probeRunningInner(');
    // 补帧失败退避重试/看门狗武装现在位于 attachRemoteRun（probeRunning 命中后委托的
    // 唯一接管实现；2026-11-27 远端新轮接管重构抽出）
    const attachRunFn = extractBlock('function attachRemoteRun(');
    assert.ok(/scheduleResumeRetry\(id\)/.test(attachRunFn), 'attachRemoteRun must schedule backoff retry when the catch-up fails');
    assert.ok(/attachRemoteRun\(id, data\)/.test(probeRunFn), 'probeRunning must delegate the attach to attachRemoteRun');
    // 探针必须轻量：afterSeq=0 全文件扫描的 After 探针在长流上秒级（卡首屏第二真因）。
    // 先剥注释：函数头注释里引用了旧探针字符串作对比说明。
    const probeCode = stripComments17(probeRunFn);
    assert.ok(/&rounds=1/.test(probeCode) && !/afterSeq=0&limit=1/.test(probeCode),
        'probeRunning must use the bounded rounds=1 probe, not the whole-file After scan');
    // 看门狗：done 帧丢失（旧桌面中转不建 gate 订阅）时周期对账内核 running 态
    assert.ok(/armRunWatchdog\(id\)/.test(attachRunFn), 'attachRemoteRun must arm the run watchdog (lost done frames would pin the spinner forever)');
    const snapFn = stripComments17(extractBlock('async function loadTextSnapshot('));
    assert.ok(/&rounds=1/.test(snapFn), 'the snapshot fallback must align the cursor via a rounds=1 probe (Rounds-mode latestSeq spans the whole file)');
    assert.ok(!/afterSeq=-1&limit=1/.test(snapFn), 'After-mode latestSeq is page-bound — using it for alignment would skip the middle');
    // 终态/删除/设备切换必须撤重试定时器（防泄漏与跨设备补帧）
    for (const fn of ['function markStopped(', 'function failSend(', 'function removeConversation(']) {
        assert.ok(/cancelResumeRetry\(id\)/.test(extractBlock(fn)), fn + ' must cancel pending resume retries');
    }
    // 看门狗与重试同生命周期：cancelResumeRetry 撤看门狗；设备切换清全部看门狗/翻页链
    assert.ok(/cancelRunWatchdog\(id\)/.test(extractBlock('function cancelResumeRetry(')),
        'cancelResumeRetry must also cancel the run watchdog (same lifecycle)');
    assert.ok(/runWatchdogs\.clear\(\)/.test(extractBlock('function resetForDeviceChange(')),
        'device switch must clear all run watchdogs');
    assert.ok(/earlierEpoch \+= 1/.test(extractBlock('function resetForDeviceChange(')),
        'device switch must invalidate in-flight earlier-round paging (stale pages must not prepend into the new device\'s conversations)');
    // 补帧单飞：并发触发（resumed/刷新/看门狗/重试）共享同一 Promise，绝不交错消费游标
    const catchUpSrc = extractBlock('function catchUpFrames(');
    assert.ok(/catchingUp\.get\(id\)/.test(catchUpSrc) && /catchingUp\.set\(id, task\)/.test(catchUpSrc),
        'catch-up must be single-flight (two concurrent replayFrom runs interleave the monotonic cursor and lose frames)');
    assert.ok(/resumeRetryTimers\.clear\(\)/.test(extractBlock('function resetForDeviceChange(')),
        'device switch must clear all resume retry timers');

    // 行为级验证：真实源码 + 可控内核桩（复刻 chat_replay After 分支契约：
    // seq > afterSeq、limit 截断、hasMore = total_after > 本页数）。
    // 单页帧数上限是具名常量（2026-12 由 500 放大到 5000，减少串行往返）：从源码里读，
    // 场景按它推页数，避免常量再变时锁与实现各说各话。
    const afterPageMatch = /const AFTER_PAGE_FRAMES: number = (\d+)/.exec(SRC);
    assert.ok(afterPageMatch != null, 'replayFrom must page with the named AFTER_PAGE_FRAMES constant');
    const AFTER_PAGE = Number(afterPageMatch[1]);
    const mkEnv = (totalFrames, opts) => {
        const o = opts || {};
        const consumed = [];
        const requests = [];
        const cursor = { lastSeq: 0, runId: '', startedAt: 0 };
        const buffers = new Map();
        const running = new Set();
        const historyReplay = new Set();
        let failAt = o.failAt || 0; // 第 N 次请求返回非 200（一次性）
        let calls = 0;
        const env = {
            REPLAY_MAX_BYTES: 8 * 1024 * 1024,
            conversationOf: () => ({ id: 's', messages: [] }),
            request: async (_m, _p, query) => {
                calls++;
                requests.push(query);
                if (failAt > 0 && calls === failAt) return { code: 502 };
                // 【codereview 2026-12-23】整页原样给出（合帧分组用例自带帧序列），一页收口
                if (o.rawEvents) return { code: 200, data: { events: o.rawEvents, hasMore: false, running: false, runId: 'r1', latestSeq: 0 } };
                const after = Number(/afterSeq=(-?\d+)/.exec(query)[1]);
                const limit = Number(/limit=(\d+)/.exec(query)[1]);
                const events = [];
                let total = 0;
                // 真实流首帧 eventSeq=0（rebuildHistory 用 -1 就是为了含它）
                for (let seq = Math.max(0, after + 1); seq <= totalFrames; seq++) {
                    total++;
                    if (events.length < limit) events.push({ type: 'text', eventSeq: seq, text: 'x' });
                }
                return { code: 200, data: { events, hasMore: total > events.length, running: o.running !== false, runId: 'r1', latestSeq: events.length ? events[events.length - 1].eventSeq : after } };
            },
            kernelOk: (b) => String(b.code) === '200',
            rootOf: () => '',
            // 【2026-12-22】消费账本改记「帧对象」：合帧后要按 text 字符总量对账（不再按帧数）
            consumeFrame: (_id, f) => { consumed.push(f); if (f.eventSeq > cursor.lastSeq) cursor.lastSeq = f.eventSeq; },
            // 【2026-11-26】replayFrom 的帧循环改走逐帧隔离包装：env 必须注入它
            safeConsumeFrame: (id, f) => { consumed.push(f); if (f.eventSeq > cursor.lastSeq) cursor.lastSeq = f.eventSeq; },
            cursorOf: () => cursor,
            fieldString: (obj, k) => (obj && typeof obj[k] === 'string') ? obj[k] : '',
            replayBuffers: buffers,
            running, historyReplay,
            lastAiMessage: () => null,
            closeBatch: () => {}, compactTurn: () => {}, turnStateOf: () => ({}),
            // 【2026-12 补齐】迟到守卫改认「设备/历史代次/补帧代次」后，replayFrom
            // 新增了这些绑定；缺一个就会 ReferenceError，锁直接跑不到断言。
            useDevices: () => ({ activeDeviceId: { value: 'dev-1' } }),
            historyEpochs: new Map(),
            catchUpRunEpochs: new Map(),
            // 单页帧数上限现在是具名常量（500 → 5000），抽出的源码里必须带上它。
            AFTER_PAGE_FRAMES: AFTER_PAGE,
            settleLoadingHeadsOf: () => {}, unmarkRunning: () => {}, cancelResumeRetry: () => {},
            fillMissingFinalText: () => {}, settleOrphanLids: () => {},
            t: (k) => k
        };
        const fn = new Function(...Object.keys(env),
            stripTs(replayFnSrc) + '; return replayFrom;')(...Object.values(env));
        return { fn, consumed, requests, cursor, buffers, running, calls: () => calls };
    };

    // a) 5 万帧长流（101 页）必须全部拉回：旧 40 页上限在 2 万帧处静默截断
    {
        const e = mkEnv(50000);
        const ok = await e.fn('s', -1);
        assert.equal(ok, true, 'a 100+-page stream must complete');
        // 【2026-12-22 补帧合帧】每页 5000 个同 owner 的 text delta 合成 1 帧（50001 帧 / 5000
        // = 11 页 → 11 次 consumeFrame）；断言口径从「帧数」改成「字符总量 + 游标」——合帧不得
        // 吞字/重字，游标仍必须推到真尾（合帧帧 eventSeq = 组内最大 seq）。
        assert.equal(e.consumed.length, 11, '50001 same-owner deltas must coalesce to one frame per page (11 pages), not 50001 consumes');
        assert.equal(e.consumed.reduce((n, f) => n + String(f.text || '').length, 0), 50001,
            'coalescing must preserve every delta character (no lost / duplicated text)');
        assert.equal(e.cursor.lastSeq, 50000, 'the cursor must reach the true tail');
        assert.ok(!e.buffers.has('s'), 'the live buffer must be released on completion');
    }
    // b) 中途单页失败：返回 false、游标停在已消费处、缓冲必须撤掉（可重试续拉）
    {
        // 失败必须落在第 3 页：总帧数取「两页满页 + 2000」，页数与单页上限无关。
        const total = AFTER_PAGE * 2 + 2000;
        const e = mkEnv(total, { failAt: 3 });
        const ok = await e.fn('s', -1);
        assert.equal(ok, false, 'a mid-stream page failure must be reported, not swallowed');
        assert.equal(e.cursor.lastSeq, AFTER_PAGE * 2 - 1, 'the cursor must stay at the last consumed frame so a retry can resume');
        assert.ok(!e.buffers.has('s'), 'the buffer must be released even on failure');
        const ok2 = await e.fn('s', e.cursor.lastSeq);
        assert.equal(ok2, true, 'the retry must resume from the cursor and complete');
        assert.equal(e.cursor.lastSeq, total, 'the retry must run the cursor to the true tail');
        assert.equal(e.consumed.reduce((n, f) => n + String(f.text || '').length, 0), total + 1,
            'resume must not lose or duplicate deltas (seq 0..total)：合帧后按字符总量对账');
    }
    // c) 零进展病态流（hasMore=true 但整页无有效 seq）：护栏必须退出而不是死循环
    {
        const consumed = [];
        const buffers = new Map();
        const cursor = { lastSeq: 0, runId: '', startedAt: 0 };
        let calls = 0;
        const env = {
            REPLAY_MAX_BYTES: 8 * 1024 * 1024,
            conversationOf: () => ({ id: 's' }),
            request: async () => { calls++; return { code: 200, data: { events: [{ type: 'text' }], hasMore: true, running: true } }; },
            kernelOk: () => true, rootOf: () => '',
            consumeFrame: (_id, f) => consumed.push(f),
            safeConsumeFrame: (_id, f) => consumed.push(f),
            cursorOf: () => cursor, fieldString: () => '',
            replayBuffers: buffers, running: new Set(), historyReplay: new Set(),
            useDevices: () => ({ activeDeviceId: { value: 'dev-1' } }),
            historyEpochs: new Map(), catchUpRunEpochs: new Map(),
            AFTER_PAGE_FRAMES: AFTER_PAGE,
            settleLoadingHeadsOf: () => {}, unmarkRunning: () => {}, cancelResumeRetry: () => {},
            fillMissingFinalText: () => {}, settleOrphanLids: () => {},
            lastAiMessage: () => null, closeBatch: () => {}, compactTurn: () => {}, turnStateOf: () => ({}), t: (k) => k
        };
        const fn = new Function(...Object.keys(env), stripTs(replayFnSrc) + '; return replayFrom;')(...Object.values(env));
        const ok = await fn('s', -1);
        assert.equal(ok, false, 'a zero-progress pathological stream must bail out');
        // 首页 afterSeq=-1 时 pageMax(0)>-1 会再拉一页；第二页 0<=0 零进展即退出
        assert.equal(calls, 2, 'the guard must stop at the first non-advancing page (no infinite loop)');
        assert.ok(!buffers.has('s'), 'the buffer must be released on the guard exit');
    }
    // c-2) 合帧的分组口径（codereview 2026-12-23 · 行为级）：同 owner 连续 delta 合 1 帧
    //      （text 按序拼接 + eventSeq 取组内最大），owner 一变（子代理/不同 kind/不同 phase）
    //      或遇到非 delta 帧就另起一帧；总字符数与帧序不得变。
    {
        const raw = [
            { type: 'text', eventSeq: 1, runId: 'r1', text: 'a' },
            { type: 'text', eventSeq: 2, runId: 'r1', text: 'b' },
            { type: 'text', eventSeq: 3, runId: 'r1', args: { agentName: 'A', invocationId: 'i1' }, text: 'c' },
            { type: 'text', eventSeq: 4, runId: 'r1', args: { agentName: 'A', invocationId: 'i1' }, text: 'd' },
            { type: 'reason', eventSeq: 5, runId: 'r1', phase: 'think', text: 'e' },
            { type: 'reason', eventSeq: 6, runId: 'r1', phase: 'think', text: 'f' },
            { type: 'action_start', eventSeq: 7, runId: 'r1', toolName: 'bash', args: { command: 'ls' } },
            { type: 'text', eventSeq: 8, runId: 'r1', text: 'g' },
            // 不同 run：即使 kind/args 一样也必须另起一帧（不能把上一轮的正文并进来）
            { type: 'text', eventSeq: 9, runId: 'r2', text: 'h' }
        ];
        const e = mkEnv(0, { rawEvents: raw });
        const ok = await e.fn('s', 0);
        assert.equal(ok, true, 'the grouping page must complete');
        const got = e.consumed.map((f) => f.type + ':' + f.eventSeq + ':' + String(f.text || '')).join(' | ');
        assert.equal(got, 'text:2:ab | text:4:cd | reason:6:ef | action_start:7: | text:8:g | text:9:h',
            'same-owner deltas coalesce (head text joined + max eventSeq), a different owner/kind or a non-delta frame starts a new frame');
        assert.equal(e.cursor.lastSeq, 9, 'the cursor must land on the last consumed seq');
    }
    // d) 退避重试节奏：1s×2 封顶 30s、单飞、终态撤单（真实源码 scheduleResumeRetry）
    {
        const schedSrc = extractBlock('function scheduleResumeRetry(');
        const cancelSrc = extractBlock('function cancelResumeRetry(');
        const clearOnlySrc = extractBlock('function clearResumeRetryOnly(');
        const afterOkSrc = extractBlock('function afterCatchUpOk(');
        const timers = new Map(); const counts = new Map();
        let now = 0; let nextHandle = 1; const scheduled = [];
        const running = new Set(['s']);
        let replayResult = false; const replayCalls = [];
        let watchdogCancelled = 0; let watchdogArmed = 0;
        const env = {
            resumeRetryTimers: timers, resumeRetryCounts: counts,
            clearTimeout: (h) => { const i = scheduled.findIndex((x) => x.handle === h); if (i >= 0) scheduled.splice(i, 1); },
            setTimeout: (cb, delay) => { const h = nextHandle++; scheduled.push({ handle: h, cb, at: now + delay }); return h; },
            running, conversationOf: () => ({ id: 's' }),
            cursorOf: () => ({ lastSeq: 42 }),
            // 2026-11-24 单飞重构：重试链统一走 catchUpFrames（内部仍是 replayFrom）
            catchUpFrames: async (id) => { replayCalls.push(42); return replayResult; },
            // cancelResumeRetry 现在同时撤运行态看门狗（done 帧丢失自愈链）
            cancelRunWatchdog: () => { watchdogCancelled++; },
            armRunWatchdog: () => { watchdogArmed++; },
        };
        const api = new Function(...Object.keys(env),
            stripTs(cancelSrc + '\n' + clearOnlySrc + '\n' + afterOkSrc + '\n' + schedSrc) + '; return { scheduleResumeRetry, cancelResumeRetry };')(...Object.values(env));
        api.scheduleResumeRetry('s');
        api.scheduleResumeRetry('s'); // 单飞：已有定时器等就不叠加
        assert.equal(scheduled.length, 1, 'retry scheduling must be single-flight');
        assert.equal(scheduled[0].at, 1000, 'first retry backs off 1s');
        // 连续失败 7 轮：1,2,4,8,16,30,30（封顶）
        const delays = [1000];
        for (let round = 0; round < 6; round++) {
            const job = scheduled.shift(); now = job.at; job.cb();
            await Promise.resolve(); await Promise.resolve();
            if (scheduled.length) delays.push(scheduled[0].at - now);
        }
        assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000], 'backoff must double and cap at 30s (desktop scheduleStreamingRecovery parity)');
        assert.ok(replayCalls.every((s) => s === 42), 'each retry must resume from the persisted cursor');
        // 成功后不再排；终态撤单后定时器清零
        replayResult = true;
        watchdogArmed = 0; watchdogCancelled = 0;
        const job = scheduled.shift(); now = job.at; job.cb();
        await Promise.resolve(); await Promise.resolve();
        assert.equal(scheduled.length, 0, 'a successful catch-up must stop the retry chain');
        // 【2026-12-11 报障回归锁】补帧成功 ≠ 会话终态：仍在 running 的会话，
        // 运行看门狗必须【保持在位】。旧实现在这里调 cancelResumeRetry 把看门狗一起撤掉
        // 且永不重武装 —— 之后 live 帧一漏收就彻底失聪（「跑久了不加载，只有计时在跳」）。
        assert.equal(watchdogCancelled, 0, 'a successful catch-up must NOT cancel the run watchdog of a still-running session');
        assert.equal(watchdogArmed, 1, 'a successful catch-up must guarantee the run watchdog is armed while the session is still running');
        api.scheduleResumeRetry('s');
        watchdogCancelled = 0;
        api.cancelResumeRetry('s');
        assert.equal(scheduled.length, 0, 'terminal states must be able to cancel a pending retry');
        assert.equal(watchdogCancelled, 1, 'the terminal-state cancel must still tear the run watchdog down');
    }
    /* ---------------- 22) 产物弹层：真实数据链路（禁止演示数据回流） ---------------- */
    {
        const appRoot = path.join(__dirname, '..');
        // a) 硬编码清单必须彻底消失：ARTIFACTS 常量删了，演示文件名也不许再出现在源码里
        const dataSrc = fs.readFileSync(path.join(appRoot, 'data', 'app-data.ts'), 'utf8');
        assert.ok(!/export const ARTIFACTS/.test(dataSrc), 'the demo ARTIFACTS table must be gone');
        for (const demo of ['信息架构梳理.md', '首页与侧栏结构图.png', 'gwork-mobile-v3.html']) {
            assert.ok(dataSrc.indexOf(demo) === -1, 'demo artifact row must not come back: ' + demo);
        }
        const chatSrc = fs.readFileSync(path.join(appRoot, 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        assert.ok(!/ARTIFACTS/.test(chatSrc), 'app-chat must not import the demo artifact table');

        // b) 数据源必须是与桌面同源的内核端点，且只读（绝无 undo/reapply/write）
        const hookPath = path.join(appRoot, 'hooks', 'useArtifacts.ts');
        const hookSrc = fs.readFileSync(hookPath, 'utf8');
        assert.ok(/\/web\/chat\/changes\/session/.test(hookSrc),
            'artifacts must come from /web/chat/changes/session (desktop task-monitor parity)');
        // 注释里为了解释「不调写接口」必然会提到路径名，故先剥注释再断言
        const hookCode = stripComments(hookSrc);
        for (const banned of ['changes/undo', 'changes/reapply', 'filer/write']) {
            assert.ok(hookCode.indexOf(banned) === -1, 'mobile artifacts are read-only: ' + banned + ' must not be called');
        }
        assert.ok(/conv\.workspace === DEFAULT_WORKSPACE \? '' : conv\.workspace/.test(hookSrc),
            'the session workspace root must be forwarded as cwd for the ledger query');

        // c) parseArtifacts 纯函数执行：字段判型 + A/M/D + 图片判定 + 坏帧降级
        const tsArt = require('typescript');
        const stripTsArt = (s) => tsArt.transpileModule(s, {
            compilerOptions: { target: tsArt.ScriptTarget.ES2020, module: tsArt.ModuleKind.None }
        }).outputText;
        // 逐个函数块抽出来拼成一个模块源码，再把 export  前缀去掉（TS 转译后会残留
        // exports.x = x，直接给 new Function 会 ReferenceError），最后一次转译成 JS 执行。
        const hookModuleSrc = [
            'const IMAGE_EXTS = ' + hookSrc.match(/const IMAGE_EXTS[^=]*= (\[[^\]]*\])/)[1] + ';',
            extractBlockFrom(hookSrc, 'export function baseNameOf('),
            extractBlockFrom(hookSrc, 'export function extOf('),
            extractBlockFrom(hookSrc, 'function numOf('),
            extractBlockFrom(hookSrc, 'export function kindOf('),
            extractBlockFrom(hookSrc, 'export function parseArtifacts(')
        ].join('\n').replace(/^export /gm, '');
        const hookHelpers = new Function('fieldString', stripTsArt(hookModuleSrc) + '; return { parseArtifacts, baseNameOf, extOf, kindOf };')((obj, key) => { const v = obj == null ? null : obj[key]; return typeof v === 'string' ? v : ''; });
        const parsed = hookHelpers.parseArtifacts({ files: [
            { path: 'docs/信息架构梳理.md', changeType: 'MODIFIED', additions: 12, deletions: 3 },
            { path: 'img\\首页.png', changeType: 'ADDED', binary: true },
            { path: 'a/b.tsx', changeType: 'DELETED', additions: 0, deletions: 9 },
            { path: '' },
            {},
        ] });
        assert.equal(parsed.length, 3, 'pathless rows must be dropped, never rendered as broken cards');
        assert.deepEqual(parsed.map((r) => r.kind), ['M', 'A', 'D'], 'changeType must map to M/A/D badges');
        assert.equal(parsed[0].name, '信息架构梳理.md', 'the card title is the basename');
        assert.equal(parsed[0].ext, 'MD', 'the ext label must be upper-case');
        assert.equal(parsed[1].name, '首页.png', 'both / and \\ separators must be handled (Windows kernel paths)');
        assert.equal(parsed[1].image, true, 'image extensions must switch the card to image mode');
        assert.equal(parsed[2].image, false, 'non-image extensions must stay in doc mode');
        assert.deepEqual(hookHelpers.parseArtifacts({}), [], 'missing files must degrade to empty');
        assert.deepEqual(hookHelpers.parseArtifacts({ files: 'oops' }), [], 'non-array files must degrade to empty');
        assert.deepEqual(hookHelpers.parseArtifacts(null), [], 'a null payload must degrade to empty');
        assert.equal(hookHelpers.parseArtifacts({ files: [{ path: 'x.md', additions: -5, deletions: 'a' }] })[0].additions, 0,
            'bad stats must clamp to 0, never NaN on screen');
        assert.deepEqual(hookHelpers.parseArtifacts({ files: [null, 3] }).length, 0,
            'non-object rows must be skipped without throwing');

        // d) 弹层必须区分四态：loading 不得冒充 empty，error 必须可重试
        const sheetSrc = fs.readFileSync(path.join(appRoot, 'components', 'app-artifact-sheet', 'app-artifact-sheet.uvue'), 'utf8');
        assert.ok(/phase === 'ready' && files\.length > 0/.test(sheetSrc), 'the list must only render on ready+non-empty');
        assert.ok(/phase !== 'error'/.test(sheetSrc) && /chat\.artifacts\.loading/.test(sheetSrc),
            'loading must show its own copy, never the empty-state text (fetching is not "no artifacts")');
        assert.ok(/chat\.artifacts\.retry/.test(sheetSrc) && /emit\('retry'\)/.test(sheetSrc),
            'a failed load must offer an explicit retry, never masquerade as an empty state');
        // 预览必须走读接口，绝无写入
        assert.ok(/\/web\/chat\/filer\/read/.test(sheetSrc), 'text preview must read the real file via filer/read');
        assert.ok(sheetSrc.indexOf('/web/chat/filer/raw') === -1,
            'binary preview must NOT call filer/raw: it streams raw bytes (Java) which cannot cross the JSON string envelope');
        assert.ok(/chat\.artifacts\.binaryHint/.test(sheetSrc),
            'binary artifacts must state plainly that they are desktop-only, never fake a preview');

        // e) 切会话必须失效：上一条会话的产物不得冒充当前会话
        assert.ok(/resetArtifacts\(\)/.test(chatSrc), 'switching conversations must invalidate the artifact list');
        // e2) 一轮任务跑完也要失效（会话 id 没变，账本已变）：只标脏不清屏，避免闪 loading
        assert.ok(/invalidateArtifacts/.test(chatSrc) && /function\s+invalidate|const\s+invalidate/.test(
            fs.readFileSync(hookPath, 'utf8')),
            'a finished run changes the ledger, so the cached list must be invalidated (stale list = invisible new artifacts)');
        assert.ok(/watch\(processing,\s*\(now:\s*boolean,\s*before:\s*boolean\)/.test(chatSrc),
            'the invalidation must be driven by the processing→idle transition, not by a timer');
        assert.ok(/phase\.value\s*=\s*'idle'/.test(fs.readFileSync(hookPath, 'utf8')),
            'invalidate() must drop ready→idle so the next load refetches (a bare reset would flash a loading state)');

        // f) 中转白名单（admin + desktop 设备侧）必须放行只读链路，且**不得**放行写入
        //    与字节流端点。filer/raw 曾是 v1.2 草稿的一部分，但前端从不调用它
        //    （图片走「请在桌面端查看」），放行只会多一个 50MB 的远程读取口子——
        //    这里把「最小权限」锁成断言，防止以后有人凭印象再加回去。
        const adminGo = fs.readFileSync(path.join(appRoot, '..', 'gourd-work-admin', 'controller', 'gwork.go'), 'utf8');
        const linkRs = fs.readFileSync(path.join(appRoot, '..', 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        for (const [name, src] of [['gourd-work-admin/controller/gwork.go', adminGo], ['device_link.rs', linkRs]]) {
            for (const p2 of ['/web/chat/changes/session', '/web/chat/filer/read']) {
                assert.ok(src.indexOf('"' + p2 + '"') >= 0, name + ' must allowlist ' + p2);
            }
            // 断言只看**白名单字面量本身**：单测与注释里当然会出现这些路径
            // （负向单测必须写出被拒的路径），拿整个文件做 indexOf 会误报。
            const allowStart = src.indexOf('ALLOWED_PATHS') >= 0 ? src.indexOf('ALLOWED_PATHS')
                : src.indexOf('gworkPathWhitelist');
            const closers = [src.indexOf('];', allowStart), src.indexOf('}', allowStart)]
                .filter((n) => n > allowStart);
            const allowEnd = closers.length > 0 ? Math.min.apply(null, closers) : src.length;
            const allowBlock = src.slice(allowStart, allowEnd);
            for (const p2 of ['/web/chat/changes/undo/file', '/web/chat/changes/reapply/run', '/web/chat/filer/write']) {
                assert.ok(allowBlock.indexOf('"' + p2 + '"') === -1, name + ' must NOT allowlist write path ' + p2);
            }
            // ROOT_SCOPED_PATHS 里也能出现 filer/raw——那是闸门清单，不是放行清单
            assert.ok(allowBlock.indexOf('"/web/chat/filer/raw"') === -1,
                name + ' must NOT allowlist filer/raw: unused by mobile and it streams up to 50MB');
        }

        // f2) 根目录闸门：设备侧必须把「调用方任意指定的 root」收口到已注册项目根。
        //     内核 filer/read 只保证 path 落在 root 之内，root 本身不做注册校验，
        //     所以「放行 filer/read」却不加这道闸门 = 开放远程任意文件读取。
        assert.ok(/const\s+ROOT_SCOPED_PATHS\s*:\s*&\[&str\]\s*=\s*&\[/.test(linkRs),
            'device_link.rs must declare a ROOT_SCOPED_PATHS gate for caller-supplied roots');
        assert.ok(/ROOT_SCOPED_PATHS\.contains\(&req\.path\.as_str\(\)\)/.test(linkRs),
            'the root gate must actually be consulted in the forwarding path');
        assert.ok(/fn\s+root_scope_allowed\s*\(/.test(linkRs) && /load_projects\(\)/.test(linkRs),
            'root_scope_allowed must validate against projects.json (the same source as /web/chat/projects)');
        assert.ok(/root_scope_allowed\(&req\.cwd\)/.test(linkRs),
            'the cwd header can also relocate the kernel root, so it must pass the same gate');
        {
            const at = linkRs.indexOf('ROOT_SCOPED_PATHS: &[&str]');
            const scopedList = linkRs.slice(at, linkRs.indexOf('];', at));
            for (const p2 of ['/web/chat/filer/read', '/web/chat/changes/session']) {
                assert.ok(scopedList.indexOf('"' + p2 + '"') >= 0,
                    p2 + ' resolves paths against a caller-supplied root, so it must be root-scoped');
            }
        }

        // f3) 预览必须带行数上限：Rust 内核 limit=0 会读整个文件，巨型文件会撑爆 16MB WS 帧
        assert.ok(/PREVIEW_LINE_LIMIT\s*:\s*number\s*=\s*\d+/.test(sheetSrc),
            'artifact preview must cap the line count (a huge file would blow the 16MB frame budget)');
        assert.ok(/'&limit='\s*\+\s*PREVIEW_LINE_LIMIT/.test(sheetSrc),
            'the cap must actually be sent to filer/read, not just declared');
        // 内核自判 binary 时不回 content：只看 content 为空会误报「文件为空」
        assert.ok(/payload\['binary'\]\s*===\s*true/.test(sheetSrc),
            'the kernel-decided binary flag must win over an empty content (else an empty-file lie)');
        assert.ok(/chat\.artifacts\.truncated/.test(sheetSrc),
            'a capped preview must tell the user it was truncated, never silently drop text');

        // g) 12 语言文案齐全且 fileMeta 不再有假的 {size}
        for (const f of langFiles) {
            const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
            for (const k of ['chat.artifacts.title', 'chat.artifacts.empty', 'chat.artifacts.fileMeta',
                'chat.artifacts.loading', 'chat.artifacts.loadFailed', 'chat.artifacts.retry', 'chat.artifacts.back',
                'chat.artifacts.summaryFiles', 'chat.artifacts.unknownKind', 'chat.artifacts.previewFailed',
                'chat.artifacts.previewEmpty', 'chat.artifacts.binaryHint', 'chat.artifacts.truncated']) {
                assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
            }
            // 截断文案必须带两个占位符，否则提示里看不出「看到多少 / 一共多少」
            assert.ok(pack['chat.artifacts.truncated'].indexOf('{shown}') >= 0
                && pack['chat.artifacts.truncated'].indexOf('{total}') >= 0,
                f + ' truncated copy must interpolate {shown}/{total}');
            assert.ok(pack['chat.artifacts.fileMeta'].indexOf('{size}') === -1,
                f + ' fileMeta must drop the fake {size} (the kernel never reports file size)');
            assert.ok(!('chat.artifact.detailPending' in pack),
                f + ' must drop the dead "details coming soon" key (detail preview is implemented)');
        }
    }
    console.log('PASS  artifacts: real kernel ledger (changes/session, desktop parity), 4-state sheet with retry, read-only preview, session-scoped invalidation, allowlist synced, 12-lang copy');

    console.log('PASS  replay-resume: no silent 40-page truncation (50k frames pulled), failure reported + cursor-safe retry, zero-progress guard, snapshot cursor alignment, backoff 1s..30s single-flight');

    /* ===== 18) rounds replay + attachment thumbnails + data:image (2026-11) =====
       用户报障「已完成会话历史加载十几分钟」+「插画展示有问题」的双根因回归锁：
       a) rebuildHistory 必须走 rounds 合帧回放，绝不允许退回 afterSeq 逐帧全量；
       b) user 帧 imagePaths 必须经 attachment/meta 升级 dataUrl 缩略图；
       c) md 图片校验必须放行 data:image/*（PC _sanitizeUrlAllowed 同口径）。 */
    {
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const parseSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'markdown-parse.uts'), 'utf8');
        const bubbleSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');

        // a) 历史加载：rounds 合帧分页（afterSeq 逐帧回放是十几分钟卡顿真因）
        assert.ok(/async function replayRoundsPage/.test(hookSrc),
            'history replay must use a rounds-paginated loader (kernel coalesced projection)');
        assert.ok(/'&rounds=' \+ HISTORY_PAGE_ROUNDS/.test(hookSrc),
            'the rounds loader must send rounds=N (desktop app-history.js parity)');
        // 【2026-12-12 回归锁 · 首屏必须保住用户最后一句提问】移动端首屏轮数必须 =1。
        // 实测 94 条真实会话（流 3~80MB）直连内核：rounds=4&maxBytes=8MB（旧线上）有 10 条
        // 首屏【丢掉用户自己最后一句提问】、41 条被预算截断，平均响应 1.66MB；
        // rounds=1 是 0 丢失 / 0 截断 / 0.83MB（更小更快）。
        // 真因：内核 max_bytes 按【原始行字节】计，响应体只有它的 1/6~1/8，预算被浪费约 8 倍，
        // 窗口被切得远比预期狠，最新 user 帧先被切掉 → 用户第一眼看到的是 AI 回答的尾巴。
        // rounds=1 让「最新一轮」成为原子单位，天然保证首屏 = 你的提问 + AI 完整回答。
        // 这个值不能被「对齐 PC 的 10」或「首屏多给点上下文」改回去：PC 走本地直连，
        // 移动端走 WS 中转，且改回去会直接复活「首屏丢提问」。
        assert.ok(/const HISTORY_PAGE_ROUNDS: number = 1\b/.test(hookSrc),
            'mobile first-page rounds must stay at 1 (keeps the latest user prompt on the first screen; 94-session sweep: 0 lost vs 10 lost at rounds=4)');
        // 翻页轮数与首屏分开：首屏小（白屏时长），单页翻页 = 用户「下拉一次」换来的量。
        const earlierSlice = hookSrc.slice(hookSrc.indexOf('async function loadEarlierRounds'), hookSrc.indexOf('let earlierEpoch'));
        assert.ok(/'&rounds=' \+ EARLIER_PAGE_ROUNDS\.toString\(\) \+ '&beforeSeq='/.test(earlierSlice),
            'loadEarlierRounds must page with EARLIER_PAGE_ROUNDS (not the shrunken first-page constant)');
        assert.ok(!earlierSlice.includes('HISTORY_PAGE_ROUNDS'),
            'loadEarlierRounds must not reuse HISTORY_PAGE_ROUNDS');
        // 【2026-12-23 回归锁 · 一次下拉 = 一轮用户消息对话】用户报障「下拉加载一次就把
        // 全部消息会话都带回来了」。真因：EARLIER_PAGE_ROUNDS=8 × 首屏补页配额 4 次 = 32 轮，
        // 几十轮的会话【一打开就被自动补页抽干】；手动到顶一拉也是 8 轮，观感就是「全部」。
        // 该值必须锁在 1：页界以 user 帧切轮，一轮 = 一句提问 + 它的完整回答。
        assert.ok(/const EARLIER_PAGE_ROUNDS: number = 1\b/.test(hookSrc),
            'earlier-page rounds must stay at 1 (one pull = one user turn; 8 rounds/page + 4 fill attempts = 32 rounds auto-loaded)');
        // 【2026-12-12 回归锁 · 按用户消息分段加载】更早历史绝不能后台自动翻完：
        // 旧实现首屏 3s 后 for(;;) 连环翻页，长会话十几页 WS 往返+解压+影子渲染
        // 全在用户读最新消息时挤占 UI 线程（「消息加载还是很慢」主因）。
        assert.ok(!/if \(earlierMore\.has\(id\)\) \{\s*\n\s*setTimeout\(/.test(hookSrc),
            'earlier rounds must NOT be auto-paged after the first screen (user-driven paging only)');
        assert.ok(!/for \(;;\)/.test(earlierSlice),
            'loadEarlierRounds must fetch exactly ONE page per call (no auto-drain loop)');
        assert.ok(/earlierHasMore/.test(hookSrc) && /earlierIsLoading/.test(hookSrc) && /loadEarlier:/.test(hookSrc),
            'the hook must expose earlierHasMore/earlierIsLoading/loadEarlier for the user-driven entry');
        // 【code review 回归锁 · 失败与翻尽必须可见】失败态与已翻尽态各有独立标记与文案：
        // 旧实现失败后只是静默保留游标，用户看到「转了一圈什么也没多」，与「已翻到最早」
        // 在视觉上无法区分，弱网下会反复上滑反复空转。
        assert.ok(/earlierIsFailed/.test(hookSrc) && /earlierIsExhausted/.test(hookSrc),
            'the hook must expose earlierIsFailed/earlierIsExhausted so failure and exhaustion are distinguishable');
        assert.ok(/earlierFailed\.add\(id\)/.test(hookSrc) && /earlierExhausted\.add\(id\)/.test(hookSrc),
            'a failed page must set the failed flag; an exhausted chain must set the exhausted flag');
        // 失败绝不能收口头部：sealEarlierHead 会把头部 processing 占位定死，
        // 无头流下 conv.messages[0] 就是当前 live 尾条，会让运行中任务突然不更新。
        const earlierFnFail = extractBlockFrom(hookSrc, 'async function loadEarlierRounds(');
        assert.ok(/if \(!kernelOk\(body\)\) \{[\s\S]{0,400}?earlierFailed\.add\(id\)\s*\r?\n\s*return/.test(earlierFnFail),
            '!kernelOk must set the failed flag and return without sealing the head');
        assert.ok(!/catch \(_\) \{[\s\S]{0,200}?sealEarlierHead/.test(earlierFnFail),
            'the catch path must NOT seal the head (a failed page is not "exhausted")');
        // 收口只在「翻尽」语义下发生，且必须跳过仍在运行的会话（live 尾条不能被定死）。
        const sealFn = extractBlockFrom(hookSrc, 'function sealEarlierHead(');
        assert.ok(/running\.has\(id\) \|\| isAttached\(id\)\) return/.test(sealFn),
            'sealEarlierHead must never settle the head of a still-running session');
        // 翻页游标必须取本页【真实最小 seq】：合帧帧的 eventSeq 是该 run 的 max_seq
        // （内核 DeltaRun::flush），直接当 beforeSeq 会让下一页把同一段正文重发一遍。
        assert.ok(/earliestSeqOf\(frames\)/.test(earlierFnFail)
            && /function earliestSeqOf\(frames: LinkFrame\[\]\): number/.test(hookSrc)
            && /Array\.isArray\(seqsRaw\)/.test(hookSrc),
            'the paging cursor must use the real minimum seq (seqs[0] of coalesced frames), not data.firstSeq');
        // 前插失败不得推进游标（会话已删 / 段为空 / 代次过期都会静默丢页）。
        assert.ok(/const prepended: boolean = frames\.length === 0 \? true : prependRoundsPage\(id, frames, epoch\)/.test(earlierFnFail)
            && /if \(!prepended\) \{[\s\S]{0,120}?return/.test(earlierFnFail)
            && /function prependRoundsPage\(id: string, frames: LinkFrame\[\], epoch: number\): boolean/.test(hookSrc),
            'a page that failed to prepend must not advance the cursor (that page would be lost forever)');
        // 单飞令牌：finally 只能删【自己】的在途标记，否则设备切换后旧请求 settle
        // 会误删新请求的标记 → 两个 prependRoundsPage 并发前插同一会话头部。
        assert.ok(/earlierLoadTokens\.get\(id\) === token/.test(earlierFnFail)
            && /earlierLoadTokens\.clear\(\)/.test(hookSrc),
            'the in-flight flag must be token-guarded so a stale request cannot clear a newer one');
        // 重建/重试/删除必须一并清在途标记，否则入口永久转圈且新点击全被单飞守卫吞掉。
        const rebuildFn = extractBlockFrom(hookSrc, 'async function rebuildHistory(');
        const retryFn = extractBlockFrom(hookSrc, 'function retryHistory(');
        const removeFn = extractBlockFrom(hookSrc, 'function removeConversation(');
        assert.ok(/earlierLoading\.delete\(id\)/.test(rebuildFn) && /earlierLoading\.delete\(id\)/.test(retryFn)
            && /earlierLoading\.delete\(id\)/.test(removeFn),
            'rebuild/retry/remove must clear the in-flight earlier flag (otherwise the entry spins forever)');
        const chatSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        assert.ok(chatSrc.includes('earlierMoreVisible') && chatSrc.includes('onLoadEarlier')
            && chatSrc.includes('loadEarlier(activeId.value)'),
            'reaching the top must trigger loadEarlier for the active session');
        // 【code review 回归锁 · fling 到顶必须能触发】到顶判定必须是【真实位移】
        // （本帧 ≤24 且上一帧 >24），不能挂在「手势期间」门禁上：快速甩动到顶通常
        // 耗时 0.5~2s，到顶那一帧早已超出 300ms 惯性窗，旧实现等于「滑到顶什么也没发生」。
        // 位移判定天然排除了 scroll-anchoring 的「内容长高」帧（那种帧 scrollTop 只跳大）。
        assert.ok(chatSrc.includes('const arrivedAtTop: boolean = listScrollTop <= 24 && prevScrollTop > 24'),
            'reaching the top must be detected by real displacement (fling to top must trigger a page)');
        assert.ok(!chatSrc.includes('earlierMoreVisible.value && !earlierLoadingNow.value && gesturingNow'),
            'the top-arrival trigger must NOT be gated on the gesture window (fling would never load)');
        const scrollEndFn = extractBlockFrom(chatSrc, 'function onListScrollEnd(');
        assert.ok(scrollEndFn.includes('arrivedAtTop') && scrollEndFn.includes('earlierAutoArmed'),
            'scrollend must also fall back to the same top-arrival trigger');
        // 【2026-12-12 回归锁 · 连环抽干护栏】到顶自动触发一次后必须撤防，只有手势把列表
        // 带离顶部（>120px）才重新武装。页面前插后 scroll-anchoring 把视口钉在原处，
        // 手指还按着/惯性未停时后续 scroll 事件会继续命中「到顶」——旧实现会一页接一页
        // 把整段历史连环拉完，正是分段加载要消灭的渲染风暴。
        assert.ok(chatSrc.includes('let earlierAutoArmed: boolean = true')
            && chatSrc.includes('if (listScrollTop > 120) earlierAutoArmed = true')
            && chatSrc.includes('arrivedAtTop && earlierAutoArmed && earlierMoreVisible.value && !earlierLoadingNow.value')
            && chatSrc.includes('earlierAutoArmed = false'),
            'auto-load-at-top must disarm after one page and re-arm only after the list leaves the top (>120px); otherwise one scroll drains the whole history');
        // 【code review 回归锁 · 入口节点常驻】入口 item 不做 v-if 增删：翻尽瞬间摘掉首项
        // 会让 scroll-anchoring 失去锚点，用户刚读完的那一屏往上窜一截。
        assert.ok(chatSrc.includes('<list-item :type="3">')
            && chatSrc.includes('app-chat__earlier--hidden')
            && !chatSrc.includes('<list-item v-if="earlierLoadingNow" :type="3">')
            && !chatSrc.includes('<list-item v-if="earlierEntryVisible" :type="3">'),
            'the earlier entry item must stay mounted (collapse to 0 height instead of v-if removal)');
        // 【2026-12-13 用户拍板 · 无按钮无文字】顶部只能是加载动画：不得再出现可点胶囊、
        // 任何文案、任何翻尽/失败提示；转圈只在拉这一页时出现。
        assert.ok(/app-chat__earlier-spin/.test(chatSrc) && /chat-earlier-spin/.test(chatSrc),
            'the top affordance must keep the CSS spinner while a page is loading');
        const entrySlice = chatSrc.slice(chatSrc.indexOf('<list-item :type="3">'), chatSrc.indexOf('<list-item v-for="msg in messages"'));
        assert.ok(entrySlice.includes('earlierLoadingNow') && entrySlice.includes('app-chat__earlier-spin'),
            'the top entry must be driven by earlierLoadingNow and render the spinner');
        for (const banned of ['earlierLabel', 'chat.earlier', 'app-chat__earlier-pill', 'app-chat__earlier-text', '@click="onLoadEarlier"']) {
            assert.ok(!entrySlice.includes(banned), 'the top entry must not carry "' + banned + '" (no button, no copy)');
        }
        for (const banned of ['earlierLabel', 'earlierFailedNow', 'earlierExhaustedNow', 'earlierEntryVisible',
            'chat.earlier', 'app-chat__earlier-pill', 'app-chat__earlier-text']) {
            assert.ok(!chatSrc.includes(banned), 'app-chat must not keep "' + banned + '" (no pill / no copy / no dead state)');
        }
        assert.ok(chatSrc.includes(':class="earlierLoadingNow ? \'\' : \'app-chat__earlier--hidden\'"'),
            'the spinner row must collapse to 0 height whenever nothing is loading (idle / exhausted / failed all hidden)');
        // 翻尽后不再发请求：触发条件仍必须挂在 earlierMoreVisible 上
        assert.ok(chatSrc.includes('arrivedAtTop && earlierAutoArmed && earlierMoreVisible.value && !earlierLoadingNow.value'),
            'top-arrival paging must stay gated on earlierMoreVisible (no request once history is exhausted)');
        // 【code review P1 回归锁 · 首屏不足一屏必须补页】入口胶囊已删除后，「上滑到顶」是
        // 翻更早历史的唯一路径；而首屏 rounds=1 只渲染最新一轮，短会话撑不满一屏 → 列表
        // 不可滚动 → scrollTop 恒为 0 → 到顶位移判定永远命中不了 → 更早历史被永久锁死。
        // 没有这段补页逻辑，用户既滑不出内容也没有按钮可点（弱网下连重试入口都没有）。
        assert.ok(chatSrc.includes('function contentShorterThanViewport()') && chatSrc.includes('function tryFillViewport()')
            && chatSrc.includes('function scheduleFillCheck('),
            'a first screen shorter than the viewport must be back-filled (the list cannot scroll, so the top-arrival trigger never fires)');
        // 补页必须受配额封顶：它是「把首屏铺满」，不是「把历史翻完」；无上限会复活
        // 「后台连环翻页把整段历史拉完」这个已被定案消灭的渲染风暴（弱网必失败时更糟）。
        // 【2026-12-23 配额 4 → 8】每页由 8 轮改回 1 轮后，4 次补页只够 5 轮：极短来回
        // 撑不满一屏时列表不可滚动、到顶判定永不命中 → 历史被永久锁死（入口胶囊已删）。
        // 上限随之放到 8：1 首屏 + 8 次补页 = 最多 9 轮，仍是旧口径 33 轮的四分之一，
        // 且补页是几何驱动的（铺满即停），配额只在「屏幕真的没满」时才被消耗。
        assert.ok(/const EARLIER_FILL_MAX_ATTEMPTS: number = 8\b/.test(chatSrc)
            && /if \(earlierFillAttempts >= EARLIER_FILL_MAX_ATTEMPTS\) return/.test(chatSrc)
            && /earlierFillAttempts \+= 1/.test(chatSrc),
            'viewport back-fill must be capped by EARLIER_FILL_MAX_ATTEMPTS (success and failure share the quota; no infinite retry)');
        // 补页一轮只准带回 1 轮：这是「打开即全量加载」复发的第二道口子（首屏 1 + 4×8 轮）。
        assert.ok(/const EARLIER_PAGE_ROUNDS: number = 1\b/.test(hookSrc) && /const EARLIER_FILL_MAX_ATTEMPTS: number = 8\b/.test(chatSrc),
            'auto back-fill budget must stay bounded: 1 first-screen round + at most 8 one-round pages (was 1 + 4×8 = 33 before 2026-12-23)');
        // 补页必须自己量几何、且只在列表停在顶部时生效：长会话贴着底时最后一条气泡
        // 天然高出列表底边（底部留白 item），只看几何会把长会话误判成没铺满而多拉一页。
        assert.ok(chatSrc.includes('if (listScrollTop > 0) return false')
            && chatSrc.includes("uni.getElementById('bub-' + list[i].id)")
            && chatSrc.includes('listBottom - (rect.top + rect.height) > 24'),
            'viewport back-fill must measure real bubble geometry and bail out once the list can scroll');
        // 补页不得绕过翻尽/在途闸门（否则翻尽后仍会发请求、在途时叠加请求）
        assert.ok(chatSrc.includes('if (!earlierMoreVisible.value || earlierLoadingNow.value) return'),
            'viewport back-fill must respect the exhausted / in-flight guards');
        // 切会话必须重置补页配额与定时器；卸载必须清定时器（项目 timer 纪律）
        assert.ok(/earlierFillAttempts = 0/.test(chatSrc) && /earlierFillTimer !== -1\) clearTimeout\(earlierFillTimer\)/.test(chatSrc),
            'switching sessions must reset the back-fill quota and cancel its pending timer');
        // 【2026-11-25 回归锁】每个 replay 请求都必须带字节预算：中继把整个响应
        // 装进单个 WS res 帧（Go 中继 gworkMaxFrameSize 与设备侧读上限均 16MB），超限即
        // 断链 → 36s 超时 → 降级纯文本快照丢全过程。rounds 首页/更早轮/rounds=1 探针/
        // After 补帧四处一个都不能漏。
        const replayCallSites = (hookSrc.match(/'GET', '\/web\/chat\/replay'/g) || []).length;
        const maxBytesSites = (hookSrc.match(/maxBytes=' \+ REPLAY_MAX_BYTES\.toString\(\)/g) || []).length;
        assert.ok(replayCallSites >= 4 && maxBytesSites >= replayCallSites,
            'every /web/chat/replay request must carry the maxBytes byte budget (' + replayCallSites + ' sites, ' + maxBytesSites + ' budgeted)');
        // 【2026-12-12 定案】预算 = 安全阀，不是常规切分手段，必须留在 24MB。
        //  实测 94 条真实会话（流 3~80MB）：24MB 下 0 截断 / 0 首屏丢提问，最大单页 9.15MB
        //  （墙的 57%）；完全不设预算同样 0 截断，但最大单页 15.71MB —— 明文走 WS 帧时
        //  已是墙的 98%，一条更大的单轮（或压缩降级退明文）就直接撞墙断链降级。
        //  代价仅是整链多 9 页上滑（16→25），换掉「撞墙丢全过程」这个不可逆损害。
        // 【不要改回 8MB】8MB 会让 41/94 会话被截断、10/94 首屏丢掉用户最后一句提问。
        assert.ok(/const REPLAY_MAX_BYTES: number = 24 \* 1024 \* 1024/.test(hookSrc),
            'the byte budget must stay at 24MB (safety valve only: 94/94 sessions never hit it, worst page 57% of the 16MB wall vs 98% uncapped)');
        assert.ok(/'&beforeSeq=' \+ beforeSeq\.toString\(\)/.test(hookSrc),
            'earlier-rounds pagination must advance via beforeSeq, not re-pull from the top');
        const rbAt = hookSrc.indexOf('async function rebuildHistory');
        const rbSlice = hookSrc.slice(rbAt, hookSrc.indexOf('async function loadTextSnapshot'));
        assert.ok(/replayRoundsPage\(id\)/.test(rbSlice),
            'rebuildHistory must call replayRoundsPage — afterSeq=-1 full replay is the slow-load root cause');
        assert.ok(!/replayFrom\(id, -1\)/.test(rbSlice),
            'rebuildHistory must NOT fall back to afterSeq=-1 frame-for-frame replay (O(pages × full-file rescans))');
        // 零进展护栏仍在（翻页不能死循环）。2026-12-12 按需分页后护栏命中即
        // 终结翻页链（earlierMore 清掉、入口消失），并收口头部悬空占位。
        const earlierFn = extractBlockFrom(hookSrc, 'async function loadEarlierRounds(');
        assert.ok(/first <= 0\) \{ earlierMore\.delete\(id\); earlierCursors\.delete\(id\); earlierExhausted\.add\(id\); earlierTick\.value \+= 1; sealEarlierHead\(id, epoch\); return \}/.test(earlierFn)
            && /first >= beforeSeq\) \{ earlierMore\.delete\(id\); earlierCursors\.delete\(id\); earlierExhausted\.add\(id\); earlierTick\.value \+= 1; sealEarlierHead\(id, epoch\); return \}/.test(earlierFn)
            && /earlierMore\.delete\(id\)\s*\r?\n\s*earlierCursors\.delete\(id\)\s*\r?\n\s*earlierExhausted\.add\(id\)/.test(earlierFn),
            'the earlier-rounds pager must keep the zero-progress guard and end the paging chain on hit (marking it exhausted so the entry stays put)');
        // 首屏一页即上屏：loadMessagesInner 不得再触发更早轮翻页（按需分页由 UI 驱动）
        const loadInnerFn = extractBlockFrom(hookSrc, 'async function loadMessagesInner(');
        assert.ok(loadInnerFn.includes('probeRunning(id)'),
            'loadMessagesInner must attach the live stream via probeRunning');
        assert.ok(!loadInnerFn.includes('loadEarlierRounds('),
            'loadMessagesInner must NOT kick off earlier-rounds paging (user-driven only, 2026-12-12)');
        // 更早轮前插绝不走真实会话的单调游标（影子会话渲染），翻页代号防迟到页串会话
        assert.ok(/epoch !== earlierEpoch/.test(earlierFn),
            'stale earlier pages must be discarded via the paging epoch (rebuild/device-switch invalidates)');
        assert.ok(/conversations\.value\.push\(shadow\)/.test(extractBlockFrom(hookSrc, 'function prependRoundsPage(')),
            'earlier pages must render in a shadow conversation (the real monotonic cursor would swallow every earlier frame)');

        // b) 附件缩略图：imagePaths → /web/chat/attachment/meta → dataUrl
        assert.ok(/fetchAttachmentDataUrls/.test(hookSrc) && /\/web\/chat\/attachment\/meta/.test(hookSrc),
            'user-frame imagePaths must be upgraded via the kernel attachment/meta endpoint (desktop renderUserAttachmentPaths parity)');
        // 2026-11-24 review 修复：consumeFrame 增加 wireId（对外身份）参数——
        // 影子会话前插时附件 meta 请求必须打真实会话 id（内核按会话目录解析），
        // 升级入口第一参是 realId（缺省=sessionId），不再是裸 sessionId。
        assert.ok(/upgradeUserAttachments\(realId, rootOf\(conv\), userMsg, attachImgPaths\)/.test(hookSrc),
            'the new-message path must kick off the thumbnail upgrade (with the wire session id)');
        assert.ok(/const realId: string = wireId != null && wireId\.length > 0 \? wireId : sessionId/.test(hookSrc),
            'consumeFrame must resolve the wire id (shadow rendering keeps cursor isolation but attachment/steer keys use the real session)');
        assert.ok(/safeConsumeFrame\(shadowId, sorted\[i\], id\)/.test(hookSrc),
            'shadow prepend must pass the real session id as wireId through the per-frame isolation wrapper (meta requests to id#earlier always fail and storm the link)');
        assert.ok(/imageUrls: string\[\]/.test(fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8')),
            'ChatMessage must carry imageUrls (placeholder text alone hides the illustration)');
        assert.ok(/__attach-img/.test(bubbleSrc) && /uni\.previewImage\(\{ urls: props\.message\.imageUrls/.test(bubbleSrc),
            'the bubble must render a tappable thumbnail grid and open the system preview (props.message — bare `message` is undefined in script setup)');
        assert.ok(!/uni\.previewImage\(\{ urls: message\.imageUrls/.test(bubbleSrc),
            'previewImage must not reference the bare `message` identifier (runtime crash on tap)');

        // d) 【codereview P0】rounds 倒拉翻页必须缓冲到翻完再统一消费：
        //    consumeFrame 去重游标单调只进，逐页即时消费会让第 2 页起（更早轮）
        //    全部被 seq <= lastSeq 吞掉——历史只剩最新 10 轮还谎报「加载完成」。
        const rpAt = hookSrc.indexOf('async function replayRoundsPage');
        const rpSlice = hookSrc.slice(rpAt, hookSrc.indexOf('async function scheduleResumeRetry') >= 0 ? hookSrc.indexOf('/** 运行态续流的退避重试') : hookSrc.length);
        assert.ok(/只进缓冲不消费/.test(hookSrc),
            'rounds pages must accumulate into replayBuffers, not consume per-page (monotonic cursor would swallow every earlier page)');
        const rpBody = hookSrc.slice(rpAt, hookSrc.indexOf('replayBuffers.delete(id)', rpAt));
        assert.ok(!/(?<!safe)consumeFrame\(id, frames\[i\]\)/.test(rpBody),
            'the page loop must NOT call consumeFrame directly — buffer and sort-then-consume at the end (P0 regression lock)');
        assert.ok(/for \(let i = 0; i < buffered\.length; i\+\+\) safeConsumeFrame\(id, buffered\[i\]\)/.test(rpBody),
            'the sorted full-buffer consume loop must remain the single consumption path (now via the per-frame isolation wrapper)');
        // 游标对齐必须在统一消费之后（否则 latestSeq 上抬先于渲染，去重再吞一遍）。
        // dropped 护栏版对齐条件带 !dropped 前缀（溢出时不上抬游标）。
        const alignIdx = rpBody.indexOf('latest > cursor.lastSeq)');
        const consumeIdx = rpBody.indexOf('for (let i = 0; i < buffered.length; i++) safeConsumeFrame');
        assert.ok(alignIdx > consumeIdx && alignIdx > 0 && consumeIdx > 0,
            'cursor latestSeq alignment must happen AFTER the sorted consume loop');
        // d2) 【codereview 补】缓冲溢出丢帧不能谎报拉全：倒拉页序下 shift 掉的是
        //     最早页的最旧帧（从未消费），而游标会上抬到全文件 latestSeq——若照常
        //     return true，probeRunning 续流永久跳过缺的那段（静默丢历史）。
        assert.ok(/buffer\.shift\(\); dropped = true/.test(rpBody),
            'the rounds buffer overflow guard must flag dropped frames (oldest pages are lost, never consumed)');
        assert.ok(/return !dropped/.test(rpBody),
            'an overflow-truncated rounds replay must return false so loadMessagesInner falls back to the text snapshot — never claim a full load');

        // c) md 图片白名单：data:image/* 放行（源码断言；行为级验证在 markdown 节已有 img 渲染断言）
        assert.ok(/function mdSafeImageSrc/.test(parseSrc),
            'image src validation must have its own allow-list (data:image/* allowed)');
        assert.ok(/mdSafeImageSrc\(src\)/.test(parseSrc) && !/mdSafeHref\(src\)/.test(parseSrc),
            'the img branch must call mdSafeImageSrc, not the link allow-list that blanket-rejects data:');
        assert.ok(/data:image\/'/.test(parseSrc.replace(/\\\//g, '/')),
            'data:image/ must be explicitly allowed (inline thumbnails/illustrations)');
        assert.ok(/indexOf\('data:'\) === 0\) return lower\.indexOf\('data:image\/'\) === 0/.test(parseSrc.replace(/\r/g, '')),
            'only data:image/* may pass; other data: forms stay rejected');
    }
    console.log('PASS  rounds-replay-attachments: history loads via coalesced rounds paging (no afterSeq full replay), imagePaths→meta thumbnails render tappable, data:image/* allowed for md images');

    /* ===== 19) 插话 = 用户消息，不是工具/notice 行（2026-11 用户报障「插话展示成了工具形式」） =====
       PC appendSteerNote 的契约：steer_applied 以右对齐用户气泡呈现（+「插话」徽标 +
       附件缩略图），仅多一枚身份徽标区别于普通发送。移动端旧实现落 notice 块挂进 AI
       轨迹（工具行形态）——视觉像内核事件，不像用户说的话。回归锁：
       a) steer_applied 必须建 role='user' 的消息行（绝不再进 notice 分支）；
       b) steer 幂等键必须带会话前缀且 rebuildHistory 清除（否则刷新后插话气泡消失）；
       c) 徽标必须存在且复用 chat.segment.steer 词条（12 语言已齐，不新增键）；
       d) steer_dropped/cancelled 不得建用户气泡（没生效的事件，PC 只 toast）。 */
    {
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const bubbleSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        const dataSrc = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');
        const zhSrc = fs.readFileSync(path.join(__dirname, '..', 'locale', 'zh-Hans.json'), 'utf8');

        // a) 专用分支建用户行：steer_applied 不得再落 notice 工具行
        assert.ok(/kind === 'steer_applied' \|\| kind === 'steer_dropped' \|\| kind === 'steer_cancelled'/.test(hookSrc),
            'steer frames must be intercepted in a dedicated branch BEFORE the notice branch');
        const noticeAt = hookSrc.indexOf('const noticeKind: boolean');
        const steerAt = hookSrc.indexOf("kind === 'steer_applied'");
        assert.ok(steerAt >= 0 && noticeAt > steerAt,
            'the steer branch must precede the notice branch (notice fallback would swallow steer frames)');
        assert.ok(!/noticeKind: boolean = kind === 'command' \|\| kind === 'rewind' \|\| kind === 'steer_applied'/.test(hookSrc),
            'steer_applied must NOT be part of noticeKind anymore (tool-row form is the reported bug)');
        assert.ok(/emptyChatMessage\('steer-' \+ steerId, 'user', displayText, 'done', false, true\)/.test(hookSrc),
            'steer_applied must create a user-role message with steer=true (PC appendSteerNote parity)');
        // 附件同链路：插话携带的 imagePaths 也走 meta 缩略图升级
        assert.ok(/upgradeUserAttachments\(realId, rootOf\(conv\), steerMsg, sImgPaths\)/.test(hookSrc),
            'steer attachments must go through the same meta thumbnail upgrade as user frames (wire session id)');
        assert.ok(/steerKey\(realId, steerId\)/.test(hookSrc),
            'steer idempotency keys must use the wire session id (shadow prepend would otherwise never reuse the real-session registration)');
        // d) dropped/cancelled 只登记键、不建用户气泡
        const steerBranch = hookSrc.slice(steerAt, noticeAt);
        assert.ok(/if \(kind !== 'steer_applied'\) return/.test(steerBranch),
            'only steer_applied creates the user bubble; dropped/cancelled stop at idempotent registration');
        // e) 轮次边界收口（2026-11 codereview 补）：PC appendSteerNote 强制插话气泡成为
        // 新旧正文分界（settleSteerTurnBoundary + ensureAssistantBubble）。移动端若只 push
        // 用户行，插话后的正文帧经 lastAiMessage 仍定位插话上方的旧气泡 → 正文全部写进
        // 插话前的气泡，顺序颠倒。回归锁：push 后 flush 文本缓冲 + 判空删/收口旧尾条 +
        // resetTurnState，缺一即回归。
        const pushAt = steerBranch.indexOf('conv.messages.push(steerMsg)');
        assert.ok(pushAt >= 0 && steerBranch.indexOf('flushTextBuf(conv.id)') > pushAt,
            'the text buffer must be flushed AFTER the steer row is pushed (pending deltas belong to the pre-steer turn and must land in the old bubble, not the post-steer one)');
        assert.ok(/flushTextBuf\(conv\.id\)/.test(steerBranch),
            'pre-steer pending deltas must be flushed before the empty-tail verdict — otherwise a tail with in-flight text looks empty and gets dropped (text loss)');
        assert.ok(/tailAi\.text\.length === 0 && tailAi\.blocks\.length === 0/.test(steerBranch)
            && /conv\.messages\.splice\(aiIdx, 1\)/.test(steerBranch),
            'an empty AI tail (placeholder before any output) must be removed by id, not collapsed into an empty done bubble');
        assert.ok(/finishProcessingTail\(conv, 0\)/.test(steerBranch),
            'a non-empty AI tail must be closed out (done) at the steer boundary so later frames build a new bubble BELOW the steer row');
        assert.ok(steerBranch.indexOf('resetTurnState(sessionId)') > steerBranch.indexOf('finishProcessingTail(conv, 0)'),
            'turn state must be reset after the tail is settled — later frames start a fresh bubble after the steer row (PC parity: ensureAssistantBubble)');

        // b) 幂等键带会话前缀 + rebuildHistory 清除（刷新后插话必须能还原）
        assert.ok(/function steerKey\(sessionId: string, steerId: string\)/.test(hookSrc),
            'the steer idempotency key must be session-scoped (global set survives session rebuild)');
        assert.ok(/clearSteerResolved\(id\)/.test(hookSrc),
            'rebuildHistory must clear the session\'s steer keys — replay must be able to restore steer bubbles after refresh');
        assert.ok(/steerResolved\.has\(key\)/.test(hookSrc) && !/steerResolved\.has\(steerId\)/.test(hookSrc),
            'membership checks must use the session-scoped composite key');

        // c) 徽标：模板 + 样式 + 复用现成词条
        assert.ok(/v-if="message\.steer"/.test(bubbleSrc) && /__steer-badge/.test(bubbleSrc),
            'the bubble must render the steer badge on user messages (chat.segment.steer label)');
        assert.ok(/steer: boolean/.test(dataSrc),
            'ChatMessage must carry the steer flag (notice rows cannot express the badge)');
        assert.ok(/"chat\.segment\.steer"/.test(zhSrc),
            'chat.segment.steer must exist (reused from the 12-language set — no new keys)');
    }
    console.log('PASS  steer-user-message: steer_applied renders as a user bubble with badge + attachments (no tool/notice row), session-scoped idempotency cleared on rebuild, dropped/cancelled stay non-bubble');

    /* ---------------- 26) Qoder 层级缩进 + 思考指示器退役（2026-11 用户拍板，PC ⑳ 同口径） ----------------
       PC app.css ⑳：盖子第一列、成员右移 26px、盖子左缘 1px 引导线；
       PC app-message.js：showThinking/showInlineThinking no-op（防跳动）。
       移动端 UCSS 无伪元素/:not()，等价实现钉死如下，防「改了但看起来没改」回归。 */
    {
        const b = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        const stylePart = b.slice(b.indexOf('<style'));
        // a) 成员整体右移一列：wrapper margin-left 16px（2026-12-13 用户报障
        //    「竖线与工具/思考缩进间距太大」由 26 收紧；线 x3 → 图标 x16 → 文字 x36），
        //    写在 wrapper 上而非行头 padding——行内前导件/文本列几何与限高估算零改动
        assert.ok(/&__member \{[\s\S]{0,80}margin-left: 16px/.test(stylePart),
            'batch members must shift one column right via wrapper margin-left 16px (tightened 2026-12-13: rail-to-icon gap was too wide at 26px)');
        // 卡体可用宽估算必须与成员缩进同值（否则展开卡体折行/限高估算与渲染脱节）。
        // 【2026-12-13 code review】宽度口径拆成两个函数：成员行减缩进、豁免块（交互卡/
        // 正文段）用气泡全宽；缩进值仍是 16，两处必须同源。
        assert.ok(/return Math\.max\(120, bubbleAvailWidth\(\) - 16\)/.test(b),
            'detailAvailWidth must subtract the SAME member indent (16px) the wrapper applies');
        assert.ok(/function memberWrapClass\(item: ChatBlock\): string/.test(b)
            && /item\.interact\.length === 0 && item\.kind !== 'text' \? 'app-chat-bubble__member' : ''/.test(b),
            'HITL/question/resolved interact cards and text body segments must be exempt from the indent; compacted dividers are batch members since 2026-11-28 (indented like the rest). The background-task panel left the bubble on 2026-12-08 (moved to the "···" menu sheet) so it no longer has an indent exemption');
        assert.ok((b.match(/:class="memberWrapClass\(item\)"/g) || []).length === 2,
            'both member loops (windowed + batched-flat group) must apply the indent class');
        // b) 引导线：真 view 画线（UCSS 无 ::before），absolute top:0/bottom:0 随成员伸缩；
        //    两条路径（滚动窗 group / 平铺 group）都有，且只在有真实成员时渲染
        assert.ok((b.match(/class="app-chat-bubble__group-guide"/g) || []).length === 2,
            'both group paths must paint the guide line');
        assert.ok(/&__group-guide \{[\s\S]{0,220}position: absolute;[\s\S]{0,120}left: 3px;[\s\S]{0,80}top: 0;[\s\S]{0,80}bottom: 0;[\s\S]{0,80}width: 1px;/.test(stylePart),
            'the guide must be a 1px absolute rail at the chevron center column (left 3px after the zero-indent fix), auto-stretching with members');
        assert.ok(/v-if="seg\.windowed && seg\.members\.length > 0" class="app-chat-bubble__group"/.test(b)
            && /v-if="seg\.head != null && seg\.members\.length > 0" class="app-chat-bubble__group"/.test(b),
            'guide groups must render only for batches with real members (collapsed/empty batches leave no rail)');
        assert.ok(/seg\.windowed = seg\.members\.length > 0 && \(est > WINDOW_MAX_PX \|\| seg\.members\.length >= WINDOW_MIN_ROWS\)/.test(b),
            'empty batches must not open a scroll window (no 2px ghost gap)');
        // c) 平铺防重复：进 group 的批次段在通用循环出空数组，常驻行段原样平铺
        assert.ok(/function flatMembers\(seg: BubbleSegment\): ChatBlock\[\]/.test(b)
            && /if \(seg\.head != null && seg\.members\.length > 0\) return \[\]/.test(b)
            && /v-for="item in flatMembers\(seg\)"/.test(b),
            'the resident flat loop must not re-render members already shown in the batch group');
        // d) 思考指示器退役：pending 行/spinner/「思考中」文案全部不再渲染（PC no-op 同口径）
        assert.ok(!/app-chat-bubble__pending/.test(b) && !/app-chat-bubble__spinner/.test(b)
            && !/t\('chat\.thinking'\)/.test(b) && !/<loading/.test(b),
            'the bouncing thinking indicator must stay retired (PC showThinking no-op parity)');
        // e) 【2026-12-01 用户拍板 · 常驻】温馨提示行恒在本轮气泡底部：AI 消息只要还在 processing 就渲染
        //    （发出即建、内容在其上方增长、不隐藏），done/stopped/error 即消失。
        //    旧口径「首帧前才渲染（text/blocks/summary 全空）」在本地/快模型下一闪而过，已废。
        assert.ok(/const showWaitTip: ComputedRef<boolean>/.test(b)
            && /return msg\.role === 'ai' && msg\.status === 'processing'\s*\}\)/.test(b)
            && !/showIdleSlot/.test(b) && !/showPollingTip/.test(b),
            'the wait tip row must stay visible for the whole processing turn (bottom of bubble), not only before the first frame');
        // 【2026-11-27 发送即时反馈同步】定高空行升级为「状态点 + 温馨提示」（PC attachWaitTipRow 同口径）：
        // 文案池 chat.wait_tip_0~7 与 PC 词条同源同值、随机不重复、4s 轮换；行高恒 22px，
        // 轮换只换文字不触发布局跳动；离开 processing 停表、bgPolling 期间停表、卸载停表。
        // 位置锁：行必须落在变更卡之后、degraded/页脚 meta 之前（气泡底部），不得回到 process 之前。
        assert.ok(/v-if="showWaitTip" class="app-chat-bubble__idle-slot"/.test(b)
            && /&__idle-slot \{[\s\S]{0,80}height: 22px/.test(stylePart)
            && /&__idle-tip \{[\s\S]{0,200}white-space: nowrap/.test(stylePart),
            'the wait tip must stay a fixed 22px single-line row (same height as a process row head, rotation must not change layout)');
        const tipAt = b.indexOf('v-if="showWaitTip"');
        assert.ok(tipAt > b.lastIndexOf('v-if="showProcess"')
            && tipAt < b.indexOf('class="app-chat-bubble__degraded"'),
            'the wait tip row must sit after the process blocks and before the footer (bubble bottom)');
        assert.ok(/const WAIT_TIP_COUNT: number = 8/.test(b)
            && /t\('chat\.wait_tip_' \+ idx\.toString\(\)\)/.test(b)
            && /if \(WAIT_TIP_COUNT > 1 && next === last\) return \(next \+ 1\) % WAIT_TIP_COUNT/.test(b)
            && /\}, 4000\)/.test(b),
            'wait tips must be drawn from chat.wait_tip_0~7, never repeating the previous one, rotated every 4s (PC pickWaitTipIndex parity)');
        assert.ok(/watch\(showWaitTip, \(on: boolean\): void => \{[\s\S]{0,80}if \(!on \|\| props\.message\.bgPolling\) \{\s*stopWaitTip\(\)/.test(b)
            && /watch\(\(\): boolean => props\.message\.bgPolling, \(polling: boolean\): void => \{/.test(b)
            && /onUnmounted\(\(\): void => \{\s*stopWaitTip\(\)/.test(b),
            'the wait-tip timer must stop when the turn leaves processing, during bg_polling and on unmount (no leaked interval)');
        for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'ja', 'de', 'el', 'es', 'fr', 'pt', 'ro', 'ru', 'vi']) {
            const loc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', lang + '.json'), 'utf8'));
            const pool = [];
            for (let i = 0; i < 8; i++) {
                assert.ok(typeof loc['chat.wait_tip_' + i] === 'string' && loc['chat.wait_tip_' + i].trim(), lang + ' missing chat.wait_tip_' + i);
                pool.push(loc['chat.wait_tip_' + i]);
            }
            assert.equal(new Set(pool).size, 8, lang + ' wait-tip pool has duplicates');
        }
        // f) 三层运行反馈保留：停止按钮（composer processing）/ 盖子秒级计时 / 行状态点
        assert.ok(/function batchLabel\(item: ChatBlock\): string/.test(b) && /formatBatchElapsed\(item\.startedAt, nowTick\.value\)/.test(b),
            'the batch lid must keep its per-second elapsed label (running feedback layer 2)');
        assert.ok(/function rowDotClass\(item: ChatBlock\): string/.test(b),
            'process rows must keep their status dots (running feedback layer 3)');
        const composerSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-composer', 'app-composer.uvue'), 'utf8');
        assert.ok(/v-if="processing"/.test(composerSrc) && /circ--stop/.test(composerSrc),
            'the composer stop button must stay (running feedback layer 1)');
        // g) thinking 状态字段保留（正文分支守卫依赖），hook 侧 reason_start 相位推进不动
        const hookSrc26 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        assert.ok(/if \(msg != null\) msg\.thinking = true/.test(hookSrc26),
            'reason_start must still flip the thinking phase flag (final-text guards depend on it)');
        assert.ok((b.match(/!message\.thinking/g) || []).length >= 3,
            'the final-text branches must keep their !message.thinking guards');
    }
    console.log('PASS  qoder-indent-nojump(mobile): members indented 26px with 1px guide rail (both windowed/flat paths, interact cards exempt), thinking indicator retired with fixed idle slot, three-layer running feedback intact');

    /* ---------------- 27) 变更卡钉底 + 被动快照不切批次（2026-11 用户报障
       「文件变更卡怎么跑到这里了，之前不是在正文最后嘛；思考显示顺序都乱了，也没折叠」）
       PC 同口径：insertBeforeActions 越过 fch-host + compact tail 三档；
       移动端等价实现 = sinkChangesBlocks 钉底 + applyFileChanges 不动批次/相位。 */
    {
        const hook27 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        // a) 钉底函数存在且幂等（已在末尾零写入），applyFileChanges 与帧消费入口都接线
        assert.ok(/function sinkChangesBlocks\(msg: ChatMessage\): void/.test(hook27),
            'sinkChangesBlocks must exist (changes cards pinned to the end of the process area)');
        const sinkFn = stripComments(extractBlock('function sinkChangesBlocks('));
        assert.ok(/if \(tailOk\) return/.test(sinkFn) && /msg\.blocks = keep\.concat\(cards\)/.test(sinkFn),
            'the sink must be idempotent: zero writes when cards already trail (no per-frame reactive array rebuild)');
        const apply27 = stripComments(extractBlock('function applyFileChanges('));
        assert.ok(/sinkChangesBlocks\(msg\)/.test(apply27),
            'applyFileChanges must sink the card after upsert');
        assert.ok(/const sinkTail: ChatMessage \| null = lastAiMessage\(conv\)/.test(hook27)
            && /if \(sinkTail != null\) sinkChangesBlocks\(sinkTail!\)/.test(hook27),
            'consumeFrame must re-sink on every frame (later frames must not push blocks below the card)');
        // b) 被动快照不得切批次/清思考相位（PC onWebChunk file_changes 短路同口径）
        assert.ok(!/closeBatch\(/.test(apply27),
            'a passive file_changes snapshot must NOT close the running batch (mid-stream snapshots were cutting batches in half)');
        assert.ok(!/msg\.thinking = false/.test(apply27),
            'a passive snapshot must NOT clear the thinking phase flag');
        // c) 卡片豁免批次归属：不随成员折叠隐藏、不被 26px 缩进（PC KEEP_VISIBLE 白名单同口径）
        assert.ok(/block\.batchId = ''/.test(apply27) && /block\.batchCollapsed = false/.test(apply27),
            'the changes card must not belong to any batch (resident segment, never hidden by collapse nor indented)');
        // d) 行为级：sinkChangesBlocks 真跑——卡在中间 → 下沉末尾；已在末尾 → 零写入；多卡保序
        const sinkJs = extractBlock('function sinkChangesBlocks(')
            .replace(/\(\s*msg:\s*ChatMessage\s*\)\s*:\s*void/g, '(msg)')
            .replace(/\(\s*item:\s*ChatBlock\s*\)\s*:\s*void/g, '(item)')
            .replace(/\(\s*item:\s*ChatBlock\s*\)\s*:\s*boolean/g, '(item)')
            .replace(/\(\s*msg: ChatMessage\s*\)\s*:\s*boolean/g, '(msg)')
            .replace(/:\s*ChatBlock\[\]/g, '').replace(/:\s*boolean/g, '').replace(/:\s*number/g, '');
        const sink = new Function('function isChangesBlock(item) { return item.args === "fileChanges" || (item.changes || []).length > 0; }\n'
            + 'function hasFatalBlock(msg) { return msg.blocks.some((b) => b.kind === "error"); }'
            + sinkJs + '; return sinkChangesBlocks;')();
        const card = (id) => ({ id, args: 'fileChanges' });
        const row = (id) => ({ id, args: '' });
        const c1 = card('c1'), r1 = row('r1'), r2 = row('r2'), c2 = card('c2');
        const msgA = { blocks: [r1, c1, r2] };
        sink(msgA);
        assert.deepEqual(msgA.blocks.map((b) => b.id), ['r1', 'r2', 'c1'],
            'a mid-list card must sink below all process rows');
        const before = msgA.blocks;
        sink(msgA);
        assert.ok(msgA.blocks === before, 'already-trailing cards must cause zero writes (same array reference)');
        const msgB = { blocks: [c1, r1, c2, r2] };
        sink(msgB);
        assert.deepEqual(msgB.blocks.map((b) => b.id), ['r1', 'r2', 'c1', 'c2'],
            'multiple cards must sink together preserving their relative order');
        const msgC = { blocks: [r1, r2] };
        const beforeC = msgC.blocks;
        sink(msgC);
        assert.ok(msgC.blocks === beforeC, 'no cards = no-op');
        // d-0) 【报错轮不越过错误块 · code review 补洞】PC fatal 轮不重排：迟到的变更卡
        //      必须钉到第一个 error 块之前（「正文 → 变更卡 → 错误」），绝不排到错误下方。
        const err1 = row('e1'); err1.kind = 'error';
        const msgE = { blocks: [r1, err1, c1] };
        sink(msgE);
        assert.deepEqual(msgE.blocks.map((b) => b.id), ['r1', 'c1', 'e1'],
            'an error turn must sink late cards ABOVE the first error block (PC fatal turn keeps the error last)');
        const beforeE = msgE.blocks;
        sink(msgE);
        assert.ok(msgE.blocks === beforeE, 'error turn: cards already hugging the error must cause zero writes');
        const msgE2 = { blocks: [r1, c2, err1, c1, r2] };
        sink(msgE2);
        assert.deepEqual(msgE2.blocks.map((b) => b.id), ['r1', 'c2', 'c1', 'e1', 'r2'],
            'error turn: multiple cards sink together before the error preserving order; non-card blocks are left untouched (minimal intervention, no second reorder)');
        // e) 【code review 补洞】唯一建块漏斗 ensureBlock 也必须 sink：
        //    入口 sink 只在本帧开始收敛一次，本帧内新建的 HITL/问答/notice 块
        //    （非过程帧，无后续帧纠正——挂起期可能长时间无帧）不得排到卡片之后。
        const ensureFn = stripComments(extractBlock('function ensureBlock('));
        assert.ok(/sinkChangesBlocks\(msg\)/.test(ensureFn),
            'ensureBlock must re-sink after push (in-frame window: HITL/qa blocks created while a card already trails must not land below it)');
        assert.ok(/const fresh: ChatBlock = msg\.blocks\[msg\.blocks\.length - 1\]/.test(ensureFn)
            && /return fresh/.test(ensureFn),
            'ensureBlock must capture the pushed proxy BEFORE the sink may replace the array (stale tail read would return undefined)');
        // f) 【模板层钉底 · 2026-11 用户「刚刚修改了下，还是有问题」】上一版只把卡
        //    sink 到 blocks 数组末尾，误把「数组末尾」当「消息流末尾」：模板里
        //    showProcess 过程区恒在最终正文 message.text 之前，卡片仍在正文上方。
        //    钉死：过程区数据必须滤掉卡片，卡片由尾部循环在最终正文之后/meta 之前渲染。
        const bubble27 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        assert.ok(/const changesBlocks: ComputedRef<ChatBlock\[\]> = computed/.test(bubble27)
            && /const isChangesCard = \(item: ChatBlock\): boolean => item\.args === 'fileChanges' \|\| item\.changes\.length > 0/.test(bubble27),
            'bubble must expose a dedicated changesBlocks list (cards are not process rows)');
        // f-b) 【报错轮不钉尾 · code review 补洞】PC fatal 轮不重排，变更卡按帧时序画在错误上方。
        //       hasFatal 轮：changesBlocks 返回空、visibleBlocks 放行卡片进过程区原时序位。
        const fatalComputed = extractBlockFrom(bubble27, 'const hasFatal: ComputedRef<boolean> = computed');
        assert.ok(/item\.kind === 'error'/.test(fatalComputed), 'bubble hasFatal must be derived from error blocks (same anchor as the hook)');
        const changesComputed = extractBlockFrom(bubble27, 'const changesBlocks: ComputedRef<ChatBlock[]> = computed');
        assert.ok(/if \(hasFatal\.value\) return \[\]/.test(changesComputed),
            'error turns must NOT pin changes cards to the tail loop (PC fatal turn = no reorder; late file_changes after error must stay above the error)');
        assert.ok(/hasFatal\.value \|\| !isChangesCard\(item\)/.test(bubble27),
            'visibleBlocks/segments must exclude changes cards EXCEPT on error turns (they then render in place, above the error)');
        const tailCard = bubble27.indexOf('<view v-for="item in changesBlocks"');
        const finalText = bubble27.indexOf('<app-md-text v-if="!message.thinking');
        const metaTail = bubble27.indexOf('class="app-chat-bubble__meta"');
        assert.ok(tailCard >= 0 && finalText >= 0 && metaTail >= 0, 'tail card / final text / meta anchors must exist');
        assert.ok(finalText < tailCard && tailCard < metaTail,
            'changes cards must render AFTER the final text and BEFORE meta (true content-stream tail)');
        // g) 【终态仍显示正在执行中】file_changes 是比 done 更靠后的最后信号；done 后
        //    迟到过程帧可能重开 loading 批次盖子且无人再收口。只在终态/非运行/非回放
        //    收敛残留 loading 头，绝不在流式中切批次（上一轮已实证的反向回归）。
        assert.ok(/function settleTerminalBatchHeads\(/.test(hook27),
            'a terminal-settlement helper must exist (late file_changes is the last authoritative signal)');
        const settleFn = stripComments(extractBlock('function settleTerminalBatchHeads('));
        assert.ok(/historyReplay\.has\(conv\.id\) \|\| running\.has\(conv\.id\)/.test(settleFn)
            && /msg\.status !== 'done' && msg\.status !== 'stopped'/.test(settleFn),
            'settlement must be gated to terminal, non-running, non-replay messages only');
        // 2026-11-27 孤儿盖子修复：定格实现下沉到共享助手 settleLoadingHeadsOf
        //（closeBatch/终态补扫/更早轮前插同口径），settleTerminalBatchHeads 委托调用。
        assert.ok(/settleLoadingHeadsOf\(msg\)/.test(settleFn),
            'terminal settlement must delegate to the shared lid settler');
        const lidSettler = stripComments(extractBlock('function settleLoadingHeadsOf('));
        assert.ok(/head\.status !== 'loading'/.test(lidSettler) && /head\.startedAt = 0/.test(lidSettler),
            'residual running batch heads must be closed and their ticker start cleared');
        assert.ok(/settleTerminalBatchHeads\(conv, msg\)/.test(apply27),
            'applyFileChanges must invoke terminal settlement after sinking the card');
    }
    console.log('PASS  changes-card-pinned(mobile): passive snapshots never cut batches/thinking, cards sink to the process-area tail and render after final text, batch membership exempt, terminal running heads settled');

    /* ===== 19) 逐帧故障隔离 + 收口正文回填（2026-11-26 真机「已完成但正文/过程全空」）=====
       真机 UTS/Kotlin 运行时对动态 JSON 取值/转型比纯 JS 严格：单帧消费抛异常曾把整页
       for 循环吞掉（replayFrom/replayRoundsPage 的 catch 只 return false），已渲染部分
       留下、其余帧全丢 → 收口后「已完成 + 空正文」，且 hasReplayContent=true 还不走快照
       兜底。sim 纯 JS 永不抛，故多轮修复未暴露。回归锁：
       a) 所有帧消费循环必须走 safeConsumeFrame（逐帧 try/catch）；裸 consumeFrame 调用
          只允许存在于 safeConsumeFrame 包装内部；
       b) 收口三处（done 帧 / finishProcessingTail / replayFrom 无 done 收口）必须调用
          fillMissingFinalText，空正文轮自动从 /messages 快照回填最终正文；
       c) 降级黄色警告不得再被写入（markDegradedHistory 不得有调用点）。 */
    {
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const callSites = (hookSrc.match(/safeConsumeFrame\(/g) || []).length;
        assert.ok(callSites >= 6, 'every frame-consumption loop must route through safeConsumeFrame (found ' + callSites + ')');
        const bare = hookSrc.split('\n').filter((l) => /consumeFrame\(/.test(l) && !/safeConsumeFrame/.test(l) && !/function consumeFrame/.test(l) && !/^\s+consumeFrame\(sessionId, frame, wireId\)/.test(l));
        assert.equal(bare.length, 0, 'bare consumeFrame calls must not survive outside the isolation wrapper: ' + bare.join(' | '));
        const fill = (hookSrc.match(/fillMissingFinalText\(/g) || []).length;
        assert.ok(fill >= 4, 'settlement paths must backfill an empty final body (found ' + fill + ' refs)');
        assert.ok(!/markDegradedHistory\(id\)/.test(hookSrc), 'the degraded yellow notice must never be rendered again (user requirement)');
    }
    console.log('PASS  frame-fault-isolation(mobile): per-frame try/catch on every consumption loop, closed turns backfill empty final text from the messages snapshot, no degraded notice anywhere');

    /* ===== 20) 收口形态（2026-11-26 报障 + 2026-11-27 用户拍板 PC 对齐修订）=====
       【2026-11-27 修订】上一版为修「展开只见盖子」观感让 toggleTurnCompact 连坐展开
       全部批次盖子——用户实机对照 PC 报障「总批次卡展开后内部所有折叠都是展开态，
       PC 是收起来的」。PC 口径（app-turn-display.js toggle click 只翻 turn-compact-open）：
       展开摘要仅解除过程区隐藏，盖子以收口折叠态露出（单行统计），成员点盖子才展开。
       toggleTurnCompact 只准翻 compactOpen，禁止触碰 batchCollapsed/rowOpen。
       真因②：text 正文段块被模板套通用过程行行头（图标+「回答」+preview+状态点）——
       PC 的中间正文是纯 markdown 段落（.md-content，无行头）。行头/row-body 必须对
       kind==='text' 关门。
       真因③：回填旧实现「从尾倒扫到第一个 USER」在切轮收口调用点取到下一轮正文（串轮），
       且 per-id 锁让多轮收口互相抢占。必须按轮序数对齐 + 按消息对象加锁。 */
    {
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const bubbleSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        const headGates = (bubbleSrc.match(/v-if="item\.kind !== 'text'" class="app-chat-bubble__row-head"/g) || []).length;
        assert.ok(headGates >= 3, 'every process row-head must hide for text segments (PC md-content has no head): found ' + headGates);
        const bodyGates = (bubbleSrc.match(/v-if="item\.kind !== 'text' && item\.rowOpen && item\.body\.length > 0"/g) || []).length;
        assert.ok(bodyGates >= 3, 'expanded row-body must not apply to text segments: found ' + bodyGates);
        assert.ok(!/<view class="app-chat-bubble__row-head"/.test(bubbleSrc), 'no ungated row-head may survive (text segments would render an Answer head + status dot)');
        assert.ok(/function onToggleCompact\(\): void \{[\s\S]{0,200}toggleTurnCompact\(props\.message\)/.test(bubbleSrc),
            'the bubble summary toggle must route through the hook so lid sync is testable');
        const toggleFn = extractBlockFrom(hookSrc, 'export function toggleTurnCompact(');
        assert.ok(/msg\.compactOpen = !msg\.compactOpen/.test(toggleFn),
            'the summary toggle must flip compactOpen');
        assert.ok(!/batchCollapsed/.test(toggleFn) && !/rowOpen/.test(toggleFn),
            'PC parity: expanding the turn summary must NOT touch batch lids or row bodies (lids stay folded, members open only via their own lid click)');
        const fillFn = extractBlockFrom(hookSrc, 'function fillMissingFinalText(');
        assert.ok(!/for \(let i = rows\.length - 1; i >= 0; i--\)/.test(fillFn),
            'backfill must NOT scan backwards from the snapshot tail (cross-turn bleed at turn-switch settlement)');
        // 【2026-12-12 锚点换锚：序数 → 本轮提问文本】旧的「按会话内第 k 条 AI 行取快照
        // 第 k 条 ASSISTANT 行」两个前提都被实测推翻：① 快照行与轮【不是 1:1】
        // （work-mv9jmo50 4 轮却有 8 条 ASSISTANT 行，work-mw6lx7wo 4 轮只有 3 条）；
        // ② 分段加载后屏幕上只有最新 N 轮，屏幕上的第 k 条不是全会话第 k 条 —— rounds=1
        // 后首屏 k=0 会把【全会话第一条】的正文写进最后一轮（跨轮污染）。
        // 实测 4/4 会话 replay 的 user 帧文本与快照 USER 行精确命中，故按提问文本锚定。
        assert.ok(/fieldString\(rows\[i\], 'content'\)\.trim\(\) !== prompt/.test(fillFn),
            'backfill must anchor the snapshot row by THIS turn own prompt text (ordinal alignment is invalid: snapshot rows are not 1:1 with turns)');
        assert.ok(!/seen === targetIdx/.test(fillFn) && !/aiOrdinal \+= 1/.test(fillFn),
            'backfill must NOT align by AI-row ordinal any more (cross-turn pollution once the screen holds only the newest rounds)');
        assert.ok(/if \(anchor < 0\) return/.test(fillFn),
            'ambiguous anchor (same prompt asked several times) must skip the backfill: a wrong-turn body is worse than an empty one');
        assert.ok(/finalTextFetching: Set<ChatMessage>/.test(hookSrc) && /finalTextFetching\.has\(msg\)/.test(fillFn),
            'the in-flight backfill lock must be per message object (multi-turn settlements must not starve each other)');
        // 【2026-12-12 S15 实锤缺陷】翻页页尾那一轮后面没有 user 帧，触发不了
        // finishProcessingTail，走 prependRoundsPage 的就地收口路径——那条路径原本从不调
        // fillMissingFinalText，病态流下历史轮正文永久空白。rounds=1 后所有历史轮都走它。
        const prependFn = extractBlockFrom(hookSrc, 'function prependRoundsPage(');
        const concatPos = prependFn.indexOf('current.messages = segment.concat(current.messages)');
        const fillPos = prependFn.indexOf('fillMissingFinalText(id, msg)');
        assert.ok(concatPos > 0 && fillPos > concatPos,
            'the page-tail turn must get a text backfill AFTER the concat (no later user frame settles it): found concat=' + concatPos + ' fill=' + fillPos);
        assert.ok(/const realId: string = realSessionIdOf\(id\)/.test(fillFn) && /function realSessionIdOf\(/.test(hookSrc),
            'backfill must map the shadow session id back to the real one (a request against "id#earlier" always fails)');
    }
    console.log('PASS  settled-turn-shape(mobile): summary expansion keeps batch lids folded (PC parity), text segments render as plain markdown paragraphs without row heads, backfill anchors on own prompt text and covers page-tail turns');

    /* ===== 20b) 压缩分隔线 PC 对齐（2026-11-27 报障「压缩显示和 PC 端不一致」
       + 2026-11-28 报障「整批没有把压缩的提示收缩，应在对应批次里」）=====
       PC appendContextCompactedDivider（app-message.js）：context_compacted 帧渲染
       「─── 已压缩上下文 ───」横向分隔线（.context-compacted-divider），【批次成员】：
       ① 不再先收口盖子（收口会把分隔线切成盖子外孤行 = 2026-11-28 报障形态）；
          ensureProcessBatch 保证有运行盖子，分隔线入批随盖子折叠、随整轮 Compact 收起
          （PC PROCESS_CLASSES/PROCESS_SELECTOR 含 .context-compacted-divider 同口径）；
       ② 明细只取 args.beforeMessages → afterMessages 存 compactDetail，但【不上屏】——
          PC 只把它写进 data-detail/title 悬停提示，可见文案恒为词条本身
          （第二轮报障真因之一：移动端把明细当第二段可见文本渲染，PC 没有）；
       ③ 终态闸门（state.runSettled）：迟到压缩帧丢弃，不在终态消息上重开计时盖子；
       ④ 文案词条与 PC chat.context_compacted 逐语言同值（第二轮报障真因之二：
          移动端自造 chat.segment.compacted 译文，en/ja/es/fr/el 等与 PC 不一致）。
       旧移动端把它落成 notice 工具行（图标+标签+参数 dump），形态与 PC 完全不同。 */
    {
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const bubbleSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        const dataSrc = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');
        assert.ok(/'compacted'/.test(dataSrc) && /compactDetail: string/.test(dataSrc),
            'ChatBlockKind must include compacted and ChatBlock must carry compactDetail');
        const ccBranch = extractBlockFrom(hookSrc, "if (kind === 'context_compacted')");
        assert.ok(!/closeBatch\(conv, false\)/.test(ccBranch),
            'the divider must NOT close the running lid first (2026-11-28: closing detaches it into a standalone orphan line)');
        assert.ok(/ensureProcessBatch\(conv/.test(ccBranch),
            'the divider must join the running batch (ensureProcessBatch), PC noteProcessInsert parity');
        assert.ok(/state\.runSettled/.test(ccBranch),
            'late compacted frames after run settlement must be dropped (no orphan ticking lid)');
        assert.ok(/'compacted:' \+ nextBlockId\(\), 'compacted'/.test(ccBranch),
            'context_compacted must land as a dedicated compacted block, not a notice row');
        assert.ok(!/block\.process = false/.test(ccBranch) && !/block\.batchId = ''/.test(ccBranch),
            'the divider is a batch member/process row: must NOT be forced resident (2026-11-28 user decision)');
        // emptyBlock 默认：compacted 不再豁免 process（随整轮 Compact 折叠）
        const ebFn = extractBlockFrom(hookSrc, 'function emptyBlock(');
        assert.ok(/process: kind !== 'error' && kind !== 'retry' && kind !== 'qa' && kind !== 'notice' && kind !== 'agent',/.test(ebFn)
            && !/kind !== 'compacted'/.test(ebFn),
            'emptyBlock must default compacted to process=true (PC PROCESS_SELECTOR parity); agent badges stay resident. bgtask is gone since 2026-12-08 (panel moved to the "···" menu sheet, no longer a bubble block)');
        assert.ok(/beforeMessages/.test(ccBranch) && /afterMessages/.test(ccBranch) && /' → '/.test(ccBranch),
            'detail must be the beforeMessages → afterMessages projection only');
        assert.ok(!/summarizeObject/.test(ccBranch), 'no protocol-field dump on the divider');
        // 文案词条：PC chat.context_compacted 同源（禁止自造 segment 译文）
        assert.ok(/t\('chat\.context_compacted'\)/.test(ccBranch),
            'divider label must use the PC-parity key chat.context_compacted');
        // 明细不上屏：PC 只进 data-detail/title 悬停，模板不得渲染 compactDetail
        assert.ok(!/\{\{ item\.compactDetail \}\}/.test(bubbleSrc),
            'compactDetail must NOT be visible text (PC keeps it in data-detail/title hover only)');
        // 12 语言词条与 PC locales 逐语言同值
        const pcMap = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', en: 'en', de: 'de', el: 'el', es: 'es', fr: 'fr', ja: 'ja', pt: 'pt', ro: 'ro', ru: 'ru', vi: 'vi' };
        Object.keys(pcMap).forEach((m) => {
            const mob = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', m + '.json'), 'utf8'));
            const pc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'ui', 'locales', pcMap[m] + '.json'), 'utf8'));
            assert.equal(mob['chat.context_compacted'], pc.chat.context_compacted,
                'chat.context_compacted must equal the PC locale value for ' + m);
        });
        // noticeKind 不再包含 context_compacted（command/rewind 仍走 notice 行）
        const noticeDecl = hookSrc.match(/const noticeKind: boolean = [^\n]+/);
        assert.ok(noticeDecl != null && !/context_compacted/.test(noticeDecl[0]),
            'context_compacted must not fall through to the generic notice row');
        // 模板：三处成员循环都要有 compacted 分支（限高窗/平铺 group/常驻平铺）
        const ccdBranches = (bubbleSrc.match(/v-else-if="item\.kind === 'compacted'" class="app-chat-bubble__ccd"/g) || []).length;
        assert.ok(ccdBranches >= 3, 'every member loop must render the compacted divider (found ' + ccdBranches + ')');
        assert.ok(/&__ccd-line \{[\s\S]*?height: 1px/.test(bubbleSrc) && /&__ccd \{[\s\S]*?flex-direction: row/.test(bubbleSrc),
            'divider must be line—label—line with real 1px views (PC .ccd-line)');
        assert.ok(/&__ccd-text \{[\s\S]*?color: var\(--color-text-tertiary\)/.test(bubbleSrc),
            'divider text must use the tertiary color (PC --text-tertiary)');
        // 成员缩进：分隔线是批次成员（2026-11-28），与其余成员同走 26px 缩进列
        const wrapFn = extractBlockFrom(bubbleSrc, 'function memberWrapClass(');
        assert.ok(!/item\.kind !== 'compacted'/.test(wrapFn),
            'the divider must take the 26px member indent like other batch members (2026-11-28)');
    }
    console.log('PASS  compacted-divider(mobile): context_compacted renders the PC line—label—line divider as a batch member (folds with lid + turn Compact), late-frame gate, label matches PC locales in 12 languages, detail stays off-screen (PC data-detail/title only)');

/* ===== 20c) 工具展开明细 PC 对齐（2026-11-27 第四轮报障「编辑等展开内容和 PC 全都不一样」）=====
   真因：移动端把工具结果 body 整段 dump 成纯文本 text（截断 2400），而 PC
   （唯一源 gourd-work/desktop/ui）每类工具有专用渲染器（window._toolRenderers）：
   edit diff 逐行着色+双列行号（args.diff / old_str+new_str 合成）、bash $命令+stdout、
   grep 归组行号、glob/ls 文件列表、read/write/todo 浅底等宽文件体。
   且明细渲染需要【完整原始入参】——args 字段是预览截断 160，必须另存 raw 字段。 */
{
	const hookSrc2 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
	const bubbleSrc2 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
	const dataSrc2 = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');
	// ① 原始入参字段：类型 + 工厂 + draft/args 与 end 两条写入路径
	['diffRaw', 'oldRaw', 'newRaw', 'commandRaw', 'todosRaw'].forEach((k) => {
		assert.ok(new RegExp(k + ': string').test(dataSrc2), 'ChatBlock must carry ' + k + ' (full raw args for PC-parity detail render)');
		assert.ok(new RegExp(k + ": ''").test(hookSrc2), 'emptyBlock must initialize ' + k);
	});
	assert.ok(/block\.diffRaw = rawDiff\.substring\(0, 4000\)/.test(hookSrc2) && /block\.diffRaw = endDiff\.substring\(0, 4000\)/.test(hookSrc2),
		'both action_draft/args and action_end must persist the full diff (capped), not the 160-char preview');
	assert.ok(/block\.commandRaw = rawCmd\.substring\(0, 2000\)/.test(hookSrc2),
		'bash command must persist in full (PC .bash-cmd renders the whole command)');
	// ② 气泡三条渲染路径全部换成 app-tool-detail 组件
	const detailTags = (bubbleSrc2.match(/<app-tool-detail v-if="item\.kind !== 'text' && item\.rowOpen && item\.body\.length > 0"/g) || []).length;
	assert.ok(detailTags >= 3, 'all three member loops must render expanded detail via app-tool-detail (found ' + detailTags + ')');
	assert.ok(/import AppToolDetail from '@\/components\/app-tool-detail\/app-tool-detail\.uvue'/.test(bubbleSrc2),
		'the bubble must import the detail component');
	// ③ 投影模块可执行断言（strip TS 后 node 直跑）
	const tdSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'tool-detail.ts'), 'utf8');
	const tdJs = tdSrc
		// 行尾无关（\r?\n）：CRLF 源文件下旧正则匹配不到 → type 别名残留 → new Function 语法错误
		.replace(/export type ToolDetailRow = \{[\s\S]*?\r?\n\}\r?\n/, '')
		.replace(/export type ToolDetail = \{[\s\S]*?\r?\n\}\r?\n/, '')
		.replace(/export /g, '')
		.replace(/:\s*ToolDetailRow\[\]\[\]/g, '').replace(/:\s*ToolDetailRow\[\]/g, '').replace(/:\s*ToolDetailRow\b/g, '')
		.replace(/:\s*ToolDetail\b/g, '')
		.replace(/:\s*string\[\]\[\]/g, '').replace(/:\s*string\[\]/g, '').replace(/:\s*number\[\]/g, '')
		.replace(/:\s*\(files: number, hits: number\) => string/g, '')
		.replace(/:\s*\(n: number\) => string/g, '')
		.replace(/:\s*\(from: number\): number/g, '')
		.replace(/:\s*\(len: number, width: number\): number/g, '')
		.replace(/:\s*string\b/g, '').replace(/:\s*number\b/g, '').replace(/:\s*boolean\b/g, '')
		.replace(/\bas ToolDetailRow\b/g, '').replace(/\bas ToolDetail\b/g, '');
	const td = new Function(tdJs + '\nreturn { toolDetailOf, stripAnsi, synthesizeEditDiff, toolDetailHeight };')();
	// ANSI 削离：CSI/OSC/裸 ESC；无 ESC 的方括号文本原样保留
	assert.equal(td.stripAnsi('\u001b[31mred\u001b[0m plain'), 'red plain', 'CSI color codes must be stripped');
	assert.equal(td.stripAnsi('\u001b]0;title\u0007after'), 'after', 'OSC sequences must be stripped at BEL');
	assert.equal(td.stripAnsi('stack[31] kept'), 'stack[31] kept', 'bracket text without ESC must survive');
	// edit：args.diff 逐行着色 + 双列行号 + 结果段
	const ed = td.toolDetailOf('edit', 'Edited a.ts at line 12', '@@ -12,2 +12,2 @@\n-old\n+new\n ctx', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.equal(ed.view, 'edit', 'edit must take the diff view');
	const addRow = ed.rows.find((r) => r.kind === 'diff-add');
	const delRow = ed.rows.find((r) => r.kind === 'diff-del');
	assert.ok(addRow && addRow.text === '+new' && addRow.num2 === '12' && addRow.num === '', 'add rows carry the new-side line number only');
	assert.ok(delRow && delRow.num === '12' && delRow.num2 === '', 'del rows carry the old-side line number only');
	assert.ok(ed.rows.some((r) => r.kind === 'result' && r.text.indexOf('Edited') === 0), 'the Edited result line must render below the diff (PC .edit-result)');
	// edit 无 args.diff：old_str/new_str 合成（首行号从结果 at line 解析）
	const synth = td.synthesizeEditDiff('a\nb', 'c', 'Edited x at line 7');
	assert.ok(synth.startsWith('@@ -7,2 +7,1 @@') && synth.indexOf('-a') >= 0 && synth.indexOf('+c') >= 0,
		'synthesizeEditDiff must anchor at the result line number (PC parity)');
	const edFail = td.toolDetailOf('edit', 'Error: old_str not found', '', 'x', 'y', '', '', true, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.ok(edFail.rows.some((r) => r.kind === 'result-error' && r.text.indexOf('Failed') === 0), 'failed edit must show the warn label + error text');
	// bash：$ 命令行 + 输出行；空输出走词条
	const bs = td.toolDetailOf('bash', 'line1\nline2', '', '', '', 'npm test', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.equal(bs.view, 'bash', 'bash must take the command view');
	assert.ok(bs.rows[0].kind === 'bash-cmd' && bs.rows[0].text === 'npm test', 'the full command must lead the bash view');
	assert.ok(bs.rows.filter((r) => r.kind === 'bash-out').length === 2, 'stdout lines must render individually');
	const bsEmpty = td.toolDetailOf('bash', '', '', '', '', 'ls', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.ok(bsEmpty.rows.some((r) => r.text === '(no output)'), 'empty stdout must fall back to the no-output label');
	// grep：路径归组 + 行号（Windows 盘符冒号不误判）+ 汇总行
	const gr = td.toolDetailOf('grep', 'C:\\work\\a.ts:12: hit one\nC:\\work\\a.ts:30: hit two\nb.ts:3: hit three', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + ' files/' + h + ' hits', (n) => n + '');
	assert.equal(gr.view, 'grep', 'grep output must take the grouped view');
	assert.ok(gr.rows[0].kind === 'summary' && gr.rows[0].text === '2 files/3 hits', 'summary counts files and hits');
	const hit = gr.rows.find((r) => r.kind === 'grep-hit');
	assert.ok(hit && hit.num === '12' && hit.text === 'hit one', 'drive-letter colons must not break line-number parsing');
	assert.equal(gr.rows.filter((r) => r.kind === 'grep-file').length, 2, 'hits must group under their file paths');
	// glob/ls：[FILE]/[DIR] 列表 + 汇总；树形字符走兜底
	const gl = td.toolDetailOf('glob', '[FILE] a.ts\n[DIR] sub\n[FILE] b.md', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + ' items');
	assert.equal(gl.view, 'files', 'glob listing must take the file view');
	assert.ok(gl.rows[0].text === '3 items' && gl.rows.some((r) => r.kind === 'file-dir' && r.text === 'sub'), 'file listing carries a summary and DIR rows');
	const tree = td.toolDetailOf('ls', 'root\n├── a\n└── b', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.equal(tree.view, 'file', 'tree output must fall back to the plain file body (PC renderFileListing parity)');
	// read/todo：浅底文件体；todo 优先取入参原文
	const rd = td.toolDetailOf('read', 'line1\nline2', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.equal(rd.view, 'file', 'read output must take the file body view');
	const todo = td.toolDetailOf('todowrite', 'saved ok', '', '', '', '', '- [x] done\n- [ ] next', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.ok(todo.rows.some((r) => r.text === '- [x] done'), 'todowrite must prefer the raw todos markdown (PC renderTodoMarkdown)');
	// 思考/兜底：plain 行逐行投影
	const th = td.toolDetailOf('', 'thought line1\nthought line2', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.equal(th.view, 'file', 'thinking body falls to the plain projection');
	assert.equal(th.rows.length, 2, 'thinking lines project one row each');
	// 【2026-11-27「展开后大片空白」回归锁】toolDetailHeight 必须与投影渲染几何同源：
	// ① 2 短行思考体 = 2×18 + 24（内外边距），绝不按原文长度虚估
	const thH = td.toolDetailHeight('', 'thought line1\nthought line2', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '', 300);
	assert.equal(thH, 2 * 18 + 24, 'two short thinking lines must estimate exactly 2 rows + box margins (no blank overshoot)');
	// ② edit：高度由 diff 行数决定（body 只是短结果句）——旧「body/40」估算的真因场景
	const edH = td.toolDetailHeight('edit', 'Edited a.ts at line 12', '@@ -12,2 +12,2 @@\n-old\n+new\n ctx', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '', 300);
	assert.ok(edH >= 4 * 18 + 24 && edH <= 4 * 18 + 24 + 22, 'edit height must follow the diff rows (4) + result line, not the short body text');
	// ③ todo：todosRaw 优先（body 是 saved ok 一句）
	const todoH = td.toolDetailHeight('todowrite', 'saved ok', '', '', '', '', '- [x] done\n- [ ] next', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '', 300);
	assert.equal(todoH, 2 * 18 + 24, 'todo height must follow the raw todos lines, not the result body');
	// ④ grep：投影丢弃非命中行——按原文折算的虚高必须消失
	const grH = td.toolDetailHeight('grep', 'junk line\nC:\\a.ts:1: hit\nmore junk\nand more junk here', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '', 300);
	const grProj = td.toolDetailOf('grep', 'junk line\nC:\\a.ts:1: hit\nmore junk\nand more junk here', '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '');
	assert.ok(grH <= grProj.rows.length * 22 + 24 + 12, 'grep height must follow projected rows only (dropped junk lines never inflate the window)');
	// ⑤ 长行折行必须计入（等宽 12px ≈ 8px/字符保守折算）
	const longH = td.toolDetailHeight('read', 'x'.repeat(600), '', '', '', '', '', false, '(no output)', 'Failed', (f, h) => f + '/' + h, (n) => n + '', 300);
	assert.ok(longH > 24 + 18, 'a 600-char single line must wrap into multiple rows in the estimate');
	// 【codereview 回归锁】思考/agent 展开体同样有灰底——PC .thinking-inner-out
	// { padding:8px 14px; background:var(--bg-code) }（与 .tool-plain-out 同族），
	// 旧断言「PC 思考展开无底色卡」是错的，透明就是又一次「和 PC 不一致」。
	const tdComp0 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-tool-detail', 'app-tool-detail.uvue'), 'utf8');
	assert.ok(!/item\.kind === 'thinking' \|\| item\.kind === 'agent'\) return false/.test(tdComp0),
		'thinking/agent bodies must NOT stay transparent (PC .thinking-inner-out has --bg-code)');
	assert.ok(/const boxed: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => true\)/.test(tdComp0),
		'every expanded body takes the boxed --bg-code container (PC parity)');
	// ④ 组件与词条：明细组件必须消费投影模块 + 5 个 PC 同源词条逐语言同值
	const tdComp = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-tool-detail', 'app-tool-detail.uvue'), 'utf8');
	assert.ok(/import \{ toolDetailOf \} from '@\/utils\/tool-detail'/.test(tdComp), 'the detail component must consume the shared projection module');
	assert.ok(/var\(--color-git-add-bg\)/.test(tdComp) && /var\(--color-bg-code\)/.test(tdComp),
		'diff/box backgrounds must use the PC-parity palette vars (no hard-coded colors)');
	assert.ok(!/box-shadow/.test(tdComp), 'the detail component must not fabricate shadows (PC tool bodies have none)');
	assert.ok(!/^\s*\.theme-dark /m.test(tdComp), 'no descendant theme rules (vapor drops them silently)');
	const pcMap2 = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', en: 'en', de: 'de', el: 'el', es: 'es', fr: 'fr', ja: 'ja', pt: 'pt', ro: 'ro', ru: 'ru', vi: 'vi' };
	Object.keys(pcMap2).forEach((m) => {
		const mob = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', m + '.json'), 'utf8'));
		const pc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'ui', 'locales', pcMap2[m] + '.json'), 'utf8'));
		['files', 'matches', 'items', 'no_output', 'edit_failed'].forEach((k) => {
			assert.equal(mob['chat.detail.' + k], pc.chat[k], 'chat.detail.' + k + ' must equal the PC locale value for ' + m);
		});
	});
}
console.log('PASS  tool-detail(mobile): expanded bodies render PC-parity views (edit diff w/ line numbers, bash $cmd+stdout, grep groups, file listings, todo raw markdown), full raw args persisted on draft+end, ANSI stripped, 5 detail labels match PC locales in 12 languages');

    /* ===== 21) 裸 __DEV__ 禁令（2026-11-26 第十一轮真因）=====
       vapor 编译产物（app-service.js）不定义 __DEV__（实测：产物中 2 次引用、
       0 次定义；HBuilderX 全插件亦无注入）。真机执行裸 `if (__DEV__)` 即抛
       ReferenceError。上一版两处裸引用构成连环炸：
       ① consumeFrame 元数据帧分支（context_size/trace 每轮必达）先炸；
       ② safeConsumeFrame 的 catch 块里第二处再炸 → 异常逃逸出帧级隔离 →
          整个回放循环被外层 catch 吞掉 → 降级文本快照 = 用户报障的
          「只剩思考+正文、过程工具全丢」。
       sim 把 __DEV__ 作为函数参数注入恒可解析，纯 Node 永不抛，故未暴露。
       回归锁：
       a) hook 源码禁止裸 __DEV__ 条件/取值：所有引用必须走 `typeof __DEV__`
          守卫（typeof 对未声明标识符永不抛，语言规范保证）；
       b) safeConsumeFrame 的 catch 块内日志必须再包一层 try/catch——
          帧级隔离层自身对任何输入都不得抛。 */
    {
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const lines = hookSrc.split('\n');
        const bare = [];
        lines.forEach((l, i) => {
            if (!/__DEV__/.test(l)) return;
            if (/^\s*(\/\/|\*|\/\*)/.test(l)) return; // 注释行豁免
            if (/typeof __DEV__/.test(l)) return;      // typeof 守卫合法
            bare.push((i + 1) + ': ' + l.trim());
        });
        assert.equal(bare.length, 0, 'bare __DEV__ reference (undefined on-device → ReferenceError kills replay): ' + bare.join(' | '));
        const guarded = (hookSrc.match(/typeof __DEV__ !== 'undefined' && __DEV__/g) || []).length;
        assert.ok(guarded >= 2, 'dev-log sites must use the typeof guard (found ' + guarded + ')');
        const safeFn = extractBlockFrom(hookSrc, 'function safeConsumeFrame(');
        assert.ok(/catch \(_logErr\)/.test(safeFn), 'the isolation wrapper must never let its own logging throw escape');
    }
    console.log('PASS  no-bare-dev-flag(mobile): __DEV__ only behind typeof guards, isolation wrapper logging is throw-proof');

    /* ---------------- 22) 终态闸门（2026-11-26 用户实机报障「任务都执行完毕了，
       移动端历史消息还有计时」）回归锁。真因：done/error 收口后迟到的过程帧
       （Rust forwarder 后台帧 / 重连补帧 / 回放 done 后迟到帧）经 ensureProcessBatch
       在已终态消息上重开 loading 盖子且无人收口 → 盖子每秒刷「正在执行中 · Ns」；
       旧 settleTerminalBatchHeads 只挂在 file_changes 一条路径，无快照的 run 永不收敛。
       修复：TurnState.runSettled 终态标记 + consumeFrame 过程帧闸门（桌面 finishStream
       后 PHASE_DONE 不再开新批同口径）。锁：
       a) 闸门存在且只挡过程帧（processKind 判定与 ensureProcessBatch 同帧入口）；
       b) 所有终态收口点必须置 runSettled（done/error/停止/回放尾条/replay 收口）；
       c) 新轮边界必须清零（user 帧切轮、resume、probeRunning 接流、resetTurnState）。 */
    {
        const hookSrc22 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        assert.ok(/runSettled: boolean/.test(hookSrc22), 'TurnState must carry the runSettled terminal flag');
        assert.ok(/if \(processKind && state\.runSettled\) return/.test(hookSrc22),
            'process frames must be gated once the run settled (stray loading lid = per-second elapsed ticker)');
        const setSites = (hookSrc22.match(/runSettled = true/g) || []).length;
        assert.ok(setSites >= 5, 'every terminal settle site must arm the gate (found ' + setSites + ')');
        const clearSites = (hookSrc22.match(/runSettled\s*[:=]\s*false/g) || []).length;
        assert.ok(clearSites >= 4, 'new-run boundaries must disarm the gate (found ' + clearSites + ')');
        // user 帧切轮清零必须早于 historyReplay 分支（两条路径共用），且实时路径也覆盖
        const userBranch = extractBlockFrom(hookSrc22, "if (kind === 'user' || kind === 'user_input')");
        assert.ok(/turnStateOf\(sessionId\)\.runSettled = false/.test(userBranch)
            && userBranch.indexOf('runSettled = false') < userBranch.indexOf('if (historyReplay.has(sessionId))'),
            'the user-frame turn boundary must clear runSettled before the replay branch (live new runs rely on it)');
    }
    console.log('PASS  terminal-gate(mobile): settled runs drop late process frames, new runs disarm the gate');

    /* ---------------- 23) 远端新轮接管（2026-11-27 用户实机报障「移动端先进入
       已完成任务，桌面端再在这个任务内发送消息，移动端无法正常显示正在运行的消息」）
       回归锁。真因：上一轮 done 收口后 running 清空，且旧实现只在 probeRunning
       命中 running 时才登记帧处理器、打开后再无任何再探测机制——桌面端随后发起的
       新 run 帧全部无人消费，界面永远停在上一轮「已完成」。修复三道防线：
       a) 常驻帧订阅：打开会话即 onFrame（不只依赖 probeRunning 命中）；
       b) 帧级自接管：live 路径 user 帧到达且不在 running → 置运行态+武装看门狗；
       c) 空闲对账探针：15s rounds=1 探针发现 running=true → attachRemoteRun 接管；
       d) 切回重探：loadMessages 对已加载空闲会话即时重探一次。 */
    {
        const hookSrc23 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        // a) 首屏回放结束前先登记常驻订阅，状态探测并行后台执行且不得拖住骨架屏
        const loadInner = extractBlockFrom(hookSrc23, 'async function loadMessagesInner(');
        assert.ok(/onFrame\(id,[\s\S]{0,300}probeRunning\(id\)[\s\S]{0,200}probePendingQuestion\(id\)/.test(loadInner),
            'opening a session must register a resident frame handler before starting both background probes');
        assert.ok(!/await\s+probe(?:Running|PendingQuestion)\(id\)/.test(loadInner),
            'status probes must not hold the first-screen history loading state');
        // b) user 帧自接管：不在 running 且非回放时置运行态（attached=true：真正接流，区别于列表行仅展示态）
        const userBranch23 = extractBlockFrom(hookSrc23, "if (kind === 'user' || kind === 'user_input')");
        assert.ok(/if \(!running\.has\(sessionId\) && !historyReplay\.has\(sessionId\)\) \{[\s\S]{0,900}markRunning\(sessionId, true\)[\s\S]{0,900}armRunWatchdog\(sessionId\)/.test(userBranch23),
            'a live user frame arriving on an idle session must self-attach the run (running + watchdog)');
        // c) attachRemoteRun 是唯一接管实现，且含补帧+看门狗
        const attach = extractBlockFrom(hookSrc23, 'function attachRemoteRun(id: string, data: ApiBody)');
        assert.ok(/markRunning\(id, true\)/.test(attach) && /onFrame\(id,/.test(attach)
            && /catchUpFrames\(id\)/.test(attach) && /armRunWatchdog\(id\)/.test(attach)
            && /if \(isAttached\(id\)\) return/.test(attach),
            'attachRemoteRun must set running, register handler, catch up frames and arm the watchdog');
        assert.ok(/function probeRunning\(id: string\): Promise<void> \{[\s\S]{0,400}probeRunningInner\(id\)/.test(hookSrc23),
            'probeRunning must be a single-flight wrapper around the one inner implementation');
        assert.ok(/async function probeRunningInner[\s\S]{0,1600}attachRemoteRun\(id, data\)/.test(hookSrc23),
            'probeRunning must delegate the attach to attachRemoteRun (single implementation)');
        assert.ok(/if \(data\.running === true\) attachRemoteRun\(id, data\)/.test(hookSrc23),
            'the idle reconciliation probe must attach when the kernel reports running');
        // d) 切回重探：已加载空闲会话再次打开即时重探（空闲 = 未接流；列表点亮的 running 不算接流）
        const loadMsgs = extractBlockFrom(hookSrc23, 'function loadMessages(id: string)');
        assert.ok(/loaded\.has\(id\) && !isAttached\(id\)[\s\S]{0,300}probeRunning\(id\)/.test(loadMsgs),
            're-opening a loaded idle session must re-probe immediately (do not wait for the 15s probe)');
        // 设备切换必须撤掉空闲探针定时器（旧设备对账不得写新设备会话）
        const resetDev = extractBlockFrom(hookSrc23, 'function resetForDeviceChange()');
        assert.ok(/idleProbeTimer/.test(resetDev) && /clearTimeout\(idleProbeTimer\)/.test(resetDev),
            'device switch must cancel the idle reconciliation probe timer');
        // 探针带审计标记且内核容忍未知 query 字段（ReplayQuery 无 deny_unknown_fields）
        assert.ok(/idleProbe=1/.test(hookSrc23), 'idle probe must carry its audit marker');
    }
    console.log('PASS  remote-run-takeover(mobile): idle sessions detect and attach to runs started elsewhere');

    /* ---------------- 24) 挂起恢复闸门清零（2026-11-27 code review 发现的终态闸门
       回归）回归锁。真因：done(suspended) 收口置 runSettled + 删 running（防挂起
       等待期迟到帧开计时盖子）；本端作答经 submitInteract 清闸门，但他端作答
       （桌面先答/批准审批）时移动端只收到 question_answered / hitl_released 帧——
       旧实现不清 runSettled，spawn_resume 续跑段的过程帧被终态闸门全丢。锁：
       a) question_answered/hitl_released 分支必须清 runSettled；
       b) 同分支必须恢复运行态（running + 看门狗），回放期除外；
       c) user 帧自接管与 attachRemoteRun 的 runId 写入必须带空值守卫
          （内核 user 帧不带 runId，空值覆写会废掉停止判停的权威 runId）。 */
    {
        const hookSrc24 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const qaBranch = extractBlockFrom(hookSrc24, "if (kind === 'question_answered' || kind === 'hitl_released')");
        assert.ok(/state\.runSettled = false/.test(qaBranch),
            'resume signal frames must disarm the terminal gate (other-client answers rely on it)');
        assert.ok(/if \(!running\.has\(sessionId\) && !historyReplay\.has\(sessionId\)\) \{[\s\S]{0,300}markRunning\(sessionId, true\)[\s\S]{0,300}armRunWatchdog\(sessionId\)/.test(qaBranch),
            'resume signal frames must restore the running state (live path only, not during replay)');
        const userBranch24 = extractBlockFrom(hookSrc24, "if (kind === 'user' || kind === 'user_input')");
        assert.ok(/const frameRunId: string = fieldString\(frame, 'runId'\)[\s\S]{0,200}if \(frameRunId\.length > 0\) c\.runId = frameRunId/.test(userBranch24),
            'user-frame self-takeover must guard runId against empty overwrite (kernel user frames carry no runId)');
        const attach24 = extractBlockFrom(hookSrc24, 'function attachRemoteRun(id: string, data: ApiBody)');
        assert.ok(/if \(probeRunId\.length > 0\) cursor\.runId = probeRunId/.test(attach24),
            'attachRemoteRun must guard runId against empty overwrite');
    }
    console.log('PASS  suspend-resume-gate(mobile): resume signal frames disarm the terminal gate and restore running state');

    /* ---------------- 25) 孤儿 loading 盖子（2026-11-27 用户实机报障「任务都执行
       结束了，移动端进入任务的时候消息顶部还展示正在执行中」）回归锁。真因：
       closeBatch 旧实现 `if (!state.batchOpen) return` + 按全局 state.batchId 找
       盖子——回放 done 分支收口后迟到过程帧重开的盖子、切轮/收口错位产生的失配
       盖子永远无人认领（status=loading + startedAt>0 → batchLabel 每秒刷
       「正在执行中 · Ns」）。修复口径：closeBatch 按【尾条自身全部 loading 盖子
       实体】收口，成员按盖子 id 统计；终态收口点补扫 settleLoadingHeadsOf。锁：
       a) closeBatch 不得再以 state.batchOpen 作早退守卫（孤儿盖子收不掉的根因）；
       b) closeBatch 必须扫尾条全部 loading 批次盖子（filter kind=batch+loading）；
       c) 无守卫定格助手 settleLoadingHeadsOf 存在，且被终态收口点调用
          （finishProcessingTail / replayFrom 兜底 / 更早轮前插 / sealEarlierHead）；
       d) done/error 终态分支必须补扫（尾条已终态时 processing 守卫不成立的路径）。 */
    {
        const hookSrc25 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const closeFn = extractBlockFrom(hookSrc25, 'function closeBatch(conv: Conversation, failed: boolean)');
        assert.ok(!/if \(!state\.batchOpen\) return/.test(closeFn),
            'closeBatch must NOT early-return on state.batchOpen (orphan lids were never settled — the reported bug)');
        assert.ok(/item\.kind === 'batch' && item\.status === 'loading'/.test(closeFn),
            'closeBatch must settle ALL loading batch lids of the tail message by entity, not by state.batchId lookup');
        assert.ok(/item\.batchId !== head\.id/.test(closeFn),
            'member counting/collapse must key off the lid entity id (state.batchId may be stale/mismatched)');
        assert.ok(/function settleLoadingHeadsOf\(msg: ChatMessage\)/.test(hookSrc25),
            'a guard-free per-message lid settler must exist for terminal/replay/prepend paths');
        const finishTail = extractBlockFrom(hookSrc25, 'function finishProcessingTail(conv: Conversation, elapsed: number)');
        assert.ok(/settleLoadingHeadsOf\(msg\)/.test(finishTail),
            'finishProcessingTail must sweep residual loading lids before marking the tail done');
        const prepend = extractBlockFrom(hookSrc25, 'function prependRoundsPage(id: string, frames: LinkFrame[], epoch: number)');
        assert.ok(/settleLoadingHeadsOf\(msg\)/.test(prepend),
            'earlier-rounds prepend must settle lids inside each segment (shadow state is discarded right after)');
        const sealHead = extractBlockFrom(hookSrc25, 'function sealEarlierHead(id: string, epoch: number)');
        assert.ok(/settleLoadingHeadsOf\(head\)/.test(sealHead),
            'sealEarlierHead must settle lids together with the processing head placeholder');
        const doneBranch = extractBlockFrom(hookSrc25, "if (kind === 'done')");
        assert.ok(/settleLoadingHeadsOf\(msg\)/.test(doneBranch),
            'the live done branch must sweep residual lids even when the tail is already terminal');
        const replayFn25 = extractBlockFrom(hookSrc25, 'async function replayFrom(id: string, afterSeq: number');
        assert.ok(/settleLoadingHeadsOf\(msg\)/.test(replayFn25),
            'the replay running=false fallback settle must sweep residual lids too');
        // settleTerminalBatchHeads（file_changes 路径）复用同一助手，口径唯一
        const settleFn25 = extractBlockFrom(hookSrc25, 'function settleTerminalBatchHeads(conv: Conversation, msg: ChatMessage)');
        assert.ok(/settleLoadingHeadsOf\(msg\)/.test(settleFn25),
            'settleTerminalBatchHeads must delegate to the shared lid settler (single implementation)');
    }
    console.log('PASS  orphan-lid-settle(mobile): closeBatch settles by lid entity; terminal paths sweep residual loading lids');

    /* ---------------- 26) 空壳「已处理」盖子 + 回填后 Compact + 正文对齐
       （2026-11-27 用户截图报障两问题）回归锁：
       ① 零成员批次收口后不得残留「已处理」空壳行（pruneEmptyBatchHeads，
          closeBatch/settleLoadingHeadsOf/settleOrphanLids 三处收口口径统一）；
       ② fillMissingFinalText 回填正文后必须重建 Compact（摘要头/折叠态/counts），
          并移除与最终正文同文的过程 text 段（防双份渲染）；
       ③ closeBatch 是 text 帧热路径：无盖子早退分支不得扫 conv.messages
          （更早轮全量扫描只允许在低频 settleOrphanLids）；
       ④ 过程正文 __process-md 不得 margin-left 缩进，memberWrapClass 对 text
          块豁免 __member（正文与折叠标头左对齐，用户拍板口径）。 */
    {
        const hookSrc26 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        assert.ok(/function pruneEmptyBatchHeads\(msg: ChatMessage\)/.test(hookSrc26),
            'a zero-member lid pruner must exist (empty 已处理 shells must not enter terminal history)');
        const closeFn26 = extractBlockFrom(hookSrc26, 'function closeBatch(conv: Conversation, failed: boolean)');
        assert.ok(/pruneEmptyBatchHeads\(msg\)/.test(closeFn26),
            'closeBatch must prune zero-member lids after settling');
        // 热路径锁：closeBatch 不得遍历 conv.messages（每 text 帧调用，长会话全量扫描=卡顿）
        assert.ok(!/conv\.messages\.forEach/.test(closeFn26),
            'closeBatch runs on EVERY text delta — it must not scan conv.messages (use low-frequency settleOrphanLids)');
        assert.ok(/function settleOrphanLids\(conv: Conversation\)/.test(hookSrc26),
            'earlier-round orphan sweep must live in a dedicated low-frequency helper');
        const orphanFn = extractBlockFrom(hookSrc26, 'function settleOrphanLids(conv: Conversation)');
        assert.ok(/row\.status !== 'done' && row\.status !== 'stopped'/.test(orphanFn) && /pruneEmptyBatchHeads\(row\)/.test(orphanFn),
            'settleOrphanLids must only touch terminal earlier rows and prune empty shells there');
        const doneBranch26 = extractBlockFrom(hookSrc26, "if (kind === 'done')");
        assert.ok(/settleOrphanLids\(conv\)/.test(doneBranch26), 'live done must run the earlier-round orphan sweep');
        const lidSettler26 = extractBlockFrom(hookSrc26, 'function settleLoadingHeadsOf(msg: ChatMessage)');
        assert.ok(/pruneEmptyBatchHeads\(msg\)/.test(lidSettler26),
            'settleLoadingHeadsOf must prune zero-member lids too (replay/prepend paths)');
        const fillFn26 = extractBlockFrom(hookSrc26, 'function fillMissingFinalText(id: string, msg: ChatMessage)');
        assert.ok(/msg\.compactOpen = false/.test(fillFn26) && /msg\.summary\.length === 0/.test(fillFn26),
            'backfill must rebuild turn Compact (summary head + collapsed) after writing msg.text');
        assert.ok(/item\.kind === 'text' && item\.body === finalText/.test(fillFn26),
            'backfill must drop the process text segment identical to the final body (no double render)');
        const bubble26 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        const mdStyle = bubble26.match(/&__process-md \{[\s\S]*?\}/);
        assert.ok(mdStyle != null && /margin-left: 0/.test(mdStyle[0]) && !/margin-left: 20px/.test(mdStyle[0]),
            'process markdown must not carry the legacy 20px indent (body aligns with fold headers)');
        const wrapFn = bubble26.match(/function memberWrapClass\(item: ChatBlock\): string \{[\s\S]*?\n\t\}/);
        assert.ok(wrapFn != null && /item\.kind !== 'text'/.test(wrapFn[0]),
            'memberWrapClass must exempt text segments from the 26px member indent');
    }
    console.log('PASS  empty-lid-prune+backfill-compact+body-align(mobile): no 已处理 shells; backfill rebuilds Compact; body flush-left');

    /* ---------------- 27) 消息列表贴底跟随门禁（2026-11-27 用户报障
       「消息内容展示后上下滑动会卡住」）回归锁：
       ① 旧实现 scrollTick 每帧无条件拽底（每 token + 60ms 补滚），用户上滑读历史
          被程序滚动打断——「滑不动」真因。watch 主路径与补滚路径都必须过 listMayFollow；
       ② 手势判定：touchstart/touchend/touchcancel 三事件齐全（cancel 是外层
          list-view 抢占手势时的唯一收尾信号，漏绑=标志永真）；
       ③ 离底暂停只认手势期（scroll-anchoring 内容长高的 scroll 不算上滑）；
          回底恢复走 gap≤48 + scrolltolower 双保险；
       ④ 切会话必须重置跟随态（上一会话的暂停态不得残留）；
       ⑤ 批次滚动窗同修：followBottom 手势期不下发 scroll-top、touchcancel 补绑、
          惯性窗内离底同样暂停跟随。 */
    {
        const chat27 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        assert.ok(/const listPinned: Ref<boolean> = ref<boolean>\(true\)/.test(chat27),
            'the message list must have a pinned-follow gate (unconditional per-token scroll fights the user gesture)');
        assert.ok(/function listMayFollow\(\): boolean \{[\s\S]*?listPinned\.value && !listTouching\.value && Date\.now\(\) >= listInertiaUntil/.test(chat27),
            'listMayFollow must require pinned AND no active gesture/inertia (program scroll during a drag breaks native scrolling)');
        const tickWatch = extractBlockFrom(chat27, 'watch(scrollTick, (): void => {');
        const mayFollowCalls = (tickWatch.match(/if \(!listMayFollow\(\)\) return/g) || []).length;
        assert.ok(mayFollowCalls >= 2,
            'BOTH the nextTick follow and the 60ms fix-up must pass the follow gate (found ' + mayFollowCalls + ')');
        assert.ok(/@scroll="onListScroll" @scrolltolower="onListLower" @scrollend="onListScrollEnd"/.test(chat27)
            && /@touchstart="onListTouchStart" @touchend="onListTouchEnd" @touchcancel="onListTouchEnd"/.test(chat27),
            'list-view must wire scroll/lower/scrollend + all three touch events (touchcancel is the only close signal when the gesture is stolen)');
        const listScrollFn = extractBlockFrom(chat27, 'function onListScroll(e: UniScrollEvent): void {');
        assert.ok(/gesturing && gap > 48/.test(listScrollFn),
            'leaving the bottom must only pause follow during a user gesture (anchoring growth events are not swipes)');
        assert.ok(/gap >= 0 && gap <= 48/.test(listScrollFn) && /function onListLower\(\): void \{[\s\S]*?listPinned\.value = true/.test(chat27),
            'returning to the bottom must resume follow (gap check + scrolltolower fallback)');
        assert.ok(/d\.scrollHeight - d\.scrollTop - listViewport/.test(chat27) && /getBoundingClientRect\(\)/.test(chat27),
            'gap must subtract the measured viewport height (content-minus-scroll alone always reads as off-bottom)');
        const switchWatch = extractBlockFrom(chat27, 'watch(activeId, (): void => {');
        assert.ok(/listPinned\.value = true/.test(switchWatch) && /listInertiaUntil = 0/.test(switchWatch),
            'switching conversations must reset the follow gate (a paused state must not leak across conversations)');
        // 批次滚动窗同口径
        const bubble27 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        assert.ok(/@touchcancel="onWindowTouchEnd\(seg\.key\)"/.test(bubble27),
            'the batch window must handle touchcancel (stolen gestures never fire touchend; a stuck flag kills follow forever)');
        const followFn27 = extractBlockFrom(bubble27, 'function followBottom(key: string): void {');
        assert.ok(/if \(winGesturing\(key\)\) return/.test(followFn27),
            'followBottom must not push scroll-top during a gesture/inertia window (it interrupts native scrolling)');
        assert.ok(/function winGesturing\(key: string\): boolean/.test(bubble27)
            && /winInertia/.test(bubble27),
            'the window gesture gate must include the 300ms inertia window (fling scrolling still belongs to the user)');
        const winScrollFn27 = extractBlockFrom(bubble27, 'function onWindowScroll(key: string, e: UniScrollEvent): void {');
        assert.ok(/if \(winGesturing\(key\)\) winPinned\.set\(key, false\)/.test(winScrollFn27),
            'window scroll pause must use the shared gesture gate (touching OR inertia), not the raw touching flag');
    }
    console.log('PASS  scroll-follow-gate(mobile): list + batch window follow only when pinned & gesture-free; touchcancel wired; conversation switch resets');

    /* ---------------- 28) 主题 token 存在性门禁（2026-11-27 用户报障
       「添加内容图标暗色看不见，你都没动手改怎么说改完了」）回归锁：
       真因不是某个页面手滑，而是引用了 theme.scss 里根本不存在的 token
       （--color-text-primary / --color-fill-secondary）。原生端 var() 解析
       失败静默落默认黑/透明：亮色碰巧能看，暗色深底上图标隐形、磁贴无底。
       此前各轮只查「成对/半透明」，从没查过「token 是否被定义」——本门禁
       全量扫描 pages+components 的每一个 var(--color-*)，必须能在
       theme.scss 调色板（或 rice 桥接表）里找到定义。 */
    {
        const theme28 = fs.readFileSync(path.join(__dirname, '..', 'styles', 'theme.scss'), 'utf8');
        const defined28 = new Set();
        // 调色板两张表的键（'bg-card': ... → --color-bg-card）
        for (const m of theme28.matchAll(/^\s*'([a-z0-9-]+)':/gm)) defined28.add('--color-' + m[1]);
        // theme.scss 里显式声明的其他自定义属性（rice 桥接等）
        for (const m of theme28.matchAll(/(--[a-z0-9-]+)\s*:/g)) defined28.add(m[1]);
        const roots28 = ['pages', 'components'].map((d) => path.join(__dirname, '..', d));
        const uvueFiles28 = [];
        const walk28 = (dir) => {
            for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
                const p = path.join(dir, ent.name);
                if (ent.isDirectory()) walk28(p);
                else if (ent.name.endsWith('.uvue')) uvueFiles28.push(p);
            }
        };
        roots28.forEach(walk28);
        assert.ok(uvueFiles28.length >= 20, 'token gate must scan the real page/component tree (found ' + uvueFiles28.length + ' files)');
        const offenders28 = [];
        for (const file of uvueFiles28) {
            const text28 = fs.readFileSync(file, 'utf8');
            for (const m of text28.matchAll(/var\((--color-[a-z0-9-]+)\)/g)) {
                if (!defined28.has(m[1])) {
                    const line28 = text28.slice(0, m.index).split('\n').length;
                    offenders28.push(path.relative(path.join(__dirname, '..'), file) + ':' + line28 + ' ' + m[1]);
                }
            }
        }
        assert.equal(offenders28.length, 0,
            'undefined theme tokens silently fall back to black/transparent on-device (dark-mode invisibility). Fix these references:\n  ' + offenders28.join('\n  '));
        // 具体报障位点锁死：添加内容三磁贴图标/文字 + composer 附件 chips
        const plus28 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
        assert.ok(!/var\(--color-text-primary\)/.test(plus28), 'plus-sheet must not reference the nonexistent --color-text-primary (primary text token is --color-text)');
        const tileIcons28 = (plus28.match(/rice-icon name="(?:camera|photo|upload)" size="24px" color="var\(--color-text-secondary\)"/g) || []).length;
        assert.equal(tileIcons28, 3, 'all three attach tiles must color their icons with a real theme token (PC .plus-menu-item svg parity)');
        const tileBlock28 = plus28.match(/&__tile \{[\s\S]*?\n\t\t\}/);
        assert.ok(tileBlock28 != null && /border-color: var\(--color-border\)/.test(tileBlock28[0]),
            'attach tiles need the PC .attachment-item-file 1px border (dark card bg is only 5 gray levels above the sheet bg)');
        const composer28 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-composer', 'app-composer.uvue'), 'utf8');
        assert.ok(!/var\(--color-fill-secondary\)/.test(composer28), 'composer must not reference the nonexistent --color-fill-secondary');
        const attachBlock28 = composer28.match(/&__attach \{[\s\S]*?\n\t\t\}/);
        assert.ok(attachBlock28 != null && /background-color: var\(--color-bg-hover\)/.test(attachBlock28[0])
            && /border-color: var\(--color-border\)/.test(attachBlock28[0]),
            'pending-attachment chips must use real tokens with PC .attachment-item-file geometry (bg-hover + border)');
    }
    console.log('PASS  theme-token-existence(mobile): every var(--color-*) in pages/components is defined in theme.scss; plus-sheet tiles + composer chips use real tokens');

    /* ===== 29) 问答卡 PC 对齐（2026-11-28 用户报障「问答卡显示与 PC 不一致 + 卡前/卡后过程被统一折叠，
       PC 是按顺序折叠」+「卡片文字内容被遮挡」）=====
       真因三条：
       ① 续跑段另起新 AI 消息：挂起 done(suspended) 把尾条收成终态后，question_answered /
          resolveInteract 走 appendStreamingPlaceholder → 视觉上「上条盖子 → 卡 → 下条盖子」
          三段竖排，PC 是同一气泡内按锚点分段（appendQuestionAnswerRecord → advanceBodyPointer）。
       ② 卡后过程帧并进卡前盖子：闭环时不清 state.batchId，ensureProcessBatch 看到 batchOpen
          仍 true 就复用旧盖子 → 卡前/卡后成员统一折叠。
       ③ 已答回显只把答案原文拼一行灰字；PC 是 .qa-record「我的回答」记录卡。
       ④ vapor 下 flex column 容器默认 align-items:flex-start，子 <text> 超宽被【截断而非折行】。 */
    {
        const hook29 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const bubble29 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        const card29 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-interact-card', 'app-interact-card.uvue'), 'utf8');
        const data29 = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');

        // ① 续跑段并回尾条：两条闭环路径都不得再 appendStreamingPlaceholder
        const resolveFn29 = stripComments(extractBlock('function resolveInteract('));
        assert.ok(resolveFn29 != null && !/appendStreamingPlaceholder/.test(resolveFn29),
            'resolveInteract must flip the tail back to processing instead of opening a new AI message (resume must stay in the card\'s bubble, PC anchor semantics)');
        assert.ok(/msg\.status = 'processing'/.test(resolveFn29) && /msg\.summary = ''/.test(resolveFn29),
            'resolveInteract must reset status + clear the suspended Compact summary so the resume done recomputes it');
        const answeredBranch29 = stripComments(extractBlock("if (kind === 'question_answered' || kind === 'hitl_released')"));
        assert.ok(answeredBranch29 != null && !/appendStreamingPlaceholder/.test(answeredBranch29),
            'the answered-frame branch must also keep the resume segment in the same AI message');
        assert.ok(/if \(msg != null && hit && msg\.status !== 'processing'\)/.test(answeredBranch29),
            'the tail flip must be gated on the card actually being in this tail (hit) to avoid touching unrelated tails');

        // ② 交互卡是批次边界：三条路径都清 state.batchId/batchOpen
        const questionBranch29 = stripComments(extractBlock("if (kind === 'question' || kind === 'hitl')"));
        assert.ok(questionBranch29 != null && /turnStateOf\(conv\.id\)\.batchId = ''/.test(questionBranch29)
            && /turnStateOf\(conv\.id\)\.batchOpen = false/.test(questionBranch29),
            'building a question/hitl card must cut the running batch so post-card frames open a new lid');
        assert.ok(answeredBranch29 != null && /state\.batchId = ''/.test(answeredBranch29) && /state\.batchOpen = false/.test(answeredBranch29),
            'closing a question/hitl card must cut the running batch (post-card frames open a new lid)');
        assert.ok(/block\.batchId = ''/.test(questionBranch29) && /block\.process = false/.test(questionBranch29),
            'the interact card itself must never be a batch member nor fold with the turn Compact (PC isInteractiveCard)');

        // ②-b【2026-11-28 code review · 三漏洞静态锁】
        // (a) 挂起前正文不丢：两条翻回路径都必须把挂起前 msg.text 还原成 text 段块（否则续跑收口
        //     promoteLastTextSegment 覆写 msg.text，回答永久丢失）
        assert.ok(/hasVisibleContent\(priorFinal\)/.test(resolveFn29) && /msg\.blocks\.splice\(at, 0, restored\)/.test(resolveFn29),
            'resolveInteract must restore the suspended final text as a text segment before the card (resume done would otherwise overwrite it)');
        assert.ok(/hasVisibleContent\(priorFinal\)/.test(answeredBranch29) && /msg\.blocks\.splice\(at, 0, restored\)/.test(answeredBranch29),
            'the answered-frame branch must restore the suspended final text as a text segment before the card');
        // (b) 卡后首 delta 不丢 / 不串段：question 帧收口正文段；两条闭环路径清 textKey
        assert.ok(/closeTextSegment\(conv\)/.test(questionBranch29),
            'the question/hitl frame must close the current text segment (post-card text must not reuse the pre-card textKey)');
        assert.ok(/state\.textKey = ''/.test(answeredBranch29) && /state\.textKey = ''/.test(resolveFn29),
            'both resume paths must clear textKey so the first post-card text delta opens a fresh segment');
        // (c) 竞态孤儿盖子：resolveInteract 不得无条件清批次——尾条仍有 loading 盖子 = 续跑已开跑
        assert.ok(/item\.kind === 'batch' && item\.status === 'loading'/.test(resolveFn29) && /if \(!lidOpen\)/.test(resolveFn29),
            'resolveInteract must not clear batch state when a resume lid is already open (frame-before-HTTP race leaves an orphan lid)');

        // bubble：交互卡独立成段（锚点），永不进限高滚动窗
        const segStart29 = bubble29.indexOf('const segments: ComputedRef<BubbleSegment[]> = computed<BubbleSegment[]>((): BubbleSegment[] => {');
        assert.ok(segStart29 >= 0, 'bubble must expose the segments computed');
        const segEnd29 = bubble29.indexOf('\n})', segStart29);
        const segFn29 = bubble29.substring(segStart29, segEnd29 > 0 ? segEnd29 + 3 : undefined);
        assert.ok(/if \(item\.interact\.length > 0\) \{\s*out\.push\(\{ key: item\.id, head: null, members: \[item\]/.test(segFn29),
            'interact cards must be emitted as standalone (head=null) segments BEFORE batch ownership, so they can never be swallowed into a batch or the capped scroll window');

        // ③ 记录卡结构化：类型 + 工厂 + 三处闭环写入 + 组件渲染
        assert.ok(/export type AskRecordItem = \{/.test(data29) && /resolvedItems: AskRecordItem\[\]/.test(data29),
            'ChatBlock must carry resolvedItems (PC .qa-record-item projection)');
        const emptyFn29 = stripComments(extractBlock('function emptyBlock('));
        assert.ok(emptyFn29 != null && /resolvedItems: \[\]/.test(emptyFn29), 'emptyBlock must initialize resolvedItems');
        assert.ok(/function askRecordItemsOf\(block: ChatBlock, frame: LinkFrame\)/.test(hook29)
            && /function askRecordItemsFromAnswers\(block: ChatBlock\)/.test(hook29),
            'record projection must exist for both frame-authoritative and local-submit paths');
        assert.ok(/item\.resolvedItems = isAnswered && item\.interact === 'question' \? askRecordItemsOf\(item, frame\) : \[\]/.test(hook29),
            'the answered frame must write structured record items (and only for question cards)');
        assert.ok(/block\.resolvedItems = recordItems/.test(hook29),
            'local submit must write record items optimistically (frame overwrites idempotently)');
        // 整形纯函数与 PC 同名同义：短标题拆分 + 推荐字样剥除 + 多选 texts 反查
        assert.ok(/function splitAskLabel\(/.test(hook29) && /function askOptionTitleDesc\(/.test(hook29) && /function stripAskRecoWord\(/.test(hook29),
            'label shaping must mirror PC splitQuestionLabel / questionOptionView / stripQuestionRecoWord');
        assert.ok(/const supPrefix: string = '（补充：'/.test(hook29),
            'supplement extraction must use the backend formatAnswerText bracket form (PC formatQuestionAnswerForRecord)');
        // 组件：记录卡三件套 + ✓/— + 多选对勾 + 伪元素替代文案
        assert.ok(/v-else-if="resolvedItems\.length > 0"/.test(card29) && /chat\.question_record_title/.test(card29),
            'the resolved role must render the PC qa-record head (title chat.question_record_title) when record items exist');
        assert.ok(/rec\.skipped \? '—' : '✓'/.test(card29) && /chat\.question_skipped/.test(card29),
            'record rows must carry the ✓ / — mark and the skipped word (PC .qa-record-a::before)');
        assert.ok(/'（' \+ t\('chat\.question_supplement_short'\) \+ '：' \+ rec\.supplement \+ '）'/.test(card29),
            'supplement must be rendered as（补充：…）via real text (UCSS has no ::before/::after)');
        assert.ok(/v-if="isMulti\(qi\) && isOptionOn\(qi, o\.label\)" class="app-interact-card__opt-check"/.test(card29),
            'multi-select must render a real ✓ glyph inside the checked box (PC .multi.selected ::after)');

        // ④ 文字遮挡：flex column 容器 + 文本列显式 stretch；文本列 flex:1 + min-width:0
        const rootBlock29 = card29.match(/\.app-interact-card \{[\s\S]*?\n\t\t\}/);
        assert.ok(rootBlock29 != null && /align-items: stretch/.test(rootBlock29[0]) && /align-self: stretch/.test(rootBlock29[0]),
            'the card root must stretch children (vapor flex-column defaults to flex-start → wide <text> is clipped, not wrapped)');
        const optText29 = card29.match(/&__opt-text \{[\s\S]*?\n\t\t\}/);
        assert.ok(optText29 != null && /flex: 1/.test(optText29[0]) && /min-width: 0/.test(optText29[0]) && /align-items: stretch/.test(optText29[0]),
            'the option text column must be flex:1 + min-width:0 + stretch so the label wraps instead of being pushed under the recommended pill');
        const recA29 = card29.match(/&__rec-a \{[\s\S]*?\n\t\t\t&--skipped/);
        assert.ok(recA29 != null && /flex: 1/.test(recA29[0]) && /min-width: 0/.test(recA29[0]),
            'record answer text must be flex:1 + min-width:0 so the ✓ mark never overlaps the answer');
        // 不再出现「推荐」尾巴被当可见文本重复：推荐只由胶囊表达一次（词条 chat.interact.recommended）
        assert.ok(/chat\.interact\.recommended/.test(card29), 'recommended pill keeps using the existing recommended word');

        // 12 语言词条：PC 同源键同值
        const pc29 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'ui', 'locales', 'zh-CN.json'), 'utf8'));
        for (const f of langFiles) {
            const src29 = fs.readFileSync(path.join(__dirname, '..', 'locale', f), 'utf8');
            for (const k of ['chat.question_record_title', 'chat.question_skipped', 'chat.question_supplement_short']) {
                assert.ok(new RegExp('"' + k.replace(/\./g, '\\.') + '": "').test(src29), f + ' must define ' + k);
            }
            const m29 = src29.match(/"chat\.question_record_title": "([^"]*)"/);
            if (f === 'zh-Hans.json') {
                assert.ok(m29 != null && m29[1] === pc29.chat.question_record_title,
                    'zh-Hans chat.question_record_title must equal the PC value (PC-sourced word)');
            }
        }
        console.log('PASS  question-card-pc-parity(mobile): resume stays in the card bubble (no new AI message), interact card cuts batches + is a standalone segment, qa-record projection + shaping, text no longer clipped, PC-sourced words in 12 languages');
    }
    /* ---------------- 30) 列表变更推送：电脑新建任务 → 手机侧栏刷新（三端静态锁） ----------------
     * 用户报障「移动端侧栏工作空间任务不会主动更新，电脑新建了任务侧栏不刷新」。
     * 真因：列表只在登录/切设备/链路恢复时拉，没有任何「列表变了」的信号。
     * 修复链（契约 §3.5）：内核广播 session_list_changed → 桌面 device_link 从「*」通道透传
     * → 移动端 gwork-link 先于会话帧分发 → useConversations 去抖重拉。
     * 任一环被删/被改顺序，症状就原样复发，这里逐环锁死。行为级验证见 sim S25。 */
    {
        const root30 = path.join(__dirname, '..', '..');
        const linkSrc30 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-link.ts'), 'utf8');
        const hook30 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        // 移动端链路层：提示帧必须先于「sessionId 为空即丢弃」的守卫，且在 frameHandlers 分发之前——
        // 项目变更帧 sessionId 为空，会话级提示帧手机未必订阅；顺序错一点就静默丢弃。
        const feIdx30 = linkSrc30.indexOf("if (kind === 'frame') {");
        assert.ok(feIdx30 >= 0, 'gwork-link frame branch must exist');
        const hintIdx30 = linkSrc30.indexOf("=== SESSION_LIST_CHANGED)", feIdx30);
        const sidGuardIdx30 = linkSrc30.indexOf('if (sessionId.length === 0) return', feIdx30);
        const handlerIdx30 = linkSrc30.indexOf('frameHandlers.get(sessionId)', feIdx30);
        assert.ok(hintIdx30 > feIdx30 && (sidGuardIdx30 < 0 || hintIdx30 < sidGuardIdx30),
            'session_list_changed must be dispatched BEFORE the empty-sessionId guard (project changes carry no sessionId)');
        assert.ok(hintIdx30 < handlerIdx30, 'session_list_changed must be dispatched BEFORE per-session frame handlers');
        assert.ok(/export function onSessionListChanged\(/.test(linkSrc30) && /export function offSessionListChanged\(/.test(linkSrc30),
            'gwork-link must export onSessionListChanged/offSessionListChanged');
        // 会话层：订阅 + 去抖 + 在途补拉 + 设备切换清定时器
        assert.ok(/onSessionListChanged\(\(_reason: string\): void => \{\s*onListChangedHint\(\)/.test(hook30),
            'useConversations must subscribe onSessionListChanged → onListChangedHint');
        assert.ok(/LIST_HINT_DEBOUNCE_MS: number = 400/.test(hook30), 'list hint debounce window must stay 400ms');
        // 【code review 修复】refreshConversations 的 loading 去重是「丢弃」不是「延后」：去抖层
        // 若恰逢在途拉取（切设备/链路恢复后几秒内）还直接调它，这次提示就被吞了。
        // 必须是：去抖回调里在途 → 只留 pending 不调；refreshConversations 收尾统一补拉。
        const debounced30 = hook30.slice(hook30.indexOf('function onListChangedHint(): void {'), hook30.indexOf('function t(key: string'));
        assert.ok(/if \(listLoading\.value\) return\s*listHintPending = false\s*refreshConversations\(\)/.test(debounced30),
            'debounced hint must NOT call refreshConversations while a refresh is in flight (it would be dropped)');
        assert.ok(!/refreshConversations\(\)\.then\(/.test(debounced30), 'debounced hint must not chain a .then refetch; the finally hook owns the catch-up');
        const refreshTail30 = hook30.slice(hook30.indexOf('export async function refreshConversations(): Promise<void> {'), hook30.indexOf('/* ---------------- 历史懒加载'));
        const finallyIdx30 = refreshTail30.lastIndexOf('} finally {');
        assert.ok(finallyIdx30 >= 0 && /if \(isCurrent\(\)\) \{\s*listLoading\.value = false\s*(?:\/\/[^\n]*\n\s*)*if \(listHintPending\) onListChangedHint\(\)/.test(refreshTail30.slice(finallyIdx30)),
            'refreshConversations finally must catch up a hint that arrived mid-flight (same device + generation only)');
        assert.ok(/if \(listHintTimer !== 0\) \{\s*clearTimeout\(listHintTimer\)\s*listHintTimer = 0\s*\}\s*listHintPending = false/.test(hook30),
            'device switch must cancel the pending list-hint debounce (old device hints must not refetch the new device)');
        // 链路恢复整体重拉：断线期间提示帧不重放，不补拉侧栏就停在断线前快照
        const resumed30 = hook30.slice(hook30.indexOf('onLinkResumed((): void => {'), hook30.indexOf('onSessionListChanged(('));
        assert.ok(/refreshConversations\(\)/.test(resumed30), 'onLinkResumed must refetch the conversation list');
        // 桌面 device_link：必须订阅「*」通道并只透传提示帧
        const dl30 = fs.readFileSync(path.join(root30, 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        assert.ok(/const SESSION_LIST_CHANGED: &str = "session_list_changed";/.test(dl30), 'device_link must name the hint frame type');
        assert.ok(/async fn list_hint_subscription\(/.test(dl30) && /"\{\}\/web\/gate"/.test(dl30),
            'device_link must keep a session-less (/web/gate) subscription for the * channel');
        assert.ok(/if !is_session_list_hint\(&payload\) \{\s*continue;/.test(dl30),
            'device_link must drop non-hint frames from the * channel (filer_change must not reach mobile)');
        // 中继扇出改造后第三参由 hint_out 更名为 hint_sinks（同一用途：出站 sink 表），
        // 只校验调用形态存在且传入了 hint_origin/hint_auth + 取消令牌，避免被形参重命名误伤。
        assert.ok(/list_hint_subscription\(&hint_origin, &hint_auth, \w+, hint_cancel\)\.await;/.test(dl30),
            'serve_connection must spawn list_hint_subscription for every backend connection');
        // 内核：四个触发点 + 「*」通道
        const core30 = fs.readFileSync(path.join(root30, 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        assert.ok(/pub\(crate\) const SESSION_LIST_CHANGED: &str = "session_list_changed";/.test(core30), 'kernel must define the hint frame type');
        assert.ok(/broadcast_frame\(state, "\*", session_list_changed_frame\(reason, session_id\)\)\.await;/.test(core30),
            'kernel hint must go through the * channel (broadcast_session_list_changed)');
        assert.ok(/if is_new_session \{\s*broadcast_session_list_changed\(&state, SessionListReason::Created, &session_id\)\.await;/.test(core30),
            'chat_input must broadcast Created for a first-time session');
        assert.ok(/SessionListReason::Deleted, &session_id\)\.await;/.test(core30) && /SessionListReason::Renamed, &form\.session_id\)\.await;/.test(core30),
            'sessions/delete + rename must broadcast');
        const proj30 = fs.readFileSync(path.join(root30, 'gourd-work', 'core', 'src', 'server', 'projects_api.rs'), 'utf8');
        assert.ok(/SessionListReason::Project, ""\)\.await;/.test(proj30) && (proj30.match(/respond_changed\(&state, /g) || []).length === 4,
            'projects add/create/remove/rename must all broadcast Project');
        // 【code review 修复】loop 任务的运行时会话不经过 /web/chat/input：首轮由调度器直接落
        // 首条 USER 行。不广播 Created → 电脑上建的定时任务首次触发后手机侧栏永远看不到。
        const loop30 = fs.readFileSync(path.join(root30, 'gourd-work', 'core', 'src', 'server', 'scheduled_runner.rs'), 'utf8');
        const loopBody30 = loop30.slice(loop30.indexOf('pub async fn execute_scheduled_task('));
        const probeIdx30 = loopBody30.indexOf('has_user_message(&session_id)');
        const appendIdx30 = loopBody30.indexOf('store.append_message(');
        const loopHintIdx30 = loopBody30.indexOf('SessionListReason::Created');
        assert.ok(probeIdx30 >= 0 && appendIdx30 >= 0 && loopHintIdx30 >= 0 && probeIdx30 < appendIdx30 && appendIdx30 < loopHintIdx30,
            'scheduled_runner must probe has_user_message BEFORE append and broadcast Created AFTER it');
        assert.ok(/if is_new_session \{[\s\S]*?SessionListReason::Created/.test(loopBody30), 'loop Created hint must be gated on first appearance, not every tick');
        console.log('PASS  list-change-push(mobile+desktop+kernel): kernel broadcasts session_list_changed on create(chat_input+loop)/rename/delete/project, device_link relays only that frame from the * channel, gwork-link dispatches it before per-session handlers, useConversations debounces + refetches + catches up hints that arrive mid-flight + refetches after link resume');
    }

    /* ===== 31) composer 模型 chip 长名称不得挤掉发送/停止按钮（2026-11-28 用户报障
       「模型名太长或渠道商名长，输入框发送按钮右侧被截断遮挡」）=====
       真因：__tools 横向 flex 行内 __model 无宽度约束，名称多长 chip 就多宽；
       spacer 先被压到 0，随后加号/发送/停止键（默认 flex-shrink:1）一起被挤，被 box 右内边距裁掉。
       对策对齐 PC app.css .model-selector-current（chip 封顶 + 名称单行省略）：
       ① chip max-width + flex-shrink:0；② 名称 max-width + ellipsis；③ __circ 全部 flex-shrink:0。 */
    {
        const src31 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-composer', 'app-composer.uvue'), 'utf8');
        const modelBlock31 = src31.match(/&__model \{[\s\S]*?\n\t\t\}/);
        assert.ok(modelBlock31 != null, 'composer must keep the __model chip block');
        assert.ok(/max-width:\s*160px/.test(modelBlock31[0]) && /flex-shrink:\s*0/.test(modelBlock31[0]),
            'the model chip must be width-capped and never shrink (a long model/provider name must not push the send button out)');
        // App 端行数封顶必须走 text 的 max-lines 组件属性（vapor 下 :lines/lines: 编译告警且不生效）
        assert.ok(/<text class="app-composer__model-text" max-lines="1">\{\{ model \}\}<\/text>/.test(src31),
            'the model name must be capped to 1 line via the vapor text max-lines component prop');
        const modelTextBlock31 = src31.match(/&__model-text \{[\s\S]*?\n\t\t\}/);
        assert.ok(modelTextBlock31 != null && /max-width:\s*110px/.test(modelTextBlock31[0]) && /flex-shrink:\s*1/.test(modelTextBlock31[0]) && /text-overflow:\s*ellipsis/.test(modelTextBlock31[0]) && /white-space:\s*nowrap/.test(modelTextBlock31[0]),
            'the model name must be single-line ellipsized inside the chip (PC .model-name parity; CSS ellipsis is the H5 fallback)');
        const circBlock31 = src31.match(/&__circ \{[\s\S]*?\n\t\t\}/);
        assert.ok(circBlock31 != null && /flex-shrink:\s*0/.test(circBlock31[0]),
            'every circular button in the tools row must be flex-shrink:0 so send/stop/plus are never squeezed');
        assert.ok(/&__spacer \{[\s\S]*?flex:\s*1;/.test(src31), 'the spacer must stay the only shrinking element in the tools row');
    }
    /* ===== 32) 首页登录守卫 + 登录后侧栏数据链（2026-11-28 用户报障
       「首次安装未登录进来是对话页」+「登录后侧栏不显示工作空间/对话列表，杀进程重开才有」）===== */
    {
        const srcHome32 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'index.uvue'), 'utf8');
        const srcDev32 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useDevices.ts'), 'utf8');
        const srcConv32 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        // 32-a) 首页必须自守登录态：onLoad + onShow 双检，未登录 reLaunch 登录页
        assert.ok(/onLoad\(\(_q: OnLoadOptions\): void => \{ guardSignedIn\(\) \}\)/.test(srcHome32),
            'home must guard the signed-in state on onLoad (a fresh install must never land on the chat page)');
        const showIdx32 = srcHome32.indexOf('onShow((): void => {');
        const showBlock32 = showIdx32 === -1 ? '' : srcHome32.slice(showIdx32, showIdx32 + 160);
        assert.ok(/guardSignedIn\(\)/.test(showBlock32),
            'home must re-check the signed-in state on onShow (returning from background/account pages)');
        const guardBlock32 = srcHome32.match(/function guardSignedIn\(\): void \{[\s\S]*?\n\t\}/);
        assert.ok(guardBlock32 != null && /gworkSignedIn\(\)\.value/.test(guardBlock32[0]) && /uni\.reLaunch\(\{ url: LOGIN_PAGE \}\)/.test(guardBlock32[0]),
            'the guard must redirect to the login page when signed out');
        assert.ok(/const LOGIN_PAGE: string = '\/pages\/login\/index'/.test(srcHome32), 'home must target the login page route');
        // 32-b) 设备切换：只有设备真的换了才断链，且 disconnect 先于 activeDeviceId 赋值
        //       （watch 是异步 flush:'pre'；先赋值再同步 disconnect 会让 watch 回调里起的
        //       connect 撞上 manualClose）。注意：这不是「首次登录侧栏空」的病因，病因见 32-d。
        const devBlock32 = srcDev32.match(/const stored: DeviceOption \| null = deviceOf\(activeDeviceId\.value\)[\s\S]*?\n\t\t\}/);
        assert.ok(devBlock32 != null, 'useDevices must keep the stored-device reconcile branch');
        const idxDisc32 = devBlock32[0].indexOf('disconnect()');
        const idxAssign32 = devBlock32[0].indexOf('activeDeviceId.value = nextId');
        assert.ok(idxDisc32 !== -1 && idxAssign32 !== -1 && idxDisc32 < idxAssign32,
            'refreshDevices must disconnect() BEFORE assigning the new activeDeviceId (assign-first lets the id watch\'s connect race the manualClose)');
        assert.ok(/if \(nextId !== prevId\) disconnect\(\)/.test(devBlock32[0]),
            'refreshDevices must only tear the link down when the selected device actually changes');
        assert.ok(!/activeDeviceId\.value = firstOnline != null \? firstOnline\.deviceId : ''/.test(srcDev32),
            'the old assign-then-disconnect order must not come back');
        // 32-c) 兜底：设备清单到达时若会话仍空，补拉一次（listLoading 去重保证无副作用）
        assert.ok(/watch\(devices\.devices, \(\): void => \{[\s\S]*?conversations\.value\.length === 0\) \{\s*refreshConversations\(\)/.test(srcConv32),
            'useConversations must re-pull the list when the device list arrives with the conversation list still empty');
        // 32-d) 兜底：首页 onShow 时「已登录 + 有设备 + 会话空」补拉一次。onShow 必须调用它。
        //       注意：这不是「登录后侧栏空」的已证实病因（reLaunch 后 onShow 先于设备清单返回）。
        const warmBlock32 = srcHome32.match(/function onSidebarWarmup\(\): void \{[\s\S]*?\n\t\}/);
        assert.ok(warmBlock32 != null, 'home must expose onSidebarWarmup (the onShow fallback for an empty sidebar)');
        assert.ok(/gworkSignedIn\(\)\.value && devices\.activeDeviceId\.value\.length > 0 && conversations\.value\.length === 0/.test(warmBlock32[0]) && /refresh\(\)/.test(warmBlock32[0]),
            'onSidebarWarmup must re-pull the conversation list only when signed in + device selected + list empty');
        assert.ok(/onShow\(\(\): void => \{[\s\S]*?onSidebarWarmup\(\)[\s\S]*?\}\)/.test(srcHome32),
            'home onShow must call onSidebarWarmup');
    }
    /* ===== 33) 侧栏执行中标识 + APK 瘦身（2026-11-28 用户报障「侧栏任务列表不显示哪些任务在执行」
       +「APK 还是 30 多兆」）===== */
    {
        const srcConv33 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const srcRow33 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-conv-row', 'app-conv-row.uvue'), 'utf8');
        const srcDrawer33 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-conv-drawer', 'app-conv-drawer.uvue'), 'utf8');
        const srcHero33 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'components', 'home-hero.uvue'), 'utf8');
        // 33-a) running 集合非响应式：所有增删必须走 markRunning/unmarkRunning/clearRunning 并推进 runningTick，
        //       否则侧栏 isConversationRunning 不重算（标识停在旧态）。只有三个 helper 允许碰裸 Set。
        assert.ok(/const runningTick: Ref<number> = ref<number>\(0\)/.test(srcConv33), 'runningTick must exist as the reactive trigger for the running set');
        const rawTouch33 = srcConv33.match(/running\.(add|delete|clear)\(/g) || [];
        assert.ok(rawTouch33.length === 3, 'only markRunning/unmarkRunning/clearRunning may touch the raw running Set (found ' + rawTouch33.length + ' raw touch points, expected 3)');
        // 【attached 集合 · code review 2026-11-30】running 现在有两个来源：列表行 running=true
        //   的「仅展示」态（无帧处理器/看门狗）与 sendMessage/attachRemoteRun/自接管的「已接流」态。
        //   接流幂等守卫（probeRunning / loadMessages / attachRemoteRun / idle probe）必须查 attached，
        //   否则点开列表点亮的会话会被当成"已在接流"而空转返回：历史空白、done 收不到、转圈不灭。
        assert.ok(/const attached: Set<string> = new Set<string>\(\)/.test(srcConv33), 'attached set must exist to distinguish list-only running from truly attached runs');
        assert.ok(/function markRunning\(id: string, isAttached: boolean = false\): void \{\s*if \(isAttached\) attached\.add\(id\)\s*if \(running\.has\(id\)\) return\s*running\.add\(id\)\s*runningTick\.value \+= 1/.test(srcConv33)
            && /function unmarkRunning\(id: string\): void \{\s*attached\.delete\(id\)\s*if \(!running\.delete\(id\)\) return\s*runningTick\.value \+= 1/.test(srcConv33)
            && /function clearRunning\(\): void \{\s*attached\.clear\(\)\s*if \(running\.size === 0\) return\s*running\.clear\(\)\s*runningTick\.value \+= 1/.test(srcConv33),
            'markRunning/unmarkRunning/clearRunning must bump runningTick only on an actual change (idempotent) and keep `attached` in sync');
        // 接流幂等守卫只认 attached：这四处若回退成 running.has，S29d 场景（点开列表点亮的运行中会话）立刻红。
        // 【2026-12 首屏非阻塞重构】probeRunning 变为单飞包装，探测体改名 probeRunningInner：
        // 幂等守卫断言指向内层实现。
        const probeFn33 = extractBlockFrom(srcConv33, 'async function probeRunningInner(id: string): Promise<void>');
        assert.ok(/if \(conv == null \|\| isAttached\(id\)/.test(probeFn33) && !/if \(running\.has\(id\)\) return/.test(probeFn33),
            'probeRunning idempotency must key on attached, not running');
        const loadFn33 = extractBlockFrom(srcConv33, 'function loadMessages(id: string): Promise<void>');
        assert.ok(/if \(loaded\.has\(id\) \|\| isAttached\(id\)\) \{/.test(loadFn33), 'loadMessages early-return must key on attached, not running (list-only running sessions must still load history)');
        assert.ok(/function isConversationRunning\(id: string\): boolean \{\s*runningTick\.value\s*return running\.has\(id\)/.test(srcConv33),
            'isConversationRunning must read runningTick (reactive dependency) then consult the running set');
        assert.ok(/isConversationRunning: \(id: string\) => boolean/.test(srcConv33) && /\r?\n\t\tisConversationRunning,\r?\n/.test(srcConv33),
            'isConversationRunning must be declared on the Conversations type and returned by useConversations()');
        // 33-b) 列表行：running 必填 prop + 转圈；运行态右侧原位替换时间。
        //       【2026-11-30 用户拍板「这好丑，只要标题黑色 + 转动图标」】回归锁：
        //       不得染强调色、不得加「对话进行中...」文字徽标、不得打左竖条。
        assert.ok(/^\s*running: boolean$/m.test(srcRow33) && /:running="isConversationRunning\(item\.id\)"/.test(srcDrawer33),
            'app-conv-row must take a required running prop and the drawer must bind it from isConversationRunning');
        assert.ok(/<view v-if="running" class="app-conv-row__spinner"><\/view>/.test(srcRow33)
            && /<text v-else class="app-conv-row__time">/.test(srcRow33),
            'a running row must render the spinner in place of the relative time; an idle row must show the time');
        assert.ok(/@keyframes conv-row-spin \{\s*from \{ transform: rotate\(0deg\); \}\s*to \{ transform: rotate\(360deg\); \}/.test(srcRow33),
            'the spinner must rotate via a real keyframe animation (UCSS has no pseudo-elements)');
        assert.ok(!/__state\b|__name--running|stateLabel/.test(srcRow33),
            'the running row must NOT carry a text badge or accent-colored title (2026-11-30 user ruling: black title + spinner only)');
        // 33-c) 工作区子列表同样带运行态（否则项目下的任务无法区分执行中），同口径：只有转圈
        const subBlock33 = srcDrawer33.match(/<view v-for="\(sub, subIndex\) in conversationsOf\(ws\.root\)"[\s\S]*?<text v-else class="app-drawer__sub-time">/);
        assert.ok(subBlock33 != null
            && /<view v-if="isConversationRunning\(sub\.id\)" class="app-drawer__sub-spinner"><\/view>/.test(subBlock33[0]),
            'the workspace sub-list rows must carry the spinner (time slot swapped while running)');
        assert.ok(!/sub-row--running|sub-name--running|__sub-state\b/.test(srcDrawer33),
            'the workspace sub-list must NOT carry a left bar, accent title or text badge while running');
        // 33-d) conv.running 与 PC history.streaming 同源同值（12 语言），不得自造文案
        for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'ja', 'de', 'el', 'es', 'fr', 'pt', 'ro', 'ru', 'vi']) {
            const loc = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', lang + '.json'), 'utf8'));
            assert.ok(typeof loc['conv.running'] === 'string' && loc['conv.running'].trim().length > 0, lang + ' missing conv.running');
        }
        assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', 'zh-Hans.json'), 'utf8'))['conv.running'], '对话进行中...',
            'conv.running must equal the PC history.streaming copy (zh)');
        assert.equal(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', 'en.json'), 'utf8'))['conv.running'], 'Chat in progress…',
            'conv.running must equal the PC history.streaming copy (en)');
        // 33-e) 吉祥物动图是品牌资产（用户明令保留）：hero 必须用 GIF，不得以 APK 瘦身为由换成静态图或删文件
        assert.ok(/const logoSrc: string = '\/static\/mascot-tuanzi\.gif'/.test(srcHero33),
            'home-hero must use the brand mascot GIF (kept on purpose; never swap it for a static PNG for APK size)');
        const gifStat33 = fs.statSync(path.join(__dirname, '..', 'static', 'mascot-tuanzi.gif'));
        assert.ok(gifStat33.size > 1000000, 'static/mascot-tuanzi.gif must be the real animated asset, not a stub');
        console.log('PASS  conv-running + mascot-gif(mobile): sidebar rows show running state reactively (main + workspace sub-list, PC streaming parity, 12-lang conv.running); brand mascot GIF kept in use');
    }
    // ===== 34) 报错轮消息顺序对齐 PC（2026-11-28 用户报障「报错后移动端显示的消息顺序和 PC 端不一致」）=====
    // PC app-turn-display.js classifyChildren：FATAL_SELECTOR(.chunk-error) 命中 → 返回 null →
    // compactBubble 不做任何重排，报错轮纯按帧时序、错误恒在最后。移动端模板 msg.text 恒画在
    // 过程区之后，旧实现把错误【前】最后一段正文提升为 msg.text → 「错误 → 正文」颠倒。
    // 契约：错误锚点收敛为单一 hasFatalBlock（code review 收敛：promote / fill / compactTurn /
    // sinkChangesBlocks / 气泡 hasFatal 五处同源），promoteLastTextSegment 与 fillMissingFinalText
    // 均以它为入口守卫（不提升、不回填）。断言拆为独立 test，不再把两个 guard 的相邻顺序焊死。
    {
        const hook34 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const promote34 = extractBlockFrom(hook34, 'function promoteLastTextSegment(');
        const fill34 = extractBlockFrom(hook34, 'function fillMissingFinalText(');
        // 34-a) 单一锚点函数存在，且只认 error 块
        const fatalFn34 = stripComments(extractBlockFrom(hook34, 'function hasFatalBlock('));
        assert.ok(/if \(msg\.blocks\[i\]\.kind === 'error'\) return true/.test(fatalFn34),
            'hasFatalBlock must exist and key on error blocks only (single source of the fatal-turn anchor)');
        // 34-b) promote：入口守卫 + 最后 text 段之后有交互卡即停（各自独立断言）
        assert.ok(/if \(hasFatalBlock\(msg\)\) return/.test(promote34),
            'promoteLastTextSegment: the fatal anchor must be a function-entry guard (no final-text promotion on error turns)');
        assert.ok(/if \(item\.kind === 'text' && hasVisibleContent\(item\.body\)\) \{ lastIdx = i; break \}/.test(promote34),
            'promoteLastTextSegment: must locate the last visible text segment');
        assert.ok(/if \(item\.interact\.length > 0\) return/.test(promote34),
            'promoteLastTextSegment: an interactive card after the last text segment must stop promotion');
        assert.ok(!/item\.kind === 'error'\) return/.test(promote34),
            'promoteLastTextSegment: the error anchor must live in hasFatalBlock, not as a duplicate inline guard');
        // 34-c) fill：入口守卫 + 交互卡锚点（各自独立断言）
        assert.ok(/if \(hasFatalBlock\(msg\)\) return/.test(fill34),
            'fillMissingFinalText: the fatal anchor must skip the snapshot backfill (kernel error = run end; the snapshot holds the pre-error text)');
        assert.ok(/if \(msg\.blocks\[i\]\.interact\.length > 0\) return/.test(fill34),
            'fillMissingFinalText: an interactive card after the last text segment must skip the backfill');
        // 34-d) compactTurn 复用同一锚点（不得再自扫 fatal）
        const compact34 = extractBlockFrom(hook34, 'function compactTurn(');
        assert.ok(/const fatal: boolean = hasFatalBlock\(msg\)/.test(compact34),
            'compactTurn must derive fatal from hasFatalBlock (no independent scan)');
        assert.ok(!/item\.kind === 'error'\) fatal = true/.test(hook34),
            'no independent fatal scan may survive anywhere in the hook (single anchor)');
        // 34-e) 收口路径对称：手动停止也必须补拉快照正文（done/error/finish/replay 已有）
        const stopFn34 = extractBlockFrom(hook34, 'function markStopped(');
        assert.ok(/fillMissingFinalText\(id, last\)/.test(stopFn34),
            'markStopped must backfill the final text like every other settlement path (anchors guard it internally)');
        // 错误分支本身不得把正文写进 msg.text（错误原文只在 chunk-error 块常驻）。
        // 界定方式：从分支起点截到 consumeFrame 内下一个同级 `\t}` 行（分支闭合），不得跨出分支。
        const hookNl34 = hook34.replace(/\r\n/g, '\n');
        const errStart34 = hookNl34.indexOf("\tif (kind === 'error') {\n");
        assert.ok(errStart34 >= 0, 'error frame branch must exist in consumeFrame');
        const errEnd34 = hookNl34.indexOf('\n\t}\n', errStart34);
        assert.ok(errEnd34 > errStart34, 'error frame branch must close');
        const errBranch34 = hookNl34.slice(errStart34, errEnd34);
        assert.ok(!/msg\.text\s*=/.test(errBranch34), 'the error frame branch must never write msg.text');
        assert.ok(/compactTurn\(msg, state, 0, 'stopped'\)/.test(errBranch34), 'the error frame branch must close the turn as stopped via compactTurn (fatal → no summary, process revealed)');
        // 回归锁：气泡模板不得为错误块另造「尾部重排」渲染（PC 报错轮不重排；正文不提升即天然时序）
        const bubble34 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat-bubble', 'app-chat-bubble.uvue'), 'utf8');
        assert.ok(!/tailBlocks|isTailKind|hasFinalText/.test(bubble34), 'app-chat-bubble must not reorder error blocks to the tail (PC fatal turn = no compact reorder; user-reported parity)');
        assert.ok((bubble34.match(/app-chat-bubble__error"/g) || []).length === 3, 'exactly the 3 process-area error block renders must exist (windowed / flat / no-window member lists)');
        // 气泡层锚点同源：hasFatal 由 error 块派生，与 hook 的 hasFatalBlock 同口径
        assert.ok(/const hasFatal: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{[\s\S]{0,200}item\.kind === 'error'/.test(bubble34),
            'app-chat-bubble hasFatal must be derived from error blocks (same anchor as the hook)');
        // 34-f) 【报错后迟到变更卡丢失 · S28 实测暴露】consumeFrame 的「手动停止后在途帧不复活占位」
        //       守卫按 tail.status==='stopped' 判定，而 error 收口同样置 stopped → 迟到的 file_changes
        //       （run 级被动快照、变更证据唯一来源）被当在途帧丢弃，整张卡消失。守卫必须放行 file_changes。
        assert.ok(/if \(kind !== 'file_changes' && !running\.has\(sessionId\) && !historyReplay\.has\(sessionId\) && kind !== 'done' && kind !== 'error'\) \{/.test(hook34),
            'the stopped-turn in-flight guard must exempt file_changes (error turns settle as stopped too; late changes snapshots are run-level evidence, not in-flight frames)');
        // sim 场景存在（行为级锁在 sim-mobile-runtime.cjs S27 实时 + 历史回放、S28 报错后迟到变更卡）
        const sim34 = fs.readFileSync(path.join(__dirname, 'sim-mobile-runtime.cjs'), 'utf8');
        assert.ok(/S27 报错轮顺序/.test(sim34) && /错误块恒在最后/.test(sim34), 'sim S27 (error-turn ordering parity with PC) must exist');
        assert.ok(/S28 报错后迟到变更卡/.test(sim34), 'sim S28 (late file_changes after error must stay above the error) must exist');
        console.log('PASS  error-turn-order(mobile): single hasFatalBlock anchor (promote/fill/compactTurn/sink/bubble), error last, late changes cards stay above it, all settlement paths backfill');
    }
    /* ─── 后台任务（2026-12-08 用户拍板：气泡面板 → 会话级列表 + 「···」菜单弹层）静态回归锁 ───
       【形态迁移】旧实现把面板插在助手气泡里（kind=bgtask 块），本轮所有后台任务都往这同一块
       卡片里追加——卡片钉在正文上方、越插越长（用户报障「一直在顶部这块展示，后续任务都往
       这里面插入」）。现改为 Conversation.bgTasks 会话级列表，由聊天页「···」菜单的
       「后台任务」弹层（app-bg-task-sheet）承载；气泡内【不再】产生任何后台任务节点，
       组件 app-bg-task-panel 已删除。
       禁令 1：await_tasks / bash_output 不得出现在工具块渲染白名单里（它们是轮询工具，
               由 bg_polling 驱动提示行，骨架期与 action_end 两处都要短路）；
       禁令 2：app-bg-task-sheet 不得使用后代选择器（暗色只能 isDark 修饰类直挂元素）；
       禁令 3：bg_polling 是被动帧：不得 ensureProcessBatch / 不得触发滚动（与 agent_progress 同口径）；
       锁 4：12 语言词条齐全 + 占位符；
       锁 5：气泡内【零】后台任务节点：块类型、缩进豁免、分段锚点、kill-bg 事件全部不得复活；
       锁 6：会话级累计：跨轮不清空、清空已结束只动终态行、弹层展示序 running 置顶。 */
    {
        const hook = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const bub = fs.readFileSync(bubblePath, 'utf8');
        const chat = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        const sheetPath = path.join(__dirname, '..', 'components', 'app-bg-task-sheet', 'app-bg-task-sheet.uvue');
        const sheet = fs.readFileSync(sheetPath, 'utf8');
        // 旧面板组件必须已删除（留着就是旧形态的复活入口）
        assert.ok(!fs.existsSync(path.join(__dirname, '..', 'components', 'app-bg-task-panel', 'app-bg-task-panel.uvue')),
            'app-bg-task-panel must be deleted (panel moved to the "···" menu sheet)');
        // 禁令 1：轮询工具跳过（hook 两处短路 + 常量表只许这两个）
        assert.ok(/const POLLING_TOOLS: string\[\] = \['await_tasks', 'bash_output'\]/.test(hook),
            'hook must keep the polling-tool table (await_tasks, bash_output) for the skip logic');
        assert.ok((hook.match(/if \(isPollingTool\(/g) || []).length >= 2,
            'both the skeleton branch (action_draft/start/args) and action_end must skip polling tools');
        const bubbleToolList = bub.match(/const (?:BARE|TOOL)[A-Z_]*(?:WHITE|RENDER|ICON)[A-Z_]*[^\n]*\[[^\]]*\]/g) || [];
        for (const l of bubbleToolList) assert.ok(!/await_tasks|bash_output/.test(l), 'polling tools must not enter the bubble tool-render list: ' + l);
        assert.ok(!/'await_tasks'\s*,\s*'bash_output'\s*,\s*'bash'/.test(bub), 'bubble must not whitelist await_tasks/bash_output for tool rendering');
        // 禁令 2：弹层无后代选择器（选择器里不得出现空格组合 / '>'），暗色只用 isDark 修饰类
        const sheetStyle = sheet.slice(sheet.indexOf('<style')).replace(/^<style[^>]*>/, '').replace(/\/\*[\s\S]*?\*\//g, '');
        const sels = (sheetStyle.match(/^[ \t]*([^\s{}@\/][^\n{}]*)\{/gm) || []).map((s) => s.replace(/\{$/, '').trim());
        assert.ok(sels.length > 0, 'app-bg-task-sheet must declare styles');
        for (const s of sels) {
            assert.ok(!/[\s>+~]/.test(s), 'app-bg-task-sheet must not use descendant/child selectors (vapor isDark modifier classes only): ' + s);
            assert.ok(/^\.app-bg-task-sheet(__[\w-]+)?(--[\w-]+)?$/.test(s), 'app-bg-task-sheet selector must be a single BEM class: ' + s);
        }
        // 禁令 3：bg_polling 被动帧，不开盖子不滚动
        const pollBranch = extractBlockFrom(hook, "if (kind === 'bg_polling') {");
        assert.ok(pollBranch.length > 0 && /msg\.bgPolling = waitingRaw === true/.test(pollBranch), 'bg_polling must flip msg.bgPolling from args.waiting');
        assert.ok(!/ensureProcessBatch|closeTextSegment|scrollTop|scrollTo/i.test(pollBranch), 'bg_polling must not open a batch lid / touch scroll (passive frame like agent_progress)');
        // 锁 4：词条（含三个新键）
        for (const f of langFiles) {
            const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
            for (const k of ['chat.bg_task_bash', 'chat.bg_task_all_done', 'chat.bg_task_elapsed_running', 'chat.bg_task_elapsed_done',
                'chat.bg_task_killed', 'chat.bg_task_not_found', 'chat.bg_task_kill_failed', 'chat.wait_tip_polling',
                'chat.bg_task_empty', 'chat.bg_task_clear_done', 'chat.menu.bgTasks']) {
                assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, f + ' must define ' + k);
            }
            assert.ok(/\{n\}/.test(pack['chat.bg_task_running_count']), f + ' chat.bg_task_running_count must keep {n}');
            assert.ok(/\{dur\}/.test(pack['chat.bg_task_elapsed_running']), f + ' chat.bg_task_elapsed_running must keep {dur}');
            assert.ok(!/\{/.test(pack['chat.bg_task_clear_done']), f + ' chat.bg_task_clear_done must not carry a placeholder');
        }
        // 锁 5：气泡内零后台任务节点（剥注释后源码里不得再出现旧形态的任何字面量）
        const noBlockComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
        const bubCode = noBlockComments(bub);
        assert.ok(!/bgtask|bg-task-panel|bg-collapsed|kill-bg|AppBgTaskPanel/.test(bubCode),
            'app-chat-bubble must not render / import / emit anything background-task related (panel moved to the "···" menu sheet)');
        const rowData = fs.readFileSync(path.join(__dirname, '..', 'data', 'app-data.ts'), 'utf8');
        assert.ok(!/'bgtask'/.test(noBlockComments(rowData)), 'ChatBlockKind must not declare bgtask anymore');
        assert.ok(/^\s*bgTasks: BgTaskRow\[\]/m.test(rowData), 'Conversation must declare the session-level bgTasks table');
        // 弹层入口：菜单项按需出（一条后台任务都没有时不提供入口）+ 打开/关闭 + 返回键拦截
        assert.ok(/if \(hasBgTasks\.value\) actions\.push\(\{ name: t\('chat\.menu\.bgTasks'\), value: 'bgTasks' \}\)/.test(chat),
            'app-chat must add the 后台任务 menu entry only when the session has background tasks');
        assert.ok(/<app-bg-task-sheet v-if="bgTaskSheetVisible" :visible="bgTaskSheetVisible" :rows="bgTaskRows"/.test(chat)
            && /@kill="onKillBg" @clear-finished="onClearFinishedBg"/.test(chat),
            'app-chat must mount the background-task sheet and wire kill / clear-finished');
        assert.ok(/if \(key === 'bgTasks'\) \{\s*bgTaskSheetVisible\.value = true/.test(chat), 'menu select must open the sheet');
        assert.ok(/if \(bgTaskSheetVisible\.value\) \{\s*bgTaskSheetVisible\.value = false\s*return true/.test(chat),
            'handleBack must digest the background-task sheet');
        assert.ok(/bgTaskSheetVisible\.value = false\s*\}\)/.test(chat), 'switching conversation must close the sheet (session-scoped list)');
        assert.ok(!/@kill-bg="onKillBg"/.test(chat), 'app-chat must not wire the bubble kill-bg event anymore');
        // kill 通道：与 interrupt 同一内核中转（request POST /web/chat/bg/kill 表单 sessionId + taskKey）。
        // taskKey 取 killKey 优先（子代理行 = agent_start 的 args.bgKey = 内核 bg_gate 注册键 task-<id>），
        // 为空退回 key；行模型必须带 killKey 字段且 agent_start / bg_running 两处建行都写它。
        const killFn = extractBlockFrom(hook, 'function killBgTask(');
        assert.ok(/request\('POST', '\/web\/chat\/bg\/kill'/.test(killFn)
            && /'sessionId=' \+ encodeURIComponent\(id\) \+ '&taskKey=' \+ encodeURIComponent\(killKey\)/.test(killFn)
            && /row\.killKey\.length > 0 \? row\.killKey : row\.key/.test(killFn),
            'killBgTask must POST /web/chat/bg/kill with form sessionId=<owner> & taskKey=<killKey||key> via the kernel relay channel');
        assert.ok(/^\s*killKey: string/m.test(rowData), 'BgTaskRow must declare killKey (kernel bg_gate registry key)');
        assert.ok(/killKey: fieldString\(agentArgs, 'bgKey'\)/.test(hook), 'agent_start(bg) row must take killKey from args.bgKey');
        assert.ok(/killKey: bgKey/.test(hook), 'bg_running row killKey must equal its bgKey');
        // kill 在会话级表里按 key 定位（不再扫尾条 blocks）
        assert.ok(/const tasks: BgTaskRow\[\] = bgTasksOf\(conv\)/.test(killFn),
            'killBgTask must locate the row in the session-level table, not in tail message blocks');
        console.log('PASS  bg-task(mobile): session-level list + "···" menu sheet; bubble has zero background-task DOM; polling tools skip tool blocks; sheet has no descendant selectors; bg_polling passive (no lid/scroll); 12-lang keys; kill via /web/chat/bg/kill');
        // 【codereview P1-1/P2-3/P2-5 静态锁】bash 行只认 bg_done（按 bgKey），action_end 不得收口；
        // kill 点击即 killed，bg_done / agent_end 不得覆盖；Stop 定格 reject；弹层 watch 必须显式 import。
        const doneBranch = extractBlockFrom(hook, "if (kind === 'bg_done') {");
        assert.ok(/settleBgDone\(conv, fieldString\(args, 'bgKey'\), exitCode\)/.test(doneBranch), 'bg_done branch must settle by args.bgKey');
        const settleDone = extractBlockFrom(hook, 'function settleBgDone(');
        assert.ok(/row\.key !== bgKey \|\| row\.status !== 'loading'/.test(settleDone) && /if \(row\.killed\) continue/.test(settleDone)
            && /exitCode === 0 \? 'done' : 'reject'/.test(settleDone),
            'settleBgDone: match by key=bgKey, exitCode≠0 → reject, killed rows untouched');
        const settleAgent = extractBlockFrom(hook, 'function settleBgAgentEnd(');
        assert.ok(/row\.invocationId !== invocationId/.test(settleAgent) && /if \(row\.killed\) continue/.test(settleAgent),
            'settleBgAgentEnd: agent_end must not overwrite killed rows');
        assert.ok(!/settleBgTask\b/.test(hook), 'legacy settleBgTask (action_end closes bash rows) must be gone');
        const endBranch = extractBlockFrom(hook, "if (kind === 'action_end') {");
        assert.ok(!/settleBg/.test(endBranch), 'P1-1: action_end(toolName=bash) must NOT close bg rows (only bg_done does)');
        assert.ok(/row\.killed = true/.test(extractBlockFrom(hook, 'function killBgTask(')), 'P2-3: killBgTask must mark killed immediately (before HTTP)');
        const onStop = extractBlockFrom(hook, 'function settleBgTasksOnStop(');
        assert.ok(/row\.status = 'reject'/.test(onStop) && !/row\.status = 'done'/.test(onStop), 'P2-5: settleBgTasksOnStop must freeze rows as reject, not done');
        assert.ok(/import \{[^}]*\bwatch\b[^}]*\} from 'vue'/.test(sheet), 'P1-2: app-bg-task-sheet uses watch → must import it from vue explicitly');
        assert.ok(/row\.status === 'reject'\) return t\('chat\.bg_task_not_found'\)/.test(sheet), 'sheet: reject rows show "任务已结束" (reuse bg_task_not_found), not "已完成"');
        // 锁 6：会话级累计 + 清空已结束 + 展示序
        const clearFn = extractBlockFrom(hook, 'function clearFinishedBgTasks(');
        assert.ok(/if \(tasks\[i\]\.status === 'loading'\) keep\.push\(tasks\[i\]\)/.test(clearFn) && /conv\.bgTasks = keep/.test(clearFn),
            'clearFinishedBgTasks must keep running rows and drop only finished ones');
        const sortFn = extractBlockFrom(hook, 'function sortedBgTasks(');
        assert.ok(/a\.status === 'loading' \? 0 : 1/.test(sortFn) && /return b\.endedAt - a\.endedAt/.test(sortFn),
            'sortedBgTasks: running rows on top, finished rows newest-first');
        assert.ok(/bgTasksOf: sortedBgTasks/.test(hook) && /clearFinishedBgTasks,/.test(hook), 'hook must expose bgTasksOf / clearFinishedBgTasks');
        // 会话对象在列表刷新 / 改名 / 置顶时都不得丢表
        assert.ok(/bgTasks: existing != null \? existing\.bgTasks : \[\]/.test(hook), 'convFromSessionRow must preserve the session bg-task table');
        for (const fn of ['function renameConversation(', 'function togglePin(']) {
            assert.ok(/bgTasks: item\.bgTasks/.test(extractBlockFrom(hook, fn)), fn + ' must preserve the session bg-task table');
        }
        // sim 行为级锁：S30a 行 running→done / S30b bg_polling 提示行切换 / S30c kill+Stop 时序 / S30d 会话累计+清空
        const simBg = fs.readFileSync(path.join(__dirname, 'sim-mobile-runtime.cjs'), 'utf8');
        assert.ok(/S30a bg_running → agent_start\(background\)/.test(simBg) && /agent_end\(background\) → 子代理行 done/.test(simBg)
            && /P1-1：action_end\(toolName=bash\) 只是工具调用返回，bash 行必须仍 loading/.test(simBg)
            && /bg_done\(exitCode=0\) → bash 行 done/.test(simBg),
            'sim S30a (bash row stays loading after action_end; only bg_done closes) must exist');
        assert.ok(/S30b bg_polling waiting:true→false/.test(simBg) && /bg_polling waiting:true → 提示行切/.test(simBg) && /await_tasks 不得渲染为工具块/.test(simBg),
            'sim S30b (bg_polling tip toggle + polling tools never render tool blocks) must exist');
        assert.ok(/S30c bg_done\(exitCode≠0\)→reject/.test(simBg) && /P2-3：agent_end\(success:false\) 不得清掉 killed/.test(simBg)
            && /P2-5：Stop 后仍 loading 的 bash 行定格 reject/.test(simBg),
            'sim S30c (bg_done reject / kill not overwritten / Stop freezes reject) must exist');
        assert.ok(/S30d 会话级累计/.test(simBg) && /气泡内零后台任务块/.test(simBg) && /清空已结束只清终态行/.test(simBg),
            'sim S30d (session-level accumulation; zero bgtask blocks in the bubble; clear-finished keeps running rows) must exist');
    }
    /* ─── 输入框底部空白 + 文字居中（2026-11-30 真机截图报障）静态回归锁 ───
       禁令 1：app-chat 根节点【本体】不得再写 padding-bottom: env(safe-area-inset-bottom)——
              双重叠加 = 输入框下方 26px + 2×安全区的大片空白。
              【2026-12-13 修订】安全区改由 --with-safe-area 修饰类承载（键盘弹起时整段撤掉，
              见下条新锁），根节点本体仍禁止直接写死。
       锁 2：composer 底距必须收紧为单边 padding-bottom:12px（不再用 26px 简写）；
       锁 3：收起态 center 不得钉死固定 height:36px（min-height 自适应，居中交给 box 的 align-items:center）；
       锁 4：占位/按住说话 text 必须显式 line-height:20px（缺省行高各端按字体基线算，真机文字偏上）。 */
    {
        const chatSafe = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        /* 【codereview P0 · 2026-12-14】底部安全区的让渡责任收归 .home（底栏导航的宿主）：
           app-chat 是底栏 app-tab-bar 的【兄弟】节点，在它里面让安全区 = 安全区落在
           「输入区与底栏之间」，底栏仍贴屏幕底、全面屏聊天态被 Home Indicator 压住标签。
           旧实现 home 判 `expanded || inChat`、app-chat 判 expanded，两个状态不同源
           （聊天态 home.expanded 恒 false）——聊天态弹键盘时没有任何一层撤安全区。
           现在：app-chat 完全不再让安全区，只把展开态上抛；.home 按
           `expanded || chatExpanded`（键盘可能弹着）撤，其余一律让。
           锁 1：app-chat 整份源码（剥注释）不得再出现任何 safe-area 让渡；
           锁 2：.home 安全区收进 --with-safe-area（base padding-bottom:0）；
           锁 3：.home 模板按 expanded || chatExpanded 挂类，且 inChat 不得再出现在条件里；
           锁 4：app-chat 声明 expand-change 并由 watch 上抛，两处宿主都接 @expand-change；
           锁 5：进入/退出聊天态必须复位 chatExpanded（app-chat 每次都是新实例，内部从 false 起）。
           （锁 C：app-sheet 键盘弹起时关掉 rice-popup 的 safe-area-inset-bottom，
             该锁在 45 号块统一断言——sheet45 在那里读取。） */
        assert.ok(!/safe-area-inset-bottom/.test(stripComments(chatSafe)),
            'app-chat must not reserve the bottom safe area at all any more: it is a sibling of the tab bar, so padding here lands between the composer and the navigation (tab bar stays under the Home Indicator)');
        assert.ok(/\.home \{[\s\S]*?padding-bottom:\s*0;[\s\S]*?&--with-safe-area \{\s*padding-bottom:\s*env\(safe-area-inset-bottom\)/.test(homeSrc),
            'home root safe-area must live in --with-safe-area (base padding-bottom:0), so the keyboard can drop it');
        /* 【2026-12-15 用户报障「首页/对话页输入框是展开形态时底部导航栏被挤下去」】
           上面这条锁原来的判据还是「输入盒展开态」——展开态在键盘收起后依旧保持，于是安全区跟着
           一起被撤掉，底栏掉到 Home Indicator 底下被压/裁（用户截图：标签被切一半）。
           新锁：唯一同源判据 = composerFocused（输入框焦点 = 键盘生命周期，见 hooks/useInputFocused.ts）。
           锁 A：.home 的类只认 composerFocused；锁 B：该标志来自共享单例；
           锁 C：app-composer 在 onFocus / onBlur / onUnmounted 三处同步（少一处就把安全区卡在撤销态）。 */
        assert.ok(/:class="\[themeClass, composerFocused \? '' : 'home--with-safe-area'\]"/.test(homeSrc),
            'home must drop the safe-area padding only while the composer is focused (keyboard lifecycle), not while the box merely stays expanded');
        assert.ok(!/expanded \|\| chatExpanded \? '' : 'home--with-safe-area'/.test(homeSrc),
            'the safe-area condition must not key on the expanded box state: it survives the keyboard, which drops the tab bar under the Home Indicator');
        assert.ok(/import \{ useComposerFocused \} from '@\/hooks\/useInputFocused'/.test(homeSrc)
            && /const composerFocused = useComposerFocused\(\)/.test(homeSrc),
            'home must read the shared composer-focus flag from hooks/useInputFocused');
        /* 【codereview 2026-12-15】判据再收紧一格：焦点 ≠ 键盘弹着
           ① 系统返回键/手势收起键盘时输入框**并不失焦**（IME 隐藏不清焦点）——只认焦点会把安全区永久撤掉；
           ② 收起是 textarea 随 v-if 卸载，blur 不保证派发（app-composer 自己就写着这句注释）。
           所以由组件内 publishKeyboardUp() 单点发布：
             键盘弹着 = 聚焦 && （还没收到键盘帧 || 最后一帧高度 > 0）。
           聚焦后先按「弹着」算（键盘帧可能晚到，否则会露一条安全区空白带），
           收到 keyboardheightchange 后一律以帧为准（0 帧 = 键盘真收起了），失焦/收起/卸载一律归零。 */
        assert.ok(/setComposerFocused\(inputFocused && \(!kbdFrameSeen \|\| rawKbd > 0\)\)/.test(composer),
            'app-composer must publish the safe-area decision through one place: composerFocused = focused AND (no keyboard frame yet OR last frame height > 0)');
        assert.equal((composer.match(/^\s*publishKeyboardUp\(\)$/gm) || []).length, 5,
            'publishKeyboardUp() must be called on every path that changes keyboard visibility: focus, blur, keyboard frame, collapse (v-if unmount) and unmount');
        const kbdFrame = composer.slice(composer.indexOf('function onKeyboardHeight('), composer.indexOf('function onBlur('));
        assert.ok(/kbdFrameSeen = true/.test(kbdFrame) && /publishKeyboardUp\(\)/.test(kbdFrame),
            'a keyboardheightchange frame must both mark kbdFrameSeen and republish (h=0 is the ONLY signal when the system hides the IME without blurring the input)');
        const collapseBranch = composer.slice(composer.indexOf('if (!expanded) {'), composer.indexOf('nextTick((): void => {'));
        assert.ok(/kbdFrameSeen = false/.test(collapseBranch) && /publishKeyboardUp\(\)/.test(collapseBranch),
            'collapsing the composer must republish too: the textarea is unmounted by v-if and blur is not guaranteed (a stale true strips the safe area for good)');
        assert.ok(!/expanded \|\| inChat \? '' : 'home--with-safe-area'/.test(homeSrc),
            'the safe-area condition must not key on inChat: dropping the safe area in chat state leaves the tab bar under the Home Indicator');
        assert.ok(/\(e: 'expand-change', expanded: boolean\): void/.test(chatSafe)
            && /watch\(expanded,[\s\S]{0,160}?emit\('expand-change', next\)/.test(chatSafe),
            'app-chat must declare expand-change and emit it from a watch on its own expanded state (so the host learns when the chat keyboard is up)');
        assert.equal((homeSrc.match(/@expand-change="onChatExpandChange"/g) || []).length, 2,
            'both the wide and the narrow app-chat instance must hand its expanded state to the host');
        assert.ok(/chatExpanded\.value = false[\s\S]{0,80}?inChat\.value = true/.test(homeSrc)
            && /inChat\.value = false[\s\S]{0,200}?chatExpanded\.value = false/.test(homeSrc),
            'entering and leaving chat must reset chatExpanded (app-chat remounts from false; a stale true would strip the safe area for good)');
        assert.ok(/\.app-composer \{[\s\S]*?padding-bottom:\s*12px/.test(composer) && !/padding:\s*0 18px 26px/.test(composer),
            'composer bottom spacing must be a single-sided padding-bottom:12px (26px + safe area left a huge gap)');
        const centerBlock = composer.slice(composer.indexOf('&__center {'), composer.indexOf('&__fake-text {'));
        assert.ok(!/^\s*height:\s*36px/m.test(centerBlock) && /min-height:\s*36px/.test(centerBlock),
            'collapsed center must use min-height (not a fixed height) so the text is centered by align-items:center');
        const phBlock = composer.slice(composer.indexOf('&__fake-placeholder {'), composer.indexOf('&__input {'));
        assert.ok(/&__fake-placeholder \{[\s\S]*?line-height:\s*20px/.test(phBlock) && /&__hold-text \{[\s\S]*?line-height:\s*20px/.test(phBlock),
            'placeholder / hold-to-talk text must declare line-height:20px (default line-height centers unevenly on device)');
        /* 锁 5：收起态圆钮（麦克风/加号/停止）绝对定位必须跟随垂直居中（top:50% + 负半高 margin）。
           box--draft 随多行草稿长高，钉死 top:10px 会贴顶、与文字不居中（codereview 2026-11-30 P1）。 */
        const circBlock = stripComments(composer.slice(composer.indexOf('&__circ {'), composer.indexOf('&__tools {')));
        for (const mod of ['--mic', '--plus']) {
            const re = new RegExp('&' + mod + ' \\{[^}]*top:\\s*50%[^}]*margin-top:\\s*-18px');
            assert.ok(re.test(circBlock), `collapsed ${mod} button must be vertically centered (top:50% + margin-top:-18px, not a fixed top)`);
        }
        assert.ok(!/top:\s*10px/.test(circBlock), 'collapsed mic/plus must not pin a fixed top:10px (stays top-aligned when the draft grows)');
        /* 锁 6：草稿封顶 = 20px 行高 × 3 行 + 上下 padding 12 = 72px，与模板 :max-lines=3 同口径（原 68px 裁掉第 3 行 4px）。 */
        const draftBlock = stripComments(composer.slice(composer.indexOf('&--draft {', composer.indexOf('&__center {')), composer.indexOf('&__fake-text {')));
        assert.ok(/max-height:\s*72px/.test(draftBlock) && !/max-height:\s*68px/.test(draftBlock),
            'center--draft max-height must be 72px (3 lines x 20px + 12px padding, matching :max-lines=3)');
        console.log('PASS  composer: single safe-area, 12px bottom gap, min-height center, explicit 20px line-height, centered mic/plus, 72px draft cap');
    }

    /* ===== 32) 任务收尾提醒（2026-12-01 用户报障「移动端任务完成后状态栏没有消息通知」→
       三端在线通知）=====
       真因：done 帧只发给**订阅了该会话**的客户端；手机退到后台/看别的会话时没订阅，done 到不了通知逻辑。
       修复链：内核 run 终态广播 `session_task_finished`（"*" 通道，不占 seq、不落盘、不回放，取消不发）
       → device_link 从 "*" 通道按 type 透传 → gwork-link 先于 sessionId 守卫分发 → task-notify.ts
       在「App 在后台 / 不在看这个会话」时经 gwork-notify 插件（零 SDK，不用 uni-push）弹系统通知栏。
       桌面/浏览器共用 app-task-notify.js 走同一帧。
       锁 1：内核三条收尾路径（交互 cleanup / 无模型早退 / loop）都广播，且 Cancelled 不发；
       锁 2：device_link "*" 通道过滤放行 task_finished；
       锁 3：gwork-link 分发顺序；
       锁 4：task-notify 的「前台 + 当前会话不弹」+ 按身份去重 + 拒绝后不再申请；
       锁 5：权限声明与插件结构（Android POST_NOTIFICATIONS 随插件 manifest、iOS 无隐私键、鸿蒙无 ACL）；
       锁 6：12 语言词条齐全。 */
    {
        const root32 = path.join(__dirname, '..', '..');
        const proto32 = fs.readFileSync(path.join(root32, 'gourd-work', 'core', 'src', 'protocol', 'mod.rs'), 'utf8');
        assert.ok(/pub const TASK_FINISHED: &str = "session_task_finished";/.test(proto32), 'protocol must name the task-finished frame type');
        assert.ok(/pub fn task_finished_preview\(text: &str\) -> String/.test(proto32) && /TASK_FINISHED_PREVIEW_CHARS: usize = 80/.test(proto32),
            'protocol must export the 80-char single-line preview helper');
        const core32 = fs.readFileSync(path.join(root32, 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        const helper32 = core32.slice(core32.indexOf('pub(crate) async fn broadcast_task_finished('), core32.indexOf('pub(crate) async fn broadcast_frame('));
        assert.ok(/StopReason::Cancelled => return,/.test(helper32), 'user-initiated cancel must NOT raise a notification');
        for (const s of ['Completed', 'SuspendedQuestion', 'SuspendedHitl', 'MaxTurns', 'Error']) {
            assert.ok(helper32.includes('StopReason::' + s + ' =>'), 'broadcast_task_finished must map StopReason::' + s);
        }
        assert.ok(/broadcast_frame\(state, "\*", frame\)\.await;/.test(helper32), 'task-finished frame must go through the * channel');
        assert.ok(/store_for\(state, session_id\)\.read_title\(session_id\)/.test(helper32), 'frame must carry the sidebar title (label.txt > title.txt > first USER)');
        /* 【2026-12-24】内核把这两处 `broadcast_task_finished(` 调用改成 rustfmt 多行形态
           （参数各占一行，见 mod.rs:4032 / 4665）。旧正则写死「左括号后紧跟 &state」，
           于是**两处调用明明都在**也恒判 0 !== 2，`npm run verify:fixes` 整条门禁报红。
           这里只放宽参数间的空白/换行，锁仍然要求「恰好两条收尾路径」。 */
        assert.equal((core32.match(/broadcast_task_finished\(\s*&state,\s*&session_id,\s*&run_id,/g) || []).length, 2,
            'mod.rs must broadcast from exactly two completion paths: interactive cleanup + no-model early return (scheduled_runner is the third)');
        const cleanup32 = core32.slice(core32.indexOf('drop(fwd_handle);'), core32.indexOf('"run completed"'));
        /* 【2026-12-22】这条锁的**顺序语义没变**，变的是调用形态：`unregister_running` 现在带第三参
           `RunMatch`（Exact/Any，按 run 精确摘除，见 mod.rs:4246）。旧正则写死两参
           `unregister_running\(&state, &session_id\)\.await;`，于是**顺序明明正确也恒判失败**
           （unregister 在 4246 行、broadcast 在 4249 行）。这里只放宽形参，锁仍然要求
           「unregister → 注释 → broadcast」这个先后，绝不放宽顺序。 */
        assert.ok(/unregister_running\(&state, &session_id(?:,\s*RunMatch::\w+\([^)]*\))?\)\.await;\s*(?:\/\/[^\n]*\n\s*)*broadcast_task_finished\(/.test(cleanup32),
            'interactive cleanup must broadcast AFTER unregister_running (running=false lands before the toast)');
        const loop32 = fs.readFileSync(path.join(root32, 'gourd-work', 'core', 'src', 'server', 'scheduled_runner.rs'), 'utf8');
        /* 【2026-12-24】同上：scheduled_runner.rs 的调用也已改成 rustfmt 多行形态
           （参数各占一行，见 scheduled_runner.rs:660）。旧正则写死单行，**调用明明在**
           也恒判失败。这里只放宽参数间的空白/换行，锁仍然要求「定时任务路径必须广播」。 */
        assert.ok(/super::broadcast_task_finished\(\s*&state,\s*&session_id,\s*&config\.run_id,\s*&result\.stop_reason,\s*&answer,?\s*\)\s*\.await;/.test(loop32),
            'scheduled runner (scheduled tasks, almost always unattended) must broadcast too');
        // device_link
        const dl32 = fs.readFileSync(path.join(root32, 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        assert.ok(/pub\(crate\) const TASK_FINISHED: &str = "session_task_finished";/.test(dl32), 'device_link must name the task-finished frame type');
        assert.ok(/Some\(SESSION_LIST_CHANGED\) \| Some\(TASK_FINISHED\)/.test(dl32),
            'is_session_list_hint must relay task_finished from the * channel (mobile does not subscribe the session)');
        // gwork-link 分发顺序
        const link32 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-link.ts'), 'utf8');
        const fe32 = link32.indexOf("if (kind === 'frame') {");
        const tf32 = link32.indexOf("=== TASK_FINISHED)", fe32);
        const sid32 = link32.indexOf('if (sessionId.length === 0) return', fe32);
        const fh32 = link32.indexOf('frameHandlers.get(sessionId)', fe32);
        assert.ok(fe32 >= 0 && tf32 > fe32 && tf32 < sid32 && tf32 < fh32,
            'session_task_finished must be dispatched BEFORE the empty-sessionId guard and per-session handlers');
        assert.ok(/export function onTaskFinished\(/.test(link32) && /export function offTaskFinished\(/.test(link32) && /export function parseTaskFinished\(/.test(link32),
            'gwork-link must export onTaskFinished/offTaskFinished/parseTaskFinished');
        // task-notify.ts 消费逻辑
        const tn32 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'task-notify.ts'), 'utf8');
        assert.ok(/const viewingThis = frame\.sessionId\.length > 0 && frame\.sessionId === activeId\s*return !\(viewingThis && foreground\)/.test(tn32),
            'must NOT notify when the user is viewing this very session with the app in the foreground');
        assert.ok(/const key = frame\.sessionId \+ '\\u0001' \+ frame\.runId \+ '\\u0001' \+ frame\.status/.test(tn32),
            'dedupe must key on (sessionId, runId, status), not on time (parallel sessions finish in the same ms)');
        assert.ok(/if \(permissionDenied\) return/.test(tn32) && /if \(after != 'granted'\) \{\s*[\s\S]*?permissionDenied = true/.test(tn32),
            'once the user denies, never ask again (three platforms would not re-prompt anyway)');
        // codereview 修复：unsupported 不再每条收尾都白调原生；showNotify 的 fail 必须被消费（permission → 置位）
        assert.ok(/status == 'denied' \|\| status == 'unsupported'\) \{\s*[\s\S]*?permissionDenied = true/.test(tn32),
            'unsupported platform must also short-circuit permanently');
        assert.ok(/fail: \(err: NotifyError\) => \{[\s\S]*?err\.code == 'permission'\) permissionDenied = true/.test(tn32),
            'deliver must consume showNotify.fail and stop retrying on a permission error');
        const tnCode32 = stripComments(tn32);
        assert.ok(/import \{ isNotifyEnabled, requestNotifyPermission, showNotify/.test(tnCode32) && !/createPushMessage|createPushNotification/.test(tnCode32),
            'must use the zero-SDK gwork-notify plugin, not uni-push (createPushMessage drags in the Getui SDK)');
        assert.ok(/if \(status == 'completed'\) return preview\.length > 0 \? preview : t\('task_notify\.body_completed'\)/.test(tn32)
            && /if \(status == 'error' && preview\.length > 0\) return preview/.test(tn32),
            'completed → preview, error → error text, suspended → fixed guidance copy');
        const hook32 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        assert.ok(/installTaskNotify\(\(\): string => activeConvId\.value\)/.test(hook32), 'useConversations.ensureWatchers must install the task-finished subscriber');
        const app32 = fs.readFileSync(path.join(__dirname, '..', 'App.uvue'), 'utf8');
        assert.ok(/onAppShow\(\(\) => \{[\s\S]*?setAppForeground\(true\)/.test(app32) && /onAppHide\(\(\) => \{[\s\S]*?setAppForeground\(false\)/.test(app32),
            'App.uvue must feed foreground state from onAppShow/onAppHide');
        // 【冷启动回归锁 2026-12-09】App 入口必须从零依赖的 app-foreground.ts 取前台标志。
        // 旧实现 import 自 task-notify.ts → 把 gwork-link 整条中继链拖进
        // 首帧前的模块求值期（冷启动「卡启动图 + 黑屏」的可疑放大器）。App.uvue 不得再 import task-notify。
        assert.ok(/from '@\/utils\/app-foreground\.ts'/.test(app32),
            'App.uvue must import setAppForeground from the zero-dependency app-foreground.ts (cold-start import fan-out)');
        assert.ok(!/import \{[^}]*\} from '@\/utils\/task-notify\.ts'/.test(app32),
            'App.uvue must NOT import task-notify.ts (it drags the whole gwork-link relay chain into pre-first-frame evaluation)');
        const fg32 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'app-foreground.ts'), 'utf8');
        assert.ok(/export function setAppForeground/.test(fg32) && /export function isAppForeground/.test(fg32),
            'app-foreground.ts must export setAppForeground/isAppForeground');
        assert.ok(!/^\s*import /m.test(fg32),
            'app-foreground.ts must stay import-free (that is the whole point of the split)');
        assert.ok(/isAppForeground\(\)/.test(tn32) && !/let appForeground/.test(tn32),
            'task-notify.ts must read the shared foreground flag via isAppForeground()');
        // 插件结构 + 权限
        const plug32 = path.join(__dirname, '..', 'uni_modules', 'gwork-notify', 'utssdk');
        const am32 = fs.readFileSync(path.join(plug32, 'app-android', 'AndroidManifest.xml'), 'utf8');
        assert.ok(/android\.permission\.POST_NOTIFICATIONS/.test(am32),
            'POST_NOTIFICATIONS must ship in the plugin manifest (host manifest.json permission placement silently dropped it before — gwork-speech lesson)');
        const and32 = fs.readFileSync(path.join(plug32, 'app-android', 'index.uts'), 'utf8');
        assert.ok(/requestSystemPermission\(activity, \['android\.permission\.POST_NOTIFICATIONS'\]/.test(and32), 'Android must request POST_NOTIFICATIONS at runtime');
        assert.ok(/new NotificationChannel\(CHANNEL_ID, CHANNEL_NAME, NotificationManager\.IMPORTANCE_HIGH\)/.test(and32),
            'Android channel must be IMPORTANCE_HIGH (DEFAULT only lands in the shade, no banner)');
        assert.ok(/return Build\.VERSION\.SDK_INT < 33 \? 'granted' : 'notDetermined';?/.test(and32),
            'Android: not-yet-granted must read as notDetermined, not denied (else the first toast is skipped forever)');
        const ios32 = fs.readFileSync(path.join(plug32, 'app-ios', 'index.uts'), 'utf8');
        assert.ok(/UNUserNotificationCenter|GworkNotifyEngine/.test(ios32) && fs.existsSync(path.join(plug32, 'app-ios', 'GworkNotifyEngine.swift')),
            'iOS must go through UNUserNotificationCenter (Swift engine)');
        const hm32 = fs.readFileSync(path.join(plug32, 'app-harmony', 'index.uts'), 'utf8');
        assert.ok(/notificationManager\.requestEnableNotification\(ctx\)/.test(hm32) && /SlotType\.SOCIAL_COMMUNICATION/.test(hm32),
            'Harmony must requestEnableNotification + a banner-capable slot type');
        const pkg32 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'uni_modules', 'gwork-notify', 'package.json'), 'utf8'));
        const client32 = pkg32.uni_modules.platforms.client['uni-app-x'];
        assert.ok(client32.app.android === '√' && client32.app.ios === '√' && client32.app.harmony === '√' && client32.web.chrome === 'x',
            'package.json must declare app-only support (android/ios/harmony √, web x)');
        // 12 语言词条
        for (const f of fs.readdirSync(path.join(__dirname, '..', 'locale')).filter((f) => f.endsWith('.json'))) {
            const pack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', f), 'utf8'));
            for (const k of ['completed', 'question', 'hitl', 'max_turns', 'error', 'untitled', 'body_completed', 'body_question', 'body_hitl', 'body_max_turns', 'body_error']) {
                assert.equal(typeof pack['task_notify.' + k], 'string', f + ': task_notify.' + k);
            }
        }
        // 桌面/浏览器端共用入口
        const dn32 = fs.readFileSync(path.join(root32, 'gourd-work', 'desktop', 'ui', 'js', 'app-task-notify.js'), 'utf8');
        assert.ok(/var viewingThis = \(sid && typeof activeSessionId !== 'undefined' && activeSessionId === sid\);\s*if \(viewingThis && !isBackground\(\)\) return;/.test(dn32),
            'desktop/web: viewing this session + focused → no notification');
        assert.ok(/if \(!desktopNotify\(title, body, sid\)\) browserNotify\(title, body\);/.test(dn32), 'desktop bridge first, browser Notification as fallback');
        const st32 = fs.readFileSync(path.join(root32, 'gourd-work', 'desktop', 'ui', 'js', 'app-streaming.js'), 'utf8');
        const disp32 = st32.slice(st32.indexOf('function dispatchGateChunk(chunk) {'));
        const br32 = disp32.indexOf("chunk.type === 'session_task_finished'");
        assert.ok(br32 > 0 && br32 < disp32.indexOf("if (!sid) return; // 无 sessionId 的消息丢弃"), 'desktop dispatchGateChunk must consume task_finished before the sessionId guard');
        console.log('PASS  task-finished-notify(three-tier): kernel broadcasts session_task_finished on completed/question/hitl/max_turns/error (not cancel) via the * channel from all 3 exit paths, device_link relays it, gwork-link dispatches before per-session handlers, mobile task-notify (gwork-notify zero-SDK plugin, POST_NOTIFICATIONS runtime) + desktop/web app-task-notify.js raise a system notification only when backgrounded or viewing another session, identity-deduped, ask-once');
    }
    /* ---------------- 33) 【2026-12-01 用户报障「换绑第一步一直网络异常」+「未绑邮箱第一步写验证当前邮箱」】 ----------------
     * 真因 A：gworkVerifyForEmailBind 的 /api/verify 请求体含嵌套对象字面量 context:{provider,email}
     *   （全仓唯一一处）。UTS→Kotlin 下落成 UTSJSONObject 异常形态，uni.request 序列化抛异常走 fail，
     *   用户看到「网络异常」，服务端根本没收到请求（curl 实测可达）。锁：必须走 postJson + JSON.stringify，
     *   且禁止再出现 `context: {` 这种 Record 内嵌匿名对象字面量的请求体写法。
     * 真因 B：未绑邮箱账号第一步文案「验证当前邮箱」与真实流程不符（第一步只输新邮箱+验登录密码）。
     *   锁：页面按 isBound 切 step1Bind/titleBind/submitBind/hintOldBind，未绑隐藏当前邮箱行。
     * 附带：后台 writeSecurityOperationError 的固定 code 必须 12 语言有映射，失败不再上屏英文原文。 */
    {
        const authSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-auth.ts'), 'utf8');
        const verifyFn = authSrc.slice(authSrc.indexOf('export async function gworkVerifyForEmailBind('), authSrc.indexOf('export async function gworkEmailBindStart('));
        assert.ok(verifyFn.includes("gworkRequest.postJson<ApiBody>('/api/verify'"), 'email-bind: /api/verify must go through postJson (pre-serialized string body)');
        assert.ok(/const body: string = JSON\.stringify\(payload\)/.test(verifyFn), 'email-bind: payload must be JSON.stringify-ed before sending');
        assert.ok(!/context:\s*\{/.test(verifyFn), 'email-bind: no nested object literal inside Record body (UTS serialization throws → uni.request fail → fake "network error")');
        // 全仓 gwork-auth.ts 任何请求体都不允许 Record 内嵌匿名对象字面量
        const postBodies = authSrc.match(/gworkRequest\.(post|put)<ApiBody>\('[^']+',\s*\{[^}]*\{[^}]*\}[^}]*\}/g) || [];
        assert.equal(postBodies.length, 0, 'gwork-auth.ts: nested object literal in request body is forbidden (use postJson + JSON.stringify): ' + postBodies.join(' | '));
        const reqSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-request.ts'), 'utf8');
        assert.ok(/postJson:\s*async <T>\(path: string, rawBody: string/.test(reqSrc), 'gwork-request.ts must expose postJson(path, rawBody)');
        assert.ok(/header\['Content-Type'\] = 'application\/json'/.test(reqSrc), 'postJson must set Content-Type application/json (string body is sent as-is)');
        // 错误码映射：后台 secure_verification.go writeSecurityOperationError 的固定 code
        for (const code of ['SECURITY_VERIFICATION_FAILED', 'SECURITY_PROOF_INVALID', 'AUTH_FLOW_INVALID', 'EMAIL_ALREADY_TAKEN', 'EMAIL_BINDING_CODE_INVALID', 'EMAIL_BINDING_RESEND_WAIT', 'EMAIL_BINDING_DELIVERY_FAILED', 'ACCOUNT_SECURITY_STATE_CHANGED']) {
            assert.ok(reqSrc.includes("'" + code + "': '"), 'gwork-request.ts: missing i18n mapping for server code ' + code);
        }
        // 页面语义：未绑邮箱 → 绑定语义 + 隐藏当前邮箱行
        const page = fs.readFileSync(path.join(__dirname, '..', 'pages', 'rebind-email', 'index.uvue'), 'utf8');
        assert.ok(/const isBound: ComputedRef<boolean> = computed<boolean>\(/.test(page), 'rebind page: isBound computed must exist');
        for (const k of ['rebind.titleBind', 'rebind.step1Bind', 'rebind.step2Bind', 'rebind.submitBind', 'rebind.hintOldBind', 'rebind.newEmailBind', 'rebind.emailPlaceholderBind']) {
            assert.ok(page.includes("t('" + k + "')"), 'rebind page: must use ' + k);
        }
        assert.ok(/<template v-if="isBound">[\s\S]*?rebind\.curEmail[\s\S]*?<\/template>/.test(page), 'rebind page: current-email row must be wrapped in v-if="isBound"');
        assert.ok(!/email\.length > 0 \? email : t\('rebind\.noEmail'\)/.test(page), 'rebind page: "未绑定邮箱" placeholder row must be gone (hidden, not shown)');
        // 12 语言词条齐
        for (const f of fs.readdirSync(path.join(__dirname, '..', 'locale')).filter((f) => f.endsWith('.json'))) {
            const pack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', f), 'utf8'));
            for (const k of ['rebind.titleBind', 'rebind.step1Bind', 'rebind.step2Bind', 'rebind.submitBind', 'rebind.hintOldBind', 'rebind.newEmailBind', 'rebind.emailPlaceholderBind',
                'gwork.errVerifyFailed', 'gwork.errProofInvalid', 'gwork.errFlowInvalid', 'gwork.errEmailRejected', 'gwork.errEmailTaken', 'gwork.errBindLocked', 'gwork.errResendWait', 'gwork.errDeliveryFailed', 'gwork.errStateChanged', 'gwork.errVerifyLocked', 'gwork.errVerifyUnavailable']) {
                assert.equal(typeof pack[k], 'string', f + ': ' + k);
            }
        }
        console.log('PASS  email-bind(mobile): /api/verify nested-literal body → postJson(JSON.stringify) (UTS fail → fake network error root cause); rebind page switches bind/rebind semantics by isBound, hides current-email row when unbound; 18 server error codes + 7 bind-semantics keys × 12 langs');
    }
    /* ---------------- 34) 【2026-12-02 用户报障「输入框展开态无法上下滑动」+「有文字时滑动后输入框变初始态，发送还得再点两下」】 ----------------
     * 真因①：宿主在 expanded 态渲染一张 absolute 全屏 catcher（@click 收起）盖在消息列表/hero 上；
     *   键盘弹起后原生点击手势把纵向滑动整段吞掉，用户必须先点一下收起输入框才能滚列表。
     *   修复：删 catcher（app-chat + home 两处模板与 &__catcher 样式），收起改走两条路径——
     *   手指落在消息列表（onListTouchStart）或输入盒留白纵滑（composer emit('blank-scroll')）。
     * 真因②：收起态只有加号没有发送键，草稿被收起后要先点开再点发送。
     *   修复：收起态有草稿时加号位原位换成发送键（v-if 互斥：无草稿加号 / 有草稿发送 / 回复中停止）。
     * 锁 1：三处 catcher 不得回归（模板节点 + 样式块）；
     * 锁 2：composer 声明 blank-scroll 事件，box 层挂 onBoxTouch* 四件套，纵滑阈值触发；
     * 锁 3：两宿主都接 @blank-scroll；app-chat 的列表 touchstart 收起输入框；
     * 锁 4：收起态发送键 v-if 含 !expanded && hasText 且与加号 v-if 互斥。 */
    {
        const chat34 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        const home34 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'index.uvue'), 'utf8');
        const comp34 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-composer', 'app-composer.uvue'), 'utf8');
        // 锁 1：catcher 节点与样式双双退场（剥注释后断言，说明性注释允许出现该词）
        for (const [name, src] of [['app-chat', chat34], ['home', home34]]) {
            const code = stripComments(src);
            assert.ok(!/__catcher/.test(code), name + ': the full-screen expanded catcher (view + style) must stay deleted — it swallowed vertical scrolls over the message list');
        }
        // 锁 2：composer 事件 + box 层触摸四件套 + 阈值
        assert.ok(/\(e: 'blank-scroll'\): void/.test(comp34), 'composer must declare the blank-scroll emit');
        assert.ok(/@touchstart="onBoxTouchStart" @touchmove="onBoxTouchMove" @touchend="onBoxTouchEnd" @touchcancel="onBoxTouchCancel">/.test(comp34),
            'composer box must route all four touch phases through onBoxTouch* (record path passthrough + vertical-scroll detect)');
        const moveFn = comp34.slice(comp34.indexOf('function onBoxTouchMove('), comp34.indexOf('function onBoxTouchEnd('));
        assert.ok(/if \(!boxTouchActive \|\| holding\.value \|\| e\.touches\.length === 0\) return/.test(moveFn)
            && /Math\.abs\(dy\) >= BLANK_SCROLL_DY/.test(moveFn) && /emit\('blank-scroll'\)/.test(moveFn),
            'vertical scroll on the composer box must emit blank-scroll once per gesture, never while recording');
        const startFn = comp34.slice(comp34.indexOf('function onBoxTouchStart('), comp34.indexOf('function onBoxTouchMove('));
        assert.ok(/onTouchStart\(e\)/.test(startFn), 'box touchstart must still feed the long-press record path');
        // 锁 3：两宿主都接事件；app-chat 列表触摸收起
        assert.equal((home34.match(/@blank-scroll="onCollapse"/g) || []).length, 2, 'home: both wide and narrow composers must handle blank-scroll');
        assert.ok(/@blank-scroll="expanded = false"/.test(chat34), 'app-chat composer must handle blank-scroll');
        const listTouch = chat34.slice(chat34.indexOf('function onListTouchStart('), chat34.indexOf('function onListTouchEnd('));
        const listTouchEnd = chat34.slice(chat34.indexOf('function onListTouchEnd('), chat34.indexOf('function onListTouchEnd(') + 1400);
        /* 【codereview P0 · 2026-12-21 / P1 · 2026-12-23】收起必须【放过 ask 卡输入框聚焦期间】：
           点卡片输入框本身就是「手指落在消息列表上」，无条件收起会把 composer 的 textarea
           摘掉 → 系统键盘收起，卡内输入框随即又聚焦把键盘拉起来 = 「输入法一闪」。
           用户此刻意图是「在卡片里打字」而非「点空白收起」，卡片聚焦期间不得收。
           而且判定【只能在松手之后】做：focus 在 ACTION_UP（touchend 前后）才落地，
           touchstart 里无论怎么判都是错的那一边（收起只能延到 touchend + 一个完整点击的时长）。 */
        assert.ok(!/expanded\.value = false/.test(listTouch),
            'touching the message list must not collapse the composer at touchstart: the tap that focuses a card input lands here too, and focus only arrives on touchend (that drop-and-reopen of the keyboard is the IME flash)');
        assert.ok(/if \(!expanded\.value \|\| cardInputFocused\) return/.test(listTouchEnd)
            && /if \(cardInputFocused \|\| listTouching\.value\) return[\s\S]{0,80}expanded\.value = false/.test(listTouchEnd),
            'touching the message list must collapse the expanded composer on release (so the list scrolls on the first swipe) — except while an ask-card input holds focus');
        const endDelay = /composerCollapseTimer = setTimeout\([\s\S]{0,300}?\}, (\d+)\)/.exec(listTouchEnd);
        assert.ok(endDelay != null && Number(endDelay[1]) >= 150,
            'the composer collapse must be deferred past a whole tap (touchstart→touchend 60~150ms) so a tap on a card input does not drop the keyboard first, got '
            + (endDelay != null ? endDelay[1] : 'none'));
        // 锁 4：收起态发送键与加号互斥（canSend 口径：有文字或仅附件都可一步即发；仅附件时不得退回加号）
        assert.ok(/v-if="!expanded && !processing && !canSend" v-show="!holding" class="app-composer__circ app-composer__circ--plus" @click\.stop="emit\('open-plus'\)"/.test(comp34),
            'collapsed plus button must hide when there is content to send (its slot becomes the send button)');
        assert.ok(/v-if="!expanded && !processing && canSend" v-show="!holding" class="app-composer__circ app-composer__circ--plus app-composer__circ--send" @click\.stop="onSend"/.test(comp34),
            'collapsed state with text or attachment-only must show a one-tap send button in the plus slot (no re-expand needed)');
        console.log('PASS  composer-scroll(mobile): full-screen catcher deleted in app-chat + home (it ate vertical scrolls), collapse via list touch + composer blank-scroll, collapsed draft shows one-tap send');
    }
    {
        // ─────────────────────────────────────────────────────────────────────────────
        // 【人机校验（拼图滑块）】登录 / 注册 / 发邮箱验证码前必须先过滑块拿一次性
        // captcha_ticket（后台 captcha_provider=slider；/api/captcha/slider + verify）。
        // 锁 1：gwork-auth 三个业务接口都带 ticket（query 参数，后台中间件优先读 query）；
        //       挑战/校验显式 success:true；probe 只认显式 "slider"（turnstile 原生端无法嵌入 → 不弹）。
        // 锁 2：登录页 runCaptcha 门禁包住 onSubmit/onSendCode，取消（空 ticket）必须回到空闲态。
        // 锁 3：滑块组件 = 原生 image + 四件套 touch（无 DOM/无 wxs）；坐标按 tile_x + offset/scale 换算；
        //       验证失败换一张继续（挑战已被消费）；12 语言 gwork.captcha* 词条齐全。
        // ─────────────────────────────────────────────────────────────────────────────
        const auth = stripComments(fs.readFileSync(path.join(__dirname, '..', 'utils/gwork-auth.ts'), 'utf8'));
        const login = stripComments(fs.readFileSync(path.join(__dirname, '..', 'pages/login/index.uvue'), 'utf8'));
        const captcha = stripComments(fs.readFileSync(path.join(__dirname, '..', 'components/app-slider-captcha/app-slider-captcha.uvue'), 'utf8'));
        assert.ok(/function withCaptchaTicket\(url: string, ticket: string\): string/.test(auth)
            && /withCaptchaTicket\('\/api\/user\/login', captchaTicket\)/.test(auth)
            && /withCaptchaTicket\('\/api\/user\/register', captchaTicket\)/.test(auth)
            && /withCaptchaTicket\('\/api\/verification\?email=' \+ encodeURIComponent\(email\.trim\(\)\), captchaTicket\)/.test(auth),
            'login/register/send-code must all carry captcha_ticket as a query parameter');
        assert.ok(/body\.success !== true/.test(auth) && /body\.success === true \? fieldString\(data, 'captcha_ticket'\) : ''/.test(auth),
            'captcha challenge/verify must require an explicit success:true (no fail-open)');
        assert.ok(/=== 'slider'/.test(auth) && /gworkCaptchaRequired\(\): boolean/.test(auth),
            'only an explicit captcha_provider === "slider" must raise the slider (turnstile cannot be embedded natively)');
        assert.ok(/fieldString\(regBody, 'captcha_ticket'\)/.test(auth) && /return gworkLogin\(username, password, autoTicket\)/.test(auth),
            'register must forward the server-issued post-register ticket to the auto login');
        assert.ok(/function runCaptcha\(purpose: string\): Promise<string>/.test(login) && (login.match(/runCaptcha\([^\n]*\)\.then/g) || []).length === 2,
            'login page: both submit and send-code must pass through runCaptcha');
        assert.ok(/gworkRegister\(username, password, email, code, ticket\)/.test(login) && /gworkLogin\(username, password, ticket\)/.test(login)
            && /gworkSendCode\(email, ticket\)/.test(login),
            'login page must hand the captcha ticket to register/login/send-code');
        assert.equal((login.match(/if \(ticket\.length === 0 && gworkCaptchaRequired\(\)\) \{\s+(busy|codeSending)\.value = false\s+return/g) || []).length, 2,
            'a cancelled slider must abort both submit and send-code and reset their busy flags');
        assert.ok(/<app-slider-captcha :visible="captchaVisible" :purpose="captchaPurpose" @verified="onCaptchaVerified" @cancel="onCaptchaCancel">/.test(login),
            'login page must mount the slider and wire verified/cancel');
        assert.ok(/@touchstart\.stop="onTouchStart" @touchmove\.stop="onTouchMove"\s+@touchend\.stop="onTouchEnd" @touchcancel\.stop="onTouchCancel">/.test(captcha)
            && /function onTouchCancel\(_e: TouchEvent\): void \{\s+if \(!dragging\) return\s+dragging = false\s+offsetX\.value = 0\s+\}/.test(captcha)
            && !/<canvas|wxs\./.test(captcha),
            'slider must be native image + four touch phases (no canvas / wxs); touchcancel must only snap back (system interrupt != release, never consumes the challenge)');
        assert.ok(/const MIN_DRAG_PX: number = 8/.test(captcha) && /if \(offsetX\.value < MIN_DRAG_PX\) \{\s+offsetX\.value = 0\s+return\s+\}/.test(captcha)
            && !/settled\.value/.test(captcha),
            'a tiny drag (< MIN_DRAG_PX) must snap back without submitting (a tap must not burn a challenge); settled is a plain boolean, settled.value is dead code');
        // 阻断级回归锁：滑块接口不在匿名白名单 → 请求在本地被 fail-closed 拦截 → 滑块模式下登录/注册/发码全部不可用
        const request = stripComments(fs.readFileSync(path.join(__dirname, '..', 'utils/gwork-request.ts'), 'utf8'));
        assert.ok(/const GWORK_ANONYMOUS_PATHS: string\[\] = \[[^\]]*'\/api\/captcha\/slider',\s+'\/api\/captcha\/slider\/verify'/.test(request),
            'gwork-request: both slider captcha endpoints must be in GWORK_ANONYMOUS_PATHS (they are called before login, with no Authorization header)');
        /* 【codereview 修复】几何量改为 ref 后，这里的断言必须跟着走 .value 形式，
           否则护栏会因「文本变了」而误报 —— 它锁的是【换算口径】不是字面量。
           口径不变：x = tile_x + offset/scale，y = tile_y（只沿横轴滑）。
           另加两条本次修复的回归锁（见下方 reactivity 断言）。 */
        assert.ok(/chTileX\.value \+ Math\.round\(offsetX\.value \/ scale\.value\)/.test(captcha) && /const originY: number = chTileY\.value/.test(captcha),
            'slider must submit original-image coordinates: x = tile_x + offset/scale, y = tile_y');
        /* 【回归锁·切片几何必须响应式】tileStyle 是 computed，只追踪响应式依赖。
           旧实现里 chTileX/chTileY/chTileW/chTileH/chWidth/scale 全是普通 number，
           于是 measure() 量出真实缩放比、以及「换一张」写入新挑战几何时，computed
           根本不会重算 —— 切片停在旧挑战的位置与尺寸上，用户看到新背景图配一块
           旧切片，永远对不上，提交坐标却按新值换算，必然校验失败。
           锁死：这些量必须全是 ref，且 tileStyle 必须经 .value 读它们。 */
        for (const v of ['chTileX', 'chTileY', 'chTileW', 'chTileH', 'chWidth', 'scale']) {
            assert.ok(new RegExp('const ' + v + ': Ref<number> = ref<number>\\(').test(captcha),
                v + ' must be a ref — tileStyle is a computed and only recomputes on reactive deps');
        }
        const tileStyleBody = /const tileStyle: ComputedRef<string> = computed<string>\(\(\): string => \{([\s\S]*?)\n\t\}\)/.exec(captcha);
        assert.ok(tileStyleBody, 'tileStyle computed must exist');
        for (const v of ['chTileX', 'chTileY', 'chTileW', 'chTileH', 'scale']) {
            assert.ok(tileStyleBody[1].includes(v + '.value'),
                'tileStyle must read ' + v + '.value — reading the bare number would not register a dependency, so the tile never re-renders after measure()/换一张');
        }
        /* 【回归锁·量不到缩放比不得静默退回 1】轨道实际约 280px、原图 300px，
           真实缩放比约 0.933；旧实现拿不到 rect 时直接退回 scale=1，提交坐标会
           系统性偏大约 7%（约 20 原图像素）——「明明拖对齐了却偶发失败」的根因。
           锁死：必须重试 + 未量准前不允许开始拖动，且不许出现 w>0?w:chWidth 式的静默兜底。
           【第二轮 codereview 加固】预算耗尽后也【禁止】再写 scale.value = 1：
           那条兜底等于把刚修掉的坐标偏差放回来（只是概率降低）。必须保持 measured=false，
           让拖动守卫继续拒绝响应 —— 用户仍可「换一张」/「取消」，绝不带着错比值提交。 */
        assert.ok(/if \(!measured\) return|!measured \|\|/.test(captcha),
            'onTouchStart must refuse to drag until the scale has really been measured');
        assert.ok(/measureTries < MEASURE_MAX_TRIES/.test(captcha) && /measureTimer = setTimeout/.test(captcha),
            'measure() must retry when the track rect is not available yet (dialog still laying out)');
        assert.ok(!/w > 0 \? w : chWidth/.test(captcha),
            'measure() must not silently fall back to chWidth (scale=1) when the rect is 0 — that skews submitted coords by ~7%');
        assert.ok(!/scale\.value = 1\b/.test(captcha),
            'measure() must never write scale=1 as a fallback — it reintroduces the ~7% coordinate skew; keep measured=false and let the drag guard refuse instead');
        /* 【回归锁·measure 重试链必须可作废】换图/重新 load() 后，上一轮排队的
           selectorQuery 回调与定时器仍会跑；多条链交错写 measured/scale 时，旧链
           耗尽预算的结果会污染新一轮。必须：load() 作废轮次 + 清理定时器 + 回调里比对轮次。 */
        assert.ok(/let measureRound: number = 0/.test(captcha) && /measureRound\+\+/.test(captcha),
            'load() must bump a measure round so stale measure chains from the previous challenge are discarded');
        assert.ok(/function cancelMeasure\(\): void \{/.test(captcha) && /clearTimeout\(measureTimer\)/.test(captcha),
            'the pending measure timer must be cancellable (otherwise stale chains write measured/scale on a newer round)');
        assert.ok(/if \(round !== measureRound\) return/.test(captcha),
            'a stale measure callback must return before touching measured/scale');
        /* 【P0 回归锁·触摸完全滑不动】2026-12 用户报障「移动端滑块触摸无法滑动」。
           真因：measure() 用 uni.createSelectorQuery().in(instance).select('#captchaTrack') —— 全工程
           唯一一处这么写；uvue(vapor)+rice-dialog 插槽语境下该回调不回来/返回空 rect，measured 永远
           false，而 onTouchStart 第一道门禁就是 `!measured → return`，于是触摸毫无反应。
           锁死：①量轨道必须走全工程统一口径 uni.getElementById + getBoundingClientRect()，
           且不得再用 createSelectorQuery；②onTouchStart 必须先补量一次再决定拒绝（避免一次量不到
           就永久锁死）；③touchmove 必须 preventDefault()（否则横滑被系统手势抢走→touchcancel）。 */
        assert.ok(/uni\.getElementById\('captchaTrack'\)/.test(captcha)
            && /getBoundingClientRect\(\)/.test(captcha),
            'the track must be measured with uni.getElementById + getBoundingClientRect() (the convention used by app-chat/app-chat-bubble/rice-ui)');
        assert.ok(!/createSelectorQuery/.test(captcha),
            'measure() must not use uni.createSelectorQuery().in(instance) — in uvue(vapor) + rice-dialog slot it never resolves a real rect, so measured stays false forever and onTouchStart refuses every touch');
        assert.ok(/if \(!measured\) measure\(\)/.test(captcha),
            'onTouchStart must re-attempt measure() before refusing — otherwise one failed measurement permanently locks out dragging');
        assert.ok(/e\.preventDefault\(\)/.test(captcha),
            'onTouchMove must call e.preventDefault() — without it the system gesture recognizer steals the horizontal drag (touchmove truncated / turned into touchcancel)');
        assert.ok(/onUnmounted\(\(\): void => \{[\s\S]{0,200}cancelMeasure\(\)/.test(captcha),
            'the pending measure chain must be cleared on unmount (a stray timer must not fire into a destroyed component)');
        /* 【codereview 回归锁】measure 改同步 getElementById 后 instance 已无用，
           不得留下 getCurrentInstance 死代码（UTS 严格模式下未用变量也是负担）。 */
        assert.ok(!/getCurrentInstance/.test(captcha),
            'no dead getCurrentInstance may remain after the selectorQuery removal');
        /* 【codereview 回归锁·load 轮次守卫】校验失败路径 working=true 时立刻 load() 换图，
           此时用户取消 → 旧在途回包迟到写图/置 working=false，会污染下一轮。必须：
           loadRound 每次 load() 递增 + visible→false 同步作废 + 成功/失败回调都比对轮次。 */
        assert.ok(/let loadRound: number = 0/.test(captcha) && /loadRound\+\+/.test(captcha),
            'load() must bump a round counter so stale challenge responses are discarded');
        assert.ok(/watch\(\(\): boolean => props\.visible, \(shown: boolean\): void => \{\s*if \(!shown\) \{[\s\S]{0,200}loadRound\+\+/.test(captcha),
            'closing the dialog (visible -> false) must void any in-flight load() response');
        const loadBody = /gworkCaptchaChallenge\(\)\.then\(\(ch: GworkCaptchaChallenge\): void => \{([\s\S]*?)\n\t\t\}, \(\): void => \{([\s\S]*?)\n\t\t\}\)/.exec(captcha);
        assert.ok(loadBody, 'the challenge then/fail handlers must exist');
        for (const branch of [1, 2]) {
            assert.ok(loadBody[branch].includes('if (round !== loadRound) return'),
                'both the success and failure challenge handlers must drop responses from stale rounds');
        }
        /* 【codereview 回归锁·几何非法防护】gwork-auth.ts 只校验 id/master_image 非空，
           tile/width 字段直转 Number —— NaN/负值/0 会毒进 tileStyle 与提交坐标
           （Math.round(offsetX/NaN)）、scale=w/0=Infinity。必须在进交互前整包判非法。 */
        assert.ok(/function isChallengeValid\(ch: GworkCaptchaChallenge\): boolean \{/.test(captcha)
            && /if \(!isChallengeValid\(ch\)\)/.test(captcha),
            'a challenge with NaN/negative/zero geometry must be rejected as failed instead of entering the drag/submit path');
        assert.ok(!/ch\.width > 0 \? ch\.width : 300/.test(captcha),
            'the width fallback to 300 is dead code once isChallengeValid guarantees width > 0 — remove it');
        /* 【codereview 二轮回归锁·注释里的闭合序列】上一轮 isChallengeValid 的
           注释写了 tile 通配字段名接 /width，其中「星号紧跟斜杠」把块注释提前闭合，
           后面的中文变成裸代码 —— 组件必然编译失败（.cjs 的字符串断言根本看不到）。
           锁死：整个 .uvue 的 script 块里块注释必须配对。 */
        {
            const scriptBody = /<script setup lang="ts">([\s\S]*?)<\/script>/.exec(captcha);
            assert.ok(scriptBody, 'the captcha script block must exist');
            const opens = (scriptBody[1].match(/\/\*/g) || []).length;
            const closes = (scriptBody[1].match(/\*\//g) || []).length;
            assert.ok(opens === closes,
                'block comments in the captcha script must be balanced — a stray star-slash sequence inside a comment ' +
                'terminates it early and turns the rest of the comment into bare code (compile error)');
        }
        /* 【codereview 二轮回归锁·verify 在途回包必须可作废】load 有轮次守卫而 verify 没有：
           用户松手提交后立刻取消（弹层关闭），迟到的成功包仍会 emit('verified') 把过期
           ticket 塞给调用方；迟到的失败包会 load() 让已关闭的弹层在后台取新挑战。
           必须：verifyRound 提交时递增 + visible→false 同步作废 + 两个回调都比对。 */
        assert.ok(/let verifyRound: number = 0/.test(captcha) && /verifyRound\+\+/.test(captcha),
            'verify must have its own round counter so a late verify response after dialog close is discarded');
        assert.ok(/if \(!shown\) \{[\s\S]{0,600}verifyRound\+\+/.test(captcha),
            'closing the dialog must void any in-flight verify response (late success must not emit a stale ticket)');
        const verifyBody = /gworkCaptchaVerify\([^\n]*\)\.then\(\(ticket: string\): void => \{([\s\S]*?)\n\t\t\}, \(\): void => \{([\s\S]*?)\n\t\t\}\)/.exec(captcha);
        assert.ok(verifyBody, 'the verify then/fail handlers must exist');
        for (const branch of [1, 2]) {
            assert.ok(verifyBody[branch].includes('if (vRound !== verifyRound) return'),
                'both the success and failure verify handlers must drop responses from voided rounds');
        }
        /* 【codereview 二轮回归锁·拖动中被关闭】visible→false 时 dragging 必须复位，
           否则悬挂为 true，关闭后到达的 touchend 仍会走提交分支。 */
        assert.ok(/if \(!shown\) \{[\s\S]{0,800}dragging = false/.test(captcha),
            'closing the dialog mid-drag must reset dragging — a dangling true lets a late touchend submit after close');
        /* 【P0 回归锁·「换一张」不得连带取消整个登录流程】rice-dialog 的 confirm() 在
           没有 beforeClose 时会无条件 show.value=false 并同步 emit('update:show', false)；
           而「换一张」正是用 confirm 按钮实现的，于是：点换一张 → 换图 + 弹层自动关闭
           → onShowChange(false) → emit('cancel') → 登录页 resolve('') → 登录/注册/发码
           被整个中止。必须传 before-close 拦截（同步返回 false → 只走 canceled，不关弹层）。 */
        assert.ok(/:before-close="keepOpen"/.test(captcha),
            'the confirm button IS 「换一张」: without before-close rice-dialog auto-closes on confirm, ' +
            'which fires update:show(false) -> emit(cancel) -> the whole login/register/send-code flow is aborted');
        assert.ok(/function keepOpen\(\): boolean \{\s*return false\s*\}/.test(captcha),
            'before-close must synchronously return false so callInterceptor takes the canceled branch and the dialog stays open');
        /* 【P1 回归锁·失败红条必须真的渲染】load() 第一行就置 working=true，而校验失败
           路径会紧接着调 load()；旧条件 v-if="failed && !working" 让这条路径上的红条
           永远不显示，用户只看到「验证中…」完全不知道刚才那次失败了。
           注意：stripComments 只剥 JS 的块注释与行注释，不剥模板里的 HTML 注释，而
           说明注释里必然会出现被禁字面量 —— 先剥 HTML 注释再断言，否则护栏会因注释误报。 */
        const captchaTpl = captcha.replace(/<!--[\s\S]*?-->/g, '');
        assert.ok(/<view v-if="failed" class="captcha__veil-error">/.test(captchaTpl),
            'the failure bar must render on v-if="failed" alone — gating on !working hides it on every verify-failure path (load() sets working=true synchronously)');
        assert.ok(!/v-if="failed && !working"/.test(captchaTpl),
            'the failure bar must not be gated on !working: load() runs right after a failed verify and sets working=true, so the bar never appears');
        /* 【P2 回归锁·cancel 只发一次】rice-dialog 的 cancel() 先 show.value=false 再
           emit('cancel')，update:show(false) 与 cancel 都会走到 onCancel/onShowChange。 */
        assert.ok(/function emitCancel\(\): void \{[\s\S]{0,120}if \(cancelEmitted\) return/.test(captcha),
            'cancel must be emitted at most once per round (rice-dialog fires both update:show(false) and cancel)');
        assert.ok(/cancelEmitted = false/.test(captcha),
            'a fresh visible round must re-arm the cancel dedupe, otherwise the second弹层 can never be cancelled');
        /* 【回归锁·成功回调只发一次 ticket】原断言锁死了「working=false 紧接 emit」的
           字面量，但成功分支现在会先给 cancelEmitted 置位（verified 后弹层关闭在即，
           这一轮不可能再有 cancel）。锁语义不锁行距：回调体里必须出现 emit('verified')
           且只出现一次。 */
        const verifyThen = /gworkCaptchaVerify\([\s\S]*?\.then\(\(ticket: string\): void => \{([\s\S]*?)\n\t\t\},/.exec(captcha);
        assert.ok(verifyThen, 'the verify success callback must exist');
        const emits = (verifyThen[1].match(/emit\('verified', ticket\)/g) || []).length;
        assert.equal(emits, 1, 'a verified challenge must emit the ticket exactly once (saw ' + emits + ')');
        /* 【codereview 三轮·口径更新】失败换图从「同步 load()」改为「红条先亮
           FAIL_FLASH_MS 再延迟 load()」：同步 load() 的 working=true 与 failed=true
           同 tick 落地，渲染层只见最终快照，「验证中」遮罩立刻盖住红条，
           失败提示实际不可见。锁语义：失败路径必须先置 failed/settled/offsetX 复位，
           再经可作废定时器延迟 load()，且延迟链必须挂 loadRound 轮次守卫；
           定时器必须在关闭分支与 load() 入口、onUnmounted 三处作废。 */
        assert.ok(/failed\.value = true\s+settled = false\s+offsetX\.value = 0/.test(captcha)
            && /cancelFailFlash\(\)\s+failFlashTimer = setTimeout\(\(\): void => \{[\s\S]*?if \(round !== loadRound\) return\s+load\(\)\s+\}, FAIL_FLASH_MS\)/.test(captcha),
            'a failed verify must flash the red bar (FAIL_FLASH_MS) before reloading a fresh challenge — a synchronous load() lands working=true in the same tick and the veil hides the red bar; the delayed reload must be guarded by the load round');
        assert.ok(/function cancelFailFlash\(\): void \{/.test(captcha) && /clearTimeout\(failFlashTimer\)/.test(captcha),
            'the fail-flash timer must be cancellable');
        const closeBranch = /if \(!shown\) \{([\s\S]*?)\n\t\t\}/.exec(captcha);
        assert.ok(closeBranch && /cancelFailFlash\(\)/.test(closeBranch[1]) && /cancelMeasure\(\)/.test(closeBranch[1]),
            'closing the dialog must cancel both the measure retry chain and the fail-flash delayed reload');
        const captchaLoadBody = /function load\(\): void \{([\s\S]*?)\n\t\}/.exec(captcha);
        assert.ok(captchaLoadBody && /cancelFailFlash\(\)/.test(captchaLoadBody[1]),
            'load() must cancel a pending fail-flash chain (换一张 must not be followed by a late delayed load)');
        /* 【回归锁·新挑战就绪必须清红条】失败路径是「红条亮 FAIL_FLASH_MS → 延迟
           load() 换图」，而 load() 只置 working=true 从不复位 failed：红条会永久盖在
           新挑战图底部，用户拖对了也以为还在失败。锁死：挑战成功落地（几何合法、
           图片已写入）之后必须 failed.value = false；且必须落在 challenge 写入之后、
           避免把「取挑战失败」这条路径的 failed=true 冲掉。 */
        assert.ok(captchaLoadBody && /masterImage\.value = ch\.master_image[\s\S]{0,400}failed\.value = false[\s\S]{0,200}working\.value = false/.test(captchaLoadBody[1]),
            'a freshly loaded challenge must clear the failure bar (failed.value = false after the challenge is written) — otherwise the red bar from the previous round stays on the new image forever');
        assert.ok(/onUnmounted\(\(\): void => \{[\s\S]{0,300}cancelFailFlash\(\)/.test(captcha),
            'the fail-flash timer must be cleared on unmount');
        /* 【回归锁·等比轨道】背景图曾以 scaleToFill 拉伸到固定 205px 高的轨道，
           而切片只按宽比 scale 定位 —— scaleX≠scaleY 使背景被非等比拉伸，
           切片越靠下垂直错位越大（「有时上下对不上」的根因）。锁死：
           ①轨道高必须内联按原图比例跟随实测宽（trackHeight = w × chH/chW）；
           ②CSS 里不得再出现固定死的轨道高度；③背景图必须 aspectFill；
           ④主图 @load 用真实图片尺寸再校正一次轨道高（声明几何≠真实图片比例时
           aspectFill 会静默裁剪，切片就会与画面错位）。 */
        assert.ok(/:style="'height:' \+ trackHeight\.toString\(\) \+ 'px'"/.test(captcha),
            'the track height must be bound inline from trackHeight (measured width × image ratio)');
        assert.ok(/trackHeight\.value = w \* chHeight\.value \/ chWidth\.value/.test(captcha),
            'measure() must derive trackHeight from the measured width and the challenge ratio so scaleX==scaleY');
        assert.ok(/mode="aspectFill"/.test(captcha),
            'the master image must render with aspectFill (scaleToFill stretches it when the track ratio mismatches)');
        assert.ok(/\.captcha__track \{[\s\S]*?\}/.test(captcha) && !/\.captcha__track \{[^}]*height:\s*\d+px/.test(captcha),
            'the track CSS must not carry a fixed height — a fixed height breaks scaleX==scaleY and reintroduces the vertical misalignment');
        const masterLoad = /function onMasterLoad\(e: UniImageLoadEvent\): void \{([\s\S]*?)\n\t\}/.exec(captcha);
        assert.ok(masterLoad && /if \(!measured\) measure\(\)/.test(masterLoad[1])
            && /trackHeight\.value = tw \* ih \/ iw/.test(masterLoad[1]),
            'onMasterLoad must still re-measure the track and correct trackHeight with the real image size (declared ch.width/height may not match the actual image)');
        assert.ok(/const payload: Record<string, any> = \{\}/.test(auth) && !/gworkRequest\.post<ApiBody>\('\/api\/captcha\/slider\/verify', \{/.test(auth),
            'captcha verify body must be a typed Record (nested object literal breaks uni.request under UTS)');
        for (const f of langFiles) {
            const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
            for (const k of ['captchaTitle', 'captchaDrag', 'captchaFailed', 'captchaWorking', 'captchaRefresh', 'captchaCancel']) {
                assert.ok(typeof pack['gwork.' + k] === 'string' && pack['gwork.' + k].length > 0, f + ' must define gwork.' + k);
            }
        }
        /* 【2026-12-31 codereview 回归锁·收尾采样必须落在提交坐标上】
           缺陷形状：旧 sampleTrail() 每个 touchmove 都采、且「点数到上限 / 同一毫秒」
           就 return，于是 onTouchEnd 的收尾采样被静默丢弃 —— 真人来回微调 1.5~2 秒
           就采满上限，之后轨迹永远停在最后一个点，而提交坐标按最终 offsetX 算。后台
           行为校验要求「轨迹终点 == 提交坐标」（容差 3px），于是判 trail ends at X but
           submitted offset is Y，用户看到「明明拖对齐了却一直验证失败、自动换图」，
           且每一轮都复现。
           【锁死的语义，不是字面量】
             ① 途中采样必须按【时间分桶】（MIN_SAMPLE_GAP_MS），点数只与拖动时长
                成正比，不会被事件频率采满；
             ② 收尾采样必须传 final=true，且 final 分支【不受分桶与点数上限限制】，
                必须把末点对齐到提交位移；
             ③ 收尾后必须调 finalizeTrail：末段跨度超过后台 MaxTrailStepPX(60px) 时
                向前插值补点（时间戳不够时回删），否则「覆盖末点」会一步跨出上限
                （.tmp/verify-trail.cjs 行为级仿真实测）。
           行为级验证见 .tmp/verify-trail.cjs（从本文件抽真实实现执行，12 个场景全绿）。 */
        assert.ok(/const MIN_SAMPLE_GAP_MS: number = 20/.test(captcha),
            'in-flight sampling must be time-bucketed (MIN_SAMPLE_GAP_MS) — per-event sampling fills the cap in ~2s on a high-rate touch stream and freezes the trail short of the final offset');
        assert.ok(/const MAX_TRAIL_STEP_PX: number = 60/.test(captcha),
            'MAX_TRAIL_STEP_PX must mirror the backend MaxTrailStepPX (60) so finalizeTrail can keep every hop within the limit');
        const sampleBody = /function sampleTrail\(final: boolean = false\): void \{([\s\S]*?)\n\t\}/.exec(captcha);
        assert.ok(sampleBody, 'sampleTrail must accept a final flag');
        assert.ok(/if \(!final\) \{[\s\S]{0,200}now - last < MIN_SAMPLE_GAP_MS[\s\S]{0,120}return/.test(sampleBody[1]),
            'in-flight samples must be dropped below the time gap (and at the point cap) — only the closing sample is unconditional');
        assert.ok(/const at: number = now > last \? now : last \+ 1/.test(sampleBody[1])
            && /trailT\[trailT\.length - 1\] = at[\s\S]{0,120}trailX\[trailX\.length - 1\] = x/.test(sampleBody[1]),
            'the closing sample must land on the submitted offset: it must overwrite the last point (or append when there is only the start point), with a strictly increasing timestamp');
        const finalizeBody = /function finalizeTrail\(submittedX: number\): void \{([\s\S]*?)\n\t\}/.exec(captcha);
        assert.ok(finalizeBody, 'finalizeTrail must exist — overwriting the last point alone can leave a >60px hop the backend rejects');
        assert.ok(/gap > MAX_TRAIL_STEP_PX/.test(finalizeBody[1]) && /splice\(i, 0, \.\.\.insT\)/.test(finalizeBody[1]),
            'finalizeTrail must interpolate points between any pair whose hop exceeds MaxTrailStepPX');
        assert.ok(/while \(trailT\.length > MIN_TRAIL_POINTS[\s\S]{0,220}MAX_TRAIL_STEP_PX/.test(finalizeBody[1]),
            'when interpolation cannot fit strictly increasing timestamps, finalizeTrail must walk back deleting points until the hop is legal (never below the backend minimum point count)');
        assert.ok(/sampleTrail\(true\)[\s\S]{0,200}finalizeTrail\(/.test(captcha),
            'onTouchEnd must take the closing sample and then finalize the trail before submitting');
        /* 【2026-12-31 codereview 回归锁·提交前本地预检】
           服务端行为校验失败的每一次提交都计入惩罚窗口（8 次/20 分钟）与提交限流
           （15 次/20 分钟）。「点数 < 5」「耗时 < 200ms」是客户端能自己判定的确定性失败，
           照发只会烧掉用户额度并把用户锁 20 分钟。锁死：提交前必须本地拦下并只回弹
           （不置 failed、不消耗挑战）。 */
        assert.ok(/const MIN_TRAIL_POINTS: number = 5/.test(captcha) && /const MIN_TRAIL_DURATION_MS: number = 200/.test(captcha),
            'the local pre-check thresholds must mirror the backend (MinTrailPoints=5 / MinTrailDurationMS=200)');
        assert.ok(/function trailSubmittable\(\): boolean \{[\s\S]{0,400}MIN_TRAIL_POINTS[\s\S]{0,400}MIN_TRAIL_DURATION_MS/.test(captcha),
            'a pure trailSubmittable() predicate must exist so the pre-check is unit-shaped');
        assert.ok(/if \(!trailSubmittable\(\)\) \{\s+offsetX\.value = 0\s+return\s+\}/.test(captcha),
            'a trail below the backend hard floor must snap back locally and never be submitted (it would burn the failure-penalty quota and lock the user out for 20 minutes)');
        assert.ok(/sampleTrail\(true\)[\s\S]{0,400}if \(!trailSubmittable\(\)\)/.test(captcha),
            'the pre-check must run after the closing sample (the closing sample can supply the missing end point)');
        console.log('PASS  slider-captcha(mobile): login/register/send-code gated by runCaptcha → one-shot captcha_ticket (query); native-image slider with 4 touch phases, original-pixel coords, reload on failure; time-bucketed trail + closing sample always lands on the submitted coord + finalizeTrail keeps every hop <= 60px + local pre-check mirrors the backend hard floor; 6 keys × 12 langs');
    }
    /* ---- text_replace 收尾替换（2026-12-08 根治「总结输出两遍」）----
       模型常见形态：先把总结当正文逐 token 流式吐完、再调 complete_task 提交同一段话
       （往往略有扩写）。内核在批末才知道 complete_task 到来，那时正文早已上屏——
       内核无法撤回已发出的帧，旧实现只能「判重」（逐字全等才跳过补发），扩写一个词
       就判不等，于是 正文 + summary = 两份。内核已改发 text_replace 帧整段替换，
       移动端本函数负责「就地把收尾正文段换成权威版本」。
       这里真跑源码钉死语义，不锁字面量。 */
    {
        const raw = extractBlock('function replaceFinalText(');
        // 去 TS 注解 → 可执行 JS（与 loadSortInWorkspace 同款手法）
        const js = raw
            .replace(/function replaceFinalText\([\s\S]*?\)\s*:\s*boolean\s*\{/, 'function replaceFinalText(conv, msg, state, text) {')
            .replace(/:\s*ChatBlock\[\]/g, '')
            .replace(/:\s*ChatBlock\s*\|\s*null/g, '')
            .replace(/:\s*ChatBlock/g, '')
            .replace(/:\s*TurnState/g, '')
            .replace(/:\s*Conversation/g, '')
            .replace(/:\s*ChatMessage/g, '')
            .replace(/:\s*string/g, '')
            .replace(/:\s*number/g, '')
            .replace(/:\s*boolean/g, '');
        /* 依赖桩：flushTextBuf / hasVisibleContent / previewOf / blockOf 同口径 */
        const hasVisibleContent = (body) => String(body || '').trim().length > 0;
        const previewOf = (s) => String(s || '').slice(0, 40);
        const flushTextBuf = () => {};
        /* 【2026-12-08 code review P1】源码新增 isChangesBlock 依赖（尾部钉底的变更卡必须跳过）。
           桩必须与源码同语义：args === 'fileChanges' || changes.length > 0。 */
        const isChangesBlock = (item) => item.args === 'fileChanges' || (Array.isArray(item.changes) && item.changes.length > 0);
        // eslint-disable-next-line no-new-func
        const replaceFinalText = new Function(
            'flushTextBuf', 'hasVisibleContent', 'previewOf', 'isChangesBlock',
            js + '; return replaceFinalText;'
        )(flushTextBuf, hasVisibleContent, previewOf, isChangesBlock);

        const mkBlock = (kind, body) => ({ kind, body, preview: '', status: 'done', id: kind + ':' + Math.random().toString(36).slice(2, 7) });
        const mkChangesBlock = () => Object.assign(mkBlock('notice', '+3 -1'), { args: 'fileChanges', changes: [{ path: 'a.txt' }] });
        const mkMsg = (blocks) => ({ blocks });
        const mkState = () => ({ textKey: '', texts: 0 });
        const mkConv = () => ({ id: 'c1', updatedAt: 0 });

        // ① 命中收尾正文段 → 就地替换，过程正文原样保留（不产生第二份）
        {
            const proc = mkBlock('text', '先看这个文件。');
            const fin = mkBlock('text', '## 完成\n改动已落地。');
            const msg = mkMsg([proc, mkBlock('tool', 'read'), fin]);
            const state = mkState(); state.texts = 2;
            const conv = mkConv();
            assert.equal(replaceFinalText(conv, msg, state, '## 完成\n改动已落地，测试全绿。'), true,
                'must hit the trailing answer segment');
            assert.equal(fin.body, '## 完成\n改动已落地，测试全绿。', 'the trailing segment is replaced in place');
            assert.equal(proc.body, '先看这个文件。', 'process prose before the tool card must never be overwritten');
            assert.equal(msg.blocks.filter((b) => b.kind === 'text').length, 2,
                'replacement must not append a second answer block');
            assert.equal(state.textKey, fin.id, 'the replaced segment becomes the current text segment');
        }

        // ② 尾部是工具卡（本轮没有流式收尾正文）→ false，交调用方追加；过程正文不得被覆盖
        {
            const proc = mkBlock('text', '先看这个文件。');
            const msg = mkMsg([proc, mkBlock('tool', 'bash')]);
            const state = mkState(); state.texts = 1;
            const conv = mkConv();
            assert.equal(replaceFinalText(conv, msg, state, '权威总结。'), false,
                'a tool card at the tail means there is no streamed closing answer to replace');
            assert.equal(proc.body, '先看这个文件。',
                'process prose must not be swapped for the summary (would erase the process and move the answer before the card)');
        }

        // ③ 尾部是空段（正文指针推进留下的空壳）→ 跳过它继续往前
        {
            const fin = mkBlock('text', '## 完成');
            const empty = mkBlock('text', '');
            const msg = mkMsg([fin, empty]);
            const state = mkState(); state.texts = 1;
            const conv = mkConv();
            assert.equal(replaceFinalText(conv, msg, state, '权威总结。'), true,
                'an empty tail shell is not an answer segment; must keep scanning backwards');
            assert.equal(fin.body, '权威总结。', 'the replacement lands on the segment that has content');
            assert.equal(empty.body, '', 'the empty shell stays empty');
        }

        // ④ 空 summary → 不动作
        {
            const fin = mkBlock('text', '## 完成');
            const msg = mkMsg([fin]);
            const state = mkState(); state.texts = 1;
            const conv = mkConv();
            assert.equal(replaceFinalText(conv, msg, state, ''), false, 'empty summary must not trigger a replacement');
            assert.equal(fin.body, '## 完成', 'existing answer must not be cleared');
        }

        /* ⑤ 【2026-12-08 code review P1 回归锁】尾部钉着变更卡时必须跳过它继续往前找。
           变更卡被 sinkChangesBlocks 恒钉在 blocks 末尾，而它【不只】在 done 之后到达
           （applyFileChanges 自己的注释：被动快照常在思考/工具之间到达）。于是
           「本轮中途来了变更卡 → 流式吐完总结 → complete_task」这种真实形态下，尾部是
           notice 块 —— 旧实现 break → 返回 false → 调用方追加 = 正文 + summary 两份。 */
        {
            const proc = mkBlock('text', '先看这个文件。');
            const fin = mkBlock('text', '## 完成\n改动已落地。');
            const card = mkChangesBlock();
            const msg = mkMsg([proc, mkBlock('tool', 'read'), fin, card]);
            const state = mkState(); state.texts = 2;
            const conv = mkConv();
            assert.equal(replaceFinalText(conv, msg, state, '权威总结。'), true,
                'a pinned changes card at the tail is a run-level snapshot, not this turn\'s last output — must be skipped');
            assert.equal(fin.body, '权威总结。', 'the replacement lands on the real trailing answer segment');
            assert.equal(proc.body, '先看这个文件。', 'process prose untouched');
            assert.equal(card.args, 'fileChanges', 'the changes card itself must not be touched');
            assert.equal(msg.blocks.filter((b) => b.kind === 'text').length, 2, 'no second answer block appended');
        }
        /* ⑤-b 变更卡之外没有可替换的收尾正文（过程正文 + 工具卡 + 变更卡）→ 仍然 false，
           绝不把工具卡之前的过程正文换成总结。 */
        {
            const proc = mkBlock('text', '先看这个文件。');
            const msg = mkMsg([proc, mkBlock('tool', 'bash'), mkChangesBlock()]);
            const state = mkState(); state.texts = 1;
            const conv = mkConv();
            assert.equal(replaceFinalText(conv, msg, state, '权威总结。'), false,
                'skipping the card must not make a process segment look like a closing answer');
            assert.equal(proc.body, '先看这个文件。', 'process prose must never be swapped for the summary');
        }

        /* ⑤ 帧分支接线：text_replace 必须走 replaceFinalText，且未命中时退回 appendFinalText
           （模型没流式正文就提交时不能丢交付）；known 名单必须含 text_replace，否则每轮告警。 */
        assert.ok(/if \(kind === 'text_replace'\) \{[\s\S]{0,900}?replaceFinalText\(conv, msg, state, text\)[\s\S]{0,300}?appendFinalText\(conv, msg, state, text\)/.test(SRC),
            'the text_replace branch must try replaceFinalText and fall back to appendFinalText');
        assert.ok(/const known: string\[\] = \[[^\]]*'text_replace'/.test(SRC),
            "text_replace must be in the known-frame list or every turn logs an unknown-frame warning");

        console.log('PASS  text-replace-final-answer(mobile): complete_task wrap-up replaces the trailing answer segment in place (process prose + tool cards untouched, no second copy); tool-card tail falls back to append; empty tail shells skipped; wired branch + known list');
    }

    /* ---------------- 41) 侧栏/内容区：分批异步加载 + 三处骨架屏（2026-12-08） ----------------
     * 用户报障：「侧栏消息加载是一个接口统一加载的，消息一多接口性能肯定很差」+「刚进去加载历史
     * 消息没有加载动画，空白显示半天才出来」。
     * 修复链必须整体存活，任何一环被改回去，症状原样复发：
     *   内核 sessions 支持 limit/offset（且无参仍全量，桌面端不受影响）
     *   → 移动端 refreshConversations 只拉「工作空间清单 + 全局首页 + 已展开工作区的窗口」
     *   → 未展开的工作空间零请求；展开才按页拉；翻页续拉
     *   → 侧栏对话区/工作区清单/工作区子列表三处骨架屏，聊天内容区历史骨架屏。 */
    {
        const root41 = path.join(__dirname, '..', '..');
        const hook41 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const drawer41 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-conv-drawer', 'app-conv-drawer.uvue'), 'utf8');
        const chat41 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        const server41 = fs.readFileSync(path.join(root41, 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        const session41 = fs.readFileSync(path.join(root41, 'gourd-work', 'core', 'src', 'session', 'mod.rs'), 'utf8');

        /* ① 内核：分页参数是 opt-in（无参 = 全量）。桌面端与旧移动端都不传 limit，
           一旦改成「必须传 limit」或把全量分支删掉，桌面侧栏会直接空掉。 */
        assert.ok(/struct SessionsQuery \{[\s\S]{0,400}?limit: Option<usize>[\s\S]{0,200}?offset: Option<usize>/.test(server41),
            'kernel SessionsQuery must accept optional limit/offset');
        assert.ok(/Some\(limit\) => \{[\s\S]{0,1200}?list_sessions_paged\(/.test(server41),
            'kernel must route paged requests through list_sessions_paged');
        assert.ok(/None => \{[\s\S]{0,2400}?list_sessions_in\(&dir\)/.test(server41),
            'kernel must keep the un-paged full listing branch (desktop calls sessions without limit)');
        assert.ok(/None => \{[\s\S]{0,2400}?\(items, None, None\)/.test(server41),
            'the un-paged branch must report no paging fields, so desktop reads `data` alone as before');
        assert.ok(/body\["total"\] = serde_json::json!\(total\);\s*body\["hasMore"\] = serde_json::json!\(has_more\.unwrap_or\(false\)\);/.test(server41),
            'kernel must report total/hasMore so the client can size its load-more affordance');
        /* 分页必须先过滤再切窗：全局区要剔除绑定项目的会话，若先切窗再过滤，
           页面会变短且 hasMore 撒谎。 */
        assert.ok(/list_sessions_paged\([\s\S]{0,300}?bound_root\(id\)\.is_none\(\)/.test(server41),
            'paged global listing must filter project-bound sessions BEFORE the window is cut');
        /* 排序必须有 id 兜底：read_dir 顺序随机，同毫秒的两条若顺序不定，翻页会出现重复或漏行。 */
        assert.ok(/entries\.sort_by\(\|a, b\| b\.2\.cmp\(&a\.2\)\.then_with\(\|\| a\.0\.cmp\(&b\.0\)\)\)/.test(session41),
            'paged listing must sort by (last_activity desc, id asc) so pages never duplicate or drop a row');
        assert.ok(/pub struct SessionPage \{[\s\S]{0,200}?pub has_more: bool/.test(session41),
            'SessionPage must expose has_more');
        for (const t41 of ['paging_walks_every_session_exactly_once', 'paged_total_counts_filtered_candidates_and_window_is_full',
            'paged_offset_past_the_end_is_empty_and_terminal', 'paged_listing_of_a_missing_dir_is_empty_not_an_error',
            'paged_listing_still_skips_empty_shells']) {
            assert.ok(session41.includes('fn ' + t41 + '()'), 'kernel paging test must survive: ' + t41);
        }

        /* ② 移动端 refresh：禁止回到「每个 root 都拉」。roots 只能是全局 + 已展开的工作区。 */
        const refresh41 = hook41.slice(hook41.indexOf('export async function refreshConversations(): Promise<void> {'),
            hook41.indexOf('/* ---------------- 工作区会话按页加载'));
        assert.ok(/const roots: string\[\] = \[''\]\s*projects\.value\.forEach\(\(item\): void => \{\s*if \(wsCursorOf\(item\.root\)\.loaded\) roots\.push\(item\.root\)/.test(refresh41),
            'refreshConversations must only fetch the global area plus workspaces the user already expanded');
        assert.ok(!/projects\.value\.forEach\(\(item\): void => \{\s*roots\.push\(item\.root\)/.test(refresh41),
            'refreshConversations must NOT fetch every workspace root up front (that is the perf regression this fix removed)');
        assert.ok(/'root=' \+ encodeURIComponent\(root\) \+ '&limit=' \+ limit\.toString\(\) \+ '&offset=0'/.test(refresh41),
            'refreshConversations must request a paged window, not the full list');
        /* 刷新已展开的工作区要按「当前窗口宽度」重拉，否则翻过页的行会在一次刷新后整段消失。
           实现已把宽度计算抽成 wsWindowSize(cursor)（refresh 与展开/翻页共用同一口径），
           锁两条：①fetchRoot 必须用该 helper 算 limit；②helper 本体必须是
           Math.max(WS_PAGE_SIZE, cursor.offset)。 */
        assert.ok(/const limit: number = wsWindowSize\(cursor\)/.test(refresh41),
            'refreshing an expanded workspace must re-fetch its current window width via wsWindowSize(cursor) (not just the first page)');
        assert.ok(/function wsWindowSize\(cursor: WsCursor\): number \{\s*return Math\.max\(WS_PAGE_SIZE, cursor\.offset\)\s*\}/.test(hook41),
            'wsWindowSize must return Math.max(WS_PAGE_SIZE, cursor.offset) — a refreshed window narrower than the loaded pages would drop earlier rows');
        /* 游标推进按请求宽度而非返回行数：内核会丢窗口内的空壳会话。
           实现已抽成 applyPage(cursor, offset, limit, items, body)：翻页游标
           offset+limit；refresh 归并里窗口只增不减（翻页先落地时不得收窄）。 */
        assert.ok(/cursor\.offset = paged \? offset \+ limit : 0/.test(hook41),
            'paging cursor must advance by the requested window (offset + limit), not by returned rows (shells are dropped inside the window)');
        assert.ok(/cursor\.offset = Math\.max\(cursor\.offset, result\.page\)/.test(refresh41),
            'refresh must never narrow an already-wider window (a page landing mid-refresh must not be clamped back)');
        assert.ok(/if \(append && !cursor\.hasMore\) return/.test(hook41), 'load-more must stop at the end of the list');
        assert.ok(/if \(inflight != null\) return/.test(hook41), 'a second tap on a loading workspace must not fire a duplicate request');

        /* ②-b 【code review P1】老内核（忽略 limit/offset、不回 total/hasMore）不得常驻
           「加载更多」空转：旧兜底「返回满页就当还有」会让按钮永远在、每点一次全量重拉。 */
        assert.ok(/const paged: boolean = typeof moreRaw === 'boolean' \|\| typeof totalRaw === 'number'/.test(hook41),
            'pagination must be detected from the kernel response (no total/hasMore = legacy kernel = no paging)');
        assert.ok(!/items\.length >= limit/.test(hook41) && !/items\.length >= WS_PAGE_SIZE/.test(hook41),
            'the "full page means there is more" fallback must be gone — it made load-more spin forever against a legacy kernel');

        /* ②-c 【code review P1】refresh 与翻页并发：翻出来的更早行不得被「服务端没回 = 没了」清掉。
           deepIds 登记翻页得到的行，refresh 归并据此保留。 */
        assert.ok(/deepIds\.add\(item\.id\)/.test(hook41) && /return deepIds\.has\(item\.id\)/.test(refresh41),
            'rows fetched by paging live outside the refresh window and must survive a concurrent refresh (deepIds)');
        assert.ok(/wsPending\.set\(root, isAppend\)/.test(hook41) && /flushWsPending\(\)/.test(refresh41),
            'a load-more tapped while a refresh is in flight must be queued and flushed, not silently dropped');
        assert.ok(/if \(wsEpochOf\(root\) !== epoch\) return/.test(hook41),
            'a page whose cursor was rewritten by a concurrent refresh must be discarded, not merged into a narrower window');

        /* ③ 展开才加载：侧栏 toggleWs 必须触发首屏拉取，且已拉过的不重复拉。 */
        assert.ok(/if \(!workspaceLoaded\(root\)\) loadWorkspaceSessions\(root\)/.test(drawer41),
            'expanding a workspace must trigger its first page (and only when not loaded yet)');
        assert.ok(/onLoadMoreWs[\s\S]{0,80}?loadWorkspaceSessions\(root, true\)/.test(drawer41),
            'the load-more affordance must append the next page');
        assert.ok(/v-if="workspaceFirstLoading\(ws\.root\)"[\s\S]{0,400}?app-drawer__sk-row--sub/.test(drawer41),
            'the workspace sub-list must show skeleton rows while its first page is loading');
        /* 【code review P1】全局对话区也必须能翻页：refresh 只拉首窗，第 21 条起若没有入口
           就在移动端永久不可见（上一版是功能回退）。 */
        assert.ok(/const globalFabVisible: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{[\s\S]{0,260}?globalHasMore\(\)/.test(drawer41),
            'the global area must expose a load-more affordance gated on globalHasMore() (rows past the first window must be reachable)');
        assert.ok(/v-if="globalFabVisible" class="app-drawer__fab" @click="onGlobalFab"/.test(drawer41),
            'the global conversation area must render the floating load-more chip');
        assert.ok(/onGlobalFab[\s\S]{0,200}?loadWorkspaceSessions\('', true\)/.test(drawer41),
            'tapping the global load-more chip must fetch the next page of the global area');
        /* 「加载更多」是悬浮图标钮（桌面端 2026-12 拍板：不要占一整行的文字按钮）。 */
        assert.ok(/&__fab \{[\s\S]{0,200}?position: absolute;[\s\S]{0,120}?bottom: 4px;/.test(drawer41),
            'the load-more chip must float at the bottom of its list (absolute), not occupy a row');
        assert.ok(!/app-drawer__more-text/.test(drawer41) || !/v-if="workspaceHasMore\(ws\.root\)" class="app-drawer__more"/.test(drawer41),
            'load-more must not regress to a full-width text row');
        /* 【code review P2】工作区拉取失败要有可重试的失败态，而不是一片空白。 */
        assert.ok(/workspaceFailed\(ws\.root\)[\s\S]{0,300}?onRetryWs\(ws\.root\)/.test(drawer41),
            'a failed workspace load must render a tappable retry row (it used to be blank)');
        /* 【code review P0】首屏骨架必须真的出现：旧判据带 remoteHint.length === 0，而
           remoteHint 在列表为空时恒返回引导文案 —— 冷启动恰好「列表空 + loading」，条件永假，
           侧栏两处骨架在最主要的那一次加载里一次都不会出现。 */
        assert.ok(/const tasksLoading: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{\s*(?:\/\/[^\n]*\n\s*)*return devices\.deviceOnline\.value && listLoading\.value && !listSettled\.value && defaultConversations\.value\.length === 0/.test(drawer41),
            'the conversation skeleton must be gated on online + listLoading + never-settled (offline must show its hint, not spin forever)');
        assert.ok(/const spacesLoading: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{\s*return devices\.deviceOnline\.value && listLoading\.value && !listSettled\.value && projectWorkspaces\.value\.length === 0/.test(drawer41),
            'the workspace-list skeleton must be gated on online + listLoading + never-settled');
        assert.ok(!/listLoading\.value && defaultConversations\.value\.length === 0 && remoteHint/.test(drawer41),
            'the remoteHint gate must be gone (it is always truthy on an empty list)');
        assert.ok(/v-if="remoteHint\.length > 0 && !firstLoading"/.test(drawer41),
            'the guide hint must be suppressed while the first-load skeleton is showing');
        /* 【code review P2】骨架是「正在第一次拉」的语义：已响应过之后不得每次刷新闪骨架。 */
        assert.ok(/const listSettled: Ref<boolean> = ref<boolean>\(false\)/.test(hook41) && /listSettled\.value = true/.test(refresh41),
            'listSettled must flip after the first response so an empty area does not flash skeletons on every refresh');
        assert.ok(/listSettled\.value = false/.test(hook41), 'device switch must reset listSettled so the new device shows a first-load skeleton');
        assert.ok(/v-if="tasksLoading"[\s\S]{0,400}?app-drawer__sk-row/.test(drawer41), 'the conversation area must render skeleton rows while loading');
        assert.ok(/v-if="spacesLoading"[\s\S]{0,400}?app-drawer__sk-row--ws/.test(drawer41), 'the workspace list must render skeleton rows while loading');
        /* 骨架底色必须是主题 token：写死色值在暗色模式下会变成一块亮斑。 */
        assert.ok(!/#(?:[0-9a-fA-F]{3,8})\b/.test(drawer41.slice(drawer41.indexOf('&__skeleton'), drawer41.indexOf('@keyframes drawer-skeleton-breathe'))),
            'drawer skeleton styles must use theme tokens, not hard-coded colors');
        assert.ok(/animation-name: drawer-skeleton-breathe/.test(drawer41) && /@keyframes drawer-skeleton-breathe/.test(drawer41),
            'drawer skeleton must animate (opacity breathing)');

        /* ④ 聊天内容区：历史骨架必须盖过占位气泡。
           真因：loadMessagesInner 会先铺一条 AI 占位气泡，「消息为空」永远为假，
           所以按 messages.length 出骨架永远不会触发——这正是「空白半天」的成因。 */
        assert.ok(/v-if="historyLoading"[\s\S]{0,600}?app-chat__sk-row/.test(chat41),
            'the chat body must render a history skeleton while history is loading');
        assert.ok(/v-else-if="messages\.length > 0"/.test(chat41),
            'the message list must be v-else-if so the skeleton and the list are never both visible');
        assert.ok(/markHistoryLoading\(id\)/.test(hook41) && /unmarkHistoryLoading\(id\)/.test(hook41),
            'history loading must be tracked per session');
        assert.ok(/const historyLoadingOf: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{\s*return isHistoryLoading\(activeConvId\.value\)/.test(hook41),
            'historyLoading must be derived from the active session id (not from message length)');
        /* 【code review P2】重试期间旧任务收尾不得清掉新任务刚置上的骨架。 */
        assert.ok(/if \(loadingMessages\.get\(id\) === task\) \{\s*loadingMessages\.delete\(id\)\s*unmarkHistoryLoading\(id\)/.test(hook41),
            'releasing a history task must only clear the flag when it still owns the slot (retry deletes then re-requests)');
        assert.ok(/clearHistoryLoading\(\)/.test(hook41), 'device switch must drop stale history-loading flags');
        assert.ok(/clearWsCursors\(\)/.test(hook41), 'device switch must drop stale workspace paging cursors');
        assert.ok(/animation-name: chat-skeleton-breathe/.test(chat41) && /@keyframes chat-skeleton-breathe/.test(chat41),
            'chat skeleton must animate (opacity breathing)');
        assert.ok(!/#(?:[0-9a-fA-F]{3,8})\b/.test(chat41.slice(chat41.indexOf('&__skeleton'), chat41.indexOf('@keyframes chat-skeleton-breathe'))),
            'chat skeleton styles must use theme tokens, not hard-coded colors');

        /* ⑤ 新增文案必须在 12 份语言包里齐活。 */
        for (const f41 of ['zh-Hans.json', 'zh-Hant.json', 'en.json', 'ja.json', 'de.json', 'el.json', 'es.json', 'fr.json', 'pt.json', 'ro.json', 'ru.json', 'vi.json']) {
            const pack41 = fs.readFileSync(path.join(__dirname, '..', 'locale', f41), 'utf8');
            assert.ok(/"conv\.loadMore":\s*"[^"]+"/.test(pack41), 'conv.loadMore must exist in ' + f41);
            assert.ok(/"conv\.loadFailed":\s*"[^"]+"/.test(pack41), 'conv.loadFailed must exist in ' + f41);
        }

        console.log('PASS  paged-lazy-load(mobile+kernel): kernel sessions take limit/offset (un-paged stays full for desktop); refresh fetches only global + expanded workspaces; expand triggers first page, load-more appends (global area included); floating icon chip, not a row; skeletons fire on cold start and never re-flash; legacy kernel cannot spin load-more; concurrent refresh cannot wipe paged rows; failed workspace load is retryable; 12-lang copy');
    }
    /* ── 42. 切设备必须主动建链（否则链路永远起不来）── */
    {
        const dev42 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useDevices.ts'), 'utf8');
        const body42 = dev42.slice(dev42.indexOf('export function selectDevice'), dev42.indexOf('/** 后台通知设备离线'));
        assert.ok(/disconnect\(\)/.test(body42), 'selectDevice must disconnect the old link first');
        assert.ok(/setLinkTarget\(deviceId\)/.test(body42), 'selectDevice must sync the intent target');
        /* disconnect() 置 manualClose 并断链；只切状态不建链的话，
           新的中继连接要等用户下次发消息才被建立 —— 真机表现为
           「切设备后链路永远不恢复」。必须在这里主动 connect 一次。 */
        assert.ok(/connect\(deviceId\)/.test(body42),
            'selectDevice must actively connect the new device (otherwise the relay link never comes back until the next send)');
        assert.ok(/gworkSignedIn\(\)\.value/.test(body42), 'the active connect must be gated on signed-in state');
        assert.ok(/import \{[^}]*\bconnect\b[^}]*\} from '@\/utils\/gwork-link\.ts'/.test(dev42),
            'useDevices must import connect from gwork-link');
        console.log('PASS  device-switch-relink(mobile): selectDevice disconnects, syncs intent target and actively connects the new device so the relay link is ready right after the switch (not only on the next send)');
    }
    /* ── 43. 切设备列表/抽屉状态同步隔离，迟到响应不能复活上一台设备 ── */
    {
        const conv43 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const drawer43 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-conv-drawer', 'app-conv-drawer.uvue'), 'utf8');
        const run43 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useRunEnv.ts'), 'utf8');
        const refresh43 = conv43.slice(conv43.indexOf('export async function refreshConversations'), conv43.indexOf('/* ---------------- 工作区会话按页加载'));
        assert.ok(/watch\(devices\.activeDeviceId,[\s\S]*?\}, \{ flush: 'sync' \}\)/.test(conv43),
            'active device watch must synchronously reset the old list before the next render');
        assert.ok(/const deviceKey: string = devices\.activeDeviceId\.value/.test(refresh43)
            && /const isCurrent = \(\): boolean => gen === refreshGen && devices\.activeDeviceId\.value === deviceKey/.test(refresh43),
            'list refresh must bind both the source device and generation');
        assert.ok(refresh43.indexOf('if (!isCurrent()) return') < refresh43.indexOf('if (projectsOk) setProjectRoots'),
            'stale projects must be discarded before setProjectRoots can revive an old workspace');
        assert.ok(refresh43.lastIndexOf('if (!isCurrent()) return') > refresh43.lastIndexOf('const perRoot'),
            'session conversion and running-state writes must also be behind the device guard');
        const drawerWatch43 = drawer43.slice(drawer43.indexOf('watch(devices.activeDeviceId'), drawer43.indexOf('onUnmounted('));
        assert.ok(/openWs\.value = ''/.test(drawerWatch43) && /clearTimeout\(subTimer\)/.test(drawerWatch43)
            && /subReady\.value = true/.test(drawerWatch43) && /\{ flush: 'sync' \}/.test(drawerWatch43),
            'device switch must reset workspace expansion and cancel stale entrance-animation timers');
        assert.ok(/watch\(devices\.activeDeviceId,[\s\S]*?boundSession\.value = ''[\s\S]*?\}, \{ flush: 'sync' \}\)/.test(run43),
            'the chat body must synchronously unbind the previous device session');
        console.log('PASS  device-switch-list-isolation(mobile): sync clear + device/generation response guards + drawer expansion/animation reset + welcome-state binding reset');
    }
    /* ── 44. 后台/长跑运行中信息不再加载（2026-12-11 用户报障）三条链路活性防线 ──
     *  ① 链路层：看门狗判死 / 请求超时必须【拆链自愈】（只 close 半开连接不回调 onClose
     *     ⇒ 链路永久停在 ready-but-dead，后续请求全写进死 socket）；
     *  ② 回前台：必须主动复验链路 + 主动补帧（后台期间 JS 定时器被冻结，socket 死了
     *     也没有任何回调，会话层补帧原本只挂在链路 resumed 事件上）；
     *  ③ 会话层：补帧成功【不得】撤掉仍在运行会话的运行看门狗（旧实现 resumeRunning
     *     走 cancelResumeRetry 连看门狗一起撤且永不重武装 ⇒ 之后 live 帧一漏收就彻底失聪，
     *     正是「不切后台、跑久了也不加载，只有顶部计时在跳」的真因）。
     *  行为级证明在 build/sim-link-liveness.cjs（S1-S6）与 build/sim-mobile-runtime.cjs
     *  （S33/S33b/S34）；这里锁源码结构，防止有人把三条防线之一改回去。 */
    {
        const link44 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-link.ts'), 'utf8');
        const conv44 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const fg44 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'app-foreground.ts'), 'utf8');

        // ① 死链必须裁决
        assert.ok(/function dropDeadLink\(reason: string\): void \{/.test(link44), 'gwork-link must have a dropDeadLink() that tears the socket down and self-heals');
        /* 【2026-12-12 code review 修复】看门狗判据从「墙钟时间差」改成「连续零入站计数」。
         * 旧判据 `Date.now() - lastInboundAt > IDLE_DEAD_MS` 在后台冻结 JS 定时器时会把
         * 「后台时长」当成「静默时长」，回前台必然误杀健康链路。计数天然冻结安全。 */
        const link44Code = link44.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        assert.ok(/pingMisses \+= 1[\s\S]{0,400}?pingMisses > PING_MISS_LIMIT[\s\S]{0,300}?dropDeadLink\(/.test(link44),
            'the liveness watchdog must count consecutive missed heartbeats (wall-clock deltas misread background time as link silence) and route a dead link through dropDeadLink');
        assert.ok(!/Date\.now\(\) - lastInboundAt > IDLE_DEAD_MS/.test(link44Code),
            'the watchdog must NOT judge liveness by a wall-clock delta since the last inbound: a frozen background timer makes it equal the background duration and kills healthy links');
        assert.ok(!/Date\.now\(\) - lastInboundAt <= HEARTBEAT_MS/.test(link44Code) && /probeLinkThenJudge\(t\('link\.disconnected'\)\)/.test(link44),
            'reviveLink must probe actively; judging by time-since-last-inbound kills a healthy link for anyone who stayed in the background longer than one heartbeat');
        assert.ok(/inboundSeq \+= 1/.test(link44) && /pingMisses = 0/.test(link44),
            'every inbound must reset the miss counter and advance the inbound counter (the probe window compares counters, not millisecond timestamps)');
        /* 请求超时仍必须裁决链路，但【慢请求 ≠ 死链路】：同连接还有别的在途请求 ⇒ 链路是通的，
         * 只 reject 这一个，绝不拆链（否则会连带 reject 正常在途请求并触发离线提示闪动）。 */
        assert.ok(/if \(!hasOtherInflight\(owner\)\) probeLinkThenJudge\(/.test(link44),
            'a request timeout must adjudicate the link ONLY when no other request is in flight (a slow request is not a dead link)');
        assert.ok(/function hasOtherInflight\(owner: UniSocketTask\): boolean \{/.test(link44),
            'the timeout path needs an in-flight check so a slow kernel response cannot tear down a healthy link');
        /* 探活必须是事件驱动的窗口，绝不能靠时间差 */
        assert.ok(/function probeLinkThenJudge\(reason: string, onAlive\?: \(\) => void\): void \{[\s\S]{0,900}?inboundSeq > watermark[\s\S]{0,400}?dropDeadLink\(reason\)/.test(link44),
            'the probe must send a ping and judge by whether ANY inbound arrived during the window (counter-based), tearing down only on zero inbound');
        assert.ok(/if \(gen !== reviveGen \|\| socket !== target\) return/.test(link44),
            'a probe window must be invalidated if the connection changed hands (it must never tear down the NEW connection)');
        assert.ok(/export function reviveLink\(\): void \{/.test(link44), 'gwork-link must export reviveLink() for the foreground re-check');
        // ② 回前台
        assert.ok(/export function onAppForeground\(handler: \(\) => void\)/.test(fg44) && /foregroundHandlers\.forEach\(/.test(fg44),
            'app-foreground must offer a zero-dependency foreground subscription that fires on the background→foreground transition');
        assert.ok(/if \(next && !was\) \{/.test(fg44), 'the subscription must only fire on background→foreground (cold-start onAppShow must not re-run it)');
        assert.ok(/onAppForeground\(\(\): void => \{[\s\S]{0,400}?reviveLink\(\)[\s\S]{0,400}?resumeRunning\(\)/.test(conv44),
            'useConversations must, on foreground, both revive the link and catch up running sessions (catch-up must not depend on a link-resumed event)');
        assert.ok(/onAppForeground\(\(\): void => \{[\s\S]{0,600}?armRunWatchdog\(id\)[\s\S]{0,600}?armIdleProbe\(\)/.test(conv44),
            'useConversations must re-arm the run watchdogs and the idle probe on foreground (frozen timers may be dropped by the OS)');
        // ③ 补帧成功不得撤看门狗
        assert.ok(/function clearResumeRetryOnly\(id: string\): void \{/.test(conv44) && /function afterCatchUpOk\(id: string\): void \{/.test(conv44),
            'catch-up success must have its own settlement that leaves the run watchdog alone');
        assert.ok(/function afterCatchUpOk\(id: string\): void \{[\s\S]{0,300}?clearResumeRetryOnly\(id\)[\s\S]{0,300}?armRunWatchdog\(id\)/.test(conv44),
            'afterCatchUpOk must clear the retry backoff AND guarantee the run watchdog is armed while the session is still running');
        const resumeBody44 = conv44.slice(conv44.indexOf('function resumeRunning(): void {'), conv44.indexOf('/* ---------------- 运行态看门狗'));
        assert.ok(/if \(ok\) afterCatchUpOk\(id\)/.test(resumeBody44),
            'resumeRunning must settle a successful catch-up via afterCatchUpOk');
        assert.ok(!/cancelResumeRetry\(id\)/.test(resumeBody44),
            'resumeRunning must NOT call cancelResumeRetry: it tears the run watchdog down and never re-arms it, so any later live-frame loss is terminal');
        const retryBody44 = conv44.slice(conv44.indexOf('function scheduleResumeRetry(id: string): void {'), conv44.indexOf('function resumeRunning(): void {'));
        assert.ok(/if \(ok\) \{[\s\S]{0,200}?afterCatchUpOk\(id\)/.test(retryBody44) && !/cancelResumeRetry\(id\)/.test(retryBody44),
            'the backoff-retry success path must also keep the run watchdog armed');

        console.log('PASS  long-run-liveness(mobile): dead links are adjudicated (watchdog + request timeout → dropDeadLink), foreground re-checks the link and catches up, and a successful catch-up never disarms the run watchdog of a still-running session');
    }
    /* ── 43. 模型弹层：渠道分组必须与桌面同口径（按渠道归并，不按相邻分段），
     *     且渠道商 / 模型两级的图标与层级必须可区分、模型行够大好点 ── */
    {
        const sheet43 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-model-sheet', 'app-model-sheet.uvue'), 'utf8');
        const tpl43 = sheet43.slice(0, sheet43.indexOf('</template>'));

        /* UTS → 可执行 JS：用 typescript.transpileModule 真实转译（只去类型，逻辑一字不改），
         * 不用正则剥类型——正则漏一个注解整段就 eval 不出来，等于把哨兵变成摆设。 */
        const ts43 = require('typescript');
        const transpile43 = (needle) => {
            const block = extractBlockFrom(sheet43, needle);
            const out = ts43.transpileModule(block, {
                compilerOptions: { target: ts43.ScriptTarget.ES2020 }
            }).outputText;
            assert.ok(out.length > 0 && !/:\s*(?:string|number|boolean)\b/.test(out.split('\n')[0]),
                'transpiling ' + needle + ' produced no usable JS — check the extracted block');
            return out;
        };
        const computed43 = (fn) => ({ value: fn() });
        const providerIdOf = new Function(transpile43('function providerIdOf(') + '\nreturn providerIdOf;')();
        const findCurrentEntry = new Function(transpile43('function findCurrentEntry(') + '\nreturn findCurrentEntry;')();
        const allGroupsOf = new Function('computed', 'modelList', 'providerIdOf', 'providerNameOf', 'collapsedGroups', 'currentModel', 'findCurrentEntry',
            transpile43('const allGroups') + '\nreturn allGroups;');
        const visibleGroupsOf = new Function('computed', 'allGroups', 'search',
            transpile43('const visibleGroups') + '\nreturn visibleGroups;');
        const emptyTextOf = new Function('computed', 'search', 't',
            transpile43('const emptyText') + '\nreturn emptyText;');

        const mk43 = (provider, model, providerId) => ({
            name: provider + '-' + model, model, desc: '', provider,
            providerId: providerId == null ? '' : providerId, standard: '', thinkingLevels: [], hasThinkingLevels: false
        });
        const run43 = (models, opts) => {
            const o = opts || {};
            const names = {};
            models.forEach((m) => { if (m.provider && !names[providerIdOf(m)]) names[providerIdOf(m)] = m.provider; });
            const allGroups = allGroupsOf(computed43, { value: models }, providerIdOf,
                (id) => (id === '__other__' ? '其他' : (names[id] || id)),
                { value: o.collapsed || {} }, { value: o.current || '' }, findCurrentEntry);
            const visibleGroups = visibleGroupsOf(computed43, { value: allGroups.value }, { value: o.query || '' });
            return { groups: allGroups.value, visible: visibleGroups.value };
        };

        /* a) 同渠道被其它渠道隔开 → 只出一个标题、计数合并、组内保持接口顺序（桌面 toSegments 同款） */
        const r43a = run43([mk43('Aionly', 'm1'), mk43('Aionly', 'm2'), mk43('Gourd', 'g1'),
            mk43('Aionly', 'm3'), mk43('Aionly', 'm4'), mk43('Aionly', 'm5'), mk43('Aionly', 'm6')]);
        assert.deepEqual(r43a.groups.map((g) => [g.name, g.count]), [['Aionly', 6], ['Gourd', 1]],
            'the same provider split by another provider must merge into ONE group with the total count (PC parity)');
        assert.deepEqual(r43a.groups[0].models.map((m) => m.model), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
            'merged group must keep the interface order');
        assert.equal(new Set(r43a.groups.map((g) => g.key)).size, r43a.groups.length,
            'group keys must be unique (key === provider id)');

        /* b) 组的位置 = 渠道首次出现处 */
        const r43b = run43([mk43('A', 'a1'), mk43('B', 'b1'), mk43('C', 'c1'), mk43('A', 'a2'), mk43('B', 'b2')]);
        assert.deepEqual(r43b.groups.map((g) => [g.name, g.count]), [['A', 2], ['B', 2], ['C', 1]]);

        /* c) providerId 优先：同 id 不同展示名归一组（标题取首次出现），同展示名不同 id 必须是两组 */
        const r43c = run43([mk43('OldName', 'x1', '7'), mk43('Other', 'y1', '9'), mk43('NewName', 'x2', '7')]);
        assert.deepEqual(r43c.groups.map((g) => [g.name, g.count]), [['OldName', 2], ['Other', 1]]);
        const r43c2 = run43([mk43('Same', 'p1', '1'), mk43('Same', 'p2', '2')]);
        assert.equal(r43c2.groups.length, 2, 'same display name with different providerId must stay two groups');

        /* d) 空 provider 归「其他」 */
        const r43d = run43([mk43('', 'z1'), mk43('', 'z2')]);
        assert.deepEqual(r43d.groups.map((g) => [g.name, g.count]), [['其他', 2]]);

        /* e) 折叠默认策略：≥3 家渠道时只展开当前模型所在渠道；用户记忆值优先 */
        const three43 = [mk43('A', 'a1'), mk43('B', 'b1'), mk43('C', 'c1')];
        const r43e = run43(three43, { current: 'B-b1' });
        assert.deepEqual(r43e.groups.map((g) => g.collapsed), [true, false, true],
            'with >=3 providers only the group holding the current model stays expanded');
        const r43e2 = run43(three43.slice(0, 2), { current: 'A-a1' });
        assert.deepEqual(r43e2.groups.map((g) => g.collapsed), [false, false],
            'with <3 providers everything stays expanded');
        const r43e3 = run43(three43, { current: 'B-b1', collapsed: { A: false, B: true } });
        assert.deepEqual(r43e3.groups.map((g) => g.collapsed), [false, true, true],
            'an explicit user toggle must win over the default policy');

        /* f) 搜索：同渠道不拆组、命中组一律展开 */
        const r43f = run43([mk43('Aionly', 'old-1'), mk43('Aionly', 'old-2'), mk43('Gourd', 'g-1'),
            mk43('Aionly', 'new-1'), mk43('Aionly', 'new-2')], { current: 'Gourd-g-1', query: 'new-' });
        assert.deepEqual(r43f.visible.map((g) => [g.name, g.count, g.collapsed]), [['Aionly', 2, false]],
            'searching must not split a provider into two groups and must expand every hit group');
        const r43g = run43([mk43('Aionly', 'm1'), mk43('Gourd', 'g1')], { query: 'aionly' });
        assert.deepEqual(r43g.visible.map((g) => [g.name, g.count]), [['Aionly', 1]],
            'a provider-name hit must keep the whole group');
        /* 命中组「必须展开」只能用 ≥3 家渠道的用例锁：2 家时默认策略本就全展开，
         * 即使搜索不再强制展开也测不出来（变异测试实测漏抓）。 */
        const r43h = run43([mk43('A', 'a1'), mk43('B', 'b1'), mk43('C', 'c1')], { current: 'B-b1', query: 'a1' });
        assert.deepEqual(r43h.visible.map((g) => [g.name, g.collapsed]), [['A', false]],
            'a hit group must be expanded during search even though the default policy would collapse it');
        assert.equal(r43h.groups.find((g) => g.name === 'A').collapsed, true,
            'the underlying group must still be collapsed (search must not overwrite the persisted state)');

        /* g) UI 层级：渠道商用实底徽标图标，模型行不再挂同款图标；行高/字号够大可点 */
        assert.ok(!/<rice-icon name="app"/.test(tpl43),
            'the ambiguous "app" icon must be gone — provider headers and model rows used the same glyph');
        const badge43 = /class="app-model__group-badge"[\s\S]{0,600}?name="app-fill"\s+size="15px"\s+color="([^"]+)"/.exec(tpl43);
        assert.ok(badge43 != null,
            'the provider header must own a filled badge icon (provider vs model must be distinguishable at a glance)');
        /* 【code review P0】徽标图标压在 --color-primary 实底上：主色随主题反转
           （亮 #18181b / 暗 #e4e4e7），而 --color-on-solid 恒为 #fff —— 暗色下白图标压近白底，
           对比度 1.16:1 等于看不见。必须用 --color-text-inverse。 */
        assert.equal(badge43[1], 'var(--color-text-inverse)',
            'the badge glyph sits on a --color-primary fill, so it must use text-inverse (on-solid is always #fff → invisible in dark mode)');
        assert.ok(/&__group-badge \{[\s\S]{0,300}?background-color:\s*var\(--color-primary\)/.test(sheet43),
            'the badge fill is --color-primary — the contrast rule above depends on it');
        assert.ok(/class="app-model__row-texts"[\s\S]{0,400}?app-model__row-name/.test(tpl43),
            'model rows must render name (+desc) as text only, no provider-like icon');
        assert.ok(/:tall="view === 'list'"/.test(tpl43), 'the model list must use the taller sheet so more rows are reachable');
        const rowBlock43 = sheet43.match(/&__row \{[\s\S]*?\n\t\t\}/);
        assert.ok(rowBlock43 != null && /min-height:\s*(?:4[89]|5\d)px/.test(rowBlock43[0]),
            'a model row must be at least 48px tall (touch target)');
        /* 【code review P1】模型行边框必须是 --color-border：--color-border-light 在亮色下与
           --color-bg-card 同为 #f4f4f5、暗色下同为 #27272a，边框与卡片底同色 = 1px 白画。 */
        const rowDecl43 = /&__row \{([\s\S]*?)\n\t\t\}/.exec(sheet43)[1].replace(/\/\*[\s\S]*?\*\//g, '');
        assert.ok(/border-color:\s*var\(--color-border\)/.test(rowDecl43),
            'the model row border must use --color-border (border-light == bg-card in both themes, so the outline is invisible)');
        assert.ok(!/border-color:\s*var\(--color-border-light\)/.test(rowDecl43),
            'the model row border must not fall back to --color-border-light');
        /* 【code review P1】列表 key 必须是 item.name（settings.models 的 key，全局唯一）：
           用裸 model id 时，两个渠道卖同一个模型会造成 key 重复、列表复用错节点。 */
        assert.ok(/v-for="item in group\.models"\s+:key="item\.name"/.test(tpl43),
            'model rows must be keyed by item.name (the bare model id is not unique across providers)');
        /* 字号断言必须锚定在【&__row-name 自己的块内】：跨块 [\s\S]*? 会一路匹配到别处的 14px，
         * 把 13.5px 的回退漏过去（变异测试实测漏抓）。 */
        const rowName43 = /&__row-name \{([^}]*)\}/.exec(sheet43);
        assert.ok(rowName43 != null, 'the model row name style block must exist');
        const rowNameSize43 = /font-size:\s*(\d+(?:\.\d+)?)px/.exec(rowName43[1]);
        assert.ok(rowNameSize43 != null && parseFloat(rowNameSize43[1]) >= 14,
            'model names must be rendered at >=14px (the old 13.5px was too small to pick from)');
        const groupName43 = /&__group-name \{([^}]*)\}/.exec(sheet43);
        assert.ok(groupName43 != null && /font-weight:\s*700/.test(groupName43[1]) && /&__group-badge \{/.test(sheet43),
            'provider headers must stay visually heavier than model rows (bold title + filled badge)');
        const headBlock43 = /&__group-head \{([^}]*)\}/.exec(sheet43);
        assert.ok(headBlock43 != null && /min-height:\s*(?:4[4-9]|5\d)px/.test(headBlock43[1]),
            'the provider header must also be a full-size touch target (tap to expand/collapse)');

        /* h) 【code review P1】选中态唯一：name 精确命中优先，全清单无 name 命中才退回裸 model。
              改前「name 或 model 任一命中都算选中」，A 渠道的 name="A-gpt-4o" 与 B 渠道的
              裸 model="gpt-4o" 会同时打勾，当前渠道也按先命中的那条算。 */
        const dup43 = [
            { name: 'A-gpt-4o', model: 'gpt-4o', desc: '', provider: 'A', providerId: '1', standard: '', thinkingLevels: [], hasThinkingLevels: false },
            { name: 'B-gpt-4o', model: 'gpt-4o', desc: '', provider: 'B', providerId: '2', standard: '', thinkingLevels: [], hasThinkingLevels: false },
            { name: 'C-solo', model: 'solo', desc: '', provider: 'C', providerId: '3', standard: '', thinkingLevels: [], hasThinkingLevels: false }
        ];
        const entryByName43 = findCurrentEntry(dup43, 'B-gpt-4o');
        assert.equal(entryByName43.name, 'B-gpt-4o',
            'an exact name hit must win over a bare-model hit on a different provider (only one row may be checked)');
        const entryBare43 = findCurrentEntry(dup43, 'solo');
        assert.equal(entryBare43.name, 'C-solo', 'a bare model id must still resolve when no name matches');
        assert.equal(findCurrentEntry(dup43, 'nope'), undefined, 'an unknown current value must resolve to nothing');
        assert.equal(findCurrentEntry(dup43, ''), undefined, 'an empty current value must resolve to nothing');
        /* 当前渠道（默认展开哪一组）必须与打勾的行是同一个：name 命中 B 时展开的必须是 B 组。 */
        const r43i = run43(dup43, { current: 'B-gpt-4o' });
        assert.deepEqual(r43i.groups.map((g) => [g.name, g.collapsed]), [['A', true], ['B', false], ['C', true]],
            'the auto-expanded group must be the one holding the name-matched current model');
        /* 打勾判定本身（模板用的是 isCurrent）也必须唯一：早前它是 name||model 双命中，
           上面 findCurrentEntry 的用例锁不住它——必须直接跑 isCurrent。
           isCurrent 读的是 currentEntry.value，所以这里要包成 ref 再传。 */
        const currentEntryOf = new Function('computed', 'modelList', 'currentModel', 'findCurrentEntry',
            transpile43('const currentEntry') + '\nreturn currentEntry;');
        const isCurrent43 = new Function('currentEntry', transpile43('function isCurrent(') + '\nreturn isCurrent;');
        const check43 = (current) => {
            const entryRef = currentEntryOf(computed43, { value: dup43 }, { value: current }, findCurrentEntry);
            const fn = isCurrent43(entryRef);
            return dup43.map((m) => fn(m));
        };
        assert.deepEqual(check43('B-gpt-4o'), [false, true, false],
            'exactly one row may be checked when two providers share the same bare model id');
        assert.deepEqual(check43('nope'), [false, false, false],
            'nothing may be checked when the current model is not in the list');
        assert.deepEqual(check43(''), [false, false, false],
            'nothing may be checked when the current model is empty');

        /* i) 【code review P1】空态文案必须区分「列表为空」与「搜索无命中」
              （桌面 app-history.js:5757-5759 同款）。 */
        const t43 = (k) => k;
        const emptyOf = (q) => emptyTextOf(computed43, { value: q }, t43).value;
        assert.equal(emptyOf(''), 'model.empty', 'an empty list must show model.empty');
        assert.equal(emptyOf('   '), 'model.empty', 'a whitespace-only query is not a search');
        assert.equal(emptyOf('zzz'), 'model.searchEmpty', 'a search with no hits must show model.searchEmpty, not "connect a device"');
        assert.ok(/v-if="visibleGroups\.length === 0"[\s\S]{0,400}?\{\{ emptyText \}\}/.test(tpl43),
            'the empty state must render the computed emptyText');
        for (const f43 of ['zh-Hans.json', 'zh-Hant.json', 'en.json', 'ja.json', 'de.json', 'el.json', 'es.json', 'fr.json', 'pt.json', 'ro.json', 'ru.json', 'vi.json']) {
            const pack43 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', f43), 'utf8'));
            assert.ok(typeof pack43['model.searchEmpty'] === 'string' && pack43['model.searchEmpty'].length > 0,
                'model.searchEmpty must exist in ' + f43);
        }

        /* j) 【code review P2】搜索分词对齐桌面 parseQuery（按任意空白切分）：连续空格 / 制表符 /
              全角空格都算分隔。改前只 split(' ')，「gpt   4o」会切出空串、整段当一个词搜不到。 */
        const r43j = run43([mk43('A', 'gpt-4o'), mk43('A', 'claude-3')], { query: 'gpt   4o' });
        assert.deepEqual(r43j.visible.map((g) => [g.name, g.count]), [['A', 1]],
            'consecutive spaces must collapse into one separator (PC parseQuery parity)');
        const r43k = run43([mk43('A', 'gpt-4o')], { query: '  a  gpt\t4o ' });
        assert.deepEqual(r43k.visible.map((g) => [g.name, g.count]), [['A', 1]],
            'tabs / leading / trailing whitespace must be treated as separators, terms still AND-matched');

        console.log('PASS  model-sheet-parity(mobile): providers merge by providerId like PC toSegments (one title, merged count, first-seen position, interface order), default/memorized collapse, search never splits a group; provider badge vs icon-less 48px+ model rows; review fixes: badge glyph legible in dark mode, visible row border, unique row keys, single current entry, search-vs-empty copy, whitespace tokenizing');
    }

    /* ── 45. 2026-12-13 用户报障三连：空侧栏不显示「对话」分组 / 搜索框外围灰底 / 键盘遮挡列表 ── */
    {
        /* a) 侧栏「对话」分组：没有会话时不显示标题（也不显示空列表），有才显示。
              判据必须同时放行「首屏加载中」——冷启动恰好是「列表空 + loading」，
              只判「有会话」会让骨架屏永远等不到挂载点。 */
        const drawer45 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-conv-drawer', 'app-conv-drawer.uvue'), 'utf8');
        const code45 = drawer45.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        assert.ok(/const tasksGroupVisible: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{/.test(code45),
            'the conversation group must have a dedicated visibility computed');
        assert.ok(/<view v-if="tasksGroupVisible" class="app-drawer__group" @click="onTasksToggle">/.test(code45),
            'the conversation group header must be gated on tasksGroupVisible');
        assert.ok(/<view v-if="tasksGroupVisible && !tasksCollapsed" class="app-drawer__sect"/.test(code45),
            'the conversation section must be gated on tasksGroupVisible (never render an empty list)');
        assert.ok(!/<view class="app-drawer__group" @click="onTasksToggle">/.test(code45),
            'the conversation group header must not be rendered unconditionally');
        // 可执行断言：把真实的 computed 体抽出来跑真值表
        const visBlock = extractBlockFrom(code45, 'const tasksGroupVisible: ComputedRef<boolean>');
        const visJs = visBlock
            .replace(/const tasksGroupVisible: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => \{/, '')
            .replace(/\}\s*$/, '');
        const visibleOf = (loading, count) => new Function('tasksLoading', 'defaultConversations',
            visJs + '; return tasksGroupVisible.value;')({ value: loading }, { value: new Array(count).fill({}) });
        assert.equal(visibleOf(false, 0), false, 'no conversations and no loading: the group must be hidden');
        assert.equal(visibleOf(true, 0), true, 'cold start (empty + loading): the group must stay for the skeleton');
        assert.equal(visibleOf(false, 3), true, 'with conversations: the group must show');
        assert.equal(visibleOf(true, 3), true, 'refreshing with rows already shown: the group must stay');

        /* b) 技能/连接器搜索：不得再用 rice-search（其根节点带 --rice-search-background，
              暗色下比弹层底亮一档 → 用户报障「点击外部有底色」）；自绘容器必须显式透明。 */
        const plus45 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
        const plusCode45 = plus45.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        assert.ok(!/<rice-search\b/.test(plusCode45),
            'the plus sheet must not use rice-search (its root paints --rice-search-background, a grey slab in dark mode)');
        assert.ok((plusCode45.match(/class="app-plus__search"/g) || []).length === 2,
            'both the skills and connectors views must render the in-house search bar');
        const searchCss = plusCode45.slice(plusCode45.indexOf('&__search {'));
        assert.ok(/background-color:\s*transparent;/.test(searchCss.slice(0, searchCss.indexOf('&__search-bar'))),
            'the search container must be explicitly transparent (no slab behind the pill)');
        assert.ok(/&__search-bar \{[\s\S]{0,240}?background-color:\s*var\(--color-bg-card\);/.test(searchCss),
            'only the pill itself may carry a background');

        /* c) 键盘不得遮挡列表：搜索输入框关掉系统整页顶起，高度上报给 app-sheet 抬升。
              且必须带 composer 同款「视口已压缩则不抬」双抬防护。 */
        assert.ok((plusCode45.match(/:adjust-position="false"/g) || []).length === 2,
            'both search inputs must disable the system whole-page push');
        assert.ok(/@keyboardheightchange="onSearchKeyboard"/.test(plusCode45) && /@focus="onSearchFocus"/.test(plusCode45)
            && /@blur="onSearchBlur"/.test(plusCode45),
            'the search inputs must report focus / blur / keyboard height');
        assert.ok(/:keyboard-height="keyboardHeight"/.test(plusCode45),
            'the plus sheet must hand the measured keyboard height to app-sheet');
        assert.ok(/if \(!searchInputFocused && h > 0\) return/.test(plusCode45),
            'a late non-zero frame after blur must be dropped (same discipline as app-composer)');
        assert.ok(/focusWindowHeight - now > Math\.max\(40, h \/ 2\)/.test(plusCode45),
            'the viewport-compressed (adjustResize) device must not be lifted twice');
        assert.ok(/searchInputFocused = false[\s\S]{0,120}?keyboardHeight\.value = 0/.test(plusCode45),
            'resetSearch must clear the lift (a v-if unmount is not guaranteed to fire blur)');
        // 点放大镜收起搜索栏（onSearch 的两个分支）同样必须清抬升：输入框被 v-if 摘掉不一定发 blur
        const onSearch45 = extractBlockFrom(plusCode45, 'function onSearch(');
        assert.equal((onSearch45.match(/keyboardHeight\.value = 0/g) || []).length, 2,
            'toggling the search bar off must clear the lift in both the skills and connectors branch');
        // 声明顺序：resetSearch 在 watch / openView / onBack 里被调用，早于声明读到 const 即未初始化访问
        assert.ok(plusCode45.indexOf('const keyboardHeight: Ref<number>') < plusCode45.indexOf('function resetSearch('),
            'keyboardHeight must be declared before resetSearch (TDZ: resetSearch is called from watch/openView/onBack)');

        const sheet45 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-sheet', 'app-sheet.uvue'), 'utf8');
        const sheetCode45 = sheet45.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        /* 【2026-12-13 用户报障「点输入框弹出输入法后下面留一大空」】键盘弹起时弹层贴在
           键盘顶边，底部安全区已不存在——rice-popup 的 safeAreaInsetBottom 内边距必须撤掉，
           否则弹层内容与键盘之间多出一条 20~34px 的同宽空白带。 */
        assert.ok(/:safe-area-inset-bottom="kbd == 0"/.test(sheet45),
            'app-sheet must disable the rice-popup bottom safe-area while the keyboard is up (blank strip above the keyboard)');
        /* 【2026-12-13 用户报障「模型弹层标题顶着面板顶边」】hideGrabber 的弹层没有把手行，
           标题行必须有顶部留白（14px，与 margin-bottom 对称）。 */
        assert.ok(/&__head \{[\s\S]{0,600}?padding-top:\s*14px/.test(sheet45),
            'the sheet title row must keep a 14px top breathing room (grabber-less sheets left the title glued to the panel top edge)');
        assert.ok(/keyboardHeight\?: number/.test(sheetCode45) && /keyboardHeight: 0/.test(sheetCode45),
            'app-sheet must accept an optional keyboard height defaulting to 0 (old behaviour unchanged)');
        assert.ok(/style\['margin-bottom'\] = kbdHeight\.toString\(\) \+ 'px'/.test(sheetCode45),
            'the sheet must be lifted above the keyboard');
        assert.ok(/Math\.round\(windowH \* shellRatio\) - kbdHeight/.test(sheetCode45),
            'the sheet height cap must shrink by the keyboard height so the list stays fully visible');
        // 可执行断言：把 shellStyleOf 这段【真实实现】抽出来跑真值表
        const shellBlock = extractBlockFrom(sheetCode45, 'function shellStyleOf(')
            .replace(/function shellStyleOf\([^)]*\): UTSJSONObject \{/, 'function shellStyleOf(windowH, tall, kbdHeight, wide, windowW) {')
            .replace(/const shellRatio: number =/, 'const shellRatio =')
            .replace(/const style: UTSJSONObject = \{\}/, 'const style = {}')
            .replace(/const width: number =/, 'const width =')
            // 【code review 修正 · 横屏溢出】实现新增了 avail/want/limit 三个带类型标注的局部变量，
            // 不剥掉会让 new Function 直接语法错误（Missing initializer），必须同步抽取规则。
            .replace(/const avail: number =/, 'const avail =')
            .replace(/const want: number =/, 'const want =')
            .replace(/const limit: number =/, 'const limit =');
        const shellStyleOf = new Function('SHEET_MAX_WIDTH', shellBlock + '; return shellStyleOf;')(560);
        const noKbd = shellStyleOf(2000, true, 0, false, 400);
        assert.ok(noKbd['margin-bottom'] == null, 'no keyboard: the sheet must not be lifted at all');
        assert.equal(noKbd['max-height'], '1840px', 'no keyboard: the height cap must be the plain 92% of the window');
        const withKbd = shellStyleOf(2000, true, 700, false, 400);
        assert.equal(withKbd['margin-bottom'], '700px', 'keyboard up: the sheet must sit right above the keyboard');
        assert.equal(withKbd['max-height'], '1140px', 'keyboard up: the cap must shrink by the keyboard height');
        const wideKbd = shellStyleOf(2000, true, 700, true, 1200);
        assert.equal(wideKbd['width'], '560px', 'wide screen: the lifted sheet stays width-capped and centred');
        assert.equal(wideKbd['margin-left'], '320px', 'wide screen: centring must survive the lift');

        // 【code review 修正 · 横屏/矮屏顶部溢出】限高下限原先写死 Math.max(200, ...)：
        // 横屏矮屏（窗高 420 + 键盘 300）可用高度只剩 120px，兜底值 200 反而大于可用高度，
        // 叠加 margin-bottom 抬升 300 → 上边缘 = 420-300-200 = -80px，标题栏被顶出屏幕。
        // 竖屏（可用 552px）不受影响，故只在横屏/分屏矮屏复现。
        // 锁：任何机型下「弹层上边缘 = 窗高 - 抬升 - 限高」必须 >= 0。
        for (const [label, windowH, kbdHeight] of [
            ['landscape-short', 420, 300],
            ['landscape', 420, 250],
            ['split-short', 480, 280],
            ['small-568', 568, 216],
            ['iphone-se', 667, 260],
            ['xiaomi-1080p', 892, 340]
        ]) {
            const s = shellStyleOf(windowH, true, kbdHeight, false, 400);
            const limit = parseInt(s['max-height'], 10);
            const top = windowH - kbdHeight - limit;
            assert.ok(top >= 0,
                'the sheet top must never be pushed off-screen (' + label + ': top=' + top + 'px, limit=' + limit + 'px)');
            assert.ok(limit <= windowH - kbdHeight,
                'the height cap must never exceed the height left above the keyboard (' + label + ': limit=' + limit + ' > avail=' + (windowH - kbdHeight) + ')');
        }
        // 面板（内层）同样不得用写死的 160 下限：可用高度只有 120 时面板也会溢出
        assert.ok(/const avail: number = Math\.max\(0, windowHeight\.value - kbd\.value\)/.test(sheetCode45)
            && /Math\.min\(Math\.max\(want, Math\.min\(160, avail\)\), avail\)/.test(sheetCode45),
            'the inner panel height must be clamped to the available height too (a hard-coded 160 floor overflows on short landscape screens)');

        console.log('PASS  drawer-empty-group + search-bar-bg + keyboard-lift(mobile): empty conversation group is hidden (skeleton still fires on cold start); plus sheet search is self-drawn with a transparent container (no rice-search grey slab in dark mode); search input disables the system page push and hands the measured keyboard height to app-sheet, which lifts and shrinks so the list is never covered (viewport-compressed devices are not lifted twice)');
    }

    /* ── 46. 模型弹层头部与搜索键盘（2026-12 用户报障三连）：
     *     ① 顶部拖拽把手（那条无功能的横杠）必须可移除；
     *     ② 标题/设置/关闭收进同一行，右上角悬浮 ✕ 撤掉（不许出现两个 ✕）；
     *     ③ 搜索框不得再用 rice-input（内部 adjust-position=true 会整页顶起、键盘盖列表），
     *        改自绘胶囊条 + 键盘高度上报 app-sheet 抬升，且带双抬防护与重开清零纪律。 ── */
    {
        const sheet46 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-sheet', 'app-sheet.uvue'), 'utf8');
        // ① 把手可关：show-drag-bar 不再硬编码 true，由 hideGrabber 驱动
        assert.ok(/:show-drag-bar="showGrabber"/.test(sheet46),
            'the drag-bar (useless top grabber row) must be switchable via hideGrabber');
        assert.ok(/hideGrabber\?: boolean/.test(sheet46) && /hideGrabber: false/.test(sheet46),
            'app-sheet must expose hideGrabber defaulting to false (other sheets keep their grabber)');
        // ② ✕ 入标题行：inlineClose 开启时渲染行内 ✕ 且关掉 rice-popup 的悬浮 ✕（两个并存 = 重复入口）
        assert.ok(/:closeable="showCloseButton"/.test(sheet46),
            'the floating rice-popup close button must be tied to showCloseButton, not hardcoded true');
        assert.ok(/const showCloseButton: ComputedRef<boolean> = computed<boolean>\(\(\): boolean => !props\.inlineClose\)/.test(sheet46),
            'inlineClose must turn OFF the floating ✕ (two close buttons side by side is a defect)');
        assert.ok(/v-if="inlineClose"[\s\S]{0,200}?@click="emit\('close'\)"/.test(sheet46),
            'the inline ✕ must sit in the title row and go through the close chain');
        assert.ok(/&--inline \{[\s\S]{0,80}?padding-right: 0/.test(sheet46),
            'with the ✕ inline the title row must not reserve the floating-button gutter');

        const model46 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-model-sheet', 'app-model-sheet.uvue'), 'utf8');
        const modelCode46 = model46.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        // 模型弹层必须同时关掉把手、启用行内 ✕
        assert.ok(/:hide-grabber="true"/.test(modelCode46) && /:inline-close="true"/.test(modelCode46),
            'the model sheet must hide the grabber and use the inline close button');
        // ③ 搜索框：不得再有 rice-input；自绘胶囊条 + 键盘接管三件套 + 双抬防护 + 重开清零
        assert.ok(!/<rice-input\b/.test(modelCode46),
            'the model search must not use rice-input (its input keeps the system page push → keyboard covers the list)');
        assert.ok(/class="app-model__search-bar"/.test(modelCode46) && /app-model__search-input/.test(modelCode46),
            'the model search must be a self-drawn pill bar');
        assert.ok(/:adjust-position="false"/.test(modelCode46),
            'the model search input must disable the system whole-page push');
        assert.ok(/@keyboardheightchange="onSearchKeyboard"/.test(modelCode46) && /@focus="onSearchFocus"/.test(modelCode46)
            && /@blur="onSearchBlur"/.test(modelCode46),
            'the model search input must report focus / blur / keyboard height');
        assert.ok(/:keyboard-height="keyboardHeight"/.test(modelCode46),
            'the model sheet must hand the measured keyboard height to app-sheet (lift + shrink)');
        assert.ok(/if \(!searchInputFocused && h > 0\) return/.test(modelCode46),
            'a late non-zero keyboard frame after blur must be dropped (composer discipline)');
        assert.ok(/focusWindowHeight - now > Math\.max\(40, h \/ 2\)/.test(modelCode46),
            'a viewport-compressed (adjustResize) device must not be lifted twice');
        assert.ok(/searchInputFocused = false[\s\S]{0,200}?keyboardHeight\.value = 0/.test(modelCode46),
            'reopening the sheet must clear the lift (an unmounted input is not guaranteed to fire blur)');
        // 搜索栏样式：容器透明、只有胶囊有底色（与 plus-sheet 同款视觉纪律）
        const searchCss46 = modelCode46.slice(modelCode46.indexOf('&__search {'));
        assert.ok(/background-color:\s*transparent;/.test(searchCss46.slice(0, searchCss46.indexOf('&__search-bar'))),
            'the search container must be transparent (no slab behind the pill)');
        assert.ok(/&__search-bar \{[\s\S]{0,240}?background-color:\s*var\(--color-bg-card\);/.test(searchCss46),
            'only the pill itself may carry a background');

        console.log('PASS  model-sheet-header + search-keyboard(mobile): grabber hidden and close folded into the title row (no floating X duplicate); the model search is a self-drawn pill that disables the system page push and lifts the sheet via the reported keyboard height (double-lift guarded, cleared on reopen)');
    }
    /* ── 47. 模型弹层 code review 三连修：
     *     ① 关闭动画期间键盘不得继续压着弹层（基座在收起时把抬升清零并回写宿主）；
     *     ② 返回键收整个弹层时输入框仍聚焦 → 重开自动弹键盘（handleBack 必须先收聚焦）；
     *     ③ inlineClose 撤掉 34px 悬浮槽后标题行图标不得零间距贴边。 ── */
    {
        const sheet47 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-sheet', 'app-sheet.uvue'), 'utf8');
        const sheetCode47 = sheet47.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        // ① 基座：emit 声明含 update:keyboardHeight；onShowChange 收起时先清抬升再 emit close
        assert.ok(/\(e: 'update:keyboardHeight', value: number\): void/.test(sheetCode47),
            'app-sheet must declare update:keyboardHeight so the lift can be zeroed on close (v-model back-write)');
        const showChange47 = extractBlockFrom(sheetCode47, 'function onShowChange(');
        assert.ok(/if \(!show && props\.keyboardHeight > 0\) emit\('update:keyboardHeight', 0\)/.test(showChange47),
            'on close the base must zero the keyboard lift BEFORE the close chain runs');
        assert.ok(showChange47.indexOf("emit('update:keyboardHeight', 0)") < showChange47.indexOf("emit('close')"),
            'the lift must be zeroed before emit(close) — otherwise the slide-down animation still rides the stale margin-bottom with the keyboard pressing it');
        // 宿主侧：两个用键盘抬升的弹层都必须 v-model:keyboard-height（否则回写丢失，抬升残留）
        const model47 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-model-sheet', 'app-model-sheet.uvue'), 'utf8');
        const plus47 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
        // 注意：v-model:keyboard-height 展开后本身就含 :keyboard-height="..." 子串，
        // 「不得再有单绑」只能查 v-model 之外的裸绑定
        assert.ok(/v-model:keyboard-height="keyboardHeight"/.test(model47)
            && !model47.replace(/v-model:keyboard-height="keyboardHeight"/g, '').includes(':keyboard-height="keyboardHeight"'),
            'the model sheet must bind keyboard-height with v-model (the base zeroing must reach the host ref)');
        assert.ok(/v-model:keyboard-height="keyboardHeight"/.test(plus47)
            && !plus47.replace(/v-model:keyboard-height="keyboardHeight"/g, '').includes(':keyboard-height="keyboardHeight"'),
            'the plus sheet must bind keyboard-height with v-model too (same stale-lift hole)');

        // ② handleBack 在一级（收整个弹层）分支必须先收聚焦与抬升，再 return false 交回宿主
        const back47 = extractBlockFrom(model47, 'function handleBack(');
        assert.ok(/searchFocused\.value = false[\s\S]{0,300}?searchInputFocused = false[\s\S]{0,200}?keyboardHeight\.value = 0[\s\S]{0,80}?return false/.test(back47),
            'collapsing the whole sheet via the back key must clear focus + lift first (an unmounted input does not fire blur; :focus would re-pop the keyboard on the next open)');

        // ③ 标题行右侧图标（搜索/设置/行内 ✕）统一带 --gap class，且样式里真有 4px 间距
        const gapCount = (sheet47.match(/app-sheet__icon app-sheet__icon--gap/g) || []).length;
        assert.equal(gapCount, 3,
            'every right-side title icon (search / setting / inline close) must carry the gap class');
        assert.ok(/&--gap \{[\s\S]{0,60}?margin-left: 4px/.test(sheet47),
            'the title-row icon gap must be a real 4px margin-left (UCSS-safe class, not an adjacent-sibling selector)');

        console.log('PASS  model-sheet-review-trio(mobile): the keyboard lift is zeroed the moment the sheet starts collapsing (v-model back-write, hosts converted); the back key clears focus/lift before handing the close back; title-row icons keep a real 4px gap after the floating-X gutter was removed');
    }

    /* ===== 48) 输入框各形态不得把底栏导航挤下去 + 底栏两枚新图标（2026-12-14 用户报障）=====
       报障①「输入框不同形态有的时候会把底栏导航挤下去」：
         真因是 flex 收缩链断在首页：.home-hero 只有 flex:1、没有 min-height:0（UCSS flex 子项默认
         min-height:auto = 内容高），输入框任一形态（展开态 textarea / 附件 chips / 录音波形 /
         键盘占位）长高时 hero 拒绝收缩，超出部分把同级的输入区与底栏导航一起顶出屏幕。
         修复分工：hero 放开收缩并裁切（min-height:0 + overflow:hidden）、输入区与底栏钉死
         （flex-shrink:0）—— 收缩量全部由 hero 吸收，谁都不许再被顶走或压扁。
       报障②「定时任务/发现图标太丑」：
         项目 iconfont.ttf 只有 18 个字形，没有时钟与指南针；rice-ui 的 calendar（格子日历）/
         trend（柱状趋势图）语义不对口。改为按桌面端定时任务同款 feather clock / feather compass
         自绘 PNG（static/tab-icons，亮暗 × 选中/未选中共 8 张），生成脚本 build/gen-tab-icons.cjs
         直接读 theme.scss 色板，不写死第二份色值。 */
    {
        const hero48 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'home', 'components', 'home-hero.uvue'), 'utf8');
        const tabBar48 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-tab-bar', 'app-tab-bar.uvue'), 'utf8');
        const gen48 = fs.readFileSync(path.join(__dirname, 'gen-tab-icons.cjs'), 'utf8');

        // 48-a) hero 必须能收缩到底并裁切溢出（缺 min-height:0 = 回到「底栏被顶走」）
        const heroRoot48 = stripComments(hero48.slice(hero48.indexOf('.home-hero {'), hero48.indexOf('&--short {')));
        assert.ok(/min-height:\s*0/.test(heroRoot48) && /overflow:\s*hidden/.test(heroRoot48),
            'home-hero must allow shrinking (min-height:0) and clip the overflow — otherwise a taller composer pushes the tab bar off screen');
        // 吉祥物自身不参与收缩：被压成扁条比被裁掉更难看
        const logo48 = stripComments(hero48.slice(hero48.indexOf('&__logo {'), hero48.indexOf('&__title {')));
        assert.ok(/flex-shrink:\s*0/.test(logo48),
            'the mascot image must not shrink (hero clips it instead of squashing the GIF)');
        // 【codereview P1 · 2026-12-14】hero 放开收缩后，文字节点默认 flex-shrink:1 会被压成「半行」
        // （字形纵向压扁，比整块裁掉更难看）——标题与副标题都必须钉住自身高度。
        // 注意：&--short 在本文件里出现两次（根级修饰类在前、&__sub 内嵌在后），
        // 切片终点必须从各自的起点之后再找，否则会切到空串导致假失败。
        const titleStart48 = hero48.indexOf('&__title {');
        const subStart48 = hero48.indexOf('&__sub {');
        const title48 = stripComments(hero48.slice(titleStart48, subStart48));
        assert.ok(/flex-shrink:\s*0/.test(title48),
            'the greeting title must not shrink (a squashed half-line of text is worse than being clipped by the hero overflow)');
        const sub48 = stripComments(hero48.slice(subStart48, hero48.indexOf('&--short {', subStart48)));
        assert.ok(/flex-shrink:\s*0/.test(sub48),
            'the subtitle must not shrink either (same reason as the title)');

        // 48-b) 输入区与底栏钉死：谁都不许被压缩
        const composerRoot48 = stripComments(composer.slice(composer.indexOf('.app-composer {'), composer.indexOf('&__col {')));
        assert.ok(/flex-shrink:\s*0/.test(composerRoot48),
            'the composer must never be squeezed (flex-shrink:0): every composer form keeps its full height');
        const tabRoot48 = stripComments(tabBar48.slice(tabBar48.indexOf('.app-tab-bar {'), tabBar48.indexOf('&__inner {')));
        assert.ok(/flex-shrink:\s*0/.test(tabRoot48),
            'the tab bar must never be squeezed or pushed away (flex-shrink:0): it is the app-wide navigation');

        // 48-c) 定时任务 = 时钟、发现 = 指南针；旧的 calendar / trend 不得回潮
        assert.ok(/key: 'scheduled'[^\n]*image: 'clock'/.test(tabBar48),
            "the scheduled tab must use the self-drawn clock icon (image: 'clock')");
        assert.ok(/key: 'discover'[^\n]*image: 'compass'/.test(tabBar48),
            "the discover tab must use the self-drawn compass icon (image: 'compass')");
        const tabCode48 = stripComments(tabBar48);
        assert.ok(!/icon: 'calendar'|iconFill: 'calendar-fill'/.test(tabCode48)
            && !/icon: 'trend'|iconFill: 'trend-fill'/.test(tabCode48),
            'the tab bar must not fall back to the rice-icon calendar/trend glyphs (the ones the user called ugly)');
        // 选图必须同时跟随「选中态」与「主题」两个维度
        assert.ok(/const state: string = props\.active == item\.key \? 'on' : 'off'/.test(tabCode48)
            && /const suffix: string = isDark\.value \? '-dark' : ''/.test(tabCode48)
            && /'\/static\/tab-icons\/' \+ base \+ '-' \+ state \+ suffix \+ '\.png'/.test(tabCode48),
            'the icon src must combine selected state (on/off) and theme (-dark)');

        // 48-d) 8 张产物真实存在且为 96×96 RGBA（缺图 = 真机白块）
        const iconDir48 = path.join(__dirname, '..', 'static', 'tab-icons');
        for (const base of ['clock', 'compass']) {
            for (const variant of ['off', 'on', 'off-dark', 'on-dark']) {
                const file48 = path.join(iconDir48, `${base}-${variant}.png`);
                assert.ok(fs.existsSync(file48), 'missing tab icon: ' + path.basename(file48));
                const png48 = fs.readFileSync(file48);
                assert.ok(png48.readUInt32BE(16) === 96 && png48.readUInt32BE(20) === 96 && png48[25] === 6,
                    path.basename(file48) + ' must be a 96x96 RGBA PNG');
            }
        }

        // 48-e) 生成脚本不得写死色值（色值只在 theme.scss 一处维护）
        const colorsBlock48 = gen48.slice(gen48.indexOf('const COLORS = {'), gen48.indexOf('};', gen48.indexOf('const COLORS = {')));
        assert.ok(!/#[0-9a-fA-F]{6}/.test(colorsBlock48) && /paletteColor\('light', 'text-tertiary'\)/.test(colorsBlock48)
            && /paletteColor\('dark', 'text'\)/.test(colorsBlock48),
            'gen-tab-icons.cjs must read its colours from styles/theme.scss, never a second hard-coded copy');

        console.log('PASS  composer-vs-tabbar(mobile): hero shrinks and clips (min-height:0 + overflow:hidden), composer and tab bar are pinned (flex-shrink:0) so no composer form can push the navigation off screen; scheduled/discover use self-drawn feather clock/compass PNGs (8 files, 96x96 RGBA, colours read from theme.scss)');
    }

    /* ===== 49) 发现页（技能 / 连接器）+ 定时任务页的 code review 修复 =====
     * 这几处都是「用户点了没反应 / 文案缺数字 / 图标破图」级别的问题，
     * 纯逻辑可在 Node 里钉死，无需真机。
     */
    {
        const skillsSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'discover-skills', 'index.uvue'), 'utf8');
        const connSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'discover-connectors', 'index.uvue'), 'utf8');
        const schedSrc = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
        const discoverTs = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-discover.ts'), 'utf8');
        const zh = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', 'zh-Hans.json'), 'utf8'));

        // 49-a) 已安装项不得出现在市场页外层：只能点「我的技能/我的连接器」进入
        for (const [name, src] of [['discover-skills', skillsSrc], ['discover-connectors', connSrc]]) {
            assert.ok(/v-if="mineOpen"/.test(src), name + ': 已安装管理块必须由 mineOpen 门控（点击后才展示）');
            assert.ok(!/stripItems|__strip/.test(src), name + ': 顶部「已安装横向卡」必须已删除');
            assert.ok(!/onScrollToMarket/.test(src), name + ': 无效的 onScrollToMarket 必须已删除');
        }

        // 49-b) Promise.all 必须逐路兜底，否则任一子加载抛出 → 整页永久 loading
        for (const [name, src] of [['discover-skills', skillsSrc], ['discover-connectors', connSrc]]) {
            assert.ok(/async function safe\(/.test(src), name + ': 必须有 safe() 兜底');
            const boot = src.slice(src.indexOf('async function bootstrap('), src.indexOf('/** 子加载统一兜底'));
            assert.ok(/Promise\.all\(\[safe\(/.test(boot), name + ': bootstrap 的每一路都必须包 safe()');
            assert.ok(!/Promise\.all\(\[loadInstalled\(\)/.test(boot), name + ': 裸调用 Promise.all 会让 loading 永远不清');
        }

        // 49-c) 错误分槽：loadMarket 不得清掉并发兄弟加载刚写下的错误
        for (const [name, src] of [['discover-skills', skillsSrc], ['discover-connectors', connSrc]]) {
            assert.ok(/const pageError: Ref<string>/.test(src) && /const marketError: Ref<string>/.test(src),
                name + ': 必须拆成 pageError / marketError 两个槽');
            const lm = src.slice(src.indexOf('async function loadMarket('), src.indexOf('function onLoadMore('));
            assert.ok(!/pageError\.value = ''/.test(lm), name + ': loadMarket 不得清空 pageError（会抹掉兄弟加载的错误）');
            assert.ok(/marketError\.value = ''/.test(lm), name + ': loadMarket 只清自己的 marketError');
        }

        // 49-d) i18n 占位符：t(key) 单参重载会先把 {n} 吃掉，.replace 必然失效
        //        全项目（含定时任务页）不得再出现 t(...).replace('{')
        for (const [name, src] of [['discover-skills', skillsSrc], ['discover-connectors', connSrc], ['scheduled-tasks', schedSrc]]) {
            assert.ok(/function t\(key: string, values\?: Record<string, string>\)/.test(src),
                name + ': t() 必须支持 values 重载');
            assert.ok(!/t\('[^']+'\)\.replace\('\{/.test(src),
                name + ': 禁止 t(key).replace(\'{..}\') —— 占位符已被 vue-i18n 吃掉，replace 永远打不到');
        }

        // 49-e) 真实执行验证：用 vue-i18n 实跑，证明带参重载能填上、replace 方式填不上
        const { createI18n } = require('vue-i18n');
        const i18n = createI18n({ legacy: false, locale: 'zh-Hans', fallbackLocale: 'en', messages: { 'zh-Hans': zh } });
        const tt = i18n.global.t;
        assert.equal(tt('discover.mySkillsDesc', { n: '5' }), '使用过和我安装的技能 · 5 个',
            '带参重载必须真正填入 {n}');
        assert.equal(tt('scheduled.everyMinutes', { n: '30' }), '每 30 分钟',
            '定时任务页的间隔文案必须带上数字');
        assert.equal(tt('scheduled.modeDaily'), '每天', '频率档文案必须与桌面端同词');
        assert.equal(tt('scheduled.weekday1'), '周一', '星期文案必须与桌面端同词');
        // 反证：旧写法确实填不上（这条钉住的是缺陷本身，防止有人「顺手改回去」）
        assert.equal(tt('scheduled.everyMinutes').replace('{n}', '30'), '每  分钟',
            '旧写法 t(key).replace 必须被证明无效——若此断言失败，说明 vue-i18n 行为变了，需重新评估');

        // 49-f) CLI 形态连接器不得给出「+」安装入口（内核 is_cli_id 必拦，移动端无扫码流程）
        assert.ok(/function isCli\(kind: string\)/.test(connSrc), '连接器页必须有 isCli(kind) 判据（读内核给的 kind，不猜前缀）');
        const marketCard = connSrc.slice(connSrc.indexOf('<!-- 市场推荐列表 -->'), connSrc.indexOf('dconn__loading'));
        assert.ok(/v-if="isCli\(item\.kind\)"/.test(marketCard), '市场卡必须先判 CLI 形态，CLI 条目不得渲染「+」');
        assert.ok(/function isInstalled\(marketId: string\)/.test(connSrc), '连接器 isInstalled 必须存在');
        const isInst = connSrc.slice(connSrc.indexOf('function isInstalled('), connSrc.indexOf('function isCli('));
        assert.ok(/cliList\.value/.test(isInst), 'isInstalled 必须把 CLI 套件按 authorized 并入（它们不落 mcpServers）');

        // 49-g) 技能 isInstalled 必须优先用市场元数据精确命中。
        // ⚠ 这里原本还有一条 `marketSlug.length > 0) continue`（要求「有市场元数据的记录
        // 不得回退到目录名匹配」），**已被第二轮 review 推翻并删除**：
        // 内核 install_sync 的目标目录只由 slug 决定（`skills_dir.join(dir_name)`）、
        // 与市场无关，且目标已存在时会被 rename 到 backup 后覆盖 —— 两个市场的同 slug
        // 技能共用同一个磁盘槽位。按市场隔离回退会让 B 市场卡片显示「+」，
        // 用户点下去静默毁掉 A 市场的安装。正确判据见下方 51-f。
        const skIsInst = skillsSrc.slice(skillsSrc.indexOf('function isInstalled('), skillsSrc.indexOf('async function bootstrap('));
        assert.ok(/marketSlug/.test(skIsInst), '技能 isInstalled 必须优先用 marketSlug');

        // 49-h) 内置图标不得再映射进移动包。列表原样留下 img/，页面 hydrate 向桌面进程要图。
        assert.ok(/export function iconSrc\(/.test(discoverTs), 'gwork-discover.ts 必须导出 iconSrc');
        assert.ok(!/'\/static\/' \+ trimmed/.test(discoverTs) && !/'\/static\/' \+ rawIconUrl/.test(discoverTs),
            'iconSrc 不得再把 img/ 映射到 /static/（那会把桌面 UI 资源打进移动包）');
        assert.ok(/displayIcon\(/.test(discoverTs),
            '详情弹层必须等内置图标换成可显示地址再返回，不能把 img/ 相对路径塞给 image');

        // 49-h2) 【2026-12-14 真机实测缺陷】前置失败必须走 i18n。
        //   真机截图取证：未登录时错误条原样显示英文 `not signed in`。
        //   真因：prep() 抛的是硬编码英文，而 UI 侧 errorToMessage 对 Error 直接回 err.message。
        //   守卫钉住「不得出现硬编码英文抛出」+「必须翻译」，防止有人顺手改回去。
        const prepBlock = discoverTs.slice(discoverTs.indexOf('async function prep('), discoverTs.indexOf('/* ---------------- 技能市场'));
        assert.ok(prepBlock.length > 0, 'gwork-discover.ts 必须保留 prep() 前置校验');
        assert.ok(!/throw new Error\('not signed in'\)/.test(prepBlock) && !/throw new Error\('device required'\)/.test(prepBlock),
            'prep() 不得抛硬编码英文（真机实测会原样显示给中文用户），必须经 i18n');
        assert.ok(/prepError\('chat\.loginRequired'\)/.test(prepBlock) && /prepError\('chat\.deviceRequired'\)/.test(prepBlock),
            'prep() 的登录/设备前置必须走 i18n 键（复用 chat.loginRequired / chat.deviceRequired）');
        assert.ok(/import \{ i18n \} from '@\/locale\/i18n\.ts'/.test(discoverTs),
            'gwork-discover.ts 必须 import i18n（prepError 依赖它）');
        // 两个键在 12 语言里都必须真实存在（缺键 = 回退成键名，比英文更糟）
        for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'ja', 'ru', 'de', 'el', 'es', 'fr', 'pt', 'ro', 'vi']) {
            const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', lang + '.json'), 'utf8'));
            for (const k of ['chat.loginRequired', 'chat.deviceRequired']) {
                assert.ok(typeof j[k] === 'string' && j[k].length > 0, lang + ' 缺 i18n 键 ' + k);
            }
        }
        const featuredRs = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'mcp', 'featured.rs'), 'utf8');
        const builtin = [...new Set(featuredRs.match(/img\/connectors\/[a-z0-9.-]+/g) || [])];
        assert.ok(builtin.length > 0, '内核精选表必须仍带内置图标（否则本检查失去意义）');
        assert.ok(!fs.existsSync(path.join(__dirname, '..', 'static', 'img', 'connectors')),
            '内置图标不得打进移动包 static/img/connectors');
        assert.ok(/fn catalog_card\(/.test(featuredRs),
            '已安装缺 iconUrl 时必须能从精选表回查，不能让旧安装永远没有图片地址');

        // 49-i) 已安装技能卡必须用内核返回的 iconUrl（与市场卡同款，不退回首字母）
        const mineBlock = skillsSrc.slice(skillsSrc.indexOf('<block v-if="mineOpen">'), skillsSrc.indexOf('<!-- 市场推荐列表 -->'));
        assert.ok(/skill\.iconUrl/.test(mineBlock), '已安装技能卡必须渲染 iconUrl');

        /* ===== 50) 发现页「渠道商 / 渠道源切换」回归 + 卡片行数封顶（2026-12 用户报障）
         * 「上面那个不同渠道商切换的怎么没了」+「移动端现在这也太丑了」。
         * 两处都是「看起来只是样式问题、实际是结构性缺失」级别，必须钉死。 */
        {
            const kernelMarketApi = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'server', 'mcp_market_api.rs'), 'utf8');
            const kernelSkillsMarket = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'skills', 'market.rs'), 'utf8');

            // 50-a) 技能页：必须存在渠道商切换条，且源清单来自接口（不得硬编码三个名字）
            assert.ok(/class="dskills__srcs"/.test(skillsSrc), '技能页必须渲染渠道商切换条（用户报障「渠道商切换没了」）');
            assert.ok(/v-for="m in markets"/.test(skillsSrc), '渠道商清单必须 v-for markets（内核动态适配器表），不得硬编码');
            assert.ok(/@click="onSource\(m\.name\)"/.test(skillsSrc), '渠道商 chip 必须可点（onSource）');
            assert.ok(/function onSource\(name: string\)/.test(skillsSrc), '技能页必须有 onSource');
            // 旧实现把 markets[0] 当默认源后画成一行死文字 —— 那种形态不得回潮。
            // 判据必须是**声明/绑定**而不是裸字符串：模板注释里提到旧名不该误报，
            // 否则守卫一加就红、只能被注释掉，等于没有守卫。
            assert.ok(!/dskills__reco-market/.test(skillsSrc), '旧的「推荐 + 一行死文字」不得复活（那正是没有切换入口的形态）');
            assert.ok(!/(const|let|var)\s+marketLabel\b/.test(skillsSrc), '旧的 marketLabel 计算属性（description 当标题）不得复活');
            assert.ok(!/\{\{\s*marketLabel\s*\}\}/.test(skillsSrc), '模板不得再绑定 marketLabel');

            // 50-b) 技能页切源必须重置分类/搜索词，否则跨源带着 category 会筛出空列表
            const skOnSource = skillsSrc.slice(skillsSrc.indexOf('function onSource('), skillsSrc.indexOf('function onOpenMine('));
            assert.ok(/category\.value = ''/.test(skOnSource), '切渠道商必须清空分类（各市场分类 key 互不相通）');
            assert.ok(/query\.value = ''/.test(skOnSource), '切渠道商必须清空搜索词（否则用户以为「这个源搜不到」）');
            assert.ok(/safe\(loadCategories\)/.test(skOnSource), '切渠道商必须重拉分类表（新源的分类与旧源不同）');

            // 50-c) 连接器页：源必须是响应式状态，旧实现是模块级硬编码常量
            assert.ok(!/const SOURCE\s*:/.test(connSrc), '连接器页不得再有模块级硬编码 SOURCE 常量（那正是「切换没了」的真因）');
            assert.ok(/const source: Ref<string>/.test(connSrc), '连接器源必须是响应式状态');
            assert.ok(/class="dconn__srcs"/.test(connSrc), '连接器页必须渲染渠道源切换条');
            assert.ok(/v-for="src in sources"/.test(connSrc), '渠道源必须 v-for sources');
            assert.ok(/@click="onSource\(src\.id\)"/.test(connSrc), '渠道源 chip 必须可点（onSource）');
            assert.ok(/fetchConnectorMarket\(source\.value/.test(connSrc), '市场列表必须用当前源（不得写死）');
            // 分类表必须用当前源。判据接受「直接传 source.value」与「先存进变量再传」
            // 两种形态 —— 后者是为代次守卫服务的（见 review 修复 51-b：发起时快照源，
            // 回包时比对，丢弃切源前的旧响应），它同样没有写死源。
            // 但**绝不允许**出现字面量源（'featured' 等），那才是这条守卫要防的回潮。
            const cnLoadCats = connSrc.slice(connSrc.indexOf('async function loadCategories('), connSrc.indexOf('async function loadMarket('));
            assert.ok(cnLoadCats.length > 0, '连接器页必须有 loadCategories');
            assert.ok(/fetchConnectorCategories\(\s*(source\.value|forSource)\s*\)/.test(cnLoadCats),
                '分类表必须用当前源（不得写死）；实际: ' + cnLoadCats.slice(0, 200));
            assert.ok(/const forSource: string = source\.value/.test(cnLoadCats),
                'loadCategories 必须快照发起时的源（否则快速切源时旧响应会覆盖新源的分类表）');
            assert.ok(!/fetchConnectorCategories\(\s*'/.test(cnLoadCats), '分类表不得传字面量源');
            const cnOnSource = connSrc.slice(connSrc.indexOf('function onSource('), connSrc.indexOf('function onOpenMine('));
            assert.ok(/category\.value = ''/.test(cnOnSource) && /query\.value = ''/.test(cnOnSource),
                '切渠道源必须清空分类与搜索词');
            assert.ok(/safe\(loadCategories\)/.test(cnOnSource), '切渠道源必须重拉分类表');

            // 50-d) 源 id 必须逐字落在内核白名单内 —— 未知值内核会「静默」回落 modelscope，
            //       拼错只会「点了腾讯云却看到魔搭」，不报错，所以只能靠这条钉死。
            const whitelist = [...kernelMarketApi.matchAll(/pub const SOURCE_[A-Z]+: &str = "([a-z]+)";/g)].map((m) => m[1]);
            assert.ok(whitelist.length >= 4, '内核源白名单解析失败（本检查失去意义）：' + whitelist.join(','));
            const srcList = discoverTs.slice(discoverTs.indexOf('export const CONNECTOR_SOURCES'), discoverTs.indexOf('/* ---------------- 技能市场'));
            const ids = [...srcList.matchAll(/\{ id: '([a-z]+)'/g)].map((m) => m[1]);
            assert.ok(ids.length >= 4, 'CONNECTOR_SOURCES 至少 4 个源（精选 + 三个目录源）');
            for (const id of ids) {
                assert.ok(whitelist.includes(id), '源 id "' + id + '" 不在内核 normalize_source 白名单 [' + whitelist.join(',') + '] —— 内核会静默回落到 modelscope');
            }
            assert.equal(ids[0], 'featured', '默认源必须是 featured（本地静态表，离线可用，不请求上游）');

            // 50-e) 技能渠道商展示名必须与内核适配器表逐字对齐（域名 → 品牌名）
            for (const name of ['skillhub.cn', 'clawhub.ai', 'modelscope.cn']) {
                assert.ok(new RegExp('"' + name.replace('.', '\\.') + '"').test(kernelSkillsMarket),
                    '内核适配器表已无 ' + name + '（本检查失去意义）');
                assert.ok(new RegExp("name === '" + name.replace('.', '\\.') + "'").test(discoverTs),
                    'skillMarketLabel 必须覆盖内核市场 ' + name);
            }

            // 50-f) 卡片行数封顶：必须走 text 的 max-lines 组件属性，CSS 里的 max-lines 是无效 UCSS
            //       （项目自己的 app-composer.uvue:40 注释早已写明）。这条是「太丑」的真因。
            //       判据只查【<style> 块】：模板注释里引用旧写法是在解释缺陷本身，
            //       不该被当成回潮（守卫一加就红就只能被注释掉，等于没有守卫）。
            for (const [name, src, cls] of [['discover-skills', skillsSrc, 'dskills'], ['discover-connectors', connSrc, 'dconn']]) {
                const styleBlock = src.slice(src.lastIndexOf('<style'), src.lastIndexOf('</style>'));
                assert.ok(styleBlock.length > 0, name + ': 找不到 <style> 块');
                assert.ok(!/max-lines\s*:/.test(styleBlock), name + ': <style> 里的 max-lines 是无效 UCSS，不得回潮（真机截断静默失效）');
                const descs = [...src.matchAll(new RegExp('<text class="' + cls + '__card-desc"([^>]*)>', 'g'))].map((m) => m[1]);
                assert.ok(descs.length > 0, name + ': 必须能找到卡片描述 text');
                for (const attrs of descs) {
                    assert.ok(/max-lines="2"/.test(attrs), name + ': 每张卡的描述都必须带 max-lines="2" 组件属性，实际: ' + attrs);
                }
                const names = [...src.matchAll(new RegExp('<text class="' + cls + '__card-name"([^>]*)>', 'g'))].map((m) => m[1]);
                assert.ok(names.length > 0, name + ': 必须能找到卡片名 text');
                for (const attrs of names) {
                    assert.ok(/max-lines="1"/.test(attrs), name + ': 卡片名必须带 max-lines="1"，实际: ' + attrs);
                }
            }

            // 50-g) 连接器形态徽标：内核早已返回 kind / auth_kind，前端从未画出来
            assert.ok(/authKind: strOf\(item, 'auth_kind'\)/.test(discoverTs), '市场连接器必须解析 auth_kind（否则徽标无数据源）');
            const connMarketCard = connSrc.slice(connSrc.indexOf('<!-- 市场推荐列表 -->'), connSrc.indexOf('dconn__loading'));
            assert.ok(/discover\.kindCli/.test(connMarketCard) && /discover\.kindMcp/.test(connMarketCard),
                '市场卡必须画 MCP / CLI 形态徽标（缺 kind 一律按 MCP，不留空）');

            // 50-h) 词条必须真的在 12 语言里（防止只改代码忘补语言包 → 真机显示裸 key）
            for (const k of ['discover.srcFeatured', 'discover.srcModelscope', 'discover.srcTencent', 'discover.srcSmithery',
                'discover.kindCli', 'discover.kindMcp', 'discover.oauthBadge', 'discover.tokenBadge']) {
                assert.ok(typeof zh[k] === 'string' && zh[k].length > 0, 'zh-Hans 缺词条 ' + k);
            }
            const labelKeys = [...srcList.matchAll(/labelKey: '([^']+)'/g)].map((m) => m[1]);
            assert.equal(labelKeys.length, ids.length, '每个源都必须有 labelKey');
            for (const k of labelKeys) {
                assert.ok(typeof zh[k] === 'string', '源的 labelKey ' + k + ' 在 zh-Hans 里不存在（真机会显示裸 key）');
            }

            console.log('PASS  discover-source-switch(mobile): 技能页渠道商切换恢复（源清单来自接口，' +
                '切源重置分类/搜索并重拉分类表）; 连接器源从硬编码常量改为响应式状态（' + ids.join('/') +
                '，逐字对齐内核 normalize_source 白名单 [' + whitelist.join(',') + ']）; 卡片描述/名称行数封顶改走 text max-lines 组件属性（CSS max-lines 是无效 UCSS，正是「太丑」真因）; 连接器补 MCP/CLI + OAuth/Token 形态徽标');
        }

        // ── 51) 第二轮 code review 修复的防回归守卫 ──────────────────────────────
        // 每一轮 review 修的缺陷都必须钉死，否则下一次「顺手改回去」不会有任何提示。
        // 判据一律读【真实源码 + 内核契约】，内核侧断言用于防止守卫自己失去意义。
        {
            const kernelSettingsApi = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'server', 'settings_api.rs'), 'utf8');
            const kernelMcpMarket = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'mcp', 'market.rs'), 'utf8');
            // 连接器页 loadCategories 块（50-c 在上一个块作用域里声明，这里按需重取，
            // 不能靠跨块引用 —— 那会随守卫顺序调整而静默炸掉）。
            const cnLoadCats = connSrc.slice(connSrc.indexOf('async function loadCategories('), connSrc.indexOf('async function loadMarket('));

            // 51-a) 技能启停/卸载必须带 scope —— 缺了项目级技能必然 404「Skill not found」
            // 内核契约：resolve_dir 只认 scope=="workspace"，其余（含空串）都落全局目录。
            assert.ok(/if self\.scope == "workspace"/.test(kernelSettingsApi),
                '内核 resolve_dir 的 scope 判据已变（本检查失去意义）—— 请重新核对移动端是否仍需传 scope');
            assert.ok(/pub scope: String/.test(kernelSettingsApi), '内核 SkillNameForm 必须仍有 scope 字段');
            assert.ok(/export async function toggleSkill\(name: string, enabled: boolean, scope: string\)/.test(discoverTs),
                'toggleSkill 必须接收 scope（不传则项目级技能会打到全局目录，内核回 404）');
            assert.ok(/export async function uninstallSkill\(name: string, scope: string\)/.test(discoverTs),
                'uninstallSkill 必须接收 scope');
            for (const fn of ['toggleSkill', 'uninstallSkill']) {
                const at = discoverTs.indexOf('export async function ' + fn + '(');
                const body = discoverTs.slice(at, discoverTs.indexOf('\n}', at));
                assert.ok(/'&scope=' \+ encodeURIComponent\(scope\)/.test(body),
                    fn + ' 的 form 必须真的带上 scope（只加形参不拼串等于没修）');
            }
            assert.ok(/toggleSkill\(skill\.name, value, skill\.scope\)/.test(skillsSrc), '页面必须把 skill.scope 传给 toggleSkill');
            assert.ok(/uninstallSkill\(skill\.name, skill\.scope\)/.test(skillsSrc), '页面必须把 skill.scope 传给 uninstallSkill');
            assert.ok(!/toggleSkill\(skill\.name, value\)/.test(skillsSrc) && !/uninstallSkill\(skill\.name\)/.test(skillsSrc),
                '不得回退到不传 scope 的调用形态');

            // 51-b) 分类表必须有代次守卫：快速切源时旧响应不得覆盖新源的分类表
            const skLoadCats = skillsSrc.slice(skillsSrc.indexOf('async function loadCategories('), skillsSrc.indexOf('async function loadMarket('));
            assert.ok(/const forMarket: string = marketName\.value/.test(skLoadCats),
                '技能页 loadCategories 必须快照发起时的源');
            assert.ok(/forMarket != marketName\.value\) return/.test(skLoadCats),
                '技能页 loadCategories 回包必须比对当前源（否则切源前的慢响应会覆盖新分类表）');
            assert.ok(/forSource != source\.value\) return/.test(cnLoadCats),
                '连接器页 loadCategories 回包必须比对当前源');
            // 两条都要「成功与失败两个分支都守卫」—— 只守成功分支的话，失败回包仍会清空新源的分类表
            assert.ok((skLoadCats.match(/forMarket != marketName\.value\) return/g) || []).length >= 2,
                '技能页 loadCategories 的成功与失败分支都必须守卫（只守一边等于没修）');
            assert.ok((cnLoadCats.match(/forSource != source\.value\) return/g) || []).length >= 2,
                '连接器页 loadCategories 的成功与失败分支都必须守卫');

            // 51-c) 连接器翻页必须看 total_count：魔搭内核钳页码，第 6 页起与第 5 页逐字相同
            assert.ok(/pub const MAX_SCAN: i64 = 100/.test(kernelMcpMarket) && /fn clamp_paging/.test(kernelMcpMarket),
                '内核分页钳制已变（本检查失去意义）—— 请重新核对翻页判据');
            assert.ok(/export type ConnectorPage/.test(discoverTs) && /totalCount: number/.test(discoverTs),
                'fetchConnectorMarket 必须返回 ConnectorPage（含 totalCount）');
            assert.ok(/return \{ items: out, totalCount: numOf\(data, 'total_count'\) \}/.test(discoverTs),
                '必须真的把内核 total_count 解析出来');
            const cnLoadMarket = connSrc.slice(connSrc.indexOf('async function loadMarket('), connSrc.indexOf('function onLoadMore('));
            assert.ok(/result\.totalCount > 0 && merged\.length >= result\.totalCount/.test(cnLoadMarket),
                '翻页必须以 total_count 判末页（否则钳页后无限重复请求）');
            assert.ok(/!reset && !grew/.test(cnLoadMarket),
                '翻页必须有「本页零新增即末页」的兜底（钳页/上游游标重复的通用判据）');
            assert.ok(!/const items: MarketConnector\[\] = await fetchConnectorMarket/.test(cnLoadMarket),
                '不得回退到只接 items 的旧形态');

            // 51-d) 「我的连接器」计数不得把未授权的 CLI 算进去（cli/list 是编译期全表）
            const kernelCliApi = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'server', 'mcp_cli_api.rs'), 'utf8');
            assert.ok(/for \(i, c\) in featured::CLI_CONNECTORS\.iter\(\)\.enumerate\(\)/.test(kernelCliApi),
                '内核 cli/list 已改为按实际安装过滤（本检查失去意义）—— 请重新核对计数口径');
            assert.ok(/const myConnectorCount: ComputedRef<number>/.test(connSrc), '必须有用 myConnectorCount 计算属性');
            const cnt = connSrc.slice(connSrc.indexOf('const myConnectorCount'), connSrc.indexOf('const categoryTabs'));
            assert.ok(/cliList\.value\[i\]\.installed && cliList\.value\[i\]\.authorized/.test(cnt),
                '计数只算已安装且已授权的 CLI 套件');
            assert.ok(/n: myConnectorCount\.toString\(\)/.test(connSrc), '入口卡必须绑定 myConnectorCount');
            assert.ok(!/n: \(installed\.length \+ cliList\.length\)/.test(connSrc),
                '不得回退到 installed.length + cliList.length（未授权 CLI 也会被计入）');

            // 51-e) 作用域标签不得直接画内核原始码 global/workspace
            assert.ok(/function scopeLabel\(scope: string\)/.test(skillsSrc), '必须有 scopeLabel 归一');
            assert.ok(/\{\{ scopeLabel\(skill\.scope\) \}\}/.test(skillsSrc), '卡片必须用 scopeLabel 而不是裸 scope');
            assert.ok(!/skill\.scope\.length > 0 \? skill\.scope/.test(skillsSrc), '不得回退到直接画内核原始码');
            for (const l of ['zh-Hans', 'zh-Hant', 'en', 'de', 'ja', 'ru', 'el', 'es', 'fr', 'pt', 'ro', 'vi']) {
                const pack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', l + '.json'), 'utf8'));
                assert.ok(typeof pack['discover.scopeWorkspace'] === 'string' && pack['discover.scopeWorkspace'].length > 0,
                    l + ' 缺 discover.scopeWorkspace（真机会显示裸 key）');
            }

            // 51-f) 技能 isInstalled：① 市场名+slug 精确命中；② 目录名回退对【全部】记录生效
            //       —— 内核 install 目标只由 slug 决定、与市场无关且同名覆盖，
            //       按市场隔离回退会让「+」静默毁掉另一个市场的同槽位安装。
            const skIsInst2 = skillsSrc.slice(skillsSrc.indexOf('function isInstalled('), skillsSrc.indexOf('async function bootstrap('));
            assert.ok(/list\[i\]\.marketSlug === slug && list\[i\]\.market === market/.test(skIsInst2),
                'isInstalled 的精确命中必须同时比 marketSlug 与 market（只比 slug 则跨市场同 slug 全部误亮）');
            assert.ok(/const market: string = marketName\.value/.test(skIsInst2), 'isInstalled 必须取当前源');
            assert.ok(!/marketSlug\.length > 0\) continue/.test(skIsInst2),
                '目录名回退不得跳过有市场元数据的记录（内核 install 目标与市场无关，按市场隔离会让「+」覆盖另一市场的安装）');
            assert.ok(skIsInst2.includes("slug.replace(/[^a-zA-Z0-9._-]/g, '')"),
                '裸 slug 的目录名候选必须按内核 strip_to_slug_chars 剥离非法字符（判据用字面量 includes，避免正则转义误伤）');
            // 内核契约：install 目标目录只由 slug 决定，且已存在时会被替换
            const kernelSkillsMarket2 = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'skills', 'market.rs'), 'utf8');
            assert.ok(/let target = skills_dir\.join\(dir_name\)/.test(kernelSkillsMarket2),
                '内核 install 目标已变（本检查失去意义）—— 请重新核对 isInstalled 的槽位语义');
            assert.ok(/if target\.exists\(\)/.test(kernelSkillsMarket2) && /rename\(&target, &backup\)/.test(kernelSkillsMarket2),
                '内核不再覆盖同名目标（本检查失去意义）—— 请重新核对 isInstalled 的槽位语义');

            console.log('PASS  discover-review-2(mobile): 技能启停/卸载补传 scope（内核只认 workspace，缺省必 404）; ' +
                'isInstalled 精确命中按「市场名+slug」双维、目录名回退按槽位占用（内核 install 目标与市场无关且同名覆盖，' +
                '上一轮按市场隔离回退的写法已被本轮推翻——它会让「+」静默毁掉另一市场的同槽位安装）; ' +
                '分类表加快照代次守卫（切源前慢响应不再覆盖新源分类）; ' +
                '连接器翻页改看 total_count + 零新增兜底（魔搭钳页后不再无限空转）; ' +
                '「我的连接器」计数只算已授权 CLI（cli/list 是编译期全表）; 作用域标签不再直出内核原始码');
        }

        console.log('PASS  discover-review(mobile): 已安装项仅在「我的技能/连接器」内展示; bootstrap 逐路兜底不再永久 loading; 错误分槽不被并发抹掉; i18n 占位符改走带参重载（定时任务页 7 处一并修复，真实 vue-i18n 实跑验证）; CLI 条目不给「+」且按 authorized 计入已安装; 技能 isInstalled 按市场隔离; 内置图标 ' + builtin.length + ' 个由桌面进程下发，不打进移动包');
    }
    /* ─── 定时任务新建面板：模型 / 技能 / 连接器与输入框同口径（2026-12-15 用户报障） ───
       旧实现只有一个自带的模型 action-sheet（技能 / 连接器根本选不了），且模型清单走另一套 UI。
       现在面板复用首页同一套 app-model-sheet / app-plus-sheet（宿主 = 定时任务页），提交时：
       技能拼成 「/<id> 」 前缀（与输入框 skillPrefix 同构，内核按 prompt 文本识别技能意图）；
       连接器**所见即所提交**：面板勾着哪些这次任务就能用哪些（初值取自输入框，空勾 = 一个都不给）；
       锁 1：面板不再自带模型 action-sheet；
       锁 2：面板声明 open-model / open-plus 与受控 props，提交带 thinkingDepth / contextLength / mcpServers；
       锁 3：宿主页渲染两张选择器并接事件，打开表单时把上次选择清干净；
       锁 4：addScheduledTask 把三个新字段写进 form（mcpServers 走 JSON 数组串）；
       锁 5：内核 ScheduledTask 落 mcpServers，非法输入 400 拒绝（不静默退化成全开）。 */
    {
        const loopSheet = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-scheduled-task-sheet', 'app-scheduled-task-sheet.uvue'), 'utf8');
        const schedPage = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
        const discoverSrc = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-discover.ts'), 'utf8');
        const kernel = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'scheduled_task.rs'), 'utf8');
        const kernelApi = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'server', 'scheduled_api.rs'), 'utf8');
        assert.ok(loopSheet.indexOf('modelSheetVisible') < 0 && loopSheet.indexOf('modelActions') < 0,
            'scheduled task sheet must drop its private model action-sheet (skills/connectors were unreachable)');
        assert.ok(/\(e: 'open-model'\): void/.test(loopSheet) && /\(e: 'open-plus'\): void/.test(loopSheet),
            'scheduled task sheet must ask the host to open the shared model / plus pickers');
        assert.ok(/composeScheduledSkillPrompt\(prompt\.value, props\.selectedSkills\)/.test(loopSheet)
            && /import \{ composeScheduledSkillPrompt \} from '@\/utils\/scheduled-skills\.ts'/.test(loopSheet)
            && /prompt: promptText/.test(loopSheet),
            'scheduled task sheet must use the tested shared skill-prefix composer (no duplicate implementation)');
        assert.ok(/thinkingDepth: props\.think/.test(loopSheet) && /contextLength: isNaN\(ctx\) \? 0 : ctx/.test(loopSheet)
            && /mcpServers: names/.test(loopSheet),
            'scheduled task submit must carry thinkingDepth / contextLength / mcpServers');
        /* 【codereview 2026-12-15】三处「面板和输入框说的不是一回事」的修正锁：
           锁 A：连接器所见即所提交（旧实现 untouched → 不带选集 = 内核全开，而面板初值取自输入框、
                 聊天会话默认一个都没勾 → 界面零勾选、任务却全开）；
           锁 B：模型选择器在定时任务里必须是受控模式（detached）—— 旧实现读全局 env，
                 打勾打的是聊天会话的模型，点一下模型还把聊天的思考档/上下文一起钉进任务；
           锁 C：宿主只回写用户点中的那一项（kind）。 */
        assert.ok(loopSheet.indexOf('connectorDirty') < 0,
            'the scheduled sheet must not keep the "untouched picker = unrestricted" third state: what the picker shows is what the task gets');
        const pickBlock = loopSheet.slice(loopSheet.indexOf('const names: string[] = []'), loopSheet.indexOf('const ctx: number = parseInt'));
        assert.ok(/Object\.keys\(props\.connectorStates\)\.forEach/.test(pickBlock)
            && /props\.connectorStates\[key\] === true/.test(pickBlock) && !/picked/.test(pickBlock),
            'the scheduled sheet must always build mcpServers from the picker state (no opt-in bypass)');
        assert.ok(schedPage.indexOf(':detached="true" :model="scheduledModel"') > 0,
            'the scheduled-tasks page must drive app-model-sheet in detached (props-controlled) mode: task picks must not read/write the chat session selection');
        assert.ok(/if \(kind === 'model' \|\| kind === 'all'\) scheduledModel\.value = model/.test(schedPage)
            && /if \(kind === 'think' \|\| kind === 'all'\) scheduledThink\.value = think/.test(schedPage)
            && /if \(kind === 'context' \|\| kind === 'all'\) scheduledContext\.value = context/.test(schedPage),
            'onScheduledModelChange must only take the field the user actually picked (kind): the picker echoes the other two verbatim');
        assert.ok(/scheduledConnectors\.value = syncConnectorsFromInput\(\)/.test(schedPage)
            && (schedPage.match(/syncConnectorsFromInput\(\)/g) || []).length >= 3,
            'the form must seed the connector selection from the composer both when it opens AND when the picker opens (otherwise "never opened the picker" = no connectors while the input shows some)');
        assert.ok(schedPage.indexOf('<app-model-sheet :visible="scheduledModelSheetVisible"') > 0
            && schedPage.indexOf('<app-plus-sheet :visible="scheduledPlusSheetVisible"') > 0,
            'scheduled-tasks page must host the same model / plus pickers the home composer uses');
        assert.ok(schedPage.indexOf('@open-model="onOpenScheduledModel"') > 0 && schedPage.indexOf('@open-plus="onOpenScheduledPlus"') > 0,
            'the scheduled sheet must be wired to the page-hosted pickers');
        assert.ok(/scheduledSkills\.value = \[\]/.test(schedPage) && /scheduledConnectors\.value = syncConnectorsFromInput\(\)/.test(schedPage),
            'opening the form must reset the previous model/skill/connector picks (connectors re-seeded from the composer, not left from the last task)');
        assert.ok(/if \(task\.thinkingDepth\.length > 0\)/.test(discoverSrc) && /task\.contextLength\.toString\(\)/.test(discoverSrc)
            && /JSON\.stringify\(task\.mcpServers as string\[\]\)/.test(discoverSrc),
            'addScheduledTask must post thinkingDepth / contextLength / mcpServers');
        assert.ok(/pub mcp_servers: Option<Vec<String>>/.test(kernel),
            'kernel ScheduledTask must persist the connector selection (mcpServers)');
        assert.ok(/mcpServers must be a JSON array of names/.test(kernelApi),
            'kernel scheduled/add must reject a malformed mcpServers instead of silently running unrestricted');
        assert.ok(/fn parse_mcp_servers_field\(raw: Option<&str>\) -> Result<Option<Vec<String>>, String>/.test(kernelApi)
            && /None => return Err\(ERR\.to_string\(\)\)/.test(kernelApi),
            'kernel scheduled/add must reject non-string elements too (["a",1] silently degrading to ["a"] / [] flips a picker selection into "no connectors")');
        assert.ok(/match parse_mcp_servers_field\(form\.mcp_servers\.as_deref\(\)\) \{[\s\S]{0,200}?"code": 400/.test(kernelApi),
            'kernel scheduled/add must answer 400 when the mcpServers field is malformed (never silently fall back to unrestricted)');
        /* 内核定时任务路径的「连接器轴」必须与工具门同义（mod.rs 对交互路径的硬要求），
           且【2026-12-23 用户报障 · P0】改成了 fail-closed：「创建定时任务时一个连接器都没选，
           执行时却把所有已启用连接器全开」——旧口径把「任务没带选集（None）」当成「放行全部」，
           与连接器选择器「不选 = 一个都不给」的产品语义直接冲突。现在两条轴都吃同一个
           connector_axis（HashSet，None 归一成空集），工具门也始终存在（顺带让 disallowedTools 生效）。 */
        const loopRunner = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'server', 'scheduled_runner.rs'), 'utf8');
        // 只看实现体（#[cfg(test)] 之后是测试，里面的断言文案本身也含 None=>None 这些字面量）
        const loopRunnerBody = loopRunner.slice(loopRunner.indexOf('pub async fn execute_scheduled_task('),
            loopRunner.indexOf('#[cfg(test)]'));
        const loopRunnerCompact = loopRunnerBody.replace(/\s+/g, '');
        assert.ok(loopRunnerCompact.includes('letconnector_axis:std::collections::HashSet<String>=task.mcp_servers.clone().unwrap_or_default().into_iter().collect();'),
            'scheduled_runner must normalise a missing connector pick to an empty set (fail-closed): 没选连接器的定时任务不得放行全部已启用连接器');
        assert.equal((loopRunner.match(/with_connectors\(Some\(connector_axis\.clone\(\)\)\)/g) || []).length, 2,
            'scheduled_runner must hand the skills registry the same connector axis the tool gate uses (both Some(connector_axis))');
        assert.ok(/with_mcp_servers\(Some\(connector_axis\.clone\(\)\)\)/.test(loopRunner),
            'the tool gate must always narrow by connector_axis (definitions 与 execute 共用同一个 gate)');
        assert.ok(!loopRunnerCompact.includes('with_connectors(connector_axis.clone())'),
            'scheduled_runner must not hand the registry a raw Option axis again (the old None = unrestricted contract)');
        assert.ok(!loopRunnerCompact.includes('None=>None'),
            '不得再有「没选集就不建 gate（= 放行全部已启用连接器）」的分支');
        console.log('PASS  loop-sheet-parity(mobile): 定时任务新建面板复用输入框的模型/技能/连接器选择器（模型选择器受控、只回写点中的那一项）；技能走 /id 前缀、连接器所见即所提交（与输入框同一份初值，不再有「没动过就全开」的第三态）、内核 scheduled/add 落 mcpServers 且非法输入 400');
    }

    // ===== 报障「技能/连接器分类条无法左右滑动」+「加载转圈是蓝色，和消息的加载更多不统一」=====
    {
        const pageChars = [
            ['discover-skills', readUvue('pages', 'discover-skills')],
            ['discover-connectors', readUvue('pages', 'discover-connectors')],
            ['scheduled-tasks', readUvue('pages', 'scheduled-tasks')]
        ];
        const chatRef = readUvue('components', 'app-chat');
        /* 参照实现（消息顶部「加载更多」的那枚转圈）必须仍是双色环 + 0.8s linear 无限转，
           否则本节的「统一」口径就失去基准。 */
        const chatSpin = cssRule(chatRef, '&__earlier-spin');
        assert.ok(/border-color: var\(--color-border\);/.test(chatSpin)
            && /border-top-color: var\(--color-primary\);/.test(chatSpin)
            && /animation-duration: 0\.8s;/.test(chatSpin)
            && /animation-iteration-count: infinite;/.test(chatSpin)
            && /animation-timing-function: linear;/.test(chatSpin),
            'app-chat__earlier-spin 变了：它是全站转圈的基准形态（底环 --color-border + 亮弧 --color-primary，0.8s linear 无限转）');
        for (const [name, src] of pageChars) {
            /* ① 转圈统一：rice-loading 的默认色写死 #1989fa（支付宝蓝），蒸汽模式下还会落到原生
               loading 组件上 —— 与消息翻页那枚纯 CSS 双色环不是一套视觉，用户一眼就看出来。 */
            assert.ok(!/<rice-loading/.test(src),
                name + ' 不得再渲染 rice-loading 转圈（默认色写死 #1989fa 蓝，与消息「加载更多」的 CSS 双色环不统一）');
            const spin = cssRule(src, '&__loading-spin');
            assert.ok(spin.length > 0, name + ' 的列表加载态必须渲染 __loading-spin');
            assert.ok(/border-color: var\(--color-border\);/.test(spin) && /border-top-color: var\(--color-primary\);/.test(spin),
                name + ' 的加载转圈必须是双色环（底环 --color-border + 亮弧 --color-primary），与消息翻页同款');
            assert.ok(/animation-duration: 0\.8s;/.test(spin) && /animation-iteration-count: infinite;/.test(spin)
                && /animation-timing-function: linear;/.test(spin),
                name + ' 的加载转圈节奏必须是 0.8s linear 无限转（与消息翻页同节奏）');
            const keyName = (spin.match(/animation-name:\s*([A-Za-z0-9_-]+);/) || [])[1];
            assert.ok(keyName != null && new RegExp('@keyframes ' + keyName + '\\s*\\{').test(src),
                name + ' 的 animation-name(' + keyName + ') 必须有同名 @keyframes，否则只有一枚静止的环');
            assert.ok(new RegExp('class="[a-z]+__loading-spin"').test(src),
                name + ' 模板里必须真的渲染出 __loading-spin 节点（只有样式没有节点 = 加载态空白）');
        }
        for (const [name, prefix] of [['discover-skills', 'dskills'], ['discover-connectors', 'dconn']]) {
            const src = readUvue('pages', name);
            /* ② 横滑：横向 scroll-view 的可滚动范围 = 子内容宽度 − 视窗宽度。scroll-view 自身
               flex-direction 默认 column，旧版把胶囊包在 __srcs-row / __cats-row 里 —— 这层 wrapper
               被拉成「恰好等于视窗宽」→ scrollWidth == clientWidth → 溢出视窗的分类永久滑不到。 */
            assert.ok(!new RegExp(prefix + '__(srcs|cats)-row').test(src),
                name + ' 不得再给横滑条套内层 wrapper：wrapper 会被拉成视窗宽，scrollWidth == clientWidth 就再也滑不动');
            for (const cls of ['srcs', 'cats']) {
                const row = cssRule(src, '&__' + cls);
                assert.ok(/flex-direction: row;/.test(row),
                    name + ' __' + cls + '（横滑 scroll-view 自己）必须 flex-direction: row —— 那才是横滑容器的主轴方向');
                /* 视窗宽必须显式：不写 width 时容器按内容撑开，父容器一旦 align-items: center/flex-start
                   就会把横滑视窗撑成内容宽 → scrollWidth == clientWidth，又滑不动（官方示例同样写 width: 100%）。 */
                assert.ok(/width: 100%;/.test(row),
                    name + ' __' + cls + ' 必须显式 width: 100%（视窗宽 = 父宽，才保证有滚动范围）');
            }
            for (const item of ['&__src', '&__cat']) {
                assert.ok(/flex-shrink: 0;/.test(cssRule(src, item)),
                    name + ' 的 ' + item + ' 必须 flex-shrink: 0，否则标签被压回视窗宽、依旧不溢出');
            }
            const pad = cssRule(src, '&__row-pad');
            assert.ok(/width: 16px;/.test(pad) && /flex-shrink: 0;/.test(pad),
                name + ' 的首尾 16px 内边距占位块（__row-pad）必须定宽且不收缩');
            /* 末枚胶囊自带 margin-right: 8px 也计入滚动内容 → 尾部占位必须只给 8px，
               否则滚动到最右时右边空 24px、左侧却只有 16px（左右不对称）。 */
            assert.ok(/&--end\s*\{[\s\S]{0,80}?width: 8px;/.test(pad),
                name + ' 尾部占位块（__row-pad--end）必须是 8px —— 末枚胶囊的 margin-right: 8px 已占 8px，左右才对称');
            assert.equal((src.match(new RegExp('class="' + prefix + '__row-pad"', 'g')) || []).length, 2,
                name + ' 两条横滑条的首端各需一块 __row-pad（共 2 块）');
            assert.equal((src.match(new RegExp('class="' + prefix + '__row-pad ' + prefix + '__row-pad--end"', 'g')) || []).length, 2,
                name + ' 两条横滑条的尾端各需一块 __row-pad--end（共 2 块）');
            /* 子项必须直接挂在 scroll-view 上：横滑容器只认自己的直接子节点宽度。 */
            const srcRow = src.slice(src.indexOf('class="' + prefix + '__srcs"'), src.indexOf('class="' + prefix + '__cats"'));
            assert.ok(/_row-pad"><\/view>[\s\S]*v-for/.test(srcRow),
                name + ' 渠道商胶囊必须直接作为横滑 scroll-view 的子节点渲染');
        }
        console.log('PASS  discover-scroll-spin(mobile): 技能/连接器两条横滑条（渠道源 + 分类）改回官方形态——flex-direction: row 写在 scroll-view 自己身上、胶囊直接挂载且 flex-shrink: 0（旧版 wrapper 被拉成视窗宽，scrollWidth == clientWidth 导致溢出分类永久滑不到），左右 16px 内边距改由首尾占位块给；技能/连接器/定时任务三页的加载转圈全部换成消息「加载更多」同款纯 CSS 双色环（0.8s linear 无限转），rice-loading 的写死 #1989fa 蓝 + 原生 loading 组件已清除');
    }

    // ===== 定时任务「运行记录」（2026-12-17：右栏/弹层展示执行记录，而非把历次执行塞进运行时会话）=====
    {
        const root = path.join(__dirname, '..', '..');
        const kernelTask = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'scheduled_task.rs'), 'utf8');
        const kernelLoopApi = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'server', 'scheduled_api.rs'), 'utf8');
        const kernelMod = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        const kernelRunner = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'server', 'scheduled_runner.rs'), 'utf8');
        const deviceLink = fs.readFileSync(path.join(root, 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        const adminGo = fs.readFileSync(path.join(root, 'gourd-work-admin', 'controller', 'gwork.go'), 'utf8');
        const runsSheet = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-scheduled-runs-sheet', 'app-scheduled-runs-sheet.uvue'), 'utf8');
        const sched = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
        const discover = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-discover.ts'), 'utf8');

        /* ① 数据源：内核两条 GET 端点（索引 + 单次详情），且索引里不带答复全文
              （否则列表响应直接把右栏/弹层撑爆）。 */
        assert.ok(/\.route\("\/web\/chat\/scheduled\/history", get\(scheduled_api::history\)\)/.test(kernelMod)
            && /\.route\("\/web\/chat\/scheduled\/run", get\(scheduled_api::run\)\)/.test(kernelMod),
            'kernel must expose GET /web/chat/scheduled/history and GET /web/chat/scheduled/run');
        assert.ok(/pub async fn history\(/.test(kernelLoopApi) && /pub async fn run\(/.test(kernelLoopApi),
            'scheduled_api.rs must implement history() and run() handlers');

        /* ② 两处中转白名单必须同时放行：移动端/桌面走 device_link 中转，网页端走 admin 中转。
              漏一处 = 端点上「404」，用户看到的是「运行记录加载失败」。 */
        for (const [name, src] of [['device_link.rs', deviceLink], ['gwork.go', adminGo]]) {
            assert.ok(src.indexOf('"/web/chat/scheduled/history"') > 0 && src.indexOf('"/web/chat/scheduled/run"') > 0,
                name + ' must whitelist both /web/chat/scheduled/history and /web/chat/scheduled/run (a missing entry 404s the runs panel)');
        }

        /* ③ 每次执行携带上次结果：内核把上一次的答复摘要注入本轮指令（WorkBuddy 同款语义）。 */
        assert.ok(kernelRunner.indexOf('【上次执行结果】') > 0,
            'scheduled_runner must inject the previous run summary into the next run (【上次执行结果】)');
        assert.ok(/一次都没跑过 → None/.test(kernelTask),
            'scheduled_task must not inject a "previous result" note on the very first run (nothing ran yet)');

        /* ④ 移动端 API 层：GET（不是 POST，内核白名单按方法）+ 两个路径 + running 字段。
              旧实现只读 scheduled/list 的 lastResult（一句话、最多 500 字、只有最后一次），
              既看不到历次执行，也点不进某一次到底跑了什么。 */
        assert.ok(/request\('GET', '\/web\/chat\/scheduled\/history'/.test(discover)
            && /request\('GET', '\/web\/chat\/scheduled\/run'/.test(discover),
            'mobile gwork-discover must fetch /web/chat/scheduled/history and /web/chat/scheduled/run via GET');
        assert.ok(/out\.running = payload\['running'\] === true/.test(discover),
            'mobile history wrapper must carry the running flag (it drives the 运行中 placeholder + polling)');
        assert.ok(/1 => 'completed'|status\.length === 0\) status = item\['completed'\] !== false \? 'completed' : 'interrupted'/.test(discover),
            'mobile run row parsing must fall back to completed/interrupted for legacy records without a status key');

        /* ⑤ 运行记录弹层：列表 → 详情两态；详情要打 run 端点，且带在途代次守卫。 */
        assert.ok(runsSheet.indexOf('<app-sheet') > 0 && runsSheet.indexOf(':show-back="detailRunId.length > 0"') > 0,
            'app-scheduled-runs-sheet must be a two-level sheet (list → detail) with the back arrow switched on in detail mode');
        assert.ok(/fetchScheduledHistory\(props\.taskId\)/.test(runsSheet) && /fetchScheduledRun\(props\.taskId, runId\)/.test(runsSheet),
            'the runs sheet must load the index for the list and /scheduled/run for a single record');
        assert.ok(runsSheet.indexOf('listSeq') > 0 && runsSheet.indexOf('detailSeq') > 0,
            'the runs sheet must drop late responses (list/detail sequence guards): quick task switches must not paint the previous task');
        assert.ok(/if \(h\.running\) schedulePoll\(\)/.test(runsSheet) && /clearTimeout\(pollTimer\)/.test(runsSheet),
            'the runs sheet must poll only while the task is running and must clear the timer when it stops/unmounts');
        assert.ok(/return cur\.answer\.length > 0 \? cur\.answer : cur\.result/.test(runsSheet),
            'the detail answer must fall back to result for legacy records (they only carried result)');
        /* 老索引条目没有 runId：旧实现直接 return（点了没反应），而 /scheduled/run 对空 runId 只会回最新一条
           （点 A 显示 B）。现在本地把这条索引当详情渲染，并且不再发请求。 */
        assert.ok(/function legacyDetailOf\(row: ScheduledRunRow\): ScheduledRunDetail/.test(runsSheet)
            && /detailRunId\.value = LOCAL_DETAIL_MARK/.test(runsSheet)
            && /detailRunId\.value === LOCAL_DETAIL_MARK/.test(runsSheet),
            'legacy index rows (no runId) must open a locally-built detail instead of being a dead tap');
        assert.ok(/v-for="\(row, ri\) in runs" :key="'run-' \+ row\.runId \+ '-' \+ ri"/.test(runsSheet),
            'the runs list key must include the index: legacy records share an empty runId and would collide');
        assert.ok(runsSheet.indexOf('v-html') < 0 && runsSheet.indexOf('<app-md-text') > 0,
            'the detail answer must render through app-md-text (no raw v-html in uvue)');

        /* ⑧ 行数封顶只走 text 的 max-lines 组件属性（CSS 里的 max-lines 是无效 UCSS）。 */
        for (const [name, src] of [['app-scheduled-runs-sheet.uvue', runsSheet], ['scheduled-tasks/index.uvue', sched]]) {
            const styleBlock = src.slice(src.lastIndexOf('<style'), src.lastIndexOf('</style>'));
            assert.ok(!/max-lines\s*:/.test(styleBlock),
                name + ': <style> 里的 max-lines 是无效 UCSS，不得回潮（真机截断静默失效）');
        }
        assert.ok(/<text class="app-scheduled-runs__summary" max-lines="3">/.test(runsSheet),
            'runs sheet: 摘要必须带 max-lines="3" 组件属性');
        assert.ok(/<text class="scheduled__card-prompt" max-lines="2">/.test(sched)
            && /<text class="scheduled__card-result" max-lines="6">/.test(sched),
            'scheduled-tasks: 指令/结果卡的截断必须走 text max-lines 组件属性（2 行 / 6 行）');

        /* ⑥ 任务卡 / 结果卡 / ⋯ 菜单三处入口，+ 返回键先关弹层。 */
        assert.ok(/@click="onOpenRuns\(task\)"/.test(sched)
            && (sched.match(/@click="onOpenRuns\(task\)"/g) || []).length >= 2,
            'both the task card and the result card must open the runs sheet on tap');
        assert.ok(/@click\.stop="onOpenMenu\(task\)"/.test(sched),
            'the ⋯ button must stop propagation, otherwise opening the menu also opens the runs sheet');
        assert.ok(/\{ name: t\('scheduled\.runs\.title'\), value: 'runs'/.test(sched) && /key === 'runs'\) onOpenRuns\(task\)/.test(sched),
            'the card ⋯ menu must also offer 运行记录 (discoverable entry)');
        assert.ok(/if \(runsVisible\.value\) \{[\s\S]{0,300}?return true/.test(sched),
            'onBackPress must close the runs sheet before falling through to the system back');
        /* 弹层内部还有一级（列表 → 某次执行详情）：返回键必须先让详情退回列表（handleBack），
           否则一按返回连列表一起丢；组件侧要真暴露 handleBack，宿主侧要真调到。 */
        assert.ok(/defineExpose\(\{ handleBack \}\)/.test(runsSheet) && /function handleBack\(\): boolean/.test(runsSheet),
            'app-scheduled-runs-sheet must expose handleBack() so the host back key can step detail → list');
        assert.ok(/runsSheetRef\.value[\s\S]{0,80}?inst\.handleBack\(\)/.test(sched)
            && /ref="runsSheetRef"/.test(sched),
            'scheduled-tasks onBackPress must consult the sheet handleBack() (and it must be bound with a ref)');
        assert.ok(/<app-scheduled-runs-sheet :visible="runsVisible" :task-id="runsTaskId" :task-name="runsTaskName"/.test(sched),
            'scheduled-tasks page must host app-scheduled-runs-sheet');
        assert.ok(/onCloseRuns\(\): void \{[\s\S]{0,200}?void loadAll\(\)/.test(sched),
            'closing the runs sheet must refetch the task list (a run may have just finished)');
        /* 返回键关闭弹层这条出口也必须走 onCloseRuns()：直接置 false 会跳过重拉，
           卡片上的「运行中」徽标 / 上次执行时间就永远停在上一次快照上。 */
        assert.ok(/inst\.handleBack\(\)\) return true[\s\S]{0,400}?onCloseRuns\(\)[\s\S]{0,40}?return true/.test(sched),
            'the back-key close path must go through onCloseRuns() (it refetches the task list), not just flip runsVisible');
        assert.ok(/v-if="task\.running" class="scheduled__card-running"/.test(sched),
            'the task card must show the running badge from scheduled/list.running');

        /* ⑨ 两种 404 必须各有收尾（重试永远不会成功，不能给死循环的错误页）：
              · 任务已被内核移除（目标达成 / 跑满轮次，连运行记录一起删）→ 整层收起；
              · 这一次执行已被挤出索引（详情文件被 prune 删掉）→ 退回列表重拉。
           内核用 description 区分（Task not found / Run not found），API 层翻成可辨识标记。 */
        assert.ok(/export const LOOP_TASK_GONE/.test(discover) && /export const LOOP_RUN_GONE/.test(discover)
            && /export function isScheduledTaskGone/.test(discover) && /export function isScheduledRunGone/.test(discover),
            'gwork-discover must expose distinguishable markers for the two 404s (task gone / run gone)');
        assert.ok(/String\(body\.code \?\? ''\) === '404'\) throw new Error\(LOOP_TASK_GONE\)/.test(discover),
            'fetchScheduledHistory must translate 404 into LOOP_TASK_GONE (task auto-removed by the kernel)');
        assert.ok(/desc === 'Task not found'\) throw new Error\(LOOP_TASK_GONE\)[\s\S]{0,80}?throw new Error\(LOOP_RUN_GONE\)/.test(discover),
            'fetchScheduledRun must split the two 404s by the kernel description (Task not found / Run not found)');
        assert.ok(/if \(isScheduledTaskGone\(err\)\) \{[\s\S]{0,120}?emit\('close'\)/.test(runsSheet)
            && /if \(isScheduledRunGone\(err\)\) \{[\s\S]{0,120}?closeDetail\(\)/.test(runsSheet),
            'the sheet must close itself when the task is gone and fall back to the list when the run is gone');
        assert.ok(/if \(isScheduledTaskGone\(err\)\) \{[\s\S]{0,160}?emit\('close'\)/.test(runsSheet)
            && /if \(isScheduledRunGone\(err\)\) \{[\s\S]{0,160}?closeDetail\(\)/.test(runsSheet),
            'both the list load and the detail load must handle the 404s (not just one of them)');
        /* 内核 lastResult 必须保持旧口径（答复正文前 500 字），不能换成 160 字的摘要：
           移动端「结果」页签整段渲染它，桌面端任务卡靠它找 [GOAL_ACHIEVED]。 */
        assert.ok(/task\.last_result = Some\(last_result_text\.chars\(\)\.take\(500\)\.collect\(\)\)/.test(kernelTask)
            && /let last_result_text = if run\.answer\.trim\(\)\.is_empty\(\)/.test(kernelTask),
            'kernel lastResult must stay the first 500 chars of the ANSWER (not the 160-char summary)');

        /* ⑦ 12 语言词条：键集合齐全 + 具名占位符一致（{n}/{d}）。 */
        const langs = ['zh-Hans', 'zh-Hant', 'en', 'de', 'ja', 'ru', 'el', 'es', 'fr', 'pt', 'ro', 'vi'];
        const need = ['title', 'empty', 'loading', 'loadFailed', 'detailFailed', 'justNow', 'runningHint',
            'statusCompleted', 'statusInterrupted', 'statusError', 'statusRunning', 'iteration', 'duration',
            'goalAchieved', 'prompt', 'result', 'noResult', 'steps', 'stepsEmpty', 'open'];
        const base = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', 'zh-Hans.json'), 'utf8'));
        const ph = (v) => (v.match(/\{[A-Za-z]+\}/g) || []).sort().join(',');
        for (const l of langs) {
            const pack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', l + '.json'), 'utf8'));
            for (const k of need) {
                const key = 'scheduled.runs.' + k;
                assert.ok(typeof pack[key] === 'string' && pack[key].length > 0,
                    l + '.json is missing ' + key + ' (runs sheet / task card would show the raw key)');
                assert.equal(ph(pack[key]), ph(base[key]),
                    l + '.json ' + key + ' placeholder mismatch vs zh-Hans');
            }
        }
        console.log('PASS  scheduled-runs(mobile+kernel+relay): 定时任务改为「运行记录」——内核 /scheduled/history（轻量索引 + running）与 /scheduled/run（单次详情）两条 GET、device_link 与 admin 两处中转白名单同时放行；移动端新增 app-scheduled-runs-sheet（列表 → 点开某一次的执行详情：指令/答复全文/工具步骤，四个状态三档徽标 + 运行中占位卡 + 4s 轮询 + 在途代次守卫），任务卡与结果卡点击进入、⋯ 菜单补「运行记录」、返回键先关弹层；内核每轮注入【上次执行结果】携带上次执行结果；12 语言 20 词条补齐');
    }

    // ===== 移动端「电脑控制」入口与风险确认（2026-12-17 code review）=====
    // 时序/状态归属类缺陷由 build/sim-computer-use.cjs 的行为级仿真覆盖（12 场景）；
    // 这里只钉「形态」：入口接线、护栏不被绕过、失败必须可见、白名单两端同步。
    {
        const root = path.join(__dirname, '..', '..');
        const plusSheet = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
        const deviceLink = fs.readFileSync(path.join(root, 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        const adminGo = fs.readFileSync(path.join(root, 'gourd-work-admin', 'controller', 'gwork.go'), 'utf8');
        const kernelMod = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        const sched = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
        const chat = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-chat', 'app-chat.uvue'), 'utf8');
        const plusCode = plusSheet.slice(plusSheet.indexOf('<script'), plusSheet.indexOf('</script>'));

        /* ① 入口必须真的接上（首页 + 对话页），定时任务面板必须整行隐藏（内核 scheduled/add 无此入参）。 */
        assert.ok(/:show-computer="true"/.test(homeSrc) && /:show-computer="true"/.test(chat),
            '首页与对话页都必须挂 show-computer=true（否则手机上根本看不到电脑控制入口）');
        assert.ok(/:show-computer="false"/.test(sched),
            '定时任务面板必须 show-computer=false：内核 scheduled/add 没有电脑控制入参，不给点了没反应的假入口');
        assert.ok(/<view v-if="showComputer" class="app-plus__opt"[^>]*>/.test(plusSheet),
            '入口行必须由 showComputer 控制');

        /* ② 打开必须过风险确认：勾选 + 有会话 + 在线 + 内核支持，四者缺一不可，且模板上必须真的禁用。 */
        assert.ok(/computerAck\.value && hasSession\.value && deviceOnline\.value && computerSelectable\.value/.test(plusCode),
            'canTurnOn 必须同时要求勾选/有会话/在线/内核支持');
        assert.ok(/if \(!canTurnOn\.value\) return/.test(plusCode),
            'onComputerOn 必须有 canTurnOn 兜底（按钮置灰之外再挡一层）');
        /* 【2026-12-20 用户报障「电脑控制在移动端完全无法选中」】旧实现用 rice-checkbox
           v-model="computerAck"：该组件真机手势打不进来（登录页协议勾选框同一现象），
           computerAck 永远 false → 开启按钮永远灰着。改为自绘勾选行（整行 @click），
           这里钉住「勾选态必须由可点行驱动、勾选视觉必须跟 computerAck 走」。 */
        assert.ok(/@click="onToggleAck"/.test(plusSheet) && /home.computer.ack/.test(plusSheet)
            && /computerAck \? 'app-plus__cp-ack-box--on'/.test(plusSheet)
            && /function onToggleAck\(\): void \{\s+computerAck\.value = !computerAck\.value\s+\}/.test(plusCode)
            && !/<rice-checkbox/.test(plusSheet),
            '必须渲染可点的风险确认勾选行（自绘，真机可点；不得回退到 rice-checkbox）');
        /* 勾选态每次进入都要清零：确认是「这一次开启」的授权，上一轮勾过不能替这一轮背书。 */
        assert.ok(/computerAck\.value = false/.test(plusCode) && /function resetSearch\(\)/.test(plusCode)
            && /resetSearch\(\)[\s\S]{0,80}?openView|openView\(next: SheetView\): void \{[\s\S]{0,80}?resetSearch\(\)/.test(plusCode),
            '进入二级页 / 返回一级 / 重开弹层都必须经 resetSearch 清掉勾选态');

        /* ③ 失败必须可见：移动端 2026-11-30 起禁用 toast，hook 的 console.warn 用户看不见。
              未受理时上方三条 hint 已经解释了原因，不得再弹「切换失败」造成误导。 */
        assert.ok(/const computerError: Ref<string> = ref<string>\(''\)/.test(plusCode)
            && /v-if="computerError\.length > 0"/.test(plusSheet),
            '必须有行内错误位（禁用 toast 后失败只能落在这里）');
        assert.ok(/let accepted: boolean = false/.test(plusCode) && /accepted = true/.test(plusCode),
            '未受理时 hook 会同步回调 onDone(false)：必须用「先置 false 的 let」，'
            + '否则回调里读到尚未初始化的 const 会抛 TDZ ReferenceError');
        assert.ok(/if \(accepted\) computerError\.value = t\('home\.computer\.failed'\)/.test(plusCode),
            '只有「受理后失败」才报通用失败文案；未受理时原因已由 readonly/needSession/deviceOffline 提示');
        /* 【2026-12-20 codereview 更新】成功才回一级页，且回一级页必须延后一帧（returnToMainAfterFlush）：
           成功回调里刚写过 computerAck（勾选行的 class / 对勾 v-if 都读它），同一 flush 里再写 view='main'
           卸载整个 computer 分支 = 「置脏 + 同帧卸载」，正是 app-model-sheet 三级页实测 SIGSEGV 的组合。
           失败 / 未受理必须留在本页（否则用户点了「关闭」却像什么都没发生）。 */
        const compSubmitCode = plusCode.slice(plusCode.indexOf('function submitComputer('), plusCode.indexOf('function onComputerOn('));
        assert.ok(/if \(ok\) \{[\s\S]*?returnToMainAfterFlush\(\)[\s\S]{0,40}?return/.test(compSubmitCode)
            && !/view\.value = 'main'/.test(compSubmitCode),
            '只有成功才允许回一级页（且必须走 returnToMainAfterFlush 延后一帧）；未受理/失败必须留在本页');
        assert.ok(/if \(computerBusy\.value\) return/.test(plusCode) && /:disabled="computerBusy"/.test(plusSheet),
            '提交在途必须禁用（连点会让第二次提交读到已乐观翻转的 prev，回滚值失真）');

        /* ④ 白名单两端必须同步：后台 gwork.go 与设备侧 device_link.rs 差一条就是 403。
              逐条比对两份名单，不允许任何一侧单独增删。 */
        const goBlock = adminGo.slice(adminGo.indexOf('var gworkPathWhitelist'), adminGo.indexOf('\n}', adminGo.indexOf('var gworkPathWhitelist')));
        const rsBlock = deviceLink.slice(deviceLink.indexOf('const ALLOWED_PATHS'), deviceLink.indexOf('];', deviceLink.indexOf('const ALLOWED_PATHS')));
        const goPaths = [...goBlock.matchAll(/"(\/web[^"]+)"/g)].map((m) => m[1]);
        const rsPaths = [...rsBlock.matchAll(/"(\/web[^"]+)"/g)].map((m) => m[1]);
        assert.ok(goPaths.includes('/web/chat/computer/select') && rsPaths.includes('/web/chat/computer/select'),
            '/web/chat/computer/select 必须在后台与设备侧两份白名单里');
        assert.deepEqual(goPaths.filter((p) => !rsPaths.includes(p)), [],
            '后台白名单里有设备侧没有的路径 → 移动端请求在设备侧被 403');
        assert.deepEqual(rsPaths.filter((p) => !goPaths.includes(p)), [],
            '设备侧白名单里有后台没有的路径 → 请求在后台就被 403');
        assert.deepEqual(goPaths.filter((p, i) => goPaths.indexOf(p) !== i), [], '后台白名单不得有重复项');

        /* ⑤ 内核侧契约：fail-closed 解析（只有显式肯定值才开启）+ 关闭时必须释放键鼠并清截图注册表。 */
        assert.ok(/route\("\/web\/chat\/computer\/select", post\(chat_computer_select\)\)/.test(kernelMod),
            '内核必须注册 /web/chat/computer/select');
        assert.ok(/"true" \| "1" \| "on" \| "yes"/.test(kernelMod),
            '内核必须 fail-closed：只有显式肯定值才开启，任何无法识别的值都不得打开');
        assert.ok(/crate::tools::computer::set_live\(&form\.session_id, enabled\)/.test(kernelMod)
            && /crate::computer::imp::release_all\(\)\.await/.test(kernelMod),
            '关闭必须立刻改 live 表（否则在途 run 仍能继续驱动键鼠）并释放所有按住的键鼠');

        console.log('PASS  computer-use(mobile+relay+kernel): 移动端电脑控制入口接线（首页/对话页接上、定时任务面板整行隐藏）、风险确认护栏（勾选+会话+在线+内核支持四者缺一不可、勾选每次重置）、失败可见（行内错误 + 受理/未受理分流 + TDZ 防护 + 在途禁用）、后台与设备侧白名单逐条一致、内核 fail-closed 解析与关闭即释放键鼠；时序类缺陷由 build/sim-computer-use.cjs 行为级仿真覆盖');
    }

    /* ===== 53) 移动端「技能/连接器详情 + 连接器授权」（2026-12 用户报障：手机上装完没法授权）
     * 四件事必须钉死：①卡片点击真的能开详情；②授权状态/令牌/OAuth 全走内核既有端点，
     * 且按 ok 布尔判成败（内核这套接口**不走** {code,data} 信封，用 code==200 判会把
     * 每一次成功都当失败）；③明文令牌不许留内存；④设备码流的验证页要有可点入口。 */
    {
        const cdet = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-connector-detail-sheet', 'app-connector-detail-sheet.uvue'), 'utf8');
        const discTs = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-discover.ts'), 'utf8');
        const connPage = fs.readFileSync(path.join(__dirname, '..', 'pages', 'discover-connectors', 'index.uvue'), 'utf8');
        const skillPage = fs.readFileSync(path.join(__dirname, '..', 'pages', 'discover-skills', 'index.uvue'), 'utf8');
        const devLink = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        const admGo = fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work-admin', 'controller', 'gwork.go'), 'utf8');

        // 53-a) 卡片点击必须开详情（此前点了没反应，用户只能跑去电脑端）
        assert.ok(connPage.indexOf('<app-connector-detail-sheet') > 0, '连接器页必须挂上详情弹层');
        assert.ok(skillPage.indexOf('<app-skill-detail-sheet') > 0, '技能页必须挂上详情弹层');
        for (const opener of ['onOpenCli(', 'onOpenInstalled(', 'onOpenMarket(']) {
            assert.ok(connPage.indexOf(opener) > 0, '连接器卡片点击必须开详情：' + opener + ' 缺失');
        }
        assert.ok(skillPage.indexOf('onOpenDetail(') > 0, '技能卡片必须可点开详情（onOpenDetail）');

        // 53-b) 授权类端点判成败必须看 ok 布尔，不能看 code==200（内核 mcp_auth_api 不用信封）
        const authOkBlock = discTs.slice(discTs.indexOf('function authOk('), discTs.indexOf('function authError('));
        assert.ok(authOkBlock.length > 0, 'gwork-discover.ts 必须有 authOk(body)');
        assert.ok(authOkBlock.indexOf("body['ok'] === true") > 0, 'authOk 必须按 ok 布尔判定（不得用 code==200）');
        for (const pair of [
            ['fetchConnectorAuthState', '/web/settings/mcp/auth/state'],
            ['saveConnectorToken', '/web/settings/mcp/auth/token'],
            ['startConnectorOAuth', '/web/settings/mcp/auth/start'],
            ['startConnectorDeviceAuth', '/web/settings/mcp/auth/device/start'],
            ['pollConnectorAuthStatus', '/web/settings/mcp/auth/status'],
            ['cancelConnectorAuth', '/web/settings/mcp/auth/cancel'],
            ['clearConnectorCredential', '/web/settings/mcp/auth/clear']
        ]) {
            const at = discTs.indexOf('export async function ' + pair[0] + '(');
            assert.ok(at > 0, 'gwork-discover.ts 必须导出 ' + pair[0]);
            const fnBody = discTs.slice(at, at + 900);
            assert.ok(fnBody.indexOf("'" + pair[1] + "'") > 0, pair[0] + ' 必须打 ' + pair[1]);
        }

        // 53-c) 明文令牌不进内存/日志：保存成功后立刻清空输入框
        const saveTok = cdet.slice(cdet.indexOf('function onSaveToken('), cdet.indexOf('/* ---------- oauth 型'));
        assert.ok(saveTok.length > 0, '组件必须有 onSaveToken');
        assert.ok(saveTok.indexOf("tokenInput.value = ''") > 0, '保存令牌成功后必须立刻清空输入框（明文不留内存）');
        assert.ok(!/console\.(log|warn|error)\([^)]*[Tt]oken/.test(cdet), '组件不得把令牌写日志');

        // 53-d) 设备码流（RFC 8628）：验证页必须有可点入口，否则用户拿到验证码也没地方输
        assert.ok(cdet.indexOf('onOpenVerify') > 0, '设备码流必须有「打开授权页」处理函数');
        assert.ok(cdet.indexOf("discover.authOpenPage") > 0, '设备码流必须渲染「打开授权页」入口（verificationUri 不能只取不用）');
        const zhPack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', 'zh-Hans.json'), 'utf8'));
        assert.ok(typeof zhPack['discover.authOpenPage'] === 'string' && zhPack['discover.authOpenPage'].length > 0,
            'discover.authOpenPage 必须在语言包里');

        // 53-e) 浏览器 OAuth 的回调落在**桌面内核**的 127.0.0.1 回环上 → 手机开浏览器也收不到，
        //       必须由设备侧代开桌面端系统浏览器。这条链路断了，手机上点「登录授权」永远超时。
        assert.ok(devLink.indexOf('fn open_auth_url_on_desktop(') > 0, 'device_link.rs 必须由设备侧代开系统浏览器');
        assert.ok(devLink.indexOf('open_auth_url_on_desktop(&req.path, res.status, &res.body)') > 0,
            '转发内核响应后必须调用 open_auth_url_on_desktop（否则手机上点「登录授权」没人开浏览器）');
        assert.ok(devLink.indexOf('DESKTOP_APP.set(app.clone())') > 0, 'start(app) 必须把 AppHandle 存进 DESKTOP_APP');
        assert.ok(devLink.indexOf('pub(crate) fn oauth_url_from_res(') > 0, 'oauth_url_from_res 必须存在（单测锚点）');
        assert.ok(devLink.indexOf('fn oauth_url_from_res_accepts_only_https_success(') > 0,
            '必须有 oauth_url_from_res 的单测钉住「只认 https + ok:true」');

        // 53-f) 授权端点必须在后台与设备侧两份白名单里逐条存在（少一条就是 403）
        const goFrom = admGo.indexOf('var gworkPathWhitelist');
        const goBlock = admGo.slice(goFrom, admGo.indexOf('\n}', goFrom));
        const rsFrom = devLink.indexOf('const ALLOWED_PATHS');
        const rsBlock = devLink.slice(rsFrom, devLink.indexOf('];', rsFrom));
        for (const authPath of ['/web/settings/mcp/auth/state', '/web/settings/mcp/auth/start', '/web/settings/mcp/auth/device/start',
            '/web/settings/mcp/auth/status', '/web/settings/mcp/auth/cancel', '/web/settings/mcp/auth/token', '/web/settings/mcp/auth/clear']) {
            assert.ok(goBlock.indexOf('"' + authPath + '"') > 0, '后台白名单缺 ' + authPath);
            assert.ok(rsBlock.indexOf('"' + authPath + '"') > 0, '设备侧白名单缺 ' + authPath);
        }

        // 53-g) 详情接口与授权状态各自独立取数，弹层打开即拉（已安装才有授权区）
        assert.ok(discTs.indexOf('export async function fetchConnectorDetail(') > 0, 'gwork-discover.ts 必须导出 fetchConnectorDetail');
        assert.ok(discTs.indexOf('export async function fetchSkillDetail(') > 0, 'gwork-discover.ts 必须导出 fetchSkillDetail');
        assert.ok(discTs.indexOf('mcp/market/detail') > 0, '连接器详情必须走内核 market/detail');
        assert.ok(discTs.indexOf('skills/detail') > 0, '技能详情必须走内核 skills/detail');
        assert.ok(cdet.indexOf('v-if="serverName.length > 0 && authLoaded"') > 0,
            '授权区只能在「已安装 + 授权状态已到」时渲染（未安装时按落盘名查授权必错）');

        console.log('PASS  discover-detail-auth(mobile+desktop): 技能/连接器卡片点击开详情（介绍 + 官方 readme）；授权区走内核既有端点（state/token/start/device/status/cancel/clear）且按 ok 布尔判成败；明文令牌保存后立即清空；设备码流补「打开授权页」入口；浏览器 OAuth 由设备侧代开桌面端系统浏览器（回调落桌面 127.0.0.1 回环，手机自己收不到）+ oauth_url_from_res 单测钉住只认 https；授权端点逐条在后台与设备侧白名单里');
    }

    /* ===== 54) 【2026-12-20 用户报障「选模型 / 切思考强度闪退到新的对话页面」】真因与回归锁 =====
       真机（MuMu 模拟器，0.0.47 包）稳定复现 4 次，logcat / tombstone 四次同一栈：
         Fatal signal 11 (SIGSEGV) in tid CDOMThread, fault addr 0x0 / 0xdead1007
           vue::dynamic_adapter::TemplateRenderElementSharedDataFieldTracker::Track(IUniDynamicSharedData const&, int)
           ← vue::dynamic::TemplateRender::RenderInstructionRange
           ← vue::RenderEffect ← vue::reactivity::ReactiveEffect::run ← vue::shared::UniSharedDataPage::FlushJobs
       崩溃后进程被系统杀掉重启 → 落到欢迎页（= 用户看到的「闪退到新的对话页面」）。
       真因：三级页（思考强度 / 上下文窗口）改前共用同一个 `v-else` 分支，其 v-for 数据源 `optionRows`
       与选中值 `optionCurrent` 是「按 view 三元切换」的 computed。点选时 onPickOption 先 emit('change')
       （宿主 env.setModelConfig → applyModelConfig → syncOptionsForModel 同步改写 thinkValue 并把
       thinkLevels 换成新数组），同一同步 tick 里再写 view='config' → 同一次 FlushJobs 里
       「v-for 的依赖被置脏」+「v-if 分支卸载」叠在一起，vapor 渲染层对已销毁元素做 Track → 空指针。
       修法三条（缺一不可，按顺序钉死）：
         ① 三级页拆成 think / context 两个独立分支，v-for 直连 thinkList / contextList，
            选中值直连 currentThink / currentContext，都不再依赖 view；
         ② 点选后回配置页（view='config'）必须延后到 nextTick（数据帧与卸载帧分离）；
         ③ syncOptionsForModel 内容等价时不替换 thinkLevels 数组引用（去掉无谓的 v-for 全量重建）。 */
    {
        // 注释（含模板里的 <!-- ... --> 说明块）必须一并去掉：本次修复的说明文字里就提到
        // optionRows / optionCurrent，不去掉的话禁令会打在注释上（假红）。
        const modelCode54 = stripComments(fs.readFileSync(
            path.join(__dirname, '..', 'components', 'app-model-sheet', 'app-model-sheet.uvue'), 'utf8'))
            .replace(/<!--[\s\S]*?-->/g, '');
        const tpl54 = modelCode54.slice(0, modelCode54.indexOf('</template>'));

        // ① 不得再有按 view 三元切换的 optionRows / optionCurrent，三级页必须两个独立分支直连数据源
        assert.ok(!/optionRows|optionCurrent/.test(modelCode54),
            'the third-level option list must not go through a view-switched computed (the vapor Track crash)');
        assert.ok(!/v-else class="app-model__options"/.test(tpl54),
            'think / context must not share one v-else options branch anymore');
        assert.ok(/<view v-else-if="view === 'think'" class="app-model__options">[\s\S]{0,400}?v-for="item in thinkList"/.test(tpl54)
            && /v-for="item in thinkList"[\s\S]{0,300}?item\.value === currentThink[\s\S]{0,120}?onPickThink\(item\.value\)/.test(tpl54),
            'the think branch must bind v-for to thinkList / currentThink and call onPickThink directly');
        assert.ok(/<view v-else-if="view === 'context'" class="app-model__options">[\s\S]{0,400}?v-for="item in contextList"/.test(tpl54)
            && /v-for="item in contextList"[\s\S]{0,300}?item\.value === currentContext[\s\S]{0,120}?onPickContext\(item\.value\)/.test(tpl54),
            'the context branch must bind v-for to contextList / currentContext and call onPickContext directly');

        // ② 点选后切回配置页必须延后一帧（同一 tick 里「置脏 + 卸载」就是崩溃组合）
        const pickThink54 = extractBlockFrom(modelCode54, 'function onPickThink(');
        const pickContext54 = extractBlockFrom(modelCode54, 'function onPickContext(');
        assert.ok(/goBackToConfigAfterFlush\(\)/.test(pickThink54) && /goBackToConfigAfterFlush\(\)/.test(pickContext54),
            'onPickThink / onPickContext must route the view switch through goBackToConfigAfterFlush');
        assert.ok(!/view\.value = 'config'/.test(pickThink54) && !/view\.value = 'config'/.test(pickContext54),
            'picking an option must NOT write view in the same tick as emit(change) (same-flush unmount crashes the vapor renderer)');
        const back54 = extractBlockFrom(modelCode54, 'function goBackToConfigAfterFlush(');
        assert.ok(/nextTick\(/.test(back54) && /view\.value = 'config'/.test(back54),
            'goBackToConfigAfterFlush must defer view = config to nextTick');
        assert.ok(/import \{ computed, nextTick, ref, watch \} from 'vue'/.test(modelCode54),
            'nextTick must be imported from vue');

        // ③ syncOptionsForModel 内容等价时保持数组引用（否则每次点选都全量重建 v-for）
        const envCode54 = stripComments(envHook);
        assert.ok(/function sameThinkLevels\(a: LevelOption\[\], b: LevelOption\[\]\): boolean/.test(envCode54),
            'useRunEnv must keep a sameThinkLevels comparator for the think level table');
        assert.ok(/if \(!sameThinkLevels\(thinkLevels\.value, nextLevels\)\) thinkLevels\.value = nextLevels/.test(envCode54)
            && !/^\s*thinkLevels\.value = buildThinkLevels\(/m.test(envCode54),
            'syncOptionsForModel must only replace thinkLevels when the level table really changed');

        console.log('PASS  model-sheet-third-level-crash(mobile): think/context option pages are independent branches bound directly to thinkList/contextList + currentThink/currentContext (no view-switched computed), picking defers view=config to nextTick (dirty v-for + unmount in one flush was the vapor Track SIGSEGV), and syncOptionsForModel keeps the thinkLevels array identity when the table is unchanged');
    }

    /* ===== 55) 【2026-12-20 用户报障 ② 思考等级的显示和桌面端有的不一样 / ③ 第二屏加载像是拉全部消息、消息一多就卡死】 ===== */
    {
        /* ② THINK_LABEL_KEYS 必须覆盖内核 reasoning.rs 词表全码：旧表缺 none / on，
           内核给 DeepSeek、Gemini 2.5、豆包等下发 ["none","low","high","max"] 这类档位表时
           thinkLabel 找不到 key 就兜底返回原始码 —— 移动端下拉里直接显示「none」，
           桌面端显示「关闭」。并且 12 语种文案必须与桌面端 history.thinking.* 逐条同值。 */
        const envCode55 = stripComments(envHook);
        for (const code of ['auto', 'none', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
            assert.ok(new RegExp("\\b" + code + ": 'model\\.think\\." + code + "'").test(envCode55),
                'THINK_LABEL_KEYS must map ' + code + ' → model.think.' + code + '（缺码会兜底显示原始协议码，桌面端显示中文档位名）');
        }
        const pcMap55 = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW', en: 'en', de: 'de', el: 'el', es: 'es', fr: 'fr', ja: 'ja', pt: 'pt', ro: 'ro', ru: 'ru', vi: 'vi' };
        for (const f of langFiles) {
            const mLang = f.replace('.json', '');
            const mob55 = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
            const pc55 = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'ui', 'locales', pcMap55[mLang] + '.json'), 'utf8'));
            const pct55 = pc55.history != null ? pc55.history.thinking : null;
            assert.ok(pct55 != null, 'desktop locale must carry history.thinking for ' + mLang);
            for (const code of ['auto', 'none', 'on', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
                assert.equal(mob55['model.think.' + code], pct55[code].label,
                    mLang + ': model.think.' + code + ' 必须与桌面端 history.thinking.' + code + '.label 同值');
                assert.equal(mob55['model.think.' + code + 'Desc'], pct55[code].desc,
                    mLang + ': model.think.' + code + 'Desc 必须与桌面端 history.thinking.' + code + '.desc 同值');
            }
        }

        /* ③ 第二屏卡死：四条热路径的不变量（每一条都是 O(块数²) / 每帧全量重建 → 亿级操作，UI 线程长时间阻塞）。
           回放实测第二屏一页 25,928 帧（work-mw6lx7wo rounds=8&beforeSeq=113783）：
             · pruneEmptyBatchHeads 旧实现每个已收口盖子都全量扫 blocks（5,669 次调用 / 内层 2.96 亿次比较）
             · previewOf 旧实现每帧 text.split('\n').filter(...) 切分整段累积正文（24,223 次 / 约 4 亿字符）
             · clearRetryBlocks / sinkChangesBlocks 旧实现每帧无条件重建整份 blocks 数组
           不变量：全部改成「先零分配扫一遍，没有就早退」；语义与旧口径逐项等价。 */
        const convSrc55 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useConversations.ts'), 'utf8');
        const prune55 = extractBlockFrom(convSrc55, 'function pruneEmptyBatchHeads(msg: ChatMessage)');
        assert.ok(/memberCounts/.test(prune55) && !/msg\.blocks\.forEach\(\(head/.test(prune55),
            'pruneEmptyBatchHeads 必须单趟统计（成员计数 map），不得对每个盖子再全量扫一遍 blocks（O(盖子数 × 块数)）');
        const preview55 = extractBlockFrom(convSrc55, 'function previewOf(text: string, last: boolean)');
        assert.ok(/indexOf\('\\n'/.test(preview55) && /lastIndexOf\('\\n'/.test(preview55)
            && !/text\.split\('\\n'\)/.test(preview55),
            'previewOf 必须逐行扫到第一/最后一条可见行即止，不得每帧把整段累积正文 split 切分（O(L²)）');
        const retry55 = extractBlockFrom(convSrc55, 'function clearRetryBlocks(msg: ChatMessage)');
        assert.ok(/if \(!hasRetry\) return/.test(retry55),
            'clearRetryBlocks 必须先扫「有没有 retry 块」，没有直接返回（不得每帧重建整份 blocks）');
        const sink55 = extractBlockFrom(convSrc55, 'function sinkChangesBlocks(msg: ChatMessage)');
        assert.ok(/if \(firstCard < 0\) return/.test(sink55),
            'sinkChangesBlocks 必须先扫「有没有变更卡」，没有直接返回（不得每帧 new 两个数组全量 push）');

        console.log('PASS  think-level-parity + second-screen-hotpath(mobile): THINK_LABEL_KEYS 覆盖内核全码（none/on 补齐后不再裸露协议码），12 语种档位名/描述与桌面端 history.thinking.* 逐条同值；第二屏热路径四条不变量（盖子清道夫单趟 / 预览逐行扫描 / retry 清道夫与变更卡下沉先扫后重建）钉死，杜绝 O(块数²) 与每帧全量重建');
    }

    // ===== 定时任务「编辑 / 启用·停用」（2026-12-20 用户报障：移动端只能新建，不能编辑、不能启用）=====
    {
        const root = path.join(__dirname, '..', '..');
        const kernelTask = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'scheduled_task.rs'), 'utf8');
        const kernelLoopApi = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'server', 'scheduled_api.rs'), 'utf8');
        const kernelMod = fs.readFileSync(path.join(root, 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        const deviceLink = fs.readFileSync(path.join(root, 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');
        const adminGo = fs.readFileSync(path.join(root, 'gourd-work-admin', 'controller', 'gwork.go'), 'utf8');
        const sched = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');
        const discover = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-discover.ts'), 'utf8');
        const sheetSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-scheduled-task-sheet', 'app-scheduled-task-sheet.uvue'), 'utf8');

        /* ① 中转白名单：scheduled/update 必须在设备侧与后台**同时**放行（缺任一端 = 403 拦在那一端）。
              旧口径刻意不放行 scheduled/update（「编辑留给桌面端」），正是本缺陷的一环。 */
        assert.ok(/ALLOWED_PATHS[\s\S]*?"\/web\/chat\/scheduled\/update"/.test(deviceLink),
            'device_link ALLOWED_PATHS 必须放行 /web/chat/scheduled/update');
        assert.ok(/gworkPathWhitelist[\s\S]*?"\/web\/chat\/scheduled\/update"/.test(adminGo),
            'admin gworkPathWhitelist 必须同步放行 /web/chat/scheduled/update');

        /* ② 内核：路由在 + ScheduledUpdateForm 收 startAt/expireAt（此前 update 侧根本没有这两个字段，
              编辑「有效期」= 保存成功但 patch 被静默丢弃），update 的 patch 也必须真的落到任务上。 */
        assert.ok(/\/web\/chat\/scheduled\/update",\s*post\(scheduled_api::update\)/.test(kernelMod),
            'kernel must expose POST /web/chat/scheduled/update');
        assert.ok(/rename = "startAt"[\s\S]{0,200}pub start_at: Option<String>/.test(kernelLoopApi)
            && /rename = "expireAt"[\s\S]{0,200}pub expire_at: Option<String>/.test(kernelLoopApi),
            'ScheduledUpdateForm 必须收 startAt / expireAt（optional patch：缺字段=不改，空串=清除/恢复默认）');
        assert.ok(/parse_from_rfc3339\(&raw\)/.test(kernelLoopApi),
            'scheduled_api::update 的 startAt / expireAt 非空值必须走 RFC3339 校验（非法 400，不静默丢弃）');
        assert.ok(/patch\.get\("startAt"\)/.test(kernelTask) && /patch\.get\("expireAt"\)/.test(kernelTask),
            'scheduled_task::update 的 patch 必须落 startAt / expireAt（否则表单改了任务仍按旧窗口跑）');

        /* ③ 移动端数据层：ScheduledTaskRow 要能回填任务级设置，且 mcpServers 必须区分 null（未设置/全开）
              与 []（一个都不给）—— 用 [] 偷换 null 会悄悄收窄老任务的能力。 */
        assert.ok(/export async function updateScheduledTask\(taskId: string, task: NewScheduledTask\)/.test(discover)
            && /'\/web\/chat\/scheduled\/update'/.test(discover),
            'gwork-discover 必须导出 updateScheduledTask 并 POST /web/chat/scheduled/update');
        const updateFn = discover.slice(discover.indexOf('export async function updateScheduledTask'));
        for (const field of ['taskId=', 'prompt=', 'name=', 'intervalMinutes=',
            'modelName=', 'thinkingDepth=', 'contextLength=', 'mcpServers=', 'maxIterations=']) {
            assert.ok(updateFn.includes(field), 'updateScheduledTask 必须显式提交 ' + field + '（内核是 optional patch，缺字段=不改）');
        }
        // 【2026-12-24】有效期已与桌面端对齐：表单不再编辑，空串必须省略。
        // 无条件拼 startAt=/expireAt= 会把空串当成「清除」，expireAt 空串会把窗口重置成 now+7 天。
        assert.ok(/if \(task\.startAt\.length > 0\) form \+= '&startAt='/.test(updateFn)
            && /if \(task\.expireAt\.length > 0\) form \+= '&expireAt='/.test(updateFn),
            'updateScheduledTask 的 startAt/expireAt 必须非空才传（空串=不改既有窗口）');
        assert.ok(/mcpServers: string\[\] \| null/.test(discover) && /function strListOf\(/.test(discover),
            'ScheduledTaskRow.mcpServers 必须是 string[] | null（缺失/null → null，不能回落成 []）');

        /* ④ 页面：菜单必须有「编辑」与「启用/停用」两项（旧菜单只有 立即执行/运行记录/删除），
              启停走早已放行却从未被调用的 toggleScheduledTask；编辑与新建共用一张表单，靠 editingId 分流到 update。 */
        assert.ok(/value: 'edit'/.test(sched) && /value: 'toggle'/.test(sched),
            '定时任务卡片 ⋯ 菜单必须新增「编辑」与「启用/停用」两项');
        assert.ok(/toggleScheduledTask\(task\.id\)/.test(sched), '菜单「启用/停用」必须调用 toggleScheduledTask（scheduled/toggle）');
        assert.ok(/paused \? 'scheduled\.menuEnable' : 'scheduled\.menuDisable'/.test(sched),
            '启用/停用文案必须按任务当前 enabled 态切换，不能写死');
        assert.ok(/tasks\.value\[i\]\.enabled = enabled[\s\S]{0,400}tasks\.value = tasks\.value\.slice\(\)/.test(sched),
            '启停后的就地更新必须紧跟一次整数组赋值（uvue 列表重渲染由顶层 ref 赋值驱动，深层属性改动不保证触发，改了也不刷新）');
        assert.ok(/function onOpenEdit\(task: ScheduledTaskRow\)/.test(sched)
            && /updateScheduledTask\(target, task\)/.test(sched),
            '编辑必须走 onOpenEdit 回填 + updateScheduledTask 提交');
        /* 【2026-12-23 内核改 fail-closed 后同步】「未设置（null）= 放行全部」那一态已废止：
               null 与 [] 都是「一个连接器都不给」。编辑态回填必须照任务自己的选集（null 按空选集回填），
               并把 scheduledConnectorsDirty 置真，免得打开 ＋ 面板时被聊天输入框的勾选覆盖。 */
        assert.ok(/if \(task\.mcpServers != null\) \{[\s\S]{0,120}?scheduledConnectors\.value = states/.test(sched),
            '编辑态连接器必须按任务自己的选集回填（null 按空选集回填 = fail-closed 后唯一正确的「未设置」语义）');
        assert.ok(/scheduledConnectorsDirty\.value = true/.test(sched),
            '编辑态回填后必须置 scheduledConnectorsDirty，防止 ＋ 面板把聊天输入框的勾选覆盖过来');
        // 【2026-12-24】有效期控件已去掉（桌面端没有这一栏）。页面不得再回填 startAt/expireAt，
        // 否则编辑保存会把既有窗口当成「用户清空」再提交。
        assert.ok(!/rfc3339ToLocalDate\(task\.startAt\)/.test(sched) && !/initial-start-date/.test(sched),
            '定时任务页不得再回填有效期（表单已与桌面端对齐，不再编辑 startAt/expireAt）');

        /* ⑤ 弹层：同一张表单支持编辑态（标题/按钮文案 + 初值回填），不是另起一张只读页。
              【2026-12-24】频率档与桌面端对齐：每天 / 按间隔 / Cron，星期改成多选胶囊，
              时刻用自绘 picker-view。rice-datetime-picker 在暗色下选中条几乎看不见，
              rice-action-sheet 的单选「每天/工作日/周一…」也表达不了桌面端的任意子集。 */
        assert.ok(/value: 'daily'/.test(sheetSrc) && /value: 'interval'/.test(sheetSrc) && /value: 'cron'/.test(sheetSrc),
            '频率三档必须是 daily / interval / cron（与桌面端同口径，不再是 cycle / once）');
        assert.ok(!/<rice-datetime-picker/.test(sheetSrc) && !/<rice-action-sheet/.test(sheetSrc),
            '创建表单的时刻/星期不得再走 rice-datetime-picker / rice-action-sheet（注释里提到组件名不算）');
        assert.ok(/<picker-view /.test(sheetSrc) && /scheduled-sheet__days/.test(sheetSrc),
            '时刻必须是自绘 picker-view，星期必须是多选胶囊');
        assert.ok(!/scheduled\.validity/.test(sheetSrc) && !/mode == 'once'/.test(sheetSrc),
            '有效期区块与单次档必须去掉（桌面端没有这两项）');
        assert.ok(/editing: boolean/.test(sheetSrc) && /props\.editing \? 'scheduled\.editTitle'/.test(sheetSrc),
            'app-scheduled-task-sheet 必须支持 editing 态（标题切「编辑定时任务」）');
        assert.ok(/initial-name/.test(sched) && /initial-prompt/.test(sched) && /initial-cron/.test(sched),
            '页面必须把待编辑任务的原值传给弹层（initial-* 属性）');

        /* ⑤-b 回填必须「原排期表达不了就原样回写」，且**空 cron 也算一种原排期**。
              【codereview 2026-12-20 · P1】纯间隔任务（内核 `cron: None`，按 intervalMinutes 跑；
              桌面端老任务 / API 建的任务是这一形态，`next_delay` 明确有该回落分支）在旧实现里
              落到表单默认的 mode=cycle + time=nowLocalHm：用户只改了个任务名，触发方式就被从
              「每 5 分钟」悄悄改成「每天一次」，界面上还看不出任何异常。
              修法：rawCronHeld 标记「原排期表达不了」（rawCron 允许为空串），空 cron 回填成
              「间隔 N 分钟」并持有原排期；提交侧对「回写的空 cron」要放行 timeRequired 校验。 */
        assert.ok(/const rawCronHeld: Ref<boolean>/.test(sheetSrc) && /function holdRawSchedule\(/.test(sheetSrc),
            '弹层必须有 rawCronHeld + holdRawSchedule：原排期（含空 cron）要能原样回写');
        assert.ok(/if \(rawCronHeld\.value && scheduleUntouched\)/.test(sheetSrc),
            '提交必须按 rawCronHeld（而不是 rawCron 非空）决定回写原排期 —— 空 cron 也是一种原排期');
        assert.ok(/mode\.value = 'interval'\s*\n\s*applyIntervalMinutes\(props\.initialIntervalMinutes\)/.test(sheetSrc),
            '空 cron 的纯间隔任务必须回填成「间隔 N 分钟」控件，绝不能落到默认的每天 HH:MM');
        assert.ok(/if \(cron\.length === 0 && !cronHeld\)/.test(sheetSrc),
            'cron 为空的校验必须放行「原样回写的纯间隔任务」（否则一编辑就报「请选择时间」）');
        assert.ok(/let intervalMinutes: number = props\.editing && props\.initialIntervalMinutes > 0 \? props\.initialIntervalMinutes : 5/.test(sheetSrc),
            '任务级间隔分钟在每天/Cron 模式下要沿用原值（且只在编辑态），不能被表单默认值顺手覆盖');
        assert.ok(/const dailyDays: Ref<number\[\]>/.test(sheetSrc) && /const intervalDays: Ref<number\[\]>/.test(sheetSrc)
            && /buildDailyCron\(time\.value, dailyDays\.value\)/.test(sheetSrc)
            && /buildIntervalCron\(n, intervalDays\.value\)/.test(sheetSrc),
            '每天与间隔必须各持一套星期（桌面端是 #autoWeekdays / #autoIntervalWeekdays，共用一套会在切页签时互相覆盖）');
        assert.ok(/props\.editing && props\.initialCron\.trim\(\)\.length > 0 && scheduleUntouched/.test(sheetSrc),
            '编辑态清空 Cron 输入框不得把原表达式清成纯间隔（内核 update 对空 cron 是清除）');
        assert.ok(!/if \(rawCron\.value\.length > 0 && scheduleUntouched\)/.test(sheetSrc),
            '旧判据（rawCron 非空才算持有原排期）是纯间隔任务被改写的根因，不得复活');

        /* ⑥ 12 语种词条齐全（缺一个就是卡片菜单上一条 key 裸奔）。 */
        const localeDir = path.join(__dirname, '..', 'locale');
        const needed = ['scheduled.menuEdit', 'scheduled.menuEnable', 'scheduled.menuDisable',
            'scheduled.editTitle', 'scheduled.saving', 'scheduled.saveBtn'];
        for (const f of fs.readdirSync(localeDir).filter((n) => n.endsWith('.json'))) {
            const pack = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
            for (const k of needed) {
                assert.ok(typeof pack[k] === 'string' && pack[k].length > 0,
                    f + ' 缺少编辑/启停词条 ' + k);
            }
        }

        console.log('PASS  scheduled-edit(mobile+kernel+relay): 卡片 ⋯ 菜单补齐「编辑 / 启用·停用」；创建表单与桌面端对齐（每天 / 按间隔 / Cron，星期多选，自绘时刻滚轮，不再有单次档和有效期栏）；编辑不传 startAt/expireAt（空串在 update 侧是清除，会把窗口重置成 now+7 天）；maxIterations 显式回传 0（旧单次任务改成每天后不会跑完一轮就被销毁）');
    }

    /* ── 48. 2026-12-23 用户报障「暗色下这种弹层一点击底色就是灰白的」──
     *     真因：rice-cell 自带 hover-class="rice-cell--hover"，按下把整行刷成 rice-ui 自己的
     *     --rice-hover-color（亮色表 #f2f3f5，与自有色板不同源）→ 暗色卡片里闪一块灰白，
     *     行内近白文字（--color-text #e4e4e7）压上去几乎看不见（真机像素实测 250,244,248）。
     *     用户定稿「点击不要有什么底色」→ 弹层里点按不再有任何底色变化：
     *       ① 全仓 rice-cell 一律 :clickable="false" 关掉插件自带 hover；
     *       ② app-plus-sheet 行容器的 --press 类 + hover-class 已整体删除（原先那套「自己画按下态」
     *          的写法整段回退，别再加回来）；
     *       ③ 全仓 .uvue 模板不得再出现 hover-class。 */
    {
        // ① 全仓（components + pages）每一处 <rice-cell> 开标签都必须带 :clickable="false"
        const uvueFiles48 = [];
        const walk48 = (d) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) walk48(p);
                else if (e.name.endsWith('.uvue')) uvueFiles48.push(p);
            }
        };
        for (const dir of ['components', 'pages']) walk48(path.join(__dirname, '..', dir));
        let riceCellTags48 = 0;
        for (const f of uvueFiles48) {
            const src = fs.readFileSync(f, 'utf8');
            // 开标签匹配要跳过引号里的 '>'（:v-if="a > b" 这种）：老的 /<rice-cell[\s\S]*?>/ 会截在表达式的
            // '>' 上，把正常带 :clickable="false" 的标签判成缺属性（假红）。双引号/单引号内容整体跳过。
            const re = /<rice-cell("[^"]*"|'[^']*'|[^>"'])*>/g;
            let m;
            while ((m = re.exec(src)) !== null) {
                riceCellTags48++;
                assert.ok(/:clickable="false"/.test(m[0]),
                    path.relative(path.join(__dirname, '..'), f) + ' 的 <rice-cell> 必须 :clickable="false"'
                    + '（否则按下会用 rice-ui 的亮色 --rice-hover-color 刷出灰白块）: ' + m[0].slice(0, 90));
            }
        }
        assert.ok(riceCellTags48 >= 14,
            'rice-cell 调用点数量异常（应至少 14 处，实际 ' + riceCellTags48 + '）');

        // ② theme.scss 的 rice 变量桥接：变量仍在（rice-action-sheet 长按菜单共用），
        //    但只能维持同元素双类 —— 见 ②-b 的编译限制说明。
        const themeSrc48 = fs.readFileSync(path.join(__dirname, '..', 'styles', 'theme.scss'), 'utf8');
        assert.ok(/--rice-hover-color:\s*var\(--color-bg-hover\);/.test(themeSrc48),
            'theme.scss 必须把 --rice-hover-color 桥到 var(--color-bg-hover)（rice-ui 自带亮色 #f2f3f5 与自有色板不同源）');
        assert.ok(/--rice-action-sheet-hover-background:\s*var\(--color-bg-hover\);/.test(themeSrc48),
            'theme.scss 必须把 --rice-action-sheet-hover-background 一并桥到 var(--color-bg-hover)');

        /* ②-b 【2026-12-23 实测 · 别再改成后代选择器】uvue 的 UCSS 只支持 classname 选择器，
              后代 / 子代 / 兄弟组合器一律 Invalid selector，而且会让本地打包直接失败
              （[uts] Cannot read properties of undefined (reading '_decoded')，错误只指向 theme.scss，
              看不出是选择器问题）。所以桥接维持同元素双类（能编译、但不命中 = 死规则），
              真要 rice 跟随自有主题只能走 useTheme 给 rice 根节点补挂 themeClass 那条路（见 theme.scss 注释）。 */
        const themeCode48 = themeSrc48.replace(/\/\*[\s\S]*?\*\//g, '');   // 注释里会解释旧写法，断言只看真规则
        assert.ok(!/\.theme-(?:light|dark)\s+\.rice-theme-(?:light|dark)/.test(themeCode48),
            'theme.scss 不得写后代选择器（.theme-dark .rice-theme-dark）：UCSS 不支持组合器，会让打包在本地编译阶段直接失败');
        assert.ok(/\.theme-dark\.rice-theme-dark/.test(themeCode48) && /\.theme-light\.rice-theme-light/.test(themeCode48),
            'rice 桥接必须保持同元素双类写法（.theme-dark.rice-theme-dark）：能编译，虽不命中但不会炸包');

        /* ②-c 【2026-12-23 codereview 补漏】② 里那两个变量躺在「不命中」的同元素双类规则里（见 ②-b），
              只是意图留档，并不会真的改变 rice 组件在暗色下的取值 —— 断言它们存在等于给不了任何保护。
              rice 组件（长按菜单 rice-action-sheet、按钮 rice-button、弹窗 rice-dialog）在暗色下
              不退回灰白，真正靠的是 rice-ui 自己的 .rice-theme-dark 变量表（暗色 --rice-hover-color #3a3a3c），
              而它生效的前提是 hooks/useTheme.ts 把自有主题同步进 rice store（该 store 默认恒 light）：
              不喂它，暗色下长按菜单按下仍是亮色表 #f2f3f5 —— 就是用户看到的灰白块。这条链路此前
              零断言（断了没人知道），在此钉死：同步函数 / watch 注册 / App 启动调用 三处缺一不可。 */
        const themeHook48 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useTheme.ts'), 'utf8');
        assert.ok(/function syncRiceUi\(\): void \{[\s\S]{0,80}?setRiceUiTheme\(isDark\.value \? 'dark' : 'light'\)/.test(themeHook48),
            'useTheme.ts 必须把 isDark 同步给 rice-ui（setRiceUiTheme(isDark ? dark : light)）：rice 组件的暗色全靠它，'
            + '断掉后长按菜单 / 按钮在暗色下会退回 rice 自带亮色表（#f2f3f5 灰白）');
        assert.ok(/watch\(isDark,[\s\S]{0,80}?syncRiceUi\(\)/.test(themeHook48),
            'initTheme 必须用 watch(isDark) 把后续主题切换同步给 rice-ui（只同步一次的话，切到暗色后 rice 组件仍是亮色表）');
        assert.ok(/function initTheme\(\): void \{[\s\S]{0,400}?watch\(isDark/.test(themeHook48),
            'watch(isDark) 必须在 initTheme 里注册（晚于 dispatch 注册的话，首次启动那一次切换就漏同步了）');
        const appSrc48 = fs.readFileSync(path.join(__dirname, '..', 'App.uvue'), 'utf8');
        assert.ok(/initTheme\(\)/.test(appSrc48),
            'App.uvue 启动必须调用 initTheme()：不调 = watch 不注册 = rice 组件永远停在默认亮色表');

        // ③ app-plus-sheet：点击不要任何底色 —— 模板里不得再有 hover-class / hover-stay-time，
        //    样式里不得再有 --press 按下态；@click 必须原样留着（去掉的是底色，不是点击）。
        const plus48 = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-plus-sheet', 'app-plus-sheet.uvue'), 'utf8');
        const plusTpl48 = plus48.slice(plus48.indexOf('<template>'), plus48.lastIndexOf('</template>'))
            .replace(/<!--[\s\S]*?-->/g, '');
        assert.ok(!/hover-class/.test(plusTpl48),
            'app-plus-sheet 模板不得再出现 hover-class（用户：点击不要有什么底色；行容器的按下态已整体删除）');
        assert.ok(!/hover-stay-time/.test(plusTpl48), 'app-plus-sheet 模板不应再有 hover-stay-time（没有按下态可留）');
        assert.ok(!/&__[a-z]+--press\s*\{/.test(plus48),
            'app-plus-sheet 不得残留 --press 按下态样式（点击不要有底色）');
        // 技能选择改成和连接器一样的开关行之后，底部「完成」按钮的那一次 @click 不再需要
        // （开关自己 @change，行点击还在）。下限从 16 收到 15，再少就是真把点击删了。
        assert.ok((plusTpl48.match(/@click=/g) || []).length >= 15,
            'app-plus-sheet 模板的 @click 绑定数量异常（应 >= 15，实际 ' + (plusTpl48.match(/@click=/g) || []).length + '）：去底色不能连点击一起删');

        // ③-b 全仓 .uvue 模板一律不得再出现 hover-class（其他弹层也别把按下底色加回来）
        for (const f of uvueFiles48) {
            const src = fs.readFileSync(f, 'utf8');
            const t0 = src.indexOf('<template>');
            if (t0 < 0) continue;
            const tpl = src.slice(t0, src.lastIndexOf('</template>')).replace(/<!--[\s\S]*?-->/g, '');
            assert.ok(!/hover-class/.test(tpl),
                path.relative(path.join(__dirname, '..'), f) + ' 的模板出现了 hover-class：点击不要任何底色（暗色下会闪灰白块）');
        }

        /* ③-c rice-button type=primary 的 text-color：桥接虽是死规则，但 rice-button 的默认文字走
              --rice-text-color-white；一旦哪天桥接生效（暗色 --color-primary 近白），默认白字会浅底浅字。
              调用点自带 text-color="var(--color-text-inverse)" 是硬约定（新加 primary 按钮照抄）。 */
        const primaryBtns48 = plus48.match(/<rice-button type="primary"[\s\S]*?>/g) || [];
        assert.ok(primaryBtns48.length >= 1, 'app-plus-sheet 应保留关闭电脑控制的 primary 按钮（技能完成按钮已按连接器交互去掉）');
        for (const tag of primaryBtns48) {
            assert.ok(/text-color="var\(--color-text-inverse\)"/.test(tag),
                'rice-button type=primary 必须自带 text-color="var(--color-text-inverse)"（主色桥接万一生效，暗色是浅底，默认白字不可读）: '
                + tag.slice(0, 120));
        }

        console.log('PASS  sheet-press-feedback(mobile): rice-cell 全仓 14 处一律 :clickable="false"（关掉 rice-ui 自带 hover-class，它按自带亮色 --rice-hover-color 把整行刷成灰白）；app-plus-sheet 行容器的 --press 按下态 / hover-class 已整体删除（用户定稿：点击不要有什么底色），@click 绑定原样保留；全仓模板零 hover-class；theme.scss 的 rice 桥接维持同元素双类（UCSS 不支持后代选择器，写了会让打包直接失败）并桥回 --color-bg-hover；rice-button primary 保留 text-color=text-inverse');
    }

    /* ===== 56) 【2026-12-23 用户报障「切到新建对话页后点输入框，整页卡死 / 选不了模型」】=====
      真因（本轮实锤）：app-sheet 把 visible 直传 rice-popup，而 rice-popup 的 usePopup 在
      「关闭动画期内重开」时会丢弹层 —— close() 靠 300ms 定时器才落 realShow=false，期间
      show 翻回 true 时 open() 因 realShow 仍为 true 提前返回（open 第 52 行守卫）；随后定时器
      把 realShow 打成 false → 弹层实体卸载，而宿主的 activeSheet 已是 'model'（props.visible
      恒 true）→ watch 不再触发 → 再点模型 chip 永远没有反应。
      修复：app-sheet 改经既有的 useDelayedPopup 错开动画周期（与 app-input-dialog /
      app-slider-captcha 同一口径），visible 不再直连 rice-popup。 */
    {
        const sheetSrc = fs.readFileSync(path.join(__dirname, '..', 'components', 'app-sheet', 'app-sheet.uvue'), 'utf8');
        const popupTag = (sheetSrc.match(/<rice-popup\b[\s\S]*?>/) || [''])[0];
        assert.ok(/:show="popupShow"/.test(popupTag),
            'app-sheet 的 rice-popup 必须用 useDelayedPopup 的 popupShow 作 show（直传 visible 会撞关闭动画期内重开的竞态：弹层实体卸载而 visible 恒 true，模型/加号/运行弹层永久打不开）');
        assert.ok(!/:show="visible"/.test(popupTag), 'app-sheet 不得再把 visible 直传 rice-popup');
        assert.ok(/import \{ useDelayedPopup \} from '@\/hooks\/useDelayedPopup'/.test(sheetSrc),
            'app-sheet 必须经 useDelayedPopup 错开 rice-popup 的关闭动画周期');
        assert.ok(/useDelayedPopup\(\(\): boolean => props\.visible, 300\)/.test(sheetSrc),
            '延迟窗口必须取 rice-popup 的 duration=300ms（少一帧仍会撞上 close 定时器）');
        const hookSrc = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useDelayedPopup.ts'), 'utf8');
        assert.ok(/const totalWait: number = closeAt === 0 \? 0 : Math\.max\(0, animMs \+ CLOSE_TIMER_SAFETY_MS - \(Date\.now\(\) - closeAt\)\)/.test(hookSrc),
            'useDelayedPopup 必须保留首次打开即时生效，并在真实关闭后等待剩余动画时长 + 50ms 余量，避免 closeTimer/openTimer 同时到期仍撞竞态');
        assert.ok(/if \(popupShow\.value\) closeAt = Date\.now\(\)/.test(hookSrc),
            'visible=false 的初始态/迟到拉起取消不得伪造新关闭时刻，否则首次打开会被误延迟或动画窗口被缩短');

        // 行为级运行真实 hook：初次打开即时生效；动画期内重开等到 300ms+50ms；
        // 等待期间再次关闭会取消迟到拉起，之后重开按原关闭时刻剩余时间计算。
        const hookTs = require('typescript');
        const hookVmSrc = hookTs.transpileModule(hookSrc
            .replace(/^import .*$/gm, '')
            .replace('export function useDelayedPopup', 'function useDelayedPopup')
            + '\nthis.__hook = useDelayedPopup;', {
                compilerOptions: { target: hookTs.ScriptTarget.ES2020, module: hookTs.ModuleKind.None }
            }).outputText;
        let hookNow = 0;
        let hookVisible = false;
        let hookWatch = null;
        let hookTimerId = 0;
        const hookTimers = new Map();
        class HookDate extends Date { static now() { return hookNow; } }
        const hookSandbox = {
            Date: HookDate,
            ref: (value) => ({ value }),
            watch: (source, callback, options) => {
                hookWatch = { source, callback };
                if (options && options.immediate) callback(source(), undefined);
            },
            onUnmounted: () => {},
            setTimeout: (callback, delay) => {
                const id = ++hookTimerId;
                hookTimers.set(id, { callback, due: hookNow + delay });
                return id;
            },
            clearTimeout: (id) => hookTimers.delete(id)
        };
        vm.createContext(hookSandbox);
        vm.runInContext(hookVmSrc, hookSandbox);
        const delayed = hookSandbox.__hook(() => hookVisible, 300).popupShow;
        const setHookVisible = (value) => { hookVisible = value; hookWatch.callback(value, !value); };
        const advanceHookTime = (to) => {
            while (true) {
                let chosen = null;
                for (const [id, timer] of hookTimers) {
                    if (timer.due <= to && (chosen == null || timer.due < chosen.timer.due)) chosen = { id, timer };
                }
                if (chosen == null) break;
                hookNow = chosen.timer.due;
                hookTimers.delete(chosen.id);
                chosen.timer.callback();
            }
            hookNow = to;
        };
        setHookVisible(true);
        assert.equal(delayed.value, true, 'the first open must not wait for a close animation that never happened');
        hookNow = 10;
        setHookVisible(false);
        hookNow = 260;
        setHookVisible(true);
        assert.equal(delayed.value, false, 'reopen at 250ms into close must wait for the remaining close animation plus safety margin');
        advanceHookTime(359);
        assert.equal(delayed.value, false, 'popup must remain hidden until the old rice-popup close timer is certainly over');
        advanceHookTime(360);
        assert.equal(delayed.value, true, 'popup must reopen after the 300ms close period plus 50ms safety margin');
        hookNow = 400;
        setHookVisible(false);
        hookNow = 410;
        setHookVisible(true);
        hookNow = 420;
        setHookVisible(false);
        advanceHookTime(800);
        assert.equal(delayed.value, false, 'a second close during the delayed reopen must cancel the stale open timer');
        hookNow = 800;
        setHookVisible(true);
        assert.equal(delayed.value, true, 'an open after the previous animation window must be immediate');
        console.log('PASS  sheet-reopen-race(mobile): app-sheet 不再把 visible 直传 rice-popup；hook 行为级覆盖首次立即打开、关闭动画期重开延迟（300ms+50ms）、等待中再次关闭撤销迟到拉起及动画结束后即时打开');
    }


    /* ===== 57) 【2026-12-23 用户报障「我的页标签没和发现/定时任务一样居中，字号也不一致」+「我的页要把订阅显示出来」】=====
      三个根因：
      ① mine 的导航条只有 align-items:center，没有 justify-content:center（发现页是 flex 行 + 居中），
        标题还带 flex:1 自己撑满 → 标题实际靠左；字号 16px 而发现/定时任务是 17px。
      ② 我的页从来没读过订阅：/api/subscription/self 只有 web 端在用，App 侧零接线。
      ③ 订阅状态不能凭空说「未开通」：/api/subscription/self 拉失败/还没回来时是未知态，
        必须显示「—」；只有 loaded=true 且无活跃订阅才是「未开通」。 */
    {
        const mineSrc57 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'mine', 'index.uvue'), 'utf8');
        const discoverSrc57 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'discover', 'index.uvue'), 'utf8');
        const schedSrc57 = fs.readFileSync(path.join(__dirname, '..', 'pages', 'scheduled-tasks', 'index.uvue'), 'utf8');

        // 57-a) 导航标题居中 + 字号与发现/定时任务一致（17px）
        const mineNav57 = mineSrc57.slice(mineSrc57.indexOf('&__nav {'), mineSrc57.indexOf('&__scroll {'));
        assert.ok(/justify-content:\s*center/.test(stripComments(mineNav57)),
            '我的页导航条必须 justify-content:center（否则标题贴左边，与发现/定时任务不一致）');
        const navTitleFont = (src) => {
            const i = src.indexOf('&__nav-title {');
            const seg = src.slice(i, src.indexOf('}', i));
            const m = seg.match(/font-size:\s*(\d+)px/);
            return m ? m[1] : null;
        };
        const mineFont57 = navTitleFont(mineSrc57);
        const discoverFont57 = navTitleFont(discoverSrc57);
        const schedFont57 = navTitleFont(schedSrc57);
        assert.equal(mineFont57, '17', '我的页导航标题字号必须是 17px');
        assert.equal(mineFont57, discoverFont57, '我的页与发现页导航标题字号必须一致');
        assert.equal(mineFont57, schedFont57, '我的页与定时任务页导航标题字号必须一致');
        const mineTitleBlock57 = mineSrc57.slice(mineSrc57.indexOf('&__nav-title {'), mineSrc57.indexOf('}', mineSrc57.indexOf('&__nav-title {')));
        assert.ok(!/flex:\s*1/.test(mineTitleBlock57),
            '标题自身不得再 flex:1（那会把居中布局顶成左对齐）');

        // 57-b) 订阅数据层：契约路径 + 活跃集合以服务端 subscriptions 为准（不用本机时钟重筛）
        const subSrc57 = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-subscription.ts'), 'utf8');
        assert.ok(/'\/api\/subscription\/self'/.test(subSrc57), '订阅数据层必须走 /api/subscription/self');
        assert.ok(/all_subscriptions/.test(subSrc57), '必须读 all_subscriptions（判断「有没有过订阅记录」）');
        assert.ok(/data\.subscriptions/.test(subSrc57),
            '活跃集合必须优先用服务端下发的 subscriptions（GetAllActiveUserSubscriptions，服务端时钟筛过；Web 端同口径）');
        assert.ok(/serverActive/.test(subSrc57) && /if \(!serverActive\) \{/.test(subSrc57),
            '只有旧后台未下发 subscriptions 字段时才允许本地重筛 all_subscriptions');
        assert.ok(/loaded: true/.test(subSrc57) && /loaded: boolean/.test(subSrc57),
            '订阅数据层必须回传 loaded 标志，页面才能区分「未知」与「未开通」');
        assert.ok(/hasRecord: boolean/.test(subSrc57), '必须回传 hasRecord（有过订阅记录）才能区分「已过期」与「未开通」');

        // 57-c) useUser 接线：登录/启动回写时一起刷新，登出清空，且 subscription 暴露给页面
        const userSrc57 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useUser.ts'), 'utf8');
        assert.ok(/gworkSubscriptionInfo\(\)\.then/.test(userSrc57), 'refreshUserFromAccount 必须并行刷新订阅');
        assert.ok(/subscription\.value = \{ hasActive: false, hasRecord: false, planTitle: '', remainDays: 0, endTime: 0, loaded: false \}/.test(userSrc57),
            'resetUser 必须把订阅清回未知态（否则下个账号会看到上个账号的订阅）');
        assert.ok(/subscription: Ref<GworkSubscriptionInfo>/.test(userSrc57) && /^\s*subscription,/m.test(userSrc57),
            'useUser 必须把订阅状态暴露给页面');
        assert.ok(/const ticket: number = \+\+refreshEpoch/.test(userSrc57)
            && /if \(ticket !== refreshEpoch\) return/.test(userSrc57)
            && /refreshEpoch\+\+/.test(userSrc57),
            '晚到的旧响应必须被刷新代次拦截：登出后在途请求落地会把上个账号的订阅/资料写回共享状态');

        // 57-d) 我的页：订阅行存在，且未知态显示「—」而不是「未开通」
        const mineTpl57 = mineSrc57.slice(0, mineSrc57.indexOf('<script setup'));
        assert.ok(/t\('mine\.subscription'\)/.test(mineTpl57), '我的页必须有一行「订阅」');
        assert.ok(/subscriptionLabel/.test(mineTpl57), '我的页订阅行必须渲染 subscriptionLabel');
        assert.ok(/if \(!info\.loaded\) return '—'/.test(mineSrc57),
            '订阅未加载/拉取失败时必须显示「—」，不得显示成「未开通」（那是在编造事实）');
        assert.ok(/if \(!info\.hasActive\) return info\.hasRecord \? t\('mine\.subExpired'\) : t\('mine\.subNone'\)/.test(mineSrc57),
            'loaded=true 且无活跃订阅时要区分「已过期」（有过订阅记录）与「未开通」，不能把老订户说成「未开通」');
        assert.ok(/onShow\(\(\): void => \{[\s\S]{0,220}?refreshUserFromAccount\(\)/.test(mineSrc57),
            '我的页 onShow 必须回写一次 GetSelf + 订阅（web 端下单/后台绑定后回来能看到最新订阅，与账号设置页同口径）');

        // 57-d2) 订阅行样式：与积分行同字号、长套餐名单行省略（UCSS 的 max-width 不支持百分比，必须定宽 px）
        const subRule57 = mineSrc57.slice(mineSrc57.indexOf('&__sub {'), mineSrc57.indexOf('&__glyph {'));
        assert.ok(/font-size:\s*14px/.test(stripComments(subRule57)),
            '订阅值必须与积分行同字号 14px（相邻两行字号不一致看着像没对齐）');
        assert.ok(/max-width:\s*\d+px/.test(stripComments(subRule57)) && /text-overflow:\s*ellipsis/.test(stripComments(subRule57)),
            '订阅值必须定宽 + 省略号：套餐名长度后台可配（varchar 128），长名不能把行撑破或被卡片裁成半截字');
        assert.ok(!/max-width:\s*\d+%/.test(stripComments(subRule57)), 'UCSS 不支持百分比 max-width');

        // 57-e) 12 语言词条齐全
        for (const lang of ['zh-Hans', 'zh-Hant', 'en', 'de', 'ja', 'ru', 'el', 'es', 'fr', 'pt', 'ro', 'vi']) {
            const pack = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'locale', lang + '.json'), 'utf8'));
            for (const k of ['mine.subscription', 'mine.subNone', 'mine.subDaysLeft', 'mine.subExpired']) {
                assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, lang + ' 缺词条 ' + k);
            }
            assert.ok(/\{n\}/.test(pack['mine.subDaysLeft']), lang + ' 的 mine.subDaysLeft 必须带 {n} 占位符');
        }

        // 57-f) 行为级：把 utils/gwork-subscription.ts 真转译成 JS（只去类型，逻辑一字不改），
        //       桩掉网络依赖后跑真实逻辑 —— 正则只能看「写了什么」，这里看「跑出来是什么」。
        const ts57f = require('typescript');
        const subJs57f = ts57f.transpileModule(subSrc57, {
            compilerOptions: { target: ts57f.ScriptTarget.ES2020, module: ts57f.ModuleKind.CommonJS }
        }).outputText;
        const fieldString57f = (row, key) => {
            const v = row[key];
            if (typeof v === 'string') return v;
            if (typeof v === 'number' || typeof v === 'boolean') return v.toString();
            return '';
        };
        const loadSub57f = (replies) => {
            const out57f = {};
            const req57f = (name) => {
                if (name.indexOf('gwork-auth') >= 0) return { ensureFresh: async () => ({ accessToken: 'tk' }) };
                if (name.indexOf('gwork-request') >= 0) {
                    return {
                        sessionHeader: (h) => h,
                        gworkRequest: {
                            get: async (p) => ({ data: { success: true, data: replies[p] ? replies[p]() : {} } })
                        }
                    };
                }
                if (name.indexOf('/tools') >= 0) return { fieldString: fieldString57f };
                throw new Error('unexpected require: ' + name);
            };
            new Function('require', 'module', 'exports', subJs57f)(req57f, { exports: out57f }, out57f);
            return out57f;
        };
        const now57f = Math.floor(Date.now() / 1000);
        const wrap57f = (row) => ({ subscription: row });
        const plans57f = [{ plan: { id: 7, title: 'Pro 月付' } }];
        const runSub57f = async (selfData, plans) => {
            const mod57f = loadSub57f({
                '/api/subscription/self': () => selfData,
                '/api/subscription/plans': () => plans
            });
            return await mod57f.gworkSubscriptionInfo();
        };

        // ① 服务端 subscriptions 里有活跃 → 生效中，套餐名按 plan_id 映射，剩余天数向上取整
        const a57f = await runSub57f({
            subscriptions: [wrap57f({ plan_id: 7, status: 'active', end_time: now57f + 86400 * 3 + 43200 })],
            all_subscriptions: [wrap57f({ plan_id: 7, status: 'active', end_time: now57f + 86400 * 3 + 43200 })]
        }, plans57f);
        assert.equal(a57f.hasActive, true, '服务端 subscriptions 有活跃订阅 → 必须判生效中');
        assert.equal(a57f.planTitle, 'Pro 月付', '套餐名要按 plan_id 从 /api/subscription/plans 映射出来');
        assert.equal(a57f.remainDays, 4, '剩余 3.5 天向上取整 = 4 天');
        assert.equal(a57f.loaded, true, '拿到结果必须 loaded=true');

        // ② 服务端说没有活跃订阅，all_subscriptions 里却有一条 end_time 还没到本机时钟的记录
        //    （手机时钟比服务端慢）→ 以服务端为准：不生效，且是「已过期」不是「未开通」
        const b57f = await runSub57f({
            subscriptions: [],
            all_subscriptions: [wrap57f({ plan_id: 7, status: 'active', end_time: now57f + 86400 * 30 })]
        }, plans57f);
        assert.equal(b57f.hasActive, false, '活跃与否必须以服务端 subscriptions 为准，不能用本机时钟重筛 all_subscriptions');
        assert.equal(b57f.hasRecord, true, 'all_subscriptions 有记录 → 已过期态（不能显示成「未开通」）');
        assert.equal(b57f.remainDays, 0);

        // ③ 一条记录都没有 → hasRecord=false（页面显示「未开通」）
        const c57f = await runSub57f({ subscriptions: [], all_subscriptions: [] }, plans57f);
        assert.equal(c57f.hasActive, false);
        assert.equal(c57f.hasRecord, false, '一条订阅记录都没有才是「未开通」');
        assert.equal(c57f.loaded, true);

        // ④ 旧后台没下发 subscriptions 字段 → 退回本地筛 all_subscriptions，判据与后端同款
        const d57f = await runSub57f({
            all_subscriptions: [
                wrap57f({ plan_id: 7, status: 'active', end_time: now57f - 60 }),          // 过期未清理（status 仍是 active）
                wrap57f({ plan_id: 7, status: 'cancelled', end_time: now57f + 86400 }),    // 已取消但 end_time 还在未来
                wrap57f({ plan_id: 7, status: 'active', end_time: now57f + 86400 * 2 })    // 真正生效的这条
            ]
        }, plans57f);
        assert.equal(d57f.hasActive, true, '旧后台兜底路径：必须同时满足 status=active 与 end_time>now');
        assert.equal(d57f.remainDays, 2, '旧后台兜底：剩余 2 天（不能把过期/已取消那条算进来）');

        // ⑤ 只有过期记录（status 还是 active）→ 不得报「已订阅」
        const e57f = await runSub57f({
            all_subscriptions: [wrap57f({ plan_id: 7, status: 'active', end_time: now57f - 60 })]
        }, plans57f);
        assert.equal(e57f.hasActive, false, 'status 仍是 active 但 end_time 已过 → 不能显示成生效中');
        assert.equal(e57f.hasRecord, true, '有历史记录 → 已过期');

        // ⑥ 多条活跃取 end_time 最大的一条
        const f57f = await runSub57f({
            subscriptions: [
                wrap57f({ plan_id: 9, status: 'active', end_time: now57f + 86400 }),
                wrap57f({ plan_id: 7, status: 'active', end_time: now57f + 86400 * 10 })
            ],
            all_subscriptions: [wrap57f({ plan_id: 9, status: 'active', end_time: now57f + 86400 })]
        }, plans57f);
        assert.equal(f57f.remainDays, 10, '多条活跃必须取 end_time 最大的一条');
        assert.equal(f57f.planTitle, 'Pro 月付', '取的是 plan_id=7 那条的套餐名');

        // ⑦ 套餐已下架 /plans 里没有 → 套餐名为空串，剩余天数照常
        const g57f = await runSub57f({
            subscriptions: [wrap57f({ plan_id: 404, status: 'active', end_time: now57f + 86400 * 5 })],
            all_subscriptions: [wrap57f({ plan_id: 404, status: 'active', end_time: now57f + 86400 * 5 })]
        }, plans57f);
        assert.equal(g57f.hasActive, true);
        assert.equal(g57f.planTitle, '', '套餐下架 → 套餐名为空串');
        assert.equal(g57f.remainDays, 5, '套餐名取不到不能影响剩余天数');

        // ⑧ /plans 请求直接失败 → 只少套餐名，其余照常
        const mod57f8 = loadSub57f({
            '/api/subscription/self': () => ({
                subscriptions: [wrap57f({ plan_id: 7, status: 'active', end_time: now57f + 86400 * 2 })],
                all_subscriptions: []
            }),
            '/api/subscription/plans': () => { throw new Error('plans down') }
        });
        const h57f = await mod57f8.gworkSubscriptionInfo();
        assert.equal(h57f.hasActive, true, 'plans 接口挂了不能把生效中的订阅判没');
        assert.equal(h57f.planTitle, '');
        assert.equal(h57f.remainDays, 2, 'plans 接口挂了也要照常显示剩余天数');

        // ⑨ 生效中不可能出现「剩余 0 天」（本机时钟偏快时 end_time-now 会算成 <=0）
        const i57f = await runSub57f({
            subscriptions: [wrap57f({ plan_id: 7, status: 'active', end_time: now57f - 5 })],
            all_subscriptions: []
        }, plans57f);
        assert.equal(i57f.hasActive, true, '服务端说生效中就是生效中（时钟偏差不能让订阅凭空消失）');
        assert.equal(i57f.remainDays, 1, '服务端说生效中时剩余天数最小 1，不能显示「剩余 0 天」');

        console.log('PASS  mine-nav-center+subscription(mobile): 我的页导航标题居中且与发现/定时任务同字号 17px；utils/gwork-subscription.ts 活跃集合以服务端 subscriptions 为准（旧后台才本地筛 all_subscriptions）、hasRecord 区分已过期与未开通、loaded 未知态、剩余天数最小 1（行为级 9 例：时钟偏差/多活跃取最大/套餐下架/plans 挂掉）；useUser 并行刷新 + 刷新代次防旧响应回写；我的页订阅行（未知「—」/未开通/已过期/套餐名·剩余N天，14px + 定宽省略），12 语言四词条');
    }

    /* ===== 58) 【2026-12-24 用户报障「桌面改过的助手名在手机上不显示」】助手名必须走 /web/chat/meta =====
       真因：移动端原来读 /web/settings/general —— 那条路径既不在后台 gworkPathWhitelist、
       也不在桌面 device_link.rs 的 ALLOWED_PATHS 里，请求必 403，助手名永远停在默认「GWork」。
       修法：内核 meta_payload 只下发 assistantName 这一个 general 键（不放行整页设置，
       免得把 webProxy / webAuthUser 泄露给每个移动端 token），移动端改读 /web/chat/meta，
       键缺失（老内核）保持缓存、键存在但为空（用户在桌面清空）回默认。
       以下断言跨三个仓库锁死这条链路，任何一端回退都会红。 */
    {
        const hookSrc58 = fs.readFileSync(path.join(__dirname, '..', 'hooks', 'useAssistantIdentity.ts'), 'utf8');
        const kernelSrc58 = fs.readFileSync(
            path.join(__dirname, '..', '..', 'gourd-work', 'core', 'src', 'server', 'mod.rs'), 'utf8');
        const adminSrc58 = fs.readFileSync(
            path.join(__dirname, '..', '..', 'gourd-work-admin', 'controller', 'gwork.go'), 'utf8');
        const deviceSrc58 = fs.readFileSync(
            path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'src-tauri', 'src', 'device_link.rs'), 'utf8');

        // 58-a) 移动端不得再请求被白名单挡住的那条路径
        const hookCode58 = hookSrc58.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        assert.ok(!/'\/web\/settings\/general'/.test(hookCode58),
            '移动端不得再请求 /web/settings/general（两端白名单都没有它 → 必 403）');
        assert.ok(/request\('GET', '\/web\/chat\/meta'/.test(hookCode58),
            '助手名必须改从 /web/chat/meta 读（两端白名单早已放行）');
        // 58-b) 老内核（键缺失）必须保持缓存，不得当成「名字被清空」
        assert.ok(/Object\.keys\(data\)/.test(hookCode58)
            && /indexOf\('assistantName'\) < 0\) return/.test(hookCode58),
            '键缺失 = 老内核：必须保持缓存值直接 return，不能把用户看到的名字抹回默认');
        // 58-c) 内核 meta 只带 assistantName 这一个 general 键
        const metaFn58 = extractBlockFrom(kernelSrc58, 'fn meta_payload(');
        assert.ok(/"assistantName":\s*settings\.general\.assistant_name/.test(metaFn58),
            '内核 meta_payload 必须下发 assistantName');
        for (const leaked of ['webProxy', 'webAuthUser', 'webAuthPass']) {
            assert.ok(!metaFn58.includes(leaked),
                'meta_payload 不得带 ' + leaked + '（这条 payload 每个移动端 token 都能读到）');
        }
        assert.ok(/Json\(meta_payload\(/.test(extractBlockFrom(kernelSrc58, 'fn chat_meta(')),
            'chat_meta 必须走 meta_payload（否则上面这条 payload 断言守不住真实返回值）');
        // 58-d) 两端白名单必须仍放行 /web/chat/meta —— 整个修法建立在它之上
        assert.ok(/"\/web\/chat\/meta"/.test(adminSrc58), '后台 gworkPathWhitelist 必须仍含 /web/chat/meta');
        assert.ok(/"\/web\/chat\/meta"/.test(deviceSrc58), '桌面 ALLOWED_PATHS 必须仍含 /web/chat/meta');

        console.log('PASS  assistant-name(mobile+kernel): 助手名改读 /web/chat/meta（不再请求必 403 的 /web/settings/general）；键缺失保持缓存、键存在为空回默认；内核 meta_payload 只带 assistantName，不带 webProxy/webAuthUser/webAuthPass；后台与设备侧白名单仍放行 /web/chat/meta');
    }

    console.log('ALL MOBILE CHECKS PASSED');
})().catch((e) => { console.error(e); process.exit(1); });

/* 从 useRunEnv.ts / home/index.uvue 截函数块（与 extractBlock 同算法，不同源文件） */
function extractBlockFrom(src, needle) {
    const start = src.indexOf(needle);
    if (start === -1) throw new Error('not found: ' + needle);
    let depth = 0, seen = false;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        const c = src[i];
        if (c === '{') { depth++; seen = true; }
        else if (c === '}') { depth--; if (seen && depth === 0) return src.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces: ' + needle);
}
function extractBlockEnv(needle) { return extractBlockFrom(envHook, needle); }

/* 读 pages/<name>/index.uvue 或 components/<name>/<name>.uvue 的源码 */
function readUvue(dir, name) {
    const file = dir === 'pages'
        ? path.join(__dirname, '..', 'pages', name, 'index.uvue')
        : path.join(__dirname, '..', 'components', name, name + '.uvue');
    return fs.readFileSync(file, 'utf8');
}

/* 取一条 SCSS 规则块（从选择器到配对的右花括号）。选择器后面必须紧跟 `{`，
   否则 '&__src' 会误命中 '&__srcs' —— 缺这条约束断言会静默地校验错对象。 */
function cssRule(src, needle) {
    let from = 0;
    while (true) {
        const at = src.indexOf(needle, from);
        if (at === -1) return '';
        if (/^\s*\{/.test(src.slice(at + needle.length))) {
            let depth = 0;
            for (let i = at + needle.length; i < src.length; i++) {
                const c = src[i];
                if (c === '{') depth++;
                else if (c === '}') { depth--; if (depth === 0) return src.slice(at, i + 1); }
            }
            return '';
        }
        from = at + needle.length;
    }
}

function extractBlockHome(needle) { return extractBlockFrom(homeSrc, needle); }
