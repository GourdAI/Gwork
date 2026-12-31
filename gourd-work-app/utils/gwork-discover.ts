/**
 * gwork-discover — 「发现」页（技能市场 / 连接器市场 / 已安装管理）与
 * 「定时任务」页的内核接口封装。
 *
 * 全部经 gwork-link 的 WS 中转打到桌面端本机内核（与 useRunEnv 的
 * skills/installed、mcp/servers 直调同一条链路），路径必须先在桌面端
 * device_link.rs 的 ALLOWED_PATHS 白名单登记，否则设备侧 403。
 *
 * 编码约定：
 *  - 市场类 GET：query 串，值一律 encodeURIComponent 一次；
 *  - skills/install、skills/toggle、skills/uninstall、scheduled/*：内核用 Form
 *    提取器，必须 application/x-www-form-urlencoded + 手工拼串 body
 *    （与 useConversations.stopMessage 的 interrupt 同口径）；
 *  - mcp/market/install、mcp/cli/toggle：内核用 Json 提取器，JSON.stringify。
 *
 * 返回：成功返回内核信封 {code,data|description}；链路层失败直接 throw
 * （调用方 catch 后按离线/超时兜底）。业务失败（code!=200）由调用方
 * 用 kernelOk 判定，description 可直接 toast。
 */
import { request, ensureConnected, kernelOk } from '@/utils/gwork-link.ts'
import type { ApiBody } from '@/utils/request.ts'
import { useDevices } from '@/hooks/useDevices.ts'
import { gworkSignedIn } from '@/utils/gwork-auth.ts'
import { activeSessionId } from '@/hooks/useRunEnv.ts'
import { i18n } from '@/locale/i18n.ts'
import { resolveBuiltinIcon } from '@/utils/builtin-icon.ts'

export { kernelOk }
export type { ApiBody }

/**
 * 图标地址归一（市场卡 / 已安装卡共用）。
 *
 * 远程 http(s) 原样返回，App 端 `<image>` 可直连。
 * 内置 `img/connectors/*.png` 也原样留下，**不再**映射到 `/static/`——
 * 那会把桌面 UI 资源打进移动包。页面赋值后用 `hydrateIconUrls` /
 * `hydrateLogoUrls` 向桌面进程要图，换成本地缓存路径再显示。
 * 模板必须用 `isDisplayableIcon` 判断：`img/` 还没换成本地路径时画字母，不把相对路径塞给 `<image>`。
 */
export function iconSrc(url: string): string {
	return url.trim()
}

/** 详情只有一张图，等它换成本地路径再返回，弹层不用先画一帧破图。 */
async function displayIcon(url: string): Promise<string> {
	const trimmed: string = url.trim()
	if (trimmed.indexOf('img/') !== 0) return trimmed
	const local: string = await resolveBuiltinIcon(trimmed)
	return local.length > 0 ? local : ''
}

/**
 * 技能市场展示名（市场 `name` 是域名，直接展示会很难看）。
 *
 * 与桌面端 `app-skills.js` 的 `MARKET_LABELS` **逐字同口径**：域名 → 品牌名，
 * 未登记的新市场回退原名（内核 `skills/markets` 是动态适配器表，新增市场不会崩）。
 * 展示名不做 i18n —— SkillHub / ClawHub / ModelScope 都是品牌专名。
 */
export function skillMarketLabel(name: string): string {
	if (name === 'skillhub.cn') return 'SkillHub'
	if (name === 'clawhub.ai') return 'ClawHub'
	if (name === 'modelscope.cn') return 'ModelScope'
	return name
}

/**
 * 连接器市场源清单（顺序即展示顺序）。
 *
 * id 取值必须落在内核 `mcp_market_api::normalize_source` 的白名单里
 * （`featured` / `modelscope` / `tencent` / `smithery`），**未知值内核会静默
 * 回落到 modelscope** —— 拼错一个 id 不会报错，只会「点了腾讯云却看到魔搭」，
 * 所以这里与内核白名单逐字对齐，并由 verify-mobile-fixes 钉死。
 *
 * 排「精选」在第一位：它是内核编译期静态表，不请求任何上游，离线可用，
 * 且移动端没有扫码授权流程时它是唯一能完整走通「安装」的源。
 */
export type ConnectorSource = { id: string; labelKey: string }

export const CONNECTOR_SOURCES: ConnectorSource[] = [
	{ id: 'featured', labelKey: 'discover.srcFeatured' },
	{ id: 'modelscope', labelKey: 'discover.srcModelscope' },
	{ id: 'tencent', labelKey: 'discover.srcTencent' },
	{ id: 'smithery', labelKey: 'discover.srcSmithery' }
]

/**
 * 前置失败的**本地化**错误。
 *
 * 【2026-12-14 真机实测缺陷】原实现 `throw new Error('not signed in')` / `'device required'`
 * 是硬编码英文，而 UI 侧 `errorToMessage(err)` 对 Error 实例直接回 `err.message`
 * —— 未登录时真机上错误条原样显示 `not signed in`（截图取证），中文用户看的是英文串。
 *
 * 改为在抛出点就翻译好（i18n 键复用 chat 侧既有的 `chat.loginRequired` /
 * `chat.deviceRequired`，不新增词条、不给 12 语言加负担）。
 * 为什么不改成「错误码 + 页面侧翻译」：链路层 throw 的 Error 遍布各调用点，
 * 改码表要动 errorToMessage 及其全部调用方；这里在唯一源头翻译，范围最小。
 */
function prepError(key: string): Error {
	return new Error(i18n.global.t(key))
}

/** 所有封装的统一前置：登录 + 有活动设备 + 链路就绪。不满足 throw。 */
async function prep(): Promise<void> {
	if (!gworkSignedIn().value) throw prepError('chat.loginRequired')
	const devices = useDevices()
	if (devices.activeDeviceId.value.length === 0) throw prepError('chat.deviceRequired')
	await ensureConnected(devices.activeDeviceId.value)
}

/* ---------------- 技能市场 ---------------- */

/** 市场条目（market.rs MarketItem，camelCase；缺省字段可能不存在） */
export type MarketSkill = {
	slug: string
	name: string
	displayName: string
	summary: string
	owner: string
	installs: number
	stars: number
	iconUrl: string
	version: string
}

/** 已安装技能（settings_api skills_installed 的 data 项） */
export type InstalledSkill = {
	name: string
	title: string
	displayName: string
	description: string
	enabled: boolean
	version: string
	scope: string
	market: string
	marketSlug: string
	/** 图标地址（已按 iconSrc 归一；内核未返回时为空串，卡片退回首字母） */
	iconUrl: string
}

function strOf(body: ApiBody, key: string): string {
	const v = body[key]
	if (typeof v === 'string') return v
	return ''
}

function numOf(body: ApiBody, key: string): number {
	const v = body[key]
	if (typeof v === 'number') return v
	return 0
}

/** 技能市场页签（skills_markets 的 data 项：name + description） */
export type SkillMarket = {
	name: string
	description: string
}

