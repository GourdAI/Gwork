/* SVG 内联渲染 + HTML 代码块 sandbox 预览 回归锁（借鉴 loopra）
 *
 * 【背景】用户对比开源项目 loopra：AI 输出的 SVG/HTML 动画在 loopra 聊天气泡里
 * 能直接动起来，我们的 PC 端 gourdSanitizeHtml 把 svg 整棵剔除、html 代码块只能
 * 看源码。本轮改动：
 *   1. app-ui.js SANITIZE 白名单放行 SVG 图形/SMIL 动画标签与属性（loopra
 *      markdown-schema.ts 同款），但注入面不扩大：script/foreignObject/事件
 *      属性仍剔除；SVG use/image 的外链 href 剔除（只留 #fragment / data:image）；
 *      animate attributeName 禁 href/style/class/on*。
 *   2. app-message.js addCodeBlockButtons 给 html 代码块加「预览」按钮，
 *      toggleHtmlPreview 用 sandbox="allow-scripts"（无 allow-same-origin）
 *      iframe.srcdoc 渲染整页。
 *
 * 本测试用最小 DOM 桩执行 SANITIZE 块（与 external-link-guard.test.js 同法），
 * 锁死：SVG 保留、危险标签/属性仍被剔除、预览 iframe sandbox 契约。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..', '..');
const UI = path.join(ROOT, 'gourd-work/desktop/ui');

function readSrc(rel) {
    return fs.readFileSync(path.join(UI, rel), 'utf8').replace(/^\uFEFF/, '');
}

/* ── 最小 DOM 桩：只覆盖 gourdSanitizeHtml 的读取面 ─────────────────────
 * 元素解析用一个极小的 HTML 扫描器（标签/属性/闭合），足够构造测试输入。
 * 与真实 DOM 的差异不影响白名单逻辑断言。 */
function makeDom() {
    function El(tag) {
        this.tagName = tag;
        this.attributes = [];
        this.children = [];
        this.parentNode = null;
    }
    El.prototype.getAttribute = function (n) {
        for (const a of this.attributes) if (a.name.toLowerCase() === n.toLowerCase()) return a.value;
        return null;
    };
    El.prototype.removeAttribute = function (n) {
        this.attributes = this.attributes.filter(a => a.name !== n);
    };
    El.prototype.removeChild = function (c) {
        this.children = this.children.filter(x => x !== c);
        c.parentNode = null;
    };
    function serialize(el) {
        let s = '';
        for (const c of el.children) {
            const attrs = c.attributes.map(a => ' ' + a.name + '="' + a.value + '"').join('');
            s += '<' + c.tagName + attrs + '>' + (c.text || '') + serialize(c) + '</' + c.tagName + '>';
        }
        return s;
    }
    function parse(html) {
        const root = new El('#root');
        let cur = root;
        const re = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^<>]*?)?)\/?>/g;
        let m;
        let last = 0;
        while ((m = re.exec(html)) !== null) {
            const raw = m[0];
            const tag = m[1];
            const between = html.substring(last, m.index);
            if (between) cur.text = (cur.text || '') + between;
            last = re.lastIndex;
            if (raw[1] === '/') {
                // 按标签名回退到对应祖先（script 内容里的伪标签不会破坏层级）
                let anc = cur;
                while (anc.parentNode && anc.tagName.toLowerCase() !== tag.toLowerCase()) anc = anc.parentNode;
                if (anc.parentNode) cur = anc.parentNode;
                continue;
            }
            const el = new El(tag); // 保留原大小写（linearGradient），与 TreeWalker 一致
            el.parentNode = cur;
            cur.children.push(el);
            const attrRe = /([a-zA-Z_:][a-zA-Z0-9_:.-]*)\s*=\s*"([^"]*)"/g;
            let am;
            while ((am = attrRe.exec(m[2])) !== null) {
                el.attributes.push({ name: am[1], value: am[2] });
            }
            if (!/\/>$/.test(raw) && !/^(br|hr|img|input|stop|path|circle|rect|line|use|animate|animatetransform|animatemotion|set|mpath)$/i.test(tag)) {
                cur = el;
            }
        }
        return root;
    }
    const document = {
        createElement(tag) {
            if (tag !== 'template') return new El(tag);
            const tpl = {
                content: null,
                set innerHTML(v) { this.content = parse(v); this._html = v; },
                get innerHTML() { return serialize(this.content); },
            };
            return tpl;
        },
        createTreeWalker(root) {
            const flat = [];
            (function walk(el) {
                for (const c of el.children) { flat.push(c); walk(c); }
            })(root);
            let i = 0;
            return { nextNode() { return i < flat.length ? flat[i++] : null; } };
        },
    };
    return { document, NodeFilter: { SHOW_ELEMENT: 1 } };
}

