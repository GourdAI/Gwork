/**
 * 运行环境与模型配置的跨页面共享状态。
 *
 * 模型选择对齐桌面 app-history.js / model-dropdown-ui.js：
 * - 清单按 provider/providerId 严格保序分组，搜索按服务商/模型/描述 AND 匹配；
 * - 思考档位与上下文 chips 关联在当前选中模型下，按 thinkingLevels 即时重建；
 * - 选中即提交 models/select + thinking/select + context/select，无「确认」按钮；
 * - 三个 select 与 /web/chat/input 使用同一 sessionId + X-Session-Cwd（这里经 cwd 信封透传）。
 *
 * 首页欢迎态没有真实 sessionId：模型写全局默认，思考/上下文保留为「新会话继承值」，
 * 创建会话后由 inheritSelectionToSession 在首次 input 前落到真实会话，绝不写回旧会话。
 *
 * 对外 modelValue/thinkValue/contextValue 一律是提交给内核的原始码，不再用 i18n 展示名
 * 反查（上一轮 findLevelValue(name) 失配会静默跳过 select，表现为「选了没生效」）。
 * 本轮修复：离线态保留旧档位；会话级选中值缓存优先于 GET 回读；欢迎态不发空 sid 的 POST；minimal 原始码不归一。
 */