/** GET /web/settings/skills/markets — 市场页签（name + description） */
export async function fetchSkillMarkets(): Promise<SkillMarket[]> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/skills/markets')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const raw = body['data']
	if (!(raw instanceof Array)) return []
	const out: SkillMarket[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const name: string = strOf(item, 'name')
		if (name.length === 0) continue
		out.push({ name: name, description: strOf(item, 'description') })
	}
	return out
}

/** 市场分页结果：items + nextCursor（空串 = 没有更多页，前端停止加载） */
export type SkillPage = {
	items: MarketSkill[]
	nextCursor: string
}

/**
 * GET /web/settings/skills/proxy — 市场列表/搜索（q 非空时 action=search）。
 * category 非空时按分类筛选（内核 trending/search 都吃这个参数）。
 */
export async function fetchSkillPage(market: string, q: string, cursor: string, category: string = ''): Promise<SkillPage> {
	await prep()
	const query: string = 'marketName=' + encodeURIComponent(market) + '&limit=20' +
		(q.length > 0 ? '&action=search&q=' + encodeURIComponent(q) : '') +
		(category.length > 0 ? '&category=' + encodeURIComponent(category) : '') +
		(cursor.length > 0 ? '&cursor=' + encodeURIComponent(cursor) : '')
	const body: ApiBody = await request('GET', '/web/settings/skills/proxy', query)
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data'] as ApiBody
	const raw = data['items']
	const out: MarketSkill[] = []
	if (raw instanceof Array) {
		for (let i = 0; i < raw.length; i++) {
			const item: ApiBody = raw[i] as ApiBody
			const slug: string = strOf(item, 'slug')
			if (slug.length === 0) continue
			const display: string = strOf(item, 'displayName').length > 0 ? strOf(item, 'displayName') : strOf(item, 'name')
			out.push({
				slug: slug,
				name: strOf(item, 'name'),
				displayName: display.length > 0 ? display : slug,
				summary: strOf(item, 'summary').length > 0 ? strOf(item, 'summary') : strOf(item, 'description'),
				owner: strOf(item, 'ownerHandle'),
				installs: numOf(item, 'installs'),
				stars: numOf(item, 'stars'),
				iconUrl: iconSrc(strOf(item, 'iconUrl')),
				version: strOf(item, 'version')
			})
		}
	}
	return { items: out, nextCursor: strOf(data, 'nextCursor') }
}

/**
 * 技能详情（`GET /web/settings/skills/detail?slug=&marketName=` 的 data，内核
 * `skills::market::MarketDetail`）。`description` 是市场给的正文（markdown），
 * 详情页正文用它；缺省时退回 `summary`。
 */
export type SkillDetail = {
	slug: string
	displayName: string
	summary: string
	description: string
	ownerHandle: string
	installs: number
	stars: number
	iconUrl: string
	category: string
	version: string
	tags: string[]
}

/**
 * GET /web/settings/skills/detail — 技能详情（详情弹层）。
 *
 * 卡片上只有 summary 一行简介；`description` 正文、`tags`、`version` 只在 detail 端点
 * 返回。判据与卡片一致：`displayName` 缺省退回 `slug`。
 */
export async function fetchSkillDetail(market: string, slug: string): Promise<SkillDetail> {
	await prep()
	const query: string = 'slug=' + encodeURIComponent(slug) + '&marketName=' + encodeURIComponent(market)
	const body: ApiBody = await request('GET', '/web/settings/skills/detail', query)
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data']
	const out: SkillDetail = {
		slug: slug,
		displayName: slug,
		summary: '',
		description: '',
		ownerHandle: '',
		installs: 0,
		stars: 0,
		iconUrl: '',
		category: '',
		version: '',
		tags: []
	}
	if (data == null || typeof data !== 'object') return out
	const d: ApiBody = data as ApiBody
	const display: string = strOf(d, 'displayName')
	out.displayName = display.length > 0 ? display : (strOf(d, 'slug').length > 0 ? strOf(d, 'slug') : slug)
	out.summary = strOf(d, 'summary')
	out.description = strOf(d, 'description')
	out.ownerHandle = strOf(d, 'ownerHandle')
	out.installs = numOf(d, 'installs')
	out.stars = numOf(d, 'stars')
	out.iconUrl = await displayIcon(strOf(d, 'iconUrl'))
	out.category = strOf(d, 'category')
	out.version = strOf(d, 'version')
	const rawTags = d['tags']
	if (rawTags instanceof Array) {
		const tags: string[] = []
		for (let i = 0; i < rawTags.length; i++) {
			const tag: string = String(rawTags[i])
			if (tag.length > 0) tags.push(tag)
		}
		out.tags = tags
	}
	return out
}

/** 连接器详情（`GET /web/settings/mcp/market/detail?id=` 的 data） */
export type ConnectorDetail = {
	id: string
	name: string
	chineseName: string
	description: string
	logoUrl: string
	kind: string
	authKind: string
	/** 市场给的长文（markdown）；可能为空串（上游未给） */
	readme: string
	/** 服务方文档站（有则详情页给「官方文档」入口） */
	detailPage: string
}

/** GET /web/settings/mcp/market/detail — 连接器详情（详情弹层） */
export async function fetchConnectorDetail(id: string): Promise<ConnectorDetail> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/mcp/market/detail', 'id=' + encodeURIComponent(id))
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data']
	const out: ConnectorDetail = {
		id: id,
		name: '',
		chineseName: '',
		description: '',
		logoUrl: '',
		kind: '',
		authKind: '',
		readme: '',
		detailPage: ''
	}
	if (data == null || typeof data !== 'object') return out
	const d: ApiBody = data as ApiBody
	out.name = strOf(d, 'name')
	out.chineseName = strOf(d, 'chinese_name')
	const desc: string = strOf(d, 'description')
	out.description = desc.length > 0 ? desc : strOf(d, 'description_en')
	out.logoUrl = await displayIcon(strOf(d, 'logo_url'))
	out.kind = strOf(d, 'kind')
	out.authKind = strOf(d, 'auth_kind')
	out.readme = strOf(d, 'readme')
	out.detailPage = strOf(d, 'detail_page')
	return out
}

/** 市场分类（skills_market_api categories / mcp_market_api categories 归一形状） */
export type MarketCategory = {
	key: string
	name: string
	nameZh: string
}

/** GET /web/settings/skills/categories — 市场分类表；任何失败都退化为空表（隐藏筛选条） */
export async function fetchSkillCategories(market: string): Promise<MarketCategory[]> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/skills/categories', 'marketName=' + encodeURIComponent(market))
	if (!kernelOk(body)) return []
	const raw = body['data']
	if (!(raw instanceof Array)) return []
	const out: MarketCategory[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const key: string = strOf(item, 'key')
		if (key.length === 0) continue
		out.push({ key: key, name: strOf(item, 'name'), nameZh: strOf(item, 'nameZh') })
	}
	return out
}

/**
 * GET /web/settings/mcp/market/categories — 连接器市场分类表。
 * 精选源的第一项就是 `key:""`（= 全部），与技能市场不同：不能按 key 非空过滤。
 */
