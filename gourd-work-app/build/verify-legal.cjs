#!/usr/bin/env node
/* ===== build/verify-legal.cjs =====
 * 移动端「用户服务协议 / 隐私政策」链路的纯逻辑回归锁（.uvue 无法在本机装载，
 * 故直接取源码中的真实实现执行，不写副本）：
 *
 *  1) utils/legal.ts：文档种类 / 后台路径 / 四态形态判定（空 / 外链 / HTML / Markdown），
 *     判据与后台 Web 端 lib/content-format.ts 同口径。
 *  2) utils/gwork-legal.ts：必须显式 success:true 才算拿到正文（fail-closed），
 *     且两个接口必须在 gwork-request 的匿名白名单里（登录前无凭据也要能看）。
 *  3) pages/legal/index.uvue：状态分派、失败带重试、在途代次守卫、预览页交接。
 *  4) pages/login：协议名点击必须 .stop（否则被 rice-checkbox 根节点吞成勾选切换）。
 *  5) pages/html-preview：外链载荷走 src（只认 http/https），html 载荷仍走 loadData。
 *  6) 12 语言 legal.* 词条齐全。
 *
 * 运行：node build/verify-legal.cjs
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const LANGS = ['zh-Hans', 'zh-Hant', 'en', 'de', 'ja', 'ru', 'el', 'es', 'fr', 'pt', 'ro', 'vi'];

/**
 * 去掉 JS 注释，但**不碰字符串与模板串里的 // 与 /* **。
 * 朴素正则版会把 'http://' 截成 'http:（本脚本首跑就是因此炸掉的），
 * 故按字符走一遍：引号内的内容原样保留。
 */
function stripComments(src) {
	let out = '';
	let i = 0;
	let quote = '';
	while (i < src.length) {
		const c = src[i];
		const next = src[i + 1] || '';
		if (quote.length > 0) {
			if (c === '\\') { out += c + next; i += 2; continue; }
			if (c === quote) quote = '';
			out += c; i += 1; continue;
		}
		if (c === "'" || c === '"' || c === '`') { quote = c; out += c; i += 1; continue; }
		if (c === '/' && next === '*') {
			const end = src.indexOf('*/', i + 2);
			i = end < 0 ? src.length : end + 2;
			continue;
		}
		if (c === '/' && next === '/') {
			const end = src.indexOf('\n', i);
			i = end < 0 ? src.length : end;
			continue;
		}
		out += c; i += 1;
	}
	return out;
}

/* ── 1) utils/legal.ts：真实实现直跑（只剥类型注解，注释原样保留） ───────────── */
const legalJs = read('utils/legal.ts')
	.replace(/export /g, '')
	.replace(/: Record<string, string>/g, '')
	.replace(/: string =/g, ' =')
	.replace(/\(raw: string\)/g, '(raw)')
	.replace(/\(doc: string\)/g, '(doc)')
	.replace(/\(value: string\)/g, '(value)')
	.replace(/\): boolean \{/g, ') {')
	.replace(/\): string \{/g, ') {');
const legal = new Function(legalJs + '\nreturn { legalDocOf, legalPath, legalTitleKey, isHttpUrl, isLikelyHtml, legalContentKind };')();

assert.equal(legal.legalDocOf('privacy'), 'privacy', '显式 privacy 必须落到隐私政策');
assert.equal(legal.legalDocOf('agreement'), 'agreement');
assert.equal(legal.legalDocOf(''), 'agreement', '缺参必须 fail-safe 到用户服务协议');
assert.equal(legal.legalDocOf('javascript:alert(1)'), 'agreement', '乱参必须 fail-safe（绝不出现第三种文档）');
assert.equal(legal.legalPath('privacy'), '/api/privacy-policy');
assert.equal(legal.legalPath('agreement'), '/api/user-agreement');
assert.equal(legal.legalPath('garbage'), '/api/user-agreement');
assert.equal(legal.legalTitleKey('privacy'), 'legal.privacyTitle');
assert.equal(legal.legalTitleKey('agreement'), 'legal.agreementTitle');

