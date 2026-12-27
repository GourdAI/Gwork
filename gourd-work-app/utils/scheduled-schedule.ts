/**
 * scheduled-schedule — 定时任务调度的纯函数层（cron 组装 / 反解析 / 有效期换算）。
 *
 * 【为什么单独成文件】这里全部是不依赖 uni / 链路的纯计算，回归脚本
 * build/verify-scheduled-schedule.cjs 会直接执行本文件的真实实现跑真值表，
 * 页面与 utils/gwork-discover.ts 只做调用。
 *
 * 【时区口径 · 两端已统一】
 * 内核按 **UTC** 解释 cron（cron 里的时/分是 UTC）。移动端与桌面端（2026-12-23 起，
 * 桌面端走 ui/js/app-scheduled-schedule.js 同一套换算）都显式做 **本地 → UTC** 换算，
 * 保证用户选「每天 20:13」就是本地 20:13 触发；反解析同样按 UTC 读回再转本地显示。
 *
 * 【间隔必须能被 cron 精确表达】
 * 分钟位步进（「分」字段写成步进）的含义是「每小时内的第 0,N,2N… 分」，
 * 只有 60 % N === 0 才是真正的「每 N 分钟」；N > 60 时分钟位会退化成「每小时」。
 * 小时位步进同理只有 24 % H === 0 才精确。因此不能精确表达的间隔一律拒绝（返回空串），
 * 调用方必须报错 —— 绝不悄悄落一个频率不对的表达式。
 * （⚠️ 本文件里要写出 cron 字面量的注释一律用 `//` 行注释：块注释里出现星斜杠会被提前截断。）
 *
 * cron 采用 Quartz 星期号（1=SUN .. 7=SAT），与桌面端同口径。
 */

/**
 * 执行频率，与桌面端三档对齐：每天 / 按间隔 / Cron 表达式。
 * 移动端旧的「周期 / 单次」已去掉：单次 cron 没有年份字段，内核会把它顺延到明年同一日。
 */
export type ScheduledMode = 'daily' | 'interval' | 'cron'

/** 界面星期号：1=周一 … 7=周日（与桌面端 data-day 同口径） */
export type UiDay = 1 | 2 | 3 | 4 | 5 | 6 | 7

/** 本地「时:分」→ 分钟数；非法输入返回 -1（调用方必须报错而不是静默取默认） */
export function parseHm(hm: string): number {
	const idx: number = hm.indexOf(':')
	if (idx <= 0) return -1
	const h: number = parseInt(hm.substring(0, idx))
	const m: number = parseInt(hm.substring(idx + 1))
	if (isNaN(h) || isNaN(m)) return -1
	if (h < 0 || h > 23 || m < 0 || m > 59) return -1
	return h * 60 + m
}

/** 分钟数 → 本地「HH:mm」 */
export function formatHm(total: number): string {
	let h: number = Math.floor(total / 60) % 24
	if (h < 0) h += 24
	const m: number = total % 60
	const hs: string = h < 10 ? '0' + h.toString() : h.toString()
	const ms: string = m < 10 ? '0' + m.toString() : m.toString()
	return hs + ':' + ms
}

/** 本地时区相对 UTC 的偏移分钟（东八区 = -480）。Date#getTimezoneOffset 已是「本地 - UTC」的反号 */
export function localOffsetMinutes(): number {
	return -new Date().getTimezoneOffset()
}

/** 本地「时:分」→ UTC「时:分」（可能跨日，跨日信息由调用方按需处理） */
export function localHmToUtcMinutes(hm: string): number {
	const local: number = parseHm(hm)
	if (local < 0) return -1
	const utc: number = local - localOffsetMinutes()
	let wrapped: number = utc % 1440
	if (wrapped < 0) wrapped += 1440
	return wrapped
}

/** UTC「时:分」→ 本地「时:分」 */
export function utcMinutesToLocalHm(utcMinutes: number): string {
	const local: number = utcMinutes + localOffsetMinutes()
	let wrapped: number = local % 1440
	if (wrapped < 0) wrapped += 1440
	return formatHm(wrapped)
}

