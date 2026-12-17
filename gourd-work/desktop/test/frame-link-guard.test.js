/* iframe 外链守卫契约（2026-12-10 用户报障「内容区点链接在应用窗口打开，界面被遮挡且退不出去」）
 *
 * ── 缺陷机制 ────────────────────────────────────────────────────────
 * 内容区 HTML 预览是 `<iframe sandbox="allow-scripts" srcdoc=…>`：
 *   1. app-ui.js 的 EXTERNAL-LINK-GUARD 挂在主 document 上，iframe 有自己的 document，
 *      主文档事件不经过它 → 预览页里的 <a href> 点击 = iframe 自己导航，外部网页顶进预览框；
 *   2. sandbox 无 allow-popups → window.open 被静默拦死，连另开窗口的退路都没有；
 *   3. iframe 内无后退按钮 → 导航过去就卡死退不出来。
 *
 * ── 本测试锁什么 ────────────────────────────────────────────────────
 * A. 注入面：守卫脚本进 srcdoc（且不破坏 doctype/不产生怪异模式）；
 * B. 注入脚本本身：capture 拦截 + preventDefault + stopPropagation + postMessage，
 *    并放行 #锚点 / javascript: / download / 空 href；
 * C. 父窗口只放行绝对外部 http(s)，内部/回环/危险协议一律丢弃；
 * D. 消息来源校验：token 不匹配 / 非本 frame 一律丢弃；
 * E. 被页面脚本导航走的 iframe 会被原始 HTML 复原（用户永远退得出去）；
 * F. 两处消费方（app-message.js / app-gitdiff.js）确实接了 install()。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const GUARD_PATH = path.join(UI, 'js', 'frame-link-guard.js');
const guardSrc = fs.readFileSync(GUARD_PATH, 'utf8').replace(/^\uFEFF/, '');

/* 在纯净沙箱里加载守卫模块（UMD：module.exports 生效，window 走 global）。
   手势记账已实锤**只能放在帧内**（真机实测 iframe 内的 pointerdown 不会冒泡到宿主文档），
   所以这里不再模拟主文档记账，而是让 loadGuard 暴露「注入脚本」的执行环境：
   - guard.injectedDoc(token)：把 injectInto 产物里的脚本真实跑在一个模拟 iframe 文档里，
     返回 { win, posted, clickHandlers }，clicks 走真实 capture 分发；
   - guard.clickFrame(token, evOpts)：在帧内分发一次 click（pointerdown→click），
     等价于用户在预览框里真点了一下，再触发消息即带真实手势。 */
function loadGuard(hostname) {
    const opened = [];
    const listeners = { message: [] };
    const sandbox = {
        module: { exports: {} },
        console,
        location: { hostname: hostname || 'tauri.localhost' },
        URL,
        Date,
        Math,
        Uint32Array,
        window: {
            addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
            open(url, target, features) { opened.push({ url, target, features }); return null; },
        },
    };
    sandbox.window.window = sandbox.window;
    vm.runInNewContext(guardSrc, sandbox, { timeout: 2000 });
    return { api: sandbox.module.exports, opened, listeners, sandbox };
}

/* 把模块产出的注入脚本放进一个模拟 iframe 文档里真实执行 */
function makeFrameEnv(api, token) {
    const posted = [];
    const clickHandlers = [];
    const gestureHandlers = [];
    const fakeDoc = {
        addEventListener(type, fn, cap) {
            if (type === 'click') clickHandlers.push({ fn, cap });
            else gestureHandlers.push({ type, fn, cap });
        },
    };
    const win = {
        document: fakeDoc,
        parent: { postMessage(msg, origin) { posted.push({ msg, origin }); } },
        open() { return null; },
    };
    win.window = win;
    const full = api.injectInto('<p>x</p>', token);
    const code = full.slice(full.indexOf('<script>') + 8, full.lastIndexOf('</script>'));
    vm.runInNewContext(code, { window: win, document: fakeDoc }, { timeout: 2000 });
    return { win, posted, clickHandlers, fakeDoc, gestureHandlers };
}

function fireFrameGesture(env) {
    /* 真实浏览器里 click 前必有 pointerdown/mousedown：按顺序分发 */
    for (const h of env.gestureHandlers) h.fn({ type: h.type });
}

