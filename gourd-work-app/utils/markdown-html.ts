/**
 * AI 正文 markdown → rich-text HTML 的展示层样式管道（对齐 PC .md-content 的字号阶梯）。
 *
 * 为什么需要它：markdown 解析器（utils/markdown-parse.uts，自研纯 UTS 全平台实现）
 * 产出的是**无样式语义 HTML**（h2/strong/code/ul…），rich-text 不认识工程里的
 * CSS class，必须把样式以内联 style 注入标签。本模块只做「标签 → 内联样式」的
 * 纯文本变换，不解析 markdown 语法（语法解析在 markdown-parse.uts 里）。
 *
 * 设计口径（与桌面 md-content 一致）：
 * - 正文 14px/24px；标题 h1 20 → h6 14 加粗；围栏代码块主题底色等宽（几何在
 *   app-md-text 原生容器）、行内 code 零底色只留等宽字色（native inline span
 *   渲染不出圆角/内距，自造底色块曾是用户三轮报障来源，2026-11-27 拍板去掉）；
 * - UCSS 安全：不用 margin/padding/border 简写（原生端静默失效），块间距由
 *   app-md-text 的分段容器单边 margin-bottom 承担。
 * - 引用块左侧竖线（几何在 app-md-text 原生容器）；表格只保留内距/加粗/对齐；
 *   【正文 HTML 零底色零边框色】native rich-text 对内联色值解析不可靠，暗色下
 *   会落成黑块（pre 底色、行内 code 灰胶囊、表头底色、单元格边框、分隔线先后
 *   都是同一类真因，2026-11-27~28 连续四轮报障）——几何与色块一律交给原生 view；
 * - 链接品牌蓝；图片 max-width 防溢出。
 *
 * 纯函数、零依赖（uni/vue 都不碰）：verify-mobile-fixes.cjs 直接抽出来在 node 里跑断言。
 * 全平台（Android/iOS/鸿蒙/Web）由 app-md-text 组件调用，无原生依赖。
 */

/* ---------------- 块级载体分类（2026-11-27 用户报障「代码块无圆角、行距连在一起」） ----------------
 * native rich-text（vapor C 实现）对 pre/blockquote 只认 color/background-color 等少数属性，
 * border-radius / padding / border-left 一律静默丢弃 → 直角贴字、引用无竖线。
 * 圆角/内边距/竖线必须落在原生 view 容器上（app-md-text 按 kind 分派），
 * rich-text 只负责容器内部的文字排版。以下三个纯函数供组件与 verify 脚本共用。 */

/** 块级载体分类：'code' = 围栏代码块；'quote' = 引用块；'hr' = 分隔线；'rich' = 其余走 rich-text
 *  【codereview 缺陷 B · 2026-11-28】分隔线此前留在 rich-text 里并把 border-top-width 置 0
 *  （rich-text HTML 禁止携带边框色）——结果「什么都不画」，正文里的 --- 彻底消失。
 *  现在独立成 'hr' 块，由 app-md-text 用原生 view 画 1px 线（色走 var(--color-border)，
 *  PC .md-content hr = border-top:1px solid var(--border-color); margin:14px 0）。 */
export function mdBlockKind(html: string): string {
	if (html.indexOf('<pre>') === 0) return 'code'
	if (html.indexOf('<blockquote>') === 0) return 'quote'
	if (html === '<hr/>') return 'hr'
	if (html.indexOf('<table>') === 0) return 'table'
	return 'rich'
}

/* ---------------- 表格投影（2026-12-02 用户报障「表格无法左右滑动查看内容」） ----------------
 * 真因：表格整块走 native rich-text，气泡宽度 = 屏宽，列数一多每格被压成竖排折行
 * （截图中「问题/修复」两列的右侧列被裁掉），UCSS 没有 overflow:scroll，根本滑不动。
 * 对策：mdBlockKind 把 <table> 独立成 'table' 块，由 app-md-text 用【横向 scroll-view】
 * 承载（唯一可靠的滚动容器），表体用原生 view/text 逐行逐格渲染（几何：表头底色/
 * 单元格边框/内距——与围栏/引用同一条「几何落原生 view」路径）。
 * 这里只做「表格 HTML → 行列结构」的纯字符串投影；单元格内部仍是语义 HTML，
 * 由 prepareMdHtml 注样式后进 rich-text（只排版单元格内文字）。 */

/** 单元格：cellHtml = 内部语义 HTML（渲染时过 prepareMdHtml）；align = 解析器给的 text-align */
export type MdTableCell = { html: string; align: string }
/** 行：header=true 为表头行 */
export type MdTableRow = { header: boolean; cells: MdTableCell[] }

/** 从 <th style="text-align:right;"> 开标签里取 align 值（无则空串） */
function mdCellAlign(openTag: string): string {
	const marker = 'text-align:'
	const i = openTag.indexOf(marker)
	if (i < 0) return ''
	const rest = openTag.substring(i + marker.length)
	const end = rest.indexOf(';')
	return (end < 0 ? rest : rest.substring(0, end)).trim()
}

/** 表格 HTML → 行列投影（纯函数，组件与 verify 脚本共用）。
 *  解析器 mdTableHtml 产出 <table><thead><tr><th>…</th></tr></thead><tbody><tr><td>…</td></tr>…</tbody></table>，
 *  单元格内容经 mdInline 已是行内语义 HTML（strong/span/a/br 等，不含块级标签）。
 *  流式未闭合尾块：解析器恒产出闭合壳（与围栏同口径），无需处理半截标签。 */