/** JS 星期号（0=SUN..6=SAT）→ Quartz 星期号（1=SUN..7=SAT） */
export function jsDayToQuartz(day: number): number {
	return day + 1
}

/** Quartz 星期号（1=SUN..7=SAT）→ JS 星期号（0=SUN..6=SAT） */
export function quartzDayToJs(day: number): number {
	return day - 1
}

/** 界面星期号（1=MON..7=SUN）→ JS 星期号（0=SUN..6=SAT）。与桌面端 uiDayToJs 同口径 */
export function uiDayToJs(day: number): number {
	return day == 7 ? 0 : day
}

/** JS 星期号（0=SUN..6=SAT）→ 界面星期号（1=MON..7=SUN） */
export function jsDayToUi(day: number): number {
	return day == 0 ? 7 : day
}

/**
 * 归一化界面星期集合：只留 1..7、去重、按周一到周日排序。
 * 空集与全集在 cron 里都是「每天」（`*`），但界面上要能区分「用户一个都没点」和「全选」，
 * 所以这里不把空集补成全集 —— 补全是调用方的事（新建默认全选）。
 */
export function normalizeUiDays(days: number[]): number[] {
	const out: number[] = []
	for (let i = 0; i < days.length; i++) {
		const d: number = days[i]
		if (d < 1 || d > 7) continue
		let dup: boolean = false
		for (let j = 0; j < out.length; j++) {
			if (out[j] == d) { dup = true; break }
		}
		if (!dup) out.push(d)
	}
	out.sort((a: number, b: number): number => a - b)
	return out
}

/** 界面星期集合 → JS 星期集合（0=SUN..6=SAT），交给 utcDayFieldOf */
export function uiDaysToJs(days: number[]): number[] {
	const clean: number[] = normalizeUiDays(days)
	const out: number[] = []
	for (let i = 0; i < clean.length; i++) out.push(uiDayToJs(clean[i]))
	return out
}

/**
 * 本地「星期 + 本地分钟数」→ 该时刻落在的 UTC Quartz 星期号（1=SUN..7=SAT）。
 *
 * 必须逐日换算而不是直接映射：本地周一 02:00（东八区）对应 UTC 周日 18:00，
 * 直接写「周一」会让任务在本地周日 02:00 触发。
 * 以本地 2024-01-01（周一）为基准周，日期本身无意义，只借它的星期；
 * 基准周内 7 个本地日映射到 7 个互不相同的 UTC 星期，所以本函数在
 * 固定 localMinutes 下是单射，`localDaysOfQuartzField` 才能作为它的逆。
 */
export function quartzDayOfLocalDay(localDay: number, localMinutes: number): number {
	const base: Date = new Date(2024, 0, 1, Math.floor(localMinutes / 60), localMinutes % 60, 0, 0)
	// 基准是周一（JS 星期 1），偏移 = 目标星期 - 1（0=SUN 时为 -1，回退到上一个周日）
	const d: Date = new Date(base.getTime() + (localDay - 1) * 86400000)
	return jsDayToQuartz(d.getUTCDay())
}

/** 本地星期集合 → cron 里的 UTC Quartz 星期字段（去重排序；7 天 = 每天） */
export function utcDayFieldOf(localDays: number[], localMinutes: number): string {
	const out: number[] = []
	for (let i = 0; i < localDays.length; i++) {
		const q: number = quartzDayOfLocalDay(localDays[i], localMinutes)
		let dup: boolean = false
		for (let j = 0; j < out.length; j++) {
			if (out[j] == q) { dup = true; break }
		}
		if (!dup) out.push(q)
	}
	out.sort((a: number, b: number): number => a - b)
	if (out.length == 0 || out.length == 7) return '*'
	return out.join(',')
}

