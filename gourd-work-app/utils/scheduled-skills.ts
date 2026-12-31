/** 定时任务技能前缀的拆分与重建。
 *
 * 技能选集只认设备真实清单：/tmp、/usr/bin 等普通斜杠文本必须留在正文。
 * 空白按 JavaScript Unicode \s 处理，覆盖 LF、CRLF、Tab、NBSP 与全角空格。
 */
export type ScheduledSkillSplit = { ids: string[], text: string }

export function splitScheduledSkillPrefix(raw: string, available: string[]): ScheduledSkillSplit {
	const source: string = raw.trim()
	const ids: string[] = []
	let offset: number = 0
	while (offset < source.length && source.charAt(offset) === '/') {
		const match: RegExpExecArray | null = /^\/([A-Za-z0-9._-]+)(?=\s|$)/.exec(source.substring(offset))
		if (match == null || available.indexOf(match[1]) < 0 || ids.indexOf(match[1]) >= 0) break
		ids.push(match[1])
		offset += match[0].length
		const separator: RegExpExecArray | null = /^\s+/.exec(source.substring(offset))
		if (separator == null) break
		offset += separator[0].length
	}
	return { ids, text: source.substring(offset) }
}

/** 选集是正文前缀的唯一真源。清单晚到后用户可能勾了正文中已有的技能，
 * 先剥离与当前选集相同的行首前缀再统一重建，提交不会重复注入。 */
export function composeScheduledSkillPrompt(text: string, ids: string[]): string {
	let body: string = text.trim()
	for (let i = 0; i < ids.length; i++) {
		const escaped: string = ids[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		body = body.replace(new RegExp('^(?:/' + escaped + '(?=\\s|$)\\s*)+'), '')
	}
	let prefix: string = ''
	ids.forEach((id: string): void => { prefix += '/' + id + ' ' })
	return prefix + body
}