import { computed, ref, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import { i18n } from '@/locale/i18n.ts'
import { hydrateIconUrls } from '@/utils/builtin-icon.ts'
import { fieldString } from '@/utils/tools.ts'
import { gworkSignedIn } from '@/utils/gwork-auth.ts'
import { ensureConnected, request, kernelOk } from '@/utils/gwork-link.ts'
import { useDevices } from '@/hooks/useDevices'
import { useWorkspaces, workspaceLabel } from '@/hooks/useWorkspaces'
import { DEFAULT_WORKSPACE, PERMISSIONS } from '@/data/app-data'
import type { ApiBody } from '@/utils/request.ts'
import type { ConnectorOption, DeviceOption, LevelOption, ModelOption, PermissionOption, SkillOption, WorkspaceOption } from '@/data/app-data'

export type ModelConfig = {
	model: string
	think: string
	context: string
	/** 权限协议码（'default'|'full'）：per-session 缓存必须携带，
	 *  否则切会话/切设备时上一会话的「允许完全访问」会静默扩散到新会话（P0） */
	permission: string
}

export type RunEnv = {
	// 展示值一律只读 ComputedRef：真源在 useDevices / useWorkspaces / 内部选中值，
	// 业务侧只可经 setDevice/setWorkspace/setModelConfig 等入口改写（误写 .value 会被 tsc 拦截）
	device: ComputedRef<string>
	deviceOnline: ComputedRef<boolean>
	workspace: ComputedRef<string>
	permission: Ref<string>
	model: ComputedRef<string>
	think: ComputedRef<string>
	context: ComputedRef<string>
	/** 原始码：内核 models/select 的 modelName、thinking/select 的 depth、context/select 的 token 数 */
	modelValue: Ref<string>
	thinkValue: Ref<string>
	contextValue: Ref<string>
	/** 已选技能 id 列表（内核 slash 目录名）。多选：PC 端 skill-chips 可同时挂多张卡，
	 *  多个 id 依次前置成多段 "/id "（桌面 app-streaming.js 同构）；附件/连接器与技能互不排斥 */
	selectedSkills: Ref<string[]>
	/** 技能 chip 文案（输入框上方 tag）；由 syncSkillTag 按已选清单汇总，空选择=空串 */
	attachTag: Ref<string>
	connectorStates: Ref<Record<string, boolean>>
	/** 设备真实技能清单（/web/settings/skills/installed，enabled!==false） */
	skills: Ref<SkillOption[]>
	/** 设备真实连接器清单（/web/settings/mcp/servers，仅已启用） */
	connectors: Ref<ConnectorOption[]>
	/** Java 内核无 /web/chat/mcp/select：列表只读展示，不伪造成功 */
	connectorSelectable: Ref<boolean>
	/** 电脑控制（Computer Use）本会话是否打开。默认关；新会话一律回到关（刻意不继承） */
	computerUse: Ref<boolean>
	/** 设备侧/内核没有 /web/chat/computer/select（404/403）：只读展示，不伪造成功 */
	computerSelectable: Ref<boolean>
	/** 打开选择器时拉取真实清单（设备离线/未登录时为空态） */
	/** optionsOnly=true 时只拉技能清单，不回读/改写聊天会话选集（供定时任务面板）。 */
	refreshSkills: (optionsOnly?: boolean) => Promise<void>
	refreshConnectors: (optionsOnly?: boolean) => Promise<void>
	models: Ref<ModelOption[]>
	thinkLevels: Ref<LevelOption[]>
	contextWindows: Ref<LevelOption[]>
	/** 是否渲染思考档位行；仅有 auto（内核下发空档位）时隐藏整行 */
	thinkSelectable: Ref<boolean>
	setDevice: (name: string, online: boolean) => void
	setWorkspace: (name: string) => void
	/**
	 * 切档（name 为协议码 'default'|'full'）。返回值只表示「是否受理」（未登录/无设备/会话态离线 → false），
	 * 不代表内核已生效：最终结果走 `onDone(ok)`；未受理时也会同步以 `onDone(false)` 通知一次，
	 * 调用方只需处理 onDone 一个出口（与 setComputerUse 同口径）。
	 * 【为什么必须有 onDone】移动端已禁用 toast：＋号权限页要等最终结果才回一级页 / 落行内错误，
	 * 不能像旧实现那样「发射后即返回一级页」（未受理或失败时用户什么都看不到 = 假交互）。
	 */
	setPermission: (name: string, onDone?: (ok: boolean) => void) => boolean
	/** 按指定模型重建思考档位；弹层打开 / 当前值变化时调用 */
	syncOptionsForModel: (model: string) => void
	/** 选中即生效；参数均为原始码。kind 指明用户点的是哪一项（只锁被点中的那项） */
	setModelConfig: (model: string, think: string, context: string, kind?: ModelPickKind) => void
	currentConfig: () => ModelConfig
	/** 切换会话：按真实 sessionId 回读；root 用于 X-Session-Cwd 归属，避免两份 context.json */
	bindSession: (sessionId: string, root?: string, inheritWelcome?: boolean) => void
	/** 进入首页欢迎态：保留当前选择作为新会话继承值，后续设置不写回旧会话；
	 *  resetWorkspace=true 时工作空间复位回全局「对话」区（新建对话默认未选择） */
	beginNewSession: (resetWorkspace?: boolean) => void
	/** 技能多选开关；返回切换后是否选中 */
	toggleSkill: (id: string) => boolean
	/** 发送受理后消费技能选择；失败回填用 restoreSelectedSkills */
	clearSelectedSkills: () => void
	restoreSelectedSkills: (ids: string[]) => void
	toggleConnector: (name: string, onDone?: (on: boolean) => void) => boolean
	/**
	 * 切换电脑控制。**打开必须由调用方先过风险确认**（本函数只负责提交，不弹窗）：
	 * 确认是安全护栏，不能被一个 hook 里的「方便」绕过。
	 *
	 * 返回值只表示「是否受理」（未登录/无设备/欢迎态/离线/内核无此路由 → false），
	 * **不代表内核已生效**：受理后要等 `onDone(ok)` 才是最终结果。
	 * 未受理时也会以 `onDone(false)` 通知一次，调用方只需处理 onDone 一个出口。
	 * 【为什么必须有 onDone】移动端 2026-11-30 起禁用 toast，hook 里的 console.warn 用户看不见；
	 * 调用方若在受理瞬间就切走视图，用户点了「关闭」却什么都没发生（假交互）。
	 */
	setComputerUse: (on: boolean, onDone?: (ok: boolean) => void) => boolean
	/** 按当前会话回读电脑控制开关（弹层打开/会话切换时调） */
	refreshComputerUse: () => Promise<void>
	/** 按当前会话回读权限档位（弹层打开 / 提交失败回滚后调，把界面拉回内核真值） */
	refreshPermission: () => Promise<void>
	refreshModels: (force?: boolean) => Promise<void>
	/** 只读刷新模型清单 + 上下文选项（不碰任何会话选择状态，供 detached 选择器用） */
	refreshModelOptions: (force?: boolean) => Promise<void>
}

/** 权限展示名：协议码 → i18n 现取（UI 一律经此，不得直接展示协议码） */
export function permissionLabel(code: string): string {
	const found: PermissionOption | undefined = PERMISSIONS.find((p: PermissionOption): boolean => p.name === code)
	return i18n.global.t(found != null ? found.labelKey : 'home.run.permDefault')
}

export function permissionDesc(code: string): string {
	const found: PermissionOption | undefined = PERMISSIONS.find((p: PermissionOption): boolean => p.name === code)
	return i18n.global.t(found != null ? found.descKey : 'home.run.permDefaultDesc')
}

/** 内核 reasoning.rs 词表：none/on/minimal/low/medium/high/xhigh/max。
 *  【2026-12-20 用户报障「思考等级的显示和桌面端有的不一样」】
 *  旧表缺 none / on 两码（selectable_codes 对 DeepSeek、Gemini 2.5、豆包等会给
 *  ["none","low","high","max"] 这类含 none 的档位表）：thinkLabel 找不到 key 时兜底
 *  返回原始码 → 移动端下拉里直接显示「none」，桌面端显示「关闭」。同时 auto 的文案
 *  与全部 desc 也和桌面 history.thinking.* 不一致（自动/默认、各处描述不同）。
 *  现在 key 表补齐 none/on，locale 文案逐语言对齐桌面 history.thinking.*
 *  （label → model.think.<code>，desc → model.think.<code>Desc）。 */
const THINK_LABEL_KEYS: Record<string, string> = {
	auto: 'model.think.auto',
	none: 'model.think.none',
	on: 'model.think.on',
	minimal: 'model.think.minimal',
	low: 'model.think.low',
	medium: 'model.think.medium',
	high: 'model.think.high',
	xhigh: 'model.think.xhigh',
	max: 'model.think.max'
}
const FALLBACK_CONTEXT_OPTIONS: number[] = [128000, 256000, 512000, 1000000]
const DEFAULT_CONTEXT_TOKENS: string = '256000'
/** 内核下发的「未设置」上下文哨兵（/web/chat/models 的 contextLengthDefault）。
 *  内核 chat_models 对未设置项回的就是这个值（ctx.context_length.unwrap_or(DEFAULT)），
 *  所以「回读值 === 哨兵」是客户端能拿到的唯一「可能没设置过」判据。
 *  代价：桌面端显式选了 256K 的会话同样会被当成未设置而升到最大窗口——
 *  这是「默认最大」需求的必然取舍，不是可消除的缺陷。 */
let kernelContextDefault: string = DEFAULT_CONTEXT_TOKENS
/** 上下文选项是否来自内核真实下发（false = 仍是本地兜底清单）。
 *  兜底清单里的 1M 可能内核并不支持，此时绝不能把它当默认值推给内核。 */
let contextOptionsFromKernel: boolean = false
/** 用户在移动端显式点选过思考档位 / 上下文窗口的会话键（含欢迎态键）：
 *  显式选择永远优先于「默认最高档」，绝不能被默认值顶掉。 */
const explicitThinkKeys: Set<string> = new Set<string>()
const explicitContextKeys: Set<string> = new Set<string>()
/** 「当前值是本端默认算出来的」标记：换模型时允许按新模型重算最高档。
 *  只判 `=== 'auto'` 不够——旧模型默认 high 换到有 max 的新模型就永远停在 high。 */
const derivedThinkKeys: Set<string> = new Set<string>()
const derivedContextKeys: Set<string> = new Set<string>()

/** 待同步给内核的默认档位升级，**按会话隔离**。
 *  全局单例会把 A 会话算出的补发写到 B 会话上（会话级串台）。
 *  `model` = 用户的模型点选没被内核受理（落盘失败/业务 404/丢包），要补发 models/select：
 *  少了它，界面已乐观显示新模型而内核仍停在旧模型 —— 一轮 run 就会悄悄跑在旧模型上。 */
type PendingDefaults = { think: boolean, context: boolean, model: boolean }
const pendingDefaults: Map<string, PendingDefaults> = new Map<string, PendingDefaults>()

/** 这次点选改的是哪一项：只有被用户点中的那一项才算「显式选择」。
 *  旧实现按「值是否变化」推断，用户换模型导致档位回落 auto 时会被误记成显式，
 *  之后新模型的最高档就再也升不上去。 */
export type ModelPickKind = 'all' | 'model' | 'think' | 'context'

/** 权限协议码（'default'|'full'）：per-session 真源。绑定/新建会话时从缓存恢复，
 *  缓存未命中先复位 default 再等服务端回读——绝不把上一会话的档位带过来（P0）。 */
const permission: Ref<string> = ref<string>(PERMISSIONS[0].name)
/** 权限写入在途代次：独立于模型 writeGeneration，异步 GET 回读不得覆盖用户刚切的档位；
 *  提交失败按代次回滚（晚到的旧失败不能回滚新选择） */
let permissionWriteGen: number = 0
/** 权限归属代次（与 computerWriteSeq 同款纪律）：换设备 / 登出 / 切会话 / 新建会话会把档位
 *  复位或换归属；本地每次发起切档也推进一次。此时若还有旧设备 / 旧会话 / 旧写入的回读在途，
 *  落地必须整条丢弃 —— 否则会把**另一台内核**或**另一个会话**的档位写进当前会话
 *  （跨设备/跨会话串台，对权限档位来说比电脑控制更严重）。
 *  【为什么 permissionWriteGen 不够】它只是「在途代次」，结算时归零；归零后旧 stamp 仍可能
 *  与它相等（旧 GET 在切档前发起、在结算后落地就会命中 permissionWriteGen === 0 的闸门）。 */
let permissionSeq: number = 0
const selectedSkills: Ref<string[]> = ref<string[]>([])
const attachTag: Ref<string> = ref<string>('')

/** 技能 chip 文案：按已选 id 从真实清单取展示名，顿号连接；无选择=空串（tag 隐藏）。
 *  attachTag 只允许经此函数写入（选技能/回填/清空的唯一合法出口） */
function syncSkillTag(): void {
	const names: string[] = []
	selectedSkills.value.forEach((id: string): void => {
		const found: SkillOption | undefined = skills.value.find((s: SkillOption): boolean => s.id === id)
		names.push(found != null ? found.name : id)
	})
	attachTag.value = names.length > 0 ? i18n.global.t('home.skillTag', { name: names.join(' · ') }) : ''
}
/** 键 = 连接器目录名 id（mcp/select 提交口径），值 = 本会话是否勾选 */
const connectorStates: Ref<Record<string, boolean>> = ref<Record<string, boolean>>({})
const skills: Ref<SkillOption[]> = ref<SkillOption[]>([])
const connectors: Ref<ConnectorOption[]> = ref<ConnectorOption[]>([])
/** Java 内核没有 mcp/select 路由：探测到 404 后置 false，选择器只读展示 */
const connectorSelectable: Ref<boolean> = ref<boolean>(true)
/** 欢迎态连接器勾选在会话绑定前不被回显冲掉（与 welcomeHasLocalSelection 同思想） */
let welcomeConnectorPick: boolean = false

/* ── 电脑控制（Computer Use）─────────────────────────────────────────────────
   会话级布尔，**默认关**（内核 `SessionContext::computerUse` 为 None / false 时一律按关闭处理）。
   风险模型与「允许完全访问」刻意分开：后者炸的是工作区，前者炸的是整台机器（能看屏幕、动能鼠），
   所以开关独立、确认独立，且**不跟随权限档位**。

   会话语义（与桌面 app-computer-use.js 同口径，勿改）：
   - 新会话一律回到「关」，**刻意不继承**上一会话的开启态（继承 = 新建对话默认就能点用户的屏幕）。
   - 同一会话重新打开保持原状态：本端缓存优先，缓存缺失由 `/web/chat/models` 的 `computerUse` 回显。
   - 欢迎态（尚无 sessionId）**不可开启**：内核 computer/select 强制要求非空 sessionId，
     没有会话就没有可持久化的开关，假装能开只会造成「界面亮着、内核没门控」的谎报。 */
const computerUse: Ref<boolean> = ref<boolean>(false)
/** 设备侧/内核没有 computer/select（404 路由缺失 / 403 旧壳未放行）：只读展示，绝不伪造成功 */
const computerSelectable: Ref<boolean> = ref<boolean>(true)
/** 本端已认知的会话状态 {sessionId: bool}。有认知时服务端回显一律不覆盖：
 *  本地选择可能刚发生而持久化尚在途中（桌面 sessionStateMap 同款）。
 *  【code review 2026-12-17 · 认知必须能作废】旧实现一旦 set 就永不复位，导致两个安全方向的谎报：
 *   ① 提交失败/超时/403 降级时回滚写的是 `computerKnown.set(sid, prev)`——prev 是**乐观值之前**的
 *      本地态，而内核可能早已受理（超时 = 帧已写进 socket）。于是缓存钉死在一个与内核无关的值上，
 *      后续 refreshComputerUse 因 `computerKnown.has(sid)` 永久短路，**再也不会发请求**：
 *      手机永远显示「关」而内核其实是「开」——用户以为安全，实际键鼠已交出去。
 *   ② 桌面端在同一会话拨过开关后，手机因为有缓存而永不回读，界面与内核长期不一致。
 *  对策：认知只在「提交成功」这一条路径上落（见 setComputerUse 的 settle），
 *  其余一切失败/降级/超时一律 `delete`，让下一次回读能重新向内核取真值。 */
const computerKnown: Map<string, boolean> = new Map<string, boolean>()
/** 提交在途代次（0 = 无在途写入）：晚到的旧失败不得回滚用户的新选择 */
let computerWriteGen: number = 0
/** 本地切换总代次（含已结算的）：回显只在「发起之后本地没再动过开关」时才落地，
 *  否则在途 GET 的旧响应会冲掉用户刚点的状态（与 writeGeneration 同一思想）。
 *  【换设备 / 登出必须一并推进】这两处会 clear 认知并把界面复位成「关」，此时若还有
 *  上一台设备的 GET / POST 在途，其 stamp 已过期，落地即被丢弃——否则会把**另一台内核**的
 *  开关状态写进当前设备（跨设备串台）。 */
let computerWriteSeq: number = 0

/** 作废所有在途的电脑控制请求/回读（**保留**认知表与可选态）。
 *  三处必须调用：换设备、登出、切会话/回欢迎态。
 *  【为什么必须推进 computerWriteSeq】这些时刻会改写界面/认知归属，此时若还有旧 sid / 旧设备的
 *  GET 或 POST 在途：GET 的 stamp 已过期 → 落地即丢弃（不会把别的会话/别的内核的开关状态写进来）；
 *  POST 的 gen 不再匹配 → 不再回滚也不写认知（串台）。只复位 computerWriteGen 不够——
 *  它只是「在途代次」，归零后旧 stamp 仍可能等于当前 seq。
 *  单飞槽也必须一并作废：否则下一次 refresh 会被一条已经作废的在途请求占住而永不真正回读。 */
function invalidateComputerInFlight(): void {
	computerWriteGen = 0
	computerWriteSeq += 1
	computerRefreshToken += 1
	computerRefreshPromise = null
	computerRefreshSid = ''
}

/** 换设备 / 登出：认知表与「内核是否支持」一并作废，一律回「关」。
 *  切会话**不能**用它——per-session 认知必须留着，否则来回切会话每次都要重新回读才不闪。 */
function resetComputerState(): void {
	computerUse.value = false
	computerSelectable.value = true
	computerKnown.clear()
	invalidateComputerInFlight()
}

const models: Ref<ModelOption[]> = ref<ModelOption[]>([])
const thinkLevels: Ref<LevelOption[]> = ref<LevelOption[]>([autoThinkOption()])
const contextWindows: Ref<LevelOption[]> = ref<LevelOption[]>(fallbackContextWindows())
/** 仅有 auto 时隐藏整行思考档位；由 syncOptionsForModel 按当前模型档位数更新 */
const thinkSelectable: Ref<boolean> = ref<boolean>(true)
/** 会话级选中值缓存：本地点选/新会话继承优先于内核 GET 回读，避免弹层反复打开时旧值覆盖 */
const sessionSelectionCache: Map<string, ModelConfig> = new Map<string, ModelConfig>()
/** 欢迎态缓存键：空 sessionId 不能作为会话键，本地选择由 welcomeHasLocalSelection 闸门保护 */
const WELCOME_CACHE_KEY: string = '__welcome__'

/** 当前生效值；selectedModelId 存内核可识别的 name（settings.models 的 key/name），不是裸 model 字段 */
const selectedModelId: Ref<string> = ref<string>('')
const thinkValue: Ref<string> = ref<string>('auto')
const contextValue: Ref<string> = ref<string>(DEFAULT_CONTEXT_TOKENS)
const modelsLoading: Ref<boolean> = ref<boolean>(false)
/** 模型请求代次：换设备/会话、强制重拉都会作废旧响应，旧 finally 也不能释放新请求的锁。 */
let modelRequestGeneration: number = 0
function invalidateModelRequests(): void {
	modelRequestGeneration += 1
	modelsLoading.value = false
}
/** 技能/连接器是设备资产：切会话不作废，换设备/登出才作废迟到响应与图标回调。 */
let deviceAssetGeneration: number = 0
/** 空串 = 首页欢迎页（全局态）；切换会话后按 sessionId 回读并持久化 */
const boundSession: Ref<string> = ref<string>('')

/** 当前活跃会话 id 的只读访问（loop 接口的 sessionId 过滤等跨模块消费点用；
 *  不进 RunEnv 返回对象——避免为只读访问扩大 hook 的类型契约）。 */
export function activeSessionId(): string {
	return boundSession.value
}

/** **该会话**「本端已知」的已选模型（协议码 name）；本端不知道时返回空串。
 *
 *  发送链路（`/web/chat/input` 的 `model` 字段）只在非空时才带：内核的模型解析第一档
 *  就是请求字段，带错了比不带更糟 —— 不带时内核按自己的链解析（live → context.json →
 *  默认），带错时会把别的会话的模型硬套到这一轮上。
 *  所以这里绝不回落「当前激活会话的选中值」：切会话后模型回读还没回来的那段时间里，
 *  selectedModelId 仍是上一个会话的模型，拿它顶上正是「界面显示 A、跑的是 B」。
 *  会话自己有点选/继承记录（sessionSelectionCache 命中）才返回。 */
export function modelValueForSession(sessionId: string): string {
	if (sessionId.length === 0) return ''
	const cached: ModelConfig | undefined = sessionSelectionCache.get(sessionId)
	if (cached != null && cached.model.length > 0) return cached.model
	return ''
}
/** 会话归属根；three selects / input 必须带同一 cwd，设备侧转 X-Session-Cwd */
const boundRoot: Ref<string> = ref<string>('')
/** 欢迎态已有本地选择（冷启动读全局默认也算 false，用户选过或从会话返回为 true）：
 *  GET 回读只刷新清单/选项，不覆盖这些继承值。 */
let welcomeHasLocalSelection: boolean = false
/** 每次会话绑定递增；异步 GET 回来时校验代次，防止旧会话响应覆盖新会话回显 */
let sessionGeneration: number = 0
/** 新建会话需要继承的当前选择（模型 name / 思考码 / 上下文 token 数） */
let inheritedModel: string = ''
let inheritedThink: string = 'auto'
let inheritedContext: string = DEFAULT_CONTEXT_TOKENS
let lastModelFetch: number = 0
let watching: boolean = false
/** 写入在途代次：GET 回读只可覆盖「发起时不晚于最后一次本地选择」的响应，
 *  防止打开弹层后异步回来的旧 selected 把用户刚点选的模型/档位冲掉。 */
let writeGeneration: number = 0

function t(key: string): string {
	return i18n.global.t(key)
}

/** 展示名首字作徽标（真实清单没有配色/图标元数据时的稳定兜底） */
function badgeOf(name: string): string {
	return name.length > 0 ? name.substring(0, 1).toUpperCase() : '?'
}

/** 技能 slash 前缀（桌面 app-streaming.js 同构：多技能多段 "/<id> "，展示名不上 wire）。
 *  selectedSkills 存内核目录名 id，按点选顺序拼接；空选择返回空串。发送文本 = 前缀 + 用户正文。 */
export function skillPrefix(): string {
	let prefix: string = ''
	selectedSkills.value.forEach((id: string): void => {
		prefix += '/' + id + ' '
	})
	return prefix
}

async function refreshSkills(optionsOnly: boolean = false): Promise<void> {
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return
	const deviceKey: string = devices.activeDeviceId.value
	// 资产清单与任务选集都属于设备，不属于聊天会话；切会话不能丢弃定时任务正在编辑的选择。
	const generation: number = deviceAssetGeneration
	try {
		await ensureConnected(deviceKey)
		const body: ApiBody = await request('GET', '/web/settings/skills/installed', '', '', '', 'application/json')
		if (generation !== deviceAssetGeneration) return
		if (!kernelOk(body)) return
		const raw: any = body['data']
		if (!(raw instanceof Array)) return
		const list: SkillOption[] = []
		for (let i = 0; i < raw.length; i++) {
			const item: ApiBody = raw[i] as ApiBody
			const id: string = fieldString(item, 'name')
			if (id.length === 0) continue
			// enabled 缺省视为启用；显式 false 的禁用技能不进选择器
			if (item['enabled'] === false) continue
			const display: string = fieldString(item, 'displayName').length > 0
				? fieldString(item, 'displayName')
				: (fieldString(item, 'title').length > 0 ? fieldString(item, 'title') : id)
			list.push({
				id: id,
				name: display,
				desc: fieldString(item, 'description'),
				badge: badgeOf(display),
				color: '',
				iconUrl: fieldString(item, 'iconUrl')
			})
		}
		skills.value = list
		hydrateIconUrls(skills.value, (): void => {
			// 换设备后旧资产的异步图标回写不得污染新清单。
			if (generation === deviceAssetGeneration) skills.value = skills.value.slice()
		})
		// 任务面板只读拉清单，绝不能消费聊天输入框的技能选集。
		if (optionsOnly) return
		// 已选技能被卸载/禁用：清掉悬空选择，避免发送 "/不存在" 前缀（多选逐项过滤）
		const kept: string[] = selectedSkills.value.filter((id: string): boolean => {
			return list.some((s: SkillOption): boolean => s.id === id)
		})
		if (kept.length !== selectedSkills.value.length) {
			selectedSkills.value = kept
			syncSkillTag()
		}
	} catch (_) {
		// 离线/超时：保留旧清单（可能是短暂抖动），选择器空态由 UI 兜底
	}
}

async function refreshConnectors(optionsOnly: boolean = false): Promise<void> {
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return
	const deviceKey: string = devices.activeDeviceId.value
	const generation: number = deviceAssetGeneration
	try {
		await ensureConnected(deviceKey)
		const body: ApiBody = await request('GET', '/web/settings/mcp/servers', '', '', '', 'application/json')
		if (generation !== deviceAssetGeneration) return
		if (!kernelOk(body)) return
		const raw: any = body['data']
		if (!(raw instanceof Array)) return
		const list: ConnectorOption[] = []
		for (let i = 0; i < raw.length; i++) {
			const item: ApiBody = raw[i] as ApiBody
			const id: string = fieldString(item, 'name')
			if (id.length === 0) continue
			if (item['enabled'] === false) continue
			const display: string = fieldString(item, 'displayName').length > 0 ? fieldString(item, 'displayName') : id
			list.push({
				id: id,
				name: display,
				desc: fieldString(item, 'description'),
				enabled: true,
				color: '',
				icon: 'link',
				iconUrl: fieldString(item, 'iconUrl')
			})
		}
		// 企微/钉钉/飞书不在 mcpServers 里。桌面选择器把已授权且启用的 CLI 并进来，
		// 勾选值必须用内核下发的 pick_key，不能自己拼前缀。拉失败只少这几行，不清 MCP。
		try {
			const cliBody: ApiBody = await request('GET', '/web/settings/mcp/cli/list', '', '', '', 'application/json')
			if (generation !== deviceAssetGeneration) return
			if (kernelOk(cliBody)) {
				const data: ApiBody = cliBody['data'] as ApiBody
				const clis: any = data != null ? data['connectors'] : null
				if (clis instanceof Array) {
					for (let i = 0; i < clis.length; i++) {
						const cli: ApiBody = clis[i] as ApiBody
						const pickKey: string = fieldString(cli, 'pick_key')
						if (pickKey.length === 0) continue
						if (cli['authorized'] !== true || cli['enabled'] === false) continue
						let dup: boolean = false
						for (let j = 0; j < list.length; j++) {
							if (list[j].id === pickKey) { dup = true; break }
						}
						if (dup) continue
						const zh: string = fieldString(cli, 'chinese_name')
						const en: string = fieldString(cli, 'name')
						const display: string = zh.length > 0 ? zh : (en.length > 0 ? en : pickKey)
						list.push({
							id: pickKey,
							name: display,
							desc: fieldString(cli, 'description'),
							enabled: true,
							color: '',
							icon: 'link',
							iconUrl: fieldString(cli, 'logo_url')
						})
					}
				}
			}
		} catch (_) {
			// CLI 清单可选：拉不到就只展示 MCP
		}
		if (generation !== deviceAssetGeneration) return
		connectors.value = list
		// img/connectors/*.png 向桌面进程要图，换成本地路径后再显示。不阻塞列表。
		// 换好后必须换数组引用，否则选择页停在字母。
		hydrateIconUrls(connectors.value, (): void => {
			if (generation === deviceAssetGeneration) connectors.value = connectors.value.slice()
		})
		if (optionsOnly) return
		connectorSelectable.value = true
		// 会话态回显：/web/chat/models 的 mcpServers（null=从未选过=全不选，桌面同口径）。
		// 定时任务的 detached 选集由宿主独立持有，绝不能用聊天会话回显覆盖。
		await syncConnectorEcho()
	} catch (_) {
		// 离线保留旧清单
	}
}

/** 会话连接器勾选回显（桌面 app-connector-picker.js 同构：mcpServers null=全不选）。
 *  Java 内核不下发 mcpServers 字段：保留本地态（其 mcp/select 也不存在，见 toggleConnector）。 */
async function syncConnectorEcho(): Promise<void> {
	const sid: string = boundSession.value
	if (sid.length === 0 || welcomeConnectorPick) return
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) return
	try {
		const body: ApiBody = await request('GET', '/web/chat/models', 'sessionId=' + encodeURIComponent(sid), '', boundRoot.value, 'application/json')
		if (boundSession.value !== sid || !kernelOk(body)) return
		const data: ApiBody = body['data'] as ApiBody
		const raw: any = data['mcpServers']
		if (raw == null) {
			// Rust null=从未选过→全不选；Java 无此字段→保持现状不动
			const next: Record<string, boolean> = {}
			connectors.value.forEach((c: ConnectorOption): void => { next[c.id] = false })
			connectorStates.value = next
			return
		}
		if (raw instanceof Array) {
			const picked: string[] = []
			for (let i = 0; i < raw.length; i++) picked.push(String(raw[i]))
			const next: Record<string, boolean> = {}
			connectors.value.forEach((c: ConnectorOption): void => { next[c.id] = picked.indexOf(c.id) >= 0 })
			connectorStates.value = next
		}
	} catch (_) {
		// 回显失败不阻塞选择器
	}
}