/** quartzDayOfLocalDay 的逆：UTC Quartz 星期字段 → 命中的本地星期集合（0=SUN..6=SAT） */
export function localDaysOfQuartzField(dow: string, localMinutes: number): number[] {
	// 「每天」在 cron 里写成 `*`（utcDayFieldOf 对 7 天集合的输出），必须先还原成全集，
	// 否则 parseInt('*') = NaN 会让逆运算返回空集。
	if (dow == '*' || dow == '?') return [0, 1, 2, 3, 4, 5, 6]
	const items: string[] = dow.split(',')
	const out: number[] = []
	for (let day = 0; day < 7; day++) {
		const q: number = quartzDayOfLocalDay(day, localMinutes)
		for (let i = 0; i < items.length; i++) {
			if (parseInt(items[i]) == q) {
				out.push(day)
				break
			}
		}
	}
	return out
}

/**
 * 每天/每周 cron：`0 分 时 ? * 星期`（UTC 时分）。
 * uiDays 是界面星期号（1=MON..7=SUN）；空集或全集都写成 `*`（与桌面端 buildDailyCron 同口径：
 * 一个都没选 = 每天，而不是拒绝保存）。非法时刻返回空串，调用方必须报错。
 */
export function buildDailyCron(hm: string, uiDays: number[]): string {
	const localMinutes: number = parseHm(hm)
	if (localMinutes < 0) return ''
	const utcMinutes: number = localHmToUtcMinutes(hm)
	if (utcMinutes < 0) return ''
	const dayField: string = utcDayFieldOf(uiDaysToJs(uiDays), localMinutes)
	if (dayField.length == 0) return ''
	return '0 ' + (utcMinutes % 60).toString() + ' ' + Math.floor(utcMinutes / 60).toString() + ' ? * ' + dayField
}

// 该「每 N 分钟」能否被 cron **精确**表达。
// · N < 60：分钟位步进（`0 */N * ? * DOW`）= 每小时内第 0,N,2N… 分 → 必须 60 % N === 0；
// · N ≥ 60 且是 60 的整数倍：改用小时位步进（`0 0 */H ? * DOW`，H = N/60）→ 必须 24 % H === 0；
// · 其余（7 / 45 / 90 / 100 / 300 分钟…）cron 表达不了「滚动每 N 分钟」，一律 false。
export function intervalIsExact(minutes: number): boolean {
	if (!isFinite(minutes) || minutes <= 0 || Math.floor(minutes) != minutes) return false
	if (minutes < 60) return 60 % minutes == 0
	if (minutes % 60 != 0) return false
	const hours: number = minutes / 60
	return hours <= 24 && 24 % hours == 0
}

/**
 * 间隔模式 cron：N < 60 用分钟位步进，N ≥ 60（且整除 60）用小时位步进；
 * **不能精确表达就返回空串**（调用方必须报错，不得退化成「没 cron 的间隔任务」）。
 * uiDays 是界面星期号（1=MON..7=SUN）；空集或全集 = 每天。
 * 间隔模式下时刻不固定，星期边界按本地 00:00 换算（与桌面端同口径）。
 */
export function buildIntervalCron(minutes: number, uiDays: number[]): string {
	if (!intervalIsExact(minutes)) return ''
	const dayField: string = utcDayFieldOf(uiDaysToJs(uiDays), 0)
	if (dayField.length == 0) return ''
	if (minutes < 60) return '0 */' + minutes.toString() + ' * ? * ' + dayField
	return '0 0 */' + (minutes / 60).toString() + ' ? * ' + dayField
}

/** 本地日期「YYYY-MM-DD」+ 时刻（时:分:秒）→ RFC3339（UTC） */
export function localDateTimeToRfc3339(dateStr: string, hm: string, second: number): string {
	const parts: string[] = dateStr.split('-')
	if (parts.length != 3) return ''
	const y: number = parseInt(parts[0])
	const mo: number = parseInt(parts[1])
	const d: number = parseInt(parts[2])
	if (isNaN(y) || isNaN(mo) || isNaN(d)) return ''
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return ''
	const minutes: number = parseHm(hm)
	if (minutes < 0) return ''
	const local: Date = new Date(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60, second, 0)
	if (isNaN(local.getTime())) return ''
	if (local.getFullYear() != y || local.getMonth() + 1 != mo || local.getDate() != d) return ''
	return local.toISOString()
}