export function mdTableRows(html: string): MdTableRow[] {
	const rows: MdTableRow[] = []
	const headerUntil = html.indexOf('</thead>')
	// 按 <tr 切行：每行内部再切 th/td（解析器恒产出配对标签，不需处理半截）
	let cursor = 0
	while (cursor < html.length) {
		const tr = findMdOpenTag(html, 'tr', cursor)
		if (tr < 0) break
		const trClose = html.indexOf('</tr>', tr)
		if (trClose < 0) break
		const rowHtml = html.substring(tr, trClose)
		const row: MdTableRow = { header: tr < headerUntil, cells: [] as MdTableCell[] } as MdTableRow
		let cellCursor = 0
		while (cellCursor < rowHtml.length) {
			const th = findMdOpenTag(rowHtml, 'th', cellCursor)
			const td = findMdOpenTag(rowHtml, 'td', cellCursor)
			const start = th < 0 ? td : (td < 0 ? th : Math.min(th, td))
			if (start < 0) break
			const open = rowHtml.indexOf('>', start)
			if (open < 0) break
			const closeTag = start === th ? '</th>' : '</td>'
			const close = rowHtml.indexOf(closeTag, open + 1)
			if (close < 0) break
			row.cells.push({ html: rowHtml.substring(open + 1, close), align: mdCellAlign(rowHtml.substring(start, open + 1)) } as MdTableCell)
			cellCursor = close + closeTag.length
		}
		if (row.cells.length > 0) rows.push(row)
		cursor = trClose + '</tr>'.length
	}
	return rows
}

/** 行主序 → 列主序投影（按列聚合）。
 *  【2026-12-06 撤销列主序渲染】此前模板按「列容器」渲染、格靠 stretch 对齐，真机像素取证
 *  证明它破坏了行高一致（同行各格顶边错位）。现在列主序只作为【按列统计】的纯函数供
 *  mdTableWidths 使用，不再参与渲染。
 *  不规则行（某行列数偏多）超出首行列数的格子丢弃，与解析器按表头列数截齐的口径一致。 */
export function mdTableCols(rows: MdTableRow[]): MdTableCell[][] {
	const head: MdTableCell[] = rows.length > 0 ? rows[0].cells : ([] as MdTableCell[])
	const n: number = head.length
	const cols: MdTableCell[][] = []
	for (let c = 0; c < n; c++) cols.push([] as MdTableCell[])
	for (let r = 0; r < rows.length; r++) {
		const cells: MdTableCell[] = rows[r].cells
		for (let c = 0; c < n && c < cells.length; c++) cols[c].push(cells[c])
	}
	return cols
}

/** 【2026-12-06 真机像素取证 · 撤销列主序】首版列主序（每列一个 column 容器、格靠 stretch
 *  对齐）确实解决了「列宽不齐」，但真机截图证明它引入了更严重的缺陷：**同一逻辑行的各格
 *  顶边不在一条线上**——每列独立纵向堆叠，行高由该列内容决定，列 0 首行文字带在 y=252-262
 *  而列 1/列 2 在 y=240-251，后续行全部错位，横线也画不齐。
 *  原生没有 table 布局，正确的取舍是【行主序渲染 + 列宽由纯函数算死】：
 *  - 行主序（每行一个 row 容器，align-items:stretch）→ 同行各格等高，基线天然在一条线上；
 *  - 列宽一致不再依赖 stretch，而由 mdTableWidths 给每格显式 width（px）保证；
 *  - 溢出由横向 scroll-view 承载（sum(列宽) > 视窗即横滑）。
 *  mdTableCols 保留为「按列聚合」的唯一实现，供 mdTableWidths 统计各列内容宽度。 */

/** 单元格内容的显示宽度单位（中日韩/全角计 2，其余计 1；标签与实体不计入语义宽度）。
 *  纯字符串扫描，不依赖 DOM/测量 API（UCSS 无可靠文本测量）。 */
function mdTextUnits(cellHtml: string): number {
	let units = 0
	let inTag = false
	for (let i = 0; i < cellHtml.length; i++) {
		const c = cellHtml.charAt(i)
		if (c === '<') { inTag = true; continue }
		if (c === '>') { inTag = false; continue }
		if (inTag) continue
		units += c.charCodeAt(0) > 255 ? 2 : 1
	}
	return units
}

/** 列宽下限（px）：再窄格内就只剩一两个字，读不成了 */
const MD_COL_MIN = 56
/** 列宽上限（px）：一句话格不得把整表拉成千像素（PC max-width:240px 同口径） */
const MD_COL_MAX = 240

/* 【codereview 缺陷 ① · 2026-12-12】列宽/表体宽必须把【边框】算进去，否则表体实际占位
 * 恒大于给定宽度 → 撑满分支下右边缘被裁（用户报障「内容没显示全」的残留真因）。
 * 口径：单元格显式 box-sizing:border-box（见 app-md-text __tcell），内联 width 已含
 * 左右内距 12+12 与右边框 1px；表体同样 border-box，其左边框 1px 另计。
 * 这两个常量与 app-md-text 的 class 逐字对应，改一处必须同改另一处（verify 有锁）。 */
/** 单元格左右内距之和（__tcell padding-left/right 12px ×2） */
const MD_CELL_PAD = 24
/** 单元格右边框宽（__tcell border-right-width 1px） */
const MD_CELL_BORDER = 1
/** 表体左边框宽（__table border-left-width 1px） */
const MD_BODY_BORDER = 1

/** 各列的自然宽度（按最宽格估算，13px 字号 ≈ 7px/单位 + 单元格左右内距 + 右边框），
 *  夹在 [MD_COL_MIN, MD_COL_MAX]。纯函数，不随视窗变化。 */