/** 勾选集提交（form：sessionId + servers JSON 数组，桌面 pickConnector 同口径）。
 *  显式 [] 合法（全不选=本会话无连接器工具）。Java 404 → 只读降级。
 *  【代次守卫】快速连点两个开关会以旧全量快照覆盖新快照：只认最后一次提交的成败，
 *  失败按「最后一次本地快照之前」的状态回滚；onDone 仅在成功时回调（成功 toast 不得先于结果）。 */
let connectorSubmitGen: number = 0
function submitConnectorSelection(onDone?: (on: boolean) => void, doneId?: string): void {
	const sid: string = boundSession.value
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return
	const gen: number = ++connectorSubmitGen
	const snapshot: Record<string, boolean> = {}
	Object.keys(connectorStates.value).forEach((key: string): void => {
		snapshot[key] = connectorStates.value[key]
	})
	const picked: string[] = []
	connectors.value.forEach((c: ConnectorOption): void => {
		if (connectorStates.value[c.id] === true) picked.push(c.id)
	})
	const settle = (ok: boolean): void => {
		if (connectorSubmitGen !== gen) return
		connectorSubmitGen = 0
		if (ok) {
			if (onDone != null && doneId != null) onDone(snapshot[doneId] === true)
			return
		}
		// 失败回滚到提交前状态（toggleConnector 已把 prev 存进 lastConnectorPrev）
		connectorStates.value = lastConnectorPrev
		console.warn('[useRunEnv] ' + (t('request.operationFailed')))
	}
	if (sid.length === 0) {
		// 欢迎态本地暂存；createConversation 后经 inheritSelectionToSession 落盘
		welcomeConnectorPick = true
		settle(true)
		return
	}
	request('POST', '/web/chat/mcp/select', '',
		'sessionId=' + encodeURIComponent(sid) + '&servers=' + encodeURIComponent(JSON.stringify(picked)),
		boundRoot.value, 'application/x-www-form-urlencoded').then((body: ApiBody): void => {
		const code: any = body['code']
		if (code === 404) {
			// Java 内核没有会话级选择路由：只读展示 + 明确提示，不伪造成功
			connectorSelectable.value = false
			if (connectorSubmitGen === gen) {
				connectorSubmitGen = 0
				connectorStates.value = lastConnectorPrev
			}
			console.warn('[useRunEnv] ' + (t('home.connectors.readonly')))
			return
		}
		settle(kernelOk(body))
	}, (): void => {
		settle(false)
	})
}
/** 最近一次 toggle 之前的勾选快照：提交失败时回滚用（代次守卫保证只回滚最新一次） */
let lastConnectorPrev: Record<string, boolean> = {}

/** 服务端回显（/web/chat/models 的 data.computerUse）落地。
 *  【三条红线】
 *   1. 非布尔值（Java 内核不下发该字段）→ 一律不动本地态，绝不把「没有这个字段」当关闭。
 *   2. 有本地写入在途（computerWriteGen !== 0）→ 不覆盖：乐观值还没被内核确认。
 *   3. 发起请求之后又发生过本地切换（stamp 不匹配）→ 整条丢弃：旧响应不得冲掉用户刚点的状态。
 *  【code review 2026-12-17 · 回显必须以内核为准】旧实现用 `computerKnown.has(sid)` 永久短路，
 *  于是「桌面端在同一会话拨过开关」与「手机上一次提交失败」之后，本端就再也不会向内核取真值，
 *  界面与内核长期不一致——其中「显示关、实际开」是安全方向的谎报。
 *  现在回显永远以内核为准，只在「本地写入在途 / 在途期间又发生切换」时让位。 */
function applyComputerEcho(data: ApiBody, stamp: number): void {
	const sid: string = boundSession.value
	if (sid.length === 0) return
	if (computerWriteGen !== 0 || stamp !== computerWriteSeq) return
	const raw: any = data['computerUse']
	if (typeof raw !== 'boolean') return
	computerKnown.set(sid, raw as boolean)
	computerUse.value = raw as boolean
}

/** 按当前会话回读电脑控制开关（弹层打开 / 会话切换时调）。
 *  【code review 2026-12-17】不再因「本端有认知」而短路：认知可能已过期（桌面端拨过 / 上次提交失败），
 *  永远向内核取真值才是安全口径。同会话单飞，避免 bindSession + 弹层打开 + 模型回读重复拉整张模型表。
 *  force=true 时作废在途回读重新发一条：提交失败后的本地值是猜测，必须拿到**失败之后**的快照，
 *  而在途那条是失败之前发起的（stamp 早于本次写入，落地时会被丢弃），复用它等于没回读。
 *  回显失败**保持当前态**（新会话默认关）——绝不因为一次网络抖动就显示成「已开启」。 */
let computerRefreshToken: number = 0
let computerRefreshSid: string = ''
let computerRefreshPromise: Promise<void> | null = null
async function refreshComputerUse(force: boolean = false): Promise<void> {
	const sid: string = boundSession.value
	if (sid.length === 0) return
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0 || !devices.deviceOnline.value) return
	if (!force && computerRefreshSid === sid && computerRefreshPromise != null) return computerRefreshPromise
	const stamp: number = computerWriteSeq
	const token: number = ++computerRefreshToken
	computerRefreshSid = sid
	const task: Promise<void> = (async (): Promise<void> => {
		try {
			await ensureConnected(devices.activeDeviceId.value)
			const body: ApiBody = await request('GET', '/web/chat/models', 'sessionId=' + encodeURIComponent(sid), '', boundRoot.value, 'application/json')
			if (boundSession.value !== sid || !kernelOk(body)) return
			const data: ApiBody = body['data'] as ApiBody
			applyComputerEcho(data, stamp)
		} catch (_) {
			// 回显失败不阻塞；保持当前（默认关）态
		} finally {
			// 只有本条仍是最新一次回读才释放单飞槽（期间可能已被更新的回读接管）
			if (computerRefreshToken === token) {
				computerRefreshPromise = null
				computerRefreshSid = ''
			}
		}
	})()
	computerRefreshPromise = task
	return task
}

/** 按当前会话回读权限档位（accessMode）。
 *  【2026-12-20 codereview 补漏】与 refreshComputerUse 同款职责：权限档位是会话真值，
 *  必须能随时向内核取（失败回滚后本地 prev 是猜测；桌面端也可能在同一会话改过档）。
 *  守卫与 applySelection 的权限回读一致：本地切档在途（permissionWriteGen !== 0）时让位，
 *  发起后本地又切过（stamp 不匹配）整条丢弃 —— 旧响应不得冲掉用户刚点的档位。
 *  欢迎态（无 sid）没有会话可读，直接早退（欢迎态档位是本地继承值）。 */
let permissionRefreshToken: number = 0
async function refreshPermission(): Promise<void> {
	const sid: string = boundSession.value
	if (sid.length === 0) return
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0 || !devices.deviceOnline.value) return
	const stamp: number = permissionWriteGen
	const scopeStamp: number = permissionSeq
	const token: number = ++permissionRefreshToken
	try {
		await ensureConnected(devices.activeDeviceId.value)
		const body: ApiBody = await request('GET', '/web/chat/models',
			'sessionId=' + encodeURIComponent(sid) + '&root=' + encodeURIComponent(boundRoot.value),
			'', boundRoot.value, 'application/json')
		if (token !== permissionRefreshToken) return
		if (boundSession.value !== sid || !kernelOk(body)) return
		const data: ApiBody = body['data'] as ApiBody
		const accessRaw: string = fieldString(data, 'accessMode')
		if (accessRaw !== 'full' && accessRaw !== 'default') return
		// 本地切档在途 / 发起后又切过 → 让位（与 applySelection 的权限分支同一判据）；
		// 归属已变（换设备 / 登出 / 切会话 / 新建会话）→ 整条丢弃，绝不把别的会话 / 别的内核的档位写进来
		if (permissionWriteGen !== 0 || stamp !== permissionWriteGen) return
		if (scopeStamp !== permissionSeq) return
		permission.value = accessRaw
		const cached: ModelConfig | undefined = sessionSelectionCache.get(sid)
		if (cached != null) {
			sessionSelectionCache.set(sid, { model: cached.model, think: cached.think, context: cached.context, permission: accessRaw })
		}
	} catch (_) {
		// 回读失败保持当前态（不因为一次网络抖动把档位显示成别的）
	}
}