export async function fetchConnectorCategories(source: string): Promise<MarketCategory[]> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/mcp/market/categories', 'source=' + encodeURIComponent(source))
	if (!kernelOk(body)) return []
	const raw = body['data']
	if (!(raw instanceof Array)) return []
	const out: MarketCategory[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const nameZh: string = strOf(item, 'nameZh')
		const name: string = strOf(item, 'name')
		if (nameZh.length === 0 && name.length === 0) continue
		out.push({ key: strOf(item, 'key'), name: name, nameZh: nameZh })
	}
	return out
}

/** GET /web/settings/skills/installed — 已安装技能（含 enabled/scope/市场元数据） */
export async function fetchInstalledSkills(): Promise<InstalledSkill[]> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/skills/installed')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const raw = body['data']
	if (!(raw instanceof Array)) return []
	const out: InstalledSkill[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const name: string = strOf(item, 'name')
		if (name.length === 0) continue
		let display: string = strOf(item, 'displayName')
		if (display.length === 0) display = strOf(item, 'title')
		if (display.length === 0) display = name
		out.push({
			name: name,
			title: strOf(item, 'title'),
			displayName: display,
			description: strOf(item, 'description'),
			enabled: item['enabled'] !== false,
			version: strOf(item, 'version'),
			scope: strOf(item, 'scope'),
			market: strOf(item, 'market'),
			marketSlug: strOf(item, 'marketSlug'),
			iconUrl: iconSrc(strOf(item, 'iconUrl'))
		})
	}
	return out
}