function mdTableNatural(rows: MdTableRow[]): number[] {
	const cols: MdTableCell[][] = mdTableCols(rows)
	const out: number[] = []
	for (let c = 0; c < cols.length; c++) {
		let units = 0
		const col: MdTableCell[] = cols[c]
		for (let r = 0; r < col.length; r++) {
			const u = mdTextUnits(col[r].html)
			if (u > units) units = u
		}
		let px = units * 7 + MD_CELL_PAD + MD_CELL_BORDER
		if (px < MD_COL_MIN) px = MD_COL_MIN
		if (px > MD_COL_MAX) px = MD_COL_MAX
		out.push(px)
	}
	return out
}

/** 各列最终宽度（px）：自然宽度按【可用宽度 avail】做一次等比伸缩。
 *  【2026-12-11 用户报障「表格内容没显示全 + 滑动时整体都在滑动」· 真因】
 *  旧实现恒用自然宽度且表体写死 width:100%：
 *  ① 两列各 240px 就已超出手机气泡宽（≈320px），右侧列被屏幕裁掉且看不到；
 *  ② 横向 scroll-view 的子节点宽度恰等于视窗宽 → 可滚动范围为 0，表格根本滑不动，
 *     横滑手势只能被外层列表/全屏右滑手势接走（整体滑动 + 侧栏被划出）。
 *  现在：总宽 > avail 时按比例压缩（不低于下限，格内已 word-break 折行），
 *  压完仍超宽（列多）才溢出给横向滚动；总宽 < avail 时按比例撑满气泡（贴近 PC
 *  table width:100% 的观感）。avail<=0 表示未知视窗，退回自然宽度。
 *
 *  【codereview 缺陷 ① · 2026-12-12】两处口径修正（都是「表体实际占位 > 给定宽度 →
 *  右边缘被裁」的残留真因）：
 *  ① 列宽预算必须先扣掉表体左边框 MD_BODY_BORDER（它不在任何列宽里）；
 *  ② 逐列取整会让 列宽之和 偏离预算（round 可超出、floor 会留白）——压缩分支用
 *     floor + 余量补回（sum 精确等于预算，绝不溢出被裁），撑满分支同样把余量补回
 *     （不留右侧白条）。压缩时若任何一列触发 56px 下限，则放弃补余量：此时表格
 *     必然超出视窗，交给横向滚动而不是把格压成竖排。 */
function mdTableFinalPx(rows: MdTableRow[], avail: number): number[] {
	const natural: number[] = mdTableNatural(rows)
	const n: number = natural.length
	if (n === 0 || avail <= 0) return natural
	// 表体左边框不在任何列宽里：列宽预算先扣掉它，否则撑满时表体占位恒超视窗 1px
	const budget: number = avail - MD_BODY_BORDER
	let total = 0
	for (let i = 0; i < n; i++) total += natural[i]
	const out: number[] = []
	if (total > budget) {
		// 压到下限也放不下（列太多）：整表溢出给横向滚动，保持自然宽度
		if (budget < n * MD_COL_MIN) return natural
		const ratio: number = budget / total
		let clamped: boolean = false
		let sum: number = 0
		for (let i = 0; i < n; i++) {
			let px: number = Math.floor(natural[i] * ratio)
			if (px < MD_COL_MIN) { px = MD_COL_MIN; clamped = true }
			out.push(px)
			sum += px
		}
		// 未触发下限时把 floor 留出的余量（< n px）补回最靠左的列：列宽之和精确等于
		// 预算 —— 既不超出被裁，也不留右侧白条
		if (!clamped) {
			let left: number = budget - sum
			for (let i = 0; i < n && left > 0; i++) {
				if (out[i] < natural[i]) { out[i] += 1; left -= 1 }
			}
		}
		return out
	}
	if (total < budget) {
		const extra: number = budget - total
		let sum: number = 0
		for (let i = 0; i < n; i++) {
			const px: number = natural[i] + Math.floor(extra * natural[i] / total)
			out.push(px)
			sum += px
		}
		// 同上：把按比例分配留出的余量补回，铺满气泡（对齐 PC table width:100%）
		let left: number = budget - sum
		for (let i = 0; i < n && left > 0; i++) { out[i] += 1; left -= 1 }
		return out
	}
	return natural
}

/** 表格每列的固定宽度样式片段（行主序渲染的列宽唯一来源）。
 *  列宽算死给到每一格（跨行必然等宽），flex-shrink:0 保证总宽超出时溢出给横向
 *  scroll-view 滚动而不是把格压成竖排。纯函数：同一份 rows + avail 恒产出同一份
 *  宽度，模板每帧重渲染无抖动。 */
export function mdTableWidths(rows: MdTableRow[], avail: number = 0): string[] {
	const px: number[] = mdTableFinalPx(rows, avail)
	const out: string[] = []
	for (let c = 0; c < px.length; c++) {
		out.push('width:' + px[c].toString() + 'px;flex-shrink:0;')
	}
	return out
}

/** 表体显式宽度（= 各列最终宽度之和 + 表体左边框）。
 *  【关键】横向 scroll-view 必须拿到一个【大于视窗】的子节点才有可滚动范围：
 *  表体写死 width:100% 时子宽恒等于视窗宽 → scrollWidth == clientWidth → 永远滑不动，
 *  右侧列被永久裁掉（用户报障「内容没显示全」的真因）。表体宽度必须与列宽同源算出。
 *  【codereview 缺陷 ①】表体是 border-box（见 app-md-text __table），其 1px 左边框
 *  落在内联 width 之内：这里必须把它加回，否则列宽之和会溢出表体 1px（末列右边缘
 *  被裁 1px，撑满分支下恰好是「贴边被切」的观感）。 */