function loadSanitize() {
    const src = readSrc('js/app-ui.js');
    const i = src.indexOf('/*SANITIZE-START*/');
    const j = src.indexOf('/*SANITIZE-END*/');
    assert.ok(i >= 0 && j > i, 'app-ui.js 缺少 SANITIZE 标记块');
    const block = src.substring(i, j);
    const dom = makeDom();
    const sandbox = { window: {}, document: dom.document, NodeFilter: dom.NodeFilter, console };
    vm.runInNewContext(block, sandbox, { timeout: 2000 });
    return sandbox.window.gourdSanitizeHtml;
}

const sanitize = loadSanitize();

test('SVG 图形与 SMIL 动画标签/属性完整保留（loopra 同款能力）', () => {
    const svg = '<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">'
        + '<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"></stop></linearGradient></defs>'
        + '<circle cx="50" cy="50" r="40" fill="url(#g)"></circle>'
        + '<path d="M0 0 L10 10" stroke="#333" stroke-width="2"></path>'
        + '<g transform="translate(5,5)"><rect x="1" y="2" width="3" height="4"></rect></g>'
        + '<animateTransform attributeName="transform" type="rotate" dur="2s" values="0;360" repeatCount="indefinite"></animateTransform>'
        + '<text x="10" y="20" text-anchor="middle" font-size="12">hi</text>'
        + '</svg>';
    const out = sanitize(svg);
    for (const frag of ['<svg', 'viewBox="0 0 100 100"', '<linearGradient', '<stop', '<circle', 'cx="50"',
        '<path', 'd="M0 0 L10 10"', '<animateTransform', 'dur="2s"', 'repeatCount="indefinite"',
        'attributeName="transform"', '<text', 'text-anchor="middle"', 'transform="translate(5,5)"']) {
        assert.ok(out.includes(frag), 'SVG 片段丢失: ' + frag + '\n输出: ' + out);
    }
});

test('SVG 内危险面仍被剔除：script/foreignObject/on* /外链 use/attributeName=href', () => {
    const evil = '<svg><script>alert(1)</script>'
        + '<foreignObject><iframe src="https://evil.com"></iframe></foreignObject>'
        + '<circle cx="1" onclick="alert(2)"></circle>'
        + '<use href="https://evil.com/x.svg#a"></use>'
        + '<image href="javascript:alert(3)"></image>'
        + '<animate attributeName="href" values="javascript:alert(4)"></animate>'
        + '<a xlink:href="javascript:alert(5)"><rect x="0"></rect></a>'
        + '</svg>';
    const out = sanitize(evil);
    assert.ok(!/<script/i.test(out), 'script 必须剔除');
    assert.ok(!/foreignObject/i.test(out), 'foreignObject 必须剔除');
    assert.ok(!/<iframe/i.test(out), 'iframe 必须剔除');
    assert.ok(!/onclick/i.test(out), '事件属性必须剔除');
    assert.ok(!out.includes('https://evil.com'), 'SVG 外链必须剔除');
    assert.ok(!/javascript:/i.test(out), 'javascript: 必须剔除');
    assert.ok(!/attributeName="href"/i.test(out), 'animate 不得指向 href');
});