/** 切换电脑控制并持久化。
 *  【为什么打开也要走乐观回显 + 失败回滚】桌面同款：界面先亮起、提交失败再弹回并报错。
 *  反过来做（等成功才亮）会出现「点了没反应」；不 rollback 则是「界面显示已开启、内核没门控」的
 *  权限谎报——后者比前者危险得多，所以 rollback 是硬要求。
 *
 *  返回值只表示「是否受理」；最终结果走 onDone(ok)。未受理也会以 onDone(false) 通知一次，
 *  调用方只需处理 onDone 一个出口（移动端已禁用 toast，console.warn 用户看不见）。
 *
 *  【code review 2026-12-17 · 认知只在成功时落】旧实现在乐观赋值时就 `computerKnown.set(sid, on)`，
 *  失败/超时/403 降级又写回 `prev`——prev 是乐观值之前的本地态，而超时/断链时内核可能**已经受理**
 *  （帧已写进 socket）。缓存一旦钉死，refreshComputerUse 又因 has(sid) 永久短路，
 *  手机就永远显示「关」而内核其实是「开」。现在：成功才写认知，其余一律 delete，
 *  让下一次回显重新向内核取真值。 */
function setComputerUse(on: boolean, onDone?: (ok: boolean) => void): boolean {
	const devices = useDevices()
	const notAccepted = (): boolean => {
		if (onDone != null) onDone(false)
		return false
	}
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return notAccepted()
	const sid: string = boundSession.value
	if (sid.length === 0) {
		// 欢迎态没有会话可绑定开关：内核 computer/select 强制要求非空 sessionId。
		// 不落本地乐观态——那只会造成「界面亮着、内核没有会话可门控」的谎报。
		console.warn('[useRunEnv] ' + t('home.computer.needSession'))
		return notAccepted()
	}
	if (!computerSelectable.value) {
		console.warn('[useRunEnv] ' + t('home.computer.readonly'))
		return notAccepted()
	}
	if (!devices.deviceOnline.value) {
		console.warn('[useRunEnv] ' + t('chat.deviceOffline'))
		return notAccepted()
	}
	const prev: boolean = computerUse.value
	if (prev === on) {
		if (onDone != null) onDone(true)
		return true
	}
	const gen: number = ++computerWriteSeq
	computerWriteGen = gen
	const root: string = boundRoot.value
	computerUse.value = on
	// 乐观值只上界面，不落认知：内核确认成功才写 computerKnown（见 settle）
	computerKnown.delete(sid)
	const settle = (ok: boolean): void => {
		// 仅当仍是最新一次切换、且用户没切走会话时才落最终态（晚到的旧结果不能打回新选择）
		const current: boolean = computerWriteGen === gen && boundSession.value === sid
		if (current) {
			computerWriteGen = 0
			if (ok) {
				computerKnown.set(sid, on)
			} else {
				computerUse.value = prev
				// 作废认知：超时/断链时内核可能已受理，本地 prev 未必等于内核真值，
				// 必须让下一次回显重新取真值，否则会永久显示一个与内核无关的状态。
				computerKnown.delete(sid)
				console.warn('[useRunEnv] ' + t('home.computer.failed'))
				// 不等用户下次开弹层：失败后的本地值是**猜测**（POST 可能已生效），
				// 立刻回读一次把界面拉回内核真值，避免「以为关掉了其实开着」。
				// force：在途那条是失败之前发起的，复用它等于没回读。
				refreshComputerUse(true).catch((_err): void => {})
			}
		}
		// onDone 无条件通知一次：调用方的视图收口不能依赖「是否仍是最新一次」
		if (onDone != null) onDone(ok)
	}
	ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
		// 与其它选择器同一归属口径：sessionId + cwd（→ X-Session-Cwd），否则开关会写进
		// 全局那份 context.json，而 run 读的是项目绑定的那份 —— 回显与实际门控不一致。
		return request('POST', '/web/chat/computer/select', '',
			'sessionId=' + encodeURIComponent(sid) + '&computerUse=' + (on ? 'true' : 'false'),
			root, 'application/x-www-form-urlencoded')
	}).then((body: ApiBody): void => {
		const code: string = String(body['code'] ?? '')
		if (code === '404' || code === '403') {
			// 内核无此路由（Java 内核）/ 旧版桌面壳未放行白名单：只读降级，绝不伪造成功
			computerSelectable.value = false
			console.warn('[useRunEnv] ' + t('home.computer.readonly'))
			settle(false)
			return
		}
		settle(kernelOk(body))
	}, (): void => {
		settle(false)
	})
	return true
}

function normalizeThinking(value: string): string {
	if (value.length === 0 || value === 'off') return 'auto'
	if (value === 'minimal') return 'low'
	return value
}

function thinkLabel(value: string): string {
	const key: string | undefined = THINK_LABEL_KEYS[value]
	return key != null ? t(key) : value
}

function thinkDesc(value: string): string {
	const key: string | undefined = THINK_LABEL_KEYS[value]
	return key != null ? t(key + 'Desc') : ''
}

function autoThinkOption(): LevelOption {
	return { name: thinkLabel('auto'), value: 'auto', desc: thinkDesc('auto') }
}

function contextLabel(tokens: number): string {
	if (tokens >= 1000000 && tokens % 1000000 === 0) return (tokens / 1000000).toString() + 'M'
	if (tokens >= 1000 && tokens % 1000 === 0) return (tokens / 1000).toString() + 'K'
	return tokens.toString()
}

function fallbackContextWindows(): LevelOption[] {
	const list: LevelOption[] = []
	FALLBACK_CONTEXT_OPTIONS.forEach((tokens: number): void => {
		list.push({ name: contextLabel(tokens), value: tokens.toString(), desc: t('model.context.desc') })
	})
	return list
}

function canonicalModelName(raw: string): string {
	if (raw.length === 0) return ''
	const found: ModelOption | undefined = models.value.find((item: ModelOption): boolean => item.name === raw || item.model === raw)
	return found != null ? found.name : raw
}

function modelOptionOf(raw: string): ModelOption | undefined {
	return models.value.find((item: ModelOption): boolean => item.name === raw || item.model === raw)
}

/** 只读：某模型可选的思考档位（**不改**任何会话状态）。
 *  【codereview 2026-12-15】定时任务新建面板等「不绑定聊天会话」的选择器要按**任务自己那份**
 *  模型算档位；走 syncOptionsForModel 会把全局会话的 thinkValue/contextValue 按任务的模型
 *  重新收敛（会话态还会补发 select），用户点一下定时任务的模型就把聊天的档位改了。 */
export function thinkLevelsForModel(modelName: string): LevelOption[] {
	return buildThinkLevels(canonicalModelName(modelName))
}

/** 构建某模型可选思考档位：auto 置顶；明确下发空数组=不可调，仅 auto；字段缺失按 standard 兜底。
 *
 *  【关键】兜底必须无条件生效（对齐桌面 model-selector.js:161-163
 *  `if (levels == null) levels = fallbackThinkingLevels(row.standard)`）：
 *  早期实现要求 `standard.length > 0` 才兜底，而多数服务商并未下发 standard，
 *  结果 codes 只剩 ['auto'] → thinkSelectable=false → 整行档位被隐藏，
 *  用户看到的就是「思考等级没法选」。 */
function buildThinkLevels(modelName: string): LevelOption[] {
	const model: ModelOption | undefined = modelOptionOf(modelName)
	const codes: string[] = ['auto']
	// 【三态语义，抄 model-selector.js:120 / 163】
	//   字段缺失（hasThinkingLevels=false）→ 后端未下发 → 按 standard 兜底；
	//   下发空数组（hasThinkingLevels=true 且 length=0）→ 明确不可调 → 只留 auto，绝不兜底；
	//   下发非空数组 → 用内核给的真实档位。
	// 旧实现无条件兜底，把「明确不可调」的模型也编出 low/medium/high，
	// 用户选了这些内核不认的档位，发出去等于没选（表现为「思考等级选了没用」）。
	let levels: string[] = model != null ? model.thinkingLevels : []
	const hasLevelsField: boolean = model != null && model.hasThinkingLevels
	if (!hasLevelsField) {
		const std: string = model != null ? model.standard.toLowerCase() : ''
		levels = std.indexOf('anthropic') >= 0 || std.indexOf('claude') >= 0
			? ['low', 'medium', 'high', 'xhigh', 'max']
			: ['low', 'medium', 'high']
	}
	levels.forEach((code: string): void => {
		// 桌面 thinkingOptionsForModel 不归一：Rust 会下发 minimal，归一会把两档合并少渲染一档
		if (code === 'auto') return
		if (codes.indexOf(code) < 0) codes.push(code)
	})
	return codes.map((code: string): LevelOption => {
		return { name: thinkLabel(code), value: code, desc: thinkDesc(code) }
	})
}

function validThinkCode(code: string, modelName: string): string {
	const levels: LevelOption[] = buildThinkLevels(modelName)
	const found: LevelOption | undefined = levels.find((item: LevelOption): boolean => item.value === code)
	return found != null ? code : 'auto'
}

function validContextTokens(raw: string): string {
	const found: LevelOption | undefined = contextWindows.value.find((item: LevelOption): boolean => item.value === raw)
	if (found != null) return found.value
	const parsed: number = parseInt(raw)
	if (!isNaN(parsed)) {
		const byNumber: LevelOption | undefined = contextWindows.value.find((item: LevelOption): boolean => item.value === parsed.toString())
		if (byNumber != null) return byNumber.value
	}
	return DEFAULT_CONTEXT_TOKENS
}

/** 思考档位强度序：用于挑「当前模型支持的最高档」。未知码不参与（0）。 */
const THINK_RANK: Record<string, number> = {
	minimal: 1,
	low: 2,
	medium: 3,
	high: 4,
	xhigh: 5,
	max: 6
}

/** 当前模型可选档位里的最高思考码；模型不可调（只有 auto）时返回空串，调用方保持 auto */
function topThinkCode(modelName: string): string {
	let best: string = ''
	let bestRank: number = 0
	buildThinkLevels(modelName).forEach((item: LevelOption): void => {
		const rank: number = THINK_RANK[item.value] ?? 0
		if (rank > bestRank) {
			bestRank = rank
			best = item.value
		}
	})
	return best
}

/** 上下文选项里的最大窗口（token 数串）。
 *  内核未下发选项（仍是本地兜底清单）时返回空串：兜底里的 1M 内核未必支持，
 *  绝不能把它当默认值推给内核。 */
function maxContextTokens(): string {
	if (!contextOptionsFromKernel) return ''
	let best: string = ''
	let bestValue: number = -1
	contextWindows.value.forEach((item: LevelOption): void => {
		const parsed: number = parseInt(item.value)
		if (!isNaN(parsed) && parsed > bestValue) {
			bestValue = parsed
			best = item.value
		}
	})
	return best
}

/** 默认档位：用户没显式选过时，思考取当前模型最高档、上下文取最大窗口。
 *
 *  【为什么放在这里而不是只改初值】内核回读的 thinkingDepth=auto / contextLength=contextLengthDefault
 *  都表示「可能从未设置」，只改 ref 初值会被 GET 回读立刻打回 auto/256K，界面看着像没生效。
 *  显式点选过的会话（explicit*Keys）永远优先，绝不被默认值顶掉。
 *
 *  【为什么还要 derived*Keys】只判 `=== 'auto'` 不够：换模型时旧模型的默认档（比如 high）
 *  在新模型里可能不是最高（新模型有 max），若不重算就会永远停在旧模型的档位上。
 *  derived* 记录「当前值是本端默认算出来的」，换模型时允许重算；
 *  内核回读到真实值时清掉，用户显式点选时由 explicit* 永久锁死。
 *
 *  【两个必须的前置条件，缺一就整函数不生效】
 *   1) models 非空：清单未加载（离线/未登录/刚切设备）时 buildThinkLevels('') 会走
 *      「字段缺失 → 按 standard 兜底」分支，凭空编出 low/medium/high，topThinkCode 拿到 high，
 *      于是「任何模型都默认 high」；更要命的是它会写进 sessionSelectionCache，
 *      之后 applySelection 的缓存短路分支直接 return，真实回读永远进不来——假值被永久焊死。
 *   2) 上下文选项来自内核：本地兜底清单的 1M 内核未必支持，推过去就是无效 select。
 *
 *  升级后写缓存（防后续缓存命中回退）并按会话登记 pending（补发 select，
 *  否则就是「界面显示最高档、内核仍按旧档跑」的谎报）。 */