function fireFrameClick(env, anchor, evOpts) {
    let prevented = false;
    let stopped = false;
    const o = evOpts || {};
    const ev = {
        target: anchor,
        button: typeof o.button === 'number' ? o.button : 0,
        ctrlKey: !!o.ctrlKey, shiftKey: !!o.shiftKey,
        altKey: !!o.altKey, metaKey: !!o.metaKey,
        defaultPrevented: !!o.defaultPrevented,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
    };
    /* 真实浏览器里 click 前必有 pointerdown/mousedown：默认先分发帧内输入记账
       （与 D2 手势测试的语义一致），可用 gesture:false 显式模拟「无输入」。 */
    if (o.gesture !== false) {
        for (const h of env.gestureHandlers) h.fn({ type: h.type });
    }
    env.clickHandlers.forEach(h => h.fn(ev));
    return { prevented, stopped };
}

/* 最小 iframe 桩：记录 srcdoc 写入与 load 监听。
   注意 `install()` 只**返回**注入后的 html，由调用方赋给 frame.srcdoc（消费方就是这么写的），
   故桩里用 `applyInstalled()` 模拟消费方那次赋值。 */
function makeFrame() {
    const frame = {
        isConnected: true,
        srcdoc: null,
        _loadHandlers: [],
        contentWindow: { id: 'frame-win' },
        addEventListener(type, fn) { if (type === 'load') this._loadHandlers.push(fn); },
        fireLoad() { this._loadHandlers.forEach(fn => fn()); },
        /* 消费方把 install() 的返回值写进 srcdoc */
        applyInstalled(injected) { this.srcdoc = injected; return injected; },
    };
    return frame;
}

function tokenOf(frame) {
    const m = /var T='([^']+)'/.exec(String(frame.srcdoc || ''));
    assert.ok(m, 'srcdoc 里应含注入守卫的 token');
    return m[1];
}

/* ── A. 注入面 ─────────────────────────────────────────────────── */

test('injectInto：守卫脚本进 <head>，且不把文档踢进怪异模式', () => {
    const { api } = loadGuard();
    const out = api.injectInto('<!doctype html><html><head><title>x</title></head><body>y</body></html>', 'TOK');
    assert.match(out, /^<!doctype html>/i, 'doctype 必须保持在最前（前置 <script> 会触发怪异模式）');
    assert.ok(out.includes('<script>'), '守卫脚本必须注入');
    assert.ok(out.indexOf('<script>') < out.indexOf('<title>'), '脚本应落在 <head> 内');
    assert.ok(out.includes("var T='TOK'"), 'token 必须写进注入脚本');
    assert.ok(!/<\/script>\s*<\/script>/.test(out), '不得产生空的 script 对');
});

test('injectInto：无 <head>/<html> 时前置注入，script 不被内容截断', () => {
    const { api } = loadGuard();
    const out = api.injectInto('<div>hi</div>', 'TOK');
    assert.ok(out.startsWith('<script>'), '无 head/html 时前置注入');
    assert.ok(out.includes('<div>hi</div>'), '原内容必须完整保留');
    // 注入脚本内部不得出现会提前闭合自身的字面量
    const injected = out.slice(0, out.indexOf('<div>'));
    assert.equal((injected.match(/<\/script>/gi) || []).length, 1, '注入脚本只能有一个闭合标签');
});

/* ── B. 注入脚本行为（在模拟的 iframe 文档里真实执行） ───────────── */

function makeInjectedEnv(token) {
    return makeFrameEnv(loadGuard().api, token);
}

