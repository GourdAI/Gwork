'use strict';
/**
 * 性能生命周期契约：这些断言不伪造真实 RSS，而是锁住「内存不会因为
 * 多会话/大图片而无界持有」所依赖的代码边界。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ui = path.resolve(__dirname, '..', 'ui');
const base = fs.readFileSync(path.join(ui, 'js', 'app-base.js'), 'utf8');
const history = fs.readFileSync(path.join(ui, 'js', 'app-history.js'), 'utf8');
const message = fs.readFileSync(path.join(ui, 'js', 'app-message.js'), 'utf8');
const stream = fs.readFileSync(path.join(ui, 'js', 'app-ui.js'), 'utf8');
const css = fs.readFileSync(path.join(ui, 'css', 'app.css'), 'utf8');
const appConversations = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'gourd-work-app', 'hooks', 'useConversations.ts'), 'utf8');

function block(src, start, end) {
    const a = src.indexOf(start);
    assert.ok(a >= 0, `missing block: ${start}`);
    const b = end ? src.indexOf(end, a + start.length) : src.length;
    assert.ok(!end || b > a, `missing block end: ${end}`);
    return src.slice(a, b < 0 ? src.length : b);
}

test('消息区使用浏览器级离屏跳过，但不 detach 历史行', () => {
    assert.match(css, /\.messages-inner\s*>\s*\.msg-row:not\(\.agent-live\)[\s\S]*?\{[\s\S]*?content-visibility:\s*auto/);
    assert.match(css, /contain-intrinsic-size:\s*auto\s+96px/);
    /* 契约原意：历史行不得被整体 detach/hidden。`:empty` 守卫只命中「一个子节点都没有」
       的空壳容器（它自带 40px padding，留着就是内容区下方那片空白），不会隐藏任何有内容的行，
       故显式白名单放行；除此之外任何针对 .messages-inner 的 display:none 仍然禁止。 */
    const cssWithoutEmptyGuard = css.replace(/\.messages-wrap\s*>\s*\.messages-inner:empty[^{}]*\{[^}]*\}/g, '');
    assert.doesNotMatch(cssWithoutEmptyGuard, /\.messages-inner[^{}]*display:\s*none/);
    assert.doesNotMatch(history, /removeChild\([^)]*msg-row|remove\(\)\s*;[^\n]*历史/);
});

