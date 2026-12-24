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

/** 执行频率：周期 / 间隔 / 单次 */
export type ScheduledMode = 'cycle' | 'interval' | 'once'

/** 周期种类：每天 / 工作日 / 周末 / 周一…周日 */
export type CycleKind = 'daily' | 'workday' | 'weekend' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'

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

/** 周期种类 → 需要命中的 JS 星期号数组（0=SUN..6=SAT） */
export function cycleDays(kind: CycleKind): number[] {
	if (kind == 'daily') return [0, 1, 2, 3, 4, 5, 6]
	if (kind == 'workday') return [1, 2, 3, 4, 5]
	if (kind == 'weekend') return [0, 6]
	if (kind == 'mon') return [1]
	if (kind == 'tue') return [2]
	if (kind == 'wed') return [3]
	if (kind == 'thu') return [4]
	if (kind == 'fri') return [5]
	if (kind == 'sat') return [6]
	return [0]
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

/** 周期模式 cron：`0 分 时 ? * 星期`（UTC 时分） */
export function buildCycleCron(kind: CycleKind, hm: string): string {
	const localMinutes: number = parseHm(hm)
	if (localMinutes < 0) return ''
	const utcMinutes: number = localHmToUtcMinutes(hm)
	if (utcMinutes < 0) return ''
	const dayField: string = utcDayFieldOf(cycleDays(kind), localMinutes)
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
 * 间隔模式下时刻不固定，星期边界按本地 00:00 换算（与桌面端同口径）。
 */
export function buildIntervalCron(minutes: number, kind: CycleKind): string {
	if (!intervalIsExact(minutes)) return ''
	const dayField: string = utcDayFieldOf(cycleDays(kind), 0)
	if (dayField.length == 0) return ''
	if (minutes < 60) return '0 */' + minutes.toString() + ' * ? * ' + dayField
	return '0 0 */' + (minutes / 60).toString() + ' ? * ' + dayField
}

/**
 * 单次模式 cron：`0 分 时 日 月 ?`（UTC）。
 * 本地日期可能跨到 UTC 的前一天/后一天，因此「日」「月」取换算后的 UTC 值。
 */
export function buildOnceCron(dateStr: string, hm: string): string {
	const minutes: number = parseHm(hm)
	if (minutes < 0) return ''
	const parts: string[] = dateStr.split('-')
	if (parts.length != 3) return ''
	const y: number = parseInt(parts[0])
	const mo: number = parseInt(parts[1])
	const d: number = parseInt(parts[2])
	if (isNaN(y) || isNaN(mo) || isNaN(d)) return ''
	if (mo < 1 || mo > 12 || d < 1 || d > 31) return ''
	const local: Date = new Date(y, mo - 1, d, Math.floor(minutes / 60), minutes % 60, 0, 0)
	if (isNaN(local.getTime())) return ''
	// new Date 会把 2026-13-01 / 2026-02-30 归一化成别的日子：必须校验没跑月/日，
	// 否则用户选了个不存在的日期会静默建出一个在别的日子触发的任务。
	if (local.getFullYear() != y || local.getMonth() + 1 != mo || local.getDate() != d) return ''
	return '0 ' + local.getUTCMinutes().toString() + ' ' + local.getUTCHours().toString() + ' ' +
		local.getUTCDate().toString() + ' ' + (local.getUTCMonth() + 1).toString() + ' ?'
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

/** cron 反解析结果；无法识别时各字段为空，调用方回落到间隔文案 */
export type CronShape = {
	/** 'cycle' | 'interval' | 'once' | '' */
	mode: string
	/** 周期种类；空串 = 未能识别 */
	kind: string
	/** 本地「HH:mm」（cycle / once 有值） */
	hm: string
	/** 本地「YYYY-MM-DD」（once 有值） */
	date: string
	/** 间隔分钟（interval 有值） */
	minutes: number
}

function emptyShape(): CronShape {
	return { mode: '', kind: '', hm: '', date: '', minutes: 0 }
}

/**
 * 把 cron 反解析成「用户能看懂的调度」。
 * 任何格式不符都返回空 shape（而不是猜一个像样的默认值）——
 * 展示错的触发时间比展示原始表达式更危险。
 */
export function parseCron(cron: string): CronShape {
	const shape: CronShape = emptyShape()
	const trimmed: string = cron.trim()
	if (trimmed.length == 0) return shape
	const parts: string[] = trimmed.split(/\s+/)
	if (parts.length < 6) return shape
	const sec: string = parts[0]
	const min: string = parts[1]
	const hour: string = parts[2]
	const dom: string = parts[3]
	const month: string = parts[4]
	const dow: string = parts[5]
	if (sec != '0') return shape

	// 间隔（分钟位步进）：`0 */N * ? * DOW`
	if (min.startsWith('*/') && hour == '*') {
		if (dom != '?' && dom != '*') return shape
		if (month != '*' && month != '?') return shape
		const n: number = parseInt(min.substring(2))
		if (isNaN(n) || n <= 0) return shape
		// 不能精确表达的旧表达式（如 `0 */45 * ? * *`：实际是 45/15 分钟交替）一律不认 ——
		// 展示成「每 45 分钟」等于骗用户，让它回落到原始表达式展示。
		if (!intervalIsExact(n)) return shape
		shape.mode = 'interval'
		shape.minutes = n
		// 间隔模式的星期边界按本地 00:00 换算，与 buildIntervalCron 同口径
		shape.kind = kindOfUtcDayField(dow, 0)
		return shape
	}

	// 间隔（小时位步进）：`0 0 */H ? * DOW`（N ≥ 60 且整除 60 的间隔走这里）
	if (min == '0' && hour.startsWith('*/')) {
		if (dom != '?' && dom != '*') return shape
		if (month != '*' && month != '?') return shape
		const hStep: number = parseInt(hour.substring(2))
		if (isNaN(hStep) || hStep <= 0) return shape
		if (!intervalIsExact(hStep * 60)) return shape
		shape.mode = 'interval'
		shape.minutes = hStep * 60
		shape.kind = kindOfUtcDayField(dow, 0)
		return shape
	}

	const m: number = parseInt(min)
	const h: number = parseInt(hour)
	if (isNaN(m) || isNaN(h) || m < 0 || m > 59 || h < 0 || h > 23) return shape

	// 单次：`0 m h D M ?`（末位必须 `?`，与内核 cron 解析器一致）
	if (dom != '?' && dom != '*' && month != '*' && month != '?') {
		if (dow != '?') return shape
		const d: number = parseInt(dom)
		const mo: number = parseInt(month)
		if (isNaN(d) || isNaN(mo) || d < 1 || d > 31 || mo < 1 || mo > 12) return shape
		// cron 里没有年份：取「今年」的 UTC 时刻再转本地显示。年跨度（12-31 本地 → 次年 1-1 UTC）
		// 只会影响展示年份，不影响「哪一天哪个钟点触发」的语义。
		const now: Date = new Date()
		const utc: Date = new Date(Date.UTC(now.getUTCFullYear(), mo - 1, d, h, m, 0, 0))
		if (isNaN(utc.getTime())) return shape
		// Date.UTC 会把 2 月 30 日归一化成 3 月 1 日：必须校验归一化后没跑月/日
		if (utc.getUTCMonth() + 1 != mo || utc.getUTCDate() != d) return shape
		shape.mode = 'once'
		shape.hm = formatHm(utc.getHours() * 60 + utc.getMinutes())
		shape.date = utc.getFullYear().toString() + '-' +
			(utc.getMonth() + 1 < 10 ? '0' : '') + (utc.getMonth() + 1).toString() + '-' +
			(utc.getDate() < 10 ? '0' : '') + utc.getDate().toString()
		return shape
	}

	if (dom != '?' && dom != '*') return shape
	shape.mode = 'cycle'
	shape.hm = utcMinutesToLocalHm(h * 60 + m)
	shape.kind = kindOfUtcDayField(dow, parseHm(shape.hm))
	return shape
}

/**
 * UTC Quartz 星期字段 → 周期种类。
 * 与 utcDayFieldOf 互逆（同一个本地时刻下两者一一对应），先把 UTC 星期换算回
 * 本地星期集合再判形态；换算结果不是任何已知形态时返回空串，由调用方回落原文案。
 */
export function kindOfUtcDayField(dow: string, localMinutes: number): string {
	if (dow == '*' || dow == '?') return 'daily'
	const items: string[] = dow.split(',')
	for (let i = 0; i < items.length; i++) {
		const q: number = parseInt(items[i])
		if (isNaN(q) || q < 1 || q > 7) return ''
	}
	const local: number[] = localDaysOfQuartzField(dow, localMinutes)
	if (local.length == 7) return 'daily'
	const names: string[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
	if (local.length == 1) return names[local[0]]
	const hasSun: boolean = local.indexOf(0) >= 0
	const hasSat: boolean = local.indexOf(6) >= 0
	if (local.length == 5 && !hasSun && !hasSat) return 'workday'
	if (local.length == 2 && hasSun && hasSat) return 'weekend'
	return ''
}