function makeAnchor(href, opts) {
    const o = opts || {};
    const a = {
        nodeType: 1,
        /* 真实 DOM 里 a.href 是**解析后的绝对地址**：相对 href 在 srcdoc（baseURI 继承
           宿主）下会解析到应用自己的源上。桩必须模拟这一点，否则「相对链接被误当外链」
           这类缺陷在单测里永远看不见（真机实测 a.href=http://127.0.0.1:port/sub.html）。 */
        href: /^[a-z][a-z0-9+.-]*:/i.test(String(href || ''))
            ? href
            : (href ? 'http://127.0.0.1:18931/' + String(href).replace(/^\.?\//, '') : 'http://127.0.0.1:18931/'),
        getAttribute(n) { return n === 'href' ? href : null; },
        hasAttribute(n) { return n === 'download' ? !!o.download : false; },
        closest(sel) { return /^a\[href\]/.test(sel) ? a : null; },
        parentNode: null,
    };
    return a;
}

function fireClick(env, anchor, evOpts) {
    let prevented = false;
    let stopped = false;
    const o = evOpts || {};
    const ev = {
        target: anchor,
        button: typeof o.button === 'number' ? o.button : 0,
        ctrlKey: !!o.ctrlKey, shiftKey: !!o.shiftKey, altKey: !!o.altKey, metaKey: !!o.metaKey,
        defaultPrevented: !!o.defaultPrevented,
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
    };
    env.clickHandlers.forEach(h => h.fn(ev));
    return { prevented, stopped };
}

test('注入脚本：点击外部链接必须 preventDefault + stopPropagation 并 postMessage', () => {
    const env = makeInjectedEnv('TOK1');
    assert.equal(env.clickHandlers.length, 1, '必须注册 click 监听');
    assert.strictEqual(env.clickHandlers[0].cap, true, '必须是 capture 阶段');

    const r = fireClick(env, makeAnchor('https://aionlytest.example.com/check'));
    assert.strictEqual(r.prevented, true, 'iframe 绝不能自己导航');
    assert.strictEqual(r.stopped, true, '必须停止传播');
    assert.equal(env.posted.length, 1, '必须 postMessage 给父窗口');
    assert.strictEqual(env.posted[0].msg.__gourdFrameLink, 'TOK1', '消息须带签发 token');
    assert.match(env.posted[0].msg.url, /^https:\/\/aionlytest\.example\.com\/check$/);
});

test('注入脚本：#锚点 / javascript: / download / 空 href 一律放行（不误伤页内交互）', () => {
    const env = makeInjectedEnv('TOK2');
    for (const [href, opts] of [['#section', null], ['javascript:void(0)', null],
        ['https://x.example.com/f.zip', { download: true }], ['', null]]) {
        env.posted.length = 0;
        const r = fireClick(env, makeAnchor(href, opts));
        assert.strictEqual(r.prevented, false, JSON.stringify({ href, opts }) + ' 不应被拦截');
        assert.equal(env.posted.length, 0, JSON.stringify({ href, opts }) + ' 不应上报父窗口');
    }
});

test('注入脚本：相对链接（./x.html、/root.html、?q=1）放行，不当外链上报', () => {
    const env = makeInjectedEnv('TOKREL');
    for (const href of ['./sub.html', '/root.html', '?q=1', 'sub/deep.html', '../up.html']) {
        env.posted.length = 0;
        const r = fireClick(env, makeAnchor(href));
        assert.strictEqual(r.prevented, false, href + ' 是页内相对链接，不该被掐断');
        assert.equal(env.posted.length, 0, href + ' 解析到应用自身源，交系统浏览器只会开出打不开的地址');
    }
});

test('注入脚本：about:srcdoc#锚点 必须放行（沙箱 srcdoc 里点 #sec 的真实 href 形态）', () => {
    const env = makeInjectedEnv('TOKHASH');
    /* 真机实测：srcdoc 文档 URL 是 about:srcdoc，点 #sec 后浏览器把 href 解析成
       about:srcdoc#sec；若按「非 # 开头就接管」处理，页内锚点会被掐断且父窗口丢弃。 */
    for (const href of ['#sec', 'about:srcdoc#sec']) {
        env.posted.length = 0;
        const r = fireClick(env, makeAnchor(href));
        assert.strictEqual(r.prevented, false, href + ' 必须放行');
        assert.equal(env.posted.length, 0, href + ' 不该上报');
    }
});

test('注入脚本：非主键/修饰键点击与已 preventDefault 的点击一律不接管', () => {
    const env = makeInjectedEnv('TOKMOD');
    const url = 'https://ext.example.com/x';
    for (const o of [{ button: 1 }, { button: 2 }, { ctrlKey: true }, { shiftKey: true },
        { altKey: true }, { metaKey: true }, { defaultPrevented: true }]) {
        env.posted.length = 0;
        const r = fireClick(env, makeAnchor(url), o);
        assert.strictEqual(r.prevented, false, JSON.stringify(o) + ' 应保留原生/页面语义');
        assert.equal(env.posted.length, 0, JSON.stringify(o) + ' 不该上报');
    }
});

test('注入脚本：沙箱拦死的 window.open 改为转交父窗口（点「在浏览器打开」不再没反应）', () => {
    const env = makeInjectedEnv('TOK3');
    const ret = env.win.open('https://example.com/page');
    assert.strictEqual(ret, null);
    assert.equal(env.posted.length, 1);
    assert.strictEqual(env.posted[0].msg.url, 'https://example.com/page');
});

/* ── C. 父窗口 URL 白名单 ─────────────────────────────────────── */

test('safeExternalUrl：只放行绝对外部 http(s)', () => {
    const { api } = loadGuard('tauri.localhost');
    for (const ok of [
        'https://aionlytest.example.com/',
        'http://example.com/x?y=1',
        'https://tauri.localhost.evil.com/',   // 后缀伪装仍当外部
    ]) {
        assert.ok(api.safeExternalUrl(ok), '应放行: ' + ok);
    }
    for (const bad of [
        'javascript:alert(1)', 'data:text/html,<p>x', 'blob:abc', 'file:///C:/x.html',
        'mailto:a@b.c', 'tel:+100', 'vbscript:msgbox(1)', 'ms-msdt:/id',
        'http://localhost:8080/', 'http://127.0.0.1:49713/chat', 'http://[::1]:5173/',
        'http://127.0.0.2:8080/', 'http://127.1.2.3/', 'http://0.0.0.0:1420/',
        'http://foo.localhost:3000/', 'http://tauri.localhost/', 'https://x.tauri.localhost/index.html',
        '/relative/path', './x.html', '#anchor', '', '   ',
    ]) {
        assert.strictEqual(api.safeExternalUrl(bad), null, '必须丢弃: ' + bad);
    }
});

test('safeExternalUrl：同源地址必须丢弃（预览页相对链接会解析到应用自身源上）', () => {
    const { api } = loadGuard('gwork.local');
    assert.strictEqual(api.safeExternalUrl('https://gwork.local/page'), null);
    assert.ok(api.safeExternalUrl('https://other.example.com/page'));
});

/* ── D. 消息来源校验 + 打开动作 ────────────────────────────────── */

test('父窗口：token 不匹配 / 来源不是本 frame 的消息一律丢弃', () => {
    const { api, opened, listeners } = loadGuard();
    const frame = makeFrame();
    frame.applyInstalled(api.install(frame, '<p>x</p>'));
    assert.equal(listeners.message.length, 1, '必须只注册一个 message 监听');

    const onMessage = listeners.message[0];
    // 伪造 token
    onMessage({ data: { __gourdFrameLink: 'forged', url: 'https://evil.example.com/' }, source: frame.contentWindow });
    // 正确 token 但来源不是该 frame
    const token = tokenOf(frame);
    onMessage({ data: { __gourdFrameLink: token, url: 'https://evil.example.com/' }, source: { id: 'other' } });
    // 非对象 / 无 token
    onMessage({ data: 'hello' });
    onMessage({ data: null });
    assert.equal(opened.length, 0, '伪造消息绝不能打开外部窗口');
});

test('父窗口：帧内真实点击的外链消息打开系统浏览器（_blank + noopener），且 iframe 不导航', () => {
    const { api, opened, listeners } = loadGuard();
    const frame = makeFrame();
    frame.applyInstalled(api.install(frame, '<p>x</p>'));
    const token = tokenOf(frame);
    /* 帧内真实点击 → 注入脚本 postMessage（带真实手势）→ 父窗口打开 */
    const env = makeFrameEnv(api, token);
    fireFrameGesture(env);
    fireFrameClick(env, makeAnchor('https://aionlytest.example.com/check'));
    assert.equal(env.posted.length, 1, '帧内点击必须上报一次');
    for (const p of env.posted) {
        listeners.message[0]({ data: p.msg, source: frame.contentWindow });
    }
    assert.equal(opened.length, 1, '必须恰好打开一次');
    assert.strictEqual(opened[0].target, '_blank');
    assert.match(String(opened[0].features), /noopener/);
    assert.strictEqual(opened[0].url, 'https://aionlytest.example.com/check');
});

test('父窗口：合法 token 但 URL 是内部/危险协议时不打开', () => {
    const { api, opened, listeners } = loadGuard();
    const frame = makeFrame();
    frame.applyInstalled(api.install(frame, '<p>x</p>'));
    const token = tokenOf(frame);
    for (const url of ['javascript:alert(1)', 'http://127.0.0.1:49713/', 'file:///C:/x.html', '/rel']) {
        listeners.message[0]({
            data: { __gourdFrameLink: token, url, gesture: 1 },
            source: frame.contentWindow,
        });
    }
    assert.equal(opened.length, 0, '危险/内部地址一律不得交给外部打开');
});

/* ── D2. 用户手势门（真机实测：预览页能抠出自己的 token 伪造任意 URL） ──────── */

test('无用户手势时，即便 token 正确也不得打开系统浏览器（挡预览页脚本自发外链）', () => {
    const { api, opened, listeners } = loadGuard();
    const frame = makeFrame();
    frame.applyInstalled(api.install(frame, '<p>x</p>'));
    const token = tokenOf(frame);
    listeners.message[0]({
        data: { __gourdFrameLink: token, url: 'https://script-initiated.example.com/' },
        source: frame.contentWindow,
    });
    assert.equal(opened.length, 0, 'srcdoc 内容对页面脚本可读 → token 不是安全边界，必须靠用户手势门');
});

test('手势记账必须在**帧内**：注入脚本 capture pointerdown/mousedown/keydown（真机实测 iframe 内输入不冒泡到宿主）', () => {
    const { api } = loadGuard();
    const env = makeFrameEnv(api, 'TOKG');
    for (const type of ['pointerdown', 'mousedown', 'keydown']) {
        assert.ok(env.gestureHandlers.some(h => h.type === type), '必须在帧内记账 ' + type);
    }
    /* 帧内有输入 → 消息带 gesture=1；无输入（页面脚本自发）→ gesture=0 */
    env.posted.length = 0;
    fireFrameClick(env, makeAnchor('https://x.example.com/a'));
    assert.strictEqual(env.posted[0].msg.gesture, 1, '帧内真实输入后点击必须带手势证据');
    const fresh = makeFrameEnv(api, 'TOKG2');   // 新环境 = 从未有过输入
    fireFrameClick(fresh, makeAnchor('https://x.example.com/a'), { gesture: false });
    assert.strictEqual(fresh.posted[0].msg.gesture, 0, '无输入的自发上报不得带手势证据');
});

/* ── E. 被脚本导航走的 iframe 必须复原 ─────────────────────────── */

test('iframe 被页面脚本导航走（第二次 load）时用原始 HTML 复原，用户永远退得出去', () => {
    const { api } = loadGuard();
    const frame = makeFrame();
    const html = '<!doctype html><html><head></head><body><h1>orig</h1></body></html>';
    const injected = frame.applyInstalled(api.install(frame, html));
    assert.ok(injected.includes('h1'), '首次写入必须是注入守卫后的原内容');

    frame.fireLoad();   // 首次正常加载
    assert.equal(frame.srcdoc, injected, '首次 load 不得改动');

    // 模拟页面脚本把 iframe 导航到外部网页（点击拦不到这条路）
    frame.srcdoc = 'https://external.example.com/';
    frame.fireLoad();
    assert.strictEqual(frame.srcdoc, injected,
        '第二次 load 必须写回注入过守卫的内容：既不留宿外部网页（用户退得出去），也不让复原后的链接退回应用内打开');
    assert.ok(frame.srcdoc.includes('__gourdFrameLinkGuard'), '复原内容仍须带守卫');
});

test('已卸载的预览 frame 从注册表剔除（关闭预览后旧消息不再生效）', () => {
    const { api, opened, listeners } = loadGuard();
    const frame = makeFrame();
    frame.applyInstalled(api.install(frame, '<p>x</p>'));
    const token = tokenOf(frame);
    frame.isConnected = false;   // 预览被关闭
    listeners.message[0]({ data: { __gourdFrameLink: token, url: 'https://x.example.com/' }, source: null });
    assert.equal(opened.length, 0, '已卸载 frame 的消息必须忽略');
});

/* ── F. 消费方接入 ────────────────────────────────────────────── */

/* 断言只看**真实代码**：注释里本来就会写明「为什么不加 allow-popups」「location.href
   拦不到」，直接扫原文会误报。剥掉 /* *\/ 与 // 注释后再匹配。 */
function stripComments(src) {
    return String(src)
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

test('app-message.js toggleHtmlPreview：srcdoc 写入前必须过 frame-link-guard.install', () => {
    const src = fs.readFileSync(path.join(UI, 'js', 'app-message.js'), 'utf8').replace(/^\uFEFF/, '');
    const at = src.indexOf('function toggleHtmlPreview(');
    assert.ok(at > -1, '缺少 toggleHtmlPreview');
    const body = src.slice(at, src.indexOf('window.toggleHtmlPreview'));
    assert.match(body, /GourdFrameLinkGuard/, '必须接入 frame-link-guard');
    assert.match(body, /guard\.install\(frame,\s*html\)/, '必须 install(frame, html)');
    assert.match(body, /frame\.srcdoc\s*=\s*html/, 'srcdoc 写入必须落在 install 之后');
    const code = stripComments(body);
    // 沙箱不得加 allow-popups：弹窗由父窗口白名单接管，不由沙箱页自行发起
    assert.ok(!/allow-popups/.test(code), '预览沙箱不得开放 allow-popups');
    assert.ok(!/allow-same-origin/.test(code), '预览沙箱不得开放 allow-same-origin');
});

test('app-gitdiff.js renderArtifactPreview：html 分支必须过 frame-link-guard.install', () => {
    const src = fs.readFileSync(path.join(UI, 'js', 'app-gitdiff.js'), 'utf8').replace(/^\uFEFF/, '');
    const at = src.indexOf('function renderArtifactPreview(');
    assert.ok(at > -1, '缺少 renderArtifactPreview');
    const body = src.slice(at, src.indexOf('function openArtifactPreview('));
    assert.match(body, /GourdFrameLinkGuard/, '必须接入 frame-link-guard');
    assert.match(body, /guard\.install\(media,\s*payload\)/, 'html 分支必须 install(media, payload)');
    assert.match(body, /media\.srcdoc\s*=\s*payload/, 'srcdoc 写入必须落在 install 之后');
    const code = stripComments(body);
    assert.ok(!/allow-popups/.test(code), '预览沙箱不得开放 allow-popups');
    assert.ok(!/allow-same-origin/.test(code), '预览沙箱不得开放 allow-same-origin');
});

test('app-bootstrap.js：frame-link-guard.js 在消费方之前加载', () => {
    const src = fs.readFileSync(path.join(UI, 'js', 'app-bootstrap.js'), 'utf8').replace(/^\uFEFF/, '');
    const guardAt = src.indexOf("'/js/frame-link-guard.js'");
    assert.ok(guardAt > -1, 'APP_SCRIPTS 未登记 frame-link-guard.js');
    for (const consumer of ["'/js/app-message.js'", "'/js/app-gitdiff.js'"]) {
        const at = src.indexOf(consumer);
        assert.ok(at > guardAt, consumer + ' 必须排在 frame-link-guard.js 之后');
    }
});

test('守卫源码不含任何应用内导航回退（location 赋值等）', () => {
    const code = stripComments(guardSrc);
    assert.doesNotMatch(code, /location\s*\.\s*(href|assign|replace)\s*=/, '禁止退回应用内导航');
    assert.match(code, /window\.open\([^)]*_blank/, '必须走 window.open(_blank) 交系统浏览器');
    assert.match(code, /postMessage/, 'iframe 侧必须经 postMessage 上报父窗口');
    assert.match(code, /preventDefault/, 'iframe 侧必须 preventDefault 掐断自身导航');
});