/* 【codereview 回归锁 2026-11-27】SMIL 值混淆绕过：values/from/to/by 的脚本协议
 * 判定必须先还原数字字符引用（&#9;/&#x9;）再剥空白/控制字符——`java&#9;script:`
 * 在真实 DOM 解码为 TAB 后浏览器解析 URL 时会剥掉，等效 javascript:。
 * 修复前实证可穿过防线（.tmp/review-smil-probe2.mjs），此处钉死不得回退。 */
test('SMIL 动画值混淆（字符引用/控制字符/大小写 attributeName）不得绕过脚本协议防线', () => {
    const cases = [
        '<svg><a href="#ok"><animate attributeName="transform" values="java&#9;script:alert(1)"></animate></a></svg>',
        '<svg><a href="#ok"><animate attributeName="transform" values="java&#x9;script:alert(1)"></animate></a></svg>',
        '<svg><a href="#ok"><animate attributeName="HREF" values="https://evil.com"></animate></a></svg>',
        '<svg><a xlink:href="#ok"><animate attributeName="xlink:href" values="https://evil.com"></animate></a></svg>',
        '<svg><a href="#ok"><animate attributeName=" href " values="https://evil.com"></animate></a></svg>',
        '<svg><animate attributeName="transform" from="data:text/html,xxx" to="vbscript:x"></animate></svg>',
    ];
    for (const input of cases) {
        const out = sanitize(input);
        // 防线语义：attributeName 指向 href 类目标 → 剔除 attributeName（动画失去目标即失效）；
        // 值含脚本协议（含混淆还原后）→ 剔除整个值。两道防线至少一道生效即安全。
        const animHasTarget = /attributeName="\s*(xlink:)?href\s*"/i.test(out);
        const decoded = out.replace(/&#x([0-9a-f]+);?/gi, (m, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/&#(\d+);?/g, (m, d) => String.fromCharCode(parseInt(d, 10)))
            .replace(/[\u0000-\u0020\u00a0]+/g, '');
        const valueIsScript = /(?:values|from|to|by)="[^"]*(?:javascript:|vbscript:|data:text\/html)/i.test(decoded);
        assert.ok(!animHasTarget, 'attributeName href 变体必须剔除: ' + input + '\n输出: ' + out);
        assert.ok(!valueIsScript, '脚本协议动画值（含混淆）必须剔除: ' + input + '\n输出: ' + out);
    }
    // 正常动画值（含分号/数字/颜色）不得误杀
    const ok = sanitize('<svg><rect width="10"><animate attributeName="width" values="10;50" dur="2s" repeatCount="indefinite"></animate></rect></svg>');
    assert.ok(ok.includes('values="10;50"'), '正常几何动画值必须保留');
});

test('SVG use 文档内引用与 data:image 保留', () => {
    const out = sanitize('<svg><use href="#icon"></use><image href="data:image/png;base64,AAAA"></image></svg>');
    assert.ok(out.includes('href="#icon"'), '#fragment 引用应保留');
    assert.ok(out.includes('data:image/png'), 'data:image 应保留');
});

test('既有净化不回归：script/iframe/表单/事件属性照旧剔除，普通排版保留', () => {
    const out = sanitize('<p title="ok"><strong>bold</strong><script>x</script></p>'
        + '<iframe srcdoc="x"></iframe><form><input type="text"></form>'
        + '<input type="checkbox" checked disabled>'
        + '<img src="data:image/png;base64,AA" onerror="x">'
        + '<a href="javascript:x">bad</a>');
    assert.ok(out.includes('<strong>bold</strong>'));
    assert.ok(!/<script|<iframe|<form/i.test(out));
    assert.ok(!/type="text"/.test(out), '非 checkbox input 剔除');
    assert.ok(/type="checkbox"/.test(out), '任务列表 checkbox 保留');
    assert.ok(!/onerror/.test(out));
    assert.ok(!/javascript:/.test(out));
});