function applyDefaultMax(): void {
	// 模型清单未加载 → 没有任何可信档位表，整函数不生效（见上方条件 1）
	if (models.value.length === 0) return
	const key: string = boundSession.value.length > 0 ? boundSession.value : WELCOME_CACHE_KEY
	let thinkNext: string = thinkValue.value
	let contextNext: string = contextValue.value
	const thinkDerivable: boolean = thinkValue.value === 'auto' || derivedThinkKeys.has(key)
	const contextDerivable: boolean = contextValue.value === kernelContextDefault || derivedContextKeys.has(key)
	if (!explicitThinkKeys.has(key) && thinkDerivable) {
		const top: string = topThinkCode(selectedModelId.value)
		// 换模型后新模型不可调（只有 auto）→ 回落 auto，并保持「可重算」标记
		if (top.length > 0) thinkNext = top
	}
	if (!explicitContextKeys.has(key) && contextDerivable) {
		const top: string = maxContextTokens()
		if (top.length > 0) contextNext = top
	}
	const thinkChanged: boolean = thinkNext !== thinkValue.value
	const contextChanged: boolean = contextNext !== contextValue.value
	if (!thinkChanged && !contextChanged) return
	thinkValue.value = thinkNext
	contextValue.value = contextNext
	if (boundSession.value.length === 0) {
		inheritedThink = thinkNext
		inheritedContext = contextNext
	}
	// 标记「本端默认算出来的」：换模型时允许按新模型重算最高档
	if (thinkChanged) derivedThinkKeys.add(key)
	if (contextChanged) derivedContextKeys.add(key)
	// 只有会话态需要补发 select；欢迎态由 inheritSelectionToSession 落盘
	if (boundSession.value.length > 0) {
		if (thinkChanged && thinkNext !== 'auto') markPending(key, true, false)
		if (contextChanged) markPending(key, false, true)
	}
	const cached: ModelConfig | undefined = sessionSelectionCache.get(key)
	sessionSelectionCache.set(key, cached != null
		? { model: cached.model, think: thinkNext, context: contextNext, permission: cached.permission }
		: { model: selectedModelId.value, think: thinkNext, context: contextNext, permission: permission.value })
}

/** 登记某会话待补发的项（按会话累加，不覆盖另一项）。
 *  `model` 是模型点选本身没被内核受理时的补发标记（见 PendingDefaults）。 */
function markPending(key: string, think: boolean, context: boolean, model: boolean = false): void {
	const prev: PendingDefaults | undefined = pendingDefaults.get(key)
	pendingDefaults.set(key, {
		think: (prev != null && prev.think) || think,
		context: (prev != null && prev.context) || context,
		model: (prev != null && prev.model) || model
	})
}

/** 把默认档位升级同步给内核（仅会话态；欢迎态由 inheritSelectionToSession 落盘）。
 *
 *  【三项与旧实现的实质差异】
 *   1) pending 按会话隔离：旧实现是模块级单例，A 会话算出的补发会在 B 会话触发时
 *      用 B 的 sid 发出去（会话级串台）。
 *   2) 失败/中断时把 pending 放回去：旧实现开头就清标志，之后无论因代次不符提前 return、
 *      连接失败还是业务失败都永久丢失，界面永久停在「显示最高档、内核跑旧档」。
 *   3) 校验 kernelOk：request 只在传输层失败时 reject，业务 code≠200 是 resolve 的，
 *      旧实现的 try/catch 兜不住业务失败，会把没被接受的档位当成功。
 *
 *  重试上限 3 次（避免离线时反复刷屏），用户显式选择会直接清掉本会话 pending。 */
async function pushPendingDefaults(): Promise<void> {
	const sid: string = boundSession.value
	if (sid.length === 0) return
	const pending: PendingDefaults | undefined = pendingDefaults.get(sid)
	if (pending == null) return
	if (!pending.think && !pending.context && !pending.model) {
		pendingDefaults.delete(sid)
		return
	}
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return
	// 提交前捕获会话代次、写入代次、目标值与 root：await 期间切了会话/换了 root/用户又点了档位，
	// 就绝不能把旧值写到新会话上（会话级串台）
	const generation: number = sessionGeneration
	const writeGen: number = writeGeneration
	const thinkCode: string = thinkValue.value
	const contextTokens: string = contextValue.value
	const modelName: string = selectedModelId.value
	const root: string = boundRoot.value
	try {
		await ensureConnected(devices.activeDeviceId.value)
		if (generation !== sessionGeneration || writeGen !== writeGeneration) return
		let modelOk: boolean = true
		let thinkOk: boolean = true
		let contextOk: boolean = true
		// 模型点选补发：与 applyModelConfig 的字段口径完全一致（modelName = 内核可识别的 name）。
		// 少了这一段，用户点选的那次失败后内核永远停在旧模型，而界面早已显示新模型 ——
		// 之后每一轮都会跑到旧模型上（「选了三方、官方 minimax 却有调用记录」）。
		if (pending.model && modelName.length > 0) {
			try {
				const body: ApiBody = await request('POST', '/web/chat/models/select', '',
					'modelName=' + encodeURIComponent(modelName) + '&sessionId=' + encodeURIComponent(sid),
					root, 'application/x-www-form-urlencoded')
				modelOk = kernelOk(body)
			} catch (_) {
				modelOk = false
			}
		}
		if (pending.think && thinkCode !== 'auto') {
			try {
				const body: ApiBody = await request('POST', '/web/chat/thinking/select', '',
					'sessionId=' + encodeURIComponent(sid) + '&depth=' + encodeURIComponent(thinkCode),
					root, 'application/x-www-form-urlencoded')
				thinkOk = kernelOk(body)
			} catch (_) {
				thinkOk = false
			}
		}
		if (pending.context) {
			try {
				const body: ApiBody = await request('POST', '/web/chat/context/select', '',
					'sessionId=' + encodeURIComponent(sid) + '&contextLength=' + encodeURIComponent(contextTokens),
					root, 'application/x-www-form-urlencoded')
				contextOk = kernelOk(body)
			} catch (_) {
				contextOk = false
			}
		}
		// 失败的项放回 pending，留给下一次回读补发；成功的项清掉
		const retry: PendingDefaults = {
			think: pending.think && !thinkOk,
			context: pending.context && !contextOk,
			model: pending.model && !modelOk
		}
		if (retry.think || retry.context || retry.model) {
			const attempt: number = pendingAttempts.get(sid) ?? 0
			if (attempt < 3) {
				pendingAttempts.set(sid, attempt + 1)
				pendingDefaults.set(sid, retry)
			} else {
				// 连续失败 3 次：不再自动补发（避免离线刷屏），保留本地回显；
				// 用户下次显式选择会整体提交三项，自愈
				pendingDefaults.delete(sid)
			}
		} else {
			pendingDefaults.delete(sid)
			pendingAttempts.delete(sid)
		}
	} catch (_) {
		// 连接失败：pending 原样保留（不清除），下次回读再试
	}
}

/** 每会话补发重试次数：防离线时反复刷屏 */
const pendingAttempts: Map<string, number> = new Map<string, number>()

export function parseModelRows(data: ApiBody): ModelOption[] {
	const list: ModelOption[] = []
	if (!Array.isArray(data.list)) return list
	const rows = data.list as ApiBody[]
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i]
		const id: string = fieldString(row, 'model')
		const name: string = fieldString(row, 'name')
		if (id.length === 0 && name.length === 0) continue
		const levels: string[] = []
		const hasLevels: boolean = Array.isArray(row.thinkingLevels)
		if (hasLevels) {
			const raw = row.thinkingLevels as string[]
			for (let j = 0; j < raw.length; j++) {
				if (typeof raw[j] === 'string') levels.push(raw[j])
			}
		}
		list.push({
			model: id.length > 0 ? id : name,
			name: name.length > 0 ? name : id,
			desc: fieldString(row, 'description'),
			provider: fieldString(row, 'provider'),
			providerId: fieldString(row, 'providerId'),
			standard: fieldString(row, 'standard'),
			thinkingLevels: levels,
			hasThinkingLevels: hasLevels
		})
	}
	return list
}

function applyContextOptions(data: ApiBody): void {
	const windows: LevelOption[] = []
	if (Array.isArray(data.contextOptions)) {
		const opts = data.contextOptions as number[]
		for (let i = 0; i < opts.length; i++) {
			const tokens = opts[i]
			if (typeof tokens !== 'number') continue
			windows.push({ name: contextLabel(tokens), value: tokens.toString(), desc: t('model.context.desc') })
		}
	}
	if (windows.length > 0) {
		contextWindows.value = windows
		// 只有内核真实下发的选项才能当默认值来源（本地兜底清单里的 1M 内核未必支持）
		contextOptionsFromKernel = true
	}
	// 内核「未设置」哨兵（contextLengthDefault）：回读值等于它才按默认最大窗口处理
	const def: any = data.contextLengthDefault
	if (typeof def === 'number' || typeof def === 'string') {
		const defStr: string = String(def)
		if (defStr.length > 0) kernelContextDefault = defStr
	}
}

/** 回读 selected/thinkingDepth/contextLength；欢迎态已有本地继承值时只刷选项，不冲掉它。
 *  会话级缓存命中时一律用缓存值刷新回显，内核旧值不再覆盖用户点选/新会话继承。
 *  computerStamp 必须在发起 GET **之前**捕获（与 writeGen 同纪律）：否则「GET 在途 → 用户拨开关
 *  → 开关结算（computerWriteGen 归零）→ 旧 GET 才回来」会把内核旧值盖在刚确认的新状态上。 */
function applySelection(data: ApiBody, writeGen: number, computerStamp: number, permStamp: number): void {
	const cacheKey: string = boundSession.value.length > 0 ? boundSession.value : WELCOME_CACHE_KEY
	// 【电脑控制回显与权限同款：不受模型闸门/缓存短路保护】它是会话真值，
	// 欢迎态本地选择或缓存命中时若跳过回读，本端就永远拿不到桌面上拨过的状态。
	// applyComputerEcho 内部自带「本地写入在途 / 发起后本地又动过则让位」的守卫，
	// 不会冲掉在途的本地切换。
	applyComputerEcho(data, computerStamp)
	// 【权限回读不受模型闸门/缓存短路保护】accessMode 是会话真值：欢迎态本地选择
	// 或缓存命中时若跳过回读，上一会话的 full 档会静默扩散（P0）。仅本地切档在途
	// （permissionWriteGen 已推进）时让位，防止旧 GET 冲掉用户刚点的档位。
	const accessRaw: string = fieldString(data, 'accessMode')
	// 【2026-12-20 codereview 补漏】再加一层归属代次：permissionWriteGen 结算后归零，
	// 「发起后本地又切过 / 换设备 / 切会话」时它可能重新等于 0，旧 GET 就能把别的会话 /
	// 别的内核的档位写进来（跨设备/跨会话串台）。permStamp 不匹配一律丢弃。
	if ((accessRaw === 'full' || accessRaw === 'default') && permissionWriteGen === 0 && permStamp === permissionSeq) {
		permission.value = accessRaw
		const prev: ModelConfig | undefined = sessionSelectionCache.get(cacheKey)
		if (prev != null) {
			sessionSelectionCache.set(cacheKey, { model: prev.model, think: prev.think, context: prev.context, permission: accessRaw })
		}
	}
	if (writeGen !== writeGeneration || welcomeHasLocalSelection) return
	const cached: ModelConfig | undefined = sessionSelectionCache.get(cacheKey)
	if (cached != null) {
		// 缓存命中：不读 data 的 selected/thinkingDepth/contextLength；上下文选项与档位仍由调用方刷新
		selectedModelId.value = cached.model
		thinkValue.value = cached.think
		contextValue.value = cached.context
		return
	}
	selectedModelId.value = canonicalModelName(fieldString(data, 'selected'))
	// 仅回显归一：minimal 是内核原始档位，选项构造与提交都不归一
	thinkValue.value = normalizeThinking(fieldString(data, 'thinkingDepth'))
	const ctxRaw = data.contextLength
	const ctx: string = typeof ctxRaw === 'number' ? (ctxRaw as number).toString() : fieldString(data, 'contextLength')
	contextValue.value = ctx.length > 0 ? validContextTokens(ctx) : kernelContextDefault
	// 回读到的是内核真值：清掉「本端默认算出来的」标记，值不再随换模型重算
	//（只有哨兵值 auto / contextLengthDefault 仍会被 applyDefaultMax 当未设置升级）
	derivedThinkKeys.delete(cacheKey)
	derivedContextKeys.delete(cacheKey)
	// 【默认最高档】回读值 = 内核「从未设置」哨兵（thinking auto / contextLengthDefault）
	// 时才算未设置；用户在内核/桌面显式选过的档位原样保留，绝不覆盖。
	applyDefaultMax()
	// 回读结果同样入缓存：同一会话再次打开弹层直接短路，不再向内核重拉旧选中值
	sessionSelectionCache.set(cacheKey, {
		model: selectedModelId.value, think: thinkValue.value, context: contextValue.value, permission: permission.value
	})
}

/** 档位表内容是否等价：value/name/desc 全同视为同一份表。
 *  【2026-12-20 闪退真因修复配套】见 syncOptionsForModel 注释。 */
function sameThinkLevels(a: LevelOption[], b: LevelOption[]): boolean {
	if (a.length !== b.length) return false
	for (let i = 0; i < a.length; i++) {
		if (a[i].value !== b[i].value || a[i].name !== b[i].name || a[i].desc !== b[i].desc) return false
	}
	return true
}

