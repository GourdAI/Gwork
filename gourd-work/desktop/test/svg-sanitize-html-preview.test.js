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
    }
});