/* ── HTML 代码块预览契约（源码级断言，DOM 行为由 sandbox 属性保证） ── */
test('app-message.js：html 预览走 sandbox=allow-scripts 且无 allow-same-origin', () => {
    const src = readSrc('js/app-message.js');
    assert.ok(src.includes('function toggleHtmlPreview'), '缺少 toggleHtmlPreview');
    assert.match(src, /setAttribute\('sandbox',\s*'allow-scripts'\)/, 'iframe 必须 sandbox=allow-scripts');
    // 只查真实调用面（注释里提到该词是解释隔离原理，不算违规）
    assert.ok(!/setAttribute\(\s*'sandbox'[^)]*allow-same-origin/.test(src), '禁止 allow-same-origin（不透明 origin 是隔离承重墙）');
    assert.match(src, /frame\.srcdoc\s*=/, '必须走 srcdoc 渲染');
    assert.match(src, /classList\.contains\('language-html'\)/, '须识别 language-html 代码块');
    assert.match(src, /code-preview-btn/, '须挂预览按钮');
});

test('CSS：预览 iframe 限高 + SVG 限宽（防撑爆消息流）', () => {
    const css = readSrc('css/app.css');
    assert.match(css, /\.html-preview-frame\s*\{[^}]*height:\s*420px/s, 'iframe 须限高');
    assert.match(css, /\.md-content svg\s*\{[^}]*max-width:\s*100%/s, '内联 SVG 须限宽');
});

test('12 语言词条齐备：chat.html_preview / chat.html_preview_close', () => {
    const dir = path.join(UI, 'locales');
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.json'))) {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
        assert.ok(j.chat && typeof j.chat.html_preview === 'string' && j.chat.html_preview.length > 0, f + ' 缺 chat.html_preview');
        assert.ok(typeof j.chat.html_preview_close === 'string' && j.chat.html_preview_close.length > 0, f + ' 缺 chat.html_preview_close');
        assert.ok(typeof j.chat.web_preview === 'string' && j.chat.web_preview.length > 0, f + ' 缺 chat.web_preview');
        assert.ok(typeof j.chat.media_preview === 'string' && j.chat.media_preview.length > 0, f + ' 缺 chat.media_preview');
        assert.ok(typeof j.chat.open_external === 'string' && j.chat.open_external.length > 0, f + ' 缺 chat.open_external');
    }
});