function syncOptionsForModel(modelName: string): void {
	const name: string = canonicalModelName(modelName)
	// 【2026-12-20 闪退真因修复配套】改前无条件 `thinkLevels.value = buildThinkLevels(name)`：
	// 每次 sync（每次点选、每次 watch 触发）都换成一个全新数组 + 全新对象，即使档位内容一字未变
	//（典型：点选当前已选中的那一项）。这会无谓地触发弹层三级页 v-for 全量重建。
	// 与 app-model-sheet 的「离开三级页同帧卸载」叠加时，是否/何时崩取决于引擎对该帧的处理——
	// 内容等价时保持原数组引用，把没必要的重建彻底去掉（有变化才换，行为不变）。 */
	const nextLevels: LevelOption[] = buildThinkLevels(name)
	if (!sameThinkLevels(thinkLevels.value, nextLevels)) thinkLevels.value = nextLevels
	const code: string = validThinkCode(thinkValue.value, name)
	if (code !== thinkValue.value) {
		thinkValue.value = code
		if (boundSession.value.length === 0) {
			// 欢迎态收敛档位时三项继承值全量同步，会话态不动继承值
			inheritedModel = name
			inheritedThink = code
			inheritedContext = contextValue.value
		}
	}
	if (contextWindows.value.length === 0) contextWindows.value = fallbackContextWindows()
	// 内核 WebController / 桌面 model-selector：仅有 auto 时隐藏整行思考档位
	thinkSelectable.value = thinkLevels.value.length > 1
	// 换模型后档位表变了：未显式选过的会话按新模型的最高档重新落默认
	applyDefaultMax()
}

function currentConfig(): ModelConfig {
	return { model: selectedModelId.value, think: thinkValue.value, context: contextValue.value, permission: permission.value }
}

/** 拉取真实模型清单；会话态用当前 sessionId 回读，首页欢迎页用 sessionId='' 读全局默认。
 *  cwd 与 input 同源，避免项目会话读写到全局那份 context.json。 */
export async function refreshModels(force: boolean = false): Promise<void> {
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0 || !devices.deviceOnline.value) {
		// 设备离线/未登录时保留旧清单与档位：清空会让弹层一打开就「思考/上下文都没法选」
		return
	}
	if (force) invalidateModelRequests()
	if (modelsLoading.value) return
	if (!force && models.value.length > 0 && Date.now() - lastModelFetch < 60000) {
		await refreshSessionSelection()
		return
	}
	const requestId: number = ++modelRequestGeneration
	const deviceKey: string = devices.activeDeviceId.value
	const sid: string = boundSession.value
	const root: string = boundRoot.value
	modelsLoading.value = true
	try {
		// 代次必须在第一个 await 之前捕获：ensureConnected 期间用户可能已点选模型，
		// 若届时再读 writeGeneration，旧 GET 会误认自己是最新请求并覆盖乐观回显。
		const generation: number = sessionGeneration
		const writeGen: number = writeGeneration
		const computerStamp: number = computerWriteSeq
		const permStamp: number = permissionSeq
		await ensureConnected(deviceKey)
		const query: string = 'sessionId=' + encodeURIComponent(sid) + '&root=' + encodeURIComponent(root)
		const body: ApiBody = await request('GET', '/web/chat/models', query, '', root)
		if (requestId !== modelRequestGeneration || devices.activeDeviceId.value !== deviceKey) return
		if (boundSession.value !== sid || boundRoot.value !== root) return
		if (!kernelOk(body) || generation !== sessionGeneration || writeGen !== writeGeneration) return
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		models.value = parseModelRows(data)
		lastModelFetch = Date.now()
		applyContextOptions(data)
		applySelection(data, writeGen, computerStamp, permStamp)
		syncOptionsForModel(selectedModelId.value)
		if (boundSession.value.length === 0 && !welcomeHasLocalSelection) {
			inheritedModel = selectedModelId.value
			inheritedThink = thinkValue.value
			inheritedContext = contextValue.value
		}
		// 默认档位被升级后同步给内核，否则界面显示最高档、内核仍按旧档跑
		pushPendingDefaults().catch((_err): void => {})
	} catch (_) {
		// 拉取失败保持旧清单与选项；选择是低频操作，发送链路会另行报错
	} finally {
		if (requestId === modelRequestGeneration) modelsLoading.value = false
	}
}

/**
 * 只读刷新**模型清单 + 上下文选项** —— 绝不碰任何会话选择状态。
 *
 * 【为什么必须与 refreshModels 分开 · 2026-12-24】`refreshModels` 不只是拉清单，它落地时
 * 还会 `applySelection`（回写全局 selectedModelId / thinkValue / contextValue / permission）、
 * `syncOptionsForModel`（按拉到的模型重算会话档位）、`pushPendingDefaults`（把算出来的默认档
 * **提交给内核**）。定时任务面板的模型选择器是 detached（受控）模式 —— 它的当前值取任务自己
 * 那一份，本就不该读写聊天会话；可它打开时调用的却是 `refreshModels`，于是「给定时任务挑个
 * 模型」这一个动作，会顺手把当前聊天会话的模型/思考档/上下文一起改掉，甚至向内核补发一次
 * select。用户只是打开任务面板看了一眼，聊天会话的档位就被改了。
 *
 * detached 选择器只需要清单与选项本身（`thinkLevelsForModel` / `contextWindows` 都是只读消费），
 * 所以走这一条：拉完就停，不回写、不提交。
 */
export async function refreshModelOptions(force: boolean = false): Promise<void> {
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0 || !devices.deviceOnline.value) {
		// 离线/未登录：保留旧清单与选项（与 refreshModels 同口径，清空会让弹层一打开就没得选）
		return
	}
	if (force) invalidateModelRequests()
	if (modelsLoading.value) return
	// 缓存期内不重复拉几百行模型表（与 refreshModels 同口径）
	if (!force && models.value.length > 0 && Date.now() - lastModelFetch < 60000) return
	const requestId: number = ++modelRequestGeneration
	const deviceKey: string = devices.activeDeviceId.value
	const sid: string = boundSession.value
	const root: string = boundRoot.value
	// 设备、会话与工作空间共同决定清单归属；任何一项变化都不能让旧响应落地。
	const generation: number = sessionGeneration
	modelsLoading.value = true
	try {
		await ensureConnected(deviceKey)
		const query: string = 'sessionId=' + encodeURIComponent(sid) + '&root=' + encodeURIComponent(root)
		const body: ApiBody = await request('GET', '/web/chat/models', query, '', root)
		if (requestId !== modelRequestGeneration || devices.activeDeviceId.value !== deviceKey) return
		if (boundSession.value !== sid || boundRoot.value !== root) return
		if (!kernelOk(body) || generation !== sessionGeneration) return
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		models.value = parseModelRows(data)
		lastModelFetch = Date.now()
		applyContextOptions(data)
	} catch (_) {
		// 拉取失败保持旧清单与选项
	} finally {
		if (requestId === modelRequestGeneration) modelsLoading.value = false
	}
}

/** 会话切换 / 弹层反复打开时只回读选中值，不重拉几百行模型表。
 *  桌面 app-history.js:5132-5133：models 已加载且命中 per-session 缓存时不再发 GET。 */
async function refreshSessionSelection(): Promise<void> {
	if (models.value.length === 0) {
		await refreshModels(true)
		return
	}
	const cacheKey: string = boundSession.value.length > 0 ? boundSession.value : WELCOME_CACHE_KEY
	const cached: ModelConfig | undefined = sessionSelectionCache.get(cacheKey)
	if (cached != null) {
		// 缓存命中：不再发 GET；先按缓存恢复本会话回显（桌面 renderModelUI 同等语义），再本地重建档位
		selectedModelId.value = cached.model
		thinkValue.value = cached.think
		contextValue.value = cached.context
		if (permissionWriteGen === 0) permission.value = cached.permission
		syncOptionsForModel(selectedModelId.value)
		// 缓存命中不等于内核已受理：上一次点选/新会话继承失败的补发登记必须在这里也能兑现，
		// 否则它只在「整表重拉」时才被处理，期间内核一直停在旧模型。
		pushPendingDefaults().catch((_err): void => {})
		return
	}
	if (welcomeHasLocalSelection) {
		// 欢迎态已有本地选择但尚无缓存：同样只重建档位，不发 GET
		syncOptionsForModel(selectedModelId.value)
		return
	}
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0 || !devices.deviceOnline.value) return
	try {
		// 同上：代次在 await 前捕获，避免回读与「选中即生效」写入交错。
		const generation: number = sessionGeneration
		const writeGen: number = writeGeneration
		const computerStamp: number = computerWriteSeq
		const permStamp: number = permissionSeq
		await ensureConnected(devices.activeDeviceId.value)
		const query: string = 'sessionId=' + encodeURIComponent(boundSession.value) + '&root=' + encodeURIComponent(boundRoot.value)
		const body: ApiBody = await request('GET', '/web/chat/models', query, '', boundRoot.value)
		if (!kernelOk(body) || generation !== sessionGeneration || writeGen !== writeGeneration) return
		const data = body.data != null && typeof body.data === 'object' ? body.data as ApiBody : {}
		applyContextOptions(data)
		applySelection(data, writeGen, computerStamp, permStamp)
		syncOptionsForModel(selectedModelId.value)
		pushPendingDefaults().catch((_err): void => {})
	} catch (_) {
		// 回读失败保持当前回显
	}
}

/** 选中即生效：会话态三个 select 全部按同一 sessionId + cwd 提交；
 *  欢迎态只做本地乐观赋值与继承值缓存，绝不向空 sessionId 发 POST（Java 内核会物化幽灵会话），
 *  三个 select 统一由 inheritSelectionToSession 在真实 sid 上提交。
 *
 *  kind = 用户这次点的是哪一项：
 *   - 'think' / 'context'：只有被点中的那一项记为「显式选择」，另一项仍允许默认最高档；
 *   - 'model'：两项都不记显式（用户没碰档位），换模型后按新模型重算最高档；
 *   - 'all'：三项整体给定（兼容旧调用），两项都记显式。
 *  旧实现按「值是否变化」推断显式，用户换模型导致档位回落 auto 时会被误锁死。 */
async function applyModelConfig(nextModel: string, nextThink: string, nextContext: string, kind: ModelPickKind): Promise<void> {
	const target: ModelOption | undefined = modelOptionOf(nextModel)
	const modelName: string = target != null ? target.name : (nextModel.length > 0 ? nextModel : selectedModelId.value)
	const sid: string = boundSession.value
	const cwd: string = boundRoot.value
	const thinkCode: string = validThinkCode(nextThink, modelName)
	const contextTokens: string = validContextTokens(nextContext)
	// 任何本地选择都让此前发起的 GET 回读失效；否则「打开弹层 → 点模型 → 旧 GET 回来」会回退回显
	writeGeneration += 1

	const cacheKey: string = sid.length > 0 ? sid : WELCOME_CACHE_KEY
	// 只有用户真正点中的那一项才算显式选择；被显式选择的那项同时清掉「可重算」标记
	if (kind === 'think' || kind === 'all') {
		explicitThinkKeys.add(cacheKey)
		derivedThinkKeys.delete(cacheKey)
	}
	if (kind === 'context' || kind === 'all') {
		explicitContextKeys.add(cacheKey)
		derivedContextKeys.delete(cacheKey)
	}

	selectedModelId.value = modelName
	thinkValue.value = thinkCode
	contextValue.value = contextTokens
	syncOptionsForModel(modelName)
	// 【提交值必须取 syncOptionsForModel 之后的最终值】换模型时未被显式选择的那一项
	// 会被 applyDefaultMax 升级（如旧模型只有 auto、新模型有档位），仍提交点选前的旧值
	// 就会「界面显示最高档、内核跑旧档」。
	const finalThink: string = thinkValue.value
	const finalContext: string = contextValue.value
	inheritedModel = modelName
	inheritedThink = finalThink
	inheritedContext = finalContext
	// 缓存必须在任何 await 之前写：POST 失败也会保留本地选择，不再被下次 GET 冲掉
	sessionSelectionCache.set(cacheKey, {
		model: modelName, think: finalThink, context: finalContext, permission: permission.value
	})
	if (sid.length === 0) {
		// Java 内核对空 sessionId 会物化幽灵会话，Rust 才写全局默认；
		// 桌面从不用空 sid。欢迎态只做本地乐观值，统一由 inheritSelectionToSession 落盘。
		welcomeHasLocalSelection = true
		pendingDefaults.delete(cacheKey)
		pendingAttempts.delete(cacheKey)
		return
	}
	// 本次点选已把三个 select 整体提交（值即 finalThink/finalContext），
	// syncOptionsForModel 期间登记的默认补发已作废，否则会拿同一份值再覆盖一次
	pendingDefaults.delete(cacheKey)
	pendingAttempts.delete(cacheKey)

	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return
	try {
		await ensureConnected(devices.activeDeviceId.value)
		// 三个 select 各自独立收敛：绝不能用一条 try 串三个 await ——
		// 中间任何一个抛错（超时/断线一次抖动）都会让后面两个 select 永不发出，
		// 而本地三项回显已更新，于是「界面显示改好了、内核还是旧值」。
		// 每次 POST 单独兜住，坏一项不影响另外两项。
		const posts: Promise<ApiBody>[] = [
			// 内核 settings.models 的 key/name 是带前缀全名；桌面 selectModel 传 m.name，不能传裸 m.model
			request('POST', '/web/chat/models/select', '',
				'modelName=' + encodeURIComponent(modelName) + '&sessionId=' + encodeURIComponent(sid),
				cwd, 'application/x-www-form-urlencoded'),
			request('POST', '/web/chat/thinking/select', '',
				'sessionId=' + encodeURIComponent(sid) + '&depth=' + encodeURIComponent(finalThink),
				cwd, 'application/x-www-form-urlencoded'),
			request('POST', '/web/chat/context/select', '',
				'sessionId=' + encodeURIComponent(sid) + '&contextLength=' + encodeURIComponent(finalContext),
				cwd, 'application/x-www-form-urlencoded')
		]
		let modelOk: boolean = true
		let thinkOk: boolean = true
		let contextOk: boolean = true
		for (let i = 0; i < posts.length; i++) {
			try {
				const body: ApiBody = await posts[i]
				// 业务失败（code≠200）也是失败：request 只在传输层失败时 reject
				// i===0（models/select）此前**没有判**：模型点选失败被静默吞掉，界面乐观改了、
				// 内核仍停在旧模型，之后每轮都跑到旧模型上（正是「选了三方、官方有记录」）。
				if (i === 0) modelOk = kernelOk(body)
				if (i === 1) thinkOk = kernelOk(body)
				if (i === 2) contextOk = kernelOk(body)
			} catch (_) {
				// 单项失败：继续发后面两项
				if (i === 0) modelOk = false
				if (i === 1) thinkOk = false
				if (i === 2) contextOk = false
			}
		}
		// 提交失败的项重新登记补发：本地回显已是新值，内核还停在旧值，
		// 不补发就是「界面显示改好了、内核跑旧档」的谎报（下次回读时自愈）
		if (!modelOk || !thinkOk || !contextOk) markPending(cacheKey, !thinkOk, !contextOk, !modelOk)
	} catch (_) {
		// 连接失败：整体登记补发（含模型本身），本地已乐观回显，下次回读重试
		markPending(cacheKey, true, true, true)
	}
}