export function mdTableBodyWidth(rows: MdTableRow[], avail: number = 0): string {
	const px: number[] = mdTableFinalPx(rows, avail)
	let total = MD_BODY_BORDER
	for (let i = 0; i < px.length; i++) total += px[i]
	return 'width:' + total.toString() + 'px;flex-shrink:0;'
}

/** 单元格是否「无任何标签的纯文本」（模板据此分流原生 text，避免整格起 rich-text）。
 *  判定口径：单元格 HTML 里不含 '<'（解析器已把字面 < 转义成 &lt;，故不会有裸尖括号）。
 *  【2026-12-05 用户报障「运行态结束后表格没有内容、只剩线条」】表格单元格原先
 *  一律走 rich-text：一屏多格 = 多个 rich-text 实例，而 rich-text 的 mode 默认是
 *  "web"（web-view 渲染），正文里其余三处 rich-text 都显式写了 mode="native"，
 *  唯独表格格漏了——单元格内容渲染不出来，只剩原生 view 画的 1px 边框线。
 *  对策两层：① 模板给表格 rich-text 补 mode="native"；② 纯文本格直接用原生
 *  <text>（零 rich-text 实例），既省掉每格一个富文本节点，也彻底避开 web 模式。
 *  【codereview 缺陷 ④】空单元格（解析器恒产出闭合壳，流式未闭合行/缺列补齐都会
 *  产出空 td）必须判为【非】纯文本：空串走 <text></text> 会渲染一个零内容占位节点，
 *  在 column 容器里仍参与 stretch，且与 rich 路径的判定口径不一致。空内容一律
 *  走 rich-text 分支（nodes 为空串，引擎渲染为空，不产生占位节点）。
 *  本函数是纯字符串判定，供组件与 verify 脚本共用。 */
export function mdCellPlain(cellHtml: string): boolean {
	return cellHtml.length > 0 && cellHtml.indexOf('<') < 0
}

/** 纯文本单元格 → 展示文本（HTML 实体还原；判定为纯文本时无标签可剥）。
 *  与 mdCodeInner 共用同一套实体还原口径（&amp; 必须最后还原）。 */
export function mdCellText(cellHtml: string): string {
	return mdUnescape(cellHtml)
}

/** HTML 实体还原（markdown-parse mdEscape 的逆变换；&amp; 必须最后还原，
 *  否则 &amp;lt; 会被二次解码成 < ——代码字面量保真） */
function mdUnescape(text: string): string {
	return text.split('&lt;').join('<').split('&gt;').join('>')
		.split('&quot;').join('"').split('&amp;').join('&')
}

/** 围栏块 → 纯代码文本（剥 pre/code 壳 + 实体还原）。
 *  解析器 mdCodeBlockHtml 恒产出闭合壳（流式未闭栏也闭合），indexOf 足够，无需正则。 */
export function mdCodeInner(html: string): string {
	const open = html.indexOf('<code')
	if (open < 0) return ''
	const gt = html.indexOf('>', open)
	if (gt < 0) return ''
	const close = html.indexOf('</code>', gt + 1)
	const body = close < 0 ? html.substring(gt + 1) : html.substring(gt + 1, close)
	return mdUnescape(body)
}

/** 引用块 → 内部语义 HTML（剥最外层 blockquote 壳；嵌套引用保留，
 *  内部仍走 prepareMdHtml 管道，竖线由外层原生容器承担） */
export function mdQuoteInner(html: string): string {
	const open = '<blockquote>'
	const close = '</blockquote>'
	if (html.indexOf(open) !== 0) return html
	let inner = html.substring(open.length)
	if (inner.length >= close.length && inner.lastIndexOf(close) === inner.length - close.length) {
		inner = inner.substring(0, inner.length - close.length)
	}
	return inner
}

/** 混合块拆分：把「列表项内围栏」等 rich+code 混排 HTML 按 <pre> 边界拆成子段。
 *  code 子段 = 剥壳后的纯代码文本（进原生容器，圆角/底色/内边距由容器承担）；
 *  rich 子段 = 其余语义 HTML（渲染时再过 prepareMdHtml）。
 *  纯函数、与组件/verify 共用；未闭合 pre（流式尾块）延伸到串尾。
 *
 *  【codereview 修复 · 2026-11-27 嵌套围栏丢项】旧实现从 pre 起点线性切分，
 *  rich 子段里悬着未闭合的 <ul><li>（嵌套列表项内围栏）→ rich-text 遇不成对
 *  标签渲染异常/丢内容。现在扫描维护容器栈（ul/ol/li/blockquote）：切出 code
 *  子段前先把悬空容器闭合补进前一个 rich 子段，code 之后按同一缩进重开容器
 *  补进后一个 rich 子段——每个 rich 子段都是自平衡 HTML，code 子段在视觉上
 *  保持原列表缩进（ul/ol/li 的 padding 由 prepareMdHtml 注入）。
 *  解析器只产出无属性容器开标签（<ul>/<ol start="N">/<li>/<blockquote>），
 *  自闭合标签（<br/>、<img …/>）不入栈。 */
export type MdPart = { kind: string; html: string; inner: string }

/** 混合块容器栈的入栈判定：仅列表/引用容器（pre 由拆分主循环处理） */
function isMdContainerTag(tag: string): boolean {
	return tag === 'ul' || tag === 'ol' || tag === 'li' || tag === 'blockquote'
}