test('消息链接分类：网页/视频点开预览，不内嵌进消息流', () => {
    const src = readSrc('js/app-message.js');
    const start = src.indexOf('var MESSAGE_MEDIA_EXTS');
    const end = src.indexOf('window.classifyMessageLink', start);
    assert.ok(start > 0 && end > start, '缺少 classifyMessageLink');
    const sandbox = { window: {}, console: console };
    vm.createContext(sandbox);
    vm.runInContext(src.slice(start, end)
        + '\nthis.classifyMessageLink = classifyMessageLink;'
        + '\nthis.normalizeArtifactPath = normalizeArtifactPath;'
        + '\nthis.messageArtifactAbsPath = messageArtifactAbsPath;', sandbox);
    const cls = sandbox.classifyMessageLink;
    const web = cls('https://example.com/docs');
    const video = cls('https://cdn.example.com/demo.mp4');
    const image = cls('https://cdn.example.com/a.png');
    const local = cls('out/report.html', 'C:/work');
    const bad = cls('javascript:alert(1)');
    const spaced = cls(' java\nscript:alert(1)');
    const fileUrl = cls('file:///C:/work/out/demo.mp4', 'C:/work');
    const drive = cls('C:\\work\\out\\demo.html', 'C:/work');
    const outside = cls('file:///C:/secret/demo.html', 'C:/work');
    const traversal = cls('../secret.html', 'C:/work');
    assert.strictEqual(web.action, 'web-card');
    assert.strictEqual(video.action, 'media-card');
    assert.strictEqual(video.kind, 'video');
    assert.strictEqual(image.action, 'external', '远程图片继续内联/外开，不进视频卡');
    assert.strictEqual(local.action, 'artifact');
    assert.strictEqual(local.path, 'out/report.html');
    assert.strictEqual(local.kind, 'html');
    assert.strictEqual(bad.action, 'block', 'javascript: 必须被守卫拦下，不能放行默认导航');
    assert.strictEqual(spaced.action, 'block', '空白混淆的 javascript: 不得被当成网页');
    assert.strictEqual(fileUrl.action, 'artifact');
    assert.strictEqual(fileUrl.path, 'out/demo.mp4', 'file:/// 绝对路径必须折成工作区相对路径');
    assert.strictEqual(drive.action, 'artifact');
    assert.strictEqual(drive.path, 'out/demo.html', 'Windows 盘符路径必须折成工作区相对路径');
    assert.strictEqual(outside.action, 'artifact-miss', '工作区外的绝对路径不得交给 filer');
    assert.strictEqual(traversal.action, 'artifact-miss', '.. 越出工作区不得交给 filer');
    assert.strictEqual(sandbox.normalizeArtifactPath('C:/work/out/a.html', 'c:\\work'), 'out/a.html');

    /* 【codereview 回归】旧实现先剥前导斜杠再判绝对，于是 POSIX 绝对路径与 UNC
       被静默变成工作区下的相对路径 —— 预览必然 404，且调用方以为路径合法不再回退。 */
    assert.strictEqual(cls('file:///etc/passwd.html', 'C:/work').action, 'artifact-miss',
        'POSIX 绝对路径不得被当成工作区相对路径');
    assert.strictEqual(cls('file:///work/out/a.html', '/work').path, 'out/a.html',
        'POSIX 绝对路径落在工作区内才折相对');
    assert.strictEqual(cls('file://server/share/a.html', 'C:/work').action, 'artifact-miss',
        'UNC（authority 非空）不在本机工作区，不得交给 filer');

    /* 【codereview 回归】应用自己的源（回环内核 / tauri.localhost）带完整 IPC 桥，
       塞进预览 iframe 等于把应用页嵌进消息查看器 —— 一律不预览。 */
    for (const own of ['http://127.0.0.1:8080/x', 'http://localhost:1420/x',
                       'http://127.0.0.2/x', 'http://tauri.localhost/x', 'http://[::1]:9/x']) {
        assert.strictEqual(cls(own).action, 'external', own + ' 是应用自有源，不得进预览 iframe');
    }
    assert.strictEqual(cls('https://127.0.0.1@evil.com/x').action, 'web-card',
        'userinfo 里的回环字面量不是主机名，不得被误判成自有源');

    /* 【codereview 回归】其它协议不是本机路径：不得被当成产物去开文件夹，
       也不得被吞掉（本机路径的默认导航会被壳层拒绝）。 */
    for (const other of ['mailto:a@b.com', 'tel:+8613800138000', 'blob:http://x/y', 'about:blank']) {
        assert.strictEqual(cls(other).action, 'external', other + ' 不是本机路径，交回既有守卫');
    }
    assert.strictEqual(cls('C:/work/out/a.html', 'C:/work').action, 'artifact',
        '盘符不得被当成协议 c:（协议名至少两个字符）');
    assert.strictEqual(cls('file:///C:/work/out/a.zip', 'C:/work').action, 'local-file',
        '不可预览的本机文件必须走「开所在文件夹」，不能吞成 external（默认导航会被壳层拒绝）');
    /* 无扩展名的相对路径不是文件（`/settings`、`docs/guide` 是站内链接），
       不得被误当成本机文件去开文件夹。 */
    assert.strictEqual(cls('/settings').action, 'external', '站内链接交回既有守卫');
    assert.strictEqual(cls('docs/guide').action, 'external', '无扩展名相对链接交回既有守卫');

    /* 【codereview 回归】「打开所在文件夹」回退必须拿到绝对路径，且不得越出工作区 */
    assert.strictEqual(sandbox.messageArtifactAbsPath('out/a.html', 'C:/work'), 'C:/work/out/a.html');
    assert.strictEqual(sandbox.messageArtifactAbsPath('file:///C:/work/out/a.html', 'C:/work'), 'C:/work/out/a.html');
    assert.strictEqual(sandbox.messageArtifactAbsPath('../../x.html', 'C:/work'), '',
        '.. 逃逸不得交给系统文件管理器');
    /* 工作区外的绝对路径正是 artifact-miss 唯一的回退形态；旧实现一律返回空串
       → 「打开所在文件夹」永远拿不到路径，点击被 preventDefault 吞掉后毫无反应。 */
    assert.strictEqual(sandbox.messageArtifactAbsPath('C:/secret/demo.html', ''), 'C:/secret/demo.html',
        '无工作区时绝对路径必须原样解析（只消 . / ..）');
    assert.strictEqual(sandbox.messageArtifactAbsPath('file:///C:/secret/demo.html', ''), 'C:/secret/demo.html');
    assert.strictEqual(sandbox.messageArtifactAbsPath('C:/secret/../demo.html', ''), 'C:/demo.html');
    assert.strictEqual(sandbox.messageArtifactAbsPath('file:///etc/passwd', ''), '/etc/passwd');
    assert.strictEqual(sandbox.messageArtifactAbsPath('file://server/share/a.html', ''), '',
        'UNC 远端主机不在本机文件系统里，不得开文件夹');
    assert.strictEqual(sandbox.messageArtifactAbsPath('mailto:a@b.com', ''), '',
        '其它协议不是本机路径');
    assert.strictEqual(sandbox.messageArtifactAbsPath('out/a.html', ''), '',
        '相对路径没有工作区根无法定位');

    assert.ok(!/<\s*video[\s>]/.test(src.slice(start, end)), '消息分类不得生成内嵌 video 标签');
    /* 桥名必须是真实存在的那个：window.__gworkIpc 全仓不存在，用了就是死回退 */
    assert.match(src, /window\.__GOURD_IPC__/, '打开文件夹必须走真实存在的 __GOURD_IPC__ 桥');
    assert.ok(!/__gworkIpc/.test(src), '__gworkIpc 不存在（ipc_bridge.rs 注入的是 __GOURD_IPC__）');
});