/** POST /web/settings/skills/install（form：slug + marketName）→ 成功 data=展示名 */
export async function installSkill(slug: string, market: string): Promise<string> {
	await prep()
	const form: string = 'slug=' + encodeURIComponent(slug) + '&marketName=' + encodeURIComponent(market)
	const body: ApiBody = await request('POST', '/web/settings/skills/install', '', form, '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	return strOf(body, 'data')
}

/**
 * POST /web/settings/skills/toggle（form：skillName + enabled "true"/"false" + scope）
 *
 * 【code review 修复 P0】`scope` 必须传，缺省必炸项目级技能。
 * 内核 `SkillNameForm::resolve_dir` 只认 `scope == "workspace"` 走
 * `<workspace>/.gwork/skills`，**其余一切值（含缺省空串）都落 `~/.gwork/skills`**；
 * 而 `skills/installed` 是 `SkillRegistry::with_workspace` 双作用域扫描，
 * 项目级技能照样出现在「我的技能」里。于是不传 scope 时，对项目级技能做启停/卸载
 * 会去全局目录找一个不存在的目录，内核直接回 404「Skill not found」——
 * 用户看到的就是「开关点了没反应 / 卸载报英文错」。
 * 桌面端 `app-skills.js` 一直带 `scope`（data-scope → 请求体），移动端必须同口径。
 */
export async function toggleSkill(name: string, enabled: boolean, scope: string): Promise<void> {
	await prep()
	const form: string = 'skillName=' + encodeURIComponent(name) +
		'&enabled=' + (enabled ? 'true' : 'false') +
		'&scope=' + encodeURIComponent(scope)
	const body: ApiBody = await request('POST', '/web/settings/skills/toggle', '', form, '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/** POST /web/settings/skills/uninstall（form：skillName + scope，见 toggleSkill 的 scope 说明） */
export async function uninstallSkill(name: string, scope: string): Promise<void> {
	await prep()
	const form: string = 'skillName=' + encodeURIComponent(name) + '&scope=' + encodeURIComponent(scope)
	const body: ApiBody = await request('POST', '/web/settings/skills/uninstall', '', form, '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/* ---------------- 连接器 ---------------- */

/** 市场连接器条目（modelscope/featured 归一形状：mcp_server_list 项） */
export type MarketConnector = {
	id: string
	name: string
	chineseName: string
	description: string
	logoUrl: string
	kind: string
	/** 授权形态：oauth=登录/扫码授权；token=静态 Token；空串=上游未声明（不画徽标） */
	authKind: string
}

/** 已安装 MCP（settings_api mcp_servers 的 data 项）。
 *  marketId：广场「已安装」态的唯一稳定匹配口径（落盘名可能带 -2 后缀，
 *  按名匹配不可靠；手动添加的条目没有此字段） */
export type InstalledConnector = {
	name: string
	displayName: string
	description: string
	iconUrl: string
	enabled: boolean
	type: string
	marketId: string
}

/** CLI 连接器（企微/钉钉/飞书：cli_list 的 connectors 项） */
export type CliConnector = {
	id: string
	name: string
	description: string
	/** 目录图标（img/ 原样留下，页面 hydrate 后才可显示；空串 = 字母） */
	logoUrl: string
	installed: boolean
	authorized: boolean
	enabled: boolean
	error: string
}

/** 连接器市场分页结果：items + 内核给的过滤后总数（0 = 上游未声明，退回「不满页即末页」） */
export type ConnectorPage = {
	items: MarketConnector[]
	totalCount: number
}

/**
 * GET /web/settings/mcp/market/servers — 连接器市场。
 * source=featured 为本地精选表（离线可用，移动端默认源）；modelscope 走上游。
 * category 非空时按分类筛选（内核 featured/servers 与上游都吃这个参数）。
 *
 * 【code review 修复 P1】必须把 `total_count` 一并返回，不能只回 items。
 * 魔搭内核 `mcp::market::clamp_paging` 把页码钳在 `MAX_SCAN / page_size`
 * （100/20 = 第 5 页）：**第 6 页起回包与第 5 页逐字相同**。只回 items 时调用方
 * 只能按「满页 = 还有下一页」判断，于是上拉会无限发出重复请求、去重后一条不增，
 * 用户看到的是列表到底了却还在转圈。判据必须与桌面端 `hasMorePages()` 同源。
 */
export async function fetchConnectorMarket(source: string, search: string, page: number, category: string = ''): Promise<ConnectorPage> {
	await prep()
	const query: string = 'source=' + encodeURIComponent(source) + '&page=' + page.toString() + '&pageSize=20' +
		(search.length > 0 ? '&search=' + encodeURIComponent(search) : '') +
		(category.length > 0 ? '&category=' + encodeURIComponent(category) : '')
	const body: ApiBody = await request('GET', '/web/settings/mcp/market/servers', query)
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data'] as ApiBody
	const raw = data['mcp_server_list']
	const out: MarketConnector[] = []
	if (raw instanceof Array) {
		for (let i = 0; i < raw.length; i++) {
			const item: ApiBody = raw[i] as ApiBody
			const id: string = strOf(item, 'id')
			if (id.length === 0) continue
			let name: string = strOf(item, 'name')
			const zh: string = strOf(item, 'chinese_name')
			if (zh.length > 0) name = zh
			out.push({
				id: id,
				name: name.length > 0 ? name : id,
				chineseName: zh,
				description: strOf(item, 'description').length > 0 ? strOf(item, 'description') : strOf(item, 'description_en'),
				logoUrl: iconSrc(strOf(item, 'logo_url')),
				kind: strOf(item, 'kind'),
				authKind: strOf(item, 'auth_kind')
			})
		}
	}
	return { items: out, totalCount: numOf(data, 'total_count') }
}

/** GET /web/settings/mcp/cli/list — CLI 连接器（企微/钉钉/飞书）状态 */
export async function fetchCliConnectors(): Promise<CliConnector[]> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/mcp/cli/list')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data'] as ApiBody
	const raw = data['connectors']
	if (!(raw instanceof Array)) return []
	const out: CliConnector[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const id: string = strOf(item, 'id')
		if (id.length === 0) continue
		out.push({
			id: id,
			name: strOf(item, 'name').length > 0 ? strOf(item, 'name') : strOf(item, 'chinese_name'),
			description: strOf(item, 'description').length > 0 ? strOf(item, 'description') : strOf(item, 'description_en'),
			logoUrl: iconSrc(strOf(item, 'logo_url')),
			installed: item['installed'] === true,
			authorized: item['authorized'] === true,
			enabled: item['enabled'] === true,
			error: strOf(item, 'error')
		})
	}
	return out
}

/** GET /web/settings/mcp/servers — 已安装 MCP 连接器 */
export async function fetchInstalledConnectors(): Promise<InstalledConnector[]> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/mcp/servers')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const raw = body['data']
	if (!(raw instanceof Array)) return []
	const out: InstalledConnector[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const name: string = strOf(item, 'name')
		if (name.length === 0) continue
		let display: string = strOf(item, 'displayName')
		if (display.length === 0) display = name
		out.push({
			name: name,
			displayName: display,
			description: strOf(item, 'description'),
			iconUrl: iconSrc(strOf(item, 'iconUrl')),
			enabled: item['enabled'] !== false,
			type: strOf(item, 'type'),
			marketId: strOf(item, 'marketId')
		})
	}
	return out
}

/** POST /web/settings/mcp/market/install（JSON：{id}）→ 成功 data=已安装名列表 */
export async function installConnector(id: string): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/market/install', '', JSON.stringify({ id: id }))
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/**
 * POST /web/settings/mcp/cli/toggle（JSON：{id, enabled:boolean}，缺字段内核 400）
 *
 * 【code review 修复】body 一律 `JSON.stringify`，不再手工拼串。原实现只
 * `id.replace(/"/g,'')` 去掉双引号，但**反斜杠与控制字符没有处理**：id / name
 * 来自内核落盘的连接器配置（桌面端允许自定义名），一个含 `\` 的名字就会让
 * `\` + 后续字符被 JSON 解析器吃掉或让整个报文非法 → 内核 400，用户看到的是
 * 「点了没反应」。`JSON.stringify` 是唯一正确的转义方式。
 */
export async function toggleCliConnector(id: string, enabled: boolean): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/cli/toggle', '', JSON.stringify({ id: id, enabled: enabled }))
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/** POST /web/settings/mcp/servers/toggle（**JSON**：{name, enabled}，McpBody 提取器） */
export async function toggleInstalledConnector(name: string, enabled: boolean): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/servers/toggle', '', JSON.stringify({ name: name, enabled: enabled }))
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/** POST /web/settings/mcp/servers/remove（**JSON**：{name}） */
export async function removeInstalledConnector(name: string): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/servers/remove', '', JSON.stringify({ name: name }))
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/* ---------------- 连接器授权（token / OAuth） ---------------- */

/**
 * 连接器授权状态（`GET /web/settings/mcp/auth/state?name=` 的响应，camelCase）。
 *
 * 字段含义全部以内核 `server/mcp_auth_api.rs::state_payload` 为准：
 *  - authType：`oauth` / `token` / `none`（`none` = 该连接器不需要授权，不画授权入口）
 *  - needsAuth：**没有可用凭据**（过期/被吊销/resource 不匹配都算），不是「从未授权」
 *  - hasCredential：凭据库里存在记录（可能已失效），只作展示
 *  - label / helpUrl / helpText：连接器自己声明的令牌名与帮助链接（settings.json 里
 *    的 `tokenLabel` / `tokenHelpUrl` / `tokenHelpText`），弹窗文案直接用它，
 *    不能在前端硬编码成「接口令牌」——不同连接器的叫法不同（如「接口令牌」「API Key」）
 *  - authDeviceFlow：支持 RFC 8628 设备码流（不弹浏览器，显示 userCode + 验证链接）
 *  - authQrModal：桌面端用内嵌 iframe 展示服务方二维码授权页；**移动端无 iframe，
 *    一律走系统浏览器**，该标志只用于在帮助文案里提示「可在浏览器内扫码」
 *
 * 安全边界：响应**永不包含** token 值，本模块也不缓存任何 token。
 */
export type ConnectorAuthState = {
	name: string
	authType: string
	needsAuth: boolean
	hasCredential: boolean
	credentialUsable: boolean
	label: string
	helpUrl: string
	helpText: string
	authDeviceFlow: boolean
	authQrModal: boolean
}

/** OAuth 授权会话阶段（`/auth/status` 的 phase；与内核 AuthPhase 同口径） */
export type ConnectorAuthPhase = {
	ok: boolean
	phase: string
	authorizationUrl: string
	userCode: string
	verificationUri: string
	expiresIn: number
	error: string
}

/** 设备码流启动结果（`/auth/device/start`） */
export type ConnectorDeviceStart = {
	userCode: string
	verificationUri: string
	expiresIn: number
}

/**
 * 授权类端点的统一判据。
 *
 * 【为什么不用 kernelOk】`mcp_auth_api.rs` 的响应**刻意不走**内核信封
 * `{code,data}`：成功是 `{ok:true, ...}`、失败是 `{ok:false, error:"..."}`
 * （文件头注释明写「不使用 HTTP 4xx/5xx 表达业务失败」）。拿 `code==200` 判定
 * 会把每一次成功都当失败——这正是「授权弹窗填了 key 点保存，报错」那类假失败
 * 的来源。这里按 `ok` 布尔判定，错误文案取 `error`。
 */
function authOk(body: ApiBody): boolean {
	return body['ok'] === true
}

function authError(body: ApiBody): string {
	const err: string = strOf(body, 'error')
	return err.length > 0 ? err : i18n.global.t('discover.installFailed')
}

/** GET /web/settings/mcp/auth/state?name= — 认证声明 + 凭据是否可用 */
export async function fetchConnectorAuthState(name: string): Promise<ConnectorAuthState> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/mcp/auth/state', 'name=' + encodeURIComponent(name))
	if (!authOk(body)) throw new Error(authError(body))
	return {
		name: strOf(body, 'name'),
		authType: strOf(body, 'authType'),
		needsAuth: body['needsAuth'] === true,
		hasCredential: body['hasCredential'] === true,
		credentialUsable: body['credentialUsable'] === true,
		label: strOf(body, 'label'),
		helpUrl: strOf(body, 'helpUrl'),
		helpText: strOf(body, 'helpText'),
		authDeviceFlow: body['authDeviceFlow'] === true,
		authQrModal: body['authQrModal'] === true
	}
}

/**
 * POST /web/settings/mcp/auth/token（JSON：{name, token}）— 保存静态令牌。
 *
 * 令牌只存在于本次请求体内，落盘目标是**桌面端**的本机凭据库
 * （`<home>/.gwork/mcp-credentials.json`），不进 settings.json；内核回包只有
 * `{ok:true}`。调用方用完必须立刻把输入框状态清空，不要在内存/日志里留副本。
 */
export async function saveConnectorToken(name: string, token: string): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/auth/token', '', JSON.stringify({ name: name, token: token }))
	if (!authOk(body)) throw new Error(authError(body))
}

