/* frame-link-guard.js — 预览 iframe 里的链接一律交给系统浏览器，绝不在应用窗口内打开
 *
 * 【缺陷背景（2026-12-10 用户报障：内容区点链接在应用窗口里打开，界面被遮挡且退不出去）】
 * 内容区的 HTML 预览（app-message.js 的 toggleHtmlPreview、app-gitdiff.js 的
 * renderArtifactPreview）用 `<iframe sandbox="allow-scripts" srcdoc=…>` 渲染 AI 产出的
 * 整页 HTML。它有两个致命特性叠加：
 *
 *   1. **父页面的外链守卫看不到 iframe 内部**。app-ui.js 的 EXTERNAL-LINK-GUARD 挂在
 *      主文档的 document capture 上，只对主文档的点击生效；iframe 有自己的 document，
 *      主文档的事件根本不经过它。于是预览页里的 `<a href="https://…">` 点击 = iframe
 *      自己导航，外部网页整页顶进预览框里 —— 用户看到的正是「在应用内打开、界面被遮挡」。
 *
 *   2. **沙箱没有 allow-popups，`window.open` 被浏览器静默拦死**，所以连「另开窗口」
 *      这条退路都没有；iframe 内也没有后退按钮，导航过去就卡在那里退不出来。
 *
 * 【本模块怎么修】
 *   - 往 srcdoc 的 HTML 里注入一段小脚本，在 **iframe 自己的 document** capture 阶段
 *     拦截锚点点击：preventDefault + stopPropagation（iframe 永不导航），然后把解析后
 *     的绝对地址 postMessage 给父窗口。
 *   - 父窗口（唯一可信侧）校验 token 与 URL：只对**绝对外部 http(s)** 调
 *     `window.open(url,'_blank','noopener,noreferrer')` —— 桌面壳已注册的 on_new_window
 *     会把它交给系统浏览器（src-tauri/src/external_link.rs → shell().open()），浏览器
 *     直连模式则开新标签。应用窗口与预览框都保持原样。
 *   - 附加保险：iframe 若被页面脚本自己导航（`location.href=…`，点击拦不到），
 *     父窗口在它第二次 load 时用原始 HTML 复原，用户永远退得出来。
 *
 * 【为什么不用 sandbox 加 allow-popups】那会让沙箱页自己弹窗，能否被壳层 on_new_window
 * 接住取决于 WebView2 对子框架弹窗的处理，且会放大「AI 产出页任意弹窗」的攻击面。
 * postMessage + 父窗口白名单校验是确定性的、可单测的。
 *
 * 【安全】iframe 是不透明 origin（sandbox 无 allow-same-origin），注入脚本拿不到宿主
 * cookie/storage/Tauri IPC；父窗口侧不信任消息内容，只认自己签发的 token，且只放行
 * 外部 http(s)（javascript:/data:/file:/blob:/同源与回环地址一律丢弃）。
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.GourdFrameLinkGuard = api;
})(typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    var TOKEN_KEY = '__gourdFrameLink';
    var frames = [];
    var listening = false;

    function randomToken() {
        /* token 不是安全边界（srcdoc 内容对页面脚本完全可读，它能自己抠出 token 伪造
           消息 —— 真机实测成立）。它只用于把消息归属到某个预览框，故用随机串即可。 */
        var rnd = '';
        try {
            if (typeof crypto !== 'undefined' && crypto && crypto.getRandomValues) {
                var buf = new Uint32Array(2);
                crypto.getRandomValues(buf);
                rnd = buf[0].toString(36) + buf[1].toString(36);
            }
        } catch (e) { rnd = ''; }
        if (!rnd) rnd = Math.floor(Math.random() * 1e9).toString(36) + Math.floor(Math.random() * 1e9).toString(36);
        return 'gf' + Date.now().toString(36) + rnd;
    }

    /* 注入到 srcdoc 里的脚本。
       - 只在 iframe 自己的 document 上监听，与主文档 guard 互不干扰；
       - 放行三种「页面自用」写法，避免把 AI 页面的页内交互点死：
         空 href（`<a href="">` 当按钮用）、`#…` 页内锚点、`javascript:` 伪协议；
       - `download` 属性保留原生语义，不接管。
       脚本里刻意不出现 `</script>` 字面量。 */
    var INJECTED = [
        "(function(){if(window.__gourdFrameLinkGuard)return;window.__gourdFrameLinkGuard=1;",
        "var T='__GW_TOKEN__';",
        "function send(u,g){try{window.parent.postMessage({__gourdFrameLink:T,url:String(u==null?'':u),gesture:g?1:0},'*');}catch(e){}}",
        /* 用户手势证据必须由**帧内**产生：真机实测（Chromium/CDP 真实点击）iframe 内的
           pointerdown/mousedown **不会**传到宿主文档，主文档记账拿不到它。
           这里在帧内 capture 记账（pointerdown/mousedown/keydown），点击与 window.open
           上报时带上「短窗口内确有真实输入」的判定；父窗口据此拒绝页面脚本自发的外链。 */
        "var G=0;function note(){G=Date.now();}",
        "try{document.addEventListener('pointerdown',note,true);document.addEventListener('mousedown',note,true);document.addEventListener('keydown',note,true);}catch(eg){}",
        "function fresh(){return !!G&&(Date.now()-G)<1500;}",
        "function anchorOf(e){var t=e&&e.target;while(t&&t.nodeType!==1)t=t.parentNode;",
        "if(!t||typeof t.closest!=='function')return null;return t.closest('a[href],area[href]');}",
        "document.addEventListener('click',function(e){",
        "var a=anchorOf(e);if(!a)return;",
        "var raw='';try{raw=String(a.getAttribute('href')||'');}catch(err){}",
        "if(!raw)return;",
        /* 只认主键、无修饰键的点击：中键/Ctrl+点击是「后台新标签」的原生语义，
           与主文档 EXTERNAL-LINK-GUARD 的判定保持一致，不接管。 */
        "if(typeof e.button==='number'&&e.button!==0)return;",
        "if(e.ctrlKey||e.shiftKey||e.altKey||e.metaKey)return;",
        /* 页面自己已经 preventDefault（把 <a> 当按钮用的 SPA 写法）→ 不接管，
           否则会把人家的页内交互变成「跳系统浏览器」。 */
        "if(e.defaultPrevented)return;",
        /* 页内锚点：#sec 放行；**about:srcdoc#sec 也必须放行** —— 沙箱 srcdoc 文档的
           URL 就是 about:srcdoc，点 #sec 后浏览器把 a.href 解析成 `about:srcdoc#sec`，
           若按「非 # 开头就接管」处理，页内跳转会被掐断、父窗口又因非 http(s) 丢弃
           → 锚点点了没反应（真机实测）。 */
        "if(raw.charAt(0)==='#')return;",
        "if(/^about:srcdoc#/i.test(raw))return;",
        "try{var ah0=String(a.href||'');if(ah0.indexOf('about:srcdoc#')===0)return;}catch(errh){}",
        "if(/^\\s*javascript:/i.test(raw))return;",
        "try{if(a.hasAttribute&&a.hasAttribute('download'))return;}catch(err2){}",
        /* 相对链接（./x.html、/root.html、?q=1）不是外链：srcdoc 的 baseURI 继承宿主，
           它们会解析到应用自己的源上（真机实测 a.href=http://127.0.0.1:port/sub.html）。
           交给系统浏览器只会开出一个打不开的地址，所以这里放行原生语义、不上报。
           判定用「显式协议」而非 a.href：不透明 origin 下 href 的解析结果不可靠。 */
        "if(!/^[a-z][a-z0-9+.-]*:/i.test(raw.trim()))return;",
        "var href='';try{href=String(a.href||'');}catch(err3){}",
        "e.preventDefault();e.stopPropagation();",
        "send(href||raw,fresh());",
        "},true);",
        /* 沙箱本就拦死 window.open（无 allow-popups），这里改为转交父窗口：
           页面脚本调用 window.open 也能跳到系统浏览器，而不是「点了没反应」。
           同样要求真实输入手势，避免页面脚本在后台自行往外抛 URL。 */
        "try{window.open=function(u){send(u,fresh());return null;};}catch(err4){}",
        "})();"
    ].join('');

    /* 把守卫脚本塞进 HTML：优先紧跟 <head>，其次 <html>，都没有就前置。
       不能一律前置——整页 HTML 以 <!doctype html> 开头时，在它前面插 <script>
       会把文档踢进怪异模式。 */
    function injectInto(html, token) {
        var src = String(html == null ? '' : html);
        var tag = '<script>' + INJECTED.replace('__GW_TOKEN__', token) + '<\/script>';
        var m = /<head[^>]*>/i.exec(src);
        if (m) return src.slice(0, m.index + m[0].length) + tag + src.slice(m.index + m[0].length);
        m = /<html[^>]*>/i.exec(src);
        if (m) return src.slice(0, m.index + m[0].length) + tag + src.slice(m.index + m[0].length);
        return tag + src;
    }

    /* 只放行「绝对外部 http(s)」：javascript:/data:/file:/blob:/mailto: 一律丢弃；
       同源、tauri.localhost、回环（内核与 dev server）也丢弃——预览页里的相对链接
       会解析到应用自己的源上，交给系统浏览器只会开出一个打不开的地址。 */
    function safeExternalUrl(raw) {
        var s = String(raw == null ? '' : raw).trim();
        if (!s) return null;
        var u;
        try {
            u = new URL(s);
        } catch (e) {
            return null;   // 非绝对地址（相对链接/非法串）直接丢
        }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        var host = String(u.hostname || '').toLowerCase();
        if (!host) return null;
        if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return null;
        /* 回环别名：localhost 不止一个字面量。`127.0.0.2`/`0.0.0.0`/`*.localhost`
           在 Windows/Chromium 里同样打到本机（内核随机端口就在回环上），放行等于
           把「预览页里的链接」变成对本机服务的探测/请求。 */
        if (host === '0.0.0.0' || host === '[::]' || host === '::') return null;
        if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return null;
        if (host === 'localhost' || /\.localhost$/.test(host)) return null;
        if (host === 'tauri.localhost' || /\.tauri\.localhost$/.test(host)) return null;
        if (typeof location !== 'undefined' && location && location.hostname &&
            host === String(location.hostname).toLowerCase()) return null;
        return u.href;
    }

    function openExternal(url) {
        try { window.open(url, '_blank', 'noopener,noreferrer'); }
        catch (e) { /* 打不开也不能退回应用内导航，静默即可 */ }
    }

    function findEntry(token, source) {
        var hit = null;
        for (var i = frames.length - 1; i >= 0; i--) {
            var entry = frames[i];
            var frame = entry.frame;
            if (!frame || frame.isConnected === false) { frames.splice(i, 1); continue; }
            if (entry.token !== token) continue;
            if (source) {
                var cw = null;
                try { cw = frame.contentWindow || null; } catch (e) { cw = null; }
                if (cw && source !== cw) continue;
            }
            hit = entry;
        }
        return hit;
    }

    function onMessage(ev) {
        var d = ev && ev.data;
        if (!d || typeof d !== 'object') return;
        if (d[TOKEN_KEY] == null) return;
        /* 只认自己签发 token 的预览框：别的 iframe（如扫码授权页）伪造消息一律丢弃 */
        if (!findEntry(String(d[TOKEN_KEY]), ev.source)) return;
        var url = safeExternalUrl(d.url);
        if (!url) return;
        /* 【用户手势门】token 拦不住预览页自己：srcdoc 内容对页面脚本完全可读，它能抠出
           token 伪造任意 URL（真机实测能把任意外站塞进系统浏览器）。而「往 OS 抛 URL」
           有真实副作用（Windows 上 shell().open 走文件关联）。
           因此要求消息带上「帧内短窗口确有真实输入」的证据（注入脚本 capture 记账
           pointerdown/mousedown/keydown）。页面脚本在后台定时/循环 postMessage 一律拒绝。
           注意：手势记账不能放在主文档 —— 真机实测 iframe 内的 pointerdown 不冒泡到宿主。 */
        if (!d.gesture) return;
        openExternal(url);
    }

    function ensureListener() {
        if (listening) return;
        if (typeof window === 'undefined' || !window.addEventListener) return;
        listening = true;
        window.addEventListener('message', onMessage, false);
    }

    /* 在把 html 交给 frame.srcdoc 之前调用；返回**已注入守卫**的 html。
       调用方仍照常写 `frame.srcdoc = <返回值>`。 */
    function install(frame, html) {
        var original = String(html == null ? '' : html);
        if (!frame) return original;
        var entry = {
            frame: frame,
            token: randomToken(),
            injected: '',
            loads: 0,
            restoring: false
        };
        frames.push(entry);
        ensureListener();
        entry.injected = injectInto(original, entry.token);
        /* 页面脚本自己导航（location.href=…）点击拦不到；iframe 第二次 load 即判定为
           被导航走，写回**注入过守卫**的内容复原 → 预览框不可能停留在外部网页上（用户
           永远退得出去），且复原后链接仍然走系统浏览器，而不是退回应用内打开。 */
        if (typeof frame.addEventListener === 'function') {
            frame.addEventListener('load', function () {
                if (entry.restoring) { entry.restoring = false; return; }
                entry.loads++;
                if (entry.loads > 1) {
                    entry.restoring = true;
                    entry.loads = 1;
                    try { frame.srcdoc = entry.injected; } catch (e) { /* 节点已卸载则忽略 */ }
                }
            });
        }
        return entry.injected;
    }

    return {
        install: install,
        injectInto: injectInto,
        safeExternalUrl: safeExternalUrl,
        _reset: function () { frames.length = 0; listening = false; }
    };
});