/** 容器开/闭事件（位置 + 标签整串；pos<0 = 无事件）。命名类型保证 UTS 模板推导
 *  与 verify 脚本 strip TS 的可剥性（混合元组在两端都难处理）。 */
export type MdContainerEvent = { pos: number; closed: boolean; tag: string }

/** 行内 code 配对结果（close<0 = 未闭合；limit = 未闭合时内容截断终点） */
export type MdCodeMatch = { close: number; limit: number }

/** 从 from 起找下一个容器开/闭事件；无事件 pos=-1。开标签须完整（含 '>'）。 */
function nextMdContainerEvent(source: string, from: number): MdContainerEvent {
	let best = -1
	let bestTag = ''
	let bestClose = false
	const tags: string[] = ['ul', 'ol', 'li', 'blockquote']
	for (let ti = 0; ti < tags.length; ti++) {
		const tag = tags[ti]
		const open = findMdOpenTag(source, tag, from)
		if (open >= 0 && (best < 0 || open < best)) {
			const gt = source.indexOf('>', open)
			if (gt >= 0) { best = open; bestTag = source.slice(open, gt + 1); bestClose = false }
		}
		const closeIdx = source.indexOf('</' + tag + '>', from)
		if (closeIdx >= 0 && (best < 0 || closeIdx < best)) {
			best = closeIdx; bestTag = '</' + tag + '>'; bestClose = true
		}
	}
	return { pos: best, closed: bestClose, tag: bestTag } as MdContainerEvent
}

export function splitRichCode(source: string): MdPart[] {
	const out: MdPart[] = []
	let cursor = 0
	let richStart = 0
	// 容器栈：悬空开标签整串（重开时原样保留 <ol start="N"> 等属性）
	const stack: string[] = []
	// 上一个 code 之后待重开的容器前缀（并入下一个 rich 子段头部）
	let pendingReopen = ''
	while (cursor < source.length) {
		const start = findMdOpenTag(source, 'pre', cursor)
		if (start < 0) break
		// 先把 [cursor, start) 之间的容器开/闭事件过一遍栈（cursor 单调推进，
		// 每个区间只扫一次；richStart 可能早于 cursor——重开前缀已单独记账）
		let scan = cursor
		while (scan < start) {
			const ev: MdContainerEvent = nextMdContainerEvent(source, scan)
			if (ev.pos < 0 || ev.pos >= start) break
			if (ev.closed) {
				if (stack.length > 0) stack.pop()
			} else if (ev.tag.indexOf('/>') < 0) {
				stack.push(ev.tag)
			}
			scan = ev.pos + ev.tag.length
		}
		// rich 子段：重开前缀 + 本体 + 悬空容器的补闭合（自平衡）
		let richHtml = pendingReopen + source.slice(richStart, start)
		pendingReopen = ''
		for (let i = stack.length - 1; i >= 0; i--) {
			richHtml += '</' + mdTagNameOf(stack[i]) + '>'
		}
		if (richHtml.length > 0) out.push({ kind: 'rich', html: richHtml, inner: '' })
		// code 子段
		const close = source.indexOf('</pre>', start)
		const end = close < 0 ? source.length : close + '</pre>'.length
		const shell = source.slice(start, end)
		out.push({ kind: 'code', html: shell, inner: mdCodeInner(shell) })
		// code 之后按原栈重开容器（保持列表缩进），前缀并入下一个 rich 子段
		for (let i = 0; i < stack.length; i++) pendingReopen += stack[i]
		richStart = end
		cursor = end
	}
	// 尾段 rich（重开前缀 + 剩余本体；源里自带的闭合原样保留）。
	// 流式未闭栏延伸到串尾时，重开前缀是「只有开标签没有内容」的空壳——
	// 渲染成空列表项（幽灵 bullet），必须丢弃（尾段本体为空即整段不出）。
	const tailBody = source.slice(richStart)
	const tail = tailBody.length > 0 ? pendingReopen + tailBody : ''
	if (tail.length > 0) out.push({ kind: 'rich', html: tail, inner: '' })
	if (out.length === 0) out.push({ kind: 'rich', html: source, inner: '' })
	return out
}

/** 开标签整串 → 标签名（'<ol start="3">' → 'ol'） */
function mdTagNameOf(openTag: string): string {
	let i = 1
	let name = ''
	while (i < openTag.length) {
		const c = openTag.charAt(i)
		if (c === ' ' || c === '>' || c === '\t' || c === '/') break
		name += c
		i++
	}
	return name
}

/** 找到 tag 的下一个开标签起点（跳过 </tag 与 <tagxxx 这类前缀撞名） */
export function findMdOpenTag(source: string, tag: string, fromIndex: number): number {
	const needle = '<' + tag
	let cursor = fromIndex
	while (cursor < source.length) {
		const index = source.indexOf(needle, cursor)
		if (index < 0) return -1
		const nextIndex = index + needle.length
		const next = nextIndex < source.length ? source.charAt(nextIndex) : ''
		if (next === '>' || next === ' ' || next === '\t' || next === '\r' || next === '\n' || next === '/') return index
		cursor = nextIndex
	}
	return -1
}