/**
 * POST /web/settings/mcp/auth/start（JSON：{name}）— 启动浏览器 OAuth。
 *
 * 返回的 `authorizationUrl` 必须在**系统浏览器**里打开（移动端没有桌面端的
 * 内嵌 iframe 弹窗）；授权回调打到桌面端内核起的 127.0.0.1 临时监听，内核在
 * 后台完成换 token 并自动重连该连接器。移动端只需轮询 `/auth/status`。
 */
export async function startConnectorOAuth(name: string): Promise<string> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/auth/start', '', JSON.stringify({ name: name }))
	if (!authOk(body)) throw new Error(authError(body))
	return strOf(body, 'authorizationUrl')
}

/** POST /web/settings/mcp/auth/device/start（JSON：{name}）— RFC 8628 设备码流 */
export async function startConnectorDeviceAuth(name: string): Promise<ConnectorDeviceStart> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/auth/device/start', '', JSON.stringify({ name: name }))
	if (!authOk(body)) throw new Error(authError(body))
	return {
		userCode: strOf(body, 'userCode'),
		verificationUri: strOf(body, 'verificationUri'),
		expiresIn: numOf(body, 'expiresIn')
	}
}

/**
 * GET /web/settings/mcp/auth/status?name= — 轮询授权会话。
 *
 * 【终态只消费一次】内核 `AuthManager::status` 读到终态（done/failed/cancelled）
 * 就把会话从表里删掉，之后再轮就是 `idle`。所以轮询方一旦看到非 `idle` 以外的
 * 终态，就必须**立刻停止轮询**并给出结论，不能继续问（否则下一次拿到 `idle`
 * 会把已经成功的授权显示成「没反应」）。
 */
export async function pollConnectorAuthStatus(name: string): Promise<ConnectorAuthPhase> {
	await prep()
	const body: ApiBody = await request('GET', '/web/settings/mcp/auth/status', 'name=' + encodeURIComponent(name))
	if (!authOk(body)) throw new Error(authError(body))
	return {
		ok: true,
		phase: strOf(body, 'phase'),
		authorizationUrl: strOf(body, 'authorizationUrl'),
		userCode: strOf(body, 'userCode'),
		verificationUri: strOf(body, 'verificationUri'),
		expiresIn: numOf(body, 'expiresIn'),
		error: strOf(body, 'error')
	}
}

/** POST /web/settings/mcp/auth/cancel（JSON：{name}）— 取消在途授权会话 */
export async function cancelConnectorAuth(name: string): Promise<void> {
	// 取消是 best-effort：无会话、链路未就绪、登录失效或请求失败都不能
	// 阻止用户关闭弹层，也不能让 `void cancelConnectorAuth(...)` 产生未处理 rejection。
	try {
		await prep()
		await request('POST', '/web/settings/mcp/auth/cancel', '', JSON.stringify({ name: name }))
	} catch (_err) {
		// 关闭/取消 UI 已经完成；内核会按自身超时回收无法送达的取消。
	}
}

/** POST /web/settings/mcp/auth/clear（JSON：{name}）— 清除该连接器的全部凭据 */
export async function clearConnectorCredential(name: string): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/settings/mcp/auth/clear', '', JSON.stringify({ name: name }))
	if (!authOk(body)) throw new Error(authError(body))
}

/* ---------------- 定时任务（Scheduled） ---------------- */

/** 定时任务（scheduled_task.rs ScheduledTask 的 camelCase 子集） */
export type ScheduledTaskRow = {
	id: string
	name: string
	prompt: string
	intervalMinutes: number
	cron: string
	enabled: boolean
	createdAt: string
	lastExecutedAt: string
	lastResult: string
	currentIteration: number
	workspace: string
	/** 生效起点（RFC3339）；空串 = 立即生效 */
	startAt: string
	/** 失效时刻（RFC3339）；空串 = 内核默认 */
	expireAt: string
	/** 已执行轮次上限；0 = 不限 */
	maxIterations: number
	/** 是否正在执行（内核 `ScheduledTask::to_json` 在 2026-12-17 补回该键；
	 *  落盘文件里没有它，只有面向界面的 JSON 带） */
	running: boolean
	/** 任务级模型 name（settings.models 的 key）；空串 = 跟随默认 */
	modelName: string
	/** 任务级思考深度 code；空串 = 跟随模型默认 */
	thinkingDepth: string
	/** 任务级上下文长度；0 = 跟随全局默认 */
	contextLength: number
	/**
	 * 任务级权限档位原文：'default' | 'full' | ''（键存在但为空串）。
	 * 配合 accessModeSet 一起读，**不能单独用**（见 accessModeSet）。
	 */
	accessMode: string
	/**
	 * 任务是否**带** accessMode 键。
	 *
	 * 【codereview 2026-12-24 · P0 静默提权】内核 `scheduled_runner` 是
	 * `task.access_mode.unwrap_or_else(|| "full")` —— 这个兜底**只对缺键（None）生效**；
	 * 键存在但为空串时（桌面端默认落 `accessMode: formState.accessMode || ''`，
	 * 于是 `Some("")`）运行时走 `approval_required() = live_access_mode() != "full"`
	 * → **仍然要审批**，与 default 同义。
	 *
	 * 上一轮把「空串」一律当成 full 回填：用户只改了个任务名，保存就把一个
	 * 「要审批」的任务静默升成完全访问。落盘格式上两者可区分 ——
	 * `skip_serializing_if = "Option::is_none"` 让 None **不出键**，Some("") 出键且为空串。
	 */
	accessModeSet: boolean
	/** 连接器选集：null = 未设置，[] = 一个都不给。
	 *  【2026-12-23】内核已改 fail-closed：这两态在**运行时**同义（都是「一个连接器都不给」），
	 *  所以表单不必再区分；类型上仍保留 null 是为了如实表达「后端没下发这个键」。 */
	mcpServers: string[] | null
}

/** 数组字段 → string[]；字段缺失 / null / 非数组 → null（不是 []） */
function strListOf(body: ApiBody, key: string): string[] | null {
	const v = body[key]
	if (!(v instanceof Array)) return null
	const arr = v as ApiBody[]
	const out: string[] = []
	for (let i = 0; i < arr.length; i++) {
		const item = arr[i]
		if (typeof item === 'string') out.push(item as string)
	}
	return out
}

/** 一次执行（scheduled/history 索引里的一条，也是 scheduled/run 详情的公共部分） */
export type ScheduledRunRow = {
	runId: string
	/** 第几次执行；0 = 未知（老记录没有） */
	iteration: number
	/** 完成时刻 RFC3339 */
	time: string
	startedAt: string
	durationMs: number
	/** completed | interrupted | error（老记录没有该键，按 completed 还原） */
	status: string
	stopReason: string
	goalAchieved: boolean
	completed: boolean
	/** 运行时会话 id：点「在对话中查看」用 */
	sessionId: string
	modelName: string
	/** 失败原因（error 状态才有） */
	error: string
	summary: string
	/** 老格式记录把整段答复放在这里（新记录留空，正文在详情里） */
	result: string
	stepCount: number
}