assert.equal(legal.legalContentKind(''), 'empty', '空配置 → 空态');
assert.equal(legal.legalContentKind('   \n\t '), 'empty', '纯空白 → 空态');
assert.equal(legal.legalContentKind('https://example.com/terms'), 'url', '完整 URL → 外链态');
assert.equal(legal.legalContentKind('  http://example.com/terms  '), 'url', '前后空白不影响外链判定');
assert.equal(legal.legalContentKind('<!DOCTYPE html><html><body>x</body></html>'), 'html', '整页 HTML → HTML 态');
assert.equal(legal.legalContentKind('<p>条款</p>'), 'html', 'HTML 片段 → HTML 态');
assert.equal(legal.legalContentKind('# 用户服务协议\n\n第一条 …'), 'markdown', 'Markdown → 正文态');
assert.equal(legal.legalContentKind('1. 服务内容\n2. 账号'), 'markdown', '纯文本按 Markdown 渲染（永不落空态）');
// 外链优先于 HTML：URL 里出现 < 时仍按外链（判定顺序不可调换）
assert.equal(legal.legalContentKind('https://example.com/?a=<b>'), 'url');
assert.equal(legal.isHttpUrl('ftp://example.com'), false, '非 http(s) 不算外链');
console.log('PASS  legal.ts: 文档种类 / 后台路径 / 空·外链·HTML·Markdown 四态判定');

/* ── 2) utils/gwork-legal.ts + 匿名白名单 ───────────────────────────────────── */
const gworkLegal = stripComments(read('utils/gwork-legal.ts'));
assert.ok(/legalPath\(doc\)/.test(gworkLegal), '必须按文档种类取对应后台路径');
assert.ok(/body\.success !== true/.test(gworkLegal), '必须显式 success:true（HTTP 200 的错误体不得当协议渲染）');
assert.ok(/anon: true/.test(gworkLegal) && /sessionHeader\(\)/.test(gworkLegal), '协议接口匿名可读，但 Origin 必须与站点同源');
const request = stripComments(read('utils/gwork-request.ts'));
assert.ok(/const GWORK_ANONYMOUS_PATHS: string\[\] = \[[^\]]*'\/api\/user-agreement',\s+'\/api\/privacy-policy'/.test(request),
	'两个协议接口必须在匿名白名单里（登录前无凭据；漏配 → 请求被本地 fail-closed 拦截，协议永远打不开）');
console.log('PASS  gwork-legal.ts: fail-closed 取正文 + 两个接口进匿名白名单');

/* ── 3) pages/legal/index.uvue ─────────────────────────────────────────────── */
const page = stripComments(read('pages/legal/index.uvue'));
assert.ok(/import AppMdText from '@\/components\/app-md-text\/app-md-text\.uvue'/.test(page), 'Markdown 正文必须走 app-md-text 渲染');
assert.ok(/<app-md-text v-else :text="content" :complete="true">/.test(page), '正文态必须全量渲染（complete=true）');
for (const s of ['loading', 'error', 'empty', 'external', 'ready']) {
	assert.ok(page.includes("phase.value = '" + s + "'"), '缺少状态 ' + s);
}
assert.ok(/legalContentKind\(raw\)/.test(page) && /LEGAL_KIND_EMPTY/.test(page) && /LEGAL_KIND_URL/.test(page) && /LEGAL_KIND_HTML/.test(page),
	'状态分派必须由 legalContentKind 的形态判定驱动');