/** 给开标签追加内联样式；已有 style 属性则接在其值尾部 */
function appendMdTagStyle(openTag: string, style: string): string {
	const marker = 'style="'
	const styleIndex = openTag.indexOf(marker)
	if (styleIndex >= 0) {
		const valueStart = styleIndex + marker.length
		const valueEnd = openTag.indexOf('"', valueStart)
		if (valueEnd >= valueStart) {
			const separator = valueEnd > valueStart && openTag.charAt(valueEnd - 1) !== ';' ? ';' : ''
			return openTag.slice(0, valueEnd) + separator + style + openTag.slice(valueEnd)
		}
	}
	// 自闭合标签（<hr/>、<img …/>）：属性必须插在「/」之前，否则产出 <hr/ style="…">
	// 这种畸形标签——native rich-text 解析器对它的行为不可控（可能整块降级）。
	const closeIndex = openTag.lastIndexOf('>')
	if (closeIndex < 0) return openTag
	let insertAt = closeIndex
	if (insertAt > 0 && openTag.charAt(insertAt - 1) === '/') insertAt -= 1
	if (insertAt > 0 && (openTag.charAt(insertAt - 1) === ' ' || openTag.charAt(insertAt - 1) === '\t')) {
		return openTag.slice(0, insertAt) + 'style="' + style + '"' + openTag.slice(insertAt)
	}
	return openTag.slice(0, insertAt) + ' style="' + style + '"' + openTag.slice(insertAt)
}

/** 把 source 里所有 <tag …> 开标签注入 style（闭合标签与文本原样保留） */
function styleMdOpenTags(source: string, tag: string, style: string): string {
	let result = ''
	let cursor = 0
	while (cursor < source.length) {
		const start = findMdOpenTag(source, tag, cursor)
		if (start < 0) {
			result += source.slice(cursor)
			break
		}
		const end = source.indexOf('>', start)
		if (end < 0) {
			result += source.slice(cursor)
			break
		}
		result += source.slice(cursor, start)
		result += appendMdTagStyle(source.slice(start, end + 1), style)
		cursor = end + 1
	}
	return result
}

/** 行内 code 专用：pre 之外的 <code>…</code> 整体转写成 <span>（引擎支持表内的
 *  标签），并把样式注入到 span 上；处于未闭合 <pre> 内部的 code 原样保留
 *  （块内 code 已单独配色，且正常路径由原生容器承载，不进 rich-text）。
 *  用「扫描到当前位置时的 pre 深度」判断而不是预计算偏移——字符串在注入过程中
 *  不断变长，任何预计算区间都会错位。
 *
 *  【codereview 加固 · 2026-11-28 缺陷 A】旧实现取「第一个 </code>」就转写，畸形
 *  嵌套 <code>a<code>b</code> c</code> 会产出 <span>a<code>b</span> 这类交叉配对；
 *  未闭合的行内 code 开标签则原样漏进 rich-text。解析器正常路径只在反引号配对
 *  成功时产出 code、内容经 mdEscape，不会产生嵌套——但这是纯字符串管道，防御
 *  必须在此钉死：
 *  - 深度配对：从开标签起按 <code>/</code> 计数找配对闭合；内层 code 递归转写
 *    （span 嵌套合法，样式同款，渲染等价）；
 *  - 未闭合兜底：pre 之外没有配对闭合的 <code> 开标签（含流式截断）一律改写为
 *    <span>（内容保留到串尾，不泄漏 <code> 标签进引擎）；
 *  - 孤儿 </code>（无开标签）原样保留——native 解析器对孤儿闭合的容错是丢弃，
 *    不会画出引擎内置灰底。
 *  目标不变量：prepareMdHtml 输出里，pre 区间之外不存在任何 <code 开标签。 */
function styleInlineCode(source: string, style: string): string {
	let result = ''
	let cursor = 0
	let preDepth = 0
	while (cursor < source.length) {
		const codeStart = findMdOpenTag(source, 'code', cursor)
		const preOpen = findMdOpenTag(source, 'pre', cursor)
		const preClose = source.indexOf('</pre>', cursor)
		// 先处理最靠前的事件（code 开 / pre 开 / pre 闭），维护深度
		const next = Math.min(
			codeStart < 0 ? Infinity : codeStart,
			preOpen < 0 ? Infinity : preOpen,
			preClose < 0 ? Infinity : preClose)
		if (!isFinite(next)) {
			result += source.slice(cursor)
			break
		}
		if (next === preClose) {
			result += source.slice(cursor, preClose + '</pre>'.length)
			preDepth = Math.max(0, preDepth - 1)
			cursor = preClose + '</pre>'.length
			continue
		}
		if (next === preOpen) {
			const end = source.indexOf('>', preOpen)
			if (end < 0) { result += source.slice(cursor); break }
			result += source.slice(cursor, end + 1)
			preDepth += 1
			cursor = end + 1
			continue
		}
		const end = source.indexOf('>', codeStart)
		if (end < 0) { result += source.slice(cursor); break }
		if (preDepth > 0) {
			// 围栏内部：code 原样保留（已由 styleMdOpenTagsInRanges 配色）
			result += source.slice(cursor, end + 1)
			cursor = end + 1
			continue
		}
		// 深度配对：找到与 codeStart 配对的 </code>（越过内层嵌套；pre 边界即视为未闭合）
		const match = mdMatchInlineCode(source, end + 1)
		if (match.close < 0) {
			// 未闭合兜底：开标签改写为 span，内容延伸到配对边界/串尾
			result += source.slice(cursor, codeStart)
			result += '<span style="' + style + '">' + source.substring(end + 1, match.limit) + '</span>'
			cursor = match.limit
			continue
		}
		// 【2026-11-28 用户报障「阴影从哪来/圆角不对齐/换行粘连」· 第十五轮真因】
		// 前十四轮清掉的只是管道自己注入的底色/内距/圆角——native rich-text
		// 对 <code> 标签还有【引擎内置默认样式】（浅灰底 + 小圆角；官方支持表里
		// 根本没有 code 标签，走的是兜底渲染）：inline 跨行时每行片段各画一段
		// 圆角灰底，首尾不接、上下贴行粘连。任何内联 style 都盖不掉它。
		// 对策：行内 code 不再以 <code> 标签进 rich-text，整体转写为引擎明确
		// 支持的 <span>（零内置样式），样式只留等宽字体+字号+字色。
		// 内层若还有 code（畸形嵌套），递归转写后再注入同款 span。
		result += source.slice(cursor, codeStart)
		const inner = source.substring(end + 1, match.close)
		result += '<span style="' + style + '">' + (inner.indexOf('<code') >= 0 ? styleInlineCode(inner, style) : inner) + '</span>'
		cursor = match.close + '</code>'.length
	}
	return result
}

