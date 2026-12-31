/* 产物预览契约回归锁（2026-12 用户报障「直接预览图片、html 还是不展示」）
 *
 * ── 缺陷背景（硬证据）──────────────────────────────────────────────────
 * 1. 产物卡片（app-file-changes.js）只有「审查」= Monaco 源码 diff 与
 *    「打开」= Monaco 源码，AI 写出的 .html/.png 没有任何入口能看到渲染结果；
 *    图片行点击更是只弹一句 binary_notice toast 就结束。
 * 2. 内核 /web/chat/filer/raw 返回 **JSON 包 base64**（filer_api.rs 的 raw →
 *    Json<serde_json::Value>；实测运行中内核确认），而 app-code.js 旧实现把该
 *    URL 直接塞给 <img>/<iframe>/<audio>/<video> 的 src → 浏览器拿到
 *    application/json 必然解码失败 → 图片/PDF/音视频预览**全废**。
 *
 * ── 本测试锁什么 ────────────────────────────────────────────────────────
 * A. filer/raw 契约：预览一律 fetch 取 JSON → 用 data.dataUrl 渲染；
 *    任何「把 filer/raw URL 塞进 src=」的写法都判失败（防止回退）。
 * B. 内容区预览：openArtifactPreview 的 html 走 sandbox srcdoc（无
 *    allow-same-origin），root 透传，异步回调过代次门禁。
 * C. 卡片：可预览产物有「预览」入口，行点击不再对预览类文件弹 binary_notice。
 * D. 12 语言词条齐备。
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.join(__dirname, '..', 'ui');

function readSrc(rel) {
    return fs.readFileSync(path.join(UI, rel), 'utf8').replace(/^\uFEFF/, '');
}

/* 取某个函数体：从 `function name(` 到下一个同缩进的 `}` 之前。 */
function fnBody(src, name) {
    const at = src.indexOf('function ' + name + '(');
    assert.ok(at > -1, '缺少 function ' + name);
    const rest = src.slice(at);
    // 找到函数体起点（第一个 '{'）后按大括号配平截取
    let i = rest.indexOf('{');
    assert.ok(i > -1, name + ' 无函数体');
    let depth = 0;
    for (let j = i; j < rest.length; j++) {
        const ch = rest[j];
        if (ch === '{') depth++;
        else if (ch === '}') {
            depth--;
            if (depth === 0) return rest.slice(i, j + 1);
        }
    }
    throw new Error(name + ' 括号不配平');
}

/* ── A. filer/raw 契约 ─────────────────────────────────────────────── */

