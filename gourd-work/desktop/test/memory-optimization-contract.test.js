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
    assert.doesNotMatch(css, /\.messages-inner[^{}]*display:\s*none/);
    assert.doesNotMatch(history, /removeChild\([^)]*msg-row|remove\(\)\s*;[^\n]*历史/);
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