/** 新会话继承当前选择：必须在生成 sessionId 后、首次 input 前调用。
 *  cwd 传新会话归属根，与 /web/chat/input 的 X-Session-Cwd 完全一致。 */
export async function inheritSelectionToSession(sessionId: string, inherit?: ModelConfig, cwd?: string): Promise<void> {
	if (sessionId.length === 0) return
	if (inherit != null) {
		const target: ModelOption | undefined = modelOptionOf(inherit.model)
		inheritedModel = target != null ? target.name : inherit.model
		inheritedThink = validThinkCode(inherit.think, inheritedModel)
		inheritedContext = validContextTokens(inherit.context)
		writeGeneration += 1
	} else {
		inheritedModel = selectedModelId.value
		inheritedThink = thinkValue.value
		inheritedContext = contextValue.value
	}
	// 同步写缓存：createConversation 的 bindSession→refreshModels 会异步 GET，
	// 若不先占位，旧会话/全局默认值会抢在三个 select 之前覆盖新会话回显。
	sessionSelectionCache.set(sessionId, {
		model: inheritedModel, think: inheritedThink, context: inheritedContext, permission: permission.value
	})
	// 【显式/可重算标记必须从欢迎态原样搬到新会话，不能一律记成显式】
	// 旧实现无条件 explicitThinkKeys.add(sessionId)：欢迎态默认算出来的最高档被锁死，
	// 之后在新会话里换模型就再也不会按新模型重算最高档。
	// 用户在欢迎态显式点过的项仍保持显式（不被默认值顶掉）。
	if (explicitThinkKeys.has(WELCOME_CACHE_KEY)) explicitThinkKeys.add(sessionId)
	if (explicitContextKeys.has(WELCOME_CACHE_KEY)) explicitContextKeys.add(sessionId)
	if (derivedThinkKeys.has(WELCOME_CACHE_KEY)) derivedThinkKeys.add(sessionId)
	if (derivedContextKeys.has(WELCOME_CACHE_KEY)) derivedContextKeys.add(sessionId)
	pendingDefaults.delete(sessionId)
	pendingAttempts.delete(sessionId)
	const root: string = cwd != null ? cwd : boundRoot.value
	const devices = useDevices()
	if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0 || !devices.deviceOnline.value) return
	try {
		await ensureConnected(devices.activeDeviceId.value)
		// 三个 select 并发提交、各自兜住异常：串行 await 在网络抖动时最坏会累计
		// 3×timeout（约百秒），而 ready Promise 卡住 /web/chat/input，用户看到「发了没反应」。
		// 三项互不依赖（同一 sessionId + cwd），与 applyModelConfig 的 posts 口径一致。
		const jobs: Promise<void>[] = []
		if (inheritedModel.length > 0) {
			// 继承的模型是全链路的第一块砖：它没被内核受理，新会话的模型就只存在于本端
			// 界面（内核态仍为空 → 该会话下一轮会掉到 defaultModel，典型就是官方 minimax）。
			// 所以这里不能像别的项那样「失败静默」：业务失败/传输失败都登记补发，让
			// 下一次回读把 models/select 重发；同时 sendMessage 的 input 也带 model 兜底。
			jobs.push(request('POST', '/web/chat/models/select', '',
				'modelName=' + encodeURIComponent(inheritedModel) + '&sessionId=' + encodeURIComponent(sessionId),
				root, 'application/x-www-form-urlencoded').then((body: ApiBody): void => {
				if (!kernelOk(body)) markPending(sessionId, false, false, true)
			}, (): void => {
				markPending(sessionId, false, false, true)
			}))
		}
		// 桌面 app-history.js:4918：auto 不必提交 thinking/select
		if (inheritedThink !== 'auto') {
			jobs.push(request('POST', '/web/chat/thinking/select', '',
				'sessionId=' + encodeURIComponent(sessionId) + '&depth=' + encodeURIComponent(inheritedThink),
				root, 'application/x-www-form-urlencoded').then((): void => {}, (): void => {}))
		}
		jobs.push(request('POST', '/web/chat/context/select', '',
			'sessionId=' + encodeURIComponent(sessionId) + '&contextLength=' + encodeURIComponent(inheritedContext),
			root, 'application/x-www-form-urlencoded').then((): void => {}, (): void => {}))
		// 权限档位随新会话继承（桌面 app-access-mode.js 同构）：欢迎态选过「允许完全访问」
		// 若不落 select，内核会话上下文停在 default，桌面端看这个会话就是默认权限。
		jobs.push(request('POST', '/web/chat/access/select', '',
			'sessionId=' + encodeURIComponent(sessionId) + '&accessMode=' + permission.value,
			root, 'application/x-www-form-urlencoded').then((): void => {}, (): void => {}))
		// 欢迎态勾过连接器：随新会话继承（桌面新会话默认不选，但用户显式勾过的必须带上）。
		// Java 无此路由：404 静默降级为只读（与 toggleConnector 同口径）。
		if (connectorSelectable.value && connectors.value.length > 0) {
			const picked: string[] = []
			connectors.value.forEach((c: ConnectorOption): void => {
				if (connectorStates.value[c.id] === true) picked.push(c.id)
			})
			if (picked.length > 0) {
				jobs.push(request('POST', '/web/chat/mcp/select', '',
					'sessionId=' + encodeURIComponent(sessionId) + '&servers=' + encodeURIComponent(JSON.stringify(picked)),
					root, 'application/x-www-form-urlencoded').then((body: ApiBody): void => {
					if (body['code'] === 404) connectorSelectable.value = false
				}, (): void => {}))
			}
		}
		await Promise.all(jobs)
	} catch (_) {
		// 继承失败不阻塞发起会话；发送链路会回落到内核默认
	}
}

function ensureWatchers(): void {
	if (watching) return
	watching = true
	const devices = useDevices()
	watch(devices.activeDeviceId, (): void => {
		// 同步解除旧会话绑定：抽屉清列表与正文回欢迎态必须发生在同一次状态提交里。
		// 只清理绑定，不在这里切视图/卸载列表，避免 vapor 同帧置脏+卸载。
		sessionGeneration += 1
		boundSession.value = ''
		boundRoot.value = ''
		// 先作废旧响应再清空：旧请求 finally 不得释放新设备的在途锁。
		invalidateModelRequests()
		deviceAssetGeneration += 1
		models.value = []
		thinkLevels.value = [autoThinkOption()]
		contextWindows.value = fallbackContextWindows()
		selectedModelId.value = ''
		lastModelFetch = 0
		sessionSelectionCache.clear()
		// 换设备 = 另一台内核的会话：显式选择记录必须一并清空，否则会把上一台设备的
		// 「用户选过」误当成这台设备的选择，默认最高档就再也不生效
		explicitThinkKeys.clear()
		explicitContextKeys.clear()
		derivedThinkKeys.clear()
		derivedContextKeys.clear()
		pendingDefaults.clear()
		pendingAttempts.clear()
		kernelContextDefault = DEFAULT_CONTEXT_TOKENS
		contextOptionsFromKernel = false
		// 技能/连接器是设备本地资产：换设备必须清空重拉，勾选态也随之复位
		skills.value = []
		connectors.value = []
		connectorStates.value = {}
		connectorSelectable.value = true
		selectedSkills.value = []
		attachTag.value = ''
		welcomeConnectorPick = false
		// 权限是会话级安全档位：换设备必须复位 default，等真实回读，绝不带旧设备的 full 档（P0）
		permission.value = PERMISSIONS[0].name
		permissionWriteGen = 0
		permissionSeq += 1
		// 电脑控制同理：换设备 = 另一台内核的会话，本端认知全部作废，一律回「关」
		resetComputerState()
		refreshModels(true)
	}, { flush: 'sync' })
	watch(gworkSignedIn(), (signedIn: boolean): void => {
		if (signedIn) {
			refreshModels(true)
		} else {
			invalidateModelRequests()
			deviceAssetGeneration += 1
			models.value = []
			thinkLevels.value = [autoThinkOption()]
			contextWindows.value = fallbackContextWindows()
			selectedModelId.value = ''
			lastModelFetch = 0
			sessionSelectionCache.clear()
			explicitThinkKeys.clear()
			explicitContextKeys.clear()
			derivedThinkKeys.clear()
			derivedContextKeys.clear()
			pendingDefaults.clear()
			pendingAttempts.clear()
			kernelContextDefault = DEFAULT_CONTEXT_TOKENS
			contextOptionsFromKernel = false
			skills.value = []
			connectors.value = []
			connectorStates.value = {}
			selectedSkills.value = []
			attachTag.value = ''
			permission.value = PERMISSIONS[0].name
			permissionWriteGen = 0
			permissionSeq += 1
			// 登出：电脑控制必须归「关」，本端认知一并清空
			resetComputerState()
		}
	})
	if (gworkSignedIn().value && devices.activeDeviceId.value.length > 0 && models.value.length === 0) {
		refreshModels(true)
	}
}