test('app-code.js showPreview：必须 fetch 取 JSON 再用 dataUrl，不得把 rawUrl 塞进 src', () => {
    const src = readSrc('js/app-code.js');
    const body = fnBody(src, 'showPreview');

    // 必须走 fetch + json()
    assert.match(body, /fetch\(/, 'showPreview 必须 fetch 取 JSON（内核 raw 返回 JSON 不是字节流）');
    assert.match(body, /\.json\(\)/, '必须解析 JSON 响应');
    // 必须取 data.dataUrl
    assert.match(body, /res\.data/, '必须读 res.data');
    assert.match(body, /dataUrl/, '必须用 data.dataUrl 渲染');

    // 回归锁：src 属性里绝不能出现 rawUrl(...) / url 变量直接拼进 src=
    // （旧实现的四种类型全是 src="' + url + '"）
    assert.ok(
        !/src="\s*'\s*\+\s*url\s*\+\s*'/.test(body),
        '禁止把 filer/raw 的 URL 直接拼进 src=（内核返回 application/json，图片/PDF/音视频必然解码失败）'
    );
    assert.ok(
        !/src="\s*'\s*\+\s*rawUrl\([^)]*\)\s*\+\s*'/.test(body),
        '禁止 src= 直接用 rawUrl()'
    );
    // 四种预览类型都保留（改成 DOM 构造后类名仍必须在）
    for (const tag of ['code-preview-img', 'code-preview-frame', 'code-preview-media']) {
        assert.ok(body.includes(tag), '预览类型丢失: ' + tag);
    }
    // 媒体 src 必须来自 dataUrl，且走 DOM 属性赋值（不拼 HTML）
    assert.match(body, /media\.src\s*=\s*dataUrl/, '媒体 src 必须来自 dataUrl 且用 DOM 属性赋值');
});

test('app-code.js：dataUrl 白名单 + 不拼进 innerHTML（注入面收口）', () => {
    const src = readSrc('js/app-code.js');
    assert.match(src, /SAFE_DATA_URL_RE\s*=/, '必须有 dataUrl 白名单正则');
    assert.match(src, /function isSafeDataUrl\(/, '必须有 isSafeDataUrl');
    const body = fnBody(src, 'showPreview');
    assert.match(body, /isSafeDataUrl\(d\.dataUrl\)/, '取数处必须过白名单');
    // 任何 dataUrl 都不允许拼进 HTML 字符串
    assert.ok(!/'\s*\+\s*dataUrl\s*\+\s*'/.test(body), '禁止把 dataUrl 拼进 HTML 字符串（属性截断风险）');
});

test('app-code.js 预览有请求代次：慢响应不得画回已关闭/已切换的预览层', () => {
    const src = readSrc('js/app-code.js');
    assert.ok(/var previewSeq\s*=/.test(src), '必须有预览请求代次变量 previewSeq');
    const body = fnBody(src, 'showPreview');
    assert.match(body, /seq !== previewSeq/, '异步回调必须校验代次');
    const hide = fnBody(src, 'hidePreview');
    assert.match(hide, /previewSeq\+\+/, 'hidePreview 必须作废在途预览请求');
});

test('app-code.js previewLoadFailed：占位必须显式可见（历史缺陷：只写 innerHTML 不改 display）', () => {
    const src = readSrc('js/app-code.js');
    const body = fnBody(src, 'previewLoadFailed');
    assert.match(body, /display\s*=\s*'flex'/, '失败占位必须把宿主设为可见，否则静默空白');
});

/* ── B. 内容区预览（app-gitdiff.js）───────────────────────────────── */

test('app-gitdiff.js openArtifactPreview：html 走 sandbox srcdoc 且无 allow-same-origin', () => {
    const src = readSrc('js/app-gitdiff.js');
    const render = fnBody(src, 'renderArtifactPreview');
    assert.match(render, /createElement\('iframe'\)/, 'html 预览必须建 iframe');
    assert.match(render, /setAttribute\('sandbox',\s*'allow-scripts'\)/, 'iframe 必须 sandbox=allow-scripts');
    assert.ok(
        !/setAttribute\(\s*'sandbox'[^)]*allow-same-origin/.test(render),
        '禁止 allow-same-origin（不透明 origin 是隔离承重墙）'
    );
    // srcdoc 必须用属性赋值而非字符串拼接（内容含 " 会截断属性）
    assert.match(render, /media\.srcdoc\s*=\s*payload/, '必须用 srcdoc 属性赋值渲染 html');
    // 注入面收口：dataUrl 一律 DOM 属性赋值，不拼 HTML
    assert.match(render, /media\.src\s*=\s*payload/, '媒体 src 必须用 DOM 属性赋值');
    assert.ok(!/'\s*\+\s*payload\s*\+\s*'/.test(render), '禁止把 payload 拼进 HTML 字符串（属性截断/标签逃逸）');
    assert.match(render, /isSafeDataUrl\(payload\)/, '渲染前必须过 dataUrl 白名单');
});

test('app-gitdiff.js 预览媒体 error 回调必须过代次门禁（code review 抓到的错位）', () => {
    const src = readSrc('js/app-gitdiff.js');
    const render = fnBody(src, 'renderArtifactPreview');
    assert.match(render, /addEventListener\('error'/, '必须监听媒体失败');
    assert.match(render, /viewerStale\(gen\)/, 'error 回调必须过代次门禁，否则慢失败会盖掉用户后来切到的内容');
});

test('app-gitdiff.js 预览 URL 统一过 __gworkApiUrl（与 app-code.js 同纪律）', () => {
    const src = readSrc('js/app-gitdiff.js');
    const raw = fnBody(src, 'artifactRawUrl');
    const read = fnBody(src, 'artifactReadUrl');
    assert.match(raw, /apiUrl\(/, 'artifactRawUrl 必须过 __gworkApiUrl');
    assert.match(read, /apiUrl\(/, 'artifactReadUrl 必须过 __gworkApiUrl');
    assert.match(src, /function apiUrl\(/, '必须有 apiUrl 兜底封装');
});

test('app-gitdiff.js openArtifactPreview：html 走 filer/read，其余走 filer/raw 取 dataUrl', () => {
    const src = readSrc('js/app-gitdiff.js');
    const open = fnBody(src, 'openArtifactPreview');
    assert.match(open, /artifactReadUrl\(path, rootOverride\)/, 'html 必须走 filer/read 取文本');
    assert.match(open, /artifactRawUrl\(path, rootOverride\)/, '其余类型必须走 filer/raw 取 dataUrl');
    // root 透传：产物 path 相对会话根，不传 root 必然 404
    assert.match(open, /rootOverride/, '必须透传会话工作区根');
    // 代次门禁
    assert.match(open, /beginViewerRequest\(\)/, '必须开启代次');
    assert.match(open, /viewerStale\(gen\)/, '异步回调必须过代次门禁');
    assert.match(open, /failPreview\(/, '取数失败必须走 failPreview（渲染失败页 + 回调 onFailed），不能只停在失败页');
    // 互斥：不得残留上一次的 Monaco model 或预览
    assert.match(open, /releaseFileViewerModel\(\)/, '必须释放文件查看器 model');
    assert.match(open, /releaseDiffViewerModels\(\)/, '必须释放 diff model');
    assert.match(open, /clearArtifactPreview\(\)/, '必须清空上一次预览');
});

test('app-gitdiff.js 四宿主两两互斥：含 renderRunList（code review 抓到的残留）', () => {
    const src = readSrc('js/app-gitdiff.js');
    assert.ok(src.includes('gitViewerPreviewHost'), '缺少预览宿主引用');
    assert.ok(readSrc('code.html').includes('id="gitViewerPreviewHost"'), 'code.html 缺预览宿主节点');

    const msg = fnBody(src, 'showViewerMsg');
    assert.match(msg, /clearArtifactPreview\(\)/, '消息占位必须清掉预览（否则 iframe 残留叠在一起）');
    const fileRender = fnBody(src, 'renderFileContentMonaco');
    assert.match(fileRender, /clearArtifactPreview\(\)/, '文件查看器渲染必须清预览');
    const diffRender = fnBody(src, 'renderViewerDiffMonaco');
    assert.match(diffRender, /clearArtifactPreview\(\)/, 'diff 渲染必须清预览');
    const close = fnBody(src, 'closeDiffViewer');
    assert.match(close, /clearArtifactPreview\(\)/, '关闭查看器必须卸载预览（动画/音视频要停）');
    const runList = fnBody(src, 'renderRunList');
    assert.match(runList, /clearArtifactPreview\(\)/, '轮文件列表必须清预览（否则 iframe 叠在列表上）');
});

test('扩展名表 ⊆ 内核 mime_of 覆盖集（内核不认的扩展名会拿到 octet-stream 静默白屏）', () => {
    // 内核 filer.rs mime_of 的权威覆盖集（dataUrl 的 mime 由它决定）
    const KERNEL = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
        'pdf', 'mp3', 'wav', 'mp4', 'webm']);
    // html 走 filer/read 取文本 → srcdoc，不受 mime_of 约束，单独放行
    const READ_BASED = new Set(['html', 'htm', 'xhtml']);

    for (const [file, tableName] of [['js/app-gitdiff.js', 'ARTIFACT_PREVIEW_KINDS'],
                                     ['js/app-code.js', 'PREVIEW_KINDS']]) {
        const src = readSrc(file);
        const at = src.indexOf('var ' + tableName);
        assert.ok(at > -1, file + ' 缺 ' + tableName);
        const table = src.slice(at, src.indexOf('};', at));
        const exts = [...table.matchAll(/([a-z0-9]+)\s*:\s*1/g)].map(m => m[1]);
        assert.ok(exts.length > 0, file + ' 表为空');
        for (const ext of exts) {
            assert.ok(KERNEL.has(ext) || READ_BASED.has(ext),
                file + ' 的 ' + tableName + ' 含内核 mime_of 不认的扩展名 "' + ext
                + '" → dataUrl 会是 application/octet-stream，必然解码失败且不抛 error（静默白屏）');
        }
        // 反向：avif/ogg/m4a/aac/flac 这类「浏览器支持但内核不认」必须不在表内
        for (const bad of ['avif', 'ogg', 'm4a', 'aac', 'flac']) {
            assert.ok(!exts.includes(bad), file + ' 不得包含内核不认的 ' + bad);
        }
    }
});

test('CSP：frame-src 必须放行 data:（PDF 预览走 data: URL，否则被 CSP 阻断且静默白屏）', () => {
    const conf = fs.readFileSync(path.join(__dirname, '..', 'src-tauri', 'tauri.conf.json'), 'utf8');
    const frames = [...conf.matchAll(/frame-src([^;]*)/g)].map(m => m[1]);
    assert.ok(frames.length >= 1, 'tauri.conf.json 缺 frame-src');
    for (const f of frames) {
        assert.match(f, /\bdata:/, 'frame-src 必须含 data:（PDF 预览用 data:application/pdf;base64）');
    }
    // img-src / media-src 同样必须放行 data:
    for (const directive of ['img-src', 'media-src']) {
        const m = conf.match(new RegExp(directive + '([^;]*)'));
        assert.ok(m, '缺 ' + directive);
        assert.match(m[1], /\bdata:/, directive + ' 必须含 data:');
    }
});

/* ── C. 产物卡片预览入口（app-file-changes.js）─────────────────────── */

test('app-file-changes.js：可预览产物有「预览」按钮，且行点击走预览而非 binary_notice', () => {
    const src = readSrc('js/app-file-changes.js');
    const row = fnBody(src, 'buildRow');

    // 预览按钮
    assert.match(row, /actionButton\('preview'/, '可预览产物必须渲染「预览」按钮');
    assert.match(row, /canPreviewFile\(file\)/, '按钮渲染必须过 canPreviewFile 判定');
    assert.match(row, /openPreview\(sess, file\)/, '按钮点击必须走 openPreview');
    // 行点击：可预览产物优先预览
    assert.match(row, /if \(canPreviewFile\(current\)\) \{ openPreview\(sess, current\); return; \}/,
        '行点击对可预览产物必须走预览（点一行 html 是想看动画，不是看源码 diff）');
});

test('app-file-changes.js：可预览性计入行签名 + 已删除文件不给预览', () => {
    const src = readSrc('js/app-file-changes.js');
    const sig = fnBody(src, 'rowSignature');
    assert.match(sig, /canPreviewFile\(file\)/, '行签名必须计入可预览性（changeType 变化时需重建行）');
    const can = fnBody(src, 'canPreviewFile');
    assert.match(can, /'DELETED'/, '已删除文件不在磁盘上，不给预览按钮');
});

test('app-file-changes.js：预览入口复用 app-gitdiff 的扩展名判定，且函数缺失时不给按钮', () => {
    const src = readSrc('js/app-file-changes.js');
    const kind = fnBody(src, 'previewKindOf');
    assert.match(kind, /typeof window\.artifactPreviewKind !== 'function'/, '判定函数缺失时必须安全回退');
    assert.match(kind, /return null/, '回退必须返回 null（不给按钮）');
    assert.ok(src.includes('window.openArtifactPreview'), '必须调用 openArtifactPreview');
});

/* ── D. 词条 ───────────────────────────────────────────────────────── */

test('12 语言词条齐备：file_changes.preview / preview_unsupported / preview_empty / preview_failed', () => {
    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(x => x.endsWith('.json'));
    assert.equal(files.length, 12, 'locale 数量应为 12');
    for (const f of files) {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8').replace(/^\uFEFF/, ''));
        const fc = j.file_changes;
        assert.ok(fc, f + ' 缺 file_changes');
        for (const k of ['preview', 'preview_unsupported', 'preview_empty', 'preview_failed']) {
            assert.ok(typeof fc[k] === 'string' && fc[k].length > 0, f + ' 缺 file_changes.' + k);
        }
    }
});

test('app-gitdiff.js 外链 iframe 必须常驻「在浏览器打开」回退', () => {
    const src = readSrc('js/app-gitdiff.js');
    const open = fnBody(src, 'openMessageWebPreview');
    assert.match(open, /git-viewer-preview-fallback/, '外链预览必须有失败回退按钮');
    /* 【为什么必须是常驻而不是「探测到空白才露出」】
       站点用 X-Frame-Options / CSP frame-ancestors 拒绝嵌入时，Chromium 在 iframe 里
       渲染跨源错误页：父文档读 contentDocument 抛 SecurityError（只能 catch 掉），
       iframe 也不派发 error 事件 —— 任何「探测后露出」的实现都会落空，被拒站点永远
       空白且无出路。按钮常驻是唯一不依赖探测的形态。 */
    assert.ok(!/fallback\.hidden\s*=/.test(open), '回退按钮不得靠探测切换显隐（探测在跨源错误页上一律落空）');
    assert.match(open, /openExternalUrl|window\.open\(/, '回退必须交系统浏览器，不得留在应用内空白 iframe');
    assert.ok(!/GourdDesktop\.openExternal/.test(open),
        '壳上不存在 GourdDesktop 这个对象（桥是 window.__GOURD_IPC__），写了就是死代码');
    /* 直链媒体加载失败必须显式报错，且过代次门禁 */
    assert.match(open, /addEventListener\('error'/, '直链媒体失败必须显式报错，不能静默白屏');
    assert.match(open, /viewerStale\(gen\)/, '慢失败不得盖掉用户后来切到的内容');
});

test('app-gitdiff.js 预览失败的每条分支都必须回调 onFailed（否则「打开所在文件夹」回退断链）', () => {
    const src = readSrc('js/app-gitdiff.js');
    const open = fnBody(src, 'openArtifactPreview');
    const fail = fnBody(src, 'failPreview');
    assert.match(fail, /onFailed/, '统一失败出口必须回调 onFailed');
    /* 所有失败分支都改走 failPreview：空文件、dataUrl 不合格、filer 报错、扩展名不支持 */
    const failCalls = (open.match(/failPreview\(/g) || []).length;
    assert.ok(failCalls >= 4, '至少 4 条失败分支必须走 failPreview，实际 ' + failCalls);
    assert.ok(!/showPreviewMsg\([^)]*,\s*true\)/.test(open),
        'openArtifactPreview 内不得再出现绕过 onFailed 的 showPreviewMsg(..., true)');
});

test('app.css：内容区预览宿主与媒体样式齐备', () => {
    const css = readSrc('css/app.css');
    for (const cls of ['.git-viewer-preview-host', '.git-viewer-preview-stage', '.git-viewer-preview-frame',
        '.git-viewer-preview-img', '.git-viewer-preview-media', '.git-viewer-preview-msg']) {
        assert.ok(css.includes(cls), '缺样式: ' + cls);
    }
});
