/**
 * 用户服务协议 / 隐私政策：文档种类、后台路径与正文形态判定（纯函数、零依赖）。
 *
 * 后台（gourd-work-admin）把两份协议存成 legal.user_agreement / legal.privacy_policy，
 * 匿名接口 GET /api/user-agreement、GET /api/privacy-policy 原样回 {success,message,data}，
 * data 可能是 Markdown、HTML 或一个完整 URL —— 与后台 Web 端 features/legal 的三态口径一致。
 * 移动端按形态分派：Markdown 走 app-md-text；HTML / 外链交给系统 web-view 预览页
 * （vapor rich-text 不支持脚本 / iframe / SVG，整页 HTML 只能由系统内核承载）。
 *
 * 纯函数、零依赖（uni/vue 都不碰）：build/verify-legal.cjs 可 node 直跑。
 */

/** 文档种类（页面参数 doc 的取值） */
export const LEGAL_DOC_AGREEMENT: string = 'agreement'
export const LEGAL_DOC_PRIVACY: string = 'privacy'

/** 正文形态 */
export const LEGAL_KIND_EMPTY: string = 'empty'
export const LEGAL_KIND_URL: string = 'url'
export const LEGAL_KIND_HTML: string = 'html'
export const LEGAL_KIND_MARKDOWN: string = 'markdown'

/** 页面标题词条（按文档种类） */
const LEGAL_TITLE_KEYS: Record<string, string> = {
	agreement: 'legal.agreementTitle',
	privacy: 'legal.privacyTitle'
}

/** 页面参数 → 文档种类：只认显式 privacy，其余（缺参 / 乱参）一律按用户服务协议，
 *  绝不因参数异常落到不存在的文档上（fail-safe 到有内容的那一份）。 */
export function legalDocOf(raw: string): string {
	return raw === LEGAL_DOC_PRIVACY ? LEGAL_DOC_PRIVACY : LEGAL_DOC_AGREEMENT
}

/** 文档种类 → 后台匿名接口路径 */
export function legalPath(doc: string): string {
	return legalDocOf(doc) === LEGAL_DOC_PRIVACY ? '/api/privacy-policy' : '/api/user-agreement'
}

/** 文档种类 → 标题词条键 */
export function legalTitleKey(doc: string): string {
	return legalDocOf(doc) === LEGAL_DOC_PRIVACY ? LEGAL_TITLE_KEYS['privacy'] : LEGAL_TITLE_KEYS['agreement']
}

/** 是否完整 HTTP(S) 链接（后台允许把协议配成外链） */
export function isHttpUrl(value: string): boolean {
	const v = value.trim()
	return v.startsWith('http://') || v.startsWith('https://')
}

/** 是否 HTML 正文。判据与后台 Web 端 lib/content-format.ts 的 isLikelyHtml 逐字同口径，
 *  两端对同一份配置必须给出同一种渲染形态（否则用户看到「后台能看、手机看不了」）。 */
export function isLikelyHtml(value: string): boolean {
	return /<!doctype html|<html[\s>]|<head[\s>]|<body[\s>]|<style[\s>]|<script[\s>]|<\/?[a-z][\s\S]*>/i.test(value)
}

/** 正文形态判定：空 → 外链 → HTML → Markdown（顺序不可调换，外链本身也含标签形态） */
export function legalContentKind(raw: string): string {
	const v = raw.trim()
	if (v.length === 0) return LEGAL_KIND_EMPTY
	if (isHttpUrl(v)) return LEGAL_KIND_URL
	if (isLikelyHtml(v)) return LEGAL_KIND_HTML
	return LEGAL_KIND_MARKDOWN
}