assert.ok(/@click="load"/.test(page) && /errorText\.value = errorToMessage\(err\)/.test(page), '失败态必须给出原因与重试入口');
assert.ok(/let loadGen: number = 0/.test(page) && /if \(gen !== loadGen\) return/.test(page), '重试/重入必须带在途代次守卫');
assert.ok(/payload\['src'\] = body/.test(page) && /payload\['html'\] = body/.test(page), '外链走 src、HTML 走 html（与预览页契约一致）');
assert.ok(/onLoad\(\(options: OnLoadOptions\): void =>/.test(page) && /options\['doc'\]/.test(page), '页面参数必须从 onLoad 取');
assert.ok(/onUnload\(\(\): void => \{ loadGen = loadGen \+ 1 \}\)/.test(page),
	'离开页面必须作废在途响应（否则用户已返回登录页，慢响应仍会把 phase 改成 ready 并写 content）');
assert.ok(/if \(isHttpUrl\(body\)\) \{/.test(page) && /import \{[^}]*isHttpUrl[^}]*\} from '@\/utils\/legal\.ts'/.test(page),
	'外链/HTML 的载荷分流必须直接用 isHttpUrl（与形态判定同源，避免二次全量判定分叉）');
assert.ok(/uni\.navigateBack\(\{[\s\S]*fail: \(\) => \{[\s\S]*uni\.reLaunch\(\{ url: LOGIN_PAGE \}\)/.test(page),
	'navigateBack 失败必须回登录页（不能停在协议页无路可退）');
console.log('PASS  pages/legal: 四态分派 + 失败重试 + 代次守卫(含卸载) + 预览页交接');

/* ── 4) 登录页接线 ─────────────────────────────────────────────────────────── */
const form = stripComments(read('pages/login/components/login-form.uvue'));
const loginPage = stripComments(read('pages/login/index.uvue'));
for (const doc of ['agreement', 'privacy']) {
	assert.ok(new RegExp("@click\\.stop=\"emit\\('openLegal', '" + doc + "'\\)\"").test(form),
		'协议名点击必须 .stop 并发出 openLegal(' + doc + ') —— 缺 .stop 会被 rice-checkbox 根节点吞成勾选切换');
}
assert.ok(/\(e: 'openLegal', doc: string\): void/.test(form), '子组件必须声明 openLegal 事件');
assert.ok(/@open-legal="onOpenLegal"/.test(loginPage), '登录页必须接线 openLegal');
assert.ok(/const LEGAL_PAGE = '\/pages\/legal\/index'/.test(loginPage)
	&& /uni\.navigateTo\(\{ url: LEGAL_PAGE \+ '\?doc=' \+ encodeURIComponent\(doc\) \}\)/.test(loginPage),
	'登录页必须按 doc 跳协议页，且 doc 必须 encodeURIComponent（与本仓其它带参跳转同一口径）');
assert.ok(!/agreed\.value = true/.test(form), '打开协议不得顺带勾选同意（勾选由用户点左侧圆框完成）');
const pagesJson = fs.readFileSync(path.join(ROOT, 'pages.json'), 'utf8');
assert.ok(/"path": "pages\/legal\/index"/.test(pagesJson), 'pages.json 必须注册 pages/legal/index（未注册不参与编译）');
console.log('PASS  登录页：两个协议名可点（.stop 防冒泡吞点击）+ 跳 pages/legal');

/* ── 5) html-preview 外链载荷 ──────────────────────────────────────────────── */
const preview = stripComments(read('pages/html-preview/index.uvue'));
assert.ok(/:src="webSrc"/.test(preview) && /const webSrc: Ref<string> = ref<string>\('about:blank'\)/.test(preview), 'web-view 必须绑定 webSrc（外链载荷走 src）');
assert.ok(/const s = body\['src'\]/.test(preview), '预览页必须认 src 载荷');
assert.ok(/lower\.startsWith\('http:\/\/'\) \|\| lower\.startsWith\('https:\/\/'\)/.test(preview),
	'外链载荷只认 http(s)，其余一律空态（绝不把任意协议交给 web-view）');
assert.ok(/lower \+= ch/.test(preview), '外链载荷必须先去掉全部空白再判协议（java\\nscript: 不得漏进 web-view）');
assert.ok(/else if \(payloadHtml\.length > 0\)/.test(preview) && /pendingHtml = payloadHtml/.test(preview), 'html 载荷仍走 loadData（不得被外链分支吃掉）');
assert.ok(/webSrc\.value = 'about:blank'/.test(preview), '卸载时必须复位 src（避免下次进入残留上一次外链）');
// 【codereview 修复】外链载荷由 src 承载，onReady 不得再走 loadData 分支：
// 否则 createWebViewContext 抛错会把 loaded 打回 false，整页外链被空态遮住。
assert.ok(/let externalActive: boolean = false/.test(preview) && /externalActive = true/.test(preview),
	'外链载荷生效必须置 externalActive（onReady 据此跳过 loadData）');
assert.ok(/if \(!loaded\.value \|\| externalActive \|\| pendingHtml\.length === 0\) return/.test(preview),
	'onReady 必须跳过外链载荷（缺 externalActive 判断 → 异常时把外链整页遮成空态）');
assert.ok(/externalActive = false/.test(preview), '卸载时必须复位 externalActive（避免下次进入残留上一次外链态）');
console.log('PASS  html-preview: 外链载荷走 src（只认 http/https）+ onReady 跳过外链 + html 载荷仍走 loadData');

/* ── 5b) 消息链接点击进预览，不内嵌播放 ──────────────────────────────────── */
const md = stripComments(read('components/app-md-text/app-md-text.uvue'));
const previewUtil = stripComments(read('utils/html-preview.ts'));
assert.ok(/classifyMessageHref/.test(previewUtil), 'html-preview.ts 必须提供 classifyMessageHref');
const fnStart = previewUtil.indexOf('function linkExt(');
assert.ok(fnStart > 0, 'html-preview.ts 必须保留可直跑的链接分类函数');
const previewJs = previewUtil.slice(fnStart)
	.replace(/export /g, '')
	.replace(/: string/g, '')
	.replace(/: MessageLinkPreview/g, '')
	.replace(/: number/g, '');
const previewFns = new Function(previewJs + '\nreturn { classifyMessageHref };')();
assert.equal(previewFns.classifyMessageHref('https://example.com/docs').action, 'preview');
assert.equal(previewFns.classifyMessageHref('https://cdn.example.com/a.mp4').kind, 'video');
assert.equal(previewFns.classifyMessageHref(' javascript:alert(1)').action, 'ignore');
assert.equal(previewFns.classifyMessageHref('java\nscript:alert(1)').action, 'ignore',
	'换行插入的 javascript: 不得被当成网页打开');
assert.equal(previewFns.classifyMessageHref('java\tscript:alert(1)').action, 'ignore');
assert.equal(previewFns.classifyMessageHref('out/report.html').action, 'copy',
	'本地产物没有工作区相对路径接口，不得伪装成网页');
assert.ok(/info\.action === 'preview'/.test(md) && /openLinkPreview\(info\.url/.test(md),
	'消息链接点击必须按分类打开预览页');
assert.ok(/src: url/.test(md), '外链预览必须走 src 载荷，不能把 URL 当 HTML 塞进 web-view');
assert.ok(!/<\s*video[\s>]/.test(md) && !/<\s*web-view[\s>]/.test(md), '消息组件不得内嵌 video/web-view 标签');

/* ── 6) 12 语言词条 ────────────────────────────────────────────────────────── */
const KEYS = ['legal.agreementTitle', 'legal.privacyTitle', 'legal.loading', 'legal.retry', 'legal.empty', 'legal.external', 'legal.open', 'legal.loadFailed'];
for (const l of LANGS) {
	const pack = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', l + '.json'), 'utf8'));
	for (const k of KEYS) {
		assert.ok(typeof pack[k] === 'string' && pack[k].length > 0, l + ' 缺 ' + k + '（真机会显示裸 key）');
	}
}
console.log('PASS  i18n: legal.* 8 键 × 12 语言齐全');

console.log('ALL LEGAL CHECKS PASSED');