/** RFC3339 时刻（UTC 带 Z）→ 本地日期「YYYY-MM-DD」；空串 / 非法 → ''。
 *  编辑回填用：任务的 startAt / expireAt 落盘是 UTC 的 RFC3339，表单里是本地日期，
 *  必须按本地时区读回（东八区的 2026-12-21T00:00:00Z 是本地 12-21 08:00 → 12-21）。 */
export function rfc3339ToLocalDate(iso: string): string {
	const t: string = iso.trim()
	if (t.length === 0) return ''
	const ms: number = Date.parse(t)
	if (isNaN(ms)) return ''
	const d: Date = new Date(ms)
	const m: number = d.getMonth() + 1
	const day: number = d.getDate()
	return d.getFullYear().toString() + '-' + (m < 10 ? '0' + m.toString() : m.toString()) + '-' +
		(day < 10 ? '0' + day.toString() : day.toString())
}

/** 今天（本地）的「YYYY-MM-DD」 */
export function todayLocal(): string {
	const d: Date = new Date()
	const m: number = d.getMonth() + 1
	const day: number = d.getDate()
	return d.getFullYear().toString() + '-' + (m < 10 ? '0' + m.toString() : m.toString()) + '-' +
		(day < 10 ? '0' + day.toString() : day.toString())
}

/** 当前本地时刻「HH:mm」 */
export function nowLocalHm(): string {
	const d: Date = new Date()
	return formatHm(d.getHours() * 60 + d.getMinutes())
}

/* ---------------- 反解析（列表展示用） ---------------- */

/**
 * cron 反解析结果。与桌面端 parseCron 同口径：
 *   mode = 'none'     空串：内核按 intervalMinutes 跑的纯间隔任务
 *          'daily'    `0 m h ? * DOW` → hm / days 已换算回本地
 *          'interval' 分钟步进或小时步进
 *          'raw'      其它（含无法精确表达的旧表达式、单次的「日 月」表达式）：原样交给 Cron 页签
 * days 是界面星期号（1=MON..7=SUN）；空集表示「每天」（`*` / `?` / 7 天全集都收成空集，
 * 界面按「全选」画，与桌面端 applyJsDays 一致）。
 */
export type CronShape = {
	mode: string
	/** 本地「HH:mm」（daily 有值） */
	hm: string
	/** 界面星期号 1=MON..7=SUN；空集 = 每天 */
	days: number[]
	/** 间隔分钟（interval 有值） */
	minutes: number
	/** 原表达式（raw 时原样回填输入框） */
	raw: string
}

function emptyShape(): CronShape {
	return { mode: 'none', hm: '', days: [], minutes: 0, raw: '' }
}

function rawShape(cron: string): CronShape {
	return { mode: 'raw', hm: '', days: [], minutes: 0, raw: cron }
}

/** 纯整数且落在 [lo, hi]；带前导符号 / 小数 / 空串一律 false（不猜） */
function isPlainInt(s: string, lo: number, hi: number): boolean {
	if (s.length == 0) return false
	for (let i = 0; i < s.length; i++) {
		const c: number = s.charCodeAt(i)
		if (c < 48 || c > 57) return false
	}
	const n: number = parseInt(s)
	return n >= lo && n <= hi
}

/** 星期字段只接受 `*` / `?` / 1..7 的逗号列表，否则按 raw 处理 */
function isSimpleDayField(dow: string): boolean {
	if (dow == '*' || dow == '?') return true
	const items: string[] = dow.split(',')
	if (items.length == 0) return false
	for (let i = 0; i < items.length; i++) {
		if (!isPlainInt(items[i], 1, 7)) return false
	}
	return true
}