test('空壳容器不得在内容区下方留白（2026-12-30 用户报障）', () => {
    /* 实测：#messagesWrap 下堆了 13 个参与布局且 childNodes=0 的 .messages-inner，
       每个靠 padding:28px 24px 12px 占 40px，合计 520px 空白堆在活动会话内容之后。 */
    assert.match(css, /\.messages-wrap\s*>\s*\.messages-inner:empty:not\(#scheduledRunView\)\s*\{\s*display:\s*none/);
    /* 定时任务宿主与真实容器同构同父节点、靠内联 display 自己显形，必须被 :not() 排除，
       而不是再写一条覆盖规则（覆盖会把它将来某刻的内联隐藏顶回 block）。 */
    assert.doesNotMatch(css, /#scheduledRunView:empty\s*\{/);
    /* 游离容器清扫：只摘「不属于任何会话且为空」的，scheduledRunView 与懒加载临时容器必须放行。
       「且为空」是安全边界 —— 刚 new 出来还没写进 sessionMap 的容器同样没登记，
       摘掉有内容的节点会丢正文。 */
    const prune = block(base, 'function pruneOrphanMessageContainers()', 'window.pruneOrphanMessageContainers');
    assert.match(prune, /el\.id === 'scheduledRunView'/);
    assert.match(prune, /data-lazy-turn-temp/);
    assert.match(prune, /registered\.indexOf\(el\)\s*>=\s*0/);
    /* 【codereview 2026-12-30 · P3】判空口径必须与 CSS `:empty` 对齐并补其盲区：
       CSS 对「只有空白文本节点」的容器不命中（实测照样占高），JS 必须把它当空壳摘掉；
       而不是简单地 childNodes.length > 0 就跳过。 */
    assert.match(prune, /if\s*\(!isVisuallyEmptyShell\(el\)\)\s*continue/);
    const emptyFn = block(base, 'function isVisuallyEmptyShell(el)', 'window.isVisuallyEmptyShell');
    assert.match(emptyFn, /nodeType === 1\)\s*return false/, '有元素子节点 → 不是空壳');
    assert.match(emptyFn, /nodeValue\.trim\(\) !== ''/, '有非空白文本 → 不是空壳');
    /* isVisuallyEmptyShell 是 evictInactiveSessions 的依赖，必须定义在它之前（显式顺序，不靠提升）。 */
    assert.ok(base.indexOf('function isVisuallyEmptyShell(el)') < base.indexOf('function evictInactiveSessions() {'),
        'isVisuallyEmptyShell 必须定义在 evictInactiveSessions 之前');
    /* 淘汰后的空壳 hide 用同一判定，两处口径不得分叉。 */
    const evict = block(base, 'function evictInactiveSessions() {', '/* 清扫 #messagesWrap');
    assert.match(evict, /isVisuallyEmptyShell\(shell\.container\)/);
    assert.doesNotMatch(evict, /childNodes\.length === 0/, '淘汰 hide 判定不得再用裸 childNodes 判空');
    assert.match(base, /pruneOrphanMessageContainers\(\);/);
    /* 【codereview 2026-12-30 · P1】历史加载落地（replayDoneCore）也必须触发清扫：
       evictInactiveSessions 只在 setActiveSession/切视图时跑，同会话内 loadMessages → replayDoneCore
       不经过它，空壳会一直等不到摘除。挂点必须：非隔离回放、走 idle（不抢翻页帧）。 */
    const historySrc = fs.readFileSync(path.join(__dirname, '../ui/js/app-history.js'), 'utf8');
    const rd = historySrc.indexOf('function replayDoneCore() {');
    assert.ok(rd >= 0, 'missing replayDoneCore');
    const replayDoneTail = historySrc.slice(rd, historySrc.indexOf('\n    }\n', rd));
    assert.match(replayDoneTail, /pruneOrphanMessageContainers/, 'replayDoneCore 必须触发游离空壳清扫');
    assert.match(replayDoneTail, /if\s*\(!isolatedReplay[^)]*pruneOrphanMessageContainers/, '清扫必须限定在非隔离回放');
});

test('实时行不会进入 content-visibility 规则，避免流式高度/跟随被估算值干扰', () => {
    assert.match(css, /\.msg-row:not\(\.agent-live\)/);
    assert.match(css, /\.msg-trace:not\(\.agent-live\)/);
});

test('会话淘汰会释放流式渲染器、附件 meta、预览 iframe 与后台任务节点', () => {
    const evictStart = base.indexOf('function evictInactiveSessions() {');
    assert.ok(evictStart >= 0, 'missing evictInactiveSessions');
    const evict = base.slice(evictStart);
    assert.match(evict, /discardSessionStreamMd\(sess\)/);
    assert.match(evict, /discardAttachmentMetaSession\(sess\.sessionId\)/);
    assert.match(evict, /disposePreviewIframes\(sess\.container\)/);
    assert.match(history, /GourdBgTasks\.removeSession\(entry\.sessionId\)/);
    assert.match(history, /GourdBgTasks\.removeSession\(entries\[c\]\.sessionId\)/);
});

test('会话淘汰必须清空变更卡宿主/卡片 DOM 缓存（detached 子树泄漏）', () => {
    /* 【2026-12-28 实测】renderer 私有内存 569MB 时 DOM 计数 184,389 节点，而文档内只有约
       57k 元素 + 23k 文本节点 —— 差额全是 detached 子树，持有者正是 SessionState._fchHosts /
       _fchCards（host → 气泡 → turn-compact-toggle 监听器闭包 → compactBubble context）。
       容器 empty() 后这两张表不清，被淘汰会话的整棵气泡子树永久驻留；实测三个已淘汰会话
       持有 16 个 detached 宿主，释放后节点数 184,389 → 109,702（-74,687 / -40%）。 */
    const evictStart = base.indexOf('function evictInactiveSessions() {');
    assert.ok(evictStart >= 0, 'missing evictInactiveSessions');
    const evict = base.slice(evictStart);
    assert.match(evict, /sess\._fchHosts\s*=\s*\{\}/, '淘汰会话必须清空 _fchHosts（否则钉住已摘下的气泡子树）');
    assert.match(evict, /sess\._fchCards\s*=\s*\{\}/, '淘汰会话必须清空 _fchCards（否则钉住已摘下的卡片与行节点）');
});

test('附件 meta 缓存有条目数和估算字节上限，并按会话清理', () => {
    /* 【2026-12-25 收紧】160/32MB → 60/8MB：缩略图 meta 含 base64 dataUrl，32MB 硬上限在
       长会话下是渲染进程里最大的单个有界大对象；缩略图只在消息可见时需要，LRU 未命中走一次
       meta 请求即可（与首次加载同价）。护栏随之锁新值，防止回退到旧上限。 */
    assert.match(message, /ATTACH_META_CACHE_MAX\s*=\s*60/);
    assert.match(message, /ATTACH_META_CACHE_MAX_BYTES\s*=\s*8\s*\*\s*1024\s*\*\s*1024/);
    assert.match(message, /attachMetaCacheBytes/);
    assert.match(message, /window\.discardAttachmentMetaSession\s*=\s*discardAttachmentMetaSession/);
    assert.match(message, /dropAttachMetaCacheKey\(keys\[i\]\)/);
    assert.match(message, /attachMetaSessionEpochs/);
    assert.match(message, /advanceAttachMetaSessionEpoch\(sid\)/);
    assert.match(message, /var batchEpoch\s*=\s*requestEpoch/);
    assert.match(message, /writeAttachMetaCache\(group\[n\]\.key, got, sid, batchEpoch\)/);
    assert.match(message, /getAttachMetaSessionEpoch\(sessionId\) !== epoch/);
    assert.match(message, /attachMetaInflightEpoch\[slot\.key\]\s*=\s*batchEpoch/);
    assert.match(message, /ATTACH_META_SESSION_EPOCH_MAX\s*=\s*256/);
    assert.match(message, /record\.inflight\s*===\s*0\s*&&\s*record\.used\s*<\s*oldestUsed/);
    assert.match(message, /retainAttachMetaSessionEpoch\(sid, batchEpoch\)/);
    assert.match(message, /releaseAttachMetaSessionEpoch\(sid, epochRecord\)/);
    assert.match(message, /if \(attachMetaInflight\[slot\.key\] === p\)/);
    const discard = block(message, 'function discardAttachmentMetaSession(sessionId)', 'window.discardAttachmentMetaSession');
    assert.doesNotMatch(discard, /delete attachMetaInflight\[/);
});

test('删除会话时附件缓存失效不依赖本地 session 容器是否仍存在', () => {
    const single = block(history, 'function deleteSession(idx)', '/* 历史分页配置');
    const invalidate = single.indexOf('discardAttachmentMetaSession(entry.sessionId)');
    const sessGuard = single.indexOf('if (sess) {');
    assert.ok(invalidate >= 0 && sessGuard >= 0 && invalidate < sessGuard,
        '单删必须先失效附件缓存，再按需清理 sessionMap 容器');
    const batch = block(history, "$(document).on('click', '.sidebar-section-clear-btn'", '/* 历史分页配置');
    const batchInvalidate = batch.indexOf('discardAttachmentMetaSession(entries[c].sessionId)');
    const batchGuard = batch.indexOf('if (cs) {');
    assert.ok(batchInvalidate >= 0 && batchGuard >= 0 && batchInvalidate < batchGuard,
        '批量删除必须覆盖已被淘汰的会话容器');
});

test('移动端附件缓存按设备隔离，并由升级入口单独持有 lease', () => {
    assert.match(appConversations, /function attachmentMetaKey\(sessionId: string, deviceId: string, path: string\)/);
    assert.match(appConversations, /return sessionId \+ .*deviceId .*path/);
    assert.match(appConversations, /function fetchAttachmentDataUrls\(sessionId: string, deviceId: string, root: string, paths: string\[\], lease: AttachmentSessionLease\)/);
    assert.match(appConversations, /const lease: AttachmentSessionLease = acquireAttachmentSession\(sessionId, deviceId\)/);
    assert.match(appConversations, /fetchAttachmentDataUrls\(sessionId, deviceId, root, imagePaths, lease\)/);
    const fetch = block(appConversations, 'function fetchAttachmentDataUrls(', 'function upgradeUserAttachments(');
    assert.doesNotMatch(fetch, /acquireAttachmentSession\(/);
});

test('流式渲染器 discard 后不会被迟到 replace/append/回调重新写入旧 DOM', () => {
    const create = block(stream, 'function createStreamMd(hostEl)', 'function getStreamMd');
    assert.match(create, /r\.append\s*=\s*function \(text\)[\s\S]*?if \(!text \|\| !r\.host\) return/);
    assert.match(create, /r\.replace\s*=\s*function \(text\)[\s\S]*?if \(!r\.host\) return/);
    assert.match(create, /r\.discard\s*=\s*function \(\)/);
    assert.match(create, /r\.host\s*=\s*null/);
});