/** 从 from 起找与刚遇到的 <code …> 配对的 </code>：深度计数越过内层 <code>；
 *  遇 <pre 开标签、</pre> 或段落闭合 </p> 即视为未闭合（行内 code 不得跨越围栏/
 *  段落边界——否则兜底 span 会把 </p><p> 包进去形成交叉配对）。
 *  返回 close = 配对闭合起点（<0 = 未闭合），limit = 未闭合时内容延伸的终点。 */
function mdMatchInlineCode(source: string, from: number): MdCodeMatch {
	let depth = 1
	let cursor = from
	while (cursor < source.length) {
		const open = findMdOpenTag(source, 'code', cursor)
		const close = source.indexOf('</code>', cursor)
		const preOpen = findMdOpenTag(source, 'pre', cursor)
		const preClose = source.indexOf('</pre>', cursor)
		const paraClose = source.indexOf('</p>', cursor)
		const next = Math.min(
			open < 0 ? Infinity : open,
			close < 0 ? Infinity : close,
			preOpen < 0 ? Infinity : preOpen,
			preClose < 0 ? Infinity : preClose,
			paraClose < 0 ? Infinity : paraClose)
		if (!isFinite(next)) return { close: -1, limit: source.length } as MdCodeMatch
		if (next === close) {
			depth -= 1
			if (depth === 0) return { close: close, limit: close } as MdCodeMatch
			cursor = close + '</code>'.length
			continue
		}
		if (next === open) {
			const gt = source.indexOf('>', open)
			depth += 1
			cursor = gt < 0 ? source.length : gt + 1
			continue
		}
		// pre / 段落边界：行内 code 跨块视为畸形，内容截断在边界之前
		return { close: -1, limit: next } as MdCodeMatch
	}
	return { close: -1, limit: source.length } as MdCodeMatch
}

/** 只对落在 ranges 内的 <tag …> 开标签注入 style（与 styleMdOpenTags 的 skip 语义互补） */
function styleMdOpenTagsInRanges(source: string, tag: string, style: string, ranges: Array<[number, number]>): string {
	let result = ''
	let cursor = 0
	while (cursor < source.length) {
		const start = findMdOpenTag(source, tag, cursor)
		if (start < 0) {
			result += source.slice(cursor)
			break
		}
		const end = source.indexOf('>', start)
		if (end < 0) {
			result += source.slice(cursor)
			break
		}
		result += source.slice(cursor, start)
		const openTag = source.slice(start, end + 1)
		let inside = false
		for (const range of ranges) {
			if (start >= range[0] && start < range[1]) { inside = true; break }
		}
		result += inside ? appendMdTagStyle(openTag, style) : openTag
		cursor = end + 1
	}
	return result
}

/** 找出所有 <pre …>…</pre> 的区间（未闭合的 pre 延伸到文末——流式尾块） */
function preRanges(source: string): Array<[number, number]> {
	const ranges: Array<[number, number]> = []
	let cursor = 0
	while (cursor < source.length) {
		const start = findMdOpenTag(source, 'pre', cursor)
		if (start < 0) break
		const close = source.indexOf('</pre>', start)
		const end = close < 0 ? source.length : close + '</pre>'.length
		ranges.push([start, end])
		cursor = end
	}
	return ranges
}

/**
 * 无样式语义 HTML → 可交给 rich-text 的带样式 HTML。
 * dark=true 时正文用浅色（rich-text 不继承外层 color，必须显式给）。
 */