/** 一次执行的工具调用步骤（详情里的 steps 项） */
export type ScheduledRunStep = {
	tool: string
	ok: boolean
	summary: string
}

/** scheduled/run 的 data：索引字段 + 生效指令 + 完整答复 + 工具步骤 */
export type ScheduledRunDetail = ScheduledRunRow & {
	prompt: string
	answer: string
	steps: ScheduledRunStep[]
}

/** scheduled/history 的 data */
export type ScheduledHistory = {
	taskId: string
	/** 任务当前是否在跑（界面据此插「运行中」占位卡） */
	running: boolean
	sessionId: string
	/** 新的在前 */
	runs: ScheduledRunRow[]
}

/**
 * 「任务已不存在」的可辨识错误标记（Error.message 用它，抛出的仍是普通 Error）。
 *
 * WHY：内核在「目标达成 / 跑满 maxIterations」时会自动 `remove` 任务，连同它的
 * `.gwork/scheduled/<taskId>/`（history.json + runs/）一起删掉。此时 `/scheduled/history` 回
 * 404，而弹层若把它当普通失败，用户看到的是一张永远重试不出来的「加载失败」错误页 ——
 * 实际上任务已经成功收尾被内核收走了。桌面端右栏同样按 404 收起。
 * 不用自定义 Error 子类：UTS 各端对 `class extends Error` + instanceof 的行为不完全一致，
 * 标记字符串 + 比对最稳。
 */
export const LOOP_TASK_GONE: string = 'scheduled-task-gone'

/** 这个错误是不是「任务已被内核移除」 */
export function isScheduledTaskGone(err: any): boolean {
	if (err == null) return false
	const msg: string = err instanceof Error ? err.message : String(err)
	return msg === LOOP_TASK_GONE
}

/**
 * 「这一次执行已不存在」的可辨识错误标记（`/scheduled/run` 回 404）。
 *
 * 发生场景：用户正在看列表时任务又跑了一次，把最老的一条挤出索引，`prune_run_details`
 * 随即删掉它的详情文件；此时点开那一条，内核索引里已经没有它 → 404。这种情况重试
 * 永远不会成功，界面应该退回列表重拉，而不是给一张死循环的「加载失败」重试页。
 */
export const LOOP_RUN_GONE: string = 'scheduled-run-gone'

/** 这个错误是不是「这次执行已被挤出索引」 */
export function isScheduledRunGone(err: any): boolean {
	if (err == null) return false
	const msg: string = err instanceof Error ? err.message : String(err)
	return msg === LOOP_RUN_GONE
}

/**
 * scheduled/list 的 sessionId 不是纯校验参数——内核 `ScheduledScheduler::list_all` 会按它
 * 过滤：只显示 boundSessionId/runtimeSessionId 命中或「完全无绑定」的任务。
 * 与桌面 app-automation sid() 同口径：取当前活跃会话。
 *
 * 【与旧实现的差异】欢迎态（无活跃会话）不再直接放弃请求，而是回落到固定占位 id：
 * 内核只对 sessionId 做字面合法性校验，占位 id 查不到任何绑定任务，但**完全无绑定
 * 的全局任务照样返回**——移动端自己创建的任务正是这一类（见 addScheduledTask 不传
 * boundSessionId）。旧实现「无会话 = 空态」会让刚建好的任务在列表里消失。
 */
const LOOP_FALLBACK_SID: string = 'gwork-mobile'

function scheduledSessionId(): string {
	const sid: string = activeSessionId()
	return sid.length > 0 ? sid : LOOP_FALLBACK_SID
}

/** GET /web/chat/scheduled/list — 当前会话可见的任务（含禁用） */
export async function fetchScheduledTasks(): Promise<ScheduledTaskRow[]> {
	await prep()
	const sid: string = scheduledSessionId()
	const body: ApiBody = await request('GET', '/web/chat/scheduled/list', 'sessionId=' + encodeURIComponent(sid))
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const raw = body['data']
	if (!(raw instanceof Array)) return []
	const out: ScheduledTaskRow[] = []
	for (let i = 0; i < raw.length; i++) {
		const item: ApiBody = raw[i] as ApiBody
		const id: string = strOf(item, 'id')
		if (id.length === 0) continue
		if (item['cancelled'] === true) continue
		out.push({
			id: id,
			name: strOf(item, 'name'),
			prompt: strOf(item, 'prompt'),
			intervalMinutes: numOf(item, 'intervalMinutes'),
			cron: strOf(item, 'cron'),
			enabled: item['enabled'] !== false,
			createdAt: strOf(item, 'createdAt'),
			lastExecutedAt: strOf(item, 'lastExecutedAt'),
			lastResult: strOf(item, 'lastResult'),
			currentIteration: numOf(item, 'currentIteration'),
			workspace: strOf(item, 'workspace'),
			startAt: strOf(item, 'startAt'),
			expireAt: strOf(item, 'expireAt'),
			maxIterations: numOf(item, 'maxIterations'),
			// 内核 2026-12-17 起 scheduled/list 带 running（旧内核没有该键 → false，行为不变）
			running: item['running'] === true,
			// 编辑回填要用的任务级设置（旧内核没有这些键 → 空值，等于「跟随默认」）
			modelName: strOf(item, 'modelName'),
			thinkingDepth: strOf(item, 'thinkingDepth'),
			contextLength: numOf(item, 'contextLength'),
			// 任务级权限：必须区分「缺键」与「键存在但为空串」—— 两者运行时语义相反
			//（缺键 = 内核兜底 full；空串 = 仍需审批 = default）。见 ScheduledTaskRow.accessModeSet。
			accessMode: strOf(item, 'accessMode'),
			accessModeSet: item['accessMode'] != null,
			mcpServers: strListOf(item, 'mcpServers')
		})
	}
	return out
}

function scheduledQueryForm(taskId: string): string {
	return 'sessionId=' + encodeURIComponent(scheduledSessionId()) + '&taskId=' + encodeURIComponent(taskId)
}

/** POST /web/chat/scheduled/toggle — 启停；返回切换后的 enabled */
export async function toggleScheduledTask(taskId: string): Promise<boolean> {
	await prep()
	const body: ApiBody = await request('POST', '/web/chat/scheduled/toggle', '', scheduledQueryForm(taskId), '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data'] as ApiBody
	return data['enabled'] === true
}

/** POST /web/chat/scheduled/remove — 删除 */
export async function removeScheduledTask(taskId: string): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/chat/scheduled/remove', '', scheduledQueryForm(taskId), '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

