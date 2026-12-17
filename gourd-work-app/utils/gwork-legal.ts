/**
 * 协议正文读取（gourd-work-admin 匿名接口）。
 *
 * 两个接口都不需要登录态：登录页的协议链接在用户还没账号时就要能点开，
 * 因此必须走 gwork-request 的匿名白名单（见 GWORK_ANONYMOUS_PATHS）。
 * 判定口径与登录 / 滑块同一 fail-closed：只有显式 success:true 才算拿到正文，
 * HTTP 200 的错误 JSON 一律按失败处理，绝不把错误体当协议渲染。
 */
import { i18n } from '@/locale/i18n.ts'
import { gworkRequest, ensureGworkHost, sessionHeader } from '@/utils/gwork-request.ts'
import { fieldString } from '@/utils/tools.ts'
import { legalPath } from '@/utils/legal.ts'
import type { ApiBody } from '@/utils/request.ts'

/** 取一份协议正文（doc = 'agreement' | 'privacy'，其它值按用户服务协议） */
export async function gworkLegalDocument(doc: string): Promise<string> {
	await ensureGworkHost()
	const res = await gworkRequest.get<ApiBody>(legalPath(doc), null, {
		anon: true,
		toast: false,
		header: sessionHeader()
	})
	const body = res.data as ApiBody
	if (body.success !== true) {
		const msg = fieldString(body, 'message')
		throw new Error(msg.length > 0 ? msg : i18n.global.t('legal.loadFailed'))
	}
	return fieldString(body, 'data')
}