export function useRunEnv(): RunEnv {
	ensureWatchers()
	const devices = useDevices()
	const spaces = useWorkspaces()

	const device: ComputedRef<string> = devices.deviceName
	const deviceOnline: ComputedRef<boolean> = devices.deviceOnline
	const workspace: ComputedRef<string> = computed<string>((): string => workspaceLabel(spaces.current.value))

	const model: ComputedRef<string> = computed<string>((): string => {
		const found: ModelOption | undefined = modelOptionOf(selectedModelId.value)
		return found != null ? found.name : selectedModelId.value
	})
	const think: ComputedRef<string> = computed<string>((): string => thinkLabel(thinkValue.value))
	const context: ComputedRef<string> = computed<string>((): string => {
		const tokens: number = parseInt(contextValue.value)
		return isNaN(tokens) ? '' : contextLabel(tokens)
	})

	function setDevice(name: string, _online: boolean): void {
		const found: DeviceOption | undefined = devices.devices.value.find((item: DeviceOption): boolean => item.name === name)
		if (found != null) devices.selectDevice(found.deviceId)
	}

	function setWorkspace(name: string): void {
		applyWorkspace(name)
		// 欢迎态换 root 后模型清单/上下文选项按新 root 重拉：
		// 不刷新的话弹层里仍是上一个 root 的缓存，要到发送建会话 bindSession 才校正。
		// 会话态（boundSession 非空）不动——会话归属已锁定，选择器只在欢迎态出现。
		if (boundSession.value.length === 0) {
			sessionGeneration += 1
			invalidateModelRequests()
			refreshModels(true).catch((_err): void => {})
		}
	}

	/** 只落选择不触发刷新：beginNewSession 复位工作区时复用（其自身已管理代次与继承值） */
	function applyWorkspace(name: string): void {
		if (name === DEFAULT_WORKSPACE) {
			spaces.setCurrent(DEFAULT_WORKSPACE)
			boundRoot.value = ''
			return
		}
		const byKey: WorkspaceOption | undefined = spaces.workspaces.value.find((item: WorkspaceOption): boolean => item.root === name)
		if (byKey != null) {
			spaces.setCurrent(byKey.root)
			boundRoot.value = byKey.root
			return
		}
		const byName: WorkspaceOption | undefined = spaces.workspaces.value.find((item: WorkspaceOption): boolean => item.name === name || item.root === name || workspaceLabel(item.root) === name)
		if (byName != null) {
			spaces.setCurrent(byName.root)
			boundRoot.value = byName.root
			return
		}
		// 【不能静默打回全局区】清单尚未加载 / 项目被桌面端移除时，用户点选的工作区
		// 暂时不在 spaces.workspaces 里。旧实现直接 setCurrent(DEFAULT_WORKSPACE)，
		// 表现为「点了工作区没反应，还被切回对话区」。入参本身就是绝对路径 root
		// （run-sheet / 新对话工作区弹层都传 root），信任它并保持选中；
		// 后续清单刷新若确实不存在再由 setProjectRoots 统一回落全局区。
		if (name.length > 0) {
			spaces.setCurrent(name)
			boundRoot.value = name
			return
		}
		spaces.setCurrent(DEFAULT_WORKSPACE)
		boundRoot.value = ''
	}

	/** 切档（协议码）。会话态乐观回显 + 立即 access/select 持久化；提交失败按代次回滚
	 *  本地档位并明确报错——「界面显示 full、内核还是 default」是权限谎报，绝不允许。
	 *  返回值只表示是否受理（未登录/无设备/会话态离线 → false），不代表内核已生效；
	 *  最终结果走 onDone(ok)（未受理时也会同步回调一次 onDone(false)）。
	 *  【2026-12-20 迁移到＋号弹层】交互收口需要「成功才回一级页 / 失败行内可见」，
	 *  故补一个与 setComputerUse 同款的可选 onDone；切档语义（欢迎态本地乐观 + 新会话继承、
	 *  会话态立即提交、per-session 缓存防串台、代次回滚）一字未动。 */
	function setPermission(name: string, onDone?: (ok: boolean) => void): boolean {
		const devices = useDevices()
		const notAccepted = (): boolean => {
			if (onDone != null) onDone(false)
			return false
		}
		if (!gworkSignedIn().value || devices.activeDeviceId.value.length === 0) return notAccepted()
		const prev: string = permission.value
		if (prev === name) {
			if (onDone != null) onDone(true)
			return true
		}
		const gen: number = ++permissionWriteGen
		permissionSeq += 1
		permission.value = name
		writeGeneration += 1
		const cacheKey: string = boundSession.value.length > 0 ? boundSession.value : WELCOME_CACHE_KEY
		const cached: ModelConfig | undefined = sessionSelectionCache.get(cacheKey)
		// 欢迎态缓存缺失（冷启动直接进欢迎页、未经 onNewChat）也要占位写入：否则下方
		// bindSession 从 WELCOME_CACHE_KEY 恢复不到 full，新会话又落回 default。
		sessionSelectionCache.set(cacheKey, cached != null
			? { model: cached.model, think: cached.think, context: cached.context, permission: name }
			: { model: selectedModelId.value, think: thinkValue.value, context: contextValue.value, permission: name })
		const rollback = (): void => {
			// 仅当仍是最新一次切档时回滚：晚到的旧失败不能把用户的新选择打回去
			if (permissionWriteGen === gen) {
				permission.value = prev
				permissionWriteGen = 0
				const cur: ModelConfig | undefined = sessionSelectionCache.get(cacheKey)
				sessionSelectionCache.set(cacheKey, cur != null
					? { model: cur.model, think: cur.think, context: cur.context, permission: prev }
					: { model: selectedModelId.value, think: thinkValue.value, context: contextValue.value, permission: prev })
				console.warn('[useRunEnv] ' + (t('request.operationFailed')))
				// 【2026-12-20 codereview 补漏 · 与电脑控制 settle(false) 同款】回滚后的 prev 是
				// **猜测**：POST 可能已在内核生效（超时 / 断链 / 响应丢包），本地值未必等于真值。
				// 电脑控制失败后立刻 refreshComputerUse(true) 回读，权限这条却只回滚不回读 ——
				// 「界面显示 default、内核其实已经是 full」是权限谎报（比电脑控制更严重）。
				// 立刻回读一次把界面拉回内核真值；不在 onDone 之后、就在这里（gen 仍是最新的那一刻）。
				refreshPermission().catch((_err): void => {})
			}
			// onDone 无条件通知一次（即使已过期）：否则调用方的「在途」态永远不复位
			if (onDone != null) onDone(false)
		}
		const sid: string = boundSession.value
		const cwd: string = boundRoot.value
		if (sid.length === 0) {
			// 欢迎态只做本地乐观值（Java 内核对空 sid 会物化幽灵会话）；
			// 发送建会话时 inheritSelectionToSession 统一落 access/select，
			// 且每条 input 都带 accessMode 字段，权限不会丢。
			welcomeHasLocalSelection = true
			if (onDone != null) onDone(true)
			return true
		}
		if (!devices.deviceOnline.value) {
			rollback()
			return false
		}
		// 会话态选中即提交（与三个 select 同口径：同一 sessionId + cwd）。
		// 桌面 app-access-mode.js 同语义：切档立即持久化，下一轮即生效。
		ensureConnected(devices.activeDeviceId.value).then((): Promise<ApiBody> => {
			return request('POST', '/web/chat/access/select', '',
				'sessionId=' + encodeURIComponent(sid) + '&accessMode=' + encodeURIComponent(name),
				cwd, 'application/x-www-form-urlencoded')
		}).then((body: ApiBody): void => {
			if (!kernelOk(body)) {
				rollback()
				return
			}
			if (permissionWriteGen === gen) permissionWriteGen = 0
			if (onDone != null) onDone(true)
		}, (): void => {
			rollback()
		})
		return true
	}

	/** inheritWelcome=true 仅限「新建会话首次绑定」：把欢迎态缓存档位继承到新 id。
	 *  切到【已有】会话（setActive）绝不能传 true——否则欢迎态选的 full 会落到已有会话的
	 *  本地档位：在线时靠 GET 回读自愈，离线（refreshModels 早退）则残留并随 input.accessMode
	 *  带出，正是权限 per-session 要堵的扩散。 */
	function bindSession(sessionId: string, root?: string, inheritWelcome: boolean = false): void {
		if (boundSession.value === sessionId && boundRoot.value === (root ?? '')) return
		// 【新建会话例外·2026-12-01 报障「移动端新对话选了完全访问，任务却是默认权限」】
		// createConversation 在首条消息发送前就用本函数绑定新 id，新 id 在缓存里必然没有条目；
		// 旧实现无条件复位 default → 欢迎态用户选的 full 被抹掉，随后 inheritSelectionToSession
		// 读 permission.value 落 access/select、input 带 accessMode 全是 default。
		// 从欢迎态（尚未绑定且用户有本地选择）首次绑定时继承欢迎态缓存档位；
		// 切回已有会话仍按 per-session 恢复，A 会话的 full 不会扩散到 B 会话（P0 不变）。
		const fromWelcome: boolean = inheritWelcome && boundSession.value.length === 0 && welcomeHasLocalSelection
		const cacheKey: string = fromWelcome ? WELCOME_CACHE_KEY : sessionId
		boundSession.value = sessionId
		boundRoot.value = root ?? ''
		invalidateModelRequests()
		welcomeHasLocalSelection = false
		welcomeConnectorPick = false
		sessionGeneration += 1
		// 【权限 per-session】切会话先恢复该会话缓存档位；无缓存复位 default 等服务端回读。
		// 旧实现全局 permission 不动：A 会话的 full 档会带进 B 会话并随 input 静默升权（P0）。
		const cached: ModelConfig | undefined = sessionSelectionCache.get(cacheKey)
		permission.value = cached != null ? cached.permission : PERMISSIONS[0].name
		permissionWriteGen = 0
		permissionSeq += 1
		// 【电脑控制 per-session】切会话先按本端认知瞬间回显；无认知一律回「关」再等服务端回读。
		// 新建会话（inheritWelcome）同样回「关」：电脑控制**刻意不继承**上一会话的开启态
		// ——继承会让「新建对话」默认就能看用户的屏幕、动用户的键鼠。
		// 回显必须显式拉一次：refreshModels 在模型清单已缓存时会短路成 refreshSessionSelection，
		// 而后者命中会话缓存时同样不发 GET，computerUse 就永远拿不到。
		// 【code review 2026-12-17】只复位 computerWriteGen 会让上一个会话在途的 POST 失去代次保护，
		// 晚到的结果可能把**这个会话**的界面/认知按另一个 sid 结算（串台）；必须经
		// invalidateComputerInFlight 推进 seq（认知表保留，per-session 回显不闪）。
		invalidateComputerInFlight()
		computerUse.value = computerKnown.get(sessionId) === true
		refreshComputerUse().catch((_err): void => {})
		refreshModels()
	}

	/** resetWorkspace=true（新建对话）：工作空间复位回全局「对话」区——未选择就是对话，
	 *  选择入口在新对话输入区；侧栏工作区＋的调用方在本函数之后 setWorkspace(root) 覆盖。
	 *  权限档位同步复位 default：新对话绝不继承上一会话的「允许完全访问」（安全档位不扩散）。
	 *  resetWorkspace=false（发送后进入聊天态等）：保留当前选择。 */
	function beginNewSession(resetWorkspace: boolean = false): void {
		inheritedModel = selectedModelId.value
		inheritedThink = thinkValue.value
		inheritedContext = contextValue.value
		if (resetWorkspace) {
			permission.value = PERMISSIONS[0].name
			permissionWriteGen = 0
			permissionSeq += 1
		}
		// 欢迎态缓存必须跟随当前回显：从会话返回时若仍留着冷启动的全局默认值，
		// 弹层重开的缓存短路会把「保留下来的选择」冲掉。
		sessionSelectionCache.set(WELCOME_CACHE_KEY, {
			model: inheritedModel, think: inheritedThink, context: inheritedContext, permission: permission.value
		})
		if (resetWorkspace) spaces.setCurrent(DEFAULT_WORKSPACE)
		const current: string = spaces.current.value
		boundRoot.value = current === DEFAULT_WORKSPACE ? '' : current
		boundSession.value = ''
		invalidateModelRequests()
		welcomeHasLocalSelection = true
		welcomeConnectorPick = false
		// 回到欢迎态（尚无会话）：电脑控制必须归「关」。欢迎态没有可门控的会话，
		// 留着上一会话的「已开启」会让用户误以为新对话也能操作电脑。
		// 在途请求一并作废（同 bindSession）：welcome 态的 refreshComputerUse 直接早退，
		// 若不推进 seq，上一会话在途的 GET 晚到后仍会落地到欢迎态。
		computerUse.value = false
		invalidateComputerInFlight()
		sessionGeneration += 1
	}

	function setModelConfig(nextModel: string, nextThink: string, nextContext: string, kind: ModelPickKind = 'all'): void {
		applyModelConfig(nextModel, nextThink, nextContext, kind).catch((_err): void => {
			console.warn('[useRunEnv] ' + (t('chat.loadFailed')))
		})
	}

	/** 技能多选开关：再点同一技能=取消（桌面 chips 的 × 同口径）。
	 *  返回切换后的选中态；tag 文案同步刷新。发送链路受理后用 clearSelectedSkills 消费 */
	function toggleSkill(id: string): boolean {
		const next: string[] = selectedSkills.value.filter((x: string): boolean => x !== id)
		const on: boolean = next.length === selectedSkills.value.length
		if (on) next.push(id)
		selectedSkills.value = next
		syncSkillTag()
		return on
	}

	/** 发送受理后清空技能选择（一次一消费，后续轮次不重复注入） */
	function clearSelectedSkills(): void {
		selectedSkills.value = []
		attachTag.value = ''
	}

	/** 发送失败回填发送时刻的技能选择（链路抖动不能让用户白选） */
	function restoreSelectedSkills(ids: string[]): void {
		selectedSkills.value = ids
		syncSkillTag()
	}

	function toggleConnector(id: string, onDone?: (on: boolean) => void): boolean {
		if (!connectorSelectable.value) {
			console.warn('[useRunEnv] ' + (t('home.connectors.readonly')))
			return false
		}
		// 离线不落乐观态：提交必失败，先禁掉（UI 开关同步 disabled），避免「开了又弹回」
		const devices = useDevices()
		if (!devices.deviceOnline.value || !gworkSignedIn().value) {
			console.warn('[useRunEnv] ' + (t('chat.deviceOffline')))
			return connectorStates.value[id] ?? false
		}
		const prev: Record<string, boolean> = {}
		Object.keys(connectorStates.value).forEach((key: string): void => {
			prev[key] = connectorStates.value[key]
		})
		lastConnectorPrev = prev
		const next: Record<string, boolean> = {}
		Object.keys(connectorStates.value).forEach((key: string): void => {
			next[key] = connectorStates.value[key]
		})
		next[id] = !(connectorStates.value[id] ?? false)
		connectorStates.value = next
		submitConnectorSelection(onDone, id)
		return next[id]
	}

	return {
		device,
		deviceOnline,
		workspace,
		permission,
		model,
		think,
		context,
		modelValue: selectedModelId,
		thinkValue,
		contextValue,
		selectedSkills,
		attachTag,
		connectorStates,
		skills,
		connectors,
		connectorSelectable,
		computerUse,
		computerSelectable,
		refreshSkills,
		refreshConnectors,
		models,
		thinkLevels,
		thinkSelectable,
		contextWindows,
		toggleSkill,
		clearSelectedSkills,
		restoreSelectedSkills,
		setDevice,
		setWorkspace,
		setPermission,
		syncOptionsForModel,
		setModelConfig,
		currentConfig,
		bindSession,
		beginNewSession,
		toggleConnector,
		setComputerUse,
		refreshComputerUse,
		refreshPermission,
		refreshModels,
		refreshModelOptions
	}
}