/** POST /web/chat/scheduled/trigger — 立即执行一次（异步跑，内核立即回 200） */
export async function triggerScheduledTask(taskId: string): Promise<void> {
	await prep()
	const body: ApiBody = await request('POST', '/web/chat/scheduled/trigger', '', scheduledQueryForm(taskId), '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}

function runRowOf(item: ApiBody): ScheduledRunRow {
	// 老记录没有 status 键（本版本之前只有 completed / result）：按 completed 还原，
	// 与桌面 app-automation 的 runStatusOf 同口径。
	let status: string = strOf(item, 'status')
	if (status.length === 0) status = item['completed'] !== false ? 'completed' : 'interrupted'
	return {
		runId: strOf(item, 'runId'),
		iteration: numOf(item, 'iteration'),
		time: strOf(item, 'time'),
		startedAt: strOf(item, 'startedAt'),
		durationMs: numOf(item, 'durationMs'),
		status: status,
		stopReason: strOf(item, 'stopReason'),
		goalAchieved: item['goalAchieved'] === true,
		completed: item['completed'] === true,
		sessionId: strOf(item, 'sessionId'),
		modelName: strOf(item, 'modelName'),
		error: strOf(item, 'error'),
		summary: strOf(item, 'summary'),
		result: strOf(item, 'result'),
		stepCount: numOf(item, 'stepCount')
	}
}

/**
 * GET /web/chat/scheduled/history — 某任务的历次执行索引（新的在前）。
 *
 * 【2026-12-17 移动端适配】内核把「一次执行」升级成了独立的运行记录：
 * `history` 只搬轻量索引（runId / 时间 / 三档状态 / 耗时 / 摘要 / 步骤数），
 * 答复正文在 `scheduled/run` 的详情里。移动端「结果」页签原先只读 `scheduled/list` 的
 * `lastResult`（一句话、最多 500 字、只有最后一次），看不到历次执行，
 * 也点不进某一次到底跑了什么 —— 这里按桌面端右栏「运行记录」同口径取索引。
 */
export async function fetchScheduledHistory(taskId: string): Promise<ScheduledHistory> {
	await prep()
	const body: ApiBody = await request('GET', '/web/chat/scheduled/history', scheduledQueryForm(taskId))
	// 404 = 任务已不存在（内核自动移除），用可辨识标记抛，让弹层收起而不是显示重试页
	if (String(body.code ?? '') === '404') throw new Error(LOOP_TASK_GONE)
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	const data = body['data']
	const out: ScheduledHistory = { taskId: taskId, running: false, sessionId: '', runs: [] }
	if (data == null || typeof data !== 'object') return out
	const payload: ApiBody = data as ApiBody
	out.running = payload['running'] === true
	out.sessionId = strOf(payload, 'sessionId')
	const raw = payload['runs']
	if (raw instanceof Array) {
		for (let i = 0; i < raw.length; i++) {
			const item: ApiBody = raw[i] as ApiBody
			if (item == null || typeof item !== 'object') continue
			out.runs.push(runRowOf(item))
		}
	}
	return out
}

/**
 * GET /web/chat/scheduled/run — 单次执行的完整产物（生效指令 / 答复全文 / 工具步骤）。
 *
 * 老记录（本版本之前落的索引条目没有 runs/<runId>.json）由内核 `run_detail`
 * 退化成索引拼的详情，不会 404。
 */
export async function fetchScheduledRun(taskId: string, runId: string): Promise<ScheduledRunDetail> {
	await prep()
	const query: string = scheduledQueryForm(taskId) + '&runId=' + encodeURIComponent(runId)
	const body: ApiBody = await request('GET', '/web/chat/scheduled/run', query)
	if (!kernelOk(body)) {
		// 404 有两种含义，内核用 description 区分：任务没了 / 这一次执行没了。
		// 两者重试都永远不会成功，界面各自有不同收尾（关弹层 / 退回列表重拉）。
		if (String(body.code ?? '') === '404') {
			const desc: string = strOf(body, 'description')
			if (desc === 'Task not found') throw new Error(LOOP_TASK_GONE)
			throw new Error(LOOP_RUN_GONE)
		}
		throw new Error(strOf(body, 'description'))
	}
	const data = body['data']
	if (data == null || typeof data !== 'object') throw new Error(i18n.global.t('scheduled.runs.detailFailed'))
	const payload: ApiBody = data as ApiBody
	const row: ScheduledRunRow = runRowOf(payload)
	const steps: ScheduledRunStep[] = []
	const rawSteps = payload['steps']
	if (rawSteps instanceof Array) {
		for (let i = 0; i < rawSteps.length; i++) {
			const s: ApiBody = rawSteps[i] as ApiBody
			if (s == null || typeof s !== 'object') continue
			steps.push({ tool: strOf(s, 'tool'), ok: s['ok'] !== false, summary: strOf(s, 'summary') })
		}
	}
	return {
		runId: row.runId,
		iteration: row.iteration,
		time: row.time,
		startedAt: row.startedAt,
		durationMs: row.durationMs,
		status: row.status,
		stopReason: row.stopReason,
		goalAchieved: row.goalAchieved,
		completed: row.completed,
		sessionId: row.sessionId,
		modelName: row.modelName,
		error: row.error,
		summary: row.summary,
		result: row.result,
		stepCount: row.stepCount,
		prompt: strOf(payload, 'prompt'),
		answer: strOf(payload, 'answer'),
		steps: steps
	}
}

/** 新建定时任务的入参（已由调用方换算成内核口径：cron 为 UTC、时刻为 RFC3339） */
export type NewScheduledTask = {
	name: string
	prompt: string
	/** cron 表达式；空串 = 纯间隔模式（内核按 intervalMinutes） */
	cron: string
	/** 间隔分钟；cron 模式仍需给出（内核字段非 Option，默认 5） */
	intervalMinutes: number
	/**
	 * 生效起点 RFC3339。
	 * 新建：空串 = 不传 = 立即生效。
	 * 编辑：空串 = 不传 = 不改既有窗口（与桌面端同口径，移动端表单已不再编辑有效期）。
	 */
	startAt: string
	/**
	 * 失效时刻 RFC3339。
	 * 新建：空串 = 不传 = 内核默认 7 天。
	 * 编辑：空串 = 不传 = 不改既有窗口。传空串去「清除」会把窗口重置成 now+7 天，表单不再提供这个操作。
	 */
	expireAt: string
	/** 模型 name（settings.models 的 key）；空串 = 跟随默认 */
	modelName: string
	/** 思考深度 code；空串 = 跟随模型默认 */
	thinkingDepth: string
	/** 上下文长度；0 = 跟随全局默认 */
	contextLength: number
	/**
	 * 任务级权限档位：'default' | 'full'（提交前由表单归一，**永远显式传**）。
	 *
	 * 【为什么新建必须显式传 · 2026-12-24】内核 add 是 `task.access_mode = form.access_mode`：
	 * 字段**缺失** → `None` → runner `unwrap_or_else(|| "full")` → 任务就是完全访问。
	 * 移动端此前既没有入口也不传字段，等于所有移动端建的任务都静默拿到 full。
	 *
	 * 【codereview 2026-12-24 更正】上一轮在这里写的「桌面端建的任务也是 full」是错的：
	 * 桌面端恒发 `accessMode: formState.accessMode || ''`（空串），落盘是 `Some("")`，
	 * 而 runner 的 full 兜底**只对缺键生效** —— `Some("")` 运行时 `!= "full"` → 仍需审批
	 *（= default）。只有真正「缺键」的任务才是 full，见 ScheduledTaskRow.accessModeSet。
	 */
	accessMode: string
	/** 连接器选集：本次任务可用的连接器（**所见即所提交**，空数组 = 一个都不用）。
	 *  null 只表示「不带这个字段」；【2026-12-23】内核对未设置同样 fail-closed（一个都不放行），
	 *  移动端面板永远带实际勾选，不再拿 null 偷换语义。 */
	mcpServers: string[] | null
	/**
	 * 最大执行轮次；0 = 不限（内核按 cron/间隔一直跑）。
	 * 移动端已与桌面端对齐，不再提供「单次」档，提交一律 0。
	 * 编辑旧的单次任务（上限曾是 1）时必须显式传 0，否则改成每天后跑完一轮就被内核销毁。
	 */
	maxIterations: number
}

/**
 * POST /web/chat/scheduled/add — 新建定时任务（Form 提取器）。
 *
 * 【刻意不传 boundSessionId】任务必须是「无绑定」的全局任务：内核 list_all 只按
 * boundSessionId / runtimeSessionId 过滤，传了当前会话 id 就等于把任务钉死在那个会话上，
 * 会话被删/移动端换会话后任务在列表里消失。移动端建的任务一律全局可见。
 * 【cron 为空时不传】内核 `task.cron = form.cron` 对 None 才是 None，空串会原样落盘成 ""，
 * 列表/桌面端都要额外判空，直接省略最干净。
 */
export async function addScheduledTask(task: NewScheduledTask): Promise<string> {
	await prep()
	let form: string = 'sessionId=' + encodeURIComponent(scheduledSessionId()) +
		'&prompt=' + encodeURIComponent(task.prompt) +
		'&name=' + encodeURIComponent(task.name) +
		'&intervalMinutes=' + task.intervalMinutes.toString()
	if (task.cron.length > 0) form += '&cron=' + encodeURIComponent(task.cron)
	if (task.startAt.length > 0) form += '&startAt=' + encodeURIComponent(task.startAt)
	if (task.expireAt.length > 0) form += '&expireAt=' + encodeURIComponent(task.expireAt)
	if (task.modelName.length > 0) form += '&modelName=' + encodeURIComponent(task.modelName)
	if (task.thinkingDepth.length > 0) form += '&thinkingDepth=' + encodeURIComponent(task.thinkingDepth)
	if (task.contextLength > 0) form += '&contextLength=' + task.contextLength.toString()
	// 权限档位：**永远显式传**。内核 scheduled_runner 对未设置的任务兜底成 full
	//（`task.access_mode.unwrap_or_else(|| "full")`）—— 不传字段 = 静默给满权限。
	// 只认 'default' / 'full'，其它任何值（含空串）一律落 default（最严档，fail-closed）。
	form += '&accessMode=' + (task.accessMode === 'full' ? 'full' : 'default')
	// 连接器选集：JSON 数组字符串（与 /web/chat/mcp/servers 同格式）；null = 不传（内核同样按「一个都不给」处理）
	if (task.mcpServers != null) {
		form += '&mcpServers=' + encodeURIComponent(JSON.stringify(task.mcpServers as string[]))
	}
	// 0 = 不限，不传（内核默认 None）。旧的「单次必须传 1」已随单次档一并去掉。
	if (task.maxIterations > 0) form += '&maxIterations=' + task.maxIterations.toString()
	const body: ApiBody = await request('POST', '/web/chat/scheduled/add', '', form, '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
	return strOf(body, 'data')
}

/**
 * POST /web/chat/scheduled/update — 编辑定时任务（Form 提取器）。
 *
 * 【为什么模型/上下文要显式回传】内核 `ScheduledUpdateForm` 是 optional patch：**缺字段 = 不改**。
 * 移动端表单对模型/上下文是「所见即所提交」（清空就是要清掉它），所以这两项按表单值原样发：
 *   · `contextLength` 空串 = 清除任务级上下文（`parse_context_length_field` 的 Ok(None)）；
 *   · `thinkingDepth` 空串 = 「跟随模型默认」，与桌面端 doSave 同口径发 `auto`；
 *   · `mcpServers`：`null`（未设置）发**空串** —— update 侧「字段缺失 = 不改」，空串是
 *     「显式清除选集」；【2026-12-23】内核已改 fail-closed，清除与 `[]` 在运行时同义
 *     （都是「一个连接器都不给」），不再有「清除 = 放行全部已启用连接器」的旧语义。
 *
 * 【有效期不传】移动端表单已与桌面端对齐，不再编辑 startAt / expireAt。
 * 这两个字段空串在 update 侧是「清除」（expireAt 空串会把窗口重置成 now+7 天），
 * 所以空值必须**省略**，让内核保持既有窗口。非空才传（留给以后若有入口要改窗口）。
 *
 * 【为什么必须带 maxIterations】旧的单次任务上限是 1，改成每天后若不清零，跑完
 * 第一轮就会被内核 `is_max_iterations_reached` 自动销毁。这里始终显式提交（0 = 不限）。
 */
export async function updateScheduledTask(taskId: string, task: NewScheduledTask): Promise<void> {
	await prep()
	let form: string = 'sessionId=' + encodeURIComponent(scheduledSessionId()) +
		'&taskId=' + encodeURIComponent(taskId) +
		'&prompt=' + encodeURIComponent(task.prompt) +
		'&name=' + encodeURIComponent(task.name) +
		'&intervalMinutes=' + task.intervalMinutes.toString() +
		'&modelName=' + encodeURIComponent(task.modelName) +
		'&thinkingDepth=' + encodeURIComponent(task.thinkingDepth.length > 0 ? task.thinkingDepth : 'auto') +
		'&contextLength=' + (task.contextLength > 0 ? task.contextLength.toString() : '')
	// 权限档位与 add 同口径：**永远显式传**（所见即所提交）。
	// update 是 optional patch（缺字段 = 不改），但表单既然画出了档位，用户看到哪档就得存哪档。
	// 【codereview 2026-12-24 更正】旧注释「历史任务未设置 = 运行时 full，表单如实画成 full」
	// 只对**缺键**的任务成立；桌面端建的默认任务是 `Some("")` = 运行时仍需审批 = default，
	// 画成 full 会让用户只改个任务名就把任务静默升成完全访问。回填口径见 accessModeSet。
	form += '&accessMode=' + (task.accessMode === 'full' ? 'full' : 'default')
	if (task.cron.length > 0) form += '&cron=' + encodeURIComponent(task.cron)
	// 空串 = 不传 = 不改既有有效期。传空串会被内核当成「清除」并重置成 now+7 天。
	if (task.startAt.length > 0) form += '&startAt=' + encodeURIComponent(task.startAt)
	if (task.expireAt.length > 0) form += '&expireAt=' + encodeURIComponent(task.expireAt)
	form += '&mcpServers=' + encodeURIComponent(task.mcpServers == null ? '' : JSON.stringify(task.mcpServers as string[]))
	form += '&maxIterations=' + task.maxIterations.toString()
	const body: ApiBody = await request('POST', '/web/chat/scheduled/update', '', form, '', 'application/x-www-form-urlencoded')
	if (!kernelOk(body)) throw new Error(strOf(body, 'description'))
}