/**
 * UTC 星期字段 → 界面星期号。
 * `*` / `?` / 7 天全集都收成空集：界面按「全选 = 每天」画，与桌面端 applyJsDays 一致。
 * 不能完整还原（字段里的星期号换算后对不上 1..7）时返回 null，调用方必须按 raw 处理，不许猜。
 */
function uiDaysOfQuartzField(dow: string, localMinutes: number): number[] | null {
	if (dow == '*' || dow == '?') return []
	const local: number[] = localDaysOfQuartzField(dow, localMinutes)
	if (local.length == 0 || local.length == 7) return []
	const out: number[] = []
	for (let i = 0; i < local.length; i++) out.push(jsDayToUi(local[i]))
	out.sort((a: number, b: number): number => a - b)
	// 换算回来的天数必须和字段里的项数一致，否则这个字段不是「简单星期列表」
	const items: string[] = dow.split(',')
	if (out.length != items.length) return null
	return out
}

/**
 * 把 cron 反解析成「用户能看懂的调度」。
 * 与桌面端 parseCron 同一口径：认不出来就返回 raw（原样交给 Cron 页签），
 * 绝不猜一个像样的默认值 —— 展示错的触发时间比展示原始表达式更危险。
 *
 * 单次表达式（`0 m h D M ?`）也归 raw：它没有年份字段，内核会顺延到明年同一日，
 * 移动端不再提供「单次」档，编辑时原样留在 Cron 页签，用户不改就不会被改写。
 */
export function parseCron(cron: string): CronShape {
	const trimmed: string = cron.trim()
	if (trimmed.length == 0) return emptyShape()
	const parts: string[] = trimmed.split(/\s+/)
	if (parts.length != 6 || parts[0] != '0') return rawShape(trimmed)
	const min: string = parts[1]
	const hour: string = parts[2]
	const dom: string = parts[3]
	const month: string = parts[4]
	const dow: string = parts[5]
	if (month != '*' && month != '?') return rawShape(trimmed)
	if (dom != '?' && dom != '*') return rawShape(trimmed)
	if (!isSimpleDayField(dow)) return rawShape(trimmed)
	const dayPart: string = dow == '?' ? '*' : dow

	// 小时位步进：`0 0 */H ? * DOW`（H 必须整除 24）
	if (min == '0' && hour.startsWith('*/')) {
		const hs: string = hour.substring(2)
		if (!isPlainInt(hs, 1, 24) || !intervalIsExact(parseInt(hs) * 60)) return rawShape(trimmed)
		const days: number[] | null = uiDaysOfQuartzField(dayPart, 0)
		if (days == null) return rawShape(trimmed)
		return { mode: 'interval', hm: '', days: days, minutes: parseInt(hs) * 60, raw: trimmed }
	}
	// 分钟位步进：`0 */N * ? * DOW`。不能精确表达的旧表达式（`0 */45` 是 45/15 交替）一律不认。
	if (min.startsWith('*/') && hour == '*') {
		const ns: string = min.substring(2)
		if (!isPlainInt(ns, 1, 59) || !intervalIsExact(parseInt(ns))) return rawShape(trimmed)
		const days: number[] | null = uiDaysOfQuartzField(dayPart, 0)
		if (days == null) return rawShape(trimmed)
		return { mode: 'interval', hm: '', days: days, minutes: parseInt(ns), raw: trimmed }
	}
	// 每天/每周：必须是「点」（列表 / 区间 / 步进一律交给 raw，不猜）
	if (!isPlainInt(min, 0, 59) || !isPlainInt(hour, 0, 23)) return rawShape(trimmed)
	const utcMinutes: number = parseInt(hour) * 60 + parseInt(min)
	const hm: string = utcMinutesToLocalHm(utcMinutes)
	const days: number[] | null = uiDaysOfQuartzField(dayPart, parseHm(hm))
	if (days == null) return rawShape(trimmed)
	return { mode: 'daily', hm: hm, days: days, minutes: 0, raw: trimmed }
}
