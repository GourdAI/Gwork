/**
 * 会话域模型的跨页面共享状态：会话列表、当前会话、消息、置顶。
 *
 * 真实链路（契约 .gwork/mobile-link/PROTOCOL.md §4）：列表/历史/发送/停止/改名/删除
 * 经 utils/gwork-link 的 WS 中转打到桌面内核 /web/chat/*；流式正文消费 frame 信封
 * （text 增量拼最终正文；reason / action_* / agent_* / question / hitl 落结构化过程卡；done/error 收口）。
 * eventSeq 每会话去重；断线后对进行中的会话 replay?afterSeq= 补帧再续。
 * 置顶内核无端点，本地 storage 持久化（保留设计稿组内重排行为）。
 *
 * UTS 响应式纪律：流式改写必须从响应式数组回读 proxy 再持有（见 sendMessage 尾注），
 * 闭包捕获 push 前的原始对象不会触发视图更新。
 */
import { computed, ref, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { i18n } from '@/locale/i18n.ts'
import { fieldString, formatElapsed, formatBatchElapsed, formatMsgTime } from '@/utils/tools.ts'
import { bareToolName, resolveToolLabel } from '@/utils/tool-presentation.ts'
import { gworkSignedIn } from '@/utils/gwork-auth.ts'
import { ensureConnected, request, kernelOk, onFrame, offFrame, onDeviceOffline, onLinkResumed, onSessionListChanged, reviveLink } from '@/utils/gwork-link.ts'
import { onAppForeground } from '@/utils/app-foreground.ts'
import type { LinkFrame } from '@/utils/gwork-link.ts'
import { installTaskNotify } from '@/utils/task-notify.ts'
import { useDevices } from '@/hooks/useDevices'
import { useRunEnv, inheritSelectionToSession, skillPrefix, modelValueForSession } from '@/hooks/useRunEnv'
import type { ModelConfig } from '@/hooks/useRunEnv'
import { useWorkspaces, setProjectRoots, clearWorkspaces } from '@/hooks/useWorkspaces'
import { DEFAULT_WORKSPACE } from '@/data/app-data'
import type { ApiBody } from '@/utils/request.ts'
import type { AskAnswer, AskOption, AskQuestion, AskRecordItem, BgTaskRow, ChatBlock, ChatBlockKind, ChatBlockStatus, ChatFileChange, ChatMessage, ChatMsgStatus, Conversation, PendingAttachment, WorkspaceOption } from '@/data/app-data'

export type Conversations = {
	conversations: Ref<Conversation[]>
	activeConvId: Ref<string>
	activeConversation: ComputedRef<Conversation | null>
	defaultConversations: ComputedRef<Conversation[]>
	conversationsOf: (workspace: string) => Conversation[]
	/** 工作区会话分页拉取：展开某个工作区时调一次（首屏），点「加载更多」再调（append=true） */
	loadWorkspaceSessions: (root: string, append?: boolean) => void
	/** 该工作区是否还有更早的会话没拉（分页游标，hasMore 由内核给出） */
	workspaceHasMore: (root: string) => boolean
	/** 该工作区是否正在拉取（首屏或翻页都算） */
	workspaceLoading: (root: string) => boolean
	/** 该工作区是否已成功拉过至少一页（区分「还没拉」与「拉过但为空」） */
	workspaceLoaded: (root: string) => boolean
	/** 该工作区最近一次拉取失败且从未成功过（UI 出「加载失败 · 点击重试」） */
	workspaceFailed: (root: string) => boolean
	/** 该工作区首屏拉取进行中（骨架）：在途且还没有任何行可展示 */
	workspaceFirstLoading: (root: string) => boolean
	/** 全局对话区是否还有更早的会话没拉（侧栏「对话」组的悬浮图标钮） */
	globalHasMore: () => boolean
	/** 全局对话区正在翻下一页（图标钮转圈） */
	globalLoadingMore: () => boolean
	setActive: (id: string) => void
	createConversation: (workspace: string, firstText?: string) => { id: string; ready: Promise<void> }
	renameConversation: (id: string, title: string) => void
	togglePin: (id: string) => boolean
	removeConversation: (id: string) => void
	/** 发送。返回 false = 未受理（校验拦截/超限），调用方必须保留草稿与附件；
	 *  受理后的异步失败（busy/网络）经 onFail 回调回填「当时实际发送的正文与附件」。 */
	sendMessage: (id: string, text: string, ready?: Promise<void>, attachments?: PendingAttachment[], onFail?: (text: string, atts: PendingAttachment[]) => void) => boolean
	stopMessage: (id: string) => void
	/** 终止单个后台任务（弹层行 🗑）：taskKey = bg-xxxx / 子代理 invocationId */
	killBgTask: (id: string, taskKey: string) => void
	/** 会话级后台任务表（弹层展示序：running 置顶、终态按结束时间倒序） */
	bgTasksOf: (conv: Conversation) => BgTaskRow[]
	/** 清空已结束的后台任务行（running 行不动） */
	clearFinishedBgTasks: (conv: Conversation) => void
	/** 审批：同意/拒绝挂起中的 HITL（actionId 为空时按会话内最后一张待审批卡提交） */
	approveHitl: (id: string, actionId: string, approved: boolean) => void
	/** 问答：把整卡作答态一次性提交给内核 */
	answerQuestion: (id: string, actionId: string) => void
	/** 更新某题作答态（UI 选项点击 / 自由输入 / 跳过都走这里） */
	setQuestionAnswer: (id: string, actionId: string, index: number, patch: AskAnswer) => void
	/** 列表刷新（登录/选设备后自动触发；下拉/重试可手动调） */
	refresh: () => Promise<void>
	/** 历史回放降级后重试：幂等清掉本次快照并重新走 replay 帧重建 */
	retryHistory: (id: string) => void
	toggleTurnCompact: (msg: ChatMessage) => void
	/** 会话是否执行中（侧栏列表用，内核 replay.running 权威态；增删时响应式重算） */
	isConversationRunning: (id: string) => boolean
	listLoading: Ref<boolean>
	listError: Ref<string>
	/** 列表是否已收到过至少一次服务端响应（含失败）。首屏骨架只在它为 false 时出现：
	 *  否则「该区确实为空」的用户每次刷新都会闪一遍骨架。 */
	listSettled: Ref<boolean>
	/** 当前会话是否正在拉历史（聊天内容区骨架屏；会话级，不随切会话串台） */
	historyLoading: ComputedRef<boolean>
	/** 是否还有更早的历史轮没拉（到顶自动加载的闸门；按 user 帧切轮） */
	earlierHasMore: (id: string) => boolean
	/** 是否正在拉一页更早历史（顶部转圈的唯一驱动；单飞，连点不重入） */
	earlierIsLoading: (id: string) => boolean
	/** 最近一次「拉一页更早历史」是否失败（2026-12-13 起聊天页无失败文案，仅供回归锁） */
	earlierIsFailed: (id: string) => boolean
	/** 是否已翻到会话最早的轮（入口 item 留在原位不摘除；2026-12-13 起无文案） */
	earlierIsExhausted: (id: string) => boolean
	/** 拉一页更早历史（用户上滑到顶 / 首屏没铺满时补页触发；每次只拉 EARLIER_PAGE_ROUNDS 轮） */
	loadEarlier: (id: string) => void
}

const conversations: Ref<Conversation[]> = ref<Conversation[]>([])
const activeConvId: Ref<string> = ref<string>('')
const listLoading: Ref<boolean> = ref<boolean>(false)
const listError: Ref<string> = ref<string>('')
/** 是否已收到过至少一次列表响应（成功或失败都算）。首屏骨架只在它为 false 时出，
 *  避免「该区确实为空」的用户每次刷新都闪一遍骨架（骨架是「正在第一次拉」的语义）。 */
const listSettled: Ref<boolean> = ref<boolean>(false)
/** 正在拉历史的会话 id 集合。Set 本身非响应式：读它必须经 historyTick（与 runningTick 同款） */
const historyLoadingIds: Set<string> = new Set<string>()
const historyTick: Ref<number> = ref<number>(0)

/** 每会话流式游标：eventSeq 去重 + runId 记录（interrupt 用）+ 本轮起始时刻（done 耗时） */
type StreamCursor = { lastSeq: number; runId: string; startedAt: number }
// UTS/Kotlin 对对象字面量 delete 不可靠，一律 Map
const cursors: Map<string, StreamCursor> = new Map<string, StreamCursor>()
/** 历史已加载的会话（懒加载去重）；发送失败/删除后允许重拉 */
const loaded: Set<string> = new Set<string>()
/** 历史加载在途（会话 id → Promise）：
 *  一次点击会同步触发两次 setActive（抽屉 onOpenConv + 首页 onOpenConv），
 *  而 loaded.add 位于全部 await 之后。旧实现只靠 loaded/running 守卫，两次调用
 *  会各自清空 conv.messages、resetTurnState、replayFrom 全量回放并交错写同一数组，
 *  表现为「消息错乱 / 重复」。用 Promise 表在首个 await 之前占位即可幂等。 */
const loadingMessages: Map<string, Promise<void>> = new Map<string, Promise<void>>()
/** 进行中的会话（发送成功→done/error 之间），断线重连后据此 replay。
 *  Set 本身非响应式：侧栏「执行中」标识依赖 runningTick，所有增删必须经
 *  markRunning/unmarkRunning/clearRunning（禁止直接 running.add/delete）。
 *  【两种置位语义 · code review 2026-11-30】running 现在有两个来源：
 *   - 仅展示：列表行 running=true（convFromSessionRow）——侧栏转圈，但没有帧处理器、
 *     没有看门狗、没有游标。attached 集合【不含】它。
 *   - 已接流：sendMessage / attachRemoteRun / user 帧自接管 / 作答复跑——登记了帧处理器、
 *     武装了看门狗。attached 集合【含】它。
 *  「是否已接流」必须查 attached，不能查 running——否则点开仅展示的会话时
 *  probeRunning 的幂等守卫会把它当已在接流而空转返回，done 永远收不到、转圈不灭。 */
const running: Set<string> = new Set<string>()
const attached: Set<string> = new Set<string>()
const runningTick: Ref<number> = ref<number>(0)
/** 当前请求代次让设备切换、重建及本地/实时状态推进使迟到探测失效。 */
const runningProbeEpochs: Map<string, number> = new Map<string, number>()
const pendingProbeEpochs: Map<string, number> = new Map<string, number>()
let probeEpochSeq: number = 0
/** 打开时两探针可并发取数，但挂起结果要等 running 决议和补帧完成才能落卡。 */
const runningProbeTasks: Map<string, Promise<void>> = new Map<string, Promise<void>>()
const pendingProbes: Set<string> = new Set<string>()
const pendingProbeTasks: Map<string, Promise<void>> = new Map<string, Promise<void>>()
const historyEpochs: Map<string, number> = new Map<string, number>()
let historyEpochSeq: number = 0
const catchUpRunEpochs: Map<string, number> = new Map<string, number>()
const probeResumeRequested: Set<string> = new Set<string>()
/** 打开会话的加载代次：重试/设备切换后，旧 loadMessagesInner 的迟到写入全部作废。 */
const loadEpochs: Map<string, number> = new Map<string, number>()
let loadEpochSeq: number = 0

function nextProbeEpoch(): number {
	probeEpochSeq += 1
	return probeEpochSeq
}

function invalidateRunningProbe(id: string): void {
	runningProbeEpochs.set(id, nextProbeEpoch())
	// 旧 Promise 仍可结束，但代次检查会禁止它回写。
}

function invalidatePendingProbe(id: string): void {
	pendingProbeEpochs.set(id, nextProbeEpoch())
	if (!pendingProbes.has(id)) return
	// 【作废必须有人接手 · 2026-12 code review】在途快照被作废后若无人重问，权威挂起卡
	// 就可能永远补不上：done/error 帧到达时最危险——question 帧若已翻过帧窗口，探针兜底
	// 是唯一来源（见 probePendingQuestion 注释的三种漏卡）。因此只要有探针在途就登记
	// 「收尾后重探」；补帧在途时由 catchUpFrames 的收尾接手，否则由本探针自己的收尾接手。
	// 不会成环：每次重探都需要一次新的帧/历史事件来再次作废。
	pendingQuestionAfterCatchUp.add(id)
	probeResumeRequested.add(id)
}

function invalidateSessionProbes(id: string): void {
	invalidateRunningProbe(id)
	invalidatePendingProbe(id)
}

function invalidateHistory(id: string): void {
	historyEpochSeq += 1
	historyEpochs.set(id, historyEpochSeq)
	invalidateSessionProbes(id)
}

/** 本端发送/作答/实时帧推进：作废在途的运行态与挂起态探针（它们的结果已过期）。 */
function advanceLocalRun(id: string): void {
	invalidateSessionProbes(id)
}


function markRunning(id: string, isAttached: boolean = false): void {
	if (isAttached) attached.add(id)
	if (running.has(id)) return
	running.add(id)
	runningTick.value += 1
}

/** 会话是否已真正接流（帧处理器 + 看门狗 + 游标齐备）。 */
function isAttached(id: string): boolean {
	return attached.has(id)
}

function unmarkRunning(id: string): void {
	attached.delete(id)
	if (!running.delete(id)) return
	runningTick.value += 1
}

function clearRunning(): void {
	attached.clear()
	if (running.size === 0) return
	running.clear()
	runningTick.value += 1
}

/** 会话是否执行中（侧栏列表用）；读 runningTick 以便 running 增删时重算 */
function isConversationRunning(id: string): boolean {
	runningTick.value
	return running.has(id)
}

/** 标记/取消「正在拉历史」。historyTick 与 runningTick 同款：Set 非响应式，
 *  增删必须经这里，UI 才能重算。 */
function markHistoryLoading(id: string): void {
	if (historyLoadingIds.has(id)) return
	historyLoadingIds.add(id)
	historyTick.value += 1
}

function unmarkHistoryLoading(id: string): void {
	if (!historyLoadingIds.delete(id)) return
	historyTick.value += 1
}

function clearHistoryLoading(): void {
	if (historyLoadingIds.size === 0) return
	historyLoadingIds.clear()
	historyTick.value += 1
}

function isHistoryLoading(id: string): boolean {
	historyTick.value
	return historyLoadingIds.has(id)
}

/* ---------------- 工作区会话分页（侧栏「工作空间」按需加载） ---------------- */

/** 每页条数：展开一个工作区只拉最新一页，点「加载更多」再拉下一页 */
const WS_PAGE_SIZE: number = 20
/** 工作区会话游标：root → 已拉条数（下一页 offset）与 hasMore。
 *  paged=false 表示内核忽略了 limit/offset（老内核回全量），此时 offset 无意义、hasMore 恒 false；
 *  total 是内核给的全量条数（老内核缺字段时按返回行数兜底），并发翻页后据此精确重算 hasMore；
 *  failed=true 表示最近一次拉取失败（UI 出「加载失败 · 点击重试」，不再是一片空白）。 */
type WsCursor = { offset: number; hasMore: boolean; loaded: boolean; paged: boolean; total: number; failed: boolean }
const wsCursors: Map<string, WsCursor> = new Map<string, WsCursor>()
/** 工作区拉取在途：root → Promise（同 root 连点不重入；与 loadingMessages 同款占位） */
const wsLoading: Map<string, Promise<void>> = new Map<string, Promise<void>>()
/** refresh 在途期间被拦下的拉取请求：root → append。refresh 收尾后补发，
 *  否则「展开工作区 / 点加载更多」恰好撞上列表刷新时会被静默丢弃，用户必须再点一次。 */
const wsPending: Map<string, boolean> = new Map<string, boolean>()
/** 每 root 的写入版本：refresh 写回某区游标时 +1。loadWorkspaceSessions 发起时记下版本，
 *  响应回来时版本已变说明 refresh 在途中重写了该区（按更宽窗口），本页作废不写回——
 *  否则两处游标互相覆盖，翻出来的行会被下一次刷新按「服务端没回」整段清掉。 */
const wsEpoch: Map<string, number> = new Map<string, number>()
/** 已翻出首窗的会话 id：这些行不在 refresh 的重拉窗口里，refresh 归并时必须保留
 *  （否则「翻页翻出来的历史」会被一次列表刷新整段清掉）。删除/改名由其它路径兜底。 */
const deepIds: Set<string> = new Set<string>()
/** 工作区加载态版本号：Map 非响应式，读它必须经 wsTick 才能让侧栏重算 */
const wsTick: Ref<number> = ref<number>(0)

function wsCursorOf(root: string): WsCursor {
	let cursor: WsCursor | undefined = wsCursors.get(root)
	if (cursor == null) {
		cursor = { offset: 0, hasMore: false, loaded: false, paged: false, total: 0, failed: false }
		wsCursors.set(root, cursor)
	}
	return cursor
}

function workspaceHasMore(root: string): boolean {
	wsTick.value
	return wsCursorOf(root).hasMore
}

function workspaceLoading(root: string): boolean {
	wsTick.value
	return wsLoading.has(root)
}

function workspaceLoaded(root: string): boolean {
	wsTick.value
	return wsCursorOf(root).loaded
}

/** 最近一次拉取失败（尚未成功过）：UI 出「加载失败 · 点击重试」，而不是空白或「暂无对话」。 */
function workspaceFailed(root: string): boolean {
	wsTick.value
	const cursor: WsCursor = wsCursorOf(root)
	return cursor.failed && !cursor.loaded
}

/** 首次拉取进行中（用于骨架）：在途且还没有任何行可展示。 */
function workspaceFirstLoading(root: string): boolean {
	wsTick.value
	const cursor: WsCursor = wsCursorOf(root)
	return wsLoading.has(root) && !cursor.loaded
}

/** 该工作区下一次要拉多少条：已翻到第 N 页就按 N 页宽度重拉首窗（窗口内 refresh 不丢行）。
 *  老内核（paged=false）offset 恒 0 → 退化为单页宽度，与全量返回配合成「窗口即全量」。 */
function wsWindowSize(cursor: WsCursor): number {
	return Math.max(WS_PAGE_SIZE, cursor.offset)
}

/** 全局对话区（root=''）是否还有更早的会话没拉：侧栏「对话」组据此出悬浮「加载更多」图标钮。 */
function globalHasMore(): boolean {
	wsTick.value
	return wsCursorOf('').hasMore
}

/** 全局对话区正在翻下一页（图标钮转圈）。 */
function globalLoadingMore(): boolean {
	wsTick.value
	return wsLoading.has('')
}

/** 把一次 paged 响应落到游标上。total/hasMore 都缺（老内核）时按「返回的就是全量」处理：
 *  paged=false、offset 归零、hasMore 恒 false —— 否则「加载更多」会常驻且每点一次都空转
 *  一遍全量拉取（旧兜底「返回满页就当还有」正是这个坑）。 */
function applyPage(cursor: WsCursor, offset: number, limit: number, items: number, body: ApiBody): void {
	const moreRaw = body.hasMore
	const totalRaw = body.total
	const paged: boolean = typeof moreRaw === 'boolean' || typeof totalRaw === 'number'
	cursor.paged = paged
	cursor.offset = paged ? offset + limit : 0
	cursor.total = typeof totalRaw === 'number' ? totalRaw as number : items
	// 有 total 时以 total 为准（比 hasMore 更能自洽：并发翻页后 total 不变、窗口变宽也能算对）
	cursor.hasMore = paged
		? (typeof totalRaw === 'number' ? cursor.total > cursor.offset : (moreRaw as boolean))
		: false
	cursor.loaded = true
	cursor.failed = false
}

/** 记录某区游标被 refresh 重写：之后回来的 loadWorkspaceSessions 响应作废（见 wsEpoch）。 */
function bumpWsEpoch(root: string): void {
	wsEpoch.set(root, (wsEpoch.get(root) ?? 0) + 1)
}

function wsEpochOf(root: string): number {
	return wsEpoch.get(root) ?? 0
}

/** refresh 收尾补发：把在途期间被拦下的展开/翻页请求补发出去（用户不必再点一次）。 */
function flushWsPending(): void {
	if (wsPending.size === 0) return
	const jobs: string[] = []
	wsPending.forEach((_append: boolean, root: string): void => { jobs.push(root) })
	const flags: Map<string, boolean> = new Map<string, boolean>(wsPending)
	wsPending.clear()
	jobs.forEach((root: string): void => {
		const append: boolean = flags.get(root) === true
		// 「展开」被拦下：refresh 已经按发起时的窗口把该区拉回来了，再补一发就是重复请求
		if (!append && wsCursorOf(root).loaded) return
		loadWorkspaceSessions(root, append)
	})
}

function clearWsCursors(): void {
	wsCursors.clear()
	wsLoading.clear()
	wsPending.clear()
	wsEpoch.clear()
	deepIds.clear()
	wsTick.value += 1
}

/** 已渲染/已裁决的插话键（sessionId:steerId）：实时帧 + replay 补帧/断线重叠回放会重复
 *  下发同一 steerId，不登记会重复建插话气泡（桌面 steerResolved 同语义）。
 *  【必须带会话前缀且随 rebuildHistory 清除】桌面在会话 LRU 淘汰/重建时清空
 *  steerResolved，否则回放还原出的同一 steerId 被当「已处理」静默丢弃——插话气泡
 *  刷新后消失。移动端 rebuildHistory 会清空 conv.messages 全量重放，同步清本会话的键。 */
const steerResolved: Set<string> = new Set<string>()

function steerKey(sessionId: string, steerId: string): string {
	return sessionId + ':' + steerId
}

/** 会话消息即将整体重建（rebuildHistory）：作废本会话已登记的插话键，
 *  让 replay 能重新还原插话气泡（bubble 容器随 messages 一起清空了）。 */
function clearSteerResolved(sessionId: string): void {
	const prefix: string = sessionId + ':'
	const dead: string[] = []
	steerResolved.forEach((k: string): void => {
		if (k.indexOf(prefix) === 0) dead.push(k)
	})
	dead.forEach((k: string): void => { steerResolved.delete(k) })
}
const PIN_KEY: string = 'gwork_pinned_sessions'
// 惰性初始化：readPins 引用 PIN_KEY，模块顶层调用在 H5/Vite 编译产物下
// 会因声明顺序触发 TDZ（Cannot access 'PIN_KEY' before initialization）整页白屏
let pinsLoaded: boolean = false
const pinnedIds: Set<string> = new Set<string>()

function ensurePins(): void {
	if (pinsLoaded) return
	pinsLoaded = true
	readPins().forEach((id: string) => {
		pinnedIds.add(id)
	})
}

let msgSeq: number = 0

/** 每轮按帧时序累积的轨迹状态：桌面端 sess.toolCardsById / agentStates / GourdTurnBatch 的等价物。
 *  Map 而非对象字面量：UTS/Kotlin 对 delete 不可靠（既有纪律）。 */
type TurnState = {
	reasonKey: string
	reasonOwner: string
	batchId: string
	batchOpen: boolean
	startedAt: number
	tools: number
	reasons: number
	agents: number
	batches: number
	/** 过程正文段数（工具/思考之间吐出的解释性 text），桌面 buildSummary 的 texts 口径 */
	texts: number
	/** 当前活跃正文段的过程块 id（'' = 尚无正文段）。
	 *  【时序修复】旧实现把全部 text 攒进 msg.text、只在「正文后又来过程帧」时把
	 *  已累积正文整体搬进过程区——过程区恒渲染在最终正文上方，于是工具执行【前】
	 *  吐出的正文（含产物文件链接/卡片）全被搬到工具行上方（用户报障「产物卡片
	 *  跑到正文上面」），且过程 text 走纯文本渲染，markdown 原文（含注释样式的
	 *  链接标签）直接裸露。现改为桌面「正文指针推进」同款：正文按帧时序分段成块，
	 *  过程行落在其所属段之后；收口时最后一段提升为 msg.text 最终正文。 */
	textKey: string
	toolStarts: Map<string, number>
	agentKeys: Map<string, string>
	/** 本轮「当前骨架卡」标识：action_draft 建卡后，后续不带 actionId 的
	 *  action_args / action_end 必须复用它，否则每帧新建一行（工具行堆叠真因）。 */
	pendingToolKey: string
	/** 当前运行批次的开盖时间戳：ensureProcessBatch 写入 head.startedAt（UI 层每秒 tick
	 *  显示「正在执行中 · Ns」），closeBatch 用它落整批耗时后清零。 */
	batchStartedAt: number
	/** 本轮已收口（done/error 落定）标记：【2026-11-26 用户报障「任务都执行完毕了，
	 *  移动端历史消息还有计时」真因】内核 forwarder 在 run 结束后仍会推迟到过程帧
	 *  （background agent_end / action_batch / 重连补帧），旧实现经 ensureProcessBatch
	 *  在【已终态】消息上重开 loading 盖子且无人再收口 → 盖子每秒刷「正在执行中 · Ns」
	 *  （settleTerminalBatchHeads 只挂在 file_changes 一条路径，无快照的 run 永不收敛）。
	 *  桌面同口径：finishStream 后 phase=PHASE_DONE，迟到帧不再 noteProcessInsert 开新批。
	 *  置位后过程帧在 consumeFrame 入口直接丢弃（变更卡/trace 等非过程帧不受影响）；
	 *  新 run 接流（running.add）/ 切轮 resetTurnState 清零。 */
	runSettled: boolean
}
const turnStates: Map<string, TurnState> = new Map<string, TurnState>()

function turnStateOf(id: string): TurnState {
	let state: TurnState | undefined = turnStates.get(id)
	if (state == null) {
		state = {
			reasonKey: '', reasonOwner: '', batchId: '', batchOpen: false,
			startedAt: Date.now(), tools: 0, reasons: 0, agents: 0, batches: 0, texts: 0, textKey: '',
			toolStarts: new Map<string, number>(), agentKeys: new Map<string, string>(), pendingToolKey: '', batchStartedAt: 0,
			runSettled: false
		}
		turnStates.set(id, state)
	}
	return state
}

function resetTurnState(id: string): void {
	// 轮重置＝正文缓冲作废（重试丢弃/新轮/回放重建都走这里）：
	// 在途 delta 属于被丢弃的旧尝试，落账会把废文本写进新轮
	dropTextBuf(id)
	turnStates.set(id, {
		reasonKey: '', reasonOwner: '', batchId: '', batchOpen: false,
		startedAt: Date.now(), tools: 0, reasons: 0, agents: 0, batches: 0, texts: 0, textKey: '',
		toolStarts: new Map<string, number>(), agentKeys: new Map<string, string>(), pendingToolKey: '', batchStartedAt: 0,
		runSettled: false
	})
}

function nextBlockId(): string {
	msgSeq += 1
	return 'b' + msgSeq.toString()
}

function emptyChatMessage(id: string, role: 'user' | 'ai', text: string, status: ChatMsgStatus, thinking: boolean, steer: boolean): ChatMessage {
	return {
		id, role, text, meta: '', status, thinking,
		blocks: [], summary: '', compactOpen: false,
		counts: { tools: 0, reasons: 0, agents: 0, batches: 0, texts: 0 },
		degradedNotice: '', bgPolling: false,
		imageUrls: [], imagePaths: [],
		steer
	}
}

function emptyBlock(kind: ChatBlockKind, label: string, icon: string): ChatBlock {
	return {
		id: nextBlockId(), kind, label, icon, args: '', preview: '', body: '',
		status: 'loading', duration: '', startedAt: 0, failed: false,
		// agent（子智能体徽章）与 error/retry/qa/notice 一样不随 Compact 折叠：
		// 桌面徽章挂在气泡本体，不在 [data-turn-process] 容器内，收口后仍常驻。
		// 【2026-11-28 用户报障「压缩提示应在对应批次里，而不是和正文同级」】
		// compacted 分隔线已改判过程行（PC PROCESS_SELECTOR 同口径）：process=true，
		// 随批次收口折叠、随整轮 Compact 收起，展开后按原时序位置露出
		process: kind !== 'error' && kind !== 'retry' && kind !== 'qa' && kind !== 'notice' && kind !== 'agent',
		batchId: '', batchCount: 0, batchCollapsed: false, agentName: '', actionId: '',
		interact: '', questions: [], answers: [], submitting: false, submitError: '',
		command: '', hitlDecision: '', resolvedText: '', resolvedItems: [], changes: [], changesOpen: false, rowOpen: false,
		bareTool: '', fileName: '', diffAdd: '', diffDel: '', thoughtTime: '', compactDetail: '',
		diffRaw: '', oldRaw: '', newRaw: '', commandRaw: '', todosRaw: ''
	}
}

/** 按 key 查过程块【只在本轮流式尾气泡内查】。
 *
 *  【消息错乱真因】旧实现从 conv.messages 末尾向前扫描【全部】AI 消息，且匹配
 *  `item.actionId === key`、`item.agentName === key`。历史回放后同一会话里会有
 *  多轮消息，actionId / agentName 在多轮之间会重复（rerun、子智能体同名复用、
 *  断线重连重复下发），于是新一帧会命中【上一轮】的块并把内容写进去：
 *  表现就是「消息错乱」—— 新回复的思考/工具窜到几天前那条消息里，
 *  旧消息被改写、新消息空着。
 *  桌面端每个 run 只操作当前气泡（renderRoot(sess) 单容器），从不跨轮查。
 *  这里同口径：只查最后一条 AI 消息；尾条不存在时才回退全量（回放首帧场景）。 */
function blockOf(conv: Conversation, key: string): ChatBlock | null {
	const tail: ChatMessage | null = lastAiMessage(conv)
	// 【流式锚定 · 2026-12-14】命中判定必须走挂起锚定消息（见 lastAiMessage 注释），
	// 否则交互卡建在锚定消息、幂等查找却查裸尾条：同 actionId 的补帧在尾条上查不到
	// 已闭环的卡 → 翻回待答/重复建卡，且卡被 push 到新气泡里画在正文下面。
	if (tail != null) {
		const anchor: ChatMessage = streamingAnchorOf(conv, tail)
		if (anchor !== tail) {
			const hitA: ChatBlock | undefined = anchor.blocks.find((item: ChatBlock): boolean =>
				item.id === key || item.actionId === key || (item.agentName.length > 0 && item.agentName === key))
			if (hitA != null) return hitA
		}
	}
	// 【有尾条时绝不下探历史轮】块 id 会被 ensureBlock 覆写成 `tool:<actionId>` /
	// `agent:<invocationId>` 这类跨轮可复用的键，一旦允许「尾条没命中就扫旧轮」，
	// 新一轮的同名工具/同名子智能体就会命中几天前那条消息里的块并往里写。
	// 尾条不存在时同样不扫历史：ensureBlock 会走 ensureStreamingTail 建占位，
	// 根本不需要跨轮查找（桌面 renderRoot(sess) 同样只看当前容器）。
	if (tail == null) return null
	const hit: ChatBlock | undefined = tail.blocks.find((item: ChatBlock): boolean =>
		item.id === key || item.actionId === key || (item.agentName.length > 0 && item.agentName === key))
	return hit != null ? hit : null
}

function ensureBlock(conv: Conversation, key: string, kind: ChatBlockKind, label: string, icon: string): ChatBlock {
	const found: ChatBlock | null = blockOf(conv, key)
	if (found != null) return found
	const msg: ChatMessage = ensureStreamingTail(conv) as ChatMessage
	const state: TurnState = turnStateOf(conv.id)
	const block: ChatBlock = emptyBlock(kind, label, icon)
	block.id = key
	block.batchId = state.batchId
	if (kind === 'tool') state.tools += 1
	if (kind === 'thinking') state.reasons += 1
	if (kind === 'agent') state.agents += 1
	msg.blocks.push(block)
	// 回读 proxy：push 后必须从响应式数组取，直接持有原始对象不触发视图更新
	const fresh: ChatBlock = msg.blocks[msg.blocks.length - 1]
	/* 【code review 补洞 · 入口 sink 的帧内窗口】consumeFrame 入口的 sinkChangesBlocks
	   只在「本帧开始时」收敛一次；本帧内若有变更卡在尾（挂起段收口/上一帧迟到快照）
	   而本帧又新建块（HITL 审批卡/问答卡/重试/notice 等【非过程帧】不走帧末 sink），
	   push 会把新块排到卡片之后——下一帧入口才纠正，交互卡可能长时间停在卡下方
	   （挂起期没有后续帧）。在唯一建块漏斗处补一次幂等收敛（常态零写入）：
	   任何新块落地即保证卡片仍在过程区末尾。 */
	sinkChangesBlocks(msg)
	return fresh
}

/** 过程帧到来时保证处于一个运行批次（桌面 GourdTurnBatch.ensureBatch 同款）：
 *  连续过程帧共用同一盖子；正文 / 轮结束收口后，下一批过程帧再开新批次。 */
function ensureProcessBatch(conv: Conversation, label: string): void {
	const state: TurnState = turnStateOf(conv.id)
	if (state.batchOpen) return
	const msg: ChatMessage = ensureStreamingTail(conv) as ChatMessage
	state.batchId = nextBlockId()
	state.batchOpen = true
	state.batches += 1
	state.batchStartedAt = Date.now()
	const head: ChatBlock = emptyBlock('batch', label, 'bars')
	head.id = state.batchId
	head.batchId = state.batchId
	head.status = 'loading'
	head.startedAt = state.batchStartedAt
	// 【口径纠正 2026-11 用户澄清】「默认折叠」指的是工具/思考的【卡体全文】
	// （rowOpen=false，点行头才展开），不是批次盖子本身：运行中批次必须默认
	// 【展开】（PC createHeader data-batch-open='true' 同款，成员行可见、
	// 限高滚动窗贴底跟随），closeBatch 收口后才折叠成一行统计。
	// 旧实现开盖即 batchCollapsed=true → 「正在执行中」恒收起，看不到过程。
	head.batchCollapsed = false
	msg.blocks.push(head)
}

/** 收口批次（按【盖子实体】而非全局 state.batchId 定位 · 2026-11-27 用户报障
 *  「任务都执行结束了，进入任务消息顶部还展示正在执行中」真因修复）。
 *
 *  旧实现 `if (!state.batchOpen) return` + 按 state.batchId 找盖子：盖子一旦
 *  与全局轮状态失配就永远收不掉——① 回放 done 分支已 closeBatch 置 batchOpen=false，
 *  其后迟到过程帧经 ensureProcessBatch 重开盖子；若随后 user 帧走「空尾条丢弃」
 *  分支（不 resetTurnState），新轮的 closeBatch 只认新 batchId，旧盖子成孤儿；
 *  ② finishProcessingTail 收口更早轮后 state 已指向下一轮，done/切轮再收口时
 *  上一轮的 loading 盖子无人认领。孤儿盖子 status=loading + startedAt>0 →
 *  batchLabel 每秒刷「正在执行中 · Ns」，且位于消息顶部，正是用户截图形态。
 *
 *  新口径：直接扫尾条 blocks 里【全部】loading 批次盖子逐一收口（常态只有一个，
 *  与旧行为一致；孤儿盖子一并收敛），成员按【盖子自身 id】统计与连坐折叠。
 *
 *  【codereview 修复 · 热路径】closeBatch 每个 text 帧（token 级 delta）都会调用：
 *  无盖子时必须 O(尾条块数) 早退，绝不扫全 conv.messages（长会话每 token 扫全量
 *  块 = 真机卡顿）。更早轮孤儿盖子的全量扫描只挂低频终态点（settleOrphanLids：
 *  done/error/markStopped/replay 兜底），每轮边界一次。
 *
 *  【codereview 修复 · 失配窗口】尾条全部 loading 盖子收口后 state 必须【无条件】
 *  清：state 只可能指向尾条上的批次（ensureProcessBatch 挂 ensureStreamingTail），
 *  若按 batchId 命中才清，失配 state（指向已收口/不存在盖子）会残留 batchOpen=true
 *  → ensureProcessBatch 早退，新过程成员挂到已收口盖子 id 下被折叠永久隐藏。 */
function closeBatch(conv: Conversation, failed: boolean): void {
	const state: TurnState = turnStateOf(conv.id)
	/* 【报错/停止轮的后台任务行】failed=true 只来自 error 分支与手动停止：run 已终止，
	   子 token 随父 cancel 传播，但内核不再补 agent_end 配对帧——面板行会永远停在
	   「已运行 Ns」+ 可点 🗑（点了必 not_found）。就地定格为 reject（文案「任务已结束」，
	   不谎称「已完成」：bash 后台命令在父 run 结束后可能仍在跑，只是本会话不再追踪）。
	   done 轮不走这里：后台 bash / 子代理在轮结束后仍可能真在跑，等 bg_done / agent_end 收口。
	   放在最前（含「无盖子早退」路径）：定格不依赖是否有 loading 盖子。 */
	if (failed) settleBgTasksOnStop(conv)
	const msg: ChatMessage | null = lastAiMessage(conv)
	if (msg == null) {
		state.batchOpen = false
		state.batchId = ''
		state.batchStartedAt = 0
		return
	}
	const heads: ChatBlock[] = msg.blocks.filter((item: ChatBlock): boolean =>
		item.kind === 'batch' && item.status === 'loading')
	/* 【无盖子的 state 清理必须无条件】旧版「heads.length===0 且 batchOpen=false
	   就不清」会把失配的 batchId 残留给下一轮：ensureProcessBatch 先写新 batchId
	   再 push 盖子，push 前的任何异常/清场都会让 state 指向不存在的盖子——
	   此后新成员挂新 id、closeBatch 按旧 id 找不到 head（正是孤儿盖子链）。
	   同时这是 text 帧热路径的快速出口：只做尾条 filter，不碰更早轮。 */
	if (heads.length === 0) {
		state.batchOpen = false
		state.batchId = ''
		state.batchStartedAt = 0
		return
	}
	heads.forEach((head: ChatBlock): void => {
		// 成员数按「真实归属」统计：直接数挂在【本盖子 id】下的成员块
		let members: number = 0
		let toolCount: number = 0
		let thinkCount: number = 0
		msg.blocks.forEach((item: ChatBlock): void => {
			if (item.kind === 'batch' || item.batchId !== head.id) return
			members += 1
			if (item.kind === 'tool') toolCount += 1
			else if (item.kind === 'thinking') thinkCount += 1
		})
		// PC 收口文案：「执行工具 N 次 · 思考 M 次」分类计数（穿透并行组），
		// 两项全 0 才回落「已处理」；收口后不显示耗时（PC labelText 同口径）。
		const parts: string[] = []
		if (toolCount > 0) parts.push(t('chat.batch_done_count', { count: toolCount.toString() }))
		if (thinkCount > 0) parts.push(t('chat.batch_thinking_count', { count: thinkCount.toString() }))
		head.label = parts.length > 0 ? parts.join(' · ') : t('chat.batch_done')
		head.status = failed ? 'reject' : 'done'
		head.batchCollapsed = true
		head.batchCount = members
		head.duration = ''
		head.startedAt = 0
		msg.blocks.forEach((item: ChatBlock): void => {
			// 子智能体徽章不随批次折叠：桌面 appendAgentBadge 直接挂气泡，不进过程容器
			if (item.kind === 'agent') return
			if (item.id !== head.id && item.batchId === head.id) item.batchCollapsed = true
		})
	})
	// 【空壳盖子不进历史 · 2026-11-27 用户报障「第一条消息多个已处理」】
	// 零成员批次（过程帧丢了/迟到帧开盖即收）收口后只剩一行「已处理」空壳，
	// 没有任何可展开内容——留在终态消息里就是多余的一行。收口后统一移除。
	pruneEmptyBatchHeads(msg)
	// 尾条全部 loading 盖子已收口 → state 无条件清（见头注释「失配窗口」）
	state.batchOpen = false
	state.batchId = ''
	state.batchStartedAt = 0
}

/** 终态消息里零成员批次盖子的清道夫：盖子收口后若无任何成员挂在它 id 下，
 *  「已处理」空壳没有可折叠内容，删除（用户报障截图第一行孤零零「已处理」）。
 *  只动已收口盖子（done/reject），loading 活批次绝不触碰。 */
/* 【2026-12-20 第二屏卡死真因之一 · O(盖子数 × 块数) 嵌套扫描】
   旧实现每个已收口盖子都再全量扫一遍 blocks 数成员（嵌套 forEach），而它同时挂在
   closeBatch（每个 text 帧热路径）、settleLoadingHeadsOf、settleOrphanLids 三处。
   回放实测第二屏一页 25,928 帧里调用 5,669 次，内层比较 2.96 亿次（单条消息累积
   数千块 + 上千盖子）→ UI 线程长时间阻塞。
   改单趟：先统计每个 batchId 的成员数，再找出零成员的已收口盖子，最后按集合过滤。
   语义与旧口径逐项等价（成员 = kind !== 'batch' 且 batchId === 盖子 id）。 */
function pruneEmptyBatchHeads(msg: ChatMessage): void {
	const memberCounts: Map<string, number> = new Map<string, number>()
	for (let i = 0; i < msg.blocks.length; i++) {
		const item: ChatBlock = msg.blocks[i]
		if (item.kind === 'batch') continue
		const bid: string = item.batchId
		if (bid.length === 0) continue
		const prev: number | undefined = memberCounts.get(bid)
		memberCounts.set(bid, prev == null ? 1 : prev + 1)
	}
	const emptyIds: string[] = []
	for (let i = 0; i < msg.blocks.length; i++) {
		const head: ChatBlock = msg.blocks[i]
		if (head.kind !== 'batch' || head.status === 'loading') continue
		if (!memberCounts.has(head.id)) emptyIds.push(head.id)
	}
	if (emptyIds.length === 0) return
	const emptySet: Set<string> = new Set<string>()
	for (let i = 0; i < emptyIds.length; i++) emptySet.add(emptyIds[i])
	msg.blocks = msg.blocks.filter((item: ChatBlock): boolean =>
		!(item.kind === 'batch' && emptySet.has(item.id)))
}

/** 更早轮孤儿盖子全量收敛（低频：只挂轮终态点，绝不在 text 热路径调用）。
 *  盖子失配不止发生在尾条：上一轮收口时 state 已指向下一轮（finishProcessingTail/
 *  切轮先重置），旧轮的 loading 盖子同样无人认领。扫【全部已终态的更早 AI 行】——
 *  它们不可能再有活批次（终态闸门保证），扫到 loading 必是孤儿，就地定格。
 *  processing 行（挂起续跑/运行中）绝不触碰；不碰 TurnState（尾条由 closeBatch 管）。 */
function settleOrphanLids(conv: Conversation): void {
	const tail: ChatMessage | null = lastAiMessage(conv)
	conv.messages.forEach((row: ChatMessage): void => {
		if (row.role !== 'ai' || row === tail) return
		if (row.status !== 'done' && row.status !== 'stopped') return
		settleLoadingHeadsOf(row)
		pruneEmptyBatchHeads(row)
	})
}

/** 轮终态 Compact：只留最终正文 + 一行统计摘要（桌面 compactBubble(ended:true) 同款）。
 *  桌面门禁（app-turn-display.js:600-712）：
 *  - FATAL_SELECTOR（.err-bubble/.chunk-error）命中 → classifyChildren 返回 null，
 *    不生成整轮摘要；批次盖子仍由 closeBatch 保持收口，错误块 process=false 常驻。
 *  - ended:true 时「无最终正文」的纯工具轮【也允许】折成一行统计摘要；
 *    但停止/挂起终态（endStatus !== 'done'）且无正文时返回 null。
 *  所有调用方都是终态（done/error/stopped/suspended/回放收口），故按 ended:true 处理。 */
function compactTurn(msg: ChatMessage, state: TurnState, elapsed: number, status: 'done' | 'stopped' | 'suspended'): void {
	// noFinal 判定必须看到完整正文：先落账在途合帧缓冲（否则慢流收尾时
	// msg.text 还差最后 120ms 的 delta，「无正文」误判会吞掉整轮 Compact）
	textBufs.forEach((buf: TextBuf, id: string): void => {
		if (buf.msg === msg) flushTextBuf(id)
	})
	// 最后一段正文提升为 msg.text 最终正文（复制源/锚点/历史快照依赖），
	// 之前的段留在过程区随 Compact 折叠（桌面「最后一个非空 .md-content = final」）。
	// 不依赖 textBufs 有无残留：慢流收口时缓冲可能已被非 text 帧 flush 清空。
	for (let ci = 0; ci < conversations.value.length; ci++) {
		const conv: Conversation = conversations.value[ci]
		if (conv.messages.indexOf(msg) >= 0) { promoteLastTextSegment(conv, msg); break }
	}
	// 【code review 收敛】fatal 判定与 promoteLastTextSegment / fillMissingFinalText 的
	// 错误锚点共用 hasFatalBlock：三处口径同源，日后改 promote 顺序不会悄悄破坏。
	const fatal: boolean = hasFatalBlock(msg)
	const noFinal: boolean = msg.text.trim().length === 0
	// 轮收口即等待结束：bg_polling waiting:false 成对帧若丢在收口之后，提示行不得残留
	msg.bgPolling = false
	// 失败证据轮 / 无正文的停止或挂起轮：不生成整轮折叠（错误块本身常驻可见）
	if (fatal || (noFinal && status !== 'done')) {
		msg.summary = ''
		msg.compactOpen = true
		return
	}
	/* texts 按 blocks 真实计数：state.texts 是「经 closeTextSegment 收口」的累加器，
	 * 问答续跑翻回 processing 时被清零，而卡前正文段此后【留在原位不再经历收口】
	 * （锚点判定不提升 + 还原去重不重插）→ 永远计不回来。过程区里 kind='text' 的段
	 * 数就是用户能看到的段数，直接数（与 fillMissingFinalText 重算 Compact 同口径）。 */
	let textSegs: number = 0
	msg.blocks.forEach((item: ChatBlock): void => {
		if (item.kind === 'text' && hasVisibleContent(item.body)) textSegs += 1
	})
	msg.counts = { tools: state.tools, reasons: state.reasons, agents: state.agents, batches: state.batches, texts: textSegs }
	// 摘要头只留「状态词 + 耗时」（如「已完成 12s」）；分类计数不再拼长文本——
	// 窄屏下「已完成 · 102 次工具调用 · …」必然折行且与展开过程区叠字（用户报障遮挡），
	// 改为气泡层按 counts 渲染「图标+数字」紧凑 chips（长按 chip 弹 chat.turn.* 全文案 toast）。
	// 状态词 + 空格 + 耗时（<1s/Ns/Nmin Ns），不是「已完成 {n}s」插值（PC chat.turn_done 无占位符）
	const elapsedLabel: string = formatBatchElapsed(Date.now() - Math.max(0, elapsed) * 1000)
	const doneHead: string = elapsed > 0 ? t('chat.turn.doneNoTime') + ' ' + elapsedLabel : t('chat.turn.doneNoTime')
	msg.summary = status === 'suspended' ? t('chat.turn.suspended')
		: (status === 'stopped' ? t('chat.turn.stopped') : doneHead)
	msg.compactOpen = false
}

/** 失败证据轮不生成 Compact 折叠：把过程区展开，错误/重试/交互凭据保持常驻。 */
function revealProcess(msg: ChatMessage | null): void {
	if (msg == null) return
	msg.summary = ''
	msg.compactOpen = true
}

/** 桌面 clearRetryChunk：retry 是临时提示，后续任何真实内容到达即移除，
 *  且同一时刻只保留一张（app-message.js:2824-2848 复用同一元素）。
 *  【2026-12-20 第二屏卡死真因之一】consumeFrame 每帧（回放期尾条一直 processing）
 *  都无条件重建整份 blocks 数组并 msg.blocks = kept：第二屏 25,928 帧 × 单条消息
 *  数千块 = 亿级 push + 每帧整数组替换（触发响应式重算）。绝大多数帧根本没有
 *  retry 块：先扫到存在再重建，没有就零分配零写入。 */
function clearRetryBlocks(msg: ChatMessage): void {
	let hasRetry: boolean = false
	for (let i = 0; i < msg.blocks.length; i++) {
		if (msg.blocks[i].kind === 'retry') { hasRetry = true; break }
	}
	if (!hasRetry) return
	const kept: ChatBlock[] = []
	msg.blocks.forEach((item: ChatBlock): void => {
		if (item.kind !== 'retry') kept.push(item)
	})
	msg.blocks = kept
}

/** Rust stream_retry / error_discarding 的 discardPartial 语义：
 *  丢弃该次失败尝试已经吐出的半成品正文与过程行（桌面 discardPartialRetryDom 同款）。 */
function discardPartialAttempt(conv: Conversation): void {
	const msg: ChatMessage | null = lastAiMessage(conv)
	if (msg == null || msg.status !== 'processing') return
	// 在途合帧 delta 属于失败尝试：直接作废，绝不落账进被清空的正文
	dropTextBuf(conv.id)
	msg.text = ''
	msg.blocks = []
	resetTurnState(conv.id)
	revealProcess(msg)
}

/** 思考行收口（PC「思考中」→「已思考 (Ns)」+ 移除计时器）：
 *  reasonKey 被清空的所有路径（工具开始/正文到达/子代理/批次声明）都意味着上一段思考结束。
 *  只收口【本会话尾条】里仍 loading 的思考块，落耗时文案；已收口的不重复写。 */
function settleThinking(conv: Conversation): void {
	const msg: ChatMessage | null = lastAiMessage(conv)
	if (msg == null) return
	msg.blocks.forEach((item: ChatBlock): void => {
		if (item.kind !== 'thinking' || item.status !== 'loading') return
		item.status = 'done'
		const secs: number = item.startedAt > 0 ? Math.max(1, Math.round((Date.now() - item.startedAt) / 1000)) : 0
		item.thoughtTime = secs > 0 ? secs.toString() + 's' : ''
		item.label = secs > 0 ? t('chat.segment.thinkingDone', { time: item.thoughtTime }) : t('chat.action_thinking_done')
		item.startedAt = 0
	})
}

/* 【2026-12-20 第二屏卡死真因之一 · 正文全量切分 O(L²)】
   旧实现每次调用都 text.split('\n').filter(...) 切分【整段累积正文】（appendOwnedText /
   bufferFinalText 在回放中每帧每 delta 都调它）。用真实会话 work-mw6lx7wo 第二屏
   （rounds=8&beforeSeq=113783）25,928 帧回放实测：previewOf 调用 24,223 次，累计扫描
   约 4 亿字符（.tmp-consume-sim.cjs 实测 401.3M；旧口径每次还额外分配整段行数组），
   同步跑在 UI 线程上就是数秒级卡死。
   预览只需要一行（last=false 取第一条可见行、last=true 取最后一条）：逐行向前/向后
   扫描，命中即止，只切这一行；可见性判定与旧口径完全一致（空行/HTML 注释跳过）。
   单行超长时只切前 4096 字符做摘要（预览最终只留 120 字符，不影响展示语义），
   杜绝「一整段无换行大文本」退化成 O(L²) 分配。 */
const PREVIEW_SCAN_WINDOW: number = 4096

function previewOf(text: string, last: boolean): string {
	let line: string = ''
	if (last) {
		let end: number = text.length
		while (end > 0) {
			/* 【2026-12-22 限窗 · 无换行大段正文的 O(L²)】「找换行」这个动作本身也要有上限：
			   思考正文常常一整段一个换行都没有，旧实现 lastIndexOf('\n', end-1) 在这种文本上
			   每次 delta 都要从尾扫到头（回前台补帧 8.8 万帧 × 逐帧累积体量 → 亿级字符扫描；
			   与 appendOwnedText 的 block.body += delta 并列的两大主耗）。
			   改成：只在尾部 4096 字符的窗口（win）里找换行，窗口内没有换行就把这一窗当成
			   「一行」交给下面的 120 字符截断——预览只留一行摘要，展示语义不变。
			   【codereview 2026-12-23】窗口扫不到可见内容时【必须继续往前一窗】而不是 break：
			   上一版「无换行即收工」在「正文后跟 4096+ 空白」这类文本上会把预览直接丢空
			   （旧实现会一路扫到可见行为止）。每轮仍然只扫一窗（4096 字符），
			   只有纯空白的病态文本才会多走几窗。
			   【已知且有意的语义差】末行本身超过 4096 字符且整行无换行时，旧实现从这里一路
			   lastIndexOf 回到行首 → 摘要取【行头】；现在取的是【尾窗】（= 最新的一段）。
			   要保留「行头」就得为找行首把整段扫一遍，正是本次要消灭的 O(L²)；预览只是 120
			   字符的折叠摘要，取尾部对「正在流式增长的正文/思考」反而更贴近当下内容。 */
			const floor: number = end > PREVIEW_SCAN_WINDOW ? end - PREVIEW_SCAN_WINDOW : 0
			const win: string = text.slice(floor, end)
			const rel: number = win.lastIndexOf('\n')
			const nl: number = rel < 0 ? -1 : floor + rel
			const start: number = nl < 0 ? floor : nl + 1
			const s: string = text.slice(start, start + PREVIEW_SCAN_WINDOW < end ? start + PREVIEW_SCAN_WINDOW : end).trim()
			if (s.length > 0 && !s.startsWith('<!--') && !s.startsWith('-->')) {
				line = s
				break
			}
			if (nl >= 0) { end = nl; continue }
			if (floor === 0) break
			end = floor
		}
	} else {
		let start: number = 0
		while (start <= text.length) {
			// 同款限窗：只看前 4096 字符的窗口（旧实现无换行时把整段累积正文扫一遍 O(L)）
			const cap: number = start + PREVIEW_SCAN_WINDOW < text.length ? start + PREVIEW_SCAN_WINDOW : text.length
			const win: string = text.slice(start, cap)
			const rel: number = win.indexOf('\n')
			const nl: number = rel < 0 ? -1 : start + rel
			const end: number = nl < 0 ? cap : nl
			const s: string = text.slice(start, end).trim()
			if (s.length > 0 && !s.startsWith('<!--') && !s.startsWith('-->')) {
				line = s
				break
			}
			// 同款回退：这一窗没换行也没可见内容 → 挪到下一窗继续找，不丢预览
			if (nl >= 0) { start = nl + 1; continue }
			if (cap >= text.length) break
			start = cap
		}
	}
	if (line.length === 0) return ''
	// 常见行内标记降噪：标题井号/列表星号/引用尖括号/加粗星号（只动首尾，不改语义）
	while (line.startsWith('#')) line = line.slice(1).trim()
	if (line.startsWith('> ')) line = line.slice(2).trim()
	if (line.startsWith('- ') || line.startsWith('* ')) line = line.slice(2).trim()
	line = line.split('**').join('')
	return line.length > 120 ? line.slice(0, 120) + '…' : line
}

/** 内核已给 durationMs 时原样优先，否则按起始时间现算（与批次 tick 共用 formatElapsed）。 */
function durationLabel(startedAt: number, raw: string): string {
	return raw.length > 0 ? raw : formatElapsed(startedAt)
}

/** 字节数人类可读（PC 骨架参数进度 B/KB/MB 同口径） */
function formatBytes(n: number): string {
	if (n < 1024) return n.toString() + ' B'
	if (n < 1024 * 1024) return (Math.round(n / 102.4) / 10).toString() + ' KB'
	return (Math.round(n / 104857.6) / 10).toString() + ' MB'
}

function statusOf(frame: LinkFrame): ChatBlockStatus {
	if (frame['failed'] === true || frameArgs(frame)['success'] === false) return 'reject'
	if (frame['suspended'] === true) return 'warn'
	return 'done'
}

/** 帧上的 args 可能是 UTSJSONObject / 普通对象；只安全读取字符串字段 */
function frameArgs(frame: LinkFrame): ApiBody {
	const args = frame['args']
	if (args != null && typeof args === 'object') return args as ApiBody
	// 某些内核/中转会把 args 序列化成 JSON 字符串：不兼容会把 file_changes
	// 的 files[] 当成空对象，产物卡永远不出现（回放后只剩最终正文）。
	if (typeof args !== 'string' || args.length === 0) return {}
	try {
		const parsed: unknown = JSON.parse(args as string)
		return parsed != null && typeof parsed === 'object' ? parsed as ApiBody : {}
	} catch (_) {
		return {}
	}
}

function argString(frame: LinkFrame, key: string): string {
	return fieldString(frameArgs(frame), key)
}

/** 子智能体身份：优先 invocationId，回退名称 + 描述（对齐桌面端 resolveAgentState）。
 *  两套内核的归属字段命名不同：Java 用 args.agentDesc，Rust 用 args.description；
 *  text / reason 帧可能不带 args，此时回退顶层 toolName（agent_* 帧恒为 agentName）。 */
function agentArgDesc(frame: LinkFrame): string {
	const args = frameArgs(frame)
	const desc = fieldString(args, 'description')
	return desc.length > 0 ? desc : fieldString(args, 'agentDesc')
}

/* ---------------- 交互卡（question / hitl）解析与作答 ---------------- */

/** 把 question 帧的 args.questions 解析成可渲染题面（契约 §5.1 冻结形状）。
 *  纯函数、逐字段判型：帧字段来自模型生成的 JSON，任何一项都可能缺或类型不对，
 *  解析失败只降级为空数组，绝不抛异常打断整条帧链。
 *  description 与 detail 是历史别名（模型两种都写过），统一收进 description。 */
function parseAskQuestions(frame: LinkFrame): AskQuestion[] {
	const args = frameArgs(frame)
	const raw = args['questions']
	if (!Array.isArray(raw)) return []
	const out: AskQuestion[] = []
	const rows = raw as ApiBody[]
	for (let i = 0; i < rows.length; i++) {
		const q = rows[i]
		if (q == null || typeof q !== 'object') continue
		const row = q as ApiBody
		const options: AskOption[] = []
		const rawOpts = row['options']
		if (Array.isArray(rawOpts)) {
			const optRows = rawOpts as ApiBody[]
			for (let j = 0; j < optRows.length; j++) {
				const o = optRows[j]
				if (o == null || typeof o !== 'object') continue
				const opt = o as ApiBody
				// description 优先，detail 是模型自发用过的别名；两者都缺才留空
				const desc = fieldString(opt, 'description')
				options.push({
					label: fieldString(opt, 'label'),
					description: desc.length > 0 ? desc : fieldString(opt, 'detail'),
					recommended: opt['recommended'] === true
				})
			}
		}
		out.push({
			header: fieldString(row, 'header'),
			detail: fieldString(row, 'detail'),
			options: options,
			multiSelect: row['multiSelect'] === true
		})
	}
	return out
}

/** 新建空作答态：题数与 questions 等长同序，answered=false 表示未作答。
 *  出站时未作答的题按 skipped=true 提交（桌面 buildQuestionAnswersPayload 同款），
 *  这样后端拿到的 answers 数组长度恒等于题数，不会因缺项错位。 */
function emptyAskAnswers(count: number): AskAnswer[] {
	const out: AskAnswer[] = []
	for (let i = 0; i < count; i++) {
		out.push({
			index: i, text: '', selectedLabel: '', selectedLabels: [],
			supplement: '', skipped: false, custom: false, answered: false
		})
	}
	return out
}

/** 单选题出站文本：选项与补充并存时拼成「选项（补充：…）」，
 *  与后端 formatAnswerText 的「（用户自定义回答）」括号风格一致。 */
function composeAskText(selectedLabel: string, supplement: string): string {
	const sel: string = selectedLabel.trim()
	const sup: string = supplement.trim()
	if (sel.length === 0) return sup
	if (sup.length === 0) return sel
	return sel + '（补充：' + sup + '）'
}

/** 多选题出站文本：选中 label 以「、」连接，自由输入作为附加项追加在尾部。 */
function composeAskMultiText(labels: string[], supplement: string): string {
	const parts: string[] = []
	for (let i = 0; i < labels.length; i++) {
		if (labels[i].length > 0) parts.push(labels[i])
	}
	const sup: string = supplement.trim()
	if (sup.length > 0) parts.push(sup)
	return parts.join('、')
}

/** 作答态是否已有内容（用于「可以提交了吗」与未答题的 skipped 判定） */
function askAnswered(a: AskAnswer): boolean {
	return a.text.trim().length > 0
}

function askAnswerOf(block: ChatBlock, index: number): AskAnswer | null {
	if (index < 0 || index >= block.answers.length) return null
	return block.answers[index]
}

/** 答案回填：把 question_answered / hitl_released 帧里的内容写进已闭环卡。
 *  帧形状：question_answered { args: { answers: [{index,text,skipped,custom,texts?}] } }。
 *  拿不到结构化数组时退回空串，仍把卡置为 resolved（卡片已闭环这一事实优先）。 */
function resolvedAnswersText(frame: LinkFrame): string {
	const answers = frameArgs(frame)['answers']
	if (!Array.isArray(answers)) return ''
	const rows = answers as ApiBody[]
	const parts: string[] = []
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]
		if (row == null || typeof row !== 'object') continue
		const item = row as ApiBody
		if (item['skipped'] === true) continue
		const text: string = fieldString(item, 'text').trim()
		if (text.length > 0) parts.push(text)
	}
	return parts.join(' / ')
}

/* ---------------- 问答记录整形（PC app-message.js questionOptionView /
   formatQuestionAnswerForRecord 同构 · 2026-11-28 用户报障「移动端问答卡显示与
   PC 不一致」）----------------

   取证（PC 注释）：419 个选项里 90% 是「标题：解释」整段塞在 label 里，中位 40 字、
   p90 111。原样上屏 = 一屏长段落，记录卡「选了什么」根本扫不出来。整形只作用于
   展示：出站答案与选中判定一律用原始 label，答案协议零改动。 */

/** 标题长度区间（码点）。下限 2：取证里「方案A」只有 3 字却是有意义的标题。 */
const ASK_LABEL_TITLE_MIN = 2
const ASK_LABEL_TITLE_MAX = 24
/** 候选分隔符：逗号/分号刻意不入表（常出现在标题内部，按它劈会把标题切碎）。 */
const ASK_LABEL_SEPARATORS: string[] = ['：', ':', '｜', '|', '——', '—', ' - ']

/** 码点长度（CJK 一字一计）。UTS 无 Array.from 可选链兜底，按码点循环更稳。 */
function askTextLen(text: string): number {
	let n: number = 0
	for (let i = 0; i < text.length; i++) {
		const code: number = text.charCodeAt(i)
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) i += 1
		n += 1
	}
	return n
}

/** 码点截取前 n 个字符（代理对不劈开）。 */
function askCodePointSlice(text: string, n: number): string {
	let out: string = ''
	let count: number = 0
	for (let i = 0; i < text.length; i++) {
		if (count >= n) break
		const code: number = text.charCodeAt(i)
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			out += text.charAt(i) + text.charAt(i + 1)
			i += 1
		} else {
			out += text.charAt(i)
		}
		count += 1
	}
	return out
}

/** 把「标题：解释」形态的长 label 拆成短标题 + 说明：取最靠前且标题落在
 *  2~24 码点的分隔点。找不到合格分隔点整段作标题（短 label 不需要拆）。 */
function splitAskLabel(label: string): AskRecordItem {
	const text: string = label == null ? '' : label
	let bestAt: number = -1
	let bestSepLen: number = 0
	for (let i = 0; i < ASK_LABEL_SEPARATORS.length; i++) {
		const sep: string = ASK_LABEL_SEPARATORS[i]
		const at: number = text.indexOf(sep)
		if (at <= 0) continue
		const headLen: number = askTextLen(text.substring(0, at))
		if (headLen < ASK_LABEL_TITLE_MIN || headLen > ASK_LABEL_TITLE_MAX) continue
		if (bestAt < 0 || at < bestAt) { bestAt = at; bestSepLen = sep.length }
	}
	if (bestAt < 0) return { header: '', title: text, desc: '', supplement: '', skipped: false, custom: false } as AskRecordItem
	// 说明开头紧跟的破折号/空白（「标题：—— 说明」）一并吃掉
	let desc: string = text.substring(bestAt + bestSepLen)
	while (desc.length > 0) {
		const c: string = desc.charAt(0)
		if (c === ' ' || c === '\t' || c === '\n' || c === '-' || c === '—' || c === '–') desc = desc.substring(1)
		else break
	}
	return { header: '', title: text.substring(0, bestAt), desc: desc, supplement: '', skipped: false, custom: false } as AskRecordItem
}

/** 剥标题自带的推荐字样（配合推荐胶囊去重；recommended 为真才剥）。
 *  只认「推荐/推薦/recommended/rec」，不认「建议」（常是正文语义）。 */
function stripAskRecoWord(title: string): string {
	const raw: string = title == null ? '' : title
	let out: string = raw.trim()
	// 剥前导：[(【(]? 推荐 [)】)]? 及其后分隔符
	const leadWords: string[] = ['推荐', '推薦', 'recommended', 'Recommended', 'RECOMMENDED']
	let changed: boolean = true
	while (changed) {
		changed = false
		out = out.replace(/^[\s|｜·•\-\u2014\u2013]+/, '')
		let matched: boolean = false
		for (let i = 0; i < leadWords.length; i++) {
			const w: string = leadWords[i]
			if (out.indexOf(w) !== 0) continue
			let rest: string = out.substring(w.length)
			rest = rest.replace(/^[\s)）\]】]*[\s:：|｜·•\-\u2014\u2013]*/, '')
			out = rest
			matched = true
			break
		}
		if (matched) changed = true
	}
	// 剥结尾：分隔符 推荐括号形态（「B｜推荐」「…（推荐）」）
	out = out.replace(/[\s,，、|｜·•\-\u2014\u2013]*[(\[【（]?\s*(推荐|推薦|recommended|rec(?![a-zA-Z]))\s*[)\]】）]?[\s.。!！?？]*$/i, '')
	out = out.replace(/[\s:：|｜·•\-\u2014\u2013]+$/, '')
	out = out.trim()
	return out.length > 0 ? out : raw.trim()
}

/** 选项展示视图（PC questionOptionView）：模型给了 description 直接采用、绝不改 label；
 *  否则按分隔符兜底拆分。返回 title = 答案主文本，desc = 说明。 */
function askOptionTitleDesc(option: AskOption): AskRecordItem {
	const label: string = option.label == null ? '' : option.label
	const desc: string = option.description == null ? '' : option.description.trim()
	let title: string = label
	let detail: string = desc
	if (detail.length === 0) {
		const split: AskRecordItem = splitAskLabel(label)
		title = split.title
		detail = split.desc
	}
	if (option.recommended) {
		title = stripAskRecoWord(title)
		// 剥推荐字样把标题剥塌（「B｜推荐：…」→「B」）：真正的标题在说明第一句里
		if (askTextLen(title) < ASK_LABEL_TITLE_MIN && detail.length > 0) {
			const dot: number = detail.search(/[。．.！!？?；;\n]/)
			if (dot > 0) {
				const head: string = detail.substring(0, dot).replace(/[。．.！!？?；;\n]+$/, '').trim()
				if (askTextLen(head) >= ASK_LABEL_TITLE_MIN) {
					title = head
					detail = detail.substring(dot + 1).trim()
				}
			}
		}
		// 说明末尾括号形态的推荐字样也要剥（推荐由胶囊统一表达一次）
		const trimmed: string = detail.replace(/[\s,，、]*[(\[【（]\s*(推荐|推薦|recommended|rec(?![a-zA-Z]))\s*[)\]】）][\s.。!！?？]*$/i, '')
		if (trimmed.trim().length > 0) detail = trimmed.trim()
	}
	return { header: '', title: title, desc: detail, supplement: '', skipped: false, custom: false } as AskRecordItem
}

/** 把一条答案整形为记录展示视图（PC formatQuestionAnswerForRecord）。
 *  ① 点选 → 反查选项取短标题+说明，补充单独拎出；② 自定义 → 原样；
 *  反查不到退回原文，绝不丢信息。 */
function askRecordItemOf(question: AskQuestion | null, answerItem: ApiBody): AskRecordItem {
	const text: string = fieldString(answerItem, 'text')
	if (answerItem['skipped'] === true || text.trim().length === 0) {
		return { header: '', title: '', desc: '', supplement: '', skipped: true, custom: false } as AskRecordItem
	}
	if (question == null) {
		return { header: '', title: text, desc: '', supplement: '', skipped: false, custom: true } as AskRecordItem
	}
	const opts: AskOption[] = question.options
	// 多选：texts 逐项反查短标题（无 texts 的旧帧回退按「、」拆 text），直接排成一串
	if (question.multiSelect) {
		let parts: string[] = []
		const textsRaw = answerItem['texts']
		if (Array.isArray(textsRaw)) {
			const rows = textsRaw as any[]
			for (let i = 0; i < rows.length; i++) {
				const s: string = rows[i] == null ? '' : String(rows[i])
				if (s.length > 0) parts.push(s)
			}
		} else {
			parts = text.split('、')
		}
		const titles: string[] = []
		for (let i = 0; i < parts.length; i++) {
			const part: string = parts[i]
			if (part.length === 0) continue
			let title: string = part
			for (let j = 0; j < opts.length; j++) {
				if (opts[j].label.length > 0 && opts[j].label === part) { title = askOptionTitleDesc(opts[j]).title; break }
			}
			titles.push(title)
		}
		return { header: '', title: titles.join('、'), desc: '', supplement: '', skipped: false, custom: false } as AskRecordItem
	}
	const supPrefix: string = '（补充：'
	for (let i = 0; i < opts.length; i++) {
		const label: string = opts[i].label
		if (label.length === 0) continue
		let supplement: string = ''
		if (text === label) {
			supplement = ''
		} else if (text.indexOf(label + supPrefix) === 0 && text.charAt(text.length - 1) === '）') {
			supplement = text.substring(label.length + supPrefix.length, text.length - 1)
		} else {
			continue
		}
		const view: AskRecordItem = askOptionTitleDesc(opts[i])
		return { header: '', title: view.title, desc: view.desc, supplement: supplement, skipped: false, custom: false } as AskRecordItem
	}
	return { header: '', title: text, desc: '', supplement: '', skipped: false, custom: true } as AskRecordItem
}

/** 从 question_answered 帧 + 卡上题面生成记录行（题面只在卡上：帧里只有 answers，
 *  PC 同款从 _questionState 取）。帧缺题面时只渲染答案（宁可少题面，不可张冠李戴）。 */
function askRecordItemsOf(block: ChatBlock, frame: LinkFrame): AskRecordItem[] {
	const answers = frameArgs(frame)['answers']
	if (!Array.isArray(answers)) return []
	const rows = answers as ApiBody[]
	const out: AskRecordItem[] = []
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]
		if (row == null || typeof row !== 'object') continue
		const item: ApiBody = row as ApiBody
		const idxRaw = item['index']
		const idx: number = typeof idxRaw === 'number' ? idxRaw as number : i
		const q: AskQuestion | null = idx >= 0 && idx < block.questions.length ? block.questions[idx] : null
		const rec: AskRecordItem = askRecordItemOf(q, item)
		rec.header = q != null ? q.header : ''
		out.push(rec)
	}
	return out
}

/** 本地提交成功后的记录行：直接从作答态生成（帧到达时会覆写成权威值）。 */
function askRecordItemsFromAnswers(block: ChatBlock): AskRecordItem[] {
	const out: AskRecordItem[] = []
	for (let i = 0; i < block.answers.length; i++) {
		const a: AskAnswer = block.answers[i]
		const q: AskQuestion | null = i < block.questions.length ? block.questions[i] : null
		const rec: AskRecordItem = askRecordItemOf(q, {
			index: i, text: a.text, skipped: a.skipped, custom: a.custom,
			texts: a.selectedLabels.length > 0 && q != null && q.multiSelect ? a.selectedLabels.concat(a.supplement.trim().length > 0 ? [a.supplement] : []) : undefined
		} as ApiBody)
		rec.header = q != null ? q.header : ''
		out.push(rec)
	}
	return out
}

function agentNameOf(frame: LinkFrame): string {
	const name = fieldString(frameArgs(frame), 'agentName')
	return name.length > 0 ? name : fieldString(frame, 'toolName')
}

function agentKeyOf(frame: LinkFrame): string {
	const invocation = fieldString(frameArgs(frame), 'invocationId')
	if (invocation.length > 0) return 'agent:' + invocation
	const name = agentNameOf(frame)
	if (name.length === 0) return ''
	return 'agent:' + name + ':' + agentArgDesc(frame)
}

/* ---------------- 后台任务（会话级列表 · 2026-12-08 用户拍板）----------------
 * 内核帧契约（transient 不落盘、无 phase）：
 *   bg_running  {toolName:'bash', text:<command>, actionId, args:{bgKey, command, status}}
 *   bg_done     {toolName:'bash', args:{bgKey, exitCode}} —— 后台命令【真正】退出时发（codereview P1-1）
 *   bg_polling  {actionId, args:{tokens, waiting}} —— await_tasks / bash_output 的等待起止
 *   agent_start {args:{background:true, invocationId, bgKey}} / agent_end {args:{background}} —— 后台子代理
 *
 * 【形态迁移】旧实现把面板插在助手气泡里（kind=bgtask 块，落在触发帧位置），本轮所有后台任务
 * 都往这同一块卡片里追加——卡片钉在正文上方、越插越长（用户报障「一直在顶部这块展示，后续任务
 * 都往这里面插入」）。现改为【会话级】列表 Conversation.bgTasks（整会话累计、跨轮不清空），
 * 由聊天页「···」菜单的「后台任务」弹层承载；气泡内【不再】产生任何后台任务节点。
 *
 * 【收口口径 · 不变】bash 行【只】由 bg_done 按 args.bgKey 收口（exitCode≠0 → reject），
 * 【绝不】认 action_end(toolName=bash)：那个 action_end 代表「bash 工具调用返回」，紧跟
 * bg_running 就到，不是命令跑完（旧实现据此收口 → 行一启动就「已完成」）。
 * 子代理行由 agent_end 收口。kill 走 POST /web/chat/bg/kill（同 interrupt 的内核中转通道），
 * taskKey = bgKey / args.bgKey。 */

/** 轮询类工具（await_tasks / bash_output）：不渲染为工具卡/工具块。
 *  PC 侧同样短路：它们的「等待」语义由 bg_polling 驱动提示行「正在读取任务输出」，
 *  单独出一张工具卡只是噪音。禁止加入工具块渲染白名单（verify:fixes 静态锁）。 */
const POLLING_TOOLS: string[] = ['await_tasks', 'bash_output']

function isPollingTool(toolName: string, toolTitle: string): boolean {
	return POLLING_TOOLS.indexOf(bareToolName(toolName, toolTitle)) >= 0
}

/** 工具骨架/收口帧（action_*）且工具是轮询类：这类帧不得开批次盖子（见 POLLING_TOOLS） */
function isPollingFrame(kind: string, frame: LinkFrame): boolean {
	if (kind !== 'action_draft' && kind !== 'action_start' && kind !== 'action_args' && kind !== 'action_end') return false
	return isPollingTool(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle'))
}

/** 会话级后台任务表（整会话累计，跨轮不清空）。会话对象恒带 bgTasks；旧数据缺字段时按空表兜底。 */
function bgTasksOf(conv: Conversation): BgTaskRow[] {
	if (conv.bgTasks == null) conv.bgTasks = []
	return conv.bgTasks
}

/** bg_running / 后台 agent_start：追加 / 复用行（同 key 重发只刷新描述，不重置计时与状态） */
function ensureBgTask(conv: Conversation, row: BgTaskRow): void {
	const tasks: BgTaskRow[] = bgTasksOf(conv)
	for (let i = 0; i < tasks.length; i++) {
		if (tasks[i].key === row.key) {
			// 同 key 重发（重连补帧）：只刷新描述，不重置计时与状态
			if (row.desc.length > 0) tasks[i].desc = row.desc
			if (row.name.length > 0) tasks[i].name = row.name
			return
		}
	}
	tasks.push(row)
}

/** 后台命令真正退出：bg_done{args:{bgKey, exitCode}} 按 key=bgKey 收口 bash 行。
 *  exitCode≠0 → reject；exitCode=0 → done。未知 bgKey 不建行（回放态 / 旧内核无 bg_running）。
 *  已 killed（本端 kill 成功）的行不得覆盖：内核 cancel 后紧跟 bg_done(exitCode=-1)。 */
function settleBgDone(conv: Conversation, bgKey: string, exitCode: number): void {
	if (bgKey.length === 0) return
	const tasks: BgTaskRow[] = bgTasksOf(conv)
	for (let i = 0; i < tasks.length; i++) {
		const row: BgTaskRow = tasks[i]
		if (row.key !== bgKey || row.status !== 'loading') continue
		if (row.killed) continue
		row.status = exitCode === 0 ? 'done' : 'reject'
		row.endedAt = Date.now()
		row.killing = false
	}
}

/** 子代理行收口：agent_end 按 invocationId 配对。
 *  【codereview P2-3】被 kill 的行保持「已终止」：内核 cancel → 子代理循环退出 →
 *  agent_end(success:false) 紧随其后，不得把 killed 行改写成 done。 */
function settleBgAgentEnd(conv: Conversation, invocationId: string, failed: boolean): void {
	if (invocationId.length === 0) return
	const tasks: BgTaskRow[] = bgTasksOf(conv)
	for (let i = 0; i < tasks.length; i++) {
		const row: BgTaskRow = tasks[i]
		if (row.status !== 'loading' || row.invocationId !== invocationId) continue
		if (row.killed) continue
		row.status = failed ? 'reject' : 'done'
		row.endedAt = Date.now()
		row.killing = false
	}
}

/** 报错/停止轮：全部仍 loading 的后台任务行定格 reject（见 closeBatch 注释） */
function settleBgTasksOnStop(conv: Conversation): void {
	const tasks: BgTaskRow[] = bgTasksOf(conv)
	for (let i = 0; i < tasks.length; i++) {
		const row: BgTaskRow = tasks[i]
		if (row.status !== 'loading') continue
		row.status = 'reject'
		row.endedAt = Date.now()
		row.killing = false
	}
	const msg: ChatMessage | null = lastAiMessage(conv)
	if (msg != null) msg.bgPolling = false
}

/** 清空已结束（弹层按钮）：只清终态行，running 行不动。 */
function clearFinishedBgTasks(conv: Conversation): void {
	const tasks: BgTaskRow[] = bgTasksOf(conv)
	const keep: BgTaskRow[] = []
	for (let i = 0; i < tasks.length; i++) {
		if (tasks[i].status === 'loading') keep.push(tasks[i])
	}
	conv.bgTasks = keep
}

/** 弹层展示序：running 置顶、终态按结束时间倒序（与桌面右栏分区同口径）。 */
function sortedBgTasks(conv: Conversation): BgTaskRow[] {
	const out: BgTaskRow[] = bgTasksOf(conv).slice(0)
	out.sort((a: BgTaskRow, b: BgTaskRow): number => {
		const ra: number = a.status === 'loading' ? 0 : 1
		const rb: number = b.status === 'loading' ? 0 : 1
		if (ra !== rb) return ra - rb
		if (ra === 1) return b.endedAt - a.endedAt
		return a.startedAt - b.startedAt
	})
	return out
}

/** 归属 key 不能靠拼 desc 精确命中（Java agentDesc / Rust description 不同，且 text 帧
 *  可能根本没有描述）；优先在当前 AI 尾气泡里复用已存在的同名子智能体卡，
 *  对齐桌面 resolveAgentState「必须命中活跃卡才进卡体」的语义。 */
function agentOwnerKey(conv: Conversation, frame: LinkFrame): string {
	const exact: string = agentKeyOf(frame)
	if (exact.length === 0) return ''
	const invocation = fieldString(frameArgs(frame), 'invocationId')
	if (invocation.length > 0) return exact
	const name = agentNameOf(frame)
	const msg: ChatMessage | null = lastAiMessage(conv)
	if (msg != null) {
		for (let i = msg.blocks.length - 1; i >= 0; i--) {
			const item: ChatBlock = msg.blocks[i]
			if (item.kind === 'agent' && item.agentName === name) return item.id
		}
	}
	return exact
}

/* PC formatToolArgsStr 同口径（app-message.js:1855-1903）：
   语义优先级排序 + 抑制已由专门元素展示的键 + 单键免 key= 前缀 + 数组展开前 3 项。
   file_path/path → fileName chip；diff/content/todos → 卡体/统计，绝不挤进摘要。 */
const ARG_PRIORITY: string[] = ['command', 'cmd', 'pattern', 'query', 'url', 'prompt', 'description',
	'question', 'skill', 'text', 'message', 'name', 'key', 'agent_name']
const ARG_SUPPRESSED: string[] = ['file_path', 'path', 'diff', 'content', 'todos',
	'agentName', 'invocationId', 'background']

function formatArgValue(v: any | null): string {
	if (v == null) return ''
	if (typeof v === 'string') return v.split('\n').join(' ').trim()
	if (typeof v === 'number' || typeof v === 'boolean') return v.toString()
	if (Array.isArray(v)) {
		const arr = v as any[]
		const strs: string[] = []
		let hasObj: boolean = false
		for (let i = 0; i < arr.length; i++) {
			const x = arr[i]
			if (x != null && typeof x === 'object') { hasObj = true; break }
			strs.push(x == null ? '' : x.toString())
		}
		if (hasObj) return '[' + arr.length.toString() + i18n.global.t('chat.items') + ']'
		const head: string = strs.slice(0, 3).join(', ')
		return strs.length > 3 ? head + ' +' + (strs.length - 3).toString() + i18n.global.t('chat.items') : head
	}
	if (typeof v === 'object') {
		const obj = v as ApiBody
		const keys: string[] = Object.keys(obj)
		if (keys.length === 0) return '{}'
		if (keys.length > 3) return '{' + keys.slice(0, 2).join(',') + ',...}'
		const inner: string[] = []
		keys.forEach((k: string): void => { inner.push(k + ':' + formatArgValue(obj[k])) })
		const s: string = '{' + inner.join(',') + '}'
		return s.length > 30 ? '{' + keys.join(',') + '}' : s
	}
	return v.toString()
}

function summarizeObject(value: ApiBody): string {
	const all: string[] = Object.keys(value).filter((k: string): boolean => ARG_SUPPRESSED.indexOf(k) < 0)
	const rank = (k: string): number => {
		const i: number = ARG_PRIORITY.indexOf(k)
		return i < 0 ? ARG_PRIORITY.length : i
	}
	const keys: string[] = all.slice().sort((a: string, b: string): number => rank(a) - rank(b))
	const showKey: boolean = keys.length > 1
	const parts: string[] = []
	for (let i = 0; i < keys.length; i++) {
		const val: string = formatArgValue(value[keys[i]])
		if (val.length === 0) continue
		parts.push(showKey ? keys[i] + '=' + val : val)
	}
	const s: string = parts.join('  ')
	return s.length > 120 ? s.slice(0, 119) + '…' : s
}

/** 从 args 提取文件名 chip（PC .tool-file）：file_path/path 的 basename */
function fileNameOf(args: ApiBody): string {
	const fp: string = fieldString(args, 'file_path').length > 0 ? fieldString(args, 'file_path') : fieldString(args, 'path')
	if (fp.length === 0) return ''
	const norm: string = fp.split('\\').join('/')
	const slash: number = norm.lastIndexOf('/')
	return slash >= 0 ? norm.slice(slash + 1) : norm
}

/** 从 edit args.diff 统计增删行（PC .tool-diff-stat 同口径）：+N / -M 两段 */
function diffStatOf(args: ApiBody): string[] {
	const diff: string = fieldString(args, 'diff')
	if (diff.length === 0) return ['', '']
	let add: number = 0
	let del: number = 0
	diff.split('\n').forEach((line: string): void => {
		if (line.startsWith('+') && !line.startsWith('+++')) add += 1
		else if (line.startsWith('-') && !line.startsWith('---')) del += 1
	})
	return [add > 0 ? '+' + add.toString() : '', del > 0 ? '-' + del.toString() : '']
}

/** 桌面端 .tool-args / .preview-inline 同款：参数摘要只保留一行，避免原生 text 承载超长 payload。
 *  无参数时返回空串（调用方据此保留已有摘要，而不是写回「正在执行…」把参数覆盖掉）。 */
function summarizeArgs(frame: LinkFrame): string {
	const args: ApiBody = frameArgs(frame)
	const text: string = summarizeObject(args)
	return text.length > 0 ? previewOf(text, false) : ''
}

/** 正文按帧时序分段（桌面「正文指针推进」同款，app-message.js:1239/2657）：
 *  每段 text 落成气泡里独立的 'text' 块，位置即帧到达时序——工具执行【前】吐出的
 *  正文（含产物文件链接/卡片）留在工具行上方，工具后的续写落在其下方。
 *  旧实现把全部正文攒进 msg.text、过程区整体渲染在最终正文上方，导致「产物卡片
 *  跑到正文上面」，且过程正文被当纯文本 dump（markdown 原文裸露）。
 *  收口时 promoteLastTextSegment 把最后一段提升为 msg.text 最终正文（复制源/
 *  滚动锚点/历史快照都依赖它），之前的段留在过程区随 Compact 折叠。 */
function appendFinalText(conv: Conversation, msg: ChatMessage, state: TurnState, delta: string): void {
	if (delta.length === 0) return
	if (state.textKey.length === 0) {
		// 新正文段：先落账在途缓冲（上一段的尾巴不能漏），再按当前时序建块
		flushTextBuf(conv.id)
		const key: string = 'text:' + nextBlockId()
		const block: ChatBlock = ensureBlock(conv, key, 'text', t('chat.segment.answer'), 'edit')
		block.body = ''
		block.preview = ''
		block.status = 'loading'
		block.process = true
		state.textKey = key
	}
	const block: ChatBlock | null = blockOf(conv, state.textKey)
	if (block == null) { state.textKey = ''; return }
	// 可见写入走合帧缓冲（首段立即上屏）；段归属逐帧即时更新，不受节流影响
	bufferFinalText(conv.id, msg, delta, block!)
}

/** 过程帧边界：收口当前正文段（后续 text 另起新段，落在过程行之后）。
 *  与桌面「工具卡/思考块产出后新开空 .md-content」同口径。 */
/**
 * 【2026-12-08 根治「总结输出两遍」】`text_replace` 收尾帧：把本轮【已经渲染出来的
 * 收尾正文段】就地替换成内核下发的权威最终回答（complete_task 的 summary）。
 *
 * 真因：模型常见形态是先把总结当正文逐 token 流式吐完、再调 complete_task 提交同一段话
 * （往往略有扩写）。内核在批末才知道 complete_task 到来，那时正文早已上屏——内核无法撤回
 * 已发出的帧，旧实现只能「判重」（逐字全等才跳过补发），扩写一个词就判不等，于是
 * 正文 + summary = 用户看到的两份。桌面端 `replaceLastTextSegment` 同款修复。
 *
 * 【只换收尾那一段】判据与桌面端一致：定位「本轮最后一个正文段」，但它必须是气泡尾部
 * 那一段——若尾部是工具卡/思考块/交互卡（说明本轮没有流式收尾正文），返回 false 交给
 * 调用方追加，绝不把工具卡之前的过程正文换成总结（那会抹掉过程并把总结塞到卡前面）。
 *
 * @returns 是否命中并替换；false 表示调用方应按普通 text 帧追加（不丢交付）。
 */
function replaceFinalText(conv: Conversation, msg: ChatMessage, state: TurnState, text: string): boolean {
	if (text.length === 0) return false
// 先把在途合帧缓冲落到段上：否则 bufferFinalText 里尚未 flush 的尾巴会在替换后被追加
// 回来，把权威 summary 再缀一份旧正文尾巴（正是「两遍」的另一种形态）。
	flushTextBuf(conv.id)

// 从尾部往前：跳过无可见内容的空段与【尾部钉底的变更卡】，命中第一个有内容的 text 段；
// 中途遇到真实过程块（工具卡/思考/交互卡/错误）即判定本轮没有流式收尾正文。
//
// 【2026-12-08 code review P1 修复 · 变更卡在尾时退回追加】变更卡（isChangesBlock）被
// sinkChangesBlocks 恒钉在 blocks 末尾，而它【不只】在 done 之后到达——applyFileChanges 自己的
// 注释就写明「上轮已实证被动快照常在思考/工具之间到达」。于是「本轮中途来了变更卡 → 模型流式
// 吐完总结 → complete_task」这种真实形态下，尾部是 notice 块 → 原实现 break → 返回 false →
// 调用方 appendFinalText 追加 = 正文 + summary 两份（与桌面端 P0 同款缺陷）。
// 变更卡是 run 级快照、不是「本轮最后产出的内容」，跳过它继续往前找才是正确语义
// （桌面端 replaceLastTextSegment 的 SKELETON_CLASSES 同口径）。
	let idx: number = -1
	for (let i = msg.blocks.length - 1; i >= 0; i--) {
		const item: ChatBlock = msg.blocks[i]
		if (isChangesBlock(item)) continue
		if (item.kind !== 'text') break
		if (!hasVisibleContent(item.body)) continue
		idx = i
		break
	}
	if (idx < 0) return false

	const block: ChatBlock = msg.blocks[idx]
	block.body = text
	block.preview = previewOf(text, false)
	block.status = 'loading'   // 与 appendFinalText 同口径：done 收尾时统一置 done
// 替换的是已计入的那一段，不重复计数；若该段此前因空内容未计，替换后必然有内容，补上。
	if (state.texts <= 0) state.texts = 1
	state.textKey = block.id
	conv.updatedAt = Date.now()
	return true
}

function closeTextSegment(conv: Conversation): void {
	const state: TurnState = turnStateOf(conv.id)
	if (state.textKey.length === 0) return
	flushTextBuf(conv.id)
	const block: ChatBlock | null = blockOf(conv, state.textKey)
	if (block != null) {
		block!.status = 'done'
		block!.preview = previewOf(block!.body, false)
		// 计数按可见内容：纯注释段不算一段过程正文（与收口提升同口径）
		if (hasVisibleContent(block!.body)) state.texts += 1
	}
	state.textKey = ''
}

/** 正文段是否有「可见内容」：非空白且不是纯 HTML 注释（含跨行）。
 *  注释在 markdown 管道整段剥离（CommonMark raw HTML 口径），渲染态为空——
 *  收口提升/计数都必须按可见内容判定，否则纯注释段会把真回答挤进折叠区。 */
function hasVisibleContent(body: string): boolean {
	let s: string = body.trim()
	// 逐段剥「块级起始的完整注释」（与 mdCommentLineEnd 同口径：只认行首 <!--）：
	// 注释+正文+注释混排时不能只看第一个 -->，要剥到露出真实内容为止
	while (s.startsWith('<!--')) {
		const end: number = s.indexOf('-->')
		if (end < 0) return true // 流式未闭合：渲染态转义可见，算内容
		s = s.slice(end + 3).trim()
	}
	return s.length > 0
}

/** 轮内是否含错误块（PC FATAL_SELECTOR .chunk-error 命中同义）。三个消费点共用：
 *  - compactTurn：fatal 轮不生成整轮 Compact 摘要，过程区展开、错误常驻；
 *  - promoteLastTextSegment / fillMissingFinalText 的时序锚点扫描；
 *  - app-chat-bubble 的 changesBlocks：报错轮变更卡不钉尾（PC 报错轮纯时序）。
 *  注意 compactTurn 必须在 promoteLastTextSegment 【之后】调用本函数（promote 会 splice
 *  blocks，但从不移除 error 块，故顺序对 fatal 判定无影响）。 */
function hasFatalBlock(msg: ChatMessage): boolean {
	for (let i = 0; i < msg.blocks.length; i++) {
		if (msg.blocks[i].kind === 'error') return true
	}
	return false
}

/** 轮收口：把最后一段正文提升为 msg.text 最终正文（桌面 classifyChildren 的
 *  「最后一个非空 .md-content = final」同款）。之前的段留在过程区（process=true）。
 *  必须在 compactTurn 读 msg.text 判 noFinal 之前调用。 */
function promoteLastTextSegment(conv: Conversation, msg: ChatMessage): void {
	flushTextBuf(conv.id)
	const state: TurnState = turnStateOf(conv.id)
	state.textKey = ''
	// 错误块即整轮锚点（与下方逐块扫描互为兜底；fillMissingFinalText 同口径）
	if (hasFatalBlock(msg)) return
	let lastIdx: number = -1
	for (let i = msg.blocks.length - 1; i >= 0; i--) {
		const item: ChatBlock = msg.blocks[i]
		// 【可见性判定，非 trim】纯 HTML 注释段（<!-- … -->）trim 非空但渲染态为空
		// （解析器整段剥离）：若被提升为 msg.text，气泡只剩「已完成」而过程区里
		// 真正的回答被 Compact 藏起来（用户看到空回答）。跳过无可见内容的段。
		if (item.kind === 'text' && hasVisibleContent(item.body)) { lastIdx = i; break }
		/* 【2026-11-28 用户报障「问答卡会在上个正文上面」】时序锚点：最后一段正文
		 * 之后若还有交互卡（待答/已答/审批），这段正文是「卡【前】的回答」，不是本轮
		 * 最终正文。模板里 msg.text 恒渲染在过程区之后、交互卡 process=false 常驻在
		 * 过程区——提升它就必然画成「卡 → 正文」（真实帧序是正文 → 卡）。
		 * 挂起收口 / 续跑段无新正文 / 历史回放三条路径都会命中。
		 * 不提升：留在过程区按原时序渲染（与 PC 同一气泡内按锚点分段一致）；
		 * 续跑段若在卡后产出新正文，done 时它才是最后一个 text 段、照常提升。
		 * 注意：只看「最后一个 text 段之后」有没有卡，卡后的正文不受影响。
		 * 【错误块同为锚点 · 2026-11-28 用户报障「报错后移动端显示的消息顺序和
		 * PC 端不一致」】PC classifyChildren 对 FATAL_SELECTOR（.chunk-error）命中
		 * 直接返回 null → compactBubble 不做任何重排：报错轮【纯按 DOM 时序】展示
		 * （用户 PC 截图：正文 → 执行工具 2 次 → 错误，错误恒在最后）。移动端模板把
		 * msg.text 恒画在过程区之后，旧实现错误块 interact 为空不拦截 → 仍把错误
		 * 【之前】的最后一段正文提升为 msg.text → 画成「错误 → 正文」（用户手机截图
		 * 形态），与 PC 颠倒。修复：错误之后不再有最终正文（内核 error 即 run 终止，
		 * 其后不可能再有 text 帧），不提升、msg.text 留空，正文段留在过程区原时序位。
		 * 【code review 收敛】错误锚点升级为函数入口的 hasFatalBlock 整轮守卫（PC 命中
		 * 任意 .chunk-error 即 null，不限尾段之后），fillMissingFinalText / compactTurn /
		 * 模板 changesBlocks 同源复用。 */
		if (item.interact.length > 0) return
	}
	if (lastIdx < 0) return
	const last: ChatBlock = msg.blocks[lastIdx]
	// 提升为最终正文：从过程块列表移除（避免同一内容渲染两遍），
	// 其余 text 段保持 process=true 随 Compact 折叠
	msg.text = last.body
	msg.blocks.splice(lastIdx, 1)
}

/* ---------------- 流式正文合帧（PC createStreamMd schedule/tick 同款语义） ----------------
 * text 帧的【累积】仍逐帧进行（批次收口/边界切分/Compact 计数依赖即时状态），
 * 只把 msg.text 的【可见写入】合并到 ~120ms 一次：uni-app x 逻辑层→视图层每次赋值
 * 都要过桥，高频小 delta 逐帧刷 rich-text 是移动端最大的无谓开销（PC 用 rAF+120ms
 * 定时器双通道合帧，这里用单定时器；后台时定时器照跑，天然覆盖 PC 的遮挡兜底场景）。
 * 护栏：
 * - 首段 delta 立即上屏（首字延迟不受节流影响，PC 首帧同口径）；
 * - 缓冲超 2000 字符立即 flush（病态快流下内存与延迟封顶）；
 * - 任何非 text 帧到达先 flush（工具卡插入/正文切分前必须落账，否则「答完了正文缺一截」）；
 * - done/error/停止/重试丢弃/回放收口等所有终态路径强制 flush（收尾一致性，PC finish 同款）；
 * - 回放（replay 循环）不节流：同步消费完再统一上屏，避免定时器与回放循环竞跑。 */
type TextBuf = { pending: string; timer: number; msg: ChatMessage | null; block: ChatBlock | null }
const textBufs: Map<string, TextBuf> = new Map<string, TextBuf>()
const TEXT_FLUSH_MS = 120
const TEXT_FLUSH_CHARS = 2000

function flushTextBuf(id: string): void {
	const buf: TextBuf | undefined = textBufs.get(id)
	if (buf == null) return
	if (buf.timer != 0) {
		clearTimeout(buf.timer)
		buf.timer = 0
	}
	if (buf.pending.length === 0) return
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) { buf.pending = ''; return }
	// 目标钉住原属消息；仅在极端缺失时回落尾条
	const msg: ChatMessage | null = buf.msg != null ? buf.msg : lastAiMessage(conv)
	if (msg == null) { buf.pending = ''; return }
	// 正文按段入账：钉住的 text 段块写 body（时序位置由块在列表中的位置决定）；
	// 无段块（异常兜底）才写 msg.text。段块 preview 同步刷新（行头摘要）。
	if (buf.block != null) {
		buf.block!.body += buf.pending
		buf.block!.preview = previewOf(buf.block!.body, false)
	} else {
		msg!.text += buf.pending
	}
	buf.pending = ''
	conv.updatedAt = Date.now()
}

function dropTextBuf(id: string): void {
	const buf: TextBuf | undefined = textBufs.get(id)
	if (buf == null) return
	if (buf.timer != 0) clearTimeout(buf.timer)
	textBufs.delete(id)
}

/** 正文 delta 入账：首段/大缓冲/回放立即上屏，其余合并 120ms 刷一次。
 *  msg + block 显式钉住目标：flush 时若尾条已换（他端 user 帧插队等），delta 仍写进
 *  原属消息的原属正文段，绝不串轮/串段（落错气泡比晚 120ms 严重得多）。 */
function bufferFinalText(id: string, msg: ChatMessage, delta: string, block: ChatBlock): void {
	if (delta.length === 0) return
	if (historyReplay.has(id)) {
		block.body += delta
		block.preview = previewOf(block.body, false)
		return
	}
	let buf: TextBuf | undefined = textBufs.get(id)
	if (buf == null) {
		buf = { pending: '', timer: 0, msg: msg, block: block } as TextBuf
		textBufs.set(id, buf!)
	}
	const first: boolean = block.body.length === 0 && buf!.pending.length === 0
	buf!.pending += delta
	buf!.msg = msg
	buf!.block = block
	if (first || buf!.pending.length >= TEXT_FLUSH_CHARS) {
		flushTextBuf(id)
		return
	}
	if (buf!.timer == 0) {
		buf!.timer = setTimeout((): void => {
			const b: TextBuf | undefined = textBufs.get(id)
			if (b != null) b!.timer = 0
			flushTextBuf(id)
		}, TEXT_FLUSH_MS)
	}
}

function appendOwnedText(conv: Conversation, kind: ChatBlockKind, label: string, icon: string, delta: string, key: string): void {
	if (delta.length === 0) return
	const block: ChatBlock = ensureBlock(conv, key, kind, label, icon)
	block.body += delta
	block.preview = previewOf(block.body, kind === 'thinking')
	block.status = 'loading'
	// 批次成员数由 closeBatch 按真实归属统计，这里不再累加计数器
	// （旧实现每个增量帧 +1，思考一长就显示「已处理 · 87」这种虚高成员数）
}

let watching: boolean = false
/** 列表刷新代际：设备切换/登出后旧响应不得回写 */
let refreshGen: number = 0
/** 列表变更提示节流：内核一次操作可能连发多帧（新建→改名、批量删除），
 *  每帧都重拉会把 N 个 root 的列表请求叠加到同一条中转 WS 上。
 *  窗口内的后续提示只登记 pending，不重复起拉。 */
let listHintTimer: number = 0
let listHintPending: boolean = false
const LIST_HINT_DEBOUNCE_MS: number = 400

/** 收到内核「列表已变更」提示：去抖后重拉。refreshConversations 的 loading
 *  去重是「丢弃」而不是「延后」——若提示恰逢一次在途拉取（切设备/链路恢复后
 *  几秒内电脑新建任务），直接调它会被吞掉，本次变更就丢了（用户看到的
 *  仍是旧快照）。所以在途时不调用、只留 pending，由 refreshConversations
 *  收尾时统一补拉；非在途才真正发起。 */
function onListChangedHint(): void {
	if (!gworkSignedIn().value) return
	if (useDevices().activeDeviceId.value.length === 0) return
	listHintPending = true
	if (listHintTimer !== 0) return
	listHintTimer = setTimeout((): void => {
		listHintTimer = 0
		if (!listHintPending) return
		// 在途：不调，等收尾补拉（见 refreshConversations finally）
		if (listLoading.value) return
		listHintPending = false
		refreshConversations()
	}, LIST_HINT_DEBOUNCE_MS)
}

function t(key: string, values?: Record<string, string>): string {
	if (values == null) return i18n.global.t(key)
	return i18n.global.t(key, values)
}

/** 【2026-11-30 用户明令】移动端不再有任何 toast 弹层：发送/删除/重命名等失败一律
 *  静默，只留 console 日志。界面反馈由状态本身承担（乐观回滚、卡片 submitError、消息 meta）。 */
function toast(key: string, values?: Record<string, string>): void {
	console.warn('[conversations] ' + t(key, values))
}

function readPins(): string[] {
	const raw = uni.getStorageSync(PIN_KEY) as string
	if (raw == null || raw.length === 0) return []
	try {
		const arr = JSON.parse(raw) as string[]
		return Array.isArray(arr) ? arr : []
	} catch (_) {
		return []
	}
}

function persistPins(): void {
	const list: string[] = []
	pinnedIds.forEach((id: string): void => {
		list.push(id)
	})
	uni.setStorageSync(PIN_KEY, JSON.stringify(list))
}

function nextMsgId(): string {
	msgSeq += 1
	return 'm' + msgSeq.toString()
}

/** 契约 §4：新任务允许客户端自带 work-<uuid8> id */
function newConvId(): string {
	let hex: string = ''
	for (let i = 0; i < 8; i++) {
		hex += Math.floor(Math.random() * 16).toString(16)
	}
	return 'work-' + hex
}

function conversationOf(id: string): Conversation | null {
	const found: Conversation | undefined = conversations.value.find((item: Conversation): boolean => item.id === id)
	return found ?? null
}

function cursorOf(id: string): StreamCursor {
	let cursor: StreamCursor | undefined = cursors.get(id)
	if (cursor == null) {
		cursor = { lastSeq: 0, runId: '', startedAt: 0 }
		cursors.set(id, cursor)
	}
	return cursor
}

/** 取文字前 16 字做标题，超出加省略号（与设计稿 newChat 行为一致） */
function titleFromText(text: string): string {
	const trimmed: string = text.trim()
	if (trimmed.length <= 16) return trimmed
	return trimmed.slice(0, 16) + '…'
}

/** 组内排序：置顶优先，同档按最近活跃时间倒序。
 *
 *  【为什么必须比 updatedAt】旧实现只比 pinned，其余一律 `return 0`，实际保留
 *  的是 `refreshConversations` 的拼接顺序：全局区先、各项目区后，而每个区的
 *  行序来自服务端 `last_activity` 倒序。跨区拼接后时间轴就被「按 root 分组
 *  堆叠」打断——一个 3 天前的全局会话会排在一个 1 分钟前的项目会话之上，
 *  同一屏里「刚刚」和旧时间交错出现，读起来完全无规律（用户报障「消息加载
 *  有点杂乱无章」）。服务端单区已排好，但移动端会把多区结果 concat，排序
 *  必须在客户端按时间轴重做一次。
 *
 *  同毫秒时用 id 兜底，保证排序稳定（否则 v-for 用 id 做 key 时行会抖动）。 */
function sortInWorkspace(list: Conversation[]): Conversation[] {
	return list.slice().sort((a: Conversation, b: Conversation): number => {
		if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
		if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
		return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)
	})
}

/** 会话归属工作区键：root 空=全局区，否则绝对路径 */
function workspaceKeyOf(root: string): string {
	return root.length === 0 ? DEFAULT_WORKSPACE : root
}

/** 会话的 root（delete/rename 必须显式带 root，内核按它路由项目目录） */
function rootOf(conv: Conversation): string {
	return conv.workspace === DEFAULT_WORKSPACE ? '' : conv.workspace
}

function isProcessing(id: string): boolean {
	return running.has(id)
}

/** 权限模式 → 内核 accessMode（'允许完全访问'→full，其余→default）。
 * useRunEnv 不反向依赖本文件，顶层 import 无循环 */
function accessModeNow(): string {
	const { permission } = useRunEnv()
	// permission 本身即协议码（'default'|'full'），不再用展示文案反查
	return permission.value === 'full' ? 'full' : 'default'
}

/** 纯附件消息的乐观占位文案（与 user 帧 imagePaths/filePaths 占位同口径） */
/** UTF-8 字节数（不依赖 TextEncoder，UTS 全端可用）：发送前信封体积预检用 */
export function utf8Bytes(s: string): number {
	let n: number = 0
	for (let i = 0; i < s.length; i++) {
		const c: number = s.charCodeAt(i)
		if (c < 0x80) n += 1
		else if (c < 0x800) n += 2
		else if (c >= 0xD800 && c <= 0xDBFF) { n += 4; i++ }
		else n += 3
	}
	return n
}

/** input 信封字节预算：admin 网关 WS 帧限 16MiB（gwork.go SetReadLimit），
 *  留出 JSON 结构/字段名余量取 15MiB。超限在发送前明确拒绝，绝不静默踢断链路。 */
export const INPUT_MAX_BYTES: number = 15 * 1024 * 1024

/** 发送前预检：附件 base64 总量 + 正文 UTF-8 字节。超限返回 false（静默，只记日志）。 */
export function inputWithinBudget(text: string, atts: PendingAttachment[]): boolean {
	let total: number = utf8Bytes(text)
	atts.forEach((a: PendingAttachment): void => { total += a.dataBase64.length })
	if (total <= INPUT_MAX_BYTES) return true
	console.warn('[conversations] ' + 'input over 15MiB budget')
	return false
}

function attachPlaceholder(atts: PendingAttachment[]): string {
	let images = 0
	let files = 0
	atts.forEach((a: PendingAttachment): void => {
		if (a.type === 'image') images += 1
		else files += 1
	})
	if (images > 0) return t('chat.attachmentImages', { n: images.toString() })
	if (files > 0) return t('chat.attachmentFiles', { n: files.toString() })
	return ''
}

/* ---------------- 附件缩略图升级（PC renderUserAttachmentPaths 同款） ---------------- */

/** 附件 meta 缓存：设备+sessionId+path → dataUrl；成功才缓存，按访问顺序维护有界 LRU。 */
const attachmentMetaCache: Map<string, string> = new Map<string, string>()
const ATTACHMENT_CACHE_MAX_ENTRIES: number = 256
const ATTACHMENT_CACHE_MAX_BYTES: number = 16 * 1024 * 1024
let attachmentCacheBytes: number = 0
/** 请求合并粒度为 deviceId+sessionId+path，避免同 id 会话跨设备复用。 */
const attachmentMetaInflight: Map<string, Promise<string | null>> = new Map<string, Promise<string | null>>()
/** 只为仍有附件操作在途的设备+session 保留 identity；删除/切设备时移除映射即可使旧 lease 失效。 */
type AttachmentSessionLease = { pending: number; deviceId: string }
const attachmentSessionLeases: Map<string, AttachmentSessionLease> = new Map<string, AttachmentSessionLease>()
let attachmentDeviceIdRef: Ref<string> | null = null

function currentAttachmentDeviceId(): string {
	if (attachmentDeviceIdRef == null) attachmentDeviceIdRef = useDevices().activeDeviceId
	return attachmentDeviceIdRef.value
}

function attachmentSessionKey(sessionId: string, deviceId: string): string {
	return sessionId + '\u0001' + deviceId
}

function acquireAttachmentSession(sessionId: string, deviceId: string): AttachmentSessionLease {
	const leaseKey: string = attachmentSessionKey(sessionId, deviceId)
	let lease: AttachmentSessionLease | undefined = attachmentSessionLeases.get(leaseKey)
	if (lease == null) {
		lease = { pending: 0, deviceId: deviceId }
		attachmentSessionLeases.set(leaseKey, lease)
	}
	lease.pending += 1
	return lease
}

function releaseAttachmentSession(sessionId: string, lease: AttachmentSessionLease): void {
	lease.pending -= 1
	if (lease.pending <= 0 && attachmentSessionLeases.get(attachmentSessionKey(sessionId, lease.deviceId)) === lease) {
		attachmentSessionLeases.delete(attachmentSessionKey(sessionId, lease.deviceId))
	}
}

function isCurrentAttachmentSession(sessionId: string, lease: AttachmentSessionLease): boolean {
	return currentAttachmentDeviceId() === lease.deviceId
		&& attachmentSessionLeases.get(attachmentSessionKey(sessionId, lease.deviceId)) === lease
}

function attachmentMetaKey(sessionId: string, deviceId: string, path: string): string {
	return sessionId + '\u0001' + deviceId + '\u0001' + path
}


function cacheAttachmentMeta(key: string, value: string): void {
	const old: string | undefined = attachmentMetaCache.get(key)
	if (old != null) attachmentCacheBytes -= old.length * 2
	attachmentMetaCache.delete(key)
	const bytes: number = value.length * 2
	if (bytes > ATTACHMENT_CACHE_MAX_BYTES) return
	attachmentMetaCache.set(key, value)
	attachmentCacheBytes += bytes
	while (attachmentMetaCache.size > ATTACHMENT_CACHE_MAX_ENTRIES || attachmentCacheBytes > ATTACHMENT_CACHE_MAX_BYTES) {
		const first: IteratorResult<[string, string]> = attachmentMetaCache.entries().next()
		if (first.done) break
		attachmentCacheBytes -= first.value[1].length * 2
		attachmentMetaCache.delete(first.value[0])
	}
}

function clearAttachmentSession(sessionId: string): void {
	const prefix: string = sessionId + '\u0001'
	attachmentMetaCache.forEach((value: string, key: string): void => {
		if (key.indexOf(prefix) === 0) {
			attachmentCacheBytes -= value.length * 2
			attachmentMetaCache.delete(key)
		}
	})
	attachmentMetaInflight.forEach((_job: Promise<string | null>, key: string): void => {
		if (key.indexOf(prefix) === 0) attachmentMetaInflight.delete(key)
	})
	// 移除该 session 在所有设备上的 identity；旧请求完成后不会再写缓存或消息。
	attachmentSessionLeases.forEach((_lease: AttachmentSessionLease, key: string): void => {
		if (key.indexOf(prefix) === 0) attachmentSessionLeases.delete(key)
	})
}

function clearAllAttachmentMeta(): void {
	attachmentMetaCache.clear()
	attachmentMetaInflight.clear()
	attachmentSessionLeases.clear()
	attachmentCacheBytes = 0
}

function getAttachmentMeta(key: string): string | undefined {
	const value: string | undefined = attachmentMetaCache.get(key)
	if (value == null) return undefined
	attachmentMetaCache.delete(key)
	attachmentMetaCache.set(key, value)
	return value
}

/** 按入参顺序返回，失败项为 null；同一 session+path 共享 Promise，
 * 同一批缺失路径仍按内核上限合并请求，避免把回放中的附件升级放大成逐路径网络洪峰。 */
function fetchAttachmentDataUrls(sessionId: string, deviceId: string, root: string, paths: string[], lease: AttachmentSessionLease): Promise<(string | null)[]> {
	const out: (string | null)[] = new Array(paths.length).fill(null)
	const slots: { path: string; key: string; indexes: number[]; inflight?: Promise<string | null> }[] = []
	const slotByPath: Map<string, { path: string; key: string; indexes: number[]; inflight?: Promise<string | null> }> = new Map<string, { path: string; key: string; indexes: number[]; inflight?: Promise<string | null> }>()
	for (let i = 0; i < paths.length; i++) {
		const path: string = typeof paths[i] === 'string' ? paths[i] : ''
		if (path.length === 0) continue
		const key: string = attachmentMetaKey(sessionId, deviceId, path)
		const cached: string | undefined = getAttachmentMeta(key)
		if (cached != null) {
			out[i] = cached
			continue
		}
		let slot = slotByPath.get(path)
		if (slot == null) {
			slot = { path: path, key: key, indexes: [], inflight: attachmentMetaInflight.get(key) }
			slotByPath.set(path, slot)
			slots.push(slot)
		}
		slot.indexes.push(i)
	}
	if (slots.length === 0 || !isCurrentAttachmentSession(sessionId, lease)) return Promise.resolve(out)
	const jobs: Promise<void>[] = []
	for (const slot of slots) {
		if (slot.inflight != null) {
			jobs.push(slot.inflight.then((url: string | null): void => {
				for (const index of slot!.indexes) out[index] = url
			}))
		}
	}
	const need: { path: string; key: string; indexes: number[]; inflight?: Promise<string | null> }[] = slots.filter((slot): boolean => slot.inflight == null)
	for (let start = 0; start < need.length; start += 32) {
		const group = need.slice(start, start + 32)
		const q: string[] = ['sessionId=' + encodeURIComponent(sessionId)]
		if (root.length > 0) q.push('root=' + encodeURIComponent(root))
		for (const slot of group) q.push('paths=' + encodeURIComponent(slot.path))
		const settled: Promise<Map<string, string>> = request('GET', '/web/chat/attachment/meta', q.join('&'), '', root).then((body: ApiBody): Map<string, string> => {
			const byPath: Map<string, string> = new Map<string, string>()
			if (!kernelOk(body) || body.data == null || typeof body.data !== 'object') return byPath
			const items: any = (body.data as ApiBody)['items']
			if (!Array.isArray(items)) return byPath
			for (let i = 0; i < items.length; i++) {
				const item: ApiBody = items[i] as ApiBody
				const path: string = fieldString(item, 'path')
				const url: string = fieldString(item, 'dataUrl')
				if (path.length > 0 && url.length > 0) byPath.set(path, url)
			}
			return byPath
		}).catch((_e): Map<string, string> => new Map<string, string>())
		for (const slot of group) {
			let job: Promise<string | null>
			job = settled.then((byPath: Map<string, string>): string | null => {
				if (!isCurrentAttachmentSession(sessionId, lease)) return null
				const url: string | undefined = byPath.get(slot!.path)
				if (url != null && url.length > 0) cacheAttachmentMeta(slot!.key, url)
				return url != null && url.length > 0 ? url : null
			}).then((url: string | null): string | null => {
				if (attachmentMetaInflight.get(slot!.key) === job) attachmentMetaInflight.delete(slot!.key)
				return isCurrentAttachmentSession(sessionId, lease) ? url : null
			})
			attachmentMetaInflight.set(slot.key, job)
			slot.inflight = job
			jobs.push(job.then((url: string | null): void => {
				for (const index of slot!.indexes) out[index] = url
			}))
		}
	}
	// lease 的所有权由 upgradeUserAttachments 持有；fetch 只负责网络/缓存，
	// 这样消息写回阶段仍在同一 lease 保护窗口内，且只需一个 release 收口。
	return Promise.all(jobs).then((): (string | null)[] => out)
}

/** 将历史附件缩略图升级到消息对象；删除/切设备后不再写旧消息。 */
const attachmentMessageGenerations = new WeakMap<ChatMessage, number>()
const activeAttachmentMessages = new Set<ChatMessage>()
const residentAttachmentMessages: ChatMessage[] = []
let residentAttachmentBytes: number = 0
const MESSAGE_ATTACHMENT_MAX_BYTES: number = 16 * 1024 * 1024

function messageAttachmentBytes(msg: ChatMessage): number {
	let bytes: number = 0
	msg.imageUrls.forEach((url: string): void => { bytes += url.length * 2 })
	return bytes
}

function trackMessageAttachmentUrls(msg: ChatMessage): void {
	const oldIndex: number = residentAttachmentMessages.indexOf(msg)
	if (oldIndex >= 0) {
		residentAttachmentBytes -= messageAttachmentBytes(msg)
		residentAttachmentMessages.splice(oldIndex, 1)
	}
	residentAttachmentMessages.push(msg)
	residentAttachmentBytes += messageAttachmentBytes(msg)
	// Recycle only detached rows. Their session-relative imagePaths are retained,
	// so the next mount rehydrates them; mounted rows keep their current display.
	let attempts: number = residentAttachmentMessages.length
	while (residentAttachmentBytes > MESSAGE_ATTACHMENT_MAX_BYTES && attempts-- > 0) {
		const victim: ChatMessage | undefined = residentAttachmentMessages.shift()
		if (victim == null) break
		if (activeAttachmentMessages.has(victim) || victim.imagePaths.length === 0) {
			residentAttachmentMessages.push(victim)
			continue
		}
		residentAttachmentBytes -= messageAttachmentBytes(victim)
		attachmentMessageGenerations.set(victim, (attachmentMessageGenerations.get(victim) || 0) + 1)
		victim.imageUrls = []
	}
}

/** Mark the recycled list row active and return its teardown callback. */
export function registerMessageAttachmentView(msg: ChatMessage): () => void {
	activeAttachmentMessages.add(msg)
	if (msg.imageUrls.length > 0) trackMessageAttachmentUrls(msg)
	return (): void => {
		activeAttachmentMessages.delete(msg)
		// Rows without a durable session path (e.g. just-sent optimistic images
		// before the server echo) cannot be rehydrated, so keep their preview.
		if (msg.imagePaths.length > 0) releaseMessageAttachmentUrls(msg)
	}
}

/** list-view 回收气泡时清 dataUrl 引用；路径仍留在消息上，重新挂载可恢复。 */
export function releaseMessageAttachmentUrls(msg: ChatMessage): void {
	attachmentMessageGenerations.set(msg, (attachmentMessageGenerations.get(msg) || 0) + 1)
	const index: number = residentAttachmentMessages.indexOf(msg)
	if (index >= 0) {
		residentAttachmentBytes -= messageAttachmentBytes(msg)
		residentAttachmentMessages.splice(index, 1)
	}
	msg.imageUrls = []
}

/** 气泡重新挂载/原生列表复用时恢复历史图片。 */
export function ensureMessageAttachments(sessionId: string, msg: ChatMessage): void {
	if (msg.imagePaths.length === 0 || msg.imageUrls.length > 0) return
	const conv: Conversation | null = conversationOf(sessionId)
	if (conv == null) return
	upgradeUserAttachments(sessionId, rootOf(conv), msg, msg.imagePaths)
}

function upgradeUserAttachments(sessionId: string, root: string, msg: ChatMessage, imagePaths: string[]): void {
	if (imagePaths.length === 0) return
	msg.imagePaths = imagePaths.slice()
	if (msg.imageUrls.length > 0) return
	const generation: number = attachmentMessageGenerations.get(msg) || 0
	const deviceId: string = currentAttachmentDeviceId()
	if (deviceId.length === 0) return
	const lease: AttachmentSessionLease = acquireAttachmentSession(sessionId, deviceId)
	let fetching: Promise<(string | null)[]>
	try {
		fetching = fetchAttachmentDataUrls(sessionId, deviceId, root, imagePaths, lease)
	} catch (_error) {
		releaseAttachmentSession(sessionId, lease)
		return
	}
	fetching.then((urls: (string | null)[]): void => {
		try {
			if (!isCurrentAttachmentSession(sessionId, lease)) return
			if ((attachmentMessageGenerations.get(msg) || 0) !== generation) return
			const filled: string[] = []
			urls.forEach((u: string | null): void => { if (u != null && u.length > 0) filled.push(u) })
			if (filled.length > 0) {
				msg.imageUrls = filled
				trackMessageAttachmentUrls(msg)
			}
		} finally {
			releaseAttachmentSession(sessionId, lease)
		}
	}, (_error: any): void => {
		releaseAttachmentSession(sessionId, lease)
	})
}

/* ---------------- 列表 ---------------- */

function convFromSessionRow(row: ApiBody, root: string): Conversation | null {

	const id = fieldString(row, 'sessionId')
	if (id.length === 0) return null
	// 【侧栏运行态 · 2026-11-30】内核列表行带 running（与 replay 同一 is_busy 权威态）：
	// true → 置运行态，侧栏不点击该任务也转圈；false/缺字段 → 只在本端无在途发送时熄灭
	// （在途 = sendMessage 已 markRunning 但内核尚未受理，此时快照必然还是 false）
	if (row.running === true) {
		markRunning(id)
	} else if (!pendingClientMsgId.has(id)) {
		unmarkRunning(id)
	}
	const timeRaw = row.time
	const updatedAt: number = typeof timeRaw === 'number' ? timeRaw as number : Date.now()
	const label = fieldString(row, 'label')
	const existing: Conversation | null = conversationOf(id)
	ensurePins()
	return {
		id: id,
		title: label.length > 0 ? label : t('conv.newChat'),
		workspace: workspaceKeyOf(root),
		pinned: pinnedIds.has(id),
		updatedAt: updatedAt,
		// 已加载的历史/进行中的流不被列表刷新覆盖
		messages: existing != null ? existing.messages : [],
		// 会话级后台任务表同样不被列表刷新覆盖（整会话累计，丢了就回不来）
		bgTasks: existing != null ? existing.bgTasks : []
	}
}

/**
 * 拉「工作空间清单 + 全局对话区首页」，并刷新【用户已展开过】的工作区窗口。
 *
 * 【2026-12-08 分批异步加载】旧实现把全部 root（全局 + 每个项目）的会话一次性
 * 拉回：N 个项目就是 N+1 次中转往返，且每个 root 的列表在内核侧要解析全部会话标题，
 * 消息一多侧栏首屏就线性变慢。现在拆成两条链路：
 *   - 本函数：只拉工作空间清单 + 全局区第一页（+ 已展开工作区的当前窗口）；
 *   - loadWorkspaceSessions：用户点开某个工作空间时才按页拉它的会话。
 * 未展开的工作空间不再产生任何请求。
 *
 * 已展开的工作区按【当前窗口宽度】重拉（而不是只拉第一页），否则用户翻过页之后
 * 一次列表刷新会把已加载的更早行整段清掉。
 */
export async function refreshConversations(): Promise<void> {
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) {
		conversations.value = []
		activeConvId.value = ''
		return
	}
	if (listLoading.value) return
	listLoading.value = true
	const gen: number = refreshGen
	const deviceKey: string = devices.activeDeviceId.value
	const isCurrent = (): boolean => gen === refreshGen && devices.activeDeviceId.value === deviceKey
	try {
		await ensureConnected(deviceKey)
		// 旧设备的连接 Promise 也可能在新设备已选中后才 settle；此时连请求都不能再发。
		if (!isCurrent()) return
		const { projects } = useWorkspaces()
		// 契约 §4：工作区权威清单 = 桌面注册的项目（/web/chat/projects，name+path）；
		// sessions 的 projectRoot 只作兜底补充，避免「桌面有项目但还没会话」时移动端看不见
		const named: WorkspaceOption[] = []
		// 拉取失败不能当成「桌面没有任何工作区」：那样会把侧栏工作区连同任务整体清空，
		// 用户看到的就是「工作区没了、任务也没了」。失败时保留上一轮清单。
		let projectsOk: boolean = false
		try {
			const pbody: ApiBody = await request('GET', '/web/chat/projects')
			if (kernelOk(pbody) && Array.isArray(pbody.data)) {
				const prows = pbody.data as ApiBody[]
				for (let i = 0; i < prows.length; i++) {
					const ppath: string = fieldString(prows[i], 'path')
					if (ppath.length === 0) continue
					named.push({ name: fieldString(prows[i], 'name'), root: ppath })
				}
				projectsOk = true
			}
		} catch (_) { /* 项目清单拉取失败不阻塞会话列表，兜底走 projectRoot */ }
		// 项目接口在任何会话/工作区写入之前先过归属闸门：旧设备的迟到清单不能抢先复活。
		if (!isCurrent()) return
		// 预置清单（只有 projects，不含 sessions 兜底 root）：只刷展示，
		// 不在这一趟做「当前工作区是否还存在」的回落判断，避免中途把用户选中的工作区打回全局区
		if (projectsOk) setProjectRoots([], named, true)
		// 本轮要拉的 root：全局区必拉；项目区只拉用户已展开过的（未展开的零请求）
		const roots: string[] = ['']
		projects.value.forEach((item): void => {
			if (wsCursorOf(item.root).loaded) roots.push(item.root)
		})
		const seenRoots: Set<string> = new Set<string>()
		projects.value.forEach((item): void => {
			seenRoots.add(item.root)
		})
		let failed: boolean = false
		// 【UTS 纪律】闭包不写共享变量（UTS/Kotlin 对闭包捕获可变外部状态的处理
		// 不可靠）：每个 root 的结果连同「是否失败」「行内兜底 root」一并返回，
		// 归并统一在 await 之后主线程做。
		// 【并发上限】全量 roots 一次性 Promise.all 会把 N 个请求同时压到同一条中转 WS：
		// 慢网下在途帧排队 + 35s 超时连锁风险。分批 4 个并行，在途压力有界。
		// page = 请求时算出的窗口宽度；pageable = 内核是否真的分页了（老内核回全量、
		// 不带 total/hasMore）。两者都带回主线程，游标只在主线程写一次（见下方归并）。
		type PerRoot = { failed: boolean, roots: string[], convs: Conversation[], root: string, page: number, pageable: boolean, total: number }
		const REFRESH_CONCURRENCY: number = 4
		const fetchRoot = async (root: string): Promise<PerRoot> => {
			const cursor = wsCursorOf(root)
			// 已展开过的窗口按原宽度重拉，避免刷新后已翻出来的行消失
			const limit: number = wsWindowSize(cursor)
			try {
				const body: ApiBody = await request('GET', '/web/chat/sessions',
					'root=' + encodeURIComponent(root) + '&limit=' + limit.toString() + '&offset=0')
				if (!kernelOk(body)) {
					return { failed: true, roots: [], convs: [], root: root, page: limit, pageable: false, total: 0 }
				}
				const rows = body.data
				if (!Array.isArray(rows)) return { failed: false, roots: [], convs: [], root: root, page: 0, pageable: false, total: 0 }
				const items = rows as ApiBody[]
				const convs: Conversation[] = []
				const extraRoots: string[] = []
				for (let j = 0; j < items.length; j++) {
					const row = items[j]
					const rowRoot = fieldString(row, 'projectRoot')
					const effectiveRoot: string = rowRoot.length > 0 ? rowRoot : root
					if (effectiveRoot.length > 0) extraRoots.push(effectiveRoot)
					const conv = convFromSessionRow(row, effectiveRoot)
					if (conv != null) convs.push(conv)
				}
				// 老内核（无分页参数）不回 total/hasMore：返回的就是全量，pageable=false。
				// 「返回满页就当还有」的旧兜底会让「加载更多」常驻且每点一次空转一遍全量拉取。
				const totalRaw = body.total
				const moreRaw = body.hasMore
				const pageable: boolean = typeof totalRaw === 'number' || typeof moreRaw === 'boolean'
				const total: number = typeof totalRaw === 'number' ? totalRaw as number : items.length
				return { failed: false, roots: extraRoots, convs: convs, root: root, page: limit, pageable: pageable, total: total }
			} catch (_) {
				return { failed: true, roots: [], convs: [], root: root, page: limit, pageable: false, total: 0 }
			}
		}
		const perRoot: PerRoot[] = []
		let batchStart: number = 0
		while (batchStart < roots.length) {
			if (!isCurrent()) return
			const batch: string[] = roots.slice(batchStart, batchStart + REFRESH_CONCURRENCY)
			batchStart += REFRESH_CONCURRENCY
			const results: PerRoot[] = await Promise.all(batch.map(fetchRoot))
			results.forEach((result: PerRoot): void => {
				perRoot.push(result)
			})
		}
		const collected: Conversation[] = []
		// 本轮真正被重拉且成功的 root：只有这些区才允许按「服务端没回 = 该行没了」清行。
		// 【P1 回归锁】同时记下每个区「刷新发起时的窗口宽度」：该区已加载的更早行（翻页翻出来的）
		// 不在这次重拉的窗口里，绝不能按「服务端没回 = 没了」清掉——只允许删「落在窗口内」
		// 且服务端真的没回的行。上一版按 root 一刀切，翻过页的行会在一次刷新后整段消失。
		const refreshedRoots: Set<string> = new Set<string>()
		const refreshedWindow: Map<string, number> = new Map<string, number>()
		// convFromSessionRow 会更新运行态，游标也会在这里推进；必须先拦掉旧设备的整批结果。
		if (!isCurrent()) return
		perRoot.forEach((result: PerRoot): void => {
			if (result.failed) {
				failed = true
				return
			}
			refreshedRoots.add(result.root)
			refreshedWindow.set(result.root, result.page)
			result.roots.forEach((r: string): void => {
				seenRoots.add(r)
			})
			result.convs.forEach((item: Conversation): void => {
				collected.push(item)
			})
			const cursor = wsCursorOf(result.root)
			cursor.paged = result.pageable
			cursor.total = result.total
			if (result.pageable) {
				// 窗口只增不减：翻页在途时若先落地（cursor 已到 40）而本轮按发起时的 20 重拉，
				// 收窄回 20 会让刚翻出来的行失去保护、并把 hasMore 算错。
				cursor.offset = Math.max(cursor.offset, result.page)
				cursor.hasMore = result.total > cursor.offset
			} else {
				// 老内核：窗口即全量，不再翻页
				cursor.offset = 0
				cursor.hasMore = false
			}
			cursor.loaded = true
			cursor.failed = false
			// 本区游标已被这次刷新重写：在途的 loadWorkspaceSessions 响应回来后据此作废
			bumpWsEpoch(result.root)
		})
		if (!isCurrent()) return
		wsTick.value += 1
		const rootsList: string[] = []
		seenRoots.forEach((root: string): void => {
			rootsList.push(root)
		})
		// 项目清单失败时 named 为空，不能拿它覆盖已有清单（见上面 projectsOk 注释）：
		// 失败退化成本轮清单 = 上一轮已公布的项目（保留桌面展示名）+ sessions 里新出现的 root。
		// projectsOk=true 但 named=[]（桌面确实没注册项目，或该次响应为空）同理：
		// 不能把「成功但空」当成「桌面一个项目都没有」而清空清单并打回全局区。
		const namedFinal: WorkspaceOption[] = (projectsOk && named.length > 0) ? named : projects.value.slice()
		setProjectRoots(rootsList, namedFinal)
		// 本地新建但尚未出现在服务端的会话（发送中）保留在头部
		const serverIds: Set<string> = new Set<string>()
		collected.forEach((item: Conversation): void => {
			serverIds.add(item.id)
		})
		// 本轮重拉成功的区：服务端回了的 id 才允许从 deepIds 里销账。
		// （deepIds 只在「翻页」时登记；refresh 窗口变宽后其中一部分会进入窗口，
		//   那部分由 serverIds 覆盖，剩下仍在窗口外的保留。）
		deepIds.forEach((id: string): void => {
			if (serverIds.has(id)) deepIds.delete(id)
		})
		// 未在本轮重拉的工作区（用户没展开过 / 拉取失败）保留已有行，绝不因全局刷新而清空。
		// 已重拉的区只清「服务端真的没回」的行；窗口外（翻页翻出来的更早行）不在本次响应里，
		// 必须保留——否则一次刷新就把用户翻出来的历史整段清掉。
		const kept: Conversation[] = conversations.value.filter((item: Conversation): boolean => {
			if (serverIds.has(item.id)) return false
			const root: string = rootOf(item)
			if (!refreshedRoots.has(root)) return true
			if (running.has(item.id) || item.messages.length > 0) return true
			return deepIds.has(item.id)
		})
		conversations.value = kept.concat(collected)
		if (activeConvId.value.length > 0 && conversationOf(activeConvId.value) == null) {
			activeConvId.value = conversations.value.length > 0 ? conversations.value[0].id : ''
		}
		// 已收到过服务端响应（含全部 root 失败）：此后骨架不再出现，避免空区用户每次刷新闪骨架
		listSettled.value = true
		listError.value = failed ? t('chat.loadFailed') : ''
		// 断线期间设备端可能已续跑：对进行中的会话补帧
		resumeRunning()
	} catch (err: any) {
		if (!isCurrent()) return
		listError.value = err instanceof Error ? err.message : t('chat.loadFailed')
		listSettled.value = true
	} finally {
		if (isCurrent()) {
			listLoading.value = false
			// 在途期间到达的列表变更提示（去抖层发现 listLoading 已置位而没发起）：
			// 此刻补拉一次，保证最后一态可见。走 onListChangedHint 而不是直接
			// refreshConversations，复用其登录/设备守卫与去抖窗口。
			if (listHintPending) onListChangedHint()
			// 在途期间被拦下的「展开工作区 / 加载更多」补发（否则用户得再点一次）
			flushWsPending()
		}
	}
}

/* ---------------- 工作区会话按页加载（侧栏「工作空间」展开时） ----------------
 * 【位置纪律】本段必须留在 refreshConversations 之后、「历史懒加载」边界之后：
 * verify-mobile-fixes 第 30 条用 indexOf('export async function refreshConversations')
 * 到 indexOf('/* ---------------- 历史懒加载') 切出 refresh 的函数体，再用
 * lastIndexOf('} finally {') 定位它的收尾块。本函数自带 finally，若插进这两点之间，
 * 锁会抓到本函数的收尾而不是 refresh 的，直接把「在途提示补拉」判成回归。 */

/**
 * 拉某个工作区（或全局对话区 root=''）的一页会话。
 *
 * append=false：展开/首屏，取最新一页并整体替换该区已有行；
 * append=true：翻页，按游标续拉并追加（按 id 去重，重复页不会翻倍）。
 *
 * 幂等：同 root 已有在途请求时直接复用（展开动画里连点两下不会发两次请求）。
 */
export function loadWorkspaceSessions(root: string, append: boolean = false): void {
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return
	const inflight: Promise<void> | undefined = wsLoading.get(root)
	if (inflight != null) return
	const cursor = wsCursorOf(root)
	if (append && !cursor.hasMore) return
	// 【全局区走 append】全局区永远处于「已展开」态：refresh 只拉首窗，第 21 条起必须靠翻页，
	// 否则首屏之外的历史会话在移动端不可见。append=false 的清空语义对全局区是错的。
	const isAppend: boolean = append || root.length === 0
	if (isAppend && !cursor.hasMore) return
	const offset: number = isAppend ? cursor.offset : 0
	const gen: number = refreshGen
	const deviceKey: string = devices.activeDeviceId.value
	const epoch: number = wsEpochOf(root)
	// 【与 refreshConversations 互斥】两条链路都会写同一个 root 的游标与行。
	// refresh 在途时这里不直接发请求（它的窗口宽度已在发起时定格）：否则 refresh 收尾会
	// 用旧宽度覆盖游标、并把刚翻出来的那几页按「服务端没回 = 没了」清掉。
	// 改为登记待办，由 refresh 收尾统一补发（见 flushWsPending），用户不必再点一次。
	if (listLoading.value) {
		wsPending.set(root, isAppend)
		wsTick.value += 1
		return
	}
	const task: Promise<void> = (async (): Promise<void> => {
		try {
			await ensureConnected(deviceKey)
			if (gen !== refreshGen || devices.activeDeviceId.value !== deviceKey) return
			const body: ApiBody = await request('GET', '/web/chat/sessions',
				'root=' + encodeURIComponent(root) + '&limit=' + WS_PAGE_SIZE.toString() + '&offset=' + offset.toString())
			if (gen !== refreshGen || devices.activeDeviceId.value !== deviceKey) return
			// 本区游标在途期间被 refresh 重写过（refresh 按发起时的窗口重拉了首窗）：
			// 本页按旧窗口拉，叠加上去会把游标/行顺序写乱，本页作废（refresh 收尾会补发）。
			if (wsEpochOf(root) !== epoch) return
			if (!kernelOk(body) || !Array.isArray(body.data)) {
				cursor.failed = true
				return
			}
			const items = body.data as ApiBody[]
			const fresh: Conversation[] = []
			for (let i = 0; i < items.length; i++) {
				const rowRoot: string = fieldString(items[i], 'projectRoot')
				const effectiveRoot: string = rowRoot.length > 0 ? rowRoot : root
				const conv: Conversation | null = convFromSessionRow(items[i], effectiveRoot)
				if (conv != null) fresh.push(conv)
			}
			// 窗口按请求宽度推进（不是按返回行数）：内核会丢掉窗口内的空壳会话，
			// 按返回行数推进会让下一页重复扫同一批空壳。老内核（无 total/hasMore）返回全量，
			// applyPage 把它降级为「窗口即全量、不可翻页」，不再出现常驻的空转按钮。
			applyPage(cursor, offset, WS_PAGE_SIZE, items.length, body)
			// 翻页拿到的行都在首窗之外：登记进 deepIds，refresh 归并时据此保留
			if (isAppend && offset > 0) {
				fresh.forEach((item: Conversation): void => { deepIds.add(item.id) })
			}
			const freshIds: Set<string> = new Set<string>()
			fresh.forEach((item: Conversation): void => { freshIds.add(item.id) })
			if (isAppend) {
				const rest: Conversation[] = conversations.value.filter((item: Conversation): boolean => {
					return rootOf(item) !== root || !freshIds.has(item.id)
				})
				conversations.value = rest.concat(fresh)
			} else {
				const others: Conversation[] = conversations.value.filter((item: Conversation): boolean => {
					return rootOf(item) !== root
				})
				conversations.value = others.concat(fresh)
			}
			if (activeConvId.value.length > 0 && conversationOf(activeConvId.value) == null) {
				activeConvId.value = conversations.value.length > 0 ? conversations.value[0].id : ''
			}
		} catch (_) {
			// 失败保留已有行（与 refreshConversations 同口径：拉取失败 ≠ 该区为空），
			// 但要置失败态：UI 出「加载失败 · 点击重试」，否则首屏拉取失败是纯空白。
			// 已切设备的请求只收尾自己的 Promise，不能改新设备的同名游标。
			if (gen !== refreshGen || devices.activeDeviceId.value !== deviceKey) return
			cursor.failed = true
		} finally {
			wsTick.value += 1
		}
	})()
	wsLoading.set(root, task)
	wsTick.value += 1
	const release = (): void => {
		if (wsLoading.get(root) === task) {
			wsLoading.delete(root)
			wsTick.value += 1
		}
	}
	task.then(release, release)
}

/* ---------------- 历史懒加载 ---------------- */

/** 历史全量回放代次：该集合内的会话，done/error 暂不把尾条改成终态，
 *  因为同一份流里后面还有 user 帧会开启下一轮；由 user 帧前与回放收尾统一收口。 */
const historyReplay: Set<string> = new Set<string>()

/** 本端刚发出的用户文本（sessionId → text）：live 流的 user 回显只对这一条去重。
 *  用 Set/全文匹配会把「用户第二次发同样的话」当重复丢掉（历史错位真因）。
 *  【轮收口必须销账】done/error/手动停止后清掉：否则登记残留会把下一条
 *  他端/Loop 的 user 帧当成本端 echo 吞掉（桌面端 done 清 _pendingEchoIds 同口径）。 */
const pendingUserEcho: Map<string, string> = new Map<string, string>()

/** 本端刚发出的那条的 clientMessageId（sessionId → id）：内核把 user 帧广播给
 *  该设备的所有客户端后，回显帧带回同一个 id 即证明是自己发的，按身份精确跳过，
 *  不再依赖「尾部同文」的猜测（连发两条相同消息时后者会被误吞）。
 *  没有 id 的旧设备端保持 undefined，走原文本去重路径。轮收口同样销账（见上）。 */
const pendingClientMsgId: Map<string, string> = new Map<string, string>()

/** 本次发送的 clientMessageId → 乐观 user 行 id：busy/失败回滚按行 id 精确定位。
 *  文本比对在技能前缀/纯附件占位场景必失配（wire ≠ 展示），会残留假气泡。 */
const optimisticUserId: Map<string, string> = new Map<string, string>()

/** 轮收口：撤销本会话的待回显登记（done / error / 手动停止统一调用）。
 *  内核 user 帧先于本轮所有输出落盘广播，正常路径登记早已被 echo 销账；
 *  这里兜的是异常路径（echo 丢失/断线），防残留登记误吞下一轮他端消息。 */
function clearPendingEcho(id: string): void {
	pendingUserEcho.delete(id)
	pendingClientMsgId.delete(id)
}

/** 收口一条仍在 processing 的 AI 尾条（历史回放中遇到下一个 user 帧、或回放结束时调用）。
 *  回放是已落盘的历史，拿不到真实耗时：传 elapsed=0 表示「无耗时」，
 *  不再显示伪造的「已完成 1s」。 */
function finishProcessingTail(conv: Conversation, elapsed: number): void {
	const msg: ChatMessage | null = lastAiMessage(conv)
	if (msg == null || msg.status !== 'processing') return
	flushTextBuf(conv.id)
	closeBatch(conv, false)
	// 【双保险 · 2026-11-27】closeBatch 已按盖子实体收口；此处再扫一遍纯 DOM
	// 残留（不触碰 TurnState），任何路径漏收的 loading 盖子都不允许带进终态历史
	settleLoadingHeadsOf(msg)
	settleOrphanLids(conv)
	msg.thinking = false
	msg.status = 'done'
	msg.meta = elapsed > 0 ? t('chat.metaDone', { n: elapsed.toString() }) : ''
	compactTurn(msg, turnStateOf(conv.id), elapsed, 'done')
	// 回放尾条收口＝本轮落定：其后迟到过程帧不得再开计时盖子（终态闸门）
	turnStateOf(conv.id).runSettled = true
	fillMissingFinalText(conv.id, msg)
}

/** 【正文兜底 · 2026-11-26 移动端「已完成但正文空白」终局修复】轮已收口但 msg.text 为空
 *  （真机单帧异常丢正文帧 / 病态流缺 text 帧）时，向内核 messages 快照要该轮最终正文。
 *  【锚点 = 本轮提问文本 · 2026-12-12 实测定案】按 msg 前面那条 user 行的文本在快照里
 *  定位本轮，取该轮之后最后一条非空 ASSISTANT。旧实现按「会话内第 k 条 AI 行」取快照
 *  第 k 条 ASSISTANT 行，两个前提都被实测推翻：① 快照行与轮【不是 1:1】（实测
 *  work-mv9jmo50 4 轮却有 8 条 ASSISTANT 行，work-mw6lx7wo 4 轮只有 3 条）；② 分段加载后
 *  屏幕上只有最新 N 轮，屏幕上的第 k 条不是全会话第 k 条 —— rounds=1 后首屏 k=0 会把
 *  【全会话第一条】的正文写进最后一轮。实测 4/4 会话 replay 的 user 帧文本与快照 USER 行
 *  精确命中，故改用提问文本作锚点；锚点失配宁可不补，绝不跨轮污染。
 *  失败静默（已有内容优先）；与 loadTextSnapshot 的区别：这里不动 blocks/游标，只补正文一个字段。 */
/** 影子会话 id（翻页前插的临时渲染容器）→ 真实会话 id。
 *  影子后缀只在 prependRoundsPage 内部使用；任何【对外请求】都必须换回真实 id，
 *  否则请求打到不存在的会话必然失败（2026-12-12 正文回填正是栽在这里）。 */
const EARLIER_SHADOW_SUFFIX: string = '#earlier'
function realSessionIdOf(id: string): string {
	return id.endsWith(EARLIER_SHADOW_SUFFIX) ? id.substring(0, id.length - EARLIER_SHADOW_SUFFIX.length) : id
}
const finalTextFetching: Set<ChatMessage> = new Set<ChatMessage>()
function fillMissingFinalText(id: string, msg: ChatMessage): void {
	if (msg.text.length > 0 || finalTextFetching.has(msg)) return
	/* 【2026-11-28 问答卡压正文】最后一段正文之后有交互卡时，promoteLastTextSegment
	 * 有意不提升（卡前回答留在过程区）。此处 msg.text 为空是【预期态】而非丢帧：
	 * 若仍向快照回填，拿到的正是卡前那段回答，写进 msg.text 又被模板画到卡下面
	 * ——绕过锚点判定把同一缺陷从另一条路引回来。同口径跳过。
	 * 【错误锚点】轮内任意位置有错误块即 PC fatal 轮（hasFatalBlock，与 promote /
	 * compactTurn 同源），一律不回填。 */
	if (hasFatalBlock(msg)) return
	let lastTextIdx: number = -1
	for (let i = 0; i < msg.blocks.length; i++) {
		if (msg.blocks[i].kind === 'text') lastTextIdx = i
	}
	for (let i = msg.blocks.length - 1; i > lastTextIdx; i--) {
		if (msg.blocks[i].interact.length > 0) return
	}
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	finalTextFetching.add(msg)
	const pull = (attempt: number): void => {
		// 【影子会话必须换回真实 id · 2026-12-12】翻页前插在「id#earlier」临时会话里渲染
		// 历史轮，finishProcessingTail 传进来的是影子 id：请求打到不存在的会话必然失败，
		// 且影子会话渲染完即销毁、conversationOf(shadowId) 之后恒为 null → 历史轮的空正文
		// 永远补不回来（rounds=4 时首屏一次渲染多轮不暴露，rounds=1 后首屏只有末轮才暴露）。
		const realId: string = realSessionIdOf(id)
		const target: Conversation | null = conversationOf(realId) != null ? conversationOf(realId) : conv
		request('GET', '/web/chat/messages', 'sessionId=' + encodeURIComponent(realId), '', rootOf(target)).then((body: ApiBody): void => {
			finalTextFetching.delete(msg)
			// 目标消息所在的会话：翻页前插后 msg 已并入真实会话；请求早到时仍在影子里。
			let current: Conversation | null = null
			const realConv: Conversation | null = conversationOf(realId)
			if (realConv != null && realConv.messages.indexOf(msg) >= 0) current = realConv
			else if (conv.messages.indexOf(msg) >= 0) current = conv
			if (current == null) return
			const msgIdx: number = current.messages.indexOf(msg)
			if (!kernelOk(body) || !Array.isArray(body.data)) return
			const rows = body.data as ApiBody[]
			/* 【锚点 = 本轮提问文本 · 2026-12-12 实测定案】
			 * 旧实现按「会话内第 k 条 AI 行」取快照第 k 条 ASSISTANT 行，两个前提都被实测推翻：
			 *  ① 快照行与轮【不是 1:1】——实测 work-mv9jmo50 4 轮却有 8 条 ASSISTANT 行
			 *     （问答卡占行），work-mw6lx7wo 4 轮只有 3 条（连续两条 USER）；
			 *  ② 分段加载后屏幕上只有最新 N 轮，屏幕上的第 k 条根本不是全会话第 k 条。
			 * rounds=1 后首屏 k=0 → 把【全会话第一条】的正文写进最后一轮（跨轮污染）。
			 * 改按本轮提问文本定位：实测 4/4 会话 replay 的 user 帧文本与快照 USER 行精确命中。
			 * 【宁可不补，绝不跨轮污染】同文提问出现多次且无法用「其后轮数」唯一消歧时直接放弃。 */
			let prompt: string = ''
			for (let i = msgIdx - 1; i >= 0; i--) {
				const m: ChatMessage = current.messages[i]
				if (m.role !== 'user' || m.steer) continue
				prompt = m.text.trim()
				break
			}
			if (prompt.length === 0) return
			// 本轮之后还有几轮（屏幕视角）：用于同文提问出现多次时消歧
			let roundsAfter: number = 0
			for (let i = msgIdx + 1; i < current.messages.length; i++) {
				const m: ChatMessage = current.messages[i]
				if (m.role === 'user' && !m.steer) roundsAfter += 1
			}
			// 收集全部候选锚点（连续 USER 行同属一轮，回退到本组首行）
			const anchors: number[] = []
			for (let i = 0; i < rows.length; i++) {
				if (fieldString(rows[i], 'role') !== 'USER') continue
				if (fieldString(rows[i], 'content').trim() !== prompt) continue
				let start: number = i
				while (start > 0 && fieldString(rows[start - 1], 'role') === 'USER') start -= 1
				if (anchors.indexOf(start) < 0) anchors.push(start)
			}
			if (anchors.length === 0) return
			let anchor: number = -1
			if (anchors.length === 1) {
				anchor = anchors[0]
			} else {
				for (let a = 0; a < anchors.length; a++) {
					let end: number = anchors[a]
					while (end + 1 < rows.length && fieldString(rows[end + 1], 'role') === 'USER') end += 1
					let userRowsAfter: number = 0
					for (let k = end + 1; k < rows.length; k++) {
						if (fieldString(rows[k], 'role') === 'USER') userRowsAfter += 1
					}
					if (userRowsAfter === roundsAfter) { anchor = anchors[a]; break }
				}
				// 多候选且无法唯一消歧：放弃回填（错轮正文比空正文更糟）
				if (anchor < 0) return
			}
			// 本轮最终正文 = 下一个 USER 行之前的【最后一条非空】ASSISTANT
			let finalText: string = ''
			for (let i = anchor + 1; i < rows.length; i++) {
				if (fieldString(rows[i], 'role') === 'USER') break
				const c: string = fieldString(rows[i], 'content')
				if (c.length > 0) finalText = c
			}
			if (finalText.length === 0) {
				// 落盘可能略晚于收口帧：单次短延时重试，仍空则放弃（不伪造内容）
				if (attempt === 0) setTimeout((): void => { pull(1) }, 1500)
				return
			}
			// 目标可能已不是尾条（切轮/迟到帧并回）：按引用写回目标消息本身
			msg.text = finalText
			// 【收口后补 Compact · 2026-11-27 用户报障「第一条消息只剩已处理盖子」】
			// 回放收口时若正文块丢失（帧异常/病态流），compactTurn 虽生成摘要但
			// msg.text 为空 → 摘要头孤零零；这里回填正文后必须重算 Compact：
			// promoteLastTextSegment 会把过程区残留的同文 text 段移除（防双份），
			// counts 按 blocks 真实计数刷新（TurnState 可能已切到下一轮，不可信）。
			if (msg.status === 'done' || msg.status === 'stopped') {
				let tools: number = 0
				let reasons: number = 0
				let agents: number = 0
				let batches: number = 0
				let texts: number = 0
				// fatal 分支已由函数入口 hasFatalBlock 守卫兜住（错误轮根本不会走到回填）
				msg.blocks.forEach((item: ChatBlock): void => {
					if (isChangesBlock(item)) return
					if (item.kind === 'batch') batches += 1
					else if (item.kind === 'tool') tools += 1
					else if (item.kind === 'thinking') reasons += 1
					else if (item.kind === 'agent') agents += 1
					else if (item.kind === 'text') texts += 1
				})
				// 过程区里与回填正文同文的尾段删除（promote 同义：最终正文只渲染一遍）
				for (let i = msg.blocks.length - 1; i >= 0; i--) {
					const item: ChatBlock = msg.blocks[i]
					if (item.kind === 'text' && item.body === finalText) { msg.blocks.splice(i, 1); texts -= 1; break }
				}
				msg.counts = { tools, reasons, agents, batches, texts }
				if (!hasFatalBlock(msg)) {
					// 已有摘要头保持原状态词/耗时；缺失才补「已完成」（回放无真实耗时）
					if (msg.summary.length === 0) msg.summary = msg.status === 'stopped' ? t('chat.turn.stopped') : t('chat.turn.doneNoTime')
					msg.compactOpen = false
					pruneEmptyBatchHeads(msg)
				}
			}
			current.updatedAt = Date.now()
		}).catch((): void => {
			finalTextFetching.delete(msg)
		})
	}
	pull(0)
}

/** 整轮摘要展开/收起（PC .turn-compact-toggle 同款 · 2026-11-27 用户报障
 *  「总批次卡展开后内部所有折叠都是展开态，PC 是收起来的」）。
 *
 *  PC 口径（app-turn-display.js toggle click 只 classList.toggle('turn-compact-open')）：
 *  展开摘要只解除过程区 [data-turn-process] 的隐藏——批次盖子以【收口折叠态】露出
 *  （「执行工具 N 次 · 思考 M 次」单行统计），成员仍藏盖内，点盖子才展开。
 *  上一版为修「展开只见盖子＝过程丢失」观感把全部盖子连坐展开，恰与 PC 相反：
 *  盖子行本身就是过程区的合法可见形态（PC 同形态），不是丢失。
 *  这里只翻 compactOpen，绝不触碰 batchCollapsed / rowOpen（盖子/行各自独立折叠）。 */
export function toggleTurnCompact(msg: ChatMessage): void {
	msg.compactOpen = !msg.compactOpen
}

function messageFromHistoryRow(row: ApiBody): ChatMessage {
	const role = fieldString(row, 'role')
	return emptyChatMessage(nextMsgId(), role === 'USER' ? 'user' : 'ai', fieldString(row, 'content'), 'done', false, false)
}

/** 桌面 app-history.js loadMessages 同款：历史不走 /messages 纯文本快照，
 *  而是用 rounds 合帧回放，按 user 帧切轮，重建过程轨迹 / 批次 / Compact。
 *
 *  【首屏只拉最新一页 · 2026-11-24 用户报障「消息加载极度慢/运行中任务卡住不动」真因】
 *  旧实现 for(;;) 把全部更早轮【串行倒拉完】才消费上屏：每页一次 WS 中转 RTT +
 *  内核全文件两遍扫描，长会话几十轮 = 几十次串行往返，首屏分钟级；期间 running/
 *  onFrame 都没建立，运行中任务的 live 帧全被丢弃。PC 端从来只拉最新
 *  REPLAY_PAGE_ROUNDS 轮、更早轮由 loadMoreMessages 按需翻——移动端对齐：
 *  这里只拉一页立即上屏，更早轮由用户到顶/点「加载更早消息」时按需前插。
 *
 *  返回 { ok, degraded }：ok=本页完整；degraded=帧已渲染但回放链路不完整，
 *  调用方必须保留已重建的 blocks（只加提示/重试），绝不降级 /messages 清空过程。 */
async function rebuildHistory(id: string): Promise<HistoryResult> {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return { ok: false, degraded: false } as HistoryResult
	invalidateHistory(id)
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) return { ok: false, degraded: false } as HistoryResult
	// 旧翻页链作废：重建后消息数组已清空，迟到的更早段前插会拼进错序历史
	earlierEpoch += 1
	earlierCursors.delete(id)
	earlierMore.delete(id)
	earlierFailed.delete(id)
	earlierExhausted.delete(id)
	// 【code review P2】在途标记必须一起清：旧请求还在飞时重建会重新置起 hasMore，
	// 而 earlierLoading 仍含该 id → 入口永久转圈且新点击全被单飞守卫吞掉。
	earlierLoading.delete(id)
	earlierLoadTokens.delete(id)
	earlierTick.value += 1
	conv.messages = []
	// 气泡容器全量重建：已登记的插话键同步作废，replay 的 steer_applied 帧
	// 才能重新还原插话用户气泡（桌面淘汰会话清 steerResolved 同语义）
	clearSteerResolved(id)
	const cursor = cursorOf(id)
	cursor.lastSeq = 0
	cursor.runId = ''
	resetTurnState(id)
	historyReplay.add(id)
	try {
		await ensureConnected(devices.activeDeviceId.value)
		// 【必须用 rounds 合帧回放，不能 afterSeq 逐帧回放】（用户报障「已完成会话
		// 历史消息加载十几分钟」真因）：After 模式逐帧返回原始 token delta 且每页
		// 都全文件重扫；Rounds 模式一次扫描合帧投影。详见 replayRoundsPage 头注释。
		const ok: boolean = await replayRoundsPage(id)
		const current: Conversation | null = conversationOf(id)
		if (current == null) return { ok: false, degraded: false } as HistoryResult
		// 回放是历史快照，拿不到真实耗时：0 = 不伪造「已完成 1s」。
		// 【末页收口只动最后一条】更早轮的回放期收口由 user 帧切轮完成；
		// 若设备端仍在跑（running=true），尾条保持 processing 交给 probeRunning 接流。
		if (lastPageRunning.get(id) !== true) finishProcessingTail(current, 0)
		if (current.messages.length > 0) {
			return { ok: ok, degraded: !ok } as HistoryResult
		}
		// 【空窗口不是「无历史」· 三轮报障「历史只剩最终正文」真因】旧内核 Rounds
		// 投影以 user 帧切轮，无 user 帧的流（续跑/截断/纯附件轮）回空信封，但
		// latestSeq>0 说明流里明明有帧。旧实现降级 /messages 文本快照 → 过程轨迹
		// 全丢。这里改用 After 全量分页兜底（游标已归零，从 0 拉全；合帧只在
		// Rounds 有，After 逐帧但这类会话本来就短），保住完整过程。
		if (lastPageEmptyWithFrames.get(id) === true) {
			// 【必须先归零游标】空信封分支已把 cursor.lastSeq 对齐到 latestSeq(>0)，
			// replayFrom(0) 拉回的帧会被 consumeFrame 的 seq<=lastSeq 去重全丢
			// （S10 模拟实锤：After 拉回 5 帧、cursor=5，全部 DROP）。
			cursorOf(id).lastSeq = 0
			// 【replayFrom 不会自建占位】正常链路的占位由 loadMessagesInner 先铺、
			// rebuildHistory 清空后由 user 帧切轮重建；无头流没有 user 帧，必须
			// 手动铺占位，否则 ensureStreamingTail 走「迟到帧并回上一轮」拿不到
			// 尾条，全部帧被丢。
			appendStreamingPlaceholder(current)
			const pulled: boolean = await replayFrom(id, 0)
			const after: Conversation | null = conversationOf(id)
			if (after != null && hasReplayContent(after)) {
				if (lastPageRunning.get(id) !== true) finishProcessingTail(after, 0)
				return { ok: pulled, degraded: !pulled } as HistoryResult
			}
			// After 兜底也没拿到内容（病态流/链路失败）：清掉空占位再交调用方降级
			if (after != null) after.messages = []
		}
		return { ok: false, degraded: false } as HistoryResult
	} catch (_) {
		return { ok: false, degraded: hasReplayContent(conversationOf(id)) } as HistoryResult
	} finally {
		historyReplay.delete(id)
		lastPageRunning.delete(id)
	}
}

/** 文本快照降级：replay 不可用（旧设备/无 .stream.ndjson/回放中途失败）时至少保住正文。 */
async function loadTextSnapshot(id: string): Promise<void> {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const body: ApiBody = await request('GET', '/web/chat/messages', 'sessionId=' + encodeURIComponent(id), '', rootOf(conv))
	const current: Conversation | null = conversationOf(id)
	if (current == null) return
	if (kernelOk(body) && Array.isArray(body.data)) {
		const rows = body.data as ApiBody[]
		const list: ChatMessage[] = []
		for (let i = 0; i < rows.length; i++) {
			const msg = messageFromHistoryRow(rows[i])
			if (msg.role === 'ai' && msg.text.length === 0) continue
			list.push(msg)
		}
		current.messages = list
	} else {
		current.messages = []
	}
	// 【游标必须对齐快照】快照覆盖了整份已落盘历史，但 replay 游标可能停在
	// 半截（rebuildHistory 中途失败）甚至 0（旧设备无 stream 文件）。不对齐的话
	// probeRunning 的 replayFrom(lastSeq) 会把快照已含的旧帧再渲染一遍（成对
	// 重复）。用 rounds=1 拿最后一轮窗口：Rounds 分支的 latestSeq 是全文件
	// 最大 seq（session/mod.rs pass-1 全量扫描），且窗口只含末轮、开销有界。
	// 【不能用 afterSeq=-1&limit=1】After 分支的 latestSeq 只是「本页末帧
	// seq」（mod.rs bounds_of(&w.events)），limit=1 时拿到的是第一帧 seq，
	// 对齐后反而会把中间整段跳过。【也不用无参 Tail】默认尾窗 2000 帧原始
	// delta，长流上白白多传几 MB；rounds=1 走合帧投影，体积小得多。
	try {
		const probe: ApiBody = await request('GET', '/web/chat/replay', 'sessionId=' + encodeURIComponent(id) + '&rounds=1&meta=1&maxBytes=' + REPLAY_MAX_BYTES.toString(), '', rootOf(current))
		if (kernelOk(probe) && probe.data != null && typeof probe.data === 'object') {
			const pdata = probe.data as ApiBody
			const latestRaw = pdata.latestSeq
			const latest: number = typeof latestRaw === 'number' ? latestRaw as number : 0
			if (latest > cursorOf(id).lastSeq) cursorOf(id).lastSeq = latest
		}
	} catch (_) {
		// 对齐失败保持现游标：旧设备无 replay 端点时 live 帧 seq 从当前 run 计，
		// consumeFrame 的去重/兜底仍可用，不阻塞快照展示
	}
}

/** 打开会话时同一 id 会被 setActive 同步调用两次（抽屉 onOpenConv + 首页 onOpenConv）。
 *  loaded / running 守卫要等全部 await 结束才写入，拦不住这次并发：两次
 *  rebuildHistory 会各自清空 messages、resetTurnState、全量 replay 并交错写同一数组
 *  （消息重复/错乱真因）。用 in-flight Promise 表在第一个 await 之前占位即可幂等。 */
function loadMessages(id: string): Promise<void> {
	const inflight: Promise<void> | undefined = loadingMessages.get(id)
	if (inflight != null) return inflight
	// 【守卫只认已接流 · code review 2026-11-30】列表行 running=true 会把从未打开的会话
	// 放进 running 集合。旧守卫 `loaded.has(id) || running.has(id)` 让点开这类会话时直接
	// resolve 返回：历史一片空白（replay 一个请求都不发），更谈不上接流。
	if (loaded.has(id) || isAttached(id)) {
		// 【切回重探 · 2026-11-27 远端新轮接管第三道防线】已加载的空闲会话被再次打开：
		// 离开期间桌面端可能已在本会话发起新 run。立即轻量重探一次（probeRunning 自带
		// 接流幂等守卫），命中即接管，不等 15s 空闲对账探针；同时保持空闲探针武装。
		if (loaded.has(id) && !isAttached(id)) {
			probeRunning(id)
			armIdleProbe()
		}
		return Promise.resolve()
	}
	loadEpochSeq += 1
	const loadEpoch: number = loadEpochSeq
	loadEpochs.set(id, loadEpoch)
	const task: Promise<void> = loadMessagesInner(id, loadEpoch)
	loadingMessages.set(id, task)
	// 【历史骨架屏】首帧就要亮：loadMessagesInner 的第一个 await 之前只铺占位气泡，
	// 真正的历史要等 replay 往返。这里在挂任务的同时置加载态，UI 立刻出骨架。
	markHistoryLoading(id)
	const release = (): void => {
		// 只删自己：设备切换/重试期间旧任务收尾时不能把新任务的占位与骨架标志抹掉
		// （retryHistory 会先 delete 再重拉，旧任务后到会把新骨架提前清掉）。
		if (loadingMessages.get(id) === task) {
			loadingMessages.delete(id)
			unmarkHistoryLoading(id)
		}
	}
	task.then(release, release)
	return task
}

type HistoryResult = { ok: boolean; degraded: boolean }

/** 回放帧是否已经产出可展示内容；只认结构化过程/终态摘要，不把空占位算成功。 */
function hasReplayContent(conv: Conversation | null): boolean {
	if (conv == null) return false
	return conv.messages.some((msg: ChatMessage): boolean =>
		msg.text.length > 0 || msg.blocks.length > 0 || msg.summary.length > 0)
}

/** 【2026-11-26 用户明确要求】任何加载形态都不得再出现黄色降级警告条：
 *  函数已退役（模板的 degradedNotice 渲染分支保留但永无数据写入）。
 *  过程/产物缺失的补救改由「收口正文回填 + 重试入口」承担，不再贴警告。 */

/** 用户点降级提示：清 loaded / in-flight，再走同一套幂等 replay 重建过程与产物卡。 */
function retryHistory(id: string): void {
	if (id.length === 0 || conversationOf(id) == null) return
	invalidateHistory(id)
	loaded.delete(id)
	loadingMessages.delete(id)
	earlierEpoch += 1
	earlierCursors.delete(id)
	earlierMore.delete(id)
	earlierFailed.delete(id)
	earlierExhausted.delete(id)
	earlierLoading.delete(id)
	earlierLoadTokens.delete(id)
	earlierTick.value += 1
	cancelResumeRetry(id)
	loadMessages(id)
}

async function loadMessagesInner(id: string, loadEpoch: number): Promise<void> {
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) return
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const placeholder: ChatMessage = emptyChatMessage(nextMsgId(), 'ai', '', 'processing', true, false)
	conv.messages = [placeholder]
	let textSnapshotLoaded: boolean = false
	try {
		await ensureConnected(devices.activeDeviceId.value)
		// 【2026-11-25 CodeReview 修复】四处 P0/P1 缺陷完整补救
		// ① 游标对齐丢失：保存首次游标，二次失败时恢复
		// ② degraded 合并：两次都 degraded 时接纳二次（messages 已清空，游标需同步）
		// ③ 异常处理：改为延迟决策，不重复调 loadTextSnapshot
		// ④ loaded 标记：确保所有路径都执行，包括异常处理中

		let built: HistoryResult = await rebuildHistory(id)
		// 迟到守卫：等待期间被重试/设备切换接管时，本任务不得再写会话状态
		if (loadEpochs.get(id) !== loadEpoch) return
		const firstDegraded: boolean = built.degraded
		const firstHasContent: boolean = hasReplayContent(conversationOf(id))
		
		// 只在首次完全失败（无任何部分内容）时才触发二次重试，避免二次清空吞掉首次成果
		if (!built.ok && !firstHasContent) {
			// 【修复 P0-① 游标对齐丢失】保存首次游标，二次 rebuildHistory 会清零，
			// 若二次也失败则恢复首次游标以保证 probeRunning 续拉的游标正确
			const firstCursor = { lastSeq: cursorOf(id).lastSeq, runId: cursorOf(id).runId }
			
			const retryBuilt: HistoryResult = await rebuildHistory(id)
			// 二次若成功则接纳；若二次失败但两次都 degraded，说明虽然都没有完整内容
			// 但二次的游标已对齐（loadTextSnapshot 中会再调 rounds=1），需要恢复
			if (retryBuilt.ok) {
				built = retryBuilt
			} else if (retryBuilt.degraded && firstDegraded) {
				// 【修复 P0-① 游标保护】两次都失败且都 degraded，恢复首次游标
				// 防止 probeRunning 用混乱游标续拉导致重复消费帧
				cursorOf(id).lastSeq = firstCursor.lastSeq
				cursorOf(id).runId = firstCursor.runId
				built = retryBuilt
			} else if (retryBuilt.degraded && !firstDegraded) {
				// 【修复 P0-② degraded 合并】二次比首次更坏但至少有部分内容，
				// messages 已被二次清空，游标也已更新，不还原，接纳二次状态
				built = retryBuilt
			}
			if (loadEpochs.get(id) !== loadEpoch) return
			// 否则两次都是完全失败（ok=false, degraded=false），conv.messages=[]，后续走快照兜底
		}
		
		// 【一次判决】先判是否有任何回放内容（包括首次部分 + 二次内容）
		const hasAnyContent: boolean = hasReplayContent(conversationOf(id))
		
		// 【修复 P1-③ 异常处理二次调用】只有完全无内容时才走文本快照，
		// 标记 textSnapshotLoaded 防止异常处理中重复调用同一 API
		if (!hasAnyContent) {
			await loadTextSnapshot(id)
			textSnapshotLoaded = true
			if (loadEpochs.get(id) !== loadEpoch) return
		}
		
		// 【修复 P1-④ loaded 标记】确保正常路径都标记，catch 中也会标记
		loaded.add(id)
		// 本会话进入「已加载且空闲」形态：武装空闲运行态对账探针
		//（桌面端随后在本会话发新消息时，移动端必须能发现并接管，见 armIdleProbe 注释）
		armIdleProbe()
		// 【首屏先显示 · 2026-12】历史回放完成即解除首屏加载：运行态和挂起态
		// 探测在下方启动，不等待其额外中继往返；运行态命中仍由 attachRemoteRun
		// 完成接流/补帧/看门狗，挂起卡由探针补齐。
		// 空闲会话在此常驻接收实时帧；历史 replay 已返回，故不会拦住首屏。
		// probeRunning 命中时 attachRemoteRun 会幂等复用同一处理器。
		onFrame(id, (sessionId: string, frame: LinkFrame): void => {
			handleStreamFrame(sessionId, frame)
		})
		probeRunning(id)
		probePendingQuestion(id)
		// 【2026-12-12 用户拍板：按用户消息分段，到顶才加载】更早轮不再自动翻完。
		// 旧实现 3s 后 fire-and-forget 连环翻页：长会话十几页的 WS 往返 + 解压 +
		// 影子渲染 + 整段前插全在用户读最新消息时挤占 UI 线程（「加载还是很慢」主因）。
		// 现在 hasMore 只驱动聊天顶部的到顶加载（earlierHasMore），
		// 用户上滑到顶 / 首屏没铺满时每次只拉一页（loadEarlierRounds），历史按需补全。
	} catch (_) {
		// 已被重试/设备切换接管：迟到的异常收尾同样不得写回会话
		if (loadEpochs.get(id) !== loadEpoch) return
		const current: Conversation | null = conversationOf(id)
		if (current == null) {
			loaded.add(id)
			return
		}
		// 【修复 P1-③ 异常处理延迟决策】仅当正常流未调 loadTextSnapshot 时才调，
		// 避免二次消费同一 API；检查是否有内容而不是无条件调用
		if (!textSnapshotLoaded && !hasReplayContent(current)) {
			try {
				await loadTextSnapshot(id)
			} catch (_e) {
				current.messages = []
			}
		}
		// 【修复 P1-④ loaded 标记必须执行】确保 loaded.add 在异常路径也被调用，
		// 防止无限重加载循环。正常路径已在上面执行，这里补异常路径。
		loaded.add(id)
		armIdleProbe()
	}
}

/** 打开会话时探测设备端是否有进行中的轮次，有则接流（replay afterSeq=0 只取运行态）
 *  【列表标记的运行态不算已接流 · code review 2026-11-30】running 集合现在也含
 *  「仅由列表行 running=true 点亮、从未接流」的会话（没有帧处理器、没有看门狗）。
 *  旧守卫 `if (running.has(id)) return` 会让点开这类会话时空转返回：历史正常加载，
 *  但 live 帧无人消费、done 永远收不到、看门狗也没武装 → 转圈永不熄灭、消息不更新。
 *  修复：幂等守卫只认「已接流」（attached）；列表标记态直接走完整 attachRemoteRun。 */
function probeRunning(id: string): Promise<void> {
	const inflight: Promise<void> | undefined = runningProbeTasks.get(id)
	if (inflight != null) return inflight
	const task: Promise<void> = probeRunningInner(id)
	runningProbeTasks.set(id, task)
	const release = (): void => {
		if (runningProbeTasks.get(id) === task) runningProbeTasks.delete(id)
	}
	task.then(release, release)
	return task
}

async function probeRunningInner(id: string): Promise<void> {
	const conv: Conversation | null = conversationOf(id)
	// 【不能再加「已有探针在途就跳过」的守卫 · 2026-12 code review】空闲对账探针（每 15s
	// 一跳、每次一整趟中继往返）曾经与本函数共用一个在途标记，却不登记 runningProbeTasks：
	// 它正在飞时，打开会话的 probeRunning 会被短路成空转——首屏探针根本没发，只能等下一跳
	// 空闲对账（最多 15s）才接上运行态，正是「打开后一直不显示运行中」。单飞已由外层
	// probeRunning 的 runningProbeTasks 保证；与空闲探针并发是幂等的（attachRemoteRun /
	// unmarkRunning 都有守卫），代次只让后发的那条说了算。在途标记因此整体删除。
	if (conv == null || isAttached(id)) return
	const epoch: number = nextProbeEpoch()
	runningProbeEpochs.set(id, epoch)
	const deviceId: string = useDevices().activeDeviceId.value
	try {
		// rounds=1 只解析末轮窗口，latestSeq 同样是全文件最大 seq，开销有界。
		const body: ApiBody = await request('GET', '/web/chat/replay', 'sessionId=' + encodeURIComponent(id) + '&rounds=1&meta=1&maxBytes=' + REPLAY_MAX_BYTES.toString(), '', rootOf(conv))
		// 【迟到守卫只认代次/设备/会话存续】会话对象会被改名/置顶/列表刷新整体换新
		// （messages 数组原样保留），按对象或数组身份判过期会把正常探针全部吞掉。
		if (runningProbeEpochs.get(id) !== epoch || conversationOf(id) == null || useDevices().activeDeviceId.value !== deviceId || isAttached(id)) return
		if (!kernelOk(body)) return
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		if (data.running === true) attachRemoteRun(id, data)
		else if (running.has(id) && !isAttached(id)) unmarkRunning(id)
	} catch (_) {
		// 探测失败不打扰：用户发送时会再走 ensureConnected
	}
}

/** 【远端新轮接管 · 2026-11-27 用户报障「移动端先进已完成任务、桌面端再发消息，
 *  移动端不显示运行中消息」真因修复】
 *  移动端打开已完成会话后，running 集合为空、帧处理器只在 probeRunning 命中时登记；
 *  桌面端随后在同一会话发起新 run，内核照样广播帧，但移动端【没有任何再探测机制】
 *  发现设备端重新跑起来（probeRunning 只在打开会话时跑一次，看门狗只武装给
 *  running 集合里的会话）→ 新 run 的 user/工具/正文帧全部无人消费，界面永远停在
 *  上一轮的「已完成」。桌面端同场景靠常驻的会话级 gate 订阅 + 帧直达，天然无此问题。
 *  本函数是接管的唯一实现：置运行态、登记帧处理器、铺占位、从游标补帧、武装看门狗。
 *  调用方：probeRunning（打开会话时）/ 空闲对账探针（停留期间）/ 切回会话重探。 */
function attachRemoteRun(id: string, data: ApiBody): void {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	// 幂等守卫只认「已接流」：列表行 running=true 点亮的会话也在 running 里，
	// 但它没有帧处理器/看门狗，必须允许在此完整接管（见 probeRunning 注释）
	if (isAttached(id)) return
	invalidateRunningProbe(id)
	const cursor = cursorOf(id)
	// 【runId 空值守卫】内核只在 busy 时回 runId（mod.rs:1774 `if busy { last_run_id }`）；
	// 极端形态（旧内核/快照异常）回空时不得把上一轮权威 runId 覆写成空串，
	// 否则「停止→内核判停」拿空串去 interrupt。与 user 帧自接管同口径。
	const probeRunId: string = fieldString(data, 'runId')
	if (probeRunId.length > 0) cursor.runId = probeRunId
	cursor.startedAt = Date.now()
	markRunning(id, true)
	// 新 run 接流：上一轮的「已收口」标记作废（resume/新一轮过程帧必须正常开批）
	turnStateOf(id).runSettled = false
	onFrame(id, (sessionId: string, frame: LinkFrame): void => {
		handleStreamFrame(sessionId, frame)
	})
	appendStreamingPlaceholder(conv)
	// 【必须从历史游标续拉，不能从 0 重放】loadMessages 已把持久帧回放进 messages，
	// 这里若 again afterSeq=0，整段历史会被再消费一遍 → 用户行/AI 行成对重复、
	// 顺序错乱（用户报障「消息加载有的时候都是错乱的」的主因之一）。
	// 拉取失败退避重试（桌面 scheduleStreamingRecovery 同款）：接流后不再
	// 依赖链路 resumed 事件，单页超时也能把缺的段补回来。
	catchUpFrames(id).then((ok: boolean): void => {
		if (!ok && running.has(id)) scheduleResumeRetry(id)
	})
	// 【看门狗】旧设备中转不建 gate 订阅 / done 帧丢失时，running 会永久残留、
	// 占位一直「思考中」。周期用轻量 rounds=1 探针对账内核权威 running 态。
	armRunWatchdog(id)
}

/** 【空闲会话运行态对账 · 2026-11-27 同上真因的第二道防线】
 *  已加载但不在 running 的会话（典型：移动端停留在已完成任务上，桌面端随后发消息）
 *  没有任何机制发现设备端重新跑起来。周期用轻量 rounds=1 探针对账内核权威
 *  running 态：发现新 run 即 attachRemoteRun 接管（帧处理器 + 补帧 + 看门狗一条龙）。
 *  【只对账当前会话】用户正看着的会话才需要即时长出运行态；其它会话切回时由
 *  loadMessages 的切回重探即时接管。探针与运行看门狗同款开销（只解析末轮窗口）。
 *  【idleProbe=1 标记】内核忽略未知 query 字段，标记只供本端审计区分
 *  「空闲对账探针」与「运行看门狗/打开探针」，互不干扰各自的停摆断言。
 *  【一旦武装恒心跳】每 15s 一跳，无对账目标（未登录/无活动会话/会话在跑）时
 *  零请求空转——换取「任何时刻桌面端发起新 run 都能被发现」的完备性；
 *  回调内任何分支都必须续武装，漏一条就会永久失聪。 */
const IDLE_PROBE_MS: number = 15000
let idleProbeTimer: number = 0

function armIdleProbe(): void {
	if (idleProbeTimer !== 0) return
	idleProbeTimer = setTimeout((): void => {
		idleProbeTimer = 0
		const id: string = activeConvId.value
		const conv: Conversation | null = id.length > 0 ? conversationOf(id) : null
		const deviceId: string = useDevices().activeDeviceId.value
		// 无对账目标：空转一跳（不发请求），续武装等下一个目标出现。
		// 【代次必须放在这一跳之后 · 2026-12 code review】空转跳若先推进代次，就会把
		// 正在飞的打开探针结果作废、却又不发自己的探针——那一轮没有任何人接运行态，
		// 用户看到的就是「打开会话后迟迟不显示运行中」。
		if (conv == null || !loaded.has(id) || isAttached(id)) {
			armIdleProbe()
			return
		}
		const epoch: number = nextProbeEpoch()
		runningProbeEpochs.set(id, epoch)
		request('GET', '/web/chat/replay', 'sessionId=' + encodeURIComponent(id) + '&rounds=1&meta=1&idleProbe=1&maxBytes=' + REPLAY_MAX_BYTES.toString(), '', rootOf(conv)).then((body: ApiBody): void => {
			armIdleProbe()
			// 同 probeRunningInner：只按代次/设备/会话存续判迟到，不按对象身份。
			const stale: boolean = runningProbeEpochs.get(id) !== epoch || conversationOf(id) == null || useDevices().activeDeviceId.value !== deviceId
			if (stale || isAttached(id)) return
			if (kernelOk(body)) {
				const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
				if (data.running === true) attachRemoteRun(id, data)
				else if (running.has(id)) unmarkRunning(id)
			}
		}, (): void => {
			// 探针失败不打扰：下一跳再试
			armIdleProbe()
		})
	}, IDLE_PROBE_MS)
}

/** 打开会话时探测后端权威挂起态（契约 §3.4 的 pendingQuestion 端点）。
 *
 *  【为什么必须有这一步】挂起卡唯一来源是 question 帧；帧只在挂起那一刻广播一次，
 *  历史 /messages 只给文本快照，replay 的帧窗口也可能已经翻过它。于是三种真实漏卡：
 *  ① 挂起时手机没开这个会话（帧广播给的是在线连接，不是存档订阅）；
 *  ② 手机断线重连后 replay 起点已过 question 帧；
 *  ③ 冷启动进会话，历史文本里根本没有这道题。
 *  桌面端同款兜底（app-history.js:3043-3047 的 probePendingQuestion）：
 *  回放与实时缓冲都排空后，问一次后端「现在到底有没有挂起的提问」，有就补建卡。
 *
 *  只处理 question：HITL 挂起不在该端点范围（内核 mod.rs:3907 明确 return null），
 *  审批卡靠 hitl 帧 + hitl_released 帧配对，没有权威探针可用。 */
function probePendingQuestion(id: string): void {
	if (pendingProbes.has(id)) return
	pendingProbes.add(id)
	const task = probePendingQuestionInner(id)
	pendingProbeTasks.set(id, task)
	const release = (): void => {
		if (pendingProbeTasks.get(id) !== task) return
		pendingProbeTasks.delete(id)
		pendingProbes.delete(id)
		if (probeResumeRequested.has(id) && !catchingUp.has(id) && conversationOf(id) != null) {
			probeResumeRequested.delete(id)
			pendingQuestionAfterCatchUp.delete(id)
			probePendingQuestion(id)
		}
	}
	void task.then(release, release)
}

async function probePendingQuestionInner(id: string): Promise<void> {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const epoch: number = nextProbeEpoch()
	pendingProbeEpochs.set(id, epoch)
	const deviceId: string = useDevices().activeDeviceId.value
	const runningDecision: Promise<void> | undefined = runningProbeTasks.get(id)
	try {
		const body: ApiBody = await request('GET', '/web/chat/pendingQuestion', 'sessionId=' + encodeURIComponent(id), '', rootOf(conv))
		// 请求并行，应用串到运行态决议/补帧之后；等待只在后台，不延长首屏骨架。
		if (runningDecision != null) await runningDecision
		const catchUp: Promise<boolean> | undefined = catchingUp.get(id)
		if (catchUp != null) {
			await catchUp
			if (pendingProbeEpochs.get(id) !== epoch) return
		}
		// 【迟到守卫只认代次/设备/会话存续】会话对象会被改名/置顶/列表刷新整体换新
		// （messages 原样保留），按对象或数组身份判过期会把权威挂起卡整个吞掉。
		if (pendingProbeEpochs.get(id) !== epoch || conversationOf(id) == null || useDevices().activeDeviceId.value !== deviceId) return
		if (!kernelOk(body)) return
		// 不按 running 短路：挂起期间 running 本来就可能为 true；探测开始后发生实时帧时
		// 由代次（advanceLocalRun/invalidatePendingProbe）作废，不写回快照。
		const current: Conversation | null = conversationOf(id)
		if (current == null) return
		const recovery: Promise<boolean> | undefined = catchingUp.get(id)
		if (recovery != null && !await recovery) return
		if (pendingProbeEpochs.get(id) !== epoch || conversationOf(id) == null || useDevices().activeDeviceId.value !== deviceId) return
		const data = body.data
		if (data == null || typeof data !== 'object') {
			// 权威 null：本地还挂着未提交的问答卡 = 僵尸卡（他端已答/挂起过期被清）。
			// 桌面端同款收口（app-message.js:4681-4734），否则手机永远显示一张点了必 409 的卡。
			closeZombieQuestions(current)
			return
		}
		const payload = data as ApiBody
		const actionId: string = fieldString(payload, 'actionId')
		/* 【契约 §3.4 冻结形态】内核 mod.rs chat_pending_question：data = {actionId, questions}
		 * ——questions 在【顶层】，没有 args 包裹（那是 question 【帧】的形态）。旧实现
		 * 照帧形态取 payload.args.questions 永远拿到空数组 → 走 closeZombieQuestions，
		 * 探针【从未】成功建过卡（用户报障排查时由 S26b 暴露）。顶层优先，兼容 args
		 * 包裹形态（中转若按帧透传）。 */
		const questions: AskQuestion[] = parseAskQuestions({ args: payload['args'] != null && typeof payload['args'] === 'object' ? payload['args'] as ApiBody : payload })
		if (questions.length === 0) {
			closeZombieQuestions(current)
			return
		}
		const msg: ChatMessage | null = lastAiMessage(current)
		if (msg == null) return
		// 【只查尾条，绝不 blockOf 全量】blockOf 会把历史轮里同 actionId 的【已闭环】卡
		// 也当成命中：要么误判「已有卡」漏建，要么 ensureBlock 复用旧卡把已答记录翻回待答。
		const key: string = 'notice:' + (actionId.length > 0 ? actionId : nextBlockId())
		const inTail: ChatBlock | undefined = msg.blocks.find((item: ChatBlock): boolean => item.id === key)
		if (inTail != null) return
		/* 【2026-11-28 问答卡压正文】question 帧漏收（挂起时手机没开会话 / 重连补帧已翻过它）
		 * 时，尾条已被回放收口：卡前正文若被提升成了 msg.text，探针把卡 push 到 blocks
		 * 末尾就会画成「卡 → 正文」（模板里 msg.text 恒在过程区之后）。与 promoteLastTextSegment
		 * 锚点判定同口径：有正文时把它还原成 text 段块留在过程区（卡在段之后 = 真实时序），
		 * 并清 msg.text；续跑若在卡后产出新正文，done 时照常提升。无正文（纯工具轮后直接
		 * 提问）不动。counts 文本段数同步 +1（chip 口径按 blocks 可见段计数）。 */
		const priorFinal: string = msg.text
		if (hasVisibleContent(priorFinal)) {
			const restored: ChatBlock = emptyBlock('text', t('chat.segment.answer'), 'edit')
			restored.id = 'text:' + nextBlockId()
			restored.body = priorFinal
			restored.preview = previewOf(priorFinal, false)
			restored.status = 'done'
			restored.process = true
			msg.blocks.push(restored)
			msg.text = ''
			msg.counts.texts = msg.blocks.filter((item: ChatBlock): boolean =>
				item.kind === 'text' && hasVisibleContent(item.body)).length
			/* 等待期间回答必须可见：补卡时尾条若已被普通 done 折成 Compact（卡前回答
			 * process=true 藏在折叠区、卡常驻 → 屏上只剩一张孤卡盖在「已完成」下），
			 * 与实时挂起路径（无最终正文 + 挂起 → compactTurn 不折叠）同口径：展开过程区，
			 * 清摘要（他端作答/本端作答后续跑 done 会重算）。 */
			if (msg.summary.length > 0) {
				msg.summary = ''
				msg.compactOpen = true
			}
		}
		const block: ChatBlock = ensureBlock(current, key, 'notice', t('chat.interact.askTitle'), 'help')
		block.process = false
		block.batchId = ''
		block.actionId = actionId
		block.status = 'warn'
		block.interact = 'question'
		block.questions = questions
		block.answers = emptyAskAnswers(questions.length)
		block.submitting = false
		block.submitError = ''
		block.resolvedText = ''
		block.resolvedItems = []
		const firstHeader: string = questions[0].header
		block.body = firstHeader
		block.preview = previewOf(firstHeader, false)
		msg.meta = t('chat.interact.pendingMeta')
	} catch (_) {
		// 探针失败不打扰用户：下一次进会话会重试
	} finally {
		// catch-up 使在途 pending 快照失效时，catch-up 的 release 会在本请求完成后重探。
	}
}

/** 权威挂起态为 null 时收掉本地僵尸问答卡（只动 question，HITL 不在探针范围）。
 *  正在提交中的卡不收：请求在途，结果马上回来，收了反而闪断。 */
function closeZombieQuestions(conv: Conversation): void {
	conv.messages.forEach((msg: ChatMessage): void => {
		msg.blocks.forEach((item: ChatBlock): void => {
			if (item.interact !== 'question' || item.status !== 'warn' || item.submitting) return
			item.interact = 'resolved'
			item.status = 'done'
			item.resolvedText = t('chat.interact.resolved')
			item.resolvedItems = []
		})
		if (msg.meta === t('chat.interact.pendingMeta') && pendingInteractBlock(conv, '') == null) msg.meta = ''
	})
}

/* ---------------- 文件变更快照（桌面 app-file-changes.js 契约对齐） ---------------- */

/** changeType → 行首徽标（桌面 KIND_BY_CHANGE_TYPE），未知一律按 M */
function changeKind(raw: string): string {
	const type: string = raw.toUpperCase()
	if (type === 'ADDED') return 'A'
	if (type === 'DELETED') return 'D'
	return 'M'
}

function statNumber(value: any | null): number {
	if (typeof value === 'number') return Math.max(0, Math.round(value as number))
	return 0
}

/** 解析 file_changes 帧的 args.files[] → 展示行。逐字段判型，坏帧降级为空数组不抛异常。
 *  纯函数（不依赖模块状态），verify-mobile-fixes 直接抽取执行。 */
function parseFileChanges(args: ApiBody): ChatFileChange[] {
	const raw = args['files']
	if (!Array.isArray(raw)) return []
	const rows = raw as ApiBody[]
	const out: ChatFileChange[] = []
	for (let i = 0; i < rows.length; i++) {
		const row: ApiBody = rows[i]
		const path: string = fieldString(row, 'path')
		if (path.length === 0) continue
		out.push({
			path: path,
			kind: changeKind(fieldString(row, 'changeType')),
			additions: statNumber(row['additions']),
			deletions: statNumber(row['deletions'])
		} as ChatFileChange)
	}
	return out
}

/** file_changes → 每 run 一张紧凑变更卡（「已编辑 N 个文件 +x -y」+ 文件行）。
 *  产品口径与桌面一致：files 为空的快照不落卡、不展示任何提示（possiblyIncomplete
 *  等警示字段一律不上界面）；同 runId 的后续 revision 整卡替换，绝不逐帧堆行。 */
function applyFileChanges(conv: Conversation, frame: LinkFrame): void {
	const changes: ChatFileChange[] = parseFileChanges(frameArgs(frame))
	const runId: string = fieldString(frame, 'runId')
	const key: string = 'changes:' + (runId.length > 0 ? runId : 'latest')
	const tail: ChatMessage | null = lastAiMessage(conv)
	// 迟到帧：done 之后到达时并回上一条已收口的 AI 消息（不新建空气泡）；
	// 无尾条且无文件（纯警示快照）直接忽略，不为空卡建占位
	if (changes.length === 0) {
		// 空 files 的后续 revision 意味着整轮撤销：已有卡也要移除
		if (tail != null) {
			const idx: number = tail.blocks.findIndex((item: ChatBlock): boolean => item.id === key)
			if (idx >= 0) tail.blocks.splice(idx, 1)
		}
		return
	}
	const msg: ChatMessage | null = ensureStreamingTail(conv)
	if (msg == null) return
	/* 【2026-11 用户报障「思考显示顺序都乱了，也没折叠」】file_changes 是 run 级
	   被动快照（PC onWebChunk 对它短路：不推进相位、不清 thinking、不收批次），
	   旧实现却在这里 msg.thinking=false + closeBatch —— 快照常在思考/工具【之间】
	   到达，每来一次就把运行批次拦腰切断：前半截提前收成「执行工具 N 次」，
	   后半截思考另开新盖子，视觉上就是「顺序乱 + 没折叠」。
	   被动快照不得动批次/正文段/思考相位边界，与 PC 同口径。 */
	let additions: number = 0
	let deletions: number = 0
	changes.forEach((row: ChatFileChange): void => {
		additions += row.additions
		deletions += row.deletions
	})
	const block: ChatBlock = ensureBlock(conv, key, 'notice',
		t('chat.changes.edited', { n: changes.length.toString() }), 'info')
	block.process = false
	block.status = 'done'
	// args 字段被 UI 用作卡片类型标记（fileChanges），不再放参数摘要
	block.args = 'fileChanges'
	/* 【⑳ 层级豁免】ensureBlock 会把新块挂到当前运行批次 batchId 下：卡片若留在
	   批次里，收起批次时被成员过滤连坐隐藏（变更记录整块消失）、展开时被 26px
	   缩进 + 引导线包进成员区（卡片不是过程证据，与 PC KEEP_VISIBLE 白名单同口径）。
	   清空归属 = 常驻行段（head=null 独立成段，不进滚动窗、不缩进）。 */
	block.batchId = ''
	block.batchCollapsed = false
	block.changes = changes
	block.preview = ''
	const parts: string[] = []
	if (additions > 0) parts.push('+' + additions.toString())
	if (deletions > 0) parts.push('-' + deletions.toString())
	block.body = parts.join(' ')
	sinkChangesBlocks(msg)
	/* 【终态兜底 · 2026-11 用户「任务都执行结束了竟然还显示正在执行中」】
	   file_changes 是 run 级收尾快照（真实帧序 trace → done → file_changes），
	   是比 done 更靠后的最后信号。done 之后仍可能有迟到的过程帧（background
	   agent_end / action_batch）经 ensureProcessBatch 重新开一个 loading 盖子，
	   此后没有任何帧再收口 → batchLabel 每秒刷「正在执行中 · Ns」。
	   但【绝不】无条件收批次：上轮已实证被动快照常在思考/工具之间到达，
	   那时切批次正是「顺序乱 + 没折叠」的真因。故只在本条 AI 消息【已终态】
	   且非回放/非运行时收敛残留 loading 盖子，与桌面 settleChangesCard 同口径。 */
	settleTerminalBatchHeads(conv, msg)
	/* 【2026-11-25 与桌面同源自愈】Rust forwarder 在 run 结束后仍推后台帧，
	   done 的 compactTurn 已把 counts/compactOpen 固化；迟到过程帧随后 push
	   进 blocks：折叠态虽会隐藏它们（process=true），摘要 chips 却永远停在
	   收口瞬间的旧计数 = PC「摘要 1 段思考 / 屏幕 4 段思考」的同款错位。
	   终态 + 非回放 + 非运行时，按 blocks 真实计数刷新 counts（幂等、常态零
	   写入），卡片一并钉底；绝不改 compactOpen，用户手动展开态原样保留。 */
	if (msg.status === 'done' || msg.status === 'stopped') {
		let tools: number = 0
		let reasons: number = 0
		let agents: number = 0
		let batches: number = 0
		msg.blocks.forEach((item: ChatBlock): void => {
			if (isChangesBlock(item)) return
			if (item.kind === 'batch') batches += 1
			else if (item.kind === 'tool') tools += 1
			else if (item.kind === 'thinking') reasons += 1
			else if (item.kind === 'agent') agents += 1
		})
		const c = msg.counts
		if (c.tools !== tools || c.reasons !== reasons || c.agents !== agents || c.batches !== batches) {
			msg.counts = { tools, reasons, agents, batches, texts: c.texts }
		}
		sinkChangesBlocks(msg)
	}
}

/** 终态残留批次盖子收敛（PC closeBatchFor + settleChangesCard 同口径）。
 *  只处理 status==='done'/'stopped' 且非回放/非运行的消息：把 status==='loading'
 *  的批次头定格为分类计数摘要、清计时起点、成员连坐收起。运行中/挂起/回放
 *  一律零写入，绝不拦腰切断活批次。 */
function settleTerminalBatchHeads(conv: Conversation, msg: ChatMessage): void {
	if (historyReplay.has(conv.id) || running.has(conv.id)) return
	if (msg.status !== 'done' && msg.status !== 'stopped') return
	settleLoadingHeadsOf(msg)
	const st: TurnState = turnStateOf(conv.id)
	if (st.batchOpen) { st.batchOpen = false; st.batchId = ''; st.batchStartedAt = 0 }
}

/** 无守卫的「单条消息内全部 loading 批次盖子」定格（closeBatch 同文案口径）：
 *  调用方自行保证该消息已终态/即将脱离 live（回放收口、更早轮前插、终态兜底扫描）。
 *  按盖子实体统计成员并连坐折叠，绝不触碰 TurnState（影子/历史消息与 live 状态隔离）。 */
function settleLoadingHeadsOf(msg: ChatMessage): void {
	msg.blocks.forEach((head: ChatBlock): void => {
		if (head.kind !== 'batch' || head.status !== 'loading') return
		let tools: number = 0
		let reasons: number = 0
		let members: number = 0
		msg.blocks.forEach((item: ChatBlock): void => {
			if (item.kind === 'batch' || item.batchId !== head.id) return
			members += 1
			if (item.kind === 'tool') tools += 1
			else if (item.kind === 'thinking') reasons += 1
		})
		const parts: string[] = []
		if (tools > 0) parts.push(t('chat.batch_done_count', { count: tools.toString() }))
		if (reasons > 0) parts.push(t('chat.batch_thinking_count', { count: reasons.toString() }))
		head.label = parts.length > 0 ? parts.join(' · ') : t('chat.batch_done')
		head.status = 'done'
		head.startedAt = 0
		head.batchCollapsed = true
		head.batchCount = members
		msg.blocks.forEach((item: ChatBlock): void => {
			if (item.id !== head.id && item.batchId === head.id && item.kind !== 'agent') item.batchCollapsed = true
		})
	})
	// 空壳「已处理」盖子（零成员）不进终态历史，同 closeBatch 口径
	pruneEmptyBatchHeads(msg)
}

/** 变更卡判定不能只靠 args 字符串标记：回放/兼容帧里 marker 若缺失，
 *  已有 changes[] 的块仍必须钉底渲染，否则用户看到产物卡整个消失。 */
function isChangesBlock(item: ChatBlock): boolean {
	return item.args === 'fileChanges' || item.changes.length > 0
}

/** 变更卡钉底（过程区数据层，PC insertBeforeActions 越过 fch-host 同口径）：
 *  file_changes 是 run 级被动快照，常在正文/思考帧【之间】到达；若留在到达时序位，
 *  后到的思考/正文全部排在卡片下方——用户报障「文件变更卡怎么跑到这里了，之前不是
 *  在正文最后嘛；思考显示顺序都乱了」。这里把全部变更卡搬到 blocks 末尾，保证
 *  过程区（segments）里不会夹卡污染批次分段/限高窗；【视觉钉底由模板层负责】：
 *  app-chat-bubble.uvue 的 changesBlocks 把卡渲染在最终正文 message.text 之后、
 *  meta 之前（模板里 showProcess 恒在正文前，只靠数组末尾不够 —— 上版改错层级
 *  正是「刚刚修改还是不对」的残留真因）。幂等：已在末尾时零移动；多卡保序。 */
function sinkChangesBlocks(msg: ChatMessage): void {
	/* 【2026-12-20 第二屏卡死真因之一】旧实现每次调用都先 new keep/cards 两个数组并把
	   整条消息全部块 push 一遍（sink 同时挂 consumeFrame 入口与 ensureBlock 建块漏斗，
	   每帧至少 1-2 次全量遍历 + 临时数组分配）。第二屏 25,928 帧 × 单条消息数千块
	   = 亿级 push / GC 压力。绝大多数帧消息里根本没有变更卡：先零分配扫出首张卡，
	   没有直接返回（有卡才走原搬迁逻辑，行为不变）。 */
	let firstCard: number = -1
	for (let i = 0; i < msg.blocks.length; i++) {
		if (isChangesBlock(msg.blocks[i])) { firstCard = i; break }
	}
	if (firstCard < 0) return
	const keep: ChatBlock[] = []
	const cards: ChatBlock[] = []
	msg.blocks.forEach((item: ChatBlock): void => {
		if (isChangesBlock(item)) cards.push(item)
		else keep.push(item)
	})
	if (cards.length === 0) return
	/* 【报错轮不越过错误块 · code review 补洞】PC fatal 轮不重排（classifyChildren
	 * 命中 .chunk-error → null），错误恒在最后。变更帧常在 error 之后迟到，若钉到
	 * blocks 末尾就排到错误下方 → 「错误 → 变更卡」与 PC 颠倒。报错轮把卡钉到
	 * 第一个 error 块【之前】（错误之后不可能再有真实过程，卡归错误前的过程区尾部）。 */
	if (hasFatalBlock(msg)) {
		// 零写入短路：卡已全部紧贴第一个 error 块之前且保序（避免每帧重建响应式数组）
		let cut: number = -1
		for (let i = 0; i < msg.blocks.length; i++) {
			if (msg.blocks[i].kind === 'error') { cut = i; break }
		}
		if (cut >= cards.length) {
			let inPlace: boolean = true
			for (let i = 0; i < cards.length; i++) {
				if (msg.blocks[cut - cards.length + i] !== cards[i]) { inPlace = false; break }
			}
			if (inPlace) return
		}
		const firstErr: number = keep.findIndex((item: ChatBlock): boolean => item.kind === 'error')
		// 只搬卡、不动其余块（多 error / 历史脏数据不被二次重排；PC fatal 轮口径 = 最小干预）
		msg.blocks = keep.slice(0, firstErr).concat(cards, keep.slice(firstErr))
		return
	}
	// 已全部在末尾且保序：零写入（避免每帧重建响应式数组触发无谓重渲染）
	let tailOk: boolean = true
	for (let i = 0; i < cards.length; i++) {
		if (msg.blocks[msg.blocks.length - cards.length + i] !== cards[i]) { tailOk = false; break }
	}
	if (tailOk) return
	msg.blocks = keep.concat(cards)
}

/* ---------------- 帧消费 ---------------- */

function lastAiMessage(conv: Conversation): ChatMessage | null {
	for (let i = conv.messages.length - 1; i >= 0; i--) {
		const msg: ChatMessage = conv.messages[i]
		if (msg.role === 'ai') return msg
	}
	return null
}

/** 追加流式占位（processing/thinking）；已有进行中的尾条则复用 */
function appendStreamingPlaceholder(conv: Conversation): void {
	const last: ChatMessage | null = lastAiMessage(conv)
	if (last != null && last.status === 'processing') return
	const aiMsg: ChatMessage = emptyChatMessage(nextMsgId(), 'ai', '', 'processing', true, false)
	conv.messages.push(aiMsg)
}

/** sessionId = 渲染目标（影子会话前插时为影子 id，游标/轮状态/回放标记按它隔离）；
 *  wireId = 设备端真实会话 id（附件 meta 请求 / steer 登记键等「对外身份」用它，
 *  内核按真实会话目录解析附件，传影子 id 会整批必败）。缺省与渲染目标一致。 */
function consumeFrame(sessionId: string, frame: LinkFrame, wireId?: string): void {
	const realId: string = wireId != null && wireId.length > 0 ? wireId : sessionId
	const conv: Conversation | null = conversationOf(sessionId)
	if (conv == null) return
	const cursor = cursorOf(sessionId)
	const seqRaw = frame.eventSeq
	const seq: number = typeof seqRaw === 'number' ? seqRaw as number : 0
	// eventSeq 去重（replay 与 live 重叠、多端广播重复）
	if (seq > 0 && seq <= cursor.lastSeq) return
	if (seq > 0) cursor.lastSeq = seq
	const kind = fieldString(frame, 'type')
	const isHistoryFrame: boolean = historyReplay.has(sessionId)
	if (!isHistoryFrame && (kind === 'user' || kind === 'user_input')) advanceLocalRun(sessionId)
	const runId = fieldString(frame, 'runId')
	if (runId.length > 0) cursor.runId = runId
	const state: TurnState = turnStateOf(sessionId)
	// 非 text 帧到达先落账在途正文（工具卡插入/收口/用户插话前正文必须完整可见，
	// 否则过程行挤进正文前面时最后 120ms 的 delta 还悬在缓冲里）
	if (kind !== 'text') flushTextBuf(sessionId)

	/* 【变更卡钉底 · 与 PC insertBeforeActions 越过 fch-host 同口径】变更卡已落位后，
	   任何后到的内容帧都可能把新块 push 到卡片之后（blocks 是时序数组）。在帧消费入口
	   统一收敛一次：卡片恒在过程区末尾，后到思考/工具/正文不再被卡片压头。
	   幂等且常态零写入（sinkChangesBlocks 自带已在末尾短路），每帧开销 O(blocks)。 */
	{
		const sinkTail: ChatMessage | null = lastAiMessage(conv)
		if (sinkTail != null) sinkChangesBlocks(sinkTail!)
	}
	
	// 桌面 clearRetryChunk：任何真实内容帧到达都清掉临时 retry 提示（retry 分支自身除外）
	if (kind !== 'retry' && kind !== 'done' && kind !== 'error') {
		const tail: ChatMessage | null = lastAiMessage(conv)
		if (tail != null && tail.status === 'processing') clearRetryBlocks(tail)
	}

	// 手动停止后设备端仍可能吐出少量在途帧：不再复活占位（done/error 只做收口清理）
	// 【code review 补洞 · 报错后迟到变更卡丢失】error 收口同样把尾条置 stopped，而
	// file_changes 是 run 级被动快照、常在 error 之后才到（且是整轮变更证据的【唯一】
	// 来源）——若被本守卫当作「在途帧」丢弃，报错轮的变更卡整张消失（PC 不丢）。
	// applyFileChanges 对终态尾条并回不新建占位，放行安全。
	if (kind !== 'file_changes' && !running.has(sessionId) && !historyReplay.has(sessionId) && kind !== 'done' && kind !== 'error') {
		const tail: ChatMessage | null = lastAiMessage(conv)
		if (tail != null && tail.status === 'stopped') return
	}

	if (kind === 'user' || kind === 'user_input') {
		const text: string = fieldString(frame, 'text')
		// 【不能先丢空文本】纯附件消息（PC 端发图不带字）内核 user 帧 text 为空串，
		// 附件在 imagePaths/filePaths 里。先 return 会把整帧吞掉：手机上既看不到这条
		// 提问、本端 echo 登记也不销账（残留登记会误吞下一条他端消息）。
		// 空文本时用附件占位文案渲染（与桌面 streaming.describe_images/process_files 同口径）。
		const imgPaths = frame['imagePaths']
		const filePaths = frame['filePaths']
		const imgCount: number = Array.isArray(imgPaths) ? (imgPaths as string[]).length : 0
		const fileCount: number = Array.isArray(filePaths) ? (filePaths as string[]).length : 0
		const displayText: string = text.length > 0 ? text
			: (imgCount > 0 ? t('chat.attachmentImages', { n: imgCount.toString() })
				: (fileCount > 0 ? t('chat.attachmentFiles', { n: fileCount.toString() }) : ''))
		if (displayText.length === 0) return
		// 插画/图片附件还原（PC renderUserAttachmentPaths 同款）：user 帧只带 session 内
		// 相对路径，历史回放必须经 /web/chat/attachment/meta 换回 dataUrl 才能看到图——
		// 旧实现只有「[图片N]」占位文案，纯图片消息（如生成插画）在移动端永远看不到图。
		// 异步升级不阻塞回放时序；成功后 imageUrls 填充触发响应式重渲染。
		const attachImgPaths: string[] = Array.isArray(imgPaths) ? (imgPaths as string[]).filter((p: any): boolean => typeof p === 'string') : []
		// 【身份去重 · 优先于文本去重】内核会把 user 帧广播给该设备的所有客户端
		// （否则从手机发出的提问在 PC 端完全不可见：只看到回答、看不到问题）。
		// 本端发送时带了 clientMessageId，回显帧带回同一个 id 即证明是自己发的，
		// 本地那行已经乐观插好了 → 直接跳过，不再按文本猜。
		// 旧实现只能靠「尾部同文」猜，用户连发两条相同消息时会把第二条真丢。
		const ownMsgId: string | undefined = pendingClientMsgId.get(sessionId)
		const echoMsgId: string = fieldString(frame, 'clientMessageId')
		if (!historyReplay.has(sessionId) && ownMsgId != null && echoMsgId.length > 0 && echoMsgId === ownMsgId) {
			// 内核可能改写了文本（[附件:xxx] 前缀 / Loop 前缀）：把最终文本覆盖回本地那行。
			// 覆盖目标优先按「本端登记的原文」定位：直接取最后一条 user 行会在
			// 「本端发送在途期间他端又插了一条消息」时改错行（他端消息被改成本端文本）。
			// 注意先取登记再销账（旧实现先 delete 再读，永远拿到 undefined）。
			const sentText: string | undefined = pendingUserEcho.get(sessionId)
			pendingClientMsgId.delete(sessionId)
			pendingUserEcho.delete(sessionId)
			for (let i = conv.messages.length - 1; i >= 0; i--) {
				const row: ChatMessage = conv.messages[i]
				if (row.role !== 'user') continue
				if (sentText != null && row.text !== sentText) continue
				row.text = displayText
				if (attachImgPaths.length > 0) {
					row.imagePaths = attachImgPaths.slice()
					if (row.imageUrls.length === 0) upgradeUserAttachments(realId, rootOf(conv), row, attachImgPaths)
				}
				break
			}
			return
		}
		// 【去重口径】只对「本端刚发出的那条」去重，且【仅限实时流】，不再对整段历史 some() 匹配。
		// 旧实现按全文匹配 conv.messages：同一会话里用户两次发「继续」、或历史里本就重复的命令，
		// 第二条会被当成重复帧直接丢弃 → 该轮用户行缺失、后续 AI 行前移，
		// 整段历史错位（「消息加载错乱」的第一个真因）。
		// 回放期必须完全跳过它：replay(afterSeq=0) 会重新吐出历史 user 帧，
		// 其中很可能就有和 echo 同文的旧消息，跳过就会丢行。
		// 【文本兜底仅限无 id 帧】帧带 clientMessageId 且 ≠ 本端登记 id 时必是他端消息
		// （桌面/Loop 插话），必须渲染——旧实现只要有登记就把第一条 user 帧当自己的
		// 回显销账，他端消息被吞 + 本地行被改写（P0）。无 id 的旧内核帧才走文本兜底。
		// 【竞态守卫 · codereview 2026-12-14】文本兜底要求 echo 与帧文本【可消歧】：
		// 他端作答/审批后内核 spawn_resume 续跑（同 runId），旧设备端把续跑 user 帧的
		// text 改写成本端提问原文 + 不带 clientMessageId 时，本端 submitInteract 的
		// 登记还挂在 pendingUserEcho（要等本端发送的 echo 帧才销账）→ 续跑帧被当本端
		// echo 误吞，本地行文本被「作答前原文」覆写，用户看到提问被回滚。
		// ① 帧带 clientMessageId 且 ≠ 本端登记 id → 必是他端消息，走下方正常插入；
		// ② 无 id 旧内核帧且文本与登记精确相等 → 才是本端 echo 回显（登记存的就是
		//    wire 文本，正常必相等），覆盖销账；
		// ③ 无 id 但文本不等 → 无法证明是本端 echo（他端改写/续跑改写），不吞不改，
		//    按他端消息正常插入。
		const echo: string | undefined = pendingUserEcho.get(sessionId)
		if (!historyReplay.has(sessionId) && echoMsgId.length === 0 && echo != null && echo === displayText) {
			invalidateRunningProbe(sessionId)
			invalidatePendingProbe(sessionId)
			// 【不能要求全文相等】sendMessage 已把本地 user 行插入列表，内核回显的 text
			// 却可能被改写（附件 [附件:xxx] 前缀 / Loop 的 loopFilePrefix / 插话合成）。
			// 旧实现用 echo === text 精确比对：一旦前缀存在就判为「不是本端 echo」，
			// 走下面分支再插一行 → 同一句话出现两条用户气泡。
			// 本端有待回显登记时，第一条 user 帧必定属于这次发送：把内核最终文本覆盖回
			// 本地那行（保留在列表中的原位置），然后直接返回，绝不插入第二条。
			pendingUserEcho.delete(sessionId)
			for (let i = conv.messages.length - 1; i >= 0; i--) {
				const row: ChatMessage = conv.messages[i]
				if (row.role !== 'user') continue
				if (row.text === echo) {
					row.text = displayText
					// 本端附件在乐观行已内联 dataUrl；无图占位（上传失败/旧内核）按帧路径补拉
					if (row.imageUrls.length === 0 && attachImgPaths.length > 0) {
						upgradeUserAttachments(realId, rootOf(conv), row, attachImgPaths)
					}
				}
				break
			}
			return
		}
		// 【远端新轮自接管 · 2026-11-27 用户报障「移动端先进已完成任务、桌面端再发消息，
		//   移动端不显示运行中消息」帧级防线】live 路径收到 user 帧而本会话不在 running：
		// 桌面/他端刚在本会话发起了新 run（移动端停留在上一轮已终态上）。上一轮 done
		// 收口后帧处理器被有意保留（迟到帧并回依赖它），这条 user 帧就是新轮第一信号：
		// 立即置运行态（停止按钮/看门狗/计时起点都依赖它）并清终态闸门。
		// 【不走 attachRemoteRun】处理器已在；catchUpFrames 与 live 帧的游标推进会互抢，
		// 缺帧由看门狗周期补拉兜底。回放路径有自己的切轮逻辑，绝不进入本分支。
		if (!running.has(sessionId) && !historyReplay.has(sessionId)) {
			markRunning(sessionId, true)
			const c: StreamCursor = cursorOf(sessionId)
			c.startedAt = Date.now()
			// 【runId 空值守卫】内核 user_input_frame（mod.rs:2252-2265）不带 runId 字段：
			// 无守卫会把上一轮的 runId 覆写成空串。空串 interrupt 虽仍能停当前 run
			//（内核 expected 为空时跳过 turn_changed 校验），但看门狗补帧回来前
			//「停止→内核判停」依赖的是权威 runId，保持旧值更安全（与 2066 行同口径）。
			const frameRunId: string = fieldString(frame, 'runId')
			if (frameRunId.length > 0) c.runId = frameRunId
			armRunWatchdog(sessionId)
		}
		// 【相邻同文去重】只在「紧邻上一条就是同文 user 行」时合并。
		// user 与 user_input 是两条互斥路径（doOnChatInput→ofUser / Loop 准备→ofUserInput），
		// 不会在同一轮各发一条；这里防的是内核把同一次输入重复落到 stream 文件。
		const tailMsg: ChatMessage | undefined = conv.messages.length > 0 ? conv.messages[conv.messages.length - 1] : undefined
		if (tailMsg != null && tailMsg.role === 'user' && tailMsg.text === displayText) return
		// 【新轮边界 · 终态闸门清零】user 帧在两条路径都是新一轮起点：回放路径下面
		// resetTurnState 会清；实时路径（他端/Loop 新发起的 run 经 live 帧到达）没有
		// reset——不清 runSettled 会让新 run 的过程帧被上一轮的终态闸门全丢。
		// 运行中插话（steer）时标记本就是 false，清零无副作用。
		turnStateOf(sessionId).runSettled = false
		// 历史回放：user 帧是一轮边界，先收口上一轮 AI 尾条，再重置轨迹状态
		if (historyReplay.has(sessionId)) {
			// 【顺序修正】回放若从「运行中段的助手帧」开始（流文件被截断、steer/后台续跑），
			// 首个 user 帧之前已建了空 AI 占位；直接 push 会让 user 落在 AI 之后 → 轮次颠倒。
			// 空尾条（无正文无块）在这里丢弃，由下面按需重建到 user 之后。
			const tail: ChatMessage | undefined = conv.messages.length > 0 ? conv.messages[conv.messages.length - 1] : undefined
			if (tail != null && tail.role === 'ai' && tail.text.length === 0 && tail.blocks.length === 0) {
				conv.messages.pop()
			} else {
				// 回放切轮：0 = 历史无真实耗时，不伪造「已完成 1s」
				finishProcessingTail(conv, 0)
			}
			resetTurnState(sessionId)
		}
		const userMsg: ChatMessage = emptyChatMessage(nextMsgId(), 'user', displayText, 'done', false, false)
		userMsg.imagePaths = attachImgPaths.slice()
		// 【顺序修正 · 实时流】sendMessage 已在尾部建了 processing 的 AI 占位。
		// 若这条 user 帧不是本端 echo（他端发起 / Loop 定时任务 / 带附件前缀改写文本），
		// 直接 push 会把用户行放到【本轮 AI 占位之后】→ 同一轮里 AI 在上、用户在下，
		// 整段对话看起来「堆叠错乱」。占位仍为空时把用户行插到它前面，保持 user→AI 顺序。
		if (!historyReplay.has(sessionId)) {
			const tail: ChatMessage | undefined = conv.messages.length > 0 ? conv.messages[conv.messages.length - 1] : undefined
			if (tail != null && tail.role === 'ai' && tail.status === 'processing'
				&& tail.text.length === 0 && tail.blocks.length === 0) {
				conv.messages.splice(conv.messages.length - 1, 0, userMsg)
				conv.updatedAt = Date.now()
				return
			}
			/* 【远端新轮占位 · 2026-12-14 S18 回归修复】实时流 + 不在运行态（上方
			 * markRunning 之前）且尾条已终态 = 他端在本会话新开了 run：user 行入列后
			 * 必须立即补 AI 流式占位，否则本轮后续 text/过程帧经 ensureStreamingTail
			 * 找不到 processing 尾条、全部并回【上一轮已收口消息】——新轮内容写进
			 * 旧气泡、新轮尾条恒为 done（sim S18 实测形态）。回放路径走下方统一补占位。 */
			const tailLive: ChatMessage | undefined = conv.messages.length > 0 ? conv.messages[conv.messages.length - 1] : undefined
			const needPlaceholder: boolean = tailLive == null || tailLive.role !== 'ai'
				|| tailLive.status !== 'processing'
			conv.messages.push(userMsg)
			if (attachImgPaths.length > 0) upgradeUserAttachments(realId, rootOf(conv), userMsg, attachImgPaths)
			if (needPlaceholder) appendStreamingPlaceholder(conv)
			conv.updatedAt = Date.now()
			return
		}
		conv.messages.push(userMsg)
		// 附件缩略图升级（回放/他端消息两条路径的公共落点；本端 echo 已在本地行持有）
		if (attachImgPaths.length > 0) {
			upgradeUserAttachments(realId, rootOf(conv), userMsg, attachImgPaths)
		}
		// 实时发送时 sendMessage 已建 AI 占位；只有历史回放需要按 user 帧切轮补占位
		if (historyReplay.has(sessionId)) appendStreamingPlaceholder(conv)
		return
	}

	// 过程块到来前先建运行批次盖子；正文/轮结束是批次边界（桌面 GourdTurnBatch 同款）
	const processKind: boolean = kind === 'reason' || kind === 'action_draft' || kind === 'action_start' || kind === 'action_args' || kind === 'action_batch' || kind === 'action_end' || kind === 'agent_start' || kind === 'agent_progress' || kind === 'agent_end'
	/* 【终态闸门 · 2026-11-26 用户「任务都执行完毕了还有计时」真因】本轮已收口后
	   到达的过程帧一律丢弃：旧实现会让它们经 ensureProcessBatch 在已终态消息上
	   重开 loading 盖子（实时流：forwarder 后台帧；回放：done 之后的迟到过程帧），
	   无人再收口 → 盖子每秒刷「正在执行中 · Ns」。桌面同口径（finishStream 后
	   phase=PHASE_DONE，迟到帧不再开新批）。回放期同样适用：replay 的 done 分支
	   已 closeBatch，其后迟到过程帧开的新盖子在 finishProcessingTail 只收 state
	   不收 head，同样残留计时盖子。变更卡/trace/context_size 等非过程帧不受影响。 */
	if (processKind && state.runSettled) return
	/* 【bg_polling · 被动帧】await_tasks / bash_output 的等待起止：与 agent_progress 同属
	   processKind 被动语义，但【不得】开新盖子 / 不得触发滚动（下方 ensureProcessBatch 与
	   closeTextSegment 都绕过）：它只翻转尾条的 bgPolling 标记，驱动发送后温馨提示行
	   切换「正在读取任务输出」/ 复原常规轮换。waiting:false 成对到达（内核每条退出路径
	   都发），轮收口时 finishProcessingTail 兜底清标记。 */
	if (kind === 'bg_polling') {
		const args: ApiBody = frameArgs(frame)
		const waitingRaw = args['waiting']
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.bgPolling = waitingRaw === true
		return
	}
	if (processKind) {
		// 【轮询工具不开盖子】await_tasks / bash_output 骨架期已跳过建卡，再开盖会留零成员 loading 壳
		if (!isPollingFrame(kind, frame)) ensureProcessBatch(conv, t('chat.turn.running'))
		closeTextSegment(conv)
	}

	/* 【bg_running · 后台 bash 任务开跑】面板行 key = bgKey + 命令原文（配对 bg_done 用）。
	   不是 processKind：不进批次、不开盖子、不收正文段——面板自身是时序锚点块。
	   内核 status 恒 'running'（transient，回放不出现）。 */
	if (kind === 'bg_running') {
		const args: ApiBody = frameArgs(frame)
		const bgKey: string = fieldString(args, 'bgKey')
		if (bgKey.length === 0) return
		const command: string = fieldString(frame, 'text').length > 0 ? fieldString(frame, 'text') : fieldString(args, 'command')
		ensureBgTask(conv, {
			key: bgKey, name: t('chat.bg_task_bash'), desc: command, status: 'loading',
			startedAt: Date.now(), endedAt: 0, killing: false, killed: false,
			invocationId: '', actionId: fieldString(frame, 'actionId'), killKey: bgKey
		} as BgTaskRow)
		return
	}

	/* 【bg_done · 后台 bash 命令真正退出】（codereview P1-1）按 args.bgKey 收口面板行：
	   exitCode=0 → done；≠0 → reject。这是 bash 行【唯一】的收口信号——紧跟 bg_running 的
	   action_end(toolName=bash) 只是工具调用返回，不代表命令结束。不是 processKind：不建卡。 */
	if (kind === 'bg_done') {
		const args: ApiBody = frameArgs(frame)
		const exitRaw = args['exitCode']
		const exitCode: number = typeof exitRaw === 'number' ? exitRaw as number : (parseInt(fieldString(args, 'exitCode'), 10) || 0)
		settleBgDone(conv, fieldString(args, 'bgKey'), exitCode)
		return
	}

	if (kind === 'text') {
		// 子代理正文与主正文同为 text 帧，靠 args.agentName/invocationId 区分归属。
		// 归属必须命中已存在的活跃子智能体卡（桌面 resolveAgentState 同款），
		// 否则一律按主正文处理，避免 Java agentDesc 命名差异把正文漏进主气泡。
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		const delta: string = fieldString(frame, 'text')
		const agentKey: string = agentOwnerKey(conv, frame)
		if (agentKey.length > 0) {
			const name: string = agentNameOf(frame)
			const desc: string = agentArgDesc(frame)
			const card: ChatBlock | null = blockOf(conv, agentKey)
			if (card != null) {
				card.body += delta
				card.preview = previewOf(card.body, false)
				card.status = 'loading'
				if (desc.length > 0 && card.args.length === 0) card.args = desc
			} else {
				appendOwnedText(conv, 'agent', t('chat.segment.agent', { name: name.length > 0 ? name : t('chat.segment.agentFallback') }), 'user', delta, agentKey)
			}
			// 子代理正文到达同样要收口其所在批次（桌面 appendAgentBodyContent 同款）
			settleThinking(conv)
		state.reasonKey = ''
			return
		}
		/* 【纯空白正文不是批次边界 · 2026-12-16 用户报障「用 responses 接口，一轮被拆成
		   『执行工具 6 次 · 思考 1 次 / 5 次 · 思考 1 次 / 2 次 · 思考 1 次 / …』一串碎折叠组」】
		   真实落盘帧实证：Responses 网关在每个推理回合开头会下发内容恰为空白字符的
		   output_text.delta（`text` 帧 text=" "，成对出现）。旧实现把【任何】text 帧都当
		   正文边界调 closeBatch，于是每个空白帧都把运行中批次收口、其后的工具/思考另开
		   新盖子 —— 一轮里没有任何可见正文，却被切成 N 个折叠组。
		   判据与桌面 appendBodyContentCore 同口径：**本帧** delta 去掉首尾空白后非空才算
		   边界；纯空白帧【只】不收口批次（closeBatch），后续过程行继续归入当前批。
		   逐 token 流式到达时首帧恰为空白、后续帧补上真正文，仍在真正文那一帧正常收口。
		   【为何按本帧而非累计】累计判定（段 body + pending）有真实隐患：正文段 body 只在
		   closeTextSegment 时收口，于是「真正文 → 工具开新批 → 空白帧」形态下残留的旧正文
		   会误判为边界，把刚开的新批次提前收口（碎组换一种方式复活）。本帧判定无此耦合。
		   【settleThinking 刻意保留】与桌面 case 'text' 的 finishThinkingBlock 同构：
		   桌面端空白帧照常收敛思考块、只门控 closeBatch。移动端 done 路径【不】补调
		   settleThinking，若这里一并门控，「思考 → 空白帧 → done」形态的思考块会永远停在
		   loading 计时态（新回归）。空白 delta 仍照常记入正文段（appendFinalText），
		   保持 textKey 连续与时序分段口径。 */
		if (hasVisibleContent(delta)) closeBatch(conv, false)
		settleThinking(conv)
		state.reasonKey = ''
		appendFinalText(conv, msg, state, delta)
		conv.updatedAt = Date.now()
		return
	}

	if (kind === 'text_replace') {
// 【2026-12-08 根治「总结输出两遍」】complete_task 收尾帧：整段替换本轮已渲染的收尾
// 正文，而不是在它后面再追加一份（内核已改发本帧；桌面端 replaceLastTextSegment 同款）。
// 命中 → 就地替换（位置不变，只剩一份）；未命中（模型没流式正文就提交）→ 退回追加。
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		const text: string = fieldString(frame, 'text')
		if (text.length === 0) return
		closeBatch(conv, false)
		settleThinking(conv)
		state.reasonKey = ''
		if (!replaceFinalText(conv, msg, state, text)) {
			appendFinalText(conv, msg, state, text)
		}
		conv.updatedAt = Date.now()
		return
	}

	if (kind === 'reason_start') {
		// 桌面端不建 DOM：只把相位切到 thinking，后续 reason 帧才建 .thinking-block
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg != null) msg.thinking = true
		state.reasonKey = nextBlockId()
		state.reasonOwner = ''
		return
	}

	if (kind === 'reason') {
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		if (state.reasonKey.length === 0) state.reasonKey = nextBlockId()
		const agentKey: string = agentOwnerKey(conv, frame)
		const owner: string = agentKey.length > 0 ? agentKey + '/reason:' + state.reasonKey : 'reason:' + state.reasonKey
		appendOwnedText(conv, 'thinking', t('chat.segment.thinking'), 'sleep', fieldString(frame, 'text'), owner)
		// 思考行起始时刻：收口时算「已思考 (Ns)」耗时（PC thinking-current-timer 同口径）
		const tb: ChatBlock | null = blockOf(conv, owner)
		if (tb != null && tb.startedAt === 0) tb.startedAt = Date.now()
		return
	}

	if (kind === 'action_batch') {
		// 批次声明帧只报 batchId/batchSize/成员清单，【没有】toolName/actionId。
		// 桌面 applyActionBatchChunk 只把已存在的成员骨架卡收编进容器、绝不建卡；
		// 早期实现按 actionId 兜底建卡 → 每个批次帧多出一张「工具 正在执行…」空卡，
		// 一轮多批次就是整列堆叠（用户报障「有的显示会被堆叠」的真因）。
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		settleThinking(conv)
		state.reasonKey = ''
		const within: number = typeof frame['batchSize'] === 'number' ? frame['batchSize'] as number : 0
		if (within > 0) {
			// 只更新运行批次盖子的成员数，不新建任何行
			const head: ChatBlock | undefined = msg.blocks.find((item: ChatBlock): boolean => item.id === state.batchId)
			if (head != null) head.batchCount = within
		}
		return
	}

	if (kind === 'action_draft' || kind === 'action_start' || kind === 'action_args') {
		// 【轮询工具不建卡】await_tasks / bash_output 的等待由 bg_polling 驱动提示行，
		// 工具块渲染处跳过（骨架期即短路，否则 action_start 会先建一张空卡）。
		if (isPollingTool(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle'))) return
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		settleThinking(conv)
		state.reasonKey = ''
		const actionId: string = fieldString(frame, 'actionId')
		const tool: string = fieldString(frame, 'toolTitle').length > 0 ? fieldString(frame, 'toolTitle') : fieldString(frame, 'toolName')
		// 骨架卡归一：优先按 actionId 幂等复用；无 actionId 时沿用本轮「当前骨架卡」，
		// 让 action_draft → action_args*（无 id）→ action_start 全程只占一行。
		let key: string = ''
		if (actionId.length > 0) key = 'tool:' + actionId
		else if (kind === 'action_args' && state.pendingToolKey.length > 0) key = state.pendingToolKey
		else key = 'tool:' + nextBlockId()
		const block: ChatBlock = ensureBlock(conv, key, 'tool', tool.length > 0 ? resolveToolLabel(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle')) : t('chat.segment.toolFallback'), 'set')
		if (actionId.length > 0) block.actionId = actionId
		block.bareTool = bareToolName(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle'))
		if (tool.length > 0) block.label = resolveToolLabel(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle'))
		const fargs: ApiBody = frameArgs(frame)
		block.fileName = fileNameOf(fargs)
		const ds: string[] = diffStatOf(fargs)
		block.diffAdd = ds[0]
		block.diffDel = ds[1]
		// 【展开明细对齐 PC】存完整原始入参（args 是预览截断 160，不能给 diff/命令渲染用）：
		// edit 的 old_str/new_str/diff、bash 的 command、todo 的 todos 原文。
		// action_args 分片期字段可能不完整，后续帧到达时覆盖更新（末帧即全量）。
		const rawDiff: string = typeof fargs['diff'] === 'string' ? fargs['diff'] as string : ''
		const rawOld: string = typeof fargs['old_str'] === 'string' ? fargs['old_str'] as string : ''
		const rawNew: string = typeof fargs['new_str'] === 'string' ? fargs['new_str'] as string : ''
		const rawCmd: string = typeof fargs['command'] === 'string' ? fargs['command'] as string : ''
		const rawTodos: string = typeof fargs['todos'] === 'string' ? fargs['todos'] as string : ''
		if (rawDiff.length > 0) block.diffRaw = rawDiff.substring(0, 4000)
		if (rawOld.length > 0) block.oldRaw = rawOld.substring(0, 4000)
		if (rawNew.length > 0) block.newRaw = rawNew.substring(0, 4000)
		if (rawCmd.length > 0) block.commandRaw = rawCmd.substring(0, 2000)
		if (rawTodos.length > 0) block.todosRaw = rawTodos.substring(0, 4000)
		const argsText: string = summarizeArgs(frame)
		if (argsText.length > 0) {
			block.args = argsText
			// 有真实参数时清空占位预览：桌面行内只显示 args，不再叠一句「正在执行…」
			block.preview = ''
		} else {
			const bytes: string = fieldString(frame, 'argsBytes')
			// PC 骨架期只有参数进度（B/KB/MB 人类可读），无「正在执行 {name}」占位文案
			if (bytes.length > 0) block.preview = t('chat.segment.argsBytes', { n: formatBytes(parseInt(bytes)) })
			else block.preview = ''
		}
		block.status = 'loading'
		state.pendingToolKey = key
		if (actionId.length > 0 && !state.toolStarts.has(actionId)) state.toolStarts.set(actionId, Date.now())
		msg.meta = ''
		return
	}

	if (kind === 'action_end') {
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		const endToolName: string = fieldString(frame, 'toolName')
		const endToolTitle: string = fieldString(frame, 'toolTitle')
		const endActionId: string = fieldString(frame, 'actionId')
		// 【后台 bash 行不在此收口】（codereview P1-1）action_end(toolName=bash) 紧跟 bg_running
		// 就到，代表的是「bash 工具调用返回」（Background task started…），不是后台命令跑完。
		// 面板行只认 bg_done（上方分支）；这里的工具卡本身照常渲染。
		// 【轮询工具不建卡】与骨架期同口径：action_end 单独到达（无 draft）也不得新建行。
		if (isPollingTool(endToolName, endToolTitle)) {
			settleThinking(conv)
			state.reasonKey = ''
			return
		}
		settleThinking(conv)
		state.reasonKey = ''
		const actionId: string = endActionId
		const tool: string = endToolTitle.length > 0 ? endToolTitle : endToolName
		// 配对顺序与 draft/args 一致：actionId > 本轮当前骨架卡 > 新建
		let key: string = ''
		if (actionId.length > 0) key = 'tool:' + actionId
		else if (state.pendingToolKey.length > 0 && blockOf(conv, state.pendingToolKey) != null) key = state.pendingToolKey
		else key = 'tool:' + nextBlockId()
		const existed: ChatBlock | null = blockOf(conv, key)
		const block: ChatBlock = ensureBlock(conv, key, 'tool', tool.length > 0 ? resolveToolLabel(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle')) : t('chat.segment.toolFallback'), 'set')
		const result: string = fieldString(frame, 'text')
		if (actionId.length > 0) block.actionId = actionId
		block.bareTool = bareToolName(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle'))
		if (tool.length > 0) block.label = resolveToolLabel(fieldString(frame, 'toolName'), fieldString(frame, 'toolTitle'))
		const eargs: ApiBody = frameArgs(frame)
		if (fileNameOf(eargs).length > 0) block.fileName = fileNameOf(eargs)
		const eds: string[] = diffStatOf(eargs)
		if (eds[0].length > 0) block.diffAdd = eds[0]
		if (eds[1].length > 0) block.diffDel = eds[1]
		// action_end 帧也带 args（Java 侧 ToolResult 含入参）：补齐/覆盖原始入参，
		// 防 action_args 分片丢失时 diff/命令渲染缺参（与 action_draft 分支同口径）
		const endDiff: string = typeof eargs['diff'] === 'string' ? eargs['diff'] as string : ''
		const endOld: string = typeof eargs['old_str'] === 'string' ? eargs['old_str'] as string : ''
		const endNew: string = typeof eargs['new_str'] === 'string' ? eargs['new_str'] as string : ''
		const endCmd: string = typeof eargs['command'] === 'string' ? eargs['command'] as string : ''
		const endTodos: string = typeof eargs['todos'] === 'string' ? eargs['todos'] as string : ''
		if (endDiff.length > 0) block.diffRaw = endDiff.substring(0, 4000)
		if (endOld.length > 0) block.oldRaw = endOld.substring(0, 4000)
		if (endNew.length > 0) block.newRaw = endNew.substring(0, 4000)
		if (endCmd.length > 0) block.commandRaw = endCmd.substring(0, 2000)
		if (endTodos.length > 0) block.todosRaw = endTodos.substring(0, 4000)
		block.body = result.length > 0 ? result : block.body
		block.preview = result.length > 0 ? previewOf(result, false) : block.preview
		block.status = statusOf(frame)
		block.failed = block.status === 'reject'
		const started: number | undefined = actionId.length > 0 ? state.toolStarts.get(actionId) : undefined
		const durationRaw = frame['durationMs']
		const durationMs: number = typeof durationRaw === 'number' ? durationRaw as number : -1
		block.duration = durationMs >= 0
			? (durationMs >= 1000 ? (Math.round(durationMs / 100) / 10).toString() + 's' : Math.round(durationMs).toString() + 'ms')
			: durationLabel(started != null ? started : Date.now(), '')
		// 收口后清空当前骨架指针：同一轮的下一次工具调用必须另起一行
		if (state.pendingToolKey === key) state.pendingToolKey = ''
		msg.meta = ''
		return
	}

	if (kind === 'agent_start' || kind === 'agent_progress' || kind === 'agent_end') {
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		settleThinking(conv)
		state.reasonKey = ''
		const agentKey: string = agentKeyOf(frame)
		const name: string = agentNameOf(frame)
		const desc: string = fieldString(frame, 'text').length > 0 ? fieldString(frame, 'text') : agentArgDesc(frame)
		const key: string = agentKey.length > 0 ? agentKey : 'agent:' + nextBlockId()
		if (agentKey.length > 0 && name.length > 0) state.agentKeys.set(agentKey, name)
		const block: ChatBlock = ensureBlock(conv, key, 'agent', t('chat.segment.agent', { name: name.length > 0 ? name : t('chat.segment.agentFallback') }), 'set')
		// 子智能体卡在轮结束后【不随 Compact 隐藏】：桌面 appendAgentBadge 把徽章直接挂到气泡上，
		// 不在 [data-turn-process] 容器里，所以折叠过程轨迹时它仍然常驻。
		// 旧实现沿用 process=true → 一轮结束就整块消失，用户看到的就是「智能体消息没展示」。
		block.process = false
		block.agentName = name.length > 0 ? name : (state.agentKeys.get(key) ?? '')
		block.args = desc.length > 0 ? desc : block.args
		/* 【后台子代理进面板】args.background=true 的 task/multitask 调用：agent_start 时
		   面板追加一行（key = invocationId，配对 agent_end），agent_end(args.background) 收口。
		   终止键 killKey = args.bgKey（内核 agent_start_with_key 带出的 bg_gate 注册键 task-<id>，
		   与 /web/chat/bg/kill 查表键严格一致）；旧内核不回时为空串，kill 退回 key。
		   徽章卡本身照常（不删既有逻辑），面板只是多了可终止的运行态视图。 */
		const agentArgs: ApiBody = frameArgs(frame)
		const isBgAgent: boolean = agentArgs['background'] === true
		const bgInvocation: string = fieldString(agentArgs, 'invocationId')
		if (isBgAgent && bgInvocation.length > 0) {
			if (kind === 'agent_end') {
				settleBgAgentEnd(conv, bgInvocation, statusOf(frame) === 'reject')
			} else {
				ensureBgTask(conv, {
					key: bgInvocation, name: name.length > 0 ? name : t('chat.segment.agentFallback'),
					desc: agentArgDesc(frame), status: 'loading',
					startedAt: Date.now(), endedAt: 0, killing: false, killed: false,
					invocationId: bgInvocation, actionId: '',
					killKey: fieldString(agentArgs, 'bgKey')
				} as BgTaskRow)
			}
		}
		if (kind === 'agent_end') {
			const summary: string = argString(frame, 'resultSummary')
			// 成功且已有流式正文时不再用 resultSummary 覆盖（桌面 app-message.js:3197-3204 同款）
			if (summary.length > 0 && (block.body.length === 0 || block.failed)) block.body = summary
			block.preview = summary.length > 0 ? previewOf(summary, false) : previewOf(block.body, false)
			block.status = statusOf(frame)
			block.failed = block.status === 'reject'
		} else {
			block.status = 'loading'
			const progressTool: string = argString(frame, 'toolName')
			// 心跳工具名本地化（PC resolveToolPresentation 同口径），不再显裸英文名
			const hint: string = progressTool.length > 0 ? resolveToolLabel(progressTool, '') : (desc.length > 0 ? desc : t('chat.turn.running'))
			block.preview = previewOf(hint, false)
		}
		return
	}

	if (kind === 'question' || kind === 'hitl') {
		if (kind === 'question') advanceLocalRun(sessionId)
		const actionId: string = fieldString(frame, 'actionId')
		const key: string = 'notice:' + (actionId.length > 0 ? actionId : nextBlockId())
		const isHitl: boolean = kind === 'hitl'
		// 【重放幂等 · 2026-11-24 用户报障「工具展示成问答」排查加固】同一张卡
		// 已经闭环（resolved/已答）后又收到同 actionId 的 question/hitl 帧
		// （乱序补帧/多端重放）时，绝不允许把已答卡翻回待答态——那会让历史里
		// 凭空多出可点的「问答卡」，点提交必 409。只有仍处 warn 待答态的卡
		// 才允许刷新题面（重连补帧保留已作答内容的既有语义不变）。
		const prior: ChatBlock | null = blockOf(conv, key)
		if (prior != null && prior.interact === 'resolved') return
		/* 【流式锚定 · 2026-12-14 问答卡错位真因】落点消息解析：
		 * ① 已有同 actionId 未闭环卡（补帧/重放/多端）→ 幂等回到【卡所在消息】，
		 *    绝不在裸尾条上新建/重复建卡；
		 * ② 尾条被挂起 done 收口但还挂着未闭环卡（续跑段补建卡）→ 锚定回尾条，
		 *    卡落在卡前正文之后，不画进新气泡（用户报障「问答卡在审批卡下面」形态）。
		 * prior 命中但不在落点消息（理论不可达，防御）：绝不把卡建到别的气泡里。 */
		let msg: ChatMessage | null = null
		if (prior != null) {
			for (let i = conv.messages.length - 1; i >= 0; i--) {
				if (conv.messages[i].blocks.indexOf(prior) >= 0) { msg = conv.messages[i]; break }
			}
		}
		if (msg == null) {
			const lastRow: ChatMessage | null = lastAiMessage(conv)
			if (lastRow != null && streamingAnchorOf(conv, lastRow) === lastRow) msg = lastRow
		}
		if (msg == null) msg = ensureStreamingTail(conv)
		if (msg == null) return
		if (prior != null && msg.blocks.indexOf(prior) < 0) return
		msg.thinking = false
		closeBatch(conv, false)
		// 【交互卡是批次边界 · 2026-11-28 用户报障「移动端把问答卡前的过程和卡后的
		// 过程统一折叠，PC 是按顺序折叠」】PC isInteractiveCard：待审批 HITL 卡 /
		// 问答记录是「等用户拍板」的时序不动点——切断当前运行批次、自身永不进成员、
		// 其后的过程行开新盖子。移动端旧实现只 closeBatch 了事：resume 续跑段并回
		// 【同一条 AI 消息】，bubble 的 segments 按 batchId 聚合——卡前成员与卡后
		// 成员若落在同一盖子 id 下（或 state 失配时）就被收进同一个折叠区，
		// 卡被夹在中间，展开后时序与 PC 不一致。这里在建卡前显式切断：
		// ① 上方 closeBatch 已把卡前批次收口折叠；② 清空 state.batchId/batchOpen，
		//    保证卡后的首个过程帧必经 ensureProcessBatch 开【新盖子】（新 batchId），
		//    卡前/卡后天然分属两个批次、按时间顺序各自折叠。
		// 卡本身 process=false（下方），不进任何批次的成员统计与连坐折叠。
		// 【code review 补洞 · 2026-11-28】同时收口当前正文段：question/hitl 不是 processKind，
		// 上方不会走 closeTextSegment。不收口的话，续跑段首个 text 帧会复用 state.textKey
		// 指向【卡前】那一段——实流下该段已被挂起收口的 promoteLastTextSegment 提升移除，
		// blockOf 找不到直接 return（首个 delta 被丢）；回放路径块还在，卡后正文就拼进
		// 卡前的段。收口后 textKey 清空，卡后正文必按当前时序另起新段落在卡之后。
		closeTextSegment(conv)
		turnStateOf(conv.id).batchId = ''
		turnStateOf(conv.id).batchOpen = false
		// 【交互卡】旧实现把 question/hitl 一律落成「等待在桌面客户端处理」只读提示行：
		// 手机能看见挂起却点不了任何按钮。现在两者都建可作答卡（interact=hitl/question），
		// 题面/命令原文各自解析，UI 层按 interact 渲染审批按钮或选项列表。
		const block: ChatBlock = ensureBlock(conv, key, 'notice',
			t(isHitl ? 'chat.interact.hitlTitle' : 'chat.interact.askTitle'),
			isHitl ? 'remind' : 'help')
		block.process = false
		block.batchId = ''
		block.actionId = actionId
		block.status = 'warn'
		if (isHitl) {
			const command: string = fieldString(frame, 'command')
			block.interact = 'hitl'
			block.command = command
			block.hitlDecision = ''
			block.questions = []
			block.answers = []
			// PC 标题「需要授权：{工具本地化名}」（chat.need_auth + resolveToolPresentation）
			const hitlTool: string = fieldString(frame, 'toolName')
			block.bareTool = bareToolName(hitlTool, fieldString(frame, 'toolTitle'))
			if (hitlTool.length > 0) {
				block.label = t('chat.interact.needAuthTool', { name: resolveToolLabel(hitlTool, fieldString(frame, 'toolTitle')) })
			}
			// 审批卡正文就是命令原文；缺失时退回参数摘要，至少让用户知道在批什么
			const detail: string = command.length > 0 ? command : summarizeObject(frameArgs(frame))
			block.body = detail
			block.preview = previewOf(detail, false)
		} else {
			const questions: AskQuestion[] = parseAskQuestions(frame)
			block.interact = 'question'
			block.command = ''
			block.questions = questions
			// 同一张卡重复下发（重连补帧）时保留已作答内容，不把用户输入清掉
			if (block.answers.length !== questions.length) block.answers = emptyAskAnswers(questions.length)
			const firstHeader: string = questions.length > 0 ? questions[0].header : ''
			const detail: string = firstHeader.length > 0 ? firstHeader : summarizeObject(frameArgs(frame))
			block.body = detail
			block.preview = previewOf(detail, false)
		}
		block.submitting = false
		block.submitError = ''
		block.resolvedText = ''
		block.resolvedItems = []
		msg.meta = t('chat.interact.pendingMeta')
		return
	}

	if (kind === 'question_answered' || kind === 'hitl_released') {
		if (kind === 'question_answered' || kind === 'hitl_released') advanceLocalRun(sessionId)
		// 内核 WebChunk.java:688-691/715-720：actionId 用于精确回到「那一道题/那次审批」。
		// 不带 id 时（旧快照恢复）才降级为释放全部挂起卡。
		// 【挂起恢复 · 终态闸门清零 · 2026-11-27 code review 修复】这两条帧是内核权威
		// 「挂起已被消费、spawn_resume 已续跑」的信号（mod.rs:2604-2609 作答即广播、
		// 1573 full-access 切换广播 hitl_released；approve/deny 两条分支都走 spawn_resume）。
		// 挂起收口 done(suspended) 已置 runSettled + 删 running（防挂起等待期迟到帧开
		// 计时盖子）；本端作答经 submitInteract 清闸门，但【他端作答】（桌面先答/桌面
		// 批准审批）时移动端只收到这条帧——不清 runSettled，续跑段的过程帧被终态闸门
		// 全丢（挂起轮恢复后过程区空白、正文不增长）。同时恢复运行态：续跑是真实进行中
		// 的 run，停止按钮/看门狗对账都依赖它。不铺占位：尾条还在，续跑内容由
		// ensureStreamingTail 按 running 态接管（与本端 submitInteract 作答同形态）。
		// 回放期不置运行态（回放有自己的收口链），清标记无副作用（回放 done 分支不置位）。
		if (!running.has(sessionId) && !historyReplay.has(sessionId)) {
			markRunning(sessionId, true)
			cursor.startedAt = Date.now()
			armRunWatchdog(sessionId)
		}
		state.runSettled = false
		const actionId: string = fieldString(frame, 'actionId')
		const isAnswered: boolean = kind === 'question_answered'
		const answeredText: string = isAnswered ? resolvedAnswersText(frame) : ''
		// 【2026-11 手机审批后 PC 卡不收】内核 handle_hitl_action 现在也广播 hitl_released
		// （顶层 approved=true/false）。本端刚提交成功的那张卡已被 resolveInteract 本地闭环
		// （「已同意」/「已拒绝」原文），帧随后到达时不得再用通用「已处理」覆写它——
		// 只认「仍是待审批态」的卡，已 resolved 的直接跳过（幂等）。
		const approvedFlag = frame['approved']
		let msg: ChatMessage | null = lastAiMessage(conv)
		/* 【流式锚定 · 2026-12-14】带 actionId 时从【尾条向前】找第一张同 id 待答卡
		 * 所在消息：卡可能不在裸尾条上（续跑段新建气泡错位），但绝不向更早历史
		 * 下探——旧快照恢复（actionId 为空）才允许走下方全量释放语义。 */
		if (msg != null && actionId.length > 0) {
			let found: ChatMessage | null = null
			for (let i = conv.messages.length - 1; i >= 0; i--) {
				const row: ChatMessage = conv.messages[i]
				const has: boolean = row.blocks.some((item: ChatBlock): boolean =>
					item.kind === 'notice' && item.actionId === actionId && item.status === 'warn' &&
					(item.interact === 'hitl' || item.interact === 'question'))
				if (has) { found = row; break }
			}
			if (found != null) msg = found
		}
		let hit: boolean = false
		if (msg != null) {
			msg.blocks.forEach((item: ChatBlock): void => {
				if (item.kind !== 'notice' || item.status === 'done' || item.status === 'reject') return
				if (item.interact !== 'hitl' && item.interact !== 'question') return
				if (actionId.length > 0 && item.actionId !== actionId) return
				// 审批拒绝：PC「已拒绝：{工具名}」+ 红点（releaseHitlCards reject 分支同口径）；
				// 旧帧/切 full 无 approved 字段 → 「已放行」绿点；approved=true → 「已同意」
				const isRejected: boolean = !isAnswered && approvedFlag === false
				if (isRejected && item.bareTool.length > 0) {
					item.label = t('chat.interact.rejectedTool', { name: resolveToolLabel(item.bareTool, '') })
				}
				item.status = isRejected ? 'reject' : 'done'
				// 【2026-12-10 用户报障「审了啥都不知道」】记录审批决策 + 保留命令原文：
				// 已闭环审批卡靠 hitlDecision 判定身份，UI 才会把 工具名 + 命令原文 一起回显。
				if (item.interact === 'hitl') {
					item.hitlDecision = isRejected ? 'rejected' : 'approved'
				}
				if (isAnswered && item.interact === 'question') {
					item.resolvedText = answeredText.length > 0 ? answeredText : t('chat.interact.resolved')
				} else if (isRejected) {
					item.resolvedText = t('chat.interact.rejected')
				} else if (item.interact === 'hitl' && approvedFlag === true) {
					item.resolvedText = t('chat.interact.approved')
				} else {
					item.resolvedText = t('chat.interact.resolved')
				}
				// 【PC .qa-record 同构 · 2026-11-28】问答记录要带题面 + 整形后的答案视图
				// （旧实现只把答案原文拼成一行灰字，与 PC「我的回答」记录卡完全不一致）。
				// 只对 question 角色生成；hitl 卡保持 resolvedItems=[] 走单行回显。
				item.resolvedItems = isAnswered && item.interact === 'question' ? askRecordItemsOf(item, frame) : []
				item.interact = 'resolved'
				item.submitting = false
				item.submitError = ''
				hit = true
			})
			if (hit || actionId.length === 0) msg.meta = ''
		}
		// 【交互卡是批次边界 · 闭环侧】他端作答 / 审批放行后内核 spawn_resume 续跑，
		// 续跑段过程帧并回【同一条 AI 消息】。此处不清 state.batchId 的话，续跑段首个
		// 过程帧经 ensureProcessBatch 看到 batchOpen 仍为 true 就会并进【卡前】那个
		// 盖子——卡前/卡后成员被统一折叠进同一个盖子、卡夹在中间（2026-11-28 用户
		// 报障「移动端把问答卡前的过程和卡后的过程统一折叠」的真因）。与 question
		// 分支同口径清掉批次上下文：续跑段必开新盖子，两段按时间顺序各自折叠。
		// 【本端刚提交后的冗余帧】内核现对每次审批都广播 hitl_released，本端 approve 后
		// HTTP 200 已本地闭环（resolveInteract），帧随后到达时 hit=false 且续跑段可能已经
		// 开了新盖子——无条件清 state 会把它成孤儿（永久「正在执行中」）。与 resolveInteract
		// 同判据：尾条上还有 loading 盖子 = 续跑段已开跑，state 属于新盖子，不动。
		const lidOpen: boolean = msg != null && msg.blocks.some((item: ChatBlock): boolean =>
			item.kind === 'batch' && item.status === 'loading')
		if (!lidOpen) {
			state.batchId = ''
			state.batchOpen = false
			state.batchStartedAt = 0
		}
		/* 【续跑段并回卡所在尾条 · 与 resolveInteract 同口径】挂起 done(suspended) 已把
		   尾条收成终态并生成 Compact 摘要；续跑若另起新消息，视觉上就是「上条盖子 →
		   卡 → 下条盖子」三段竖排（PC 是同一气泡内按锚点分段）。这里把尾条翻回
		   processing、清掉挂起收口的摘要（续跑段 done 重算），让 ensureStreamingTail
		   复用它。只在【卡确在本尾条】时才翻：hit=false 且无 actionId 的旧快照释放
		   分支（无卡）不动尾条状态。 */
		if (msg != null && hit && msg.status !== 'processing') {
			/* 把挂起前的最终正文还原成 text 段块、插回卡【之前】：续跑收口时新正文是
			 * 最后一个 text 段并被提升，还原段留在过程区随 Compact 折叠；时序也与实际
			 * 一致（回答 → 提问 → 新回答）。空正文/纯注释段不还原。
			 * 【2026-11-28 问答卡压正文】msg.text 必须【无条件】清空：挂起收口若因
			 * 「卡后无正文」未提升（promoteLastTextSegment 锚点判定），msg.text 仍是更早
			 * 轮残留或快照回填——续跑期间模板会把它画在卡【后】，正是「同一段正文画两遍 /
			 * 卡压正文」形态。翻回 processing 的消息不该有任何「最终正文」。
			 * 还原只在 blocks 里确实没有这段时做（未提升过的段仍在原位，不重复插）。 */
			const priorFinal: string = msg.text
			msg.status = 'processing'
			msg.thinking = false
			msg.summary = ''
			msg.compactOpen = false
			msg.counts = { tools: 0, reasons: 0, agents: 0, batches: 0, texts: 0 }
			state.texts = 0
			msg.text = ''
			if (hasVisibleContent(priorFinal) && !msg.blocks.some((item: ChatBlock): boolean =>
				item.kind === 'text' && item.body === priorFinal)) {
				let at: number = msg.blocks.length
				for (let i = 0; i < msg.blocks.length; i++) {
					if (msg.blocks[i].interact.length > 0) { at = i; break }
				}
				const restored: ChatBlock = emptyBlock('text', t('chat.segment.answer'), 'edit')
				restored.id = 'text:' + nextBlockId()
				restored.body = priorFinal
				restored.preview = previewOf(priorFinal, false)
				restored.status = 'done'
				restored.process = true
				msg.blocks.splice(at, 0, restored)
				state.texts = 1
			}
		}
		// 正文段上下文一并作废：续跑首个 text 帧不得复用指向卡前段的 textKey
		state.textKey = ''
		return
	}

	if (kind === 'retry') {
		// Rust stream_retry 带顶层 discardPartial:true：语义是丢弃该次失败尝试已渲染的
		// 半成品 delta（桌面 discardPartialRetryDom 同款），否则乱码正文与重试提示同屏。
		if (frame['discardPartial'] === true) discardPartialAttempt(conv)
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		clearRetryBlocks(msg)
		const detail: string = fieldString(frame, 'text')
		const key: string = 'retry:' + nextBlockId()
		const block: ChatBlock = ensureBlock(conv, key, 'retry', t('chat.segment.retry'), 'replay')
		block.process = false
		block.body = detail
		block.preview = previewOf(detail, false)
		block.status = 'warn'
		return
	}

	if (kind === 'done') {
		invalidateRunningProbe(sessionId)
		invalidatePendingProbe(sessionId)
		if (historyReplay.has(sessionId)) {
			// 【回放期 done 不是终态】桌面 app-history.js replaySession 里 done 只走 endTurn，
			// 不 finishStream、不置消息终态。尤其 done(suspended) 之后同一 runId 还会继续
			// 吐帧（真实流 .gwork/sessions/work-mv8wmzvp.stream.ndjson:295-361），若这里把
			// 尾条置成 done，后续帧 ensureStreamingTail 会新建气泡 → 一轮被拆成多条 AI。
			// 只收口批次，尾条保持 processing，由下一个 user 帧 / rebuildHistory 尾部统一收口。
			closeBatch(conv, false)
			return
		}
		const msg: ChatMessage | null = lastAiMessage(conv)
		unmarkRunning(sessionId)
		cancelResumeRetry(sessionId)
		clearPendingEcho(sessionId)
		closeBatch(conv, false)
		// 本轮落定：此后迟到的过程帧不得再开 loading 盖子（终态计时残留真因）
		state.runSettled = true
		if (msg != null) {
			// 【兜底扫描 · 2026-11-27】即便尾条已被其它路径置成终态（processing
			// 守卫不成立），残留 loading 盖子也必须收敛——旧实现只收 state 批次，
			// 失配孤儿盖子每秒刷「正在执行中」正是用户报障形态
			settleLoadingHeadsOf(msg)
		}
		// 更早轮孤儿盖子收敛（低频轮终态点，text 热路径不扫全量）
		settleOrphanLids(conv)
		if (msg != null && msg.status === 'processing') {
			msg.thinking = false
			msg.status = 'done'
			const elapsed: number = cursor.startedAt > 0 ? Math.max(1, Math.round((Date.now() - cursor.startedAt) / 1000)) : 1
			if (frame.suspended === true) {
				// 桌面 app-streaming.js:1395-1400：挂起态 done 也按 ended:true 折成「已挂起」。
				// 手机现在能直接作答/审批，不能再写「等待在桌面客户端处理」误导用户；
				// 有挂起卡时提示就在本卡处理，无卡（HITL 帧丢失等）才退回中性「已挂起」。
				msg.meta = pendingInteractBlock(conv, '') != null ? t('chat.interact.pendingMeta') : t('chat.turn.suspended')
				compactTurn(msg, state, elapsed, 'suspended')
			} else {
				// PC 页脚：时间戳（HH:mm）+ 时钟耗时徽标，不再「GWork · 已完成 N 秒」自造文案
				msg.meta = formatMsgTime(Date.now()) + ' · ' + formatBatchElapsed(cursor.startedAt > 0 ? cursor.startedAt : Date.now())
				compactTurn(msg, state, elapsed, 'done')
			}
			fillMissingFinalText(sessionId, msg)
		}
		conv.updatedAt = Date.now()
		return
	}

	if (kind === 'error') {
		invalidateRunningProbe(sessionId)
		invalidatePendingProbe(sessionId)
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		closeBatch(conv, true)
		const desc: string = fieldString(frame, 'text')
		const key: string = 'error:' + nextBlockId()
		// PC .chunk-error：纯错误文本块（红底左红条），无图标无「GWork · 处理出错」标题前缀
		const block: ChatBlock = ensureBlock(conv, key, 'error', '', '')
		block.process = false
		block.body = desc
		block.preview = ''
		block.status = 'reject'
		block.failed = true
		if (!historyReplay.has(sessionId)) {
			// 回放期不置终态（同 done）：错误证据块已常驻，尾条留给 user 帧 / 收尾统一收口，
			// 且 compactTurn 会因 fatal 证据不生成摘要（桌面失败整轮否决口径）。
			unmarkRunning(sessionId)
			cancelResumeRetry(sessionId)
			clearPendingEcho(sessionId)
			// 同 done：本轮落定，迟到过程帧不得再开 loading 盖子
			state.runSettled = true
			if (msg != null) {
				settleLoadingHeadsOf(msg)
				msg.thinking = false
				msg.status = 'stopped'
				// 错误原文已在 chunk-error 块常驻，meta 不再重复一遍（PC 同口径）
				msg.meta = ''
				compactTurn(msg, state, 0, 'stopped')
			}
			settleOrphanLids(conv)
		}
		conv.updatedAt = Date.now()
		return
	}
	// 文件变更快照（每 run 一张卡，桌面 app-file-changes.js 同口径）：
	// 帧常在 done 之后迟到，且同 run 会随 revision 反复下发——绝不能走通用 notice
	// 分支（summarizeObject 把整份 manifest dump 成 status=OK/files=[{...}] 原文，
	// 用户报障「每条消息最后都有一坨文件变更 JSON」的真因）。
	if (kind === 'file_changes') {
		applyFileChanges(conv, frame)
		return
	}
	// 插话（steer_applied）：PC appendSteerNote 同款——以【用户气泡】形态呈现，不再落
	// notice 工具行。插话本质是用户（手机/PC/他端）在任务运行中补发的一句话，与正常发送、
	// 队列出队同属用户输入族系（右对齐用户气泡 + 附件真实缩略图），仅多一枚「插话」徽标。
	// 【幂等】内核可能重复下发同一 steerId（实时帧 + 断线补帧/replay 重叠回放）：
	// steerResolved 按「会话:steerId」复合键登记（steerKey），已建过气泡的直接跳过
	// （PC data-steer-id DOM 去重同语义）；rebuildHistory 全量重建前 clearSteerResolved(id)
	// 作废本会话的键，否则回放还原出的同一 steerId 被当「已处理」静默丢弃——
	// 插话气泡刷新后消失（桌面在会话淘汰重建时清 steerResolved 同根因防线）。
	// steer_dropped / steer_cancelled 不建用户气泡（那是「没生效」的事件，内核已入队/已取消，
	// PC 端也只 toast 不建行）；但同样要登记 steerId 防止后续迟到的 steer_applied
	// 再补一条气泡（先 dropped 后 applied 的竞态下 PC 也拦在 steerResolved 上）。
	if (kind === 'steer_applied' || kind === 'steer_dropped' || kind === 'steer_cancelled') {
		const items = frameArgs(frame)['items']
		const rows: ApiBody[] = Array.isArray(items) ? (items as ApiBody[]) : []
		rows.forEach((item: ApiBody): void => {
			const steerId: string = fieldString(item, 'steerId')
			const key: string = steerKey(realId, steerId)
			if (steerId.length === 0 || steerResolved.has(key)) return
			steerResolved.add(key)
			if (kind !== 'steer_applied') return
			// 【文本与附件】item.text / item.imagePaths / item.filePaths 与 user 帧同口径：
			// 纯图片插话 text 为空，用附件占位文案兜底；图片路径经 meta 换回 dataUrl 缩略图
			// （upgradeUserAttachments 与 user 帧公共落点，失败降级占位文案不留破图标）。
			// 三者全空时无内容可展示，跳过气泡（键已登记，迟到重发不会再处理）。
			const sText: string = fieldString(item, 'text')
			const sImg = item['imagePaths']
			const sImgPaths: string[] = Array.isArray(sImg) ? (sImg as string[]).filter((p: any): boolean => typeof p === 'string') : []
			const sFiles = item['filePaths']
			const sFileCount: number = Array.isArray(sFiles) ? (sFiles as string[]).length : 0
			const displayText: string = sText.length > 0 ? sText
				: (sImgPaths.length > 0 ? t('chat.attachmentImages', { n: sImgPaths.length.toString() })
					: (sFileCount > 0 ? t('chat.attachmentFiles', { n: sFileCount.toString() }) : ''))
			if (displayText.length === 0) return
			const steerMsg: ChatMessage = emptyChatMessage('steer-' + steerId, 'user', displayText, 'done', false, true)
			conv.messages.push(steerMsg)
			if (sImgPaths.length > 0) {
				upgradeUserAttachments(realId, rootOf(conv), steerMsg, sImgPaths)
			}
			// 【轮次边界收口 · PC settleSteerTurnBoundary 同款】插话气泡必须是新旧正文
			// 的分界：不收口旧 AI 尾条的话，后续正文帧经 lastAiMessage 仍定位到插话
			// 上方的旧气泡（running 时 ensureStreamingTail 复用 processing 尾条、
			// bufferFinalText 也钉住它）→ 插话后的 AI 正文全部写进插话前的气泡，顺序颠倒。
			// 【先 flush 再判定】在途 delta 停在 buf.pending 时尾条 text/blocks 看似为空，
			// 不 flush 就判「空尾条」会把还有在途正文的尾条删掉、丢正文。
			flushTextBuf(conv.id)
			// 【空尾条删除而非收口】插话落在 AI 尚未产出任何内容时（只有空占位），
			// 收口会留一条「无正文无块、已完成」的空气泡；与回放 user 帧切轮的
			// 既有口径一致：空尾条直接移除。steer 行已 push 在其后，按 id 定位删除，
			// 不能用 pop()。
			const tailAi: ChatMessage | null = lastAiMessage(conv)
			if (tailAi != null && tailAi.text.length === 0 && tailAi.blocks.length === 0) {
				const aiIdx: number = conv.messages.indexOf(tailAi)
				if (aiIdx >= 0) conv.messages.splice(aiIdx, 1)
			} else if (tailAi != null) {
				// 收口 done 不写「已挂起/耗时」类 meta：插话后任务仍在跑，PC 旧轮
				// 收口也只做 DOM 终态不写结束语。
				finishProcessingTail(conv, 0)
			}
			// 空尾条删除后 steer 行就是列表尾：无「上一轮 AI」可写，直接清态即可
			resetTurnState(sessionId)
			conv.updatedAt = Date.now()
		})
		return
	}
	// 【压缩分隔线 · PC appendContextCompactedDivider 同款 · 2026-11-27 用户报障
	//  「压缩显示和 PC 端不一致」】此前 context_compacted 与 command/rewind 一起落成
	//  notice 工具行（图标+标签+参数 dump），PC 实际是一条「─── 已压缩上下文 ───」
	//  横向分隔线（.context-compacted-divider）。对齐三点：
	//  ① 批次成员（2026-11-28 用户报障「整批没有把压缩的提示收缩，应在对应批次里，
	//    而不是和正文同级」）：不再先 closeBatch——收口旧盖子会把分隔线切成盖子外
	//    孤行（本次报障形态）；ensureProcessBatch 保证有运行盖子（有则加入当前批，
	//    无则自开），process=true 随批次收口折叠、随整轮 Compact 收起，
	//    展开后按原时序位置露出（PC PROCESS_SELECTOR 含 divider 同口径）；
	//  ② 明细只取 args.beforeMessages → afterMessages（'120 → 32'）存 compactDetail，
	//    但【不上屏】——PC 只把它写进 data-detail/title 悬停提示，可见文案恒为
	//    「─── 已压缩上下文 ───」（原生端无 title 能力，明细仅留数据字段）；
	//  ③ 终态闸门同 processKind：本轮已收口后迟到的压缩帧一律丢弃，
	//    不得在已终态消息上重开 loading 盖子（无人再收口 → 永久计时）。
	if (kind === 'context_compacted') {
		if (state.runSettled) return
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		const args: ApiBody = frameArgs(frame)
		const bmRaw = args['beforeMessages']
		const amRaw = args['afterMessages']
		const bm: number = typeof bmRaw === 'number' ? bmRaw as number : 0
		const am: number = typeof amRaw === 'number' ? amRaw as number : 0
		const detail: string = bm > am ? bm.toString() + ' → ' + am.toString() : ''
		// 【codereview 修复 · 同帧去重】回放 + live 双通道可能把同一压缩事件送达
		// 两次（replayFrom 与 watch 推送重叠），旧 key 恒新 → 同一分界画两条线。
		// 尾条末尾已是【同明细】分隔线（中间只允许已收口盖子）则视为重复帧，幂等跳过；
		// 明细不同/中间有真实内容 = 真的发生了第二次压缩，正常新增（PC 每次帧都画线）。
		let dup: boolean = false
		for (let i = msg.blocks.length - 1; i >= 0; i--) {
			const prev: ChatBlock = msg.blocks[i]
			if (prev.kind === 'batch') continue
			dup = prev.kind === 'compacted' && prev.compactDetail === detail
			break
		}
		if (dup) return
		ensureProcessBatch(conv, t('chat.turn.running'))
		const block: ChatBlock = ensureBlock(conv, 'compacted:' + nextBlockId(), 'compacted', t('chat.context_compacted'), 'info')
		block.compactDetail = detail
		block.status = 'done'
		return
	}
	// 用户可见的补充帧：桌面端也各自渲染，移动端统一落成常驻的轻量提示行
	// （trace / context_size / tps_progress 是独立徽标与用量指示器，不进过程轨迹）
	const noticeKind: boolean = kind === 'command' || kind === 'rewind'
	if (noticeKind) {
		const msg: ChatMessage | null = ensureStreamingTail(conv)
		if (msg == null) return
		msg.thinking = false
		closeBatch(conv, false)
		const raw: string = fieldString(frame, 'text')
		const detail: string = raw.length > 0 ? raw : summarizeObject(frameArgs(frame))
		const labelKey: string = kind === 'rewind' ? 'chat.segment.rewind' : 'chat.segment.notice'
		const block: ChatBlock = ensureBlock(conv, 'notice:' + nextBlockId(), 'notice', t(labelKey), 'info')
		block.process = false
		block.body = detail
		block.preview = previewOf(detail, false)
		block.status = 'done'
		return
	}
	// trace / context_size / tps_progress / context_length 等元数据帧不落轨迹块。
	// 【未知帧护栏 · 2026-11-24 用户报障「工具帧展示成问答」排查】新增帧类型
	// 静默丢弃最难排查：开发态打日志留线索。
	// 【2026-11-26 真因修复】裸 __DEV__ 在 uni-app x vapor 编译产物中无定义
	// （编译器不做替换），真机执行到即抛 ReferenceError。元数据帧（context_size/
	// trace）每轮必达，首个即炸 → safeConsumeFrame catch 里第二处 __DEV__ 再炸 →
	// 异常逃逸杀死整个回放循环 → 降级文本快照 = 只剩思考+正文、过程全丢。
	// 用 typeof 守卫：typeof 对未声明标识符永不抛（语言规范保证）。
	if (typeof __DEV__ !== 'undefined' && __DEV__) {
		const known: string[] = ['user', 'text', 'text_replace', 'reason_start', 'reason', 'action_batch',
			'action_draft', 'action_start', 'action_args', 'action_end', 'agent_start',
			'agent_progress', 'agent_end', 'question', 'hitl', 'question_answered',
			'hitl_released', 'retry', 'done', 'error', 'file_changes', 'steer_applied',
			'steer_dropped', 'steer_cancelled', 'command', 'rewind', 'context_compacted',
			'trace', 'context_size', 'tps_progress', 'context_length', 'user_input', 'bg_running', 'bg_done', 'bg_polling']
		if (kind.length > 0 && known.indexOf(kind) < 0) {
			console.warn('[gwork] unknown stream frame type dropped:', kind, 'session:', realId)
		}
	}
}

/** 帧到达时保证有可写的尾条。
 *
 *  【不新建空气泡的例外】live 流里 done 之后仍可能来迟到的元数据帧
 *  （background 子代理的 agent_end、file_changes、context_compacted 等）。
 *  旧实现对所有这类帧都 appendStreamingPlaceholder → 界面多出一条只有身份头、
 *  没有任何内容的空白 AI 气泡（看起来就像「智能体消息没展示」/「消息错乱」）。
 *  非运行态（且不在历史回放中）时，把迟到帧并回最后一条已收口的 AI 消息。 */
/* ---------------- 挂起锚定消息（2026-12-14 用户报障「问答卡画在审批卡下面」真因修复） ----------------
 * 真因：ask_user 挂起时内核先广播 question 帧、后广播 done(suspended)（react/mod.rs
 * 挂起分支：Question/Hitl 都是 Question frame already emitted by the tool → done_suspended）。
 * 本端作答/他端作答后 spawn_resume 续跑，续跑的首帧经 ensureStreamingTail 到达时，
 * 尾条早已被挂起收口置成终态 done —— 旧实现两个「并回」分支都不成立（非 processing；
 * running=true）→ 新建流式占位：续跑段正文/过程全落进【新气泡】，而交互卡与卡前正文
 * 留在旧气泡。屏幕上就是「正文（旧气泡）→ 审批卡（旧气泡）→ 新气泡续跑段」，
 * 问答卡按新时序建在续跑气泡里，整体画到了审批卡【下面】。
 *
 * 修复口径：运行中且尾条不是 processing，但尾条上挂着【未闭环交互卡】（warn 的
 * hitl/question）时，流式写入必须锚定回尾条（卡所在气泡）——续跑段并回同一气泡，
 * 问答卡按真实帧序落在卡前正文之后、审批卡之前/之后的正确位置（与 PC 同气泡分段一致）。
 * 挂起卡已闭环（resolved）后锚定失效，恢复正常收口语义，不影响普通多轮。 */
function streamingAnchorOf(conv: Conversation, tail: ChatMessage): ChatMessage {
	if (tail.status === 'processing') return tail
	// 迟到帧（非运行态且非回放）：维持「并回上一轮」既有语义
	if (!running.has(conv.id) && !historyReplay.has(conv.id)) return tail
	// 尾条挂着未闭环交互卡 = 本轮因挂起被收口、续跑段即将/正在并入
	for (let i = tail.blocks.length - 1; i >= 0; i--) {
		const item: ChatBlock = tail.blocks[i]
		if (item.kind === 'notice' && item.status === 'warn' &&
			(item.interact === 'hitl' || item.interact === 'question')) return tail
	}
	return tail
}

function ensureStreamingTail(conv: Conversation): ChatMessage | null {
	const last: ChatMessage | null = lastAiMessage(conv)
	if (last != null && last.status === 'processing') return last
	if (last != null && streamingAnchorOf(conv, last) === last) {
		// 迟到帧：并回上一轮，避免凭空多一条空白助手气泡；
		// 挂起锚定消息（尾条带未闭环交互卡）同样并回，见 streamingAnchorOf
		return last
	}
	appendStreamingPlaceholder(conv)
	// 回读 proxy：push 后必须从响应式数组取，直接持有 push 前对象不触发视图更新
	return conv.messages[conv.messages.length - 1]
}

/** 补帧期间到达的 live 帧先缓冲：若直接消费会把游标推过未取回的中间分页，
 * afterSeq 跳过整段正文（桌面 app-streaming.js recoverStreamingSession 同款策略）。
 * replay 分页拉全后按 eventSeq 升序回放，重叠由 consumeFrame 去重兜底。 */
const replayBuffers: Map<string, LinkFrame[]> = new Map<string, LinkFrame[]>()
/** 补帧在途（单飞）：resumed/列表刷新/看门狗/退避重试可能同时触发补帧，
 *  两条 replayFrom 并发会互相覆盖 replayBuffers、交错消费同一游标（帧丢失/错序）。
 *  已在途时后来者直接共享同一 Promise。 */
const catchingUp: Map<string, Promise<boolean>> = new Map<string, Promise<boolean>>()
/** catch-up 结束后再应用挂起问答快照，避免卡落在旧 AI 尾条或被补帧后的收口状态清掉。 */
const pendingQuestionAfterCatchUp: Set<string> = new Set<string>()

/** 【逐帧故障隔离 · 2026-11-26 移动端「正文/过程全空只剩已完成」真因修复】
 *  真机（UTS→Kotlin 运行时）对动态 JSON 的取值/转型比纯 JS 严格：单帧消费抛异常时，
 *  旧实现整页 for 循环被 catch 吞掉——已渲染的部分（用户行/首个思考块）留下、
 *  其余帧全丢，收口后就是「已完成 + 空正文」，且 hasReplayContent=true 还不走快照兜底。
 *  sim（纯 JS）永不抛，所以此前多轮修复都没暴露。这里把单帧异常隔离在帧级：
 *  坏帧跳过、其余帧照常渲染；开发态留线索，release 零开销。
 *
 *  【2026-11-26 二次真因】隔离层自身绝不能抛：上一版 catch 块里裸写 `if (__DEV__)`，
 *  而 vapor 编译产物不定义 __DEV__，真机执行 catch 时二次抛 ReferenceError →
 *  异常逃逸出 safeConsumeFrame → 外层回放循环整体被吞 → 降级快照丢全过程。
 *  本函数内所有语句必须对任何输入都永不抛（typeof 守卫 + 日志再包一层）。 */
const droppedFrames: Map<string, number> = new Map<string, number>()
function safeConsumeFrame(sessionId: string, frame: LinkFrame, wireId?: string): void {
	try {
		consumeFrame(sessionId, frame, wireId)
	} catch (e) {
		const n: number = (droppedFrames.get(sessionId) || 0) + 1
		droppedFrames.set(sessionId, n)
		try {
			if (typeof __DEV__ !== 'undefined' && __DEV__) {
				console.warn('[gwork] stream frame dropped after render error:', fieldString(frame, 'type'), 'seq:', frame.eventSeq, 'session:', sessionId, e)
			}
		} catch (_logErr) { /* 日志失败不得破坏帧级隔离 */ }
	}
}

function handleStreamFrame(id: string, frame: LinkFrame): void {
	const buffer: LinkFrame[] | undefined = replayBuffers.get(id)
	if (buffer != null) {
		// 护栏：病态流缓冲上限 2 万帧，超出丢弃最旧（replay 终会补回）
		if (buffer.length >= 20000) buffer.shift()
		buffer.push(frame)
		return
	}
	safeConsumeFrame(id, frame)
}

/** 单飞补帧入口：所有「从游标续拉」的调用方统一走这里。 */
function catchUpFrames(id: string): Promise<boolean> {
	const inflight: Promise<boolean> | undefined = catchingUp.get(id)
	if (inflight != null) return inflight
	const runEpoch: number = (catchUpRunEpochs.get(id) ?? 0) + 1
	catchUpRunEpochs.set(id, runEpoch)
	if (pendingProbes.has(id)) {
		pendingQuestionAfterCatchUp.add(id)
		probeResumeRequested.add(id)
	}
	const task: Promise<boolean> = replayFrom(id, cursorOf(id).lastSeq, runEpoch)
	catchingUp.set(id, task)
	const release = (): void => {
		if (catchingUp.get(id) !== task) return
		catchingUp.delete(id)
		if (pendingQuestionAfterCatchUp.has(id) && !pendingProbes.has(id)) {
			pendingQuestionAfterCatchUp.delete(id)
			probePendingQuestion(id)
		} else if (pendingQuestionAfterCatchUp.has(id)) {
			probeResumeRequested.add(id)
		}
	}
	task.then(release, release)
	return task
}

/** 补帧合帧的「连续同 owner delta」组状态（见 replayFrom 内 flushDeltaRun）。
 *  用普通对象 + 逐字段比对：不拼 owner 字符串（每帧省 8 次字符串分配），
 *  也不让回调改写闭包捕获的 let（UTS/Kotlin 纪律）。 */
type DeltaRunState = {
	head: LinkFrame | null
	kind: string
	runId: string
	phase: string
	agentName: string
	description: string
	agentDesc: string
	invocationId: string
	toolName: string
	/** 组内各成员的 text 分片，flush 时一次 join('')（绝不用 += 累加：Kotlin String 不可变） */
	parts: string[]
	/** 组内最大 eventSeq（合帧帧的 eventSeq 取它，cursor 因此只推进到组尾） */
	seq: number
	members: number
}

/** 断线重连补帧：afterSeq=lastSeq 起继续；分页只看 hasMore（内核 After 分支的
 * latestSeq=本页末帧 seq，不是全文件最大 seq，不能拿它当续拉判据——桌面先例
 * app-streaming.js recoverStreamingSession 同样只看 hasMore、无页数上限）。
 * 游标只由 replay 页推进；running=false 时收口占位。
 *
 * 【返回是否拉全】true=hasMore=false 的正常收尾；false=中途失败/会话已删/
 * 零进展护栏退出。调用方据此决定降级（历史加载）或安排重试（运行态续流），
 * 绝不把「拉了一半」当「加载完成」——那正是运行中任务「一直思考中、
 * 消息不加载」的真因：旧实现 40 页硬上限静默截断（长任务流轻松超 2 万帧，
 * 内核注释实测单文件 115k 行），截断后 probeRunning 又因 running=true 早退，
 * 中间整段历史永久缺失，只剩尾部 live 帧往「思考中」占位上贴。 */
async function replayFrom(id: string, afterSeq: number, catchUpRunEpoch?: number): Promise<boolean> {
	if (conversationOf(id) == null) return false
	const deviceId = useDevices().activeDeviceId.value
	const historyEpoch = historyEpochs.get(id) ?? 0
	// 只有经 catchUpFrames 进来的调用参与补帧代次校验；历史兜底 replayFrom(id, 0) 不参与。
	const catchUpEpoch: number = catchUpRunEpoch ?? -1
	let cursorSeq: number = afterSeq
	replayBuffers.set(id, [])
	try {
		// 无页数上限（桌面同款）：护栏只防「零进展死循环」——hasMore=true 但整页
		// 无有效 eventSeq（病态流/坏文件）时游标推不动，再拉也是同一页，必须退出。
		for (;;) {
			const currentBeforeRequest: Conversation | null = conversationOf(id)
			// 【迟到守卫只认四件事】会话已删 / 设备已切 / 历史已重建 / 更新的补帧已接管。
			// 绝不按会话对象或 messages 数组身份判过期：改名、置顶、列表刷新都会整体
			// 换新会话对象（messages 原样保留），按身份判会把正常补帧中途打断，
			// 中间段永久缺失（正是「消息加载不出来」的形态）。
			if (currentBeforeRequest == null || useDevices().activeDeviceId.value !== deviceId || (historyEpochs.get(id) ?? 0) !== historyEpoch || (catchUpEpoch >= 0 && (catchUpRunEpochs.get(id) ?? 0) !== catchUpEpoch)) return false
			const body: ApiBody = await request('GET', '/web/chat/replay', 'sessionId=' + encodeURIComponent(id) + '&afterSeq=' + cursorSeq.toString() + '&limit=' + AFTER_PAGE_FRAMES.toString() + '&maxBytes=' + REPLAY_MAX_BYTES.toString(), '', rootOf(currentBeforeRequest))
			if (conversationOf(id) == null || useDevices().activeDeviceId.value !== deviceId || (historyEpochs.get(id) ?? 0) !== historyEpoch || (catchUpEpoch >= 0 && (catchUpRunEpochs.get(id) ?? 0) !== catchUpEpoch)) return false
			if (!kernelOk(body)) return false
			const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
			const events = data.events
			let pageMax: number = cursorSeq
			if (Array.isArray(events)) {
				const frames = events as LinkFrame[]
				/* 【2026-12-22 回前台补帧合帧 · 「切后台两小时回来必卡」真因修复】
				   After 端点逐帧返回【原始 token delta】（内核 session/mod.rs split_coalesced_delta），
				   而切后台期间攒下的帧量随后台时长线性增长：真实会话 work-mwpzflnn 实测最后 2 小时
				   = 88,336 帧（其中 87,849 帧是 reason 逐 token，占 99%，12.66MB），按 5000 帧/页
				   = 18 页串行往返，全部在 UI 线程逐帧 consumeFrame：每帧 block.body += delta
				   （Kotlin 字符串不可变 → O(L) 整段复制）+ previewOf 找换行 + sinkChangesBlocks
				   全块扫描。后台越久 → 帧越多 → 「时间越长越卡」。
				   本端照内核 Rounds 投影（DeltaRun::flush）同一判据把【连续】delta 合成 1 帧：
				   同 kind（text/reason）+ 同 owner（runId / phase / args 的 agentName·description·
				   agentDesc·invocationId / toolName），合帧 = 首帧原样 + text 拼接 + eventSeq 取组内
				   最大（与内核合帧帧同口径；cursor 也因此只推进到组尾）。实测 88,336 帧 → 594 帧
				   （其中 reason 87,849 → 107），
				   消费语义逐项等价（closeBatch 的纯空白门控 / settleThinking / block 归属都不变）。
				   args 是 JSON 字符串（老内核/中转）时不合并，保守走原逐帧路径。 */
				/* 【codereview 2026-12-23 · 三处收口】
				   ① 组文本改用 string[] 分片 + flush 时一次 join('')：
				      UTS→Kotlin 的 String 不可变，`runText += delta` 与上一版要消灭的
				      `block.body += delta` 是同一笔 O(L²) 整段复制——同段实测：逐帧 += 要拷
				      149 亿字符，分片 join 只拷 1×总长（52 万字符），降 2.8 万倍。
				      V8 有 rope 才看着快（39ms），真机照旧卡。
				   ② 组状态收进普通对象、逐字段比对（不再每帧拼 8 段 owner 串）：
				      8.8 万帧 ≈ 60 万次字符串分配；比内核 delta_owner_of 多比 agentDesc/toolName
				      → 只会「少合」不会「错合」。字段比对零分配。
				   ③ 回调只读参数、不改写闭包捕获的 let 变量（UTS/Kotlin 对闭包捕获可变外部
				      状态的处理不可靠）——组状态一律经参数传入。 */
				const run: DeltaRunState = {
					head: null, kind: '', runId: '', phase: '', agentName: '', description: '',
					agentDesc: '', invocationId: '', toolName: '', parts: [], seq: 0, members: 0
				}
				const sameDeltaOwner = (r: DeltaRunState, k: string, f: LinkFrame, a: ApiBody): boolean => {
					if (r.head == null) return false
					if (r.kind !== k) return false
					if (r.runId !== fieldString(f, 'runId')) return false
					if (r.phase !== fieldString(f, 'phase')) return false
					if (r.agentName !== fieldString(a, 'agentName')) return false
					if (r.description !== fieldString(a, 'description')) return false
					if (r.agentDesc !== fieldString(a, 'agentDesc')) return false
					if (r.invocationId !== fieldString(a, 'invocationId')) return false
					if (r.toolName !== fieldString(f, 'toolName')) return false
					return true
				}
				const beginDeltaRun = (r: DeltaRunState, k: string, f: LinkFrame, a: ApiBody, text: string, seq: number): void => {
					r.head = f
					r.kind = k
					r.runId = fieldString(f, 'runId')
					r.phase = fieldString(f, 'phase')
					r.agentName = fieldString(a, 'agentName')
					r.description = fieldString(a, 'description')
					r.agentDesc = fieldString(a, 'agentDesc')
					r.invocationId = fieldString(a, 'invocationId')
					r.toolName = fieldString(f, 'toolName')
					r.parts = [text]
					r.seq = seq
					r.members = 1
				}
				const flushDeltaRun = (r: DeltaRunState): void => {
					const head: LinkFrame | null = r.head
					if (head == null) return
					if (r.members > 1) {
						head['text'] = r.parts.join('')
						if (r.seq > 0) head['eventSeq'] = r.seq
					}
					r.head = null
					r.kind = ''
					r.runId = ''
					r.phase = ''
					r.agentName = ''
					r.description = ''
					r.agentDesc = ''
					r.invocationId = ''
					r.toolName = ''
					r.parts = []
					r.seq = 0
					r.members = 0
					safeConsumeFrame(id, head)
				}
				for (let i = 0; i < frames.length; i++) {
					const frame: LinkFrame = frames[i]
					const seqRaw = frame.eventSeq
					const seq: number = typeof seqRaw === 'number' ? seqRaw as number : 0
					if (seq > pageMax) pageMax = seq
					// 已消费过的帧先摘掉再合帧：合帧帧的 eventSeq 取组内最大，若一组的头部是
					// 「已消费的旧帧」、尾部是新帧，整组合帧会把旧文本重放一遍（重复正文）。
					// 正常 afterSeq=cursor 不会有重叠；这里为 replayFrom(id, 0) 这类兜底留防线。
					if (seq > 0 && seq <= cursorOf(id).lastSeq) continue
					const kind: string = fieldString(frame, 'type')
					const argsRaw = frame['args']
					const isDelta: boolean = (kind === 'text' || kind === 'reason') && (argsRaw == null || typeof argsRaw === 'object')
					if (!isDelta) {
						flushDeltaRun(run)
						safeConsumeFrame(id, frame)
						continue
					}
					const argsBody: ApiBody = argsRaw == null ? {} : argsRaw as ApiBody
					if (sameDeltaOwner(run, kind, frame, argsBody)) {
						run.members += 1
						run.parts.push(fieldString(frame, 'text'))
						if (seq > run.seq) run.seq = seq
						continue
					}
					flushDeltaRun(run)
					beginDeltaRun(run, kind, frame, argsBody, fieldString(frame, 'text'), seq)
				}
				flushDeltaRun(run)
			}
			const runId = fieldString(data, 'runId')
			if (runId.length > 0) cursorOf(id).runId = runId
			if (data.hasMore === true) {
				if (pageMax <= cursorSeq) return false
				cursorSeq = pageMax
				continue
			}
			cursorSeq = pageMax
			// 分页补齐：回放缓冲的 live 帧（升序；与 replay 重叠段被 eventSeq 去重）
			const buffered: LinkFrame[] | undefined = replayBuffers.get(id)
			if (buffered != null) {
				buffered.sort((a: LinkFrame, b: LinkFrame): number => {
					const sa = a.eventSeq
					const sb = b.eventSeq
					const na: number = typeof sa === 'number' ? sa as number : 0
					const nb: number = typeof sb === 'number' ? sb as number : 0
					return na - nb
				})
				for (let i = 0; i < buffered.length; i++) {
					safeConsumeFrame(id, buffered[i])
				}
			}
			if (data.running !== true && running.has(id) && !historyReplay.has(id)) {
				// 设备端已结束但 done 帧没赶上：按 replay 结果收口（同样走 Compact）
				const current: Conversation | null = conversationOf(id)
				unmarkRunning(id)
				cancelResumeRetry(id)
				if (current != null) {
					const msg: ChatMessage | null = lastAiMessage(current)
					if (msg != null && msg.status === 'processing') {
						closeBatch(current, false)
						settleLoadingHeadsOf(msg)
						msg.thinking = false
						msg.status = 'done'
						msg.meta = t('chat.metaDone', { n: '1' })
						compactTurn(msg, turnStateOf(id), 1, 'done')
						// 设备端已结束的收口＝本轮落定：迟到过程帧不得再开计时盖子
						turnStateOf(id).runSettled = true
						fillMissingFinalText(id, msg)
					}
					settleOrphanLids(current)
				}
			}
			return true
		}
	} catch (_) {
		// 补帧失败保持占位：返回 false 让调用方降级/重试，不再假装加载完成
		return false
	} finally {
		// 任何退出路径（完成/失败/会话已删/零进展护栏）都必须撤缓冲，
		// 否则该会话后续 live 帧会被永远吞掉
		replayBuffers.delete(id)
	}
}

/** 历史回放（rounds 合帧模式，PC app-history.js loadMessages 同款）。
 *
 *  【为什么历史加载绝不能用 afterSeq 逐页回放（用户报障「历史消息要加载十几分钟」真因）】
 *  内核 ReplayMode::After 逐帧返回【原始 token delta 不合帧】（session/mod.rs 注释：
 *  After 契约按帧保序），且每页请求都对整个流文件做两遍全扫描（pass-1 探针逐行）。
 *  Rounds 模式一次扫描即产出合帧投影（同 kind/owner 连续 delta 合并成 1 帧），
 *  几万 delta → 数百帧，一个请求秒回。
 *
 *  【一次只拉一页 · 2026-11-24 重构】本函数只请求 rounds=HISTORY_PAGE_ROUNDS
 *  的最新一页（无 beforeSeq），升序消费后立即返回；hasMore 时把翻页游标
 *  （本页 firstSeq）记入 earlierCursors，更早轮由 loadEarlierRounds 在用户
 *  到顶/点击时按页前插。旧实现 for(;;) 全量倒拉阻塞首屏（几十次串行 WS 往返 + 每页全文件
 *  重扫），是「消息加载极度慢 / 运行中任务进去卡住不动」的主因。
 *
 *  【消费顺序】单页内部帧已按 seq 升序（内核 rounds 投影保序），先排序再统一
 *  消费（只进缓冲不消费的路径保留给更早轮前插的整页缓冲，见 loadEarlierRounds）；
 *  游标对齐 latestSeq（rounds 全文件扫描的 latest_seq=全文件最大 seq）在消费之后，
 *  供 probeRunning 续流不重复。
 *
 *  【首屏轮数 10→4→1 · 2026-12-12 实测定案】首屏响应体是 UTS 侧同步 JSON.parse
 *  的输入，弱网下「传输 + 解析」两段时间都白屏，所以首屏必须小。
 *  本轮拿 94 条真实会话（流 3~80MB）直连内核横扫实测：
 *    rounds=4 & maxBytes=8MB（旧线上参数）→ 10 条会话首屏【丢掉了用户自己最后
 *      一句提问】、41 条被预算截断，平均响应 1.66MB；
 *    rounds=1（无截断）→ 0 条丢失、0 条截断，平均响应 0.83MB（更小更快）。
 *  真因：内核 max_bytes 按【原始行字节】计，而响应体只有它的 1/6~1/8，预算被
 *  浪费约 8 倍 → 窗口被切得远比预期狠，最新 user 帧先被切掉，用户打开会话第一眼
 *  看到的是 AI 回答的尾巴。rounds=1 让「最新一轮」成为不可分割的原子单位，
 *  既符合「按用户消息切分」的语义，又天然保证首屏 = 你的提问 + AI 完整回答。
 *  更早轮由 loadEarlierRounds 在用户到顶/点击时按页前插，历史不丢。
 *  【不要改回 4】那会让首屏既更大又可能丢提问；PC 端 REPLAY_PAGE_ROUNDS 仍是 10
 *  （本地直连无中继帧限制），移动端按链路特性单独取值。 */
const HISTORY_PAGE_ROUNDS: number = 1
/** 按需翻页轮数（更早轮前插 loadEarlierRounds，用户到顶/点击触发）。与首屏
 *  分开取值：首屏要小（白屏时长），单页翻页是用户「下拉一次」换来的量。
 *  【2026-12-23 用户报障「下拉加载一次就把全部消息会话都带回来了」→ 改回 1 轮】
 *  旧值 8 与首屏补页（app-chat.uvue 的 EARLIER_FILL_MAX_ATTEMPTS）叠乘：首屏 rounds=1
 *  撑不满视口 → 每次补页 8 轮 → messageCount 变化又触发补页 → 旧口径 1+4×8=33 轮，
 *  几十轮的会话【打开即被全量抽干】；用户手动到顶一拉也是 8 轮，观感上「一次就全
 *  加载完了」。1 轮/页 = 一次只带回【一轮用户消息对话】（一句提问 + 它的完整回答，
 *  内核按 user 帧切轮，页界天然不分裂）。补页配额随之从 4 提到 8（1+8=9 轮封顶，
 *  仍是旧口径的四分之一），见 app-chat.uvue 的 EARLIER_FILL_MAX_ATTEMPTS 注释。 */
const EARLIER_PAGE_ROUNDS: number = 1
/** 单页 replay 响应体字节预算 —— 【安全阀，不是常规切分手段 · 2026-12-12 定案】。
 *
 *  中继协议把整个 replay 响应装进【单个 WS res 帧】，Go 中继 gworkMaxFrameSize
 *  与设备侧读上限都是 16MB：一页超限即切断设备连接 → 36s 超时 → 降级纯文本快照
 *  丢全过程。所以必须留一道闸。
 *
 *  【为什么从 8MB 放宽到 24MB】8MB 是「硬墙的一半」这个直觉推导出来的，但内核
 *  max_bytes 按【原始行字节】计，而响应体只有它的 1/6~1/8 —— 8MB 预算实际只放出
 *  约 1MB 响应，预算被浪费约 8 倍。实测 94 条真实会话：8MB 预算下 41 条被截断、
 *  10 条首屏丢掉用户最后一句提问；24MB 下【0 截断、0 丢失】，最大单页响应
 *  7.21MB（墙的 45%）。预算的真实职责只剩「兜住 40MB 级巨轮不撞墙」，24MB 足够。
 *
 *  【为什么不能彻底不设】实测有一条会话单轮原始响应就 13.42MB；真遇到 40MB 的
 *  巨轮（一次工具输出几十万行），无预算会直接撞 16MB 墙断连降级，比慢更糟。
 *  留 24MB：常规会话永远碰不到它（94/94 零截断），极端会话仍能安全切页。 */
const REPLAY_MAX_BYTES: number = 24 * 1024 * 1024
/**
 * After 分页单页帧数上限（补帧 / 无头流兜底共用）。
 *
 * 【为什么从 500 放大 · 2026-12 排查】After 分页是**串行**的：每页一次
 * 手机 → 后台 → 设备 → 内核 的完整往返，内核侧还要为每页重新统计 `total_after`
 * 并推进索引覆盖。500 帧/页在长流上意味着几十次串行往返（用户报障的「打开要十几秒」
 * 正是这种形态），而字节预算（24MB 原始行）远在 500 帧之前就够不着——真正卡住分页的
 * 一直是这个帧数上限。放大到 5000 后，页数降一个数量级，单页体积仍由 maxBytes 兜底
 * （内核按原始行字节计费，超预算即截断并保持 hasMore 诚实），不会撞 16MB 中继帧墙。
 */
const AFTER_PAGE_FRAMES: number = 5000
/** 更早轮翻页游标（sessionId → 下一页 beforeSeq）与剩余标记 */
const earlierCursors: Map<string, number> = new Map<string, number>()
const earlierMore: Set<string> = new Set<string>()
/** 更早轮翻页在途（单飞：refresh/resumed 不叠加翻页链） */
const earlierLoading: Set<string> = new Set<string>()
/** 更早轮状态版本号：Set 非响应式，UI 读 earlierHasMore/earlierIsLoading 必须经它重算 */
const earlierTick: Ref<number> = ref<number>(0)
/** 最近一次「拉一页更早轮」失败（sessionId → true）。
 *  【code review P1 · 2026-12-12】失败必须与「已翻到最早」区分开：早期实现失败后只是
 *  静默保留游标，用户上滑到顶看到的是「转了一圈又变回原样、什么也没多」，与「已经
 *  翻到最早了」在视觉上完全无法区分——弱网下用户会反复上滑反复空转。下一次调用
 *  （到顶）开头即清。
 *  【2026-12-13 用户拍板 · 无按钮无文字】聊天页已不再展示任何失败文案，标记本身保留：
 *  它仍是「这一页没进历史」的账（回归锁依赖它），且失败时不得收口头部
 *  （sealEarlierHead）这条语义不因无文案而改变。 */
const earlierFailed: Set<string> = new Set<string>()
/** 已翻到会话最早的轮（hasMore 转 false 之后置位）。
 *  入口 item 靠它在翻尽后继续留在列表首项（不 v-if 摘除，避免 scroll-anchoring 失去
 *  锚点导致画面上窜）——见 earlierIsExhausted。 */
const earlierExhausted: Set<string> = new Set<string>()
/** 更早轮翻页在途的【令牌】（sessionId → 本次调用的序号）。
 *  【code review P2 · 单飞防串代】旧实现 finally 无条件 earlierLoading.delete(id)：
 *  resetForDeviceChange 清空在途标记后，若同 id 在新设备上又发起一次翻页，
 *  旧请求 settle 时会把【新请求】的标记删掉 → UI 提前结束转圈、第三次点击可再发
 *  一次请求 → 两个 prependRoundsPage 并发前插同一会话头部（无版本校验），顺序错乱。
 *  现在 add 时发令牌，finally 只在令牌仍是自己时删除。 */
const earlierLoadTokens: Map<string, number> = new Map<string, number>()
let earlierLoadSeq: number = 0
/** rebuildHistory 末页的设备端运行态（true 时尾条保持 processing 交 probeRunning）。
 *  按会话记（Map）：多会话并发加载时全局单值会互相踩（A 的运行态被 B 覆盖）。 */
const lastPageRunning: Map<string, boolean> = new Map<string, boolean>()
/** 本次 rounds 页「空信封但流里有帧」标记（events 空 && latestSeq>0）。
 *  【为什么不能用 messages.length===0 判「加载失败」】内核 Rounds 投影以 user 帧
 *  切轮：无 user 帧的流（续跑段/截断流/纯附件轮）在旧内核回空信封 events:[]，
 *  但 latestSeq>0——这是「内核没给窗口」不是「会话没历史」。旧实现把它当失败
 *  降级 /messages 文本快照 → 过程轨迹全丢（三轮报障「历史只剩最终正文」的
 *  一条真因链）。命中时 rebuildHistory 改用 After 全量分页兜底保住过程。 */
const lastPageEmptyWithFrames: Map<string, boolean> = new Map<string, boolean>()

async function replayRoundsPage(id: string): Promise<boolean> {
	if (conversationOf(id) == null) return false
	const deviceIdAtStart: string = useDevices().activeDeviceId.value
	const historyEpochAtStart: number = historyEpochs.get(id) ?? 0
	replayBuffers.set(id, [])
	earlierCursors.delete(id)
	earlierMore.delete(id)
	earlierFailed.delete(id)
	earlierExhausted.delete(id)
	earlierTick.value += 1
	lastPageRunning.delete(id)
	lastPageEmptyWithFrames.delete(id)
	// 【缓冲溢出丢帧不算加载成功】2 万帧护栏 shift 掉的是本页最旧帧，而收尾游标
	// 会上抬到全文件 latestSeq——被丢的历史若照常 return true，probeRunning 从
	// 截断后的游标续拉，缺的那段永久丢失还谎报「加载完成」。溢出即 return false，
	// 交 loadMessagesInner 降级文本快照保住正文。
	let dropped: boolean = false
	try {
		const pageConv: Conversation | null = conversationOf(id)
		if (pageConv == null) return false
		const q: string = 'sessionId=' + encodeURIComponent(id) + '&rounds=' + HISTORY_PAGE_ROUNDS.toString() + '&maxBytes=' + REPLAY_MAX_BYTES.toString()
		const body: ApiBody = await request('GET', '/web/chat/replay', q, '', rootOf(pageConv))
		// 【迟到守卫只认会话已删/设备已切/历史已重建】不按会话对象或 messages 数组
		// 身份判过期：改名/置顶/列表刷新会整体换新对象，按身份判会让首屏回放整页作废
		// → 退化成文本快照/二次重试，正是「打开要等十几秒」的最坏路径。
		if (conversationOf(id) == null || useDevices().activeDeviceId.value !== deviceIdAtStart || (historyEpochs.get(id) ?? 0) !== historyEpochAtStart) return false
		if (!kernelOk(body)) return false
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		if (data.running === true) lastPageRunning.set(id, true)
		const events = data.events
		if (Array.isArray(events)) {
			const frames = events as LinkFrame[]
			// 【只进缓冲不消费】统一升序消费（与更早轮前插同构；live 帧也进
			// 同一缓冲，重叠由 consumeFrame 去重兜底）
			const buffer: LinkFrame[] | undefined = replayBuffers.get(id)
			if (buffer != null) {
				for (let i = 0; i < frames.length; i++) {
					if (buffer.length >= 20000) { buffer.shift(); dropped = true }
					buffer.push(frames[i])
				}
			}
		}
		const runId = fieldString(data, 'runId')
		if (runId.length > 0) cursorOf(id).runId = runId
		// Rounds 分支 latestSeq=pass-1 全文件最大 seq（含未翻到的更早轮与任何新帧）。
		const latestRaw = data.latestSeq
		const latest: number = typeof latestRaw === 'number' ? latestRaw as number : 0
		// 空信封但流里有帧（旧内核无 user 帧的 Rounds 空窗）：标记给 rebuildHistory
		// 走 After 全量兜底，绝不降级成纯文本快照丢过程轨迹。
		if (!Array.isArray(events) || (events as LinkFrame[]).length === 0) {
			if (latest > 0) lastPageEmptyWithFrames.set(id, true)
		}
		// 【先消费再对齐游标】统一升序消费后游标本就停在最大已消费 seq；
		// 上抬 latest 是为了覆盖 live 帧与合帧窗口的重叠（去重兜底）。
		const buffered: LinkFrame[] | undefined = replayBuffers.get(id)
		if (buffered != null && buffered.length > 0) {
			buffered.sort((a: LinkFrame, b: LinkFrame): number => {
				const na: number = typeof a.eventSeq === 'number' ? a.eventSeq as number : 0
				const nb: number = typeof b.eventSeq === 'number' ? b.eventSeq as number : 0
				return na - nb
			})
			for (let i = 0; i < buffered.length; i++) safeConsumeFrame(id, buffered[i])
		}
		const cursor = cursorOf(id)
		if (!dropped && latest > cursor.lastSeq) cursor.lastSeq = latest
		if (data.hasMore === true) {
			// 还有更早的轮：游标=本页最早帧 seq，下页只取 < 它的轮。
			// 【code review P1】游标取「本页真实最小 seq」而非 data.firstSeq：
			// 合帧帧的 eventSeq 是该 run 的 max_seq（内核 DeltaRun::flush
			// session/mod.rs:1465-1467），页首恰为合帧帧时（maxBytes 截断把窗口
			// 头部切在 run 中间 / 无头流走全窗兜底）直接用 firstSeq 会让下一页
			// 把同一段正文重发一遍。合帧帧自带 seqs 数组，取 seqs[0]。
			// 零进展护栏：游标无效（病态流）时不再排翻页，保留已展示部分。
			const firstRaw = data.firstSeq
			const first: number = typeof firstRaw === 'number' ? firstRaw as number : 0
			const realFirst: number = Array.isArray(events) ? earliestSeqOf(events as LinkFrame[]) : 0
			const cursorSeq: number = realFirst > 0 ? realFirst : first
			if (cursorSeq > 0) {
				earlierCursors.set(id, cursorSeq)
				earlierMore.add(id)
				earlierTick.value += 1
			}
		}
		return !dropped
	} catch (_) {
		return false
	} finally {
		// 只在历史未被重建时撤缓冲：重建后的新页可能已建好缓冲，旧页迟到收尾不得清掉它
		if ((historyEpochs.get(id) ?? 0) === historyEpochAtStart) replayBuffers.delete(id)
	}
}

/** 更早轮按需加载一页（用户驱动，PC loadMoreMessages 同构）。
 *
 *  【2026-12-12 用户拍板：按用户消息分段，到顶才加载 · 取消自动翻完】
 *  旧实现 for(;;) 在首屏 3s 后把全部更早轮【后台自动翻完】：长会话每页一次
 *  WS 中转 RTT + 解压 + 影子渲染 + 整段前插，几十轮 = 十几页连环请求/渲染风暴，
 *  期间 UI 线程被占满——用户读最新消息时全程卡顿（本轮报障「消息加载还是很慢」
 *  的主因；实测内核单页 36ms、手机侧解压 45ms，瓶颈不在单页而在自动翻完的总量）。
 *  现在每次调用只拉【一页 EARLIER_PAGE_ROUNDS 轮】（内核按 user 帧切轮，页界
 *  无同轮分裂），由 UI 在用户上滑到顶 / 首屏没铺满视口时触发；hasMore 时
 *  保留游标等下一次触发，翻尽（或零进展护栏命中）才收口头部占位。
 *
 *  【为什么不能直接 consumeFrame】更早页的帧 seq 全部小于已展示历史的游标，
 *  单调去重游标会整页吞掉（P0 纪律不变）。也不能 unshift 到 conv.messages 后
 *  重放整个会话——运行中任务会闪断。做法：每页在【独立的临时会话】里用同一套
 *  consumeFrame 渲染成消息数组（historyReplay 标记 + 独立游标/轮状态），然后
 *  整段 splice 到真实会话头部。渲染目标与真实会话隔离，去重游标互不干扰。
 *
 *  【运行态防串轮】前插段尾部的 processing 占位收口后才入列（回放拿不到真实
 *  耗时，0 = 不伪造）；前插不触碰真实会话的 TurnState/textBufs/live 缓冲。 */
async function loadEarlierRounds(id: string): Promise<void> {
	if (earlierLoading.has(id)) return
	if (!earlierMore.has(id)) return
	earlierLoading.add(id)
	earlierLoadSeq += 1
	const token: number = earlierLoadSeq
	earlierLoadTokens.set(id, token)
	// 上一次的失败态随本次调用清掉：用户既然又点了一次，就该看到「在加载」而不是
	// 还挂着上一次的失败文案（否则成功重试后文案会停在失败态直到下次 bump）。
	earlierFailed.delete(id)
	earlierTick.value += 1
	const epoch: number = earlierEpoch
	try {
		if (epoch !== earlierEpoch) return
		const conv: Conversation | null = conversationOf(id)
		if (conv == null) return
		const beforeSeq: number | undefined = earlierCursors.get(id)
		if (beforeSeq == null || beforeSeq <= 0) return
		const q: string = 'sessionId=' + encodeURIComponent(id) + '&rounds=' + EARLIER_PAGE_ROUNDS.toString() + '&beforeSeq=' + beforeSeq.toString() + '&maxBytes=' + REPLAY_MAX_BYTES.toString()
		const body: ApiBody = await request('GET', '/web/chat/replay', q, '', rootOf(conv))
		if (epoch !== earlierEpoch) return
		if (!kernelOk(body)) {
			// 【code review P1 · 失败不得收口头部】sealEarlierHead 会把头部仍是
			// processing 的 AI 占位就地改成 done——那是「翻尽/翻页链终结」的语义。
			// 单页请求失败（超时/502/弱网）时翻页链并没有终结，用户还会再点，
			// 把头部占位提前定死会让【正在运行】的会话头部少一段过程。
			// 失败只保留已展示部分与游标，并置失败标记让入口换成可重试文案。
			earlierFailed.add(id)
			return
		}
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		const events = data.events
		const frames: LinkFrame[] = Array.isArray(events) ? (events as LinkFrame[]) : []
		// 【code review P1 · 前插失败不得推进游标】prependRoundsPage 有三条静默返回
		// （会话没了 / 段为空 / 代次过期），旧实现无条件推进游标，那一页（EARLIER_PAGE_ROUNDS 轮）会
		// 永久缺失且入口还显示「有更多」。只有真的前插成功（或本页确实无帧）才推进。
		const prepended: boolean = frames.length === 0 ? true : prependRoundsPage(id, frames, epoch)
		if (!prepended) {
			earlierFailed.add(id)
			return
		}
		if (data.hasMore !== true) {
			earlierMore.delete(id)
			earlierCursors.delete(id)
			earlierExhausted.add(id)
			earlierTick.value += 1
			sealEarlierHead(id, epoch)
			return
		}
		// 【code review P1 · 游标不能直接用 data.firstSeq】内核合帧投影会把一个
		// delta run 的 eventSeq 改写成该 run 的【最大】seq（session/mod.rs:1465-1467），
		// 而 firstSeq = bounds_of(events).0 = 页首事件的 eventSeq。页首恰好是合帧帧时
		// （maxBytes 截断把窗口头部切在 run 中间 / 无头流走全窗兜底），firstSeq 就是
		// run 的 max_seq，下一页 beforeSeq=max_seq 会把该 run 的成员行（seq 都 < max_seq）
		// 重新返回一遍 → 同一段正文在历史头部出现两次（影子前插跨页无去重）。
		// 改用「本页首帧的真实最小 seq」：合帧帧自带 seqs 数组，取 seqs[0]。
		const first: number = earliestSeqOf(frames)
		// 零进展护栏：hasMore=true 但游标推不动（病态流）时收口，不能死循环。
		// 中途收口也终结翻页链：earlierMore 清掉、exhausted 置位（入口 item 留在原位）。
		if (first <= 0) { earlierMore.delete(id); earlierCursors.delete(id); earlierExhausted.add(id); earlierTick.value += 1; sealEarlierHead(id, epoch); return }
		if (first >= beforeSeq) { earlierMore.delete(id); earlierCursors.delete(id); earlierExhausted.add(id); earlierTick.value += 1; sealEarlierHead(id, epoch); return }
		earlierCursors.set(id, first)
		// 还有更早轮：游标已推进，等下一次到顶/补页再拉一页
	} catch (_) {
		// 翻页失败保留已展示部分与游标：更早轮缺失不影响正文与 live 流。
		// 同 !kernelOk 分支：失败不是「翻尽」，不得收口头部 processing 占位。
		earlierFailed.add(id)
	} finally {
		// 【单飞防串代】只在令牌仍是自己时才删在途标记：设备切换清空后同 id 发起
		// 的新请求持有新令牌，旧请求 settle 时不得把新请求的标记误删。
		if (earlierLoadTokens.get(id) === token) {
			earlierLoadTokens.delete(id)
			earlierLoading.delete(id)
		}
		earlierTick.value += 1
	}
}

/** 一页帧里【真实的】最小 seq（下一页 beforeSeq）。
 *  合帧帧的 eventSeq 是该 run 的 max_seq（内核 DeltaRun::flush），直接当游标会让
 *  下一页把这个 run 的成员行重新返回一遍；合帧帧自带 seqs 数组，取 seqs[0] 才是
 *  这个 run 的真实起点。非合帧帧没有 seqs，退回 eventSeq。 */
function earliestSeqOf(frames: LinkFrame[]): number {
	let min: number = 0
	for (let i = 0; i < frames.length; i++) {
		const f = frames[i]
		const seqsRaw = (f as ApiBody)['seqs']
		let s: number = 0
		if (Array.isArray(seqsRaw) && (seqsRaw as unknown[]).length > 0) {
			const head = (seqsRaw as unknown[])[0]
			s = typeof head === 'number' ? head as number : 0
		}
		if (s <= 0) s = typeof f.eventSeq === 'number' ? f.eventSeq as number : 0
		if (s > 0 && (min === 0 || s < min)) min = s
	}
	return min
}

/** 当前会话是否还有更早的历史轮没拉（到顶自动加载的闸门；翻尽后转 false 不再发请求）。
 *  Set 非响应式：读它必须经 earlierTick（historyTick 同款），增删处都要 bump。 */
function earlierHasMore(id: string): boolean {
	earlierTick.value
	return earlierMore.has(id)
}

/** 当前会话是否正在拉一页更早历史（顶部转圈的唯一驱动；单飞，连点不重入） */
function earlierIsLoading(id: string): boolean {
	earlierTick.value
	return earlierLoading.has(id)
}

/** 最近一次「拉一页更早历史」是否失败。
 *  失败与「已翻到最早」必须可区分，否则弱网下用户会反复上滑反复空转。
 *  【2026-12-13】聊天页已无失败文案，此标记现仅供回归锁与调试使用。 */
function earlierIsFailed(id: string): boolean {
	earlierTick.value
	return earlierFailed.has(id)
}

/** 是否已翻到会话最早的轮（翻尽后置位，直到重建/切设备/删除）。
 *  【code review P1】翻尽瞬间 hasMore 转 false，若入口 item 随之 v-if 消失，
 *  列表首项被摘掉、scroll-anchoring 失去锚点，用户刚读完的那一屏会往上窜一截。
 *  用这个标记把 item 留在原位（不再换文案——2026-12-13 起无任何提示文字）。 */
function earlierIsExhausted(id: string): boolean {
	earlierTick.value
	return earlierExhausted.has(id)
}

/** 更早轮翻页代号：rebuildHistory / 设备切换自增，迟到页/迟到收口立即失效 */
let earlierEpoch: number = 0

/** 一页更早轮直接前插进真实会话（PC loadMoreMessages prepend 同构）。
 *
 *  【为什么不走真实会话的 consumeFrame】更早页帧 seq 全部小于已展示历史的
 *  单调去重游标，直接消费整页被吞（P0 纪律）。这里用影子会话（独立 id/游标/
 *  轮状态 + historyReplay 标记）借 consumeFrame 渲染出消息段，前插到真实会话
 *  头部——真实会话的 TurnState/textBufs/live 缓冲/游标全程不触碰，运行中任务
 *  无闪断。
 *
 *  【页界无同轮分裂】内核 rounds 以 user 帧为轮起点：每页头部必是 user 行
 *  （首帧无 user 的病态流除外），页尾 AI 轮与更早页之间隔着 user 边界。
 *  影子段渲染完把全部 processing AI 行就地收口（历史无真实耗时，meta 留空
 *  不伪造「已完成 Ns」），绝不把转圈占位前插进历史。
 *
 *  【返回值 · code review P1】返回是否真的前插成功。调用方据此决定是否推进翻页
 *  游标：会话已删 / 段为空 / 代次过期这三条静默返回都意味着「这一页没进历史」，
 *  无条件推进游标会让那一页（EARLIER_PAGE_ROUNDS 轮）永久缺失。 */
function prependRoundsPage(id: string, frames: LinkFrame[], epoch: number): boolean {
	const realConv: Conversation | null = conversationOf(id)
	if (realConv == null) return false
	const shadowId: string = id + EARLIER_SHADOW_SUFFIX
	const shadow: Conversation = {
		id: shadowId,
		title: '',
		workspace: realConv.workspace,
		pinned: false,
		updatedAt: 0,
		messages: [],
		bgTasks: []
	}
	conversations.value.push(shadow)
	historyReplay.add(shadowId)
	resetTurnState(shadowId)
	let segment: ChatMessage[] = []
	try {
		const sorted: LinkFrame[] = frames.slice(0)
		sorted.sort((a: LinkFrame, b: LinkFrame): number => {
			const na: number = typeof a.eventSeq === 'number' ? a.eventSeq as number : 0
			const nb: number = typeof b.eventSeq === 'number' ? b.eventSeq as number : 0
			return na - nb
		})
		// 【影子渲染用真实 id · review 修复】consumeFrame 内附件升级/steer 登记
		// 都以 sessionId 为键发 /web/chat/attachment/meta 请求（内核按会话目录解析）：
		// 传 shadowId 会让整段历史的附件请求全部打向不存在的「id#earlier」会话——
		// 长会话自动翻页 = 每页一批必败请求风暴（挤占 WS 链路，正是要修的慢），
		// 且缓存键/steer 键全带影子后缀永不复用。渲染目标仍由 conversationOf(shadowId)
		// 定位到影子数组，游标/轮状态按 shadowId 隔离；仅「对外身份」用真实 id。
		for (let i = 0; i < sorted.length; i++) safeConsumeFrame(shadowId, sorted[i], id)
		const shadowConv: Conversation | null = conversationOf(shadowId)
		if (shadowConv != null) segment = shadowConv.messages.slice(0)
	} finally {
		historyReplay.delete(shadowId)
		cursors.delete(shadowId)
		turnStates.delete(shadowId)
		dropTextBuf(shadowId)
		clearSteerResolved(shadowId)
		conversations.value = conversations.value.filter((item: Conversation): boolean => item.id !== shadowId)
	}
	if (segment.length === 0) return false
	// 段内 processing 占位统一收口：done(suspended) 等回放期不收口的尾条
	// 若原样前插，历史头部会挂一条永久「思考中」。
	// 【盖子必须同收 · 2026-11-27 孤儿盖子修复】只置 msg.status 不收批次盖子，
	// 段内 loading 盖子会带着计时起点前插进历史（batchLabel 每秒刷「正在执行中」）。
	// 影子会话即将销毁，settleLoadingHeadsOf 按盖子实体就地定格（不触碰 TurnState）。
	segment.forEach((msg: ChatMessage): void => {
		if (msg.role !== 'ai') return
		settleLoadingHeadsOf(msg)
		if (msg.status === 'processing') {
			if (msg.text.length === 0 && msg.blocks.length === 0) return
			msg.thinking = false
			msg.status = 'done'
			msg.meta = ''
		}
	})
	// 空占位（无正文无块）不前插：历史里夹空白气泡即「消息错乱」观感
	segment = segment.filter((msg: ChatMessage): boolean =>
		!(msg.role === 'ai' && msg.status === 'processing' && msg.text.length === 0 && msg.blocks.length === 0))
	if (segment.length === 0) return false
	const current: Conversation | null = conversationOf(id)
	if (current == null || epoch !== earlierEpoch) return false
	current.messages = segment.concat(current.messages)
	// 【页尾轮必须补正文 · 2026-12-12 S15 实锤缺陷】页尾那一轮后面没有 user 帧，
	// 触发不了 finishProcessingTail，走的是上面「就地收口」路径——而那条路径从不调
	// fillMissingFinalText。病态流（真机丢 text 帧 / 流被截断）下这一轮的正文就永久空白。
	// rounds=4 时首屏一次渲染多轮、末轮由 finishProcessingTail 收口所以不暴露；
	// rounds=1 后首屏只有末轮、所有历史轮都走这条路径，缺陷全面暴露。
	// 必须在 concat【之后】补：此时 msg 已并入真实会话，indexOf 才能定位到它前面的
	// user 行（回填按「本轮提问文本」锚定快照，缺提问文本就无法定位）。
	for (let i = 0; i < segment.length; i++) {
		const msg: ChatMessage = segment[i]
		if (msg.role !== 'ai' || msg.text.length > 0) continue
		fillMissingFinalText(id, msg)
	}
	return true
}

/** 更早轮翻尽/中止的兜底收口：头部若仍是 processing AI 占位（病态流首帧无
 *  user），就地收口，不留永久转圈。只认最新翻页代。
 *  【code review P1 · 运行态守卫】绝不收口【仍在运行】会话的头部：无头流（窗口内
 *  无 user 帧）走 After 兜底并手铺占位时，conv.messages[0] 本身就是当前 live 尾条，
 *  把它置 done + 收盖子会让后续 live 帧落到已终态消息上（运行中任务突然不更新）。
 *  本函数只在「翻尽」语义下调用，失败路径已不再调用它。 */
function sealEarlierHead(id: string, epoch: number): void {
	if (epoch !== earlierEpoch) return
	if (running.has(id) || isAttached(id)) return
	const conv: Conversation | null = conversationOf(id)
	if (conv == null || conv.messages.length === 0) return
	const head: ChatMessage = conv.messages[0]
	if (head.role === 'ai' && head.status === 'processing') {
		// 盖子同收（2026-11-27 孤儿盖子修复）：只置消息终态不收盖子，
		// 历史头部会残留每秒刷「正在执行中」的 loading 批次头
		settleLoadingHeadsOf(head)
		head.thinking = false
		head.status = 'done'
		head.meta = ''
	}
}

/** 运行态续流的退避重试（桌面 scheduleStreamingRecovery 同款：1s×2 封顶 30s）。
 *  旧实现 replayFrom 失败后什么都不做——「补帧失败保持占位」注释成立的前提是
 *  有人会再补，而 resumeRunning 只挂在链路 resumed 事件上：链路一直活着、
 *  只是某一页请求超时/502 时，缺的那段永远没人拉，占位「思考中」挂到任务结束。 */
const resumeRetryTimers: Map<string, number> = new Map<string, number>()
const resumeRetryCounts: Map<string, number> = new Map<string, number>()

function cancelResumeRetry(id: string): void {
	// 看门狗与重试同生命周期：所有终态/删除/设备切换都经本函数撤单
	cancelRunWatchdog(id)
	clearResumeRetryOnly(id)
}

/**
 * 只撤「补帧退避重试」，**绝不动运行看门狗**。
 *
 * 【2026-12-11 用户报障「不切后台、跑久了运行中信息也不再加载，只有顶部计时在跳」真因】
 * 旧实现只有 cancelResumeRetry 一个出口，而它在撤重试的同时把【运行看门狗】一起撤了。
 * 于是任何一次「补帧成功」都会把仍在运行的会话的 15s 兜底对账永久摘掉：
 *   onLinkResumed / 列表刷新（refreshConversations 收尾）/ 回前台 都会调 resumeRunning，
 *   只要那一次 catchUpFrames 拉全（绝大多数情况），看门狗就没了，且没有任何路径重武装它。
 * 之后 live 帧一旦漏收（gate 订阅断过、桌面旧版不建订阅、弱网丢帧），就再没有任何机制
 * 去发现「设备端已经又产出新帧 / 已经结束」——用户看到的就是消息不再加载、计时照跳。
 *
 * 补帧成功 ≠ 会话终态：只要会话仍在 running，看门狗就必须继续武装。
 */
function clearResumeRetryOnly(id: string): void {
	const timer: number | undefined = resumeRetryTimers.get(id)
	if (timer != null) {
		clearTimeout(timer)
		resumeRetryTimers.delete(id)
	}
	resumeRetryCounts.delete(id)
}

/** 补帧成功后的收尾：清退避计数；会话仍在跑就【必须】保证看门狗在位。 */
function afterCatchUpOk(id: string): void {
	clearResumeRetryOnly(id)
	if (running.has(id) && conversationOf(id) != null) armRunWatchdog(id)
}

function scheduleResumeRetry(id: string): void {
	if (resumeRetryTimers.has(id)) return
	const count: number = resumeRetryCounts.get(id) ?? 0
	const exp: number = count < 5 ? count : 5
	let delay: number = 1000
	for (let i = 0; i < exp; i++) delay *= 2
	if (delay > 30000) delay = 30000
	resumeRetryCounts.set(id, count + 1)
	resumeRetryTimers.set(id, setTimeout((): void => {
		resumeRetryTimers.delete(id)
		// 会话已结束/已删/设备已切换：不再补
		if (!running.has(id) || conversationOf(id) == null) {
			resumeRetryCounts.delete(id)
			return
		}
		catchUpFrames(id).then((ok: boolean): void => {
			// 【补帧成功 ≠ 会话终态】必须走 afterCatchUpOk：只清退避计数并保证
			// 看门狗在位，绝不能顺手把仍在运行会话的看门狗一起撤掉。
			if (ok) {
				afterCatchUpOk(id)
				return
			}
			if (running.has(id)) scheduleResumeRetry(id)
		})
	}, delay))
}

/** 对进行中的会话补帧（链路恢复 / 列表刷新后调用）；失败退避重试直到拉全。
 *  【只补已加载会话 · 2026-11-30】running 集合现在也包含「仅由列表行 running=true 标记、
 *  用户从未打开」的会话（侧栏转圈）。这类会话没有游标/历史，补帧只会白拉一次
 *  replay，且拉到 running=false 的旧快照时会把刚置起的侧栏转圈误熄灭。 */
function resumeRunning(): void {
	running.forEach((id: string): void => {
		if (!loaded.has(id)) return
		catchUpFrames(id).then((ok: boolean): void => {
			if (!ok && running.has(id)) scheduleResumeRetry(id)
			// 【补帧成功不得撤看门狗】旧实现这里调 cancelResumeRetry，把仍在运行的
			// 会话的 15s 兜底对账一起摘掉且永不重武装 —— 这正是「不切后台、跑久了
			// 运行中信息也不再加载，只有顶部计时在跳」的真因（见 clearResumeRetryOnly）。
			if (ok) afterCatchUpOk(id)
		})
	})
}

/* ---------------- 运行态看门狗 ---------------- */

/** 【为什么必须有看门狗 · 2026-11-24 用户报障「运行中任务进去一直卡住不动」】
 *  live 帧依赖桌面中转的 gate 订阅：旧版桌面端只对 POST body 里的 sessionId 建
 *  订阅，移动端打开会话的 GET replay 不建——done/error 帧永远到不了手机，
 *  running 残留、占位永久「思考中」。桌面端已同步修复（GET query 也 ensure），
 *  但线上旧版本桌面不会升级：移动端必须自己对账内核权威 running 态。
 *  周期 15s 一次 rounds=1 轻量探针（只在 running 集合非空时有定时器）。 */
const RUN_WATCHDOG_MS: number = 15000
const runWatchdogs: Map<string, number> = new Map<string, number>()

function armRunWatchdog(id: string): void {
	if (runWatchdogs.has(id)) return
	runWatchdogs.set(id, setTimeout((): void => {
		runWatchdogs.delete(id)
		if (!running.has(id) || conversationOf(id) == null) return
		const conv: Conversation | null = conversationOf(id)
		if (conv == null) return
		request('GET', '/web/chat/replay', 'sessionId=' + encodeURIComponent(id) + '&rounds=1&meta=1&maxBytes=' + REPLAY_MAX_BYTES.toString(), '', rootOf(conv)).then((body: ApiBody): void => {
			if (!running.has(id)) return
			if (kernelOk(body)) {
				const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
				if (data.running === true) {
					// 【仍在跑也必须拉增量 · 2026-11-24 三轮报障「运行中任务一直思考中」真因】
					// 旧版桌面中转只对 POST body 建 gate 订阅：手机 GET replay 不建 →
					// live 帧（正文/工具/done）一帧都到不了。此前看门狗只在「已结束」
					// 分支补帧，running 期间只是空转对账 → 手机上看电脑上发起的运行中
					// 任务永远「思考中」。这里周期把内核已落盘的新帧拉回来（After 分页
					// 单飞，游标续拉不重复），旧桌面组合下最多 15s 一批可见进度。
					catchUpFrames(id).then((ok: boolean): void => {
						if (!ok && running.has(id)) scheduleResumeRetry(id)
					})
				}
				if (data.running !== true) {
					// 设备端已结束但 done 帧没到：补最后一帧段并按 replay 收口。
					// 【失败必须续命 · review 修复】catchUpFrames 失败（某一页超时/502）
					// 时若就此返回，running 残留且再无人对账——「看门狗兜底」恰在
					// 最需要它的弱网场景失效。失败走退避重试；重试也不可靠（定时器
					// 可能被终态撤销后 running 又被置起），下一轮看门狗兜底再对账。
					catchUpFrames(id).then((ok: boolean): void => {
						if (!ok && running.has(id)) {
							scheduleResumeRetry(id)
							// 【先撤再武装】scheduleResumeRetry 的定时器可能先于本回调
							// 触发并成功收口（cancelResumeRetry 已清看门狗），此时再 arm
							// 会给已终态的会话留一个 15s 后的空转探针。重新对账前统一
							// 撤单，保证「终态 ⇒ 无看门狗」不变式。
							cancelRunWatchdog(id)
							armRunWatchdog(id)
						}
					})
					return
				}
			}
			// 仍在跑（或探针失败）：继续下一轮对账
			armRunWatchdog(id)
		}, (): void => {
			if (running.has(id)) armRunWatchdog(id)
		})
	}, RUN_WATCHDOG_MS))
}

function cancelRunWatchdog(id: string): void {
	const timer: number | undefined = runWatchdogs.get(id)
	if (timer != null) {
		clearTimeout(timer)
		runWatchdogs.delete(id)
	}
}

/* ---------------- 发送 / 停止 ---------------- */

function sendMessage(id: string, text: string, ready?: Promise<void>, attachments?: PendingAttachment[], onFail?: (text: string, atts: PendingAttachment[]) => void): boolean {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return false
	if (!gworkSignedIn().value) {
		toast('chat.loginRequired')
		return false
	}
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) {
		toast('chat.deviceRequired')
		return false
	}
	if (!devices.deviceOnline.value) {
		toast('chat.deviceOffline')
		return false
	}
	// 数据层兜底：processing 期间拒绝再发（UI 层已把发送按钮换成停止按钮）
	if (isProcessing(id)) {
		toast('chat.busySend')
		return false
	}
	const rawContent: string = text.trim()
	const atts: PendingAttachment[] = attachments != null ? attachments : []
	if (rawContent.length === 0 && atts.length === 0) return false
	// 信封体积预检：附件 base64 + 正文超 15MiB 会越 admin 16MiB 帧限直接关 WS，
	// 必须在进入乐观状态之前明确拒绝（草稿/附件由调用方保留）
	if (!inputWithinBudget(rawContent, atts)) return false
	// 技能 slash 前缀（桌面同构："/<id> " + 正文，展示名不上 wire）。
	// 【消费时机】只有正文非空才注入前缀（纯附件消息发 "/id " 空命令是误消费）；
	// 选择清除推迟到内核受理成功之后——失败/busy 时技能选择必须还在（P1）。
	const env = useRunEnv()
	const selectedSkillsAtSend: string[] = env.selectedSkills.value
	const prefix: string = rawContent.length > 0 ? skillPrefix() : ''
	const content: string = prefix + rawContent
	// 乐观气泡展示用户原文（不含 slash 前缀）；纯附件消息用占位文案（与 user 帧同口径）
	const displayContent: string = rawContent.length > 0 ? rawContent : attachPlaceholder(atts)
	const userMsg: ChatMessage = emptyChatMessage(nextMsgId(), 'user', displayContent, 'done', false, false)
	// 本端图片附件直接内联 dataUrl（发送时已在手）：即时可见，无需回放升级
	atts.forEach((a: PendingAttachment): void => {
		if (a.type === 'image' && a.dataBase64.length > 0) {
			userMsg.imageUrls.push('data:image/' + (a.mime.length > 0 ? a.mime : 'jpeg') + ';base64,' + a.dataBase64)
		}
	})
	conv.messages.push(userMsg)
	advanceLocalRun(id)
	conv.updatedAt = Date.now()
	// 登记本端发出的文本：live 流的 user 回显按这条精确去重（不再全文匹配历史）。
	// 内核 user 帧 text 是带前缀的 wire 文本，登记 wire 口径才能对上。
	pendingUserEcho.set(id, content.length > 0 ? content : displayContent)
	// 本端这次发送的身份标识：内核会把 user 帧广播给该设备的所有客户端
	//（PC 端才能看到手机发的话），回显帧带回这个 id → 按身份跳过自己的气泡。
	// 与 pendingUserEcho 并存：旧设备端不回传 id 时仍走文本兜底。
	const clientMsgId: string = 'm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
	pendingClientMsgId.set(id, clientMsgId)
	// 乐观 user 行与本次发送身份绑定：busy/失败回滚按 id 精确定位，
	// 不再拿 wire 文本（含 slash 前缀）与展示文本比对——那必然失配（P1）
	optimisticUserId.set(clientMsgId, userMsg.id)
	const aiMsg: ChatMessage = emptyChatMessage(nextMsgId(), 'ai', '', 'processing', true, false)
	conv.messages.push(aiMsg)
	resetTurnState(id)
	const state: TurnState = turnStateOf(id)
	state.startedAt = Date.now()
	// 先占 running：连接期间 UI 立即出停止按钮，且防重复发送
	markRunning(id, true)
	// 看门狗从发送起就 armed：done 帧丢失（旧桌面中转/链路抖动）时对账收口
	armRunWatchdog(id)
	const cursor = cursorOf(id)
	cursor.startedAt = Date.now()
	// 【不要清零 lastSeq】旧实现每轮发送都把游标打回 0，断线重连 / probeRunning 走
	// replayFrom(lastSeq) 时会把整个 stream 文件重放一遍 → 历史成对重复、顺序错乱。
	// 新会话游标本就是 0，已有历史时必须保留（上一轮帧已全部消费到）。
	cursor.runId = ''
	onFrame(id, (sessionId: string, frame: LinkFrame): void => {
		handleStreamFrame(sessionId, frame)
	})
	const root: string = rootOf(conv)
	const payload: ApiBody = { sessionId: id, input: content, accessMode: accessModeNow(), clientMessageId: clientMsgId }
	// 本会话当前选中的模型随消息一并上桥（与桌面 postChatInput 同构：`formData.append('model', ...)`）。
	// 内核一轮 run 的模型解析第一档就是请求字段（req → 内存 models/select 记录 → context.json
	// → 全局默认）。缺这个字段时只能靠内核内存里的 models/select 记录：内核重启后那张表是空的，
	// select 请求丢包/晚到也补不上 —— 界面显示三方、这一轮却跑在 defaultModel（官方 minimax）上。
	// 用 modelValueForSession(id) 而不是 env.modelValue：后者是**当前激活会话**的值，切会话后
	// 模型回读还没回来时它仍是上一个会话的模型，拿它顶上就是把别的会话的模型套到这一轮上。
	const modelNow: string = modelValueForSession(id)
	if (modelNow.length > 0) payload['model'] = modelNow
	// v1.1 内联附件：base64 随 JSON body 上桥，内核走与桌面 multipart 相同的落盘+注入
	if (atts.length > 0) {
		const rows: ApiBody[] = []
		atts.forEach((a: PendingAttachment): void => {
			rows.push({ name: a.name, type: a.type, dataBase64: a.dataBase64 })
		})
		payload['attachments'] = rows
	}
	const setup: Promise<unknown> = ready != null
		? ensureConnected(devices.activeDeviceId.value).then((): Promise<unknown> => ready as Promise<unknown>)
		: ensureConnected(devices.activeDeviceId.value)
	// 失败回填闭包：把「当时实际发送的正文与附件」交还调用方（页面回填草稿/附件列），
	// 技能选择一并恢复——链路抖一下不能让用户拍的照/选的文件/选的技能全白选。
	const restore = (): void => {
		// 多选快照仅在发送后未被改动时回填：用户失败后已另选技能，不能拿旧快照覆盖
		if (prefix.length > 0 && env.selectedSkills.value.length === 0) {
			env.restoreSelectedSkills(selectedSkillsAtSend)
		}
		if (onFail != null) onFail(rawContent, atts)
	}
	setup.then((): Promise<ApiBody> => {
		return request('POST', '/web/chat/input', '', JSON.stringify(payload), root)
	}).then((body: ApiBody): void => {
		if (!kernelOk(body)) {
			failSend(id, fieldString(body, 'description'), clientMsgId)
			restore()
			return
		}
		// 忙时 data:"busy"（他端同会话在跑）：本轮 input 未受理（消息不落设备端），
		// 但设备端正有进行中的轮次——接上它的 live 流并 replay 补帧（继续任务场景），
		// 而不是只弹提示后留一个空白会话。
		if (typeof body.data === 'string' && body.data === 'busy') {
			toast('chat.busySend')
			// 【先清 running】sendMessage 早在连接前就 markRunning(id)；probeRunning 开头
			// `if (running.has(id)) return`，不清就会立刻空转返回：既不补帧、也不撤销本轮
			// 乐观插入的 user 行与 AI 占位，running 永久残留（后续连发送都发不出去）。
			unmarkRunning(id)
			cancelRunWatchdog(id)
			pendingUserEcho.delete(id)
			pendingClientMsgId.delete(id)
			const busyConv: Conversation | null = conversationOf(id)
			if (busyConv != null) rollbackOptimisticSend(busyConv, clientMsgId)
			restore()
			probeRunning(id)
			return
		}
		loaded.add(id)
		// 受理成功才消费技能选择（一次一消费，后续轮次不重复注入）；
		// 发送后用户若已另选技能（数组已变），不清——不吞掉用户的新选择
		if (prefix.length > 0 && env.selectedSkills.value.join('|') === selectedSkillsAtSend.join('|')) {
			env.clearSelectedSkills()
		}
		optimisticUserId.delete(clientMsgId)
	}, (err: any): void => {
		failSend(id, err instanceof Error ? err.message : '', clientMsgId)
		restore()
	})
	return true
}



/** 撤销 sendMessage 本地乐观插入的 user 行与 AI 占位（busy/未受理时用）。
 *  设备端没有落这条 input，留着会出现「界面有提问、历史里没有」的错位。
 *  【按行 id 定位，不按文本】wire 文本含 slash 前缀/附件占位改写，与乐观行的
 *  展示文本必然不等——旧实现文本精确比对在技能/纯附件消息上必失配，残留假气泡。 */
function rollbackOptimisticSend(conv: Conversation, clientMsgId: string): void {
	const rowId: string | undefined = optimisticUserId.get(clientMsgId)
	optimisticUserId.delete(clientMsgId)
	if (rowId == null) return
	const msgs: ChatMessage[] = conv.messages
	for (let i = msgs.length - 1; i >= 0; i--) {
		if (msgs[i].id !== rowId || msgs[i].role !== 'user') continue
		// 紧随其后的空 AI 占位一并撤掉（本轮未受理，占位没有对应的流）
		if (i + 1 < msgs.length) {
			const ai: ChatMessage = msgs[i + 1]
			if (ai.role === 'ai' && ai.status === 'processing' && ai.text.length === 0 && ai.blocks.length === 0) {
				msgs.splice(i, 2)
				return
			}
		}
		msgs.splice(i, 1)
		return
	}
}

function failSend(id: string, detail: string, clientMsgId?: string): void {
	unmarkRunning(id)
	cancelResumeRetry(id)
	// 发送失败：撤销 echo 登记，否则用户下次重发同文时回显会被误吞
	pendingUserEcho.delete(id)
	pendingClientMsgId.delete(id)
	const conv: Conversation | null = conversationOf(id)
	if (conv != null) {
		// 本轮未受理：乐观 user 行 + 空 AI 占位整体撤销（正文/附件由 restore 回填输入区），
		// 不再留一条「设备端没见过」的提问在界面上。
		if (clientMsgId != null) {
			rollbackOptimisticSend(conv, clientMsgId)
		} else {
			const last: ChatMessage | null = lastAiMessage(conv)
			if (last != null && last.status === 'processing') {
				last.thinking = false
				last.status = 'stopped'
				last.meta = detail.length > 0 ? detail : t('chat.metaError')
			}
		}
	}
	toast('chat.sendFailed')
}

/** 手动停止：interrupt form sessionId&runId；turn_changed 用返回 runId 重试一次 */
function stopMessage(id: string): void {
	if (!isProcessing(id)) return
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) return
	const cursor = cursorOf(id)
	const root: string = rootOf(conv)
	const doInterrupt = (runId: string): Promise<ApiBody> => {
		const form: string = 'sessionId=' + encodeURIComponent(id) + '&runId=' + encodeURIComponent(runId)
		return request('POST', '/web/chat/interrupt', '', form, root, 'application/x-www-form-urlencoded')
	}
	ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
		return doInterrupt(cursor.runId)
	}).then((body: ApiBody): Promise<ApiBody> => {
		if (!kernelOk(body)) return Promise.resolve(body)
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		if (fieldString(data, 'status') === 'turn_changed') {
			const authoritative = fieldString(data, 'runId')
			cursor.runId = authoritative
			return doInterrupt(authoritative)
		}
		return Promise.resolve(body)
	}).then((_body: ApiBody): void => {
		markStopped(id)
	}, (_err: any): void => {
		// 中断请求失败也落本地停止态：用户意图明确，设备端 done 帧若再来会被状态守卫忽略
		markStopped(id)
	})
}

/** 终止单个后台任务（面板行 🗑）：POST /web/chat/bg/kill，表单 sessionId=<owner 会话> & taskKey。
 *  与 interrupt 同一内核中转通道（gwork-link request）；内核按 owner 会话校验归属（403）。
 *  data.status：killed → 行标 killed=true + status=done（文案「已终止」，后续 bg_done(-1) /
 *  agent_end(success:false) 不得覆盖）；not_found → toast「任务已结束」并定格 reject；
 *  非 200 / 网络失败 → toast「终止后台任务失败」，行保持 running（用户可重试）。
 *  不等配对帧就本地定格：让 🗑 立刻消失、防连点；kill 在途（killing）时行保持可终止语义。 */
function killBgTask(id: string, taskKey: string): void {
	if (taskKey.length === 0) return
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	let target: BgTaskRow | null = null
	const tasks: BgTaskRow[] = bgTasksOf(conv)
	for (let i = 0; i < tasks.length; i++) {
		if (tasks[i].key === taskKey) target = tasks[i]
	}
	if (target == null) return
	const row: BgTaskRow = target as BgTaskRow
	if (row.status !== 'loading' || row.killing) return
	/* 点击即本地置「已终止」（codereview P2-3）：内核 cancel 后 bg_done / agent_end(success:false)
	   会紧随到达，先于 HTTP 应答——若不先标 killed，那两帧会把行改写成 reject。 */
	row.killed = true
	row.killing = true
	/* 实际发给内核的查表键：子代理行优先 args.bgKey（task-<id>），为空退回 key。 */
	const killKey: string = row.killKey.length > 0 ? row.killKey : row.key
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) {
		row.killing = false
		row.killed = false
		return
	}
	const root: string = rootOf(conv)
	const form: string = 'sessionId=' + encodeURIComponent(id) + '&taskKey=' + encodeURIComponent(killKey)
	ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
		return request('POST', '/web/chat/bg/kill', '', form, root, 'application/x-www-form-urlencoded')
	}).then((body: ApiBody): void => {
		row.killing = false
		if (!kernelOk(body)) {
			// 终止失败：回滚为运行中（status 由配对帧收口；若配对帧已先到则 status 已非 loading，不回滚）
			row.killed = false
			if (row.status === 'loading') toast('chat.bg_task_kill_failed')
			return
		}
		const data: ApiBody = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		const killed: boolean = fieldString(data, 'status') === 'killed'
		if (killed) {
			row.status = 'done'
			row.endedAt = Date.now()
			row.killed = true
			return
		}
		// not_found：任务在本端不知情时已结束。若配对帧尚未到（无 bg_done 的旧内核 / 子代理），定格「任务已结束」
		row.killed = false
		if (row.status === 'loading') {
			row.status = 'reject'
			row.endedAt = Date.now()
		}
		toast('chat.bg_task_not_found')
	}, (_err: any): void => {
		row.killing = false
		row.killed = false
		if (row.status === 'loading') toast('chat.bg_task_kill_failed')
	})
}

function markStopped(id: string): void {
	unmarkRunning(id)
	cancelResumeRetry(id)
	clearPendingEcho(id)
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	closeBatch(conv, true)
	const last: ChatMessage | null = lastAiMessage(conv)
	if (last != null && last.status === 'processing') {
		last.status = 'stopped'
		last.thinking = false
		last.meta = t('chat.metaStopped')
		const elapsed: number = cursorOf(id).startedAt > 0 ? Math.max(1, Math.round((Date.now() - cursorOf(id).startedAt) / 1000)) : 1
		compactTurn(last, turnStateOf(id), elapsed, 'stopped')
		// 【code review 收敛 · 收口路径对称】done / error / finishProcessingTail / replayFrom
		// 四条收口都补拉快照正文，唯独手动停止不补——真机丢 text 帧后手动停止会永久空正文。
		// 错误/交互卡锚点由 fillMissingFinalText 自身守卫拦住（预期态空正文不补）。
		fillMissingFinalText(id, last)
		// 手动停止＝本轮落定：设备端在途帧不得再开计时盖子（终态闸门）
		turnStateOf(id).runSettled = true
	}
	settleOrphanLids(conv)
	conv.updatedAt = Date.now()
}

/* ---------------- 交互卡作答（ask / 审批） ---------------- */

/** 找到挂起中的交互卡（按 actionId 精确定位，缺 id 时取本会话最后一张未闭环卡）。
 *  跨轮扫描是必要的：审批卡可能落在上一轮的尾气泡上（挂起结束本轮），
 *  桌面端按 DOM 全局查 .hitl-pending 同口径。 */
function pendingInteractBlock(conv: Conversation, actionId: string): ChatBlock | null {
	let hit: ChatBlock | null = null
	for (let i = conv.messages.length - 1; i >= 0; i--) {
		const msg: ChatMessage = conv.messages[i]
		for (let j = msg.blocks.length - 1; j >= 0; j--) {
			const item: ChatBlock = msg.blocks[j]
			if (item.kind !== 'notice' || item.status !== 'warn') continue
			if (item.interact !== 'hitl' && item.interact !== 'question') continue
			if (actionId.length > 0) {
				if (item.actionId === actionId) return item
				continue
			}
			if (hit == null) hit = item
		}
	}
	return hit
}

/** 把作答态组装成内核要的 answers 数组（契约 §3.4 / 桌面 buildQuestionAnswersPayload）：
 *  未作答的题按 skipped=true 提交，保证数组长度恒等于题数，不错位。 */
function buildAskAnswersPayload(block: ChatBlock): string {
	const rows: ApiBody[] = []
	for (let i = 0; i < block.questions.length; i++) {
		const q: AskQuestion = block.questions[i]
		const a: AskAnswer | null = i < block.answers.length ? block.answers[i] : null
		const answered: boolean = a != null && askAnswered(a)
		const item: ApiBody = {
			index: i,
			text: answered ? (a as AskAnswer).text : '',
			skipped: !answered,
			custom: answered && (a as AskAnswer).custom
		}
		// texts 只在多选题且确有内容时入表：单选协议零改动，旧内核只读 text 也拿得到完整语义
		if (answered && q.multiSelect) {
			const texts: string[] = []
			const labels: string[] = (a as AskAnswer).selectedLabels
			for (let k = 0; k < labels.length; k++) {
				if (labels[k].length > 0) texts.push(labels[k])
			}
			const sup: string = (a as AskAnswer).supplement.trim()
			if (sup.length > 0) texts.push(sup)
			if (texts.length > 0) item['texts'] = texts
		}
		rows.push(item)
	}
	return JSON.stringify({ answers: rows })
}

/** 交互卡提交的统一入口（问答与审批共用）：
 *  - 会话级流式态先就位（内核恢复轮会立刻吐帧，晚订阅会漏开头）；
 *  - 不带 input 键：内核靠它的存在性区分「新一轮」与「续轮」（chat_input is_resume）；
 *  - 失败回退：解除 submitting 并保留用户已填内容，否则卡片永久禁用而任务永不恢复。
 *  payload 只放本次要提交的字段（questionAnswer 或 hitlAction + actionId）；
 *  onOk 是成功回调——审批侧靠它做本地闭环（本端先显示「已同意」/「已拒绝」原文，
 *  内核随后广播的 hitl_released 帧只对【仍待审批态】的卡生效，不覆写它；
 *  帧的真正受众是【他端】同会话还挂着这张卡的客户端）。 */
function submitInteract(id: string, block: ChatBlock, payload: ApiBody, onOk?: () => void): void {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null || block.submitting) return
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) {
		toast('chat.deviceRequired')
		return
	}
	if (!devices.deviceOnline.value) {
		toast('chat.deviceOffline')
		return
	}
	advanceLocalRun(id)
	block.submitting = true
	block.submitError = ''
	// 恢复轮立刻进入流式态：resume 一开始就吐 reason/text 帧，等响应回来再置态会漏开头
	markRunning(id, true)
	// 挂起期 done 已置 runSettled（防挂起等待期迟到帧开计时盖子）：恢复即作废，
	// 否则续跑的过程帧被终态闸门全丢（resume 后过程区空白）
	turnStateOf(id).runSettled = false
	armRunWatchdog(id)
	const cursor = cursorOf(id)
	cursor.startedAt = Date.now()
	// 【不清 runId】内核 spawn_resume 沿用原 runId（mod.rs:2807-2814 注释钉死），
	// 清掉它会让「提交后立刻点停止」带着空 runId 去 interrupt，停不掉续跑。
	// 帧链到达时 consumeFrame 会用帧上的 runId 覆写，无需预清。
	onFrame(id, (sessionId: string, frame: LinkFrame): void => {
		handleStreamFrame(sessionId, frame)
	})
	const root: string = rootOf(conv)
	const body: ApiBody = { sessionId: id }
	Object.keys(payload).forEach((key: string): void => {
		body[key] = payload[key]
	})
	ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
		return request('POST', '/web/chat/input', '', JSON.stringify(body), root)
	}).then((res: ApiBody): void => {
		if (kernelOk(res)) {
			if (onOk != null) onOk()
			return
		}
		failInteract(id, block, fieldString(res, 'description'))
	}, (err: any): void => {
		failInteract(id, block, err instanceof Error ? err.message : '')
	})
}

/** 提交失败回退：卡片回到可编辑态（按钮/选项可再点），答案原样保留，
 *  并在卡内显示失败原因（410/409 迟到点击与网络错误同走此路）。 */
function failInteract(id: string, block: ChatBlock, detail: string): void {
	block.submitting = false
	block.submitError = detail.length > 0 ? detail : t('chat.interact.submitFailed')
	// 409/网络失败：内核没有消费挂起、也没有续跑，撤销 submitInteract 预置的运行态。
	// 但若在途期间已有续跑帧到达（尾条 processing 且有内容），说明设备端其实在跑
	//（例如另一台客户端先批了），此时保留 running 让 done 帧正常收口。
	const conv: Conversation | null = conversationOf(id)
	if (conv != null) {
		const msg: ChatMessage | null = lastAiMessage(conv)
		if (msg != null && msg.status === 'processing' && msg.blocks.length === 0 && msg.text.length === 0) {
			msg.status = 'done'
			msg.thinking = false
			unmarkRunning(id)
			cancelRunWatchdog(id)
		} else if (msg == null) {
			unmarkRunning(id)
			cancelRunWatchdog(id)
		}
	} else {
		unmarkRunning(id)
		cancelRunWatchdog(id)
	}
}

/** 提交成功后的本地闭环。
 *
 *  【为什么审批仍要本地闭环】内核 `handle_hitl_action` 自 2026-11 起也广播
 *  hitl_released（此前只有切 full 一处发送点；手机批准后桌面卡永远停在待审批）。
 *  但本端不等帧：提交已 200 代表挂起被消费，帧到达时分支按「卡仍待审批」幂等跳过，
 *  不会覆写这里的「已同意/已拒绝」原文。
 *
 *  问答侧 question_answered 内核确实会广播（mod.rs:2497-2502），但仍先本地闭环：
 *  提交已 200 代表挂起态被消费，等帧只会让用户多等一个网络往返才看到反应；
 *  帧到达时 consumeFrame 会幂等地把同一张卡再置一次 resolved。 */
function resolveInteract(id: string, block: ChatBlock, resolvedText: string): void {
	block.submitting = false
	block.submitError = ''
	block.interact = 'resolved'
	block.status = 'done'
	block.resolvedText = resolvedText.length > 0 ? resolvedText : t('chat.interact.resolved')
	// 【绝不能清 running】内核收到作答/审批后立即 spawn_resume 续跑（同一 runId），
	// submitInteract 已把会话置回 running 接流。这里若 running.delete：
	// ① 恢复段开头几帧命中「非运行态 + 尾条 stopped」守卫被整段丢弃；
	// ② ensureStreamingTail 把恢复段并进已折叠的上一轮 → Compact 摘要不更新、
	//    过程行被藏进旧批次，用户看到「答完了但回答不见了」。
	// 运行态由续跑自己的 done/error 帧收口（consumeFrame），与桌面端同口径。
	const conv: Conversation | null = conversationOf(id)
	if (conv != null) {
		const msg: ChatMessage | null = lastAiMessage(conv)
		if (msg != null) {
			msg.meta = ''
			/* 【续跑段并回卡所在尾条 · 2026-11-28】旧实现「尾条已被挂起 done 收成终态 → 重新开
			   一条流式尾条」：续跑段落进【新 AI 消息】，卡留在上一条——「上条盖子 → 卡 →
			   下条盖子」三段竖排，与 PC「同一气泡内按锚点分段」不同。改为把卡所在尾条翻回
			   processing 并清掉挂起收口时生成的 Compact 摘要（续跑段 done 重算）。
			   【code review 补洞 · 挂起前正文丢失】msg.text 是挂起收口 promoteLastTextSegment
			   提升出来的最终正文（原段块已移除）：只翻 status 的话，续跑收口再提升 blocks 里
			   最后一段并覆写 msg.text，挂起前的回答被顶掉。与 question_answered 帧分支
			   同口径：把挂起前正文还原成 text 段块插回卡【之前】，留在过程区随 Compact 折叠。 */
			const state: TurnState = turnStateOf(id)
			if (msg.status !== 'processing') {
				const priorFinal: string = msg.text
				msg.status = 'processing'
				msg.thinking = false
				msg.summary = ''
				msg.compactOpen = false
				msg.counts = { tools: 0, reasons: 0, agents: 0, batches: 0, texts: 0 }
				state.texts = 0
				// 【2026-11-28 问答卡压正文】与 question_answered 帧分支同口径：
				// 翻回 processing 必须清 msg.text；段仍在 blocks 原位时不重复插
				msg.text = ''
				if (hasVisibleContent(priorFinal) && !msg.blocks.some((item: ChatBlock): boolean =>
					item.kind === 'text' && item.body === priorFinal)) {
					let at: number = msg.blocks.length
					for (let i = 0; i < msg.blocks.length; i++) {
						if (msg.blocks[i].interact.length > 0) { at = i; break }
					}
					const restored: ChatBlock = emptyBlock('text', t('chat.segment.answer'), 'edit')
					restored.id = 'text:' + nextBlockId()
					restored.body = priorFinal
					restored.preview = previewOf(priorFinal, false)
					restored.status = 'done'
					restored.process = true
					msg.blocks.splice(at, 0, restored)
					state.texts = 1
				}
			}
			/* 【交互卡是批次边界】本端作答与帧闭环同口径：清掉【卡前】批次上下文，续跑段
			   首个过程帧开新盖子，卡前/卡后各成一段按顺序折叠。
			   【code review 补洞 · 竞态孤儿盖子】内核「作答即广播 question_answered」且
			   spawn_resume 立刻吐帧，帧可能【先于 HTTP 响应】到达——那条帧分支已清过批次，
			   续跑首个过程帧经 ensureProcessBatch 开出的【新盖子】此刻 batchOpen=true。
			   这里无条件清 state 会让它成孤儿（无人收口 → 永久「正在执行中」）。
			   判据：尾条上还有 loading 盖子 = 续跑段已经开跑，state 属于新盖子，不动。 */
			const lidOpen: boolean = msg.blocks.some((item: ChatBlock): boolean =>
				item.kind === 'batch' && item.status === 'loading')
			if (!lidOpen) {
				state.batchId = ''
				state.batchOpen = false
				state.batchStartedAt = 0
			}
			// 正文段上下文作废：续跑首个 text 帧不得复用指向卡前段的 textKey
			state.textKey = ''
		}
	}
}

/** 审批：approve / reject。actionId 为空不入表——内核据此区分「严格校验」与
 *  「旧前端降级」两种模式，补空串会让无 id 的旧快照任务永远批不动。 */
function approveHitl(id: string, actionId: string, approved: boolean): void {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const block: ChatBlock | null = pendingInteractBlock(conv, actionId)
	if (block == null || block.interact !== 'hitl') return
	const payload: ApiBody = { hitlAction: approved ? 'approve' : 'reject' }
	if (actionId.length > 0) payload['actionId'] = actionId
	// 不等帧（内核现在也广播 hitl_released，但帧可能晚于 HTTP 响应），成功后由 submitInteract 回调闭环
	submitInteract(id, block, payload, (): void => {
		// 【2026-12-10 用户报障「审了啥都不知道」】本端提交成功即写决策（他端作答走帧分支），
		// 否则已闭环卡只回显一行「已同意执行」，命令原文/工具名全丢。
		block.hitlDecision = approved ? 'approved' : 'rejected'
		resolveInteract(id, block, t(approved ? 'chat.interact.approved' : 'chat.interact.rejected'))
		// resolveInteract 一律置 done（问答/审批共用入口）；拒绝必须置回 reject，
		// 否则闭环卡与「已同意」在视觉上无法区分（红点/文案全靠它）。
		block.status = approved ? 'done' : 'reject'
	})
}

/** 问答：把整卡的作答态一次提交（逐题答完或跳过都走这一条）。
 *  没有任何内容时直接拒绝：内核会 409（No pending question），界面上却是「点了没反应」。 */
function answerQuestion(id: string, actionId: string): void {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const block: ChatBlock | null = pendingInteractBlock(conv, actionId)
	if (block == null || block.interact !== 'question') return
	let filled: boolean = false
	for (let i = 0; i < block.answers.length; i++) {
		if (askAnswered(block.answers[i])) filled = true
	}
	if (!filled) {
		toast('chat.interact.answerRequired')
		return
	}
	const payload: ApiBody = { questionAnswer: buildAskAnswersPayload(block) }
	if (actionId.length > 0) payload['actionId'] = actionId
	// 回显文案取本地作答态（内核 question_answered 帧也会带 answers，到达时会覆写成权威值）。
	// 记录行同样从本地作答态生成：提交成功即刻就是 PC 同款「我的回答」记录卡，
	// 不等帧（帧到达时 askRecordItemsOf 幂等覆写）。
	const echo: string = localAnswersEcho(block)
	const recordItems: AskRecordItem[] = askRecordItemsFromAnswers(block)
	submitInteract(id, block, payload, (): void => {
		resolveInteract(id, block, echo)
		// resolveInteract 不动 resolvedItems；这里补上结构化记录行
		// （它只在 interact==='question' 时计算，此时卡仍是 question 角色，顺序不能颠倒）
		block.resolvedItems = recordItems
	})
}

/** 本地作答态 → 回显串（「a / b」）。 */
function localAnswersEcho(block: ChatBlock): string {
	let echo: string = ''
	for (let i = 0; i < block.answers.length; i++) {
		const text: string = block.answers[i].text.trim()
		if (text.length === 0) continue
		echo = echo.length > 0 ? echo + ' / ' + text : text
	}
	return echo
}

/** 更新某题的作答态（UI 层选项点击 / 自由输入 / 跳过都走它）。
 *  单选：点已选中的项=取消；有补充时取消选项降级为纯自定义答案（不丢用户写的字）。
 *  多选：accumulate 语义，再点已选项移出，每点一次不推进光标。 */
function setQuestionAnswer(id: string, actionId: string, index: number, patch: AskAnswer): void {
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	const block: ChatBlock | null = pendingInteractBlock(conv, actionId)
	if (block == null || block.interact !== 'question') return
	if (index < 0 || index >= block.answers.length) return
	const next: AskAnswer = {
		index: index,
		text: patch.text,
		selectedLabel: patch.selectedLabel,
		selectedLabels: patch.selectedLabels,
		supplement: patch.supplement,
		skipped: patch.skipped,
		custom: patch.custom,
		answered: patch.text.trim().length > 0
	}
	block.answers[index] = next
	block.submitError = ''
}

/* ---------------- 会话管理 ---------------- */

function setActive(id: string): void {
	activeConvId.value = id
	const env = useRunEnv()
	const conv: Conversation | null = conversationOf(id)
	env.bindSession(id, conv != null ? rootOf(conv) : '')
	loadMessages(id)
}

function createConversation(workspace: string, firstText?: string): { id: string; ready: Promise<void> } {
	const conv: Conversation = {
		id: newConvId(),
		title: firstText != null && firstText.length > 0 ? titleFromText(firstText) : t('conv.newChat'),
		workspace: workspace,
		pinned: false,
		updatedAt: Date.now(),
		messages: [],
		bgTasks: []
	}
	conversations.value = [conv].concat(conversations.value)
	activeConvId.value = conv.id
	// 本地即视为已加载：历史拉取会把乐观渲染的用户消息冲掉
	loaded.add(conv.id)
	// 对齐桌面端 inheritSelectionToSession：先保留首页选择，再在首次 input 前绑定到新会话。
	// currentConfig() 返回内核原始码（模型 name / 思考码 / 上下文 token 数），不再传 i18n 展示名。
	const env = useRunEnv()
	const inherited: ModelConfig = env.currentConfig()
	// 第三参 true = 新建会话继承欢迎态档位；setActive 切已有会话【不得】传 true（权限不扩散）。
	const root: string = workspace === DEFAULT_WORKSPACE ? '' : workspace
	env.bindSession(conv.id, root, true)
	const ready: Promise<void> = inheritSelectionToSession(conv.id, inherited, root)
	return { id: conv.id, ready }
}

function renameConversation(id: string, title: string): void {
	const trimmed: string = title.trim()
	if (trimmed.length === 0) return
	const conv: Conversation | null = conversationOf(id)
	if (conv == null) return
	conversations.value = conversations.value.map((item: Conversation): Conversation => {
		if (item.id !== id) return item
		return { id: item.id, title: trimmed, workspace: item.workspace, pinned: item.pinned, updatedAt: item.updatedAt, messages: item.messages, bgTasks: item.bgTasks }
	})
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) return
	// 内核 RenameForm：label 为主字段（title 兼容），root 路由项目目录
	const form: string = 'sessionId=' + encodeURIComponent(id) + '&label=' + encodeURIComponent(trimmed) + '&root=' + encodeURIComponent(rootOf(conv))
	ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
		return request('POST', '/web/chat/sessions/rename', '', form, rootOf(conv), 'application/x-www-form-urlencoded')
	}).then((body: ApiBody): void => {
		if (!kernelOk(body)) toast('chat.loadFailed')
	}, (): void => {
		toast('chat.loadFailed')
	})
}

function togglePin(id: string): boolean {
	ensurePins()
	let pinned: boolean = false
	conversations.value = conversations.value.map((item: Conversation): Conversation => {
		if (item.id !== id) return item
		pinned = !item.pinned
		return { id: item.id, title: item.title, workspace: item.workspace, pinned: pinned, updatedAt: item.updatedAt, messages: item.messages, bgTasks: item.bgTasks }
	})
	if (pinned) {
		pinnedIds.add(id)
	} else {
		pinnedIds.delete(id)
	}
	persistPins()
	return pinned
}

/** 删除后若是当前会话，activeConv 落到第一条（设计稿行为） */
function removeConversation(id: string): void {
	const conv: Conversation | null = conversationOf(id)
	turnStates.delete(id)
	clearAttachmentSession(id)
	unmarkRunning(id)
	cancelResumeRetry(id)
	earlierEpoch += 1
	earlierCursors.delete(id)
	earlierMore.delete(id)
	earlierFailed.delete(id)
	earlierExhausted.delete(id)
	earlierLoading.delete(id)
	earlierLoadTokens.delete(id)
	earlierTick.value += 1
	catchingUp.delete(id)
	pendingQuestionAfterCatchUp.delete(id)
	probeResumeRequested.delete(id)
	catchUpRunEpochs.delete(id)
	invalidateSessionProbes(id)
	cursors.delete(id)
	loaded.delete(id)
	loadingMessages.delete(id)
	// 在途加载代次一并作废：被删会话的迟到首屏/快照不得写回（会话对象可能已重建）
	loadEpochSeq += 1
	loadEpochs.delete(id)
	replayBuffers.delete(id)
	dropTextBuf(id)
	offFrame(id)
	if (pinnedIds.has(id)) {
		pinnedIds.delete(id)
		persistPins()
	}
	const rest: Conversation[] = conversations.value.filter((item: Conversation): boolean => item.id !== id)
	conversations.value = rest
	if (activeConvId.value === id) {
		activeConvId.value = rest.length > 0 ? rest[0].id : ''
	}
	if (conv == null) return
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) return
	// 内核 delete 接受 query 或 form；显式 root 防止项目会话按全局区解析而漏删
	const form: string = 'sessionId=' + encodeURIComponent(id) + '&root=' + encodeURIComponent(rootOf(conv))
	ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
		return request('POST', '/web/chat/sessions/delete', '', form, rootOf(conv), 'application/x-www-form-urlencoded')
	}).then((body: ApiBody): void => {
		if (!kernelOk(body)) {
			toast('chat.loadFailed')
			refreshConversations()
		}
	}, (): void => {
		toast('chat.loadFailed')
	})
}

/* ---------------- 设备/登录态联动 ---------------- */

/** 设备切换/登出：清会话缓存与流订阅，再按新设备拉列表（useDevices 单向驱动，无循环依赖） */
function resetForDeviceChange(): void {
	turnStates.clear()
	clearAllAttachmentMeta()
	refreshGen += 1
	probeEpochSeq += 1
	runningProbeEpochs.clear()
	pendingProbeEpochs.clear()
	runningProbeTasks.clear()
	pendingProbes.clear()
	pendingProbeTasks.clear()
	probeResumeRequested.clear()
	historyEpochSeq += 1
	historyEpochs.clear()
	catchUpRunEpochs.clear()
	pendingQuestionAfterCatchUp.clear()
	listLoading.value = false
	// 新设备的首屏重新走骨架：旧设备的「已响应过」不能带到新设备上
	listSettled.value = false
	running.forEach((id: string): void => {
		offFrame(id)
	})
	clearRunning()
	// 续流重试定时器随设备切换作废：留着会往新设备的会话列表里补旧设备的帧
	resumeRetryTimers.forEach((timer: number, _id: string): void => { clearTimeout(timer) })
	resumeRetryTimers.clear()
	resumeRetryCounts.clear()
	// 看门狗/翻页链同样作废：旧设备的对账探针与更早轮前插不得写新设备会话
	runWatchdogs.forEach((timer: number, _id: string): void => { clearTimeout(timer) })
	runWatchdogs.clear()
	// 空闲运行态对账探针一并作废：旧设备的对账不得写新设备会话（重登后由加载路径重新武装）
	if (idleProbeTimer !== 0) {
		clearTimeout(idleProbeTimer)
		idleProbeTimer = 0
	}
	earlierEpoch += 1
	earlierCursors.clear()
	earlierMore.clear()
	earlierLoading.clear()
	earlierFailed.clear()
	earlierExhausted.clear()
	// 令牌必须一起清：否则同 id 在新设备上重发翻页时，旧请求 settle 会因为
	// 「令牌仍是自己」而把新请求的在途标记删掉（单飞防串代失效）。
	earlierLoadTokens.clear()
	earlierTick.value += 1
	catchingUp.clear()
	catchUpRunEpochs.clear()
	pendingQuestionAfterCatchUp.clear()
	probeResumeRequested.clear()
	cursors.clear()
	loaded.clear()
	// 列表变更提示的去抖一并作废：旧设备的提示不得往新设备列表上触发拉取
	if (listHintTimer !== 0) {
		clearTimeout(listHintTimer)
		listHintTimer = 0
	}
	listHintPending = false
	// 在途的历史加载必须丢弃：旧任务的 await 收尾会写回已清空/已切换设备的会话
	loadingMessages.clear()
	loadEpochSeq += 1
	loadEpochs.clear()
	// 历史骨架屏态一并作废：旧设备的历史拉取不得让新设备首屏卡在骨架上
	clearHistoryLoading()
	// 工作区分页游标与在途拉取作废：旧设备翻到一半的窗口不得套到新设备的同名工作区上
	clearWsCursors()
	replayBuffers.clear()
	// 合帧定时器逐会话清掉：留着会在设备切换后往新会话列表里找不到目标空转
	textBufs.forEach((_buf: TextBuf, id: string): void => { dropTextBuf(id) })
	// 回显登记同样作废：留着会在新设备上误吞一条同文/同 id 的 user 帧
	pendingUserEcho.clear()
	pendingClientMsgId.clear()
	optimisticUserId.clear()
	conversations.value = []
	activeConvId.value = ''
	listError.value = ''
	clearWorkspaces()
}

function ensureWatchers(): void {
	if (watching) return
	watching = true
	const devices = useDevices()
	watch(devices.activeDeviceId, (_id: string): void => {
		resetForDeviceChange()
		if (gworkSignedIn().value && devices.activeDeviceId.value.length > 0) {
			refreshConversations()
		}
		// 切设备与清列表必须在同一拍完成，不能先画新设备名、下一拍才清旧会话。
		// 这里只提交状态，列表由 refreshConversations 的异步结果替换，不做 v-if 同帧卸载。
	}, { flush: 'sync' })
	// 【2026-11-28】兜底：设备清单到达时若 id 未变而会话列表仍空，补拉一次
	// （正常路径由上方 activeDeviceId watch 承接）。refreshConversations 自带 listLoading
	// 去重 + 登录/设备守卫，重复触发无副作用。注意：这不是「登录后侧栏空」的已证实病因。
	watch(devices.devices, (): void => {
		if (gworkSignedIn().value && devices.activeDeviceId.value.length > 0 && conversations.value.length === 0) {
			refreshConversations()
		}
	})
	watch(gworkSignedIn(), (signedIn: boolean): void => {
		if (!signedIn) {
			resetForDeviceChange()
			return
		}
		// 登录成功但设备清单尚未回来：activeDeviceId watch 会接力触发
		if (devices.activeDeviceId.value.length > 0) refreshConversations()
	})
	// 冷启动：登录态在首个 hook 调用前已恢复且设备 id 来自 storage（watch 追不上），
	// 对「已登录+有设备+列表为空」补一次拉取；refreshConversations 自带 loading 去重
	if (gworkSignedIn().value && devices.activeDeviceId.value.length > 0 && conversations.value.length === 0) {
		refreshConversations()
	}
	onDeviceOffline((): void => {
		// 链路已断（后台 4001）：进行中的会话保持占位，重连成功后 resumeRunning 续流
		listError.value = t('chat.deviceOffline')
	})
	onLinkResumed((): void => {
		// 链路已自愈：清掉离线提示，并对断线期间仍在跑的会话补帧。
		// 旧实现只在 offline 时置了 listError，却从没写过 resumed 一侧：
		// 断线提示永久留在界面上，进行中的任务也再收不到后续帧（用户看到的
		// 就是「一直显示设备连接已断开」且回答停住不动）。
		listError.value = ''
		resumeRunning()
		// 断线期间若正好挂起（question 帧在那段时间广播，本端没收到），重连后 replay
		// 只补 afterSeq 之后的帧，挂起卡不会自己冒出来——对当前会话重探一次权威挂起态。
		const active: string = activeConvId.value
		if (active.length > 0) probePendingQuestion(active)
		// 断线期间桌面新建/删除的会话，恢复后列表提示帧不会重放（提示帧不持久化），
		// 必须整体重拉一次——否则侧栏停留在断线前的快照。
		refreshConversations()
	})
	// 【回前台主动复验 · 2026-12-11 用户报障「有运行中任务时 App 切后台再切回来，
	// 运行中信息不再加载，只有顶部执行时间在持续活动」】
	// 切后台期间系统会冻结 JS 定时器：链路心跳 / 活性看门狗 / 运行看门狗 / 空闲对账
	// 探针一起停摆，socket 在这期间死掉也不会有任何回调。于是回到前台时：
	//  - 链路层往往处于「状态 ready、实际已死」，没有任何东西会去戳破它；
	//  - 会话层的补帧又只挂在「链路 resumed 事件」上 —— 事件不来就永远不补帧；
	//  - 被冻结的看门狗/探针定时器回来后未必还在（系统会丢弃/合并），没人重新武装。
	// 用户看到的就是：运行中的消息不再加载，而顶部批次计时靠本地 setInterval 照跳。
	// 这里在回前台这一刻主动做三件事：① 复验/重建链路（reviveLink）
	// ② 对进行中的会话补帧（resumeRunning）③ 重新武装看门狗与空闲探针。
	// 【不重发任何写请求】reviveLink 只处理连接；补帧全部是幂等 GET。
	onAppForeground((): void => {
		reviveLink()
		resumeRunning()
		running.forEach((id: string): void => {
			if (loaded.has(id)) armRunWatchdog(id)
		})
		armIdleProbe()
		// 后台期间若正好挂起（question 帧在那段时间广播，本端没收到）：
		// 重探一次权威挂起态，与 onLinkResumed 同口径。
		const active: string = activeConvId.value
		if (active.length > 0) probePendingQuestion(active)
	})
	// 内核「会话列表已变更」提示（契约 §3.5）：电脑新建/改名/删除任务、项目注册表
	// 变化都会触发。旧实现没有任何主动刷新：列表只在登录/切设备/重连时拉，用户在
	// 电脑上新建任务后手机侧栏永远停在旧快照，直到手动重启 App。
	onSessionListChanged((_reason: string): void => {
		onListChangedHint()
	})
	// 内核「任务收尾」通知帧（契约 §3.5 同通道）：App 在后台 / 不在看这个会话时弹系统通知栏。
	// 订阅放这里而不是 useConversations 返回体内：它和列表刷新一样是「装一次全局生效」的观察者。
	installTaskNotify((): string => activeConvId.value)
}

export function useConversations(): Conversations {
	ensureWatchers()

	const activeConversation: ComputedRef<Conversation | null> = computed<Conversation | null>((): Conversation | null => {
		return conversationOf(activeConvId.value)
	})

	const defaultConversations: ComputedRef<Conversation[]> = computed<Conversation[]>((): Conversation[] => {
		return sortInWorkspace(conversations.value.filter((item: Conversation): boolean => item.workspace === DEFAULT_WORKSPACE))
	})

	/** 当前会话是否正在拉历史：聊天内容区据此出骨架屏。
	 *  【为什么不在「消息为空」时出骨架】loadMessagesInner 会先铺一条 AI 占位气泡，
	 *  「消息为空」永远为假；只看 messages 长度正是「空白半天」的真因。 */
	const historyLoadingOf: ComputedRef<boolean> = computed<boolean>((): boolean => {
		return isHistoryLoading(activeConvId.value)
	})

	function conversationsOf(workspace: string): Conversation[] {
		return sortInWorkspace(conversations.value.filter((item: Conversation): boolean => item.workspace === workspace))
	}

	return {
		conversations,
		activeConvId,
		activeConversation,
		defaultConversations,
		conversationsOf,
		loadWorkspaceSessions,
		workspaceHasMore,
		workspaceLoading,
		workspaceLoaded,
		workspaceFailed,
		workspaceFirstLoading,
		globalHasMore,
		globalLoadingMore,
		setActive,
		createConversation,
		renameConversation,
		togglePin,
		removeConversation,
		sendMessage,
		stopMessage,
		killBgTask,
		/** 会话级后台任务表（弹层展示序：running 置顶、终态按结束时间倒序） */
		bgTasksOf: sortedBgTasks,
		clearFinishedBgTasks,
		approveHitl,
		answerQuestion,
		setQuestionAnswer,
		refresh: refreshConversations,
		retryHistory,
		toggleTurnCompact,
		isConversationRunning,
		listLoading,
		listError,
		listSettled,
		historyLoading: historyLoadingOf,
		earlierHasMore,
		earlierIsLoading,
		earlierIsFailed,
		earlierIsExhausted,
		loadEarlier: (id: string): void => { loadEarlierRounds(id) }
	}
}
