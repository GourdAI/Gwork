/**
 * HTML 预览判定与载荷传递（借鉴 loopra 的消息内 HTML 直渲能力）。
 *
 * 背景：vapor 蒸汽模式的 native rich-text 不支持 SVG/iframe/脚本，AI 输出的
 * HTML 动画在消息里只能看到源码文本。方案（2026-11-27 用户拍板）：
 * - PC 端在消息内 sandbox iframe 直渲（app-message.js toggleHtmlPreview）；
 * - 移动端用系统 web-view 承载独立预览页（pages/html-preview/index.uvue），
 *   消息内 HTML 代码块与产物列表的 .html 文件给出「预览」入口。
 *
 * 本模块是两端共用的纯函数：
 * - isHtmlPreviewable：判定一段代码是否值得给预览入口（显式 ```html 围栏，
 *   或内容以 <!DOCTYPE html / <html 开头——无语言标注的整页 HTML 也认）；
 * - HTML_PREVIEW_KEY：预览页载荷的 uni storage 键。载荷可达几百 KB（整页
 *   HTML+SVG+脚本），远超 URL 参数安全长度，故走 storage 一次性交接：
 *   写入 → navigateTo → 预览页 onLoad 读取。预览页不删键（重进/旋转重读），
 *   下一次预览覆盖写。
 *
 * 纯函数、零依赖（uni/vue 都不碰）：verify 脚本 strip TS 后可 node 直跑。
 * UTS 纪律：无解构、命名类型、可空先判空。
 */

/** 预览页载荷 storage 键（写入方与读取方共用，禁止散落字面量） */
export const HTML_PREVIEW_KEY: string = 'gwork_html_preview_payload'

/** 预览页载荷结构：html = 完整源码；title = 入口名（文件名或代码块标题） */
export type HtmlPreviewPayload = { html: string; title: string }

/** 代码文本是否是可预览的整页 HTML。
 *  lang：围栏语言标注（小写比较，可空串）；code：剥壳后的纯代码文本。
 *  口径与 PC addCodeBlockButtons 的 isHtml 判定一致：
 *  显式 html/htm/xhtml，或内容以 <!doctype html / <html 开头。
 *  片段（如单个 <svg>）不经此入口——PC 消息内已直渲 SVG；移动端片段
 *  预览走整页包装由调用方决定，这里只认「整页」语义，避免误报。 */
export function isHtmlPreviewable(lang: string, code: string): boolean {
	const trimmed = code.trim()
	if (trimmed.length === 0) return false
	const l = lang.toLowerCase()
	if (l === 'html' || l === 'htm' || l === 'xhtml') return true
	const head = trimmed.substring(0, 200).toLowerCase()
	if (head.indexOf('<!doctype html') === 0) return true
	if (head.indexOf('<html') === 0) return true
	return false
}

/** 围栏块 HTML 壳 → 语言标注（'<pre><code class="language-html">' → 'html'；
 *  无标注返回空串）。解析器 mdCodeBlockHtml 恒产出该形态，indexOf 足够。 */
export function mdCodeLang(html: string): string {
	const marker = 'class="language-'
	const at = html.indexOf(marker)
	if (at < 0) return ''
	const start = at + marker.length
	const end = html.indexOf('"', start)
	if (end < 0) return ''
	return html.substring(start, end)
}

/** 文件扩展名是否 HTML 页面（产物列表入口判定；不含前导点，小写比较） */
export function isHtmlFileExt(ext: string): boolean {
	const e = ext.toLowerCase()
	return e === 'html' || e === 'htm' || e === 'xhtml'
}