export function prepareMdHtml(html: string, dark: boolean): string {
	const text = dark ? '#e8eaed' : '#1f2328'
	const dim = dark ? '#9aa0a6' : '#6b7280'
	// 【UCSS 纪律】rich-text HTML 内联样式里的 margin/padding/border 简写解析不可靠，
	// 会静默失效：桌面 .md-content 的段落间距在手机上表现为「换行连在一起」。
	// 块间呼吸感一律由 app-md-text 的分段容器单边 margin-bottom 承担；这里只保留
	// 长属性展开的 padding，不用 margin/padding/border 简写。
	const pad = (top: number, right: number, bottom: number, left: number): string =>
		'padding-top:' + top.toString() + 'px;padding-right:' + right.toString() + 'px;'
		+ 'padding-bottom:' + bottom.toString() + 'px;padding-left:' + left.toString() + 'px;'
	let result = html
	result = styleMdOpenTags(result, 'h1', 'font-size:20px;line-height:28px;font-weight:700;color:' + text + ';')
	result = styleMdOpenTags(result, 'h2', 'font-size:18px;line-height:26px;font-weight:700;color:' + text + ';')
	result = styleMdOpenTags(result, 'h3', 'font-size:16px;line-height:24px;font-weight:700;color:' + text + ';')
	result = styleMdOpenTags(result, 'h4', 'font-size:15px;line-height:23px;font-weight:600;color:' + text + ';')
	result = styleMdOpenTags(result, 'h5', 'font-size:14px;line-height:22px;font-weight:600;color:' + text + ';')
	result = styleMdOpenTags(result, 'h6', 'font-size:14px;line-height:22px;font-weight:600;color:' + dim + ';')
	result = styleMdOpenTags(result, 'p', 'line-height:24px;')
	result = styleMdOpenTags(result, 'ul', 'padding-left:22px;line-height:24px;')
	result = styleMdOpenTags(result, 'ol', 'padding-left:22px;line-height:24px;')
	// 列表行间距（PC .md-content li { margin:4px 0 }）：margin 简写在 native 下静默失效，
	// 用单边 margin-bottom 展开（末项多出的 4px 由块间距吸收，视觉与 PC 一致）
	result = styleMdOpenTags(result, 'li', 'line-height:24px;margin-bottom:4px;')
	// 引用竖线/内边距由 app-md-text 的原生 view 承担（rich-text 的 border-left 不渲染），
	// 这里只保留次级字色
	result = styleMdOpenTags(result, 'blockquote', 'color:' + dim + ';')
	result = styleMdOpenTags(result, 'a', 'color:#2979ff;')
	// 代码块（pre）：正常路径由 app-md-text 用原生 view 容器承载（圆角/内边距在
	// native rich-text 上不渲染）。这里保留 pre 的字色注入作为兜底路径
	// （Web/降级形态下 prepareMdHtml 单独使用仍可读）。
	// 【2026-11-27 用户报障「代码块和 PC 不一致」】PC --bg-code-block
	// 亮色 #f6f6f7 浅底 / 暗色 #0f0f11 深底，此前两端都钉死深底 #111827——
	// 亮色主题下移动端一块突兀黑块。
	// 【2026-11-28 用户报障「暗黑模式正文背景有黑色」】pre 不再注入任何底色（原因见下方）。
	const codeText: string = dark ? '#d4d4d4' : '#24292e'
	const blocks = preRanges(result)
	result = styleMdOpenTagsInRanges(result, 'code', 'font-family:monospace;font-size:13px;line-height:20px;color:' + codeText + ';', blocks)
	// 【兜底路径只留字色 · 2026-11-28 用户报障「暗黑模式正文背景有黑色」】native rich-text
	// 对 pre 注入的 background-color 十六进制色值解析不可靠（暗色值 #0f0f11 落成纯黑底，
	// 比页面 #17171a 更黑，正文里每个围栏代码块都渲成黑块）。围栏的正常路径是
	// app-md-text 的原生 view 容器（UCSS 的 var(--color-code-block-bg) 跨端可靠），
	// 这里的 pre 注入只服务 Web/降级形态；无底色贴字优于一块突兀黑块。
	// 禁止再给 pre 注入 background-color（verify 回归锁）。
	result = styleMdOpenTags(result, 'pre', pad(16, 18, 16, 18) + 'border-radius:10px;color:' + codeText + ';')
	// 行内 code（pre 之外）：PC .md-content code = --bg-code 底 + 5px 圆角 + 2/7 内距。
	// 【native 实测】inline span 上的 border-radius/padding 渲染不出：padding 还会把
	// 底色向上下撑出 4px 跨行连成一片（用户报障「换行上下连接在一起」）——自研样式
	// 管道此前在 inline span 上自造 rgba(127,127,127,.16) 灰胶囊，正是用户三轮报障
	// 「暗色正文后全是黑色阴影块 / 亮色阴影块圆角不对齐 PC」的真因。
	// 【2026-11-27 用户拍板「修改不好就去掉」】inline span 几何 native 无解，
	// 亮暗两端一律【零底色】：只留等宽字体+字号+字色区分行内代码（围栏代码块的
	// PC 底色/圆角/内距由 app-md-text 原生 view 容器承担，不受影响）。
	// 禁止再给 inline code 注入 background-color/border-radius/padding（verify 回归锁）。
	// 【第十五轮真因】灰底不是管道注入的，是 native rich-text 对 <code> 标签的
	// 引擎内置默认样式（styleInlineCode 已把行内 code 转写为 <span>，见其注释）。
	const inlineCode: string = 'font-family:monospace;font-size:13px;line-height:20px;color:' + text + ';'
	result = styleInlineCode(result, inlineCode)
	// 【2026-11-28 用户再次报障「暗黑模式正文背景还是有黑色」】pre 底色拆掉后黑块仍在：
	// native rich-text 对内联 rgba 色值的解析同样不可靠，暗色下会落成比页面底色更黑的
	// 色块。管道里仅剩的几处 rgba 全部清除——正文 HTML 不再携带任何底色/边框色：
	// 表格只保留内距、加粗表头与对齐（对齐 style 由解析器产出，原样保留）；分隔线不再画线。
	// 表格的视觉分隔若后续需要，由原生 view 容器承载（与围栏/引用同一条路径）。
	// 禁止再给 rich-text HTML 注入 background-color / border-*-color（verify 回归锁）。
	result = styleMdOpenTags(result, 'table', 'border-collapse:collapse;')
	result = styleMdOpenTags(result, 'th', pad(6, 8, 6, 8) + 'font-weight:700;')
	result = styleMdOpenTags(result, 'td', pad(6, 8, 6, 8))
	result = styleMdOpenTags(result, 'img', 'max-width:100%;')
	// <hr/> 由 mdBlockKind 分类为独立 'hr' 块（原生 view 画线），不进 rich-text；
	// 混排在 rich 块里的 hr（防御路径）仍置 0 宽——禁止 rich-text HTML 携带边框色。
	result = styleMdOpenTags(result, 'hr', 'border-top-width:0;')
	return result
}