/* 【codereview 回归】点击被守卫 preventDefault 之后，每个分支都必须有可见出路：
   要么预览、要么开所在文件夹、要么进失败页 —— 绝不能「点了毫无反应」。
   旧实现有三处静默：① 无 root 的 artifact 直接 return false；② artifact-miss 拿不到
   绝对路径（normalizeArtifactPath 无 root 时对绝对路径一律判空）→ revealArtifact 也
   false；③ openArtifactPreview 宿主不存在时返回 undefined，却被当成「已处理」。 */
test('消息链接点击：任何分支都不得静默失败', () => {
    const src = readSrc('js/app-message.js');
    const start = src.indexOf('var MESSAGE_MEDIA_EXTS');
    const end = src.indexOf('window.classifyMessageLink', start);
    const sandbox = { window: {}, console: console };
    vm.createContext(sandbox);
    vm.runInContext(src.slice(start, end)
        + '\nthis.openMessageLinkPreview = openMessageLinkPreview;'
        + '\nthis.messagePreviewRoot = messagePreviewRoot;', sandbox);
    const open = sandbox.openMessageLinkPreview;
    const calls = [];
    const reset = () => {
        calls.length = 0;
        sandbox.window.__GOURD_IPC__ = {
            openLocalFolder: (p) => { calls.push(['folder', p]); return Promise.resolve(); }
        };
        sandbox.window.showMessageLinkError = () => { calls.push(['error']); return true; };
        sandbox.window.openMessageWebPreview = (info) => { calls.push(['web', info.url]); return true; };
    };

    /* ① 无工作区根的相对产物：旧实现直接 return false（守卫已 preventDefault → 死点击）。
       filer 的 effective_root 在 root 为空时回落内核工作区（core/src/server/filer_api.rs），
       所以必须照常预览。 */
    reset();
    sandbox.window.openArtifactPreview = (...a) => { calls.push(['preview', a[0], a[2]]); return undefined; };
    assert.strictEqual(open({ action: 'artifact', path: 'out/a.html', kind: 'html' }), true);
    assert.deepStrictEqual(calls, [['preview', 'out/a.html', '']], '无 root 也必须进 filer 预览');

    /* ② 预览宿主没接上（openArtifactPreview 返回 false）→ 必须继续回退，不能当「已处理」 */
    reset();
    sandbox.window.openArtifactPreview = () => false;
    open({ action: 'artifact', path: 'out/a.html', kind: 'html' });
    assert.deepStrictEqual(calls, [['error']], '宿主缺失必须给出可见失败页');

    /* ③ 工作区外的绝对路径：必须真的打开所在文件夹（旧实现拿不到路径 → 静默） */
    reset();
    assert.strictEqual(open({ action: 'artifact-miss', url: 'file:///C:/secret/demo.html', path: 'C:/secret/demo.html' }), true);
    assert.deepStrictEqual(calls, [['folder', 'C:/secret']]);

    /* ④ 不可预览的本机文件（.zip / .py）→ 开所在文件夹，不再吞成 external */
    reset();
    assert.strictEqual(open({ action: 'local-file', url: 'file:///C:/work/a.zip', path: 'C:/work/a.zip' }), true);
    assert.deepStrictEqual(calls, [['folder', 'C:/work']]);

    /* ⑤ 盘符根：folder 必须是 `C:/`（Rust is_absolute 对 `C:` 判 false） */
    reset();
    open({ action: 'local-file', url: 'C:/a.zip', path: 'C:/a.zip' });
    assert.deepStrictEqual(calls, [['folder', 'C:/']]);

    /* ⑥ 危险协议：明确「已处理」，绝不落到默认导航 */
    reset();
    assert.strictEqual(open({ action: 'block', url: 'javascript:alert(1)' }), true);
    assert.deepStrictEqual(calls, [], 'block 不得打开任何东西');

    /* ⑦ IPC 桥拒绝（目录不存在 / 非绝对路径）→ 必须补一个可见失败页 */
    reset();
    sandbox.window.__GOURD_IPC__ = { openLocalFolder: () => Promise.reject(new Error('not a directory')) };
    open({ action: 'local-file', url: 'C:/work/a.zip', path: 'C:/work/a.zip' });
    return new Promise((resolve) => setTimeout(() => {
        assert.deepStrictEqual(calls, [['error']], 'Rust 侧拒绝时必须给失败页');
        resolve();
    }, 0));
});

test('app-ui.js 守卫：除 external / ignore 外一律接管，本机路径不得退回默认导航', () => {
    const guard = readSrc('js/app-ui.js');
    /* 旧实现只对 `external + file:` 补 preventDefault，而裸盘符路径 / 不可预览本机文件
       走的是 external（默认导航）→ 壳层拒绝 → 静默无反应。现在分类已把它们拆成
       artifact-miss / local-file，守卫必须对所有非 external/ignore 动作 preventDefault。 */
    assert.match(guard, /previewInfo\.action !== 'external' && previewInfo\.action !== 'ignore'/,
        '守卫必须对除 external / ignore 外的全部分类接管');
    assert.ok(!/revealMessageArtifact/.test(guard),
        '守卫不得再保留死引用（该全局已随 local-file 分类删除）');
    const git = readSrc('js/app-gitdiff.js');
    assert.match(git, /window\.showMessageLinkError\s*=/, '必须有可见失败页出口');
    const at = git.indexOf('function showMessageLinkError');
    assert.ok(at > 0, '缺少 showMessageLinkError');
    assert.match(git.slice(at, at + 800), /showPreviewMsg\([\s\S]*?,\s*true\)/,
        '失败页必须走错误占位（禁 toast）');
});
