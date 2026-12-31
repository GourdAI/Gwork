/* ===== app-message.js ===== */
/* 消息渲染：消息气泡 + 思考动画 + 命令输出 + HITL + 回退 */
/* 依赖：app-base.js */

/* 复制图标（icon-only，用户与 AI 消息共用） */
var COPY_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';
var OK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
/* 重新运行（循环箭头）与继续运行（快进）图标 */
var RERUN_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>';
var CONTINUE_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"></polygon><line x1="19" y1="5" x2="19" y2="19"></line></svg>';

/* trace 耗时小图标（线条风格：时钟）。
   token 用量图标（输入/缓存/输出）已移除：用量只在输入框上方的上下文指示条展示一处，
   避免两处不同统计口径（本轮累计 vs 本次推理）并列造成歧义，详见 appendTraceBadge。 */
var TRACE_TIME_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><polyline points="12 6 12 12 16 14"></polyline></svg>';

/* 思考块图标：单主体「灵感星芒」，用简洁几何表达正在形成的想法。
   与工具/智能体图标统一为 16 网格、1.2px 线宽；不使用灯泡或双半球大脑造型。 */
var THINKING_SVG = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2 8.9 6.1 13 7l-4.1.9L8 12 7.1 7.9 3 7l4.1-.9Z"/><path d="m12.2 10.3.3 1.2 1.2.3-1.2.3-.3 1.2-.3-1.2-1.2-.3 1.2-.3Z"/></svg>';

/* 智能体卡片图标：机器人头线框（替代 emoji，保持线框风格统一）。 */
var AGENT_SVG = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 4.2V2.7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="8" cy="1.9" r=".8" fill="currentColor" stroke="none"/><rect x="2.6" y="4.2" width="10.8" height="8.2" rx="2.4" stroke="currentColor" stroke-width="1.2"/><circle cx="5.9" cy="8.3" r=".9" fill="currentColor" stroke="none"/><circle cx="10.1" cy="8.3" r=".9" fill="currentColor" stroke="none"/><path d="M6.5 10.6h3" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>';

/* ===== Message Rendering (Session-Aware) ===== */
/* attachPaths：{imagePaths, filePaths} 会话内相对路径。它会异步经
   /web/chat/attachment/meta 换取 dataUrl 升级为真实缩略图；拉取失败/文件缺失时
   降级回数量徽标（renderUserAttachmentMeta 内实现），绝不留下破图标。 */
function appendUserMessage(sess, text, imageDataUrls, fileAttachments, createdAt, attachPaths) {
    var row = $('<div>').addClass('msg-row user')[0];
    row.setAttribute('data-user-msg-idx', sess.userMsgCounter++);
    row.innerHTML = '<div class="user-msg-col"><div class="msg-bubble"></div><div class="user-msg-footer"><span class="msg-time user-msg-time"></span><button class="user-copy-btn">' + COPY_SVG + '</button></div></div>';
    var bubble = $(row).find('.msg-bubble')[0];

    // Multiple images
    if (imageDataUrls && imageDataUrls.length > 0) {
        var imgWrap = $('<div>').addClass('user-attach-imgs')[0];
        for (var i = 0; i < imageDataUrls.length; i++) {
            var img = $('<img>').attr('src', imageDataUrls[i].dataUrl || imageDataUrls[i])
                .attr('loading', 'lazy').attr('decoding', 'async')
                .attr('style', 'max-height:120px;max-width:200px;border-radius:8px;object-fit:cover;')[0];
            $(imgWrap).append(img);
        }
        $(bubble).append(imgWrap);
    }

    // Multiple file attachments
    if (fileAttachments && fileAttachments.length > 0) {
        for (var j = 0; j < fileAttachments.length; j++) {
            var tag = $('<div>').addClass('user-attach-file')[0];
            tag.innerHTML = '<span class="user-attach-file-icon">' + fileIconSvg(14) + '</span>'
                + '<span class="user-attach-file-name">' + escapeHtml(fileAttachments[j].name) + '</span>'
                + '<span class="user-attach-file-size">(' + formatFileSize(fileAttachments[j].size) + ')</span>';
            $(bubble).append(tag);
        }
    }

    // 已落盘附件的缩略图升级：先占位（文件瓦片/加载位），meta 回来后替换为真实图片；
    // 失败则把占位降级为与上方同口径的数量徽标。
    if (attachPaths && ((attachPaths.imagePaths || []).length || (attachPaths.filePaths || []).length)) {
        renderUserAttachmentPaths(sess, bubble, attachPaths.imagePaths || [], attachPaths.filePaths || []);
    }

    var span = $('<span>').addClass('user-msg-text md-content')[0];
    span.setAttribute('data-md-raw', text);
    span.innerHTML = renderMd(text);
    $(bubble).append(span);
    if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(span);
    if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(span);
    if (typeof processMermaidBlocks === 'function') processMermaidBlocks(span);

    // 长消息或含代码块时放宽气泡宽度，避免被挤成窄高条
    var hasCodeBlock = $(span).find('pre').length > 0;
    var isLongUserText = text && text.length > 100;
    if (hasCodeBlock || isLongUserText) $(row).addClass('wide-user');

    bindUserMsgCopyBtn($(row).find('.user-copy-btn')[0], bubble);

    // 时间戳（实时发送不传 createdAt 时兜底为当前时间，与历史加载行为一致）
    var msgTime = createdAt || Date.now();
    var timeEl = $(row).find('.user-msg-time')[0];
    if (timeEl) $(timeEl).text(formatMsgTime(msgTime));

    addImageLightbox(bubble);
    $(renderRoot(sess)).append(row);
    /* 新增一条用户消息＝轨道多一根刻度。只对活动会话刷新：非活动会话的 DOM 在后台增长，
       切回时由 setActiveSession 统一重建，没必要为看不见的会话反复算比例。 */
    if (sess.sessionId === activeSessionId && typeof window.refreshHistoryRail === 'function') {
        window.refreshHistoryRail(false);
    }
    /* 渲染落点是游离的临时容器时（回放进行中）跳过滚动：节点还没进文档，滚动既无意义
       又会把用户从正在看的位置拽走。旧实现靠「sess.container 当时被换成了临时容器、
       因而不在文档中」这一副作用间接达到同样效果；容器语义恒定后该副作用不复存在，
       必须改为显式判定落点。*/
    if (sess.sessionId === activeSessionId && !isDetachedRenderTarget(sess)
            && document.contains(sess.container)) scrollToBottom(true);
}

/* 用户消息气泡的复制按钮：正文来源统一为 .user-msg-text 的 data-md-raw（原始 Markdown），
   无该属性时（旧数据/异常）回退到渲染后的 innerText。appendUserMessage 与 appendSteerNote 共用。

   【2026-12-30 内存治理】不再给每个按钮挂一份监听器：点击由 app-event-delegate.js
   在 document 上统一委托（实测 jsEventListeners 2,479 → 17,792，这类「每行/每卡一份」
   的绑定是主因）。本函数保留为**动作实现**，委托层按 .user-copy-btn 派发；
   bubble 从按钮反查，不再靠闭包钉住整条引用链。 */
function userMsgCopy(btn) {
    if (!btn) return;
    var bubble = $(btn).closest('.user-msg-col')[0] || $(btn).closest('.msg-row')[0];
    if (!bubble) return;
    var txtEl = $(bubble).find('.user-msg-text')[0];
    var md = txtEl ? (txtEl.getAttribute('data-md-raw') || txtEl.innerText) : '';
    if (navigator.clipboard) {
        navigator.clipboard.writeText(md).then(function() {
            $(btn).addClass('copied');
            btn.innerHTML = OK_SVG;
            setTimeout(function() {
                $(btn).removeClass('copied');
                btn.innerHTML = COPY_SVG;
            }, 1500);
        }).catch(function() {});
    }
}
/* 旧调用面保留为无操作：绑定已由全局委托承担（两处建行代码仍调它）。 */
function bindUserMsgCopyBtn(btn, bubble) { /* 委托层接管，见 app-event-delegate.js */ }
window.bindUserMsgCopyBtn = bindUserMsgCopyBtn;
window.userMsgCopy = userMsgCopy;

/* 从会话内相对路径（uploads/xxx）取展示名：去掉目录前缀，非法形态原样返回。
   反斜杠兜底：路径可能来自 Windows 端上报或后端拼接，只按 '/' 切会带出整段目录。 */
function userAttachNameFromPath(path) {
    var p = String(path || '');
    var i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
    return i >= 0 ? p.slice(i + 1) : p;
}

/* 已落盘附件占位渲染：文件直接出瓦片（名称即可读），图片先出加载位，
   等 /web/chat/attachment/meta 的 dataUrl 回来再替换。每个占位带 data-attach-path，
   供 meta 回调精确定位替换/降级。 */
function renderUserAttachmentPaths(sess, bubble, imagePaths, filePaths) {
    var i;
    if (filePaths.length) {
        var fileWrap = $('<div>').addClass('user-attach-files')[0];
        for (i = 0; i < filePaths.length; i++) {
            var tag = $('<div>').addClass('user-attach-file')[0];
            tag.setAttribute('data-attach-path', filePaths[i]);
            tag.innerHTML = '<span class="user-attach-file-icon">' + fileIconSvg(14) + '</span>'
                + '<span class="user-attach-file-name">' + escapeHtml(userAttachNameFromPath(filePaths[i])) + '</span>';
            fileWrap.appendChild(tag);
        }
        $(bubble).append(fileWrap);
    }
    if (imagePaths.length) {
        var imgWrap = $('<div>').addClass('user-attach-imgs')[0];
        for (i = 0; i < imagePaths.length; i++) {
            var ph = $('<div>').addClass('user-attach-thumb loading')[0];
            ph.setAttribute('data-attach-path', imagePaths[i]);
            imgWrap.appendChild(ph);
        }
        $(bubble).append(imgWrap);
        fetchAttachmentMeta(sess, imagePaths).then(function(items) {
            renderUserAttachmentMeta(bubble, items);
        });
    }
}

/* meta 回调：有 dataUrl 的替换为 <img>（复用 .user-attach-imgs 的 lightbox 绑定）；
   缺失/超大/读盘失败的全部占位合并为一个「图 N」数量徽标，与旧版观感一致，
   不留下永远转圈的加载位，也不给每张失败图各发一个「图 1」。 */
function renderUserAttachmentMeta(bubble, items) {
    var byPath = {};
    var okImages = [];
    for (var i = 0; i < (items || []).length; i++) {
        var it = items[i];
        if (!it || !it.path) continue;
        byPath[it.path] = it;
        if (it.dataUrl) okImages.push(it);
    }
    var failed = [];
    $(bubble).find('.user-attach-thumb[data-attach-path]').each(function() {
        var path = this.getAttribute('data-attach-path');
        var meta = byPath[path];
        if (meta && meta.dataUrl) {
            var img = $('<img>').attr('src', meta.dataUrl)
                .attr('decoding', 'async')
                .attr('alt', meta.name || userAttachNameFromPath(path))[0];
            this.parentNode.replaceChild(img, this);
        } else {
            failed.push(this);
        }
    });
    if (failed.length) {
        var badge = $('<span>').addClass('user-attach-badge')
            .text(GourdI18n.t('queue.images', { n: failed.length }))[0];
        if (failed[0].parentNode) {
            failed[0].parentNode.replaceChild(badge, failed[0]);
        }
        for (var f = 1; f < failed.length; f++) {
            if (failed[f].parentNode) failed[f].parentNode.removeChild(failed[f]);
        }
    }
    // 新插入的 <img> 补绑 lightbox（addImageLightbox 自带幂等守卫，重复调用安全）
    if (okImages.length && typeof addImageLightbox === 'function') addImageLightbox(bubble);
}

/* ===== 会话附件元信息拉取（缓存 + in-flight 合并 + 分批） =====
   同一组路径会被多处并发请求：队列面板在 chat / welcome 两个容器各调一次
   upgradeQueueThumbs，回放与实时渲染也可能重取同一附件。旧实现每次都发一个全量
   请求，且把所有路径逗号拼进 URL（多图时极易撞 URL 长度上限）。现在：
   - attachMetaCache：成功结果按 sessionId+path 常驻，重复渲染零请求；
   - attachMetaInflight：同 key 的在途请求合并，后到者直接复用同一个 Promise；
   - 每批 ≤ ATTACH_META_BATCH_SIZE 个路径，paths 按重复键传参（traditional）；
   - 失败/缺失的路径不写缓存，下次渲染可重试；in-flight 在 settle 时删除；
   - 返回值恒为与入参同序、同长的数组，缺失项为 null，调用方按 null 走降级链路。

   首个参数可传会话对象（root 取会话所属工作空间根，与回放/删除同口径）
   或直接传 sessionId 字符串（队列面板等只有 id 的场景，root 取当前工作目录）；
   请求失败时 resolve 全 null 数组，由调用方统一降级，绝不抛异常打断渲染。 */
var ATTACH_META_BATCH_SIZE = 12;
/* 缩略图 meta 里可能含 base64 dataUrl；无限按会话缓存会把历史图片永久钉在渲染进程。
   只保留最近使用的有限条目，in-flight 不计入缓存且仍由独立表合并。 */
var ATTACH_META_CACHE_MAX = 60;
/* 32MB → 8MB（2026-12-25）：缩略图 meta 含 base64 dataUrl，按会话累积时这是渲染进程里
   少数「有硬上限但上限过大」的大对象；缩略图只在消息可见时需要，LRU 命中即可，
   未命中走一次 meta 请求（与首次加载同价）。 */
var ATTACH_META_CACHE_MAX_BYTES = 8 * 1024 * 1024;
var attachMetaCache = Object.create(null);
var attachMetaCacheUsed = Object.create(null);
var attachMetaCacheSizes = Object.create(null);
var attachMetaCacheBytes = 0;
var attachMetaInflight = Object.create(null);
var attachMetaInflightEpoch = Object.create(null);
/* 仅为有在途请求的 session 保留 epoch；settle 后回收。 */
var ATTACH_META_SESSION_EPOCH_MAX = 256;
var attachMetaSessionEpochs = Object.create(null);
var attachMetaSessionEpochClock = 0;

function attachMetaKey(sid, path) {
    return sid + '\u0001' + path;
}

function getAttachMetaSessionEpoch(sessionId) {
    var sid = String(sessionId || '');
    var record = attachMetaSessionEpochs[sid];
    if (!record) return 0;
    record.used = ++attachMetaSessionEpochClock;
    return record.epoch;
}

function trimAttachMetaSessionEpochs() {
    var keys = Object.keys(attachMetaSessionEpochs);
    while (keys.length > ATTACH_META_SESSION_EPOCH_MAX) {
        var oldestKey = null;
        var oldestUsed = Infinity;
        for (var i = 0; i < keys.length; i++) {
            var record = attachMetaSessionEpochs[keys[i]];
            if (record.inflight === 0 && record.used < oldestUsed) {
                oldestKey = keys[i];
                oldestUsed = record.used;
            }
        }
        if (oldestKey === null) return;
        delete attachMetaSessionEpochs[oldestKey];
        keys = Object.keys(attachMetaSessionEpochs);
    }
}

function retainAttachMetaSessionEpoch(sessionId, epoch) {
    var sid = String(sessionId || '');
    var record = attachMetaSessionEpochs[sid];
    if (!record) record = attachMetaSessionEpochs[sid] = { epoch: epoch, inflight: 0, used: 0 };
    record.epoch = epoch;
    record.inflight++;
    record.used = ++attachMetaSessionEpochClock;
    trimAttachMetaSessionEpochs();
    return record;
}

function releaseAttachMetaSessionEpoch(sessionId, record) {
    var sid = String(sessionId || '');
    if (attachMetaSessionEpochs[sid] !== record) return;
    if (record.inflight > 0) record.inflight--;
    if (record.inflight === 0) delete attachMetaSessionEpochs[sid];
    else {
        record.used = ++attachMetaSessionEpochClock;
        trimAttachMetaSessionEpochs();
    }
}

function advanceAttachMetaSessionEpoch(sessionId) {
    var sid = String(sessionId || '');
    var record = attachMetaSessionEpochs[sid];
    var next = (record ? record.epoch : 0) + 1;
    if (record && record.inflight > 0) {
        record.epoch = next;
        record.used = ++attachMetaSessionEpochClock;
    } else {
        delete attachMetaSessionEpochs[sid];
    }
    return next;
}

function attachMetaSize(value) {
    // dataUrl 是主要内存项；按 UTF-16 上界估算，宁可提前淘汰也不让缓存无界增长。
    var dataUrl = value && value.dataUrl ? String(value.dataUrl) : '';
    return Math.max(256, dataUrl.length * 2 + 512);
}

function dropAttachMetaCacheKey(key) {
    if (!Object.prototype.hasOwnProperty.call(attachMetaCache, key)) return;
    attachMetaCacheBytes -= attachMetaCacheSizes[key] || 0;
    delete attachMetaCache[key];
    delete attachMetaCacheUsed[key];
    delete attachMetaCacheSizes[key];
}

function readAttachMetaCache(key) {
    if (!Object.prototype.hasOwnProperty.call(attachMetaCache, key)) return null;
    attachMetaCacheUsed[key] = Date.now();
    return attachMetaCache[key];
}

function writeAttachMetaCache(key, value, sessionId, epoch) {
    /* 删除后的旧 AJAX 可能仍会成功；缓存写入必须在最后一刻重验会话代次。 */
    if (getAttachMetaSessionEpoch(sessionId) !== epoch) return;
    dropAttachMetaCacheKey(key);
    attachMetaCache[key] = value;
    attachMetaCacheUsed[key] = Date.now();
    attachMetaCacheSizes[key] = attachMetaSize(value);
    attachMetaCacheBytes += attachMetaCacheSizes[key];
    var keys = Object.keys(attachMetaCache);
    if (keys.length <= ATTACH_META_CACHE_MAX && attachMetaCacheBytes <= ATTACH_META_CACHE_MAX_BYTES) return;
    keys.sort(function(a, b) { return (attachMetaCacheUsed[a] || 0) - (attachMetaCacheUsed[b] || 0); });
    for (var i = 0; i < keys.length && (keys.length - i > ATTACH_META_CACHE_MAX || attachMetaCacheBytes > ATTACH_META_CACHE_MAX_BYTES); i++) {
        dropAttachMetaCacheKey(keys[i]);
    }
}

function discardAttachmentMetaSession(sessionId) {
    if (!sessionId) return;
    var sid = String(sessionId);
    var prefix = sid + '\u0001';
    var nextEpoch = advanceAttachMetaSessionEpoch(sid);
    var keys = Object.keys(attachMetaCache);
    for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf(prefix) !== 0) continue;
        dropAttachMetaCacheKey(keys[i]);
    }
    /* 保留旧请求到 settle，但新 epoch 不复用它；release 仅按 promise identity 清理。 */
    return nextEpoch;
}
window.discardAttachmentMetaSession = discardAttachmentMetaSession;

function fetchAttachmentMeta(sessOrId, paths) {
    var isSess = !!(sessOrId && typeof sessOrId === 'object');
    var sid = isSess ? (sessOrId.sessionId || activeSessionId || SESSION_ID) : (sessOrId || activeSessionId || SESSION_ID);
    var root = isSess
        ? ((typeof rootFor === 'function') ? rootFor(sessOrId) : (sessOrId.projectRoot || ''))
        : ((typeof getSessionCwd === 'function') ? (getSessionCwd() || '') : '');

    var list = paths || [];
    var total = list.length;
    var requestEpoch = getAttachMetaSessionEpoch(sid);
    var results = new Array(total);
    if (!total) return Promise.resolve(results);

    function fill(slot, item) {
        for (var n = 0; n < slot.idxs.length; n++) results[slot.idxs[n]] = item || null;
    }

    var jobs = [];
    var slots = [];           // 待处理路径（已去重）
    var slotByPath = {};
    for (var k = 0; k < total; k++) {
        var path = (list[k] == null) ? '' : String(list[k]);
        if (!path) { results[k] = null; continue; }
        var key = attachMetaKey(sid, path);
        var cachedMeta = readAttachMetaCache(key);
        if (cachedMeta) {
            results[k] = cachedMeta;
            continue;
        }
        var slot = slotByPath[path];
        if (!slot) {
            var inflight = attachMetaInflight[key] || null;
            if (inflight && attachMetaInflightEpoch[key] !== requestEpoch) {
                /* 删除后重建：保留旧 promise 给原调用方，新一代直接覆盖登记。 */
                inflight = null;
            }
            slot = { path: path, key: key, idxs: [], inflight: inflight, epoch: requestEpoch };
            slotByPath[path] = slot;
            slots.push(slot);
        }
        slot.idxs.push(k);
    }

    var needRequest = [];
    for (var s = 0; s < slots.length; s++) {
        var cur = slots[s];
        if (cur.inflight) {
            // 同路径已有在途请求（另一面板/另一条消息刚发起）：直接挂到它的结果上
            (function(s2) {
                jobs.push(s2.inflight.then(function(item) { fill(s2, item); }));
            })(cur);
        } else {
            needRequest.push(cur);
        }
    }

    for (var b = 0; b < needRequest.length; b += ATTACH_META_BATCH_SIZE) {
        (function(group) {
            var batchEpoch = requestEpoch;
            var batchPaths = [];
            for (var gi = 0; gi < group.length; gi++) batchPaths.push(group[gi].path);
            // 后端按重复键（paramValues）读 paths，不再手工逗号拼接
            var settled = $.ajax({
                url: '/web/chat/attachment/meta',
                data: { sessionId: sid, root: root || '', paths: batchPaths },
                traditional: true,
                dataType: 'json'
            }).then(function(resp) {
                var items = (resp && resp.data && resp.data.items) || [];
                var byKey = {};
                for (var m = 0; m < items.length; m++) {
                    var it = items[m];
                    if (!it || !it.path) continue;
                    byKey[attachMetaKey(sid, it.path)] = it;
                }
                var out = [];
                for (var n = 0; n < group.length; n++) {
                    var got = byKey[group[n].key] || null;
                    // 带 error 的（invalid/missing/read）不写缓存，下次渲染可重试。
                    // dataUrl 可能是 MB 级字符串，统一走有界 LRU。
                    if (got && !got.error) writeAttachMetaCache(group[n].key, got, sid, batchEpoch);
                    out.push(got);
                }
                return out;
            }, function() {
                // 整批失败：全部记为 null（不缓存），由调用方降级为数量徽标
                var out = [];
                for (var n = 0; n < group.length; n++) out.push(null);
                return out;
            });
            // 每个路径登记独立的 in-flight Promise，后到者复用同一个，settle 时释放
            for (var gj = 0; gj < group.length; gj++) {
                (function(slot, pos) {
                    var p = settled.then(function(o) { return o[pos] || null; });
                    var epochRecord = retainAttachMetaSessionEpoch(sid, batchEpoch);
                    attachMetaInflight[slot.key] = p;
                    attachMetaInflightEpoch[slot.key] = batchEpoch;
                    slot.inflight = p;
                    function release() {
                        /* 旧代 settle 不能删除同 key 的新代 promise。 */
                        if (attachMetaInflight[slot.key] === p) {
                            delete attachMetaInflight[slot.key];
                            delete attachMetaInflightEpoch[slot.key];
                        }
                        releaseAttachMetaSessionEpoch(sid, epochRecord);
                    }
                    p.then(release, release);
                })(group[gj], gj);
            }
            jobs.push(settled.then(function(o) {
                for (var n = 0; n < group.length; n++) fill(group[n], o[n]);
            }));
        })(needRequest.slice(b, b + ATTACH_META_BATCH_SIZE));
    }

    if (!jobs.length) return Promise.resolve(results);
    return Promise.all(jobs).then(function() {
        return results;
    }, function() {
        return results;
    });
}

function appendSystemNotice(sess, text) {
    var row = $('<div>').addClass('msg-row system-notice')[0];
    row.innerHTML = '<div class="system-notice-bubble">' + escapeHtml(text) + '</div>';
    $(renderRoot(sess)).append(row);
    if (sess.sessionId === activeSessionId) scrollToBottom(true);
}

/* 插话长文本折叠：超过约 6 行或 320 字时默认收起为 5 行（CSS 限高 + 末段渐隐），
   气泡底部出现「展开全文（共 N 字）」按钮，点击展开、再点「收起」还原；短文本保持原样。
   判定为「阈值初判 + 实际高度校正」双口径：字符数超限但视觉不足 5 行时（如超长单行
   token），校正后不折叠，避免出现点了没变化的无效按钮；渲染落点在游离临时容器的会话回放
   测不到高度，只能先按阈值初判，入真实容器后由 steerCollapseRemeasure 补测校正。
   CSS 的 max-height 按 5 行（5 × 1.75em，13px 字号下 22.75px/行）与之对齐。 */
var STEER_COLLAPSE_MAX_CHARS = 320;
var STEER_COLLAPSE_MAX_LINES = 6;
var STEER_COLLAPSE_VISIBLE_LINES = 5;

function steerNoteShouldCollapse(text) {
    var t = (text == null) ? '' : String(text);
    if (t.length > STEER_COLLAPSE_MAX_CHARS) return true;
    return t.split('\n').length > STEER_COLLAPSE_MAX_LINES;
}

/* 折叠落地：阈值初判 + （可测量时）实际高度校正。
   canMeasure=false 对应回放期节点还在游离临时容器里：getComputedStyle/scrollHeight 测不到
   真实高度，此时只按阈值初判（宁可先折，入真实容器后由 steerCollapseRemeasure 补测纠正），
   否则会因「量到的 scrollHeight 恒为 0」把每条长插话都判成视觉不足而不折叠。 */
function steerCollapseApply(row, text, canMeasure) {
    if (!row) return;
    var t = (text == null) ? '' : String(text);
    if (!steerNoteShouldCollapse(t)) return;
    var bubble = $(row).find('.msg-bubble')[0];
    if (!bubble) return;
    if (canMeasure) {
        var textEl = $(row).find('.user-msg-text')[0];
        var lineH = textEl ? (parseFloat(window.getComputedStyle(textEl).lineHeight) || 0) : 0;
        var fullH = textEl ? textEl.scrollHeight : 0;
        // 字符数超限但视觉不足 5 行（如超长单行 token）：校正后不折叠
        if (lineH > 0 && fullH > 0 && fullH <= lineH * STEER_COLLAPSE_VISIBLE_LINES + 2) return;
    }
    $(row).addClass('collapsed');
    // 存在性守卫：补测路径可能重复进来，绝不能建出两个按钮或给同一按钮绑两次点击
    if ($(row).find('.steer-note-toggle').length) return;
    var toggle = $('<button>').addClass('steer-note-toggle').attr('type', 'button')[0];
    toggle.setAttribute('aria-expanded', 'false');
    toggle.textContent = GourdI18n.t('streaming.steer_expand_full', [t.length]);
    $(bubble).append(toggle);
    $(toggle).on('click', function() {
        var collapsed = $(row).toggleClass('collapsed').hasClass('collapsed');
        toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        toggle.textContent = collapsed
            ? GourdI18n.t('streaming.steer_expand_full', [t.length])
            : GourdI18n.t('streaming.steer_collapse');
    });
}

/* 回放补测：节点已移入真实容器后按可见高度重判一次。
   视觉确实不足 5 行 → 撤掉初判强加的 collapsed 与展开按钮；仍超长 → 补加。
   由 app-history.js replayDoneCore 在收尾时逐行调用（带 typeof 守卫）。 */
function steerCollapseRemeasure(row) {
    if (!row) return;
    var textEl = $(row).find('.user-msg-text')[0];
    var text = textEl ? (textEl.getAttribute('data-md-raw') || textEl.innerText || '') : '';
    var lineH = textEl ? (parseFloat(window.getComputedStyle(textEl).lineHeight) || 0) : 0;
    var fullH = textEl ? textEl.scrollHeight : 0;
    var visuallyShort = lineH > 0 && fullH > 0
        && fullH <= lineH * STEER_COLLAPSE_VISIBLE_LINES + 2;
    if (visuallyShort) {
        if ($(row).hasClass('collapsed')) {
            $(row).removeClass('collapsed');
            $(row).find('.steer-note-toggle').remove();
        }
        return;
    }
    if (!$(row).hasClass('collapsed') && steerNoteShouldCollapse(text)) {
        steerCollapseApply(row, text, true);
    }
}
window.steerCollapseRemeasure = steerCollapseRemeasure;

/* 【轮边界收口】两类场景会把 currentBubbleEl 清空、另起一条全新 assistant 气泡，
    而旧气泡从此【再无人收口】：
      ① 插话：appendSteerNote 清指针并新建气泡，任务本身并未结束（后端继续跑，
         稍后才会有配对这一轮的 done/trace），不能走 finishStream；
      ② 挂起 done：ask_user / HITL 的 done(suspended=true) 走 finishStream(keepBatchIndex)，
         但 resetStreamState 同样清指针；用户作答后问答记录与恢复段帧都写进新气泡。
    实测留下三处残形态（用户 2026-11「插话后会出问题」/「ask 好像也有同样的问题」）：
      ① 运行态批次盖子永远停在「正在执行中 · Ns」，ticker 还在每秒改文案，
         而它下面早就是历史过程行（应为「执行工具 N 次」最终折叠态）；挂起场景里
         ticker 甚至跨整个等用户作答的等待期累加（截图 10min 12s）；
      ② 旧行仍挂 .agent-live，过程行保持实时展开的扁平轨迹，与历史行形态不一致；
      ③ 流式中被 hide 的 .msg-actions 永远不会显示 —— finishStream 只显示
         currentBubbleEl 所在行，而指针已经被换到新气泡了。
    本 helper 只做【DOM 层的旧轮收口】，一律不动 sess 的流式状态 / 缓冲 / 按钮态 /
    批次索引，因此可与挂起收尾的 keepBatchIndex 保留语义并存。调用方必须在
    【清指针之前】调用（appendSteerNote / finishStream 挂起分支各有接线锁）。

   【为何要调 compactBubble（2026-11 修订）】旧实现只 closeBatchFor、明确拒绝整轮
   Compact，理由是「旧轮没有终态正文，compact 会走 !decision → revealAll 摊开」。
   该理由只对【不传 ended】成立，而回放路径（app-history.js applyTurnCompact）传的是
   ended:true：classifyChildren 在 noFinal && ended 时只被「徽标标了 stopped/suspended」
   否决，无徽标即放行（实测决策 process=6）。于是同一个插话前的旧轮出现形态分叉 ——
   实时只有「执行工具 N 次」批次盖子，刷新/切会话走回放后却多出整轮摘要按钮
   「已完成 · 3 次工具调用 · 1 段思考」（用户 2026-11 报障「插话前的好像不会自动折叠」）。
   现改为与回放同口径补 ended:true 折叠，消除分叉。
   【为何仍绝不传 ended:false】ended 缺省时 classifyChildren 返回 null，compactBubble
    走 !decision 分支【放弃整轮折叠】（清除已有 data-turn-process 标记、移除摘要按钮），
    已收口的批次盖子虽仍保留，但实时与回放的整轮形态分叉。注意：旧版该分支曾调用
    revealAll() 摊开成员（2026-11 已按用户拍板删除），现【不再】摊开任何成员。

   【status 参数】挂起段（ask_user / HITL）不发 trace 帧，气泡永远无徽标，
   readTurnMeta 恒空 → statusWord 一律回落「已完成」，把等待作答的轮次谎报成已完成。
   故调用方可传 opts.status='suspended' 落「已挂起」。插话场景不传：任务整体仍在跑，
   这一段过程的终态就是 done 语义，沿用「已完成」与回放完全一致（用户拍板）。

   【为何不调 clearBatch（偏好关闭时也不调）】关掉折叠偏好只表示【不再新建】盖子；
   已渲染的旧轮是既成历史，撤销它会把过程行全摊开，与「一键回退」语义不符
   （回放路径的 clearBatch 清的是回放自己刚重建的节点，场景不同）。故 tcOff 时
   只跳过【收口】，不主动拆已有 DOM。

   护栏：回放态（_replaying / 游离渲染容器）一律跳过 —— 回放不建运行态盖子
   （noteProcessInsert 有 _replaying 门禁），且末尾 applyTurnCompact 会按页统一折叠，
   此处提前动既量不到游离节点、又会和它重复。
   全程原生 DOM（不依赖 jQuery），便于契约测试在 node:vm 里直接真跑。 */
function settleSteerTurnBoundary(sess, opts) {
    if (!sess || !sess.currentBubbleEl) return;
    try {
        if (sess._replaying || (typeof isDetachedRenderTarget === 'function' && isDetachedRenderTarget(sess))) return;
        var oldBubble = sess.currentBubbleEl.parentNode;
        if (!oldBubble) return;
        // 向上找旧行：逐层 parentNode（原生 closest 在极简假 DOM 里不一定有）
        var oldRow = null, p = oldBubble;
        while (p) {
            if (p.classList && p.classList.contains && p.classList.contains('msg-row')) { oldRow = p; break; }
            p = p.parentNode || null;
        }
        // 旧行退出运行态：与 finishStream 的 liveFoldRow 收口同口径
        if (oldRow && oldRow.classList) oldRow.classList.remove('agent-live');
        // 操作按钮：流式中被 hide() 设了 inline display:none，旧行此后不会再有 finishStream 来显示
        if (oldRow && oldRow.querySelectorAll) {
            var acts = oldRow.querySelectorAll('.msg-actions');
            for (var ai = 0; ai < acts.length; ai++) acts[ai].style.display = '';
        }

        var tcOff = false;
        try { tcOff = (typeof localStorage !== 'undefined') && localStorage.getItem('gourd.turnCompact') === '0'; } catch (lsErr) { /* 隐私模式忽略 */ }
        if (tcOff) return;
        /* 运行批次收口是运行态自身的语义，必须与 turn-compact 模块是否存在无关，
            否则模块缺失时盖子永远停在「正在执行中」（与 finishStream 的接线形状锁
            同一条教训）。纯展示增强：异常只留痕，不许影响新气泡与后续流式。 */
        var tbApi = (typeof window !== 'undefined') ? window.GourdTurnBatch : null;
        var tcApi = (typeof window !== 'undefined') ? window.GourdTurnCompact : null;
        if (tbApi && tbApi.closeBatchFor) {
            try { tbApi.closeBatchFor(oldBubble); } catch (tbErr) { /* 展示增强 */ }
        }
        /* 整轮 Compact：必须在 closeBatchFor【之后】——分类要看到已收口的盖子形态
            （与 finishStream 真收口分支、回放 rebuildBatches → applyTurnCompact 的顺序
            完全同源）。ended:true 与回放同口径，否则「批次盖子让位」门禁会把带盖子的
            旧轮整体短路，实时与历史形态分叉。 */
        if (tcApi) {
            /* 状态覆盖位要先于 compactBubble 写入：摘要文案由 readTurnMeta 当场读取，
               晚写则本段仍回落「已完成」。 */
            if (opts && opts.status && tcApi.markTurnStatus) {
                try { tcApi.markTurnStatus(oldBubble, opts.status); } catch (msErr) { /* 展示增强 */ }
            }
            if (tcApi.compactBubble) {
                try {
                    tcApi.compactBubble(oldBubble, {
                        ended: true,
                        translate: (typeof GourdI18n !== 'undefined' && GourdI18n.t)
                            ? function (k) { return GourdI18n.t(k); } : null
                    });
                } catch (cbErr) { /* 展示增强 */ }
            }
        }
    } catch (e) {
        if (typeof console !== 'undefined' && console.error) console.error('[轮边界收口] 旧轮收口失败:', e);
    }
}

/* 插话以【用户消息气泡】形态呈现：插话本质是用户在任务运行中补发的一句话，与正常发送、
   队列出队同属用户输入族系（右对齐用户气泡 + 附件真实缩略图），仅多一枚「插话」身份徽标
   区别于空闲期发送。旧的独立事件卡形态把附件降级为数量徽标、且视觉不像用户说的话，已废弃。
   轮次边界：先收敛进行中的思考块并清掉等待指示器，再插入用户气泡，最后推进正文指针——
   后续 AI 正文落在插话气泡之后的新正文块里，不会与插话前的气泡混排。 */
function appendSteerNote(sess, item) {
    if (!sess || !item || !item.steerId) return;
    if ($(renderRoot(sess)).find('[data-steer-id="' + item.steerId + '"]').length) return;

    removeThinking(sess);
    // 插话轮界：整行移除发送等待提示（幂等），恢复段帧会经 sendWithFormDataGrouped 重建
    if (typeof purgeThinking === 'function') purgeThinking(sess);
    purgeInlineThinking(sess);
    finishThinkingBlock(sess);

    var text = (item.text == null) ? '' : String(item.text);
    var row = $('<div>').addClass('msg-row user steer-note')[0];
    row.setAttribute('data-steer-id', item.steerId);
    // 输入历史面板按 data-user-msg-idx 定位与回填，插话也是用户输入，必须同口径消耗计数器，
    // 否则它既无法被「定位到消息」命中，也会让后续正常发送的序号出现空洞
    row.setAttribute('data-user-msg-idx', String(sess.userMsgCounter++));
    if (item.runId || sess.activeRunId) row.setAttribute('data-run-id', item.runId || sess.activeRunId);
    row.innerHTML = '<div class="user-msg-col"><div class="msg-bubble"></div>'
        + '<div class="user-msg-footer"><span class="msg-time user-msg-time"></span>'
        + '<button class="user-copy-btn">' + COPY_SVG + '</button>'
        + '</div></div>';
    var bubble = $(row).find('.msg-bubble')[0];

    // 身份徽标：标明这条用户气泡是运行中插话，而非空闲期发送。
    var badge = $('<span>').addClass('steer-note-badge')
        .text(GourdI18n.t('streaming.steer_tag'))[0];
    $(bubble).append(badge);

    // 插话携带的附件：后端只回传会话内相对路径，经 meta 端点升级为真实缩略图/文件瓦片；
    // 拉取失败自动降级为数量徽标（renderUserAttachmentMeta 同口径），绝不留下破图标。
    // 历史回放由 app-history.js replayChunk 的 steer_applied 专用分支还原（不经 onWebChunk/steerResolved），
    // 因此刷新后缩略图依然能还原。
    // 插话同样是用户消息、同样消耗了 data-user-msg-idx，轨道上应各占一根刻度
    if (sess.sessionId === activeSessionId && typeof window.refreshHistoryRail === 'function') {
        window.refreshHistoryRail(false);
    }

    var steerImgs = item.imagePaths || [];
    var steerFiles = item.filePaths || [];
    if (steerImgs.length || steerFiles.length) {
        renderUserAttachmentPaths(sess, bubble, steerImgs, steerFiles);
    }

    var span = $('<span>').addClass('user-msg-text md-content')[0];
    span.setAttribute('data-md-raw', text);
    span.innerHTML = renderMd(text);
    $(bubble).append(span);
    if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(span);
    if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(span);
    if (typeof processMermaidBlocks === 'function') processMermaidBlocks(span);

    // 长消息或含代码块时放宽气泡宽度，与正常用户发送同口径
    if (text.length > 100 || $(span).find('pre').length > 0) $(row).addClass('wide-user');

    var msgTime = item.createdAt || Date.now();
    var timeEl = $(row).find('.user-msg-time')[0];
    if (timeEl) $(timeEl).text(formatMsgTime(msgTime));

    // 复制按钮与正常发送同口径：取 .user-msg-text 的 data-md-raw
    bindUserMsgCopyBtn($(row).find('.user-copy-btn')[0], bubble);

    /* 游离按需回放不碰活动会话的图片灯箱；移入真实容器后可按该行补绑。 */
    if (!sess._isolatedReplay) addImageLightbox(bubble);
    $(renderRoot(sess)).append(row);

    var canMeasure = !isDetachedRenderTarget(sess);
    steerCollapseApply(row, text, canMeasure);
    // 回放落点在游离容器里量不到高度：打待补测标记，由 replayDoneCore 入真实容器后校正
    if (!canMeasure) row.setAttribute('data-steer-collapse-pending', '1');

    // 轮次边界：插话气泡必须是新旧正文的分界。不能直接调 advanceBodyPointer：
    // 它的语义是在【同一气泡内】推进指针（追加 md-content），而插话必须在旧气泡之后
    // 开一条全新 msg-row；若仍复用旧气泡，新块会落在页脚之前（即插话上方），顺序颠倒。
    // 正确路径：先收尾旧块的流式渲染器，清指针并清扫指针遗留空壳，再强制新建气泡。
    // 【轮边界收口】清指针之前必须先把旧气泡收成最终态：任务并未结束，finishStream 稍后
    // 只会收口【新】气泡，旧气泡的运行态批次盖子 / agent-live / 隐藏的操作按钮会永久残留
    // （用户 2026-11「插话后会出问题」）。helper 只动 DOM，不改任何流式状态。
    settleSteerTurnBoundary(sess);
    var prevSteerMd = sess.currentBubbleEl;
    if (prevSteerMd && prevSteerMd._streamMd && prevSteerMd._streamMd.active) {
        prevSteerMd._streamMd.finish();
        if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(prevSteerMd);
        if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(prevSteerMd);
    }
    sess.currentBubbleEl = null;
    purgeEmptyMdBlocks(renderRoot(sess));
    sess._thinkingInterruptedByAction = true;
    ensureAssistantBubble(sess);
    // 与 appendUserMessage 同口径：回放到游离容器 / 容器不在文档时不抢滚动
    if (sess.sessionId === activeSessionId && !sess._skipScroll && !isDetachedRenderTarget(sess)
            && document.contains(sess.container)) scrollToBottom(true);
}
window.appendSteerNote = appendSteerNote;

/* ===== 助手身份头（头像 + 名称，对标 WorkBuddy 消息头）=====
   每条 assistant 消息行顶部一行：圆形 logo 头像 + 名称。名称默认 GWork，
   可在设置页自定义（general.assistantName）。
   【缓存而非每行拉接口】名称是全局设置，改一次全会话生效：localStorage 缓存
   （ASSISTANT_NAME_KEY）是渲染时的唯一读取源；缓存的写入只有两处：
     1) syncAssistantNameFromServer：启动期后端就绪后从 /web/settings/general
        拉一次（__whenBackendReady 门闸，失败也放行）—— 没有它，在别端
        （web 模式 / 另一台机器的桌面壳，localStorage 不互通）改过名称的用户
        本端永远显示默认 GWork；
     2) refreshAssistantIdentity：设置页保存成功后刷缓存与已渲染行。
   【转义】名称是用户输入，进 innerHTML 前必须转义（与工具卡名称同口径）。 */
var ASSISTANT_NAME_KEY = 'gwork.assistantName';
var ASSISTANT_NAME_DEFAULT = 'GWork';
var ASSISTANT_NAME_LOGO = '/img/logo.svg';
function assistantDisplayName() {
    try {
        var v = localStorage.getItem(ASSISTANT_NAME_KEY);
        if (v != null && v.trim()) return v.trim();
    } catch (e) { /* 隐私模式忽略 */ }
    return ASSISTANT_NAME_DEFAULT;
}
function assistantIdentityHeaderHtml() {
    var name = assistantDisplayName();
    var esc = (typeof escapeHtml === 'function') ? escapeHtml : function (s) {
        return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; });
    };
    return '<div class="msg-head"><img class="msg-head-avatar" src="' + ASSISTANT_NAME_LOGO
        + '" alt="" aria-hidden="true"><span class="msg-head-name">' + esc(name) + '</span></div>';
}
/* 设置页保存成功后调用：刷缓存 + 重写已渲染行的名称文本（头像不变）。
   只改文本节点，不重建行 —— 重建会丢流式状态与折叠态。 */
function refreshAssistantIdentity(name) {
    try {
        if (name == null || !name.trim()) localStorage.removeItem(ASSISTANT_NAME_KEY);
        else localStorage.setItem(ASSISTANT_NAME_KEY, name.trim());
    } catch (e) { /* 忽略 */ }
    var els = document.querySelectorAll('.msg-row.assistant .msg-head-name');
    var shown = assistantDisplayName();
    for (var i = 0; i < els.length; i++) els[i].textContent = shown;
}
window.refreshAssistantIdentity = refreshAssistantIdentity;

/* 启动期把服务端名称同步进缓存（见文件头注释写入源 1）。
   只写缓存、不刷已渲染行：本回调在后端就绪门闸里触发，早于会话回放，
   之后渲染的行自然读到新值；已渲染行由设置页路径的 refreshAssistantIdentity 负责。
   门闸失败也放行（app-bootstrap settle 对 failed 同样 flush），失败即保持默认名，
   与「拉不到设置」的其它模块同口径，不额外打扰用户。 */
function syncAssistantNameFromServer() {
    var boot = (typeof window !== 'undefined') ? window.__whenBackendReady : null;
    var fetchIt = function () {
        $.get('/web/settings/general', function (resp) {
            if (!resp || resp.code !== 200 || !resp.data) return;
            var name = resp.data.assistantName;
            try {
                if (name == null || !String(name).trim()) localStorage.removeItem(ASSISTANT_NAME_KEY);
                else localStorage.setItem(ASSISTANT_NAME_KEY, String(name).trim());
            } catch (e) { /* 隐私模式忽略 */ }
        }).fail(function () { /* 拉取失败保持默认名，不打扰用户 */ });
    };
    if (typeof boot === 'function') boot(fetchIt); else fetchIt();
}
syncAssistantNameFromServer();

/* 【同 run 续段省略身份头】ask（问答记录）/ 插话 / HITL 审批都会在 run 尚未结束时
   清 currentBubbleEl 并另起新 assistant 行（resetStreamState / appendSteerNote）。
   旧实现每条新行都带「头像 + 名称」身份头——同一 run 里每插话/作答/审批一次就
   多冒一个 GWork 头（用户 2026-11 报障「ask/插话/审批每次都显示 Gwork 图标名称」）。
   【判定单位不是 runId】按 runId 查旧行对 steer（插话）成立，但对 ask / HITL 不成立：
   帧日志实证（work-mw4m8qep）：挂起 done（run-18ba47b8）→ 作答 → 恢复段带【全新 runId】
   （run-fd81760b；HITL 同理 → run-717f870a）。按 runId 查旧行查不到 → 恢复段新气泡
   仍带 GWork 头，报障只修了一半。故判定单位 = 【最近一条真实用户消息行】：
   自上一条 .msg-row.user（不含 .steer-note 插话行——它不算打断）之后是否已有
   assistant 行。用户行是天然的轮界：多轮对话每轮用户行后第一条 assistant 行带头；
   插话/QA 记录/恢复段/HITL 续段都发生在同一用户轮内 → 省头。
   rerun 兼容：rerun 按旧 runId 整批删除 assistant 行（含带头行）→ 用户行后已无
   assistant 行 → 新回复照常带头。
   无用户行（会话首条/异常/手工触发）按旧行为无条件带头——宁可多显示，
   不可丢头。回放同规则：回放按序落行，同轮续段行在用户行之后自然省头。 */
function assistantRowShouldShowHead(sess) {
    var root = renderRoot(sess);
    if (!root || !root.querySelector) return true;
    try {
        /* 最近一条【真实用户消息行】（.steer-note 插话行不算打断）：从它之后找
           assistant 行。不存在用户行（会话首条）→ 无从判定续段，带头。 */
        var rows = root.querySelectorAll('.msg-row');
        var lastUser = -1;
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i];
            if (!r.classList || !r.classList.contains) continue;
            if (r.classList.contains('user') && !r.classList.contains('steer-note')) { lastUser = i; continue; }
            if (r.classList.contains('assistant')) continue;
            /* 非用户非 assistant 的行（system-notice 等）不参与轮界判定，跳过 */
        }
        if (lastUser < 0) return true;
        for (var j = lastUser + 1; j < rows.length; j++) {
            var rj = rows[j];
            if (rj.classList && rj.classList.contains && rj.classList.contains('assistant')) return false;
        }
        return true;
    } catch (e) { return true; }
}

function ensureAssistantBubble(sess) {
    /* 【孤儿指针自愈 · 2026-11-25】与 advanceBodyPointer 的顺序修复配套的双保险：
       任何路径（purge/回滚/清扫）把 currentBubbleEl 摘离 DOM 后，指针非 null 但
       parentNode === null。旧守卫只判 null，会把孤儿指针原样返回，后续内容被
       append 进游离容器而整段不可见。这里把「游离」与「null」同等对待：脱离文档
       即重建气泡，保证后续内容始终插进真实可见的气泡。 */
    if (sess.currentBubbleEl && !sess.currentBubbleEl.parentNode) {
        sess.currentBubbleEl = null;
    }
    if (!sess.currentBubbleEl) {
        removeThinking(sess);
        /* agent-live = 「本轮正在跑」的运行态标记。CSS 据此把思考/工具/子代理卡
           渲染成扁平语义轨迹（◇/$/▸ 前缀、去卡片边框底色）并强调当前活动行；
           finishStream 收口时摘除、再按轮折叠成摘要。
           回放（sess._replaying）不挂：历史消息没有「正在跑」的语义，
           其形态由 .msg-row.assistant 常驻规则 + 按轮 Compact 负责。 */
        var row = $('<div>').addClass('msg-row assistant' + (sess._replaying ? '' : ' agent-live'))[0];
        // 存储当前 runId，用于后续删除同一运行的消息
        if (sess.currentRunId) {
            row.setAttribute('data-run-id', sess.currentRunId);
        }
        // 同 run 续段（插话/问答/审批后恢复）不重复身份头，见 assistantRowShouldShowHead
        var showHead = assistantRowShouldShowHead(sess);
        if (!showHead) row.classList.add('no-identity-head');
        row.innerHTML = (showHead ? assistantIdentityHeaderHtml() : '')
            + '<div class="msg-bubble"><div class="md-content"></div>'
            + '<div class="msg-meta-row">'
            + '<div class="msg-time" style="display:none"></div>'
            + '</div>'
            + '<div class="msg-actions">'
            + '<button class="user-copy-btn copy-btn">' + COPY_SVG + '</button>'
            + '<button class="user-copy-btn rerun-btn">' + RERUN_SVG + '</button>'
            + '<button class="user-copy-btn continue-btn">' + CONTINUE_SVG + '</button>'
            + '</div></div>';
        $(renderRoot(sess)).append(row);
        sess.currentBubbleEl = $(row).find('.md-content')[0];
        /* 初始正文容器同样要盖插入序号。
           它是 row.innerHTML 直接生成的，不经过 insertBeforeActions，若不补戳就没有
           data-ins-seq —— 而回滚逻辑对「无序号 = 来源不明」一律豁免（宁可留重复也不敢
           误删）。后果正是 turn 的<b>第一个</b>文本块永远清不掉：流中断重传后，半截答案
           留在气泡里，新答案又追加一遍，用户看到同一句话出现两次。 */
        if (sess.currentBubbleEl && sess.currentBubbleEl.setAttribute) {
            sess._insSeq = (sess._insSeq || 0) + 1;
            sess.currentBubbleEl.setAttribute('data-ins-seq', String(sess._insSeq));
        }
        /* 【2026-12-30 内存治理】复制 / 重新运行 / 继续运行三个按钮不再各挂一份监听器
           （每个助手行 3 个 × 上千行 = 上万监听器，且闭包钉住 row/bubbleEl/sess）。
           点击由 app-event-delegate.js 在 document 上统一委托，动作实现见
           assistantCopy / assistantCommand（本文件下方，按 .copy-btn/.rerun-btn/.continue-btn 派发）。 */
        // 流式输出过程中隐藏复制按钮，待 finishStream 收尾后再显示；
        // 非流式（历史加载）保持原有显示逻辑。
        if (sess.isStreaming) {
            $(row).find('.msg-actions').hide();
            // 【code review 修复 2026-11-24】此处原调 ensureInlineThinking「提前占位」，
            // 但指示器已整体退役（showInlineThinking no-op 只清残留）：提前创建的元素
            // 是 visibility:hidden 仍占高 ~35px 的幽灵行，收尾 purge 时整行移除 →
            // 气泡高度塌陷，正是用户要消灭的「一跳一跳」。不再创建任何占位行。
        }
    }
    return sess.currentBubbleEl;
}

/* ===== 助手行动作（全局委托的动作实现，见 app-event-delegate.js） ===== */

/* 复制目标为「最终答案」：统一从 .md-content 的 data-md-raw 读取。
   历史消息与流式结束后后端写入的最终答案都带该属性；流式接收过程中不写，故复制不到中间片段。
   无 data-md-raw 时（旧数据/异常）回退到尾部首个非空块的 innerText。 */
function assistantCopy(btn) {
    if (!btn) return;
    var row = $(btn).closest('.msg-row')[0];
    if (!row) return;
    var bubbleEl = $(row).find('.msg-bubble')[0];
    if (!bubbleEl) return;
    var md = '';
    var blocks = $(bubbleEl).children('.md-content');
    for (var bi = blocks.length - 1; bi >= 0; bi--) {
        var raw = blocks[bi].getAttribute('data-md-raw');
        if (raw != null && raw.trim()) { md = raw; break; }
    }
    if (!md) {
        for (var bj = blocks.length - 1; bj >= 0; bj--) {
            var t = blocks[bj].innerText || '';
            if (t.trim()) { md = t; break; }
        }
    }
    if (navigator.clipboard) {
        navigator.clipboard.writeText(md).then(function() {
            $(btn).addClass('copied');
            btn.innerHTML = OK_SVG;
            setTimeout(function() {
                $(btn).removeClass('copied');
                btn.innerHTML = COPY_SVG;
            }, 1500);
        }).catch(function() {});
    }
}
window.assistantCopy = assistantCopy;

/* 重新运行 / 继续运行：复用后端已有的 /rerun、/continue 命令。
   rerun：删除同一 runId 的所有 AI 消息行（旧回复），新回复流式渲染到新气泡，与后端回退保持一致。
   continue：保留当前气泡，新内容自然追加到新气泡，呈现"接着往下写"的效果。
   会话由按钮反查（sessionOfNode），活动态/流式态守卫与原实现逐条一致。 */
function assistantCommand(btn, cmd) {
    if (!btn) return;
    var row = $(btn).closest('.msg-row')[0];
    if (!row) return;
    var sess = (typeof sessionOfNode === 'function') ? sessionOfNode(row) : null;
    if (!sess) return;
    if (sess.sessionId !== activeSessionId) return;
    if (sess.isStreaming) return;
    if (typeof sendCommandSilent !== 'function') return;
    var removeRow = (cmd === '/rerun');
    sendCommandSilent(cmd, function() {
        if (!removeRow) return;
        // 删除同一 runId 的所有元素（消息行、工具卡片、思考块等）
        var runId = row.getAttribute('data-run-id');
        if (runId) {
            $(sess.container).find('[data-run-id="' + runId + '"]').remove();
        } else {
            // 兼容旧数据：如果没有 runId，只删除当前行
            $(row).remove();
        }
        // 重置会话状态
        sess.currentBubbleEl = null;
        sess.thinkingBlockEl = null;
        sess.pendingToolCard = null;
    });
}
window.assistantCommand = assistantCommand;

/* ===== 共享流式渲染核心（主线路与智能体卡片共用） =====
   holder 抽象：主线路以 sess 自身为 holder（currentBubbleEl/thinkingBlockEl 等字段直接挂在 sess 上），
   智能体卡片以每个智能体独立的状态对象 st 为 holder（字段同名、按智能体隔离、并行互不串）。
   两条线路走同一套 ensure/finish/append/advance 函数，从结构、样式到时序完全一致。 */

/* 构建 thinking-block DOM（头部 + 体），主线路与智能体卡片共用，保证结构/样式一致 */
function createThinkingBlockEl(sess) {
    var block = $('<div>').addClass('thinking-block streaming')[0];
    // 存储当前 runId，用于后续删除同一运行的消息
    if (sess.currentRunId) {
        block.setAttribute('data-run-id', sess.currentRunId);
    }
    // 与工具卡片保持一致：简洁展示关闭时才默认展开
    block.innerHTML = '<div class="thinking-block-header">'
         + '<span class="tool-type-icon">' + THINKING_SVG + '</span>'
        + '<span class="thinking-block-label" data-i18n-thinking="progress">' + GourdI18n.t('chat.thinking_in_progress') + '</span>'
        + '<span class="thinking-timer-wrap" style="margin-left:4px">'
         + '<span class="thinking-current-timer">0s</span>'
         + '</span>'
         + '<span class="thinking-status-dot"></span>'
        + '</div>'
        /* 灰底内容块与工具输出同族（.thinking-inner-out ↔ .tool-plain-out）：
           思考展开不再是无底色裸文本（2026-11 用户报「工具展开有阴影块，思考没有」）。 */
        + '<div class="thinking-block-body"><div class="thinking-inner-out"><div class="md-content"></div></div></div>';
    /* 【2026-12-30 内存治理】展开/收起改由 app-event-delegate.js 全局委托派发到
       thinkingToggle（动作实现见本文件），不再每块挂一份监听器。 */
    return block;
}

/* 思考块展开/收起（委托动作）：切类 → DOM 停泊同步 → 批次窗重测，顺序与原实现一致。 */
function thinkingToggle(block) {
    if (!block) return;
    $(block).toggleClass('expanded');
    /* 【DOM 停泊】展开 → 还原正文；收起 → 把正文收成字符串（省节点）。必须早于下面的重测。 */
    if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.syncMember(block);
    notifyBatchWindowResize(block);   // 思考卡体展开/收起同样触发批次窗重测
}
window.thinkingToggle = thinkingToggle;

/* ===== 折叠态单行摘要（零点击可读）=====
   为何必要：默认简化模式下卡体是折叠的，且折叠时卡体根本不构建 DOM（见 setToolBodyPending），
   于是「点开才知道这条调用干了什么/输出了什么」，一轮 50 次工具调用 = 50 次点击。
   对标 Codex 主消息流（一行语义摘要 + PREVIEW_LINES 头部预览 + 「… +N lines」计数）
   与 ZCode 收起态摘要（resolveReasoningStreamingSummary 取末条非空行）：
   在标题行内常驻一段极窄的文本预览（与图标/工具名同一条行，见 .preview-inline），
   不构建卡体、不参与 diff 着色，成本仅一个 span。
   取行口径分两类：工具输出看【首行】（结果概览，与 Codex 一致）；
   连续思考看【末行】（最新进展才有意义，与 ZCode 一致）。 */
var PREVIEW_MAX_CHARS = 160;
function pickPreviewLine(text, fromEnd) {
    if (!text) return null;
    var lines = text.split('\n');
    var hit = null, hitIdx = -1;
    if (fromEnd) {
        for (var i = lines.length - 1; i >= 0; i--) {
            if (lines[i].trim() !== '') { hit = lines[i]; hitIdx = i; break; }
        }
    } else {
        for (var j = 0; j < lines.length; j++) {
            if (lines[j].trim() !== '') { hit = lines[j]; hitIdx = j; break; }
        }
    }
    if (hit === null) return null;
    var rest = fromEnd ? hitIdx : lines.length - 1 - hitIdx;
    var c = clipPreview(hit.trim());
    return { text: c.text, full: c.full, more: rest > 0 ? rest : 0 };
}
/* 写/更新/清空某宿主的预览摘要（空文本时移除节点，不留占位）。
   取行口径两类：工具输出取首行（结果概览）、思考取末行（最新进展），
   由 fromEnd 决定；两者落盘规则一致（都在 header 内）。 */
function setPreviewLine(hostEl, cls, text, fromEnd) {
    if (!hostEl) return;
    applyPreviewLine(hostEl, cls, pickPreviewLine(text, fromEnd));
}
/* DOM 落盘唯一入口：全量版与增量版共用，避免两条路径的落点/清理规则漂移。
   【落点 = header 内（与图标同一条行）】预览不再是卡体里的独立一行：
   独立行会随流式内容增删反复出现/移除，卡片高度随之忽高忽低
   （用户实测抱怨的「忽高忽低」即源于此）；并入 header 后折叠态恒定单行高度。
   视觉顺序不由 DOM 位置决定：.preview-inline 的 CSS order 把它钉在参数摘要之后、
   耗时/状态点之前（见 app.css），故统一 appendChild 到 header 末尾即可。
   header 查找按类名映射 + 首子元素校验（两种宿主的 header 恰都是首个子元素，
   但不写死这一脆弱前提，找不到时静默返回，维持旧约定「宿主结构异常就不渲染」）。 */
var PREVIEW_HEADER_CLASS = {
    'tool-card-preview': 'tool-card-header',
    'thinking-block-preview': 'thinking-block-header'
};
function applyPreviewLine(hostEl, cls, p) {
    if (!hostEl) return;
    var headerCls = PREVIEW_HEADER_CLASS[cls];
    var header = null;
    if (headerCls) {
        var first = hostEl.firstElementChild;
        if (first && String(first.className || '').split(/\s+/).indexOf(headerCls) >= 0) {
            header = first;
        }
    }
    if (!header) return;
    /* 仍限 header 的直接子元素：预览与卡内其它元素同层不嵌套；
       后代选择器会抓到嵌套子卡的预览（agent 卡体内嵌子工具卡），不得回退。 */
    var el = header.querySelector(':scope > .' + cls);
    if (!p) { if (el) el.parentNode.removeChild(el); return; }
    if (!el) {
        el = document.createElement('span');
        /* 双类名：语义类（tool-card-preview / thinking-block-preview）供测试与排查定位，
           .preview-inline 承载「并入标题行」的统一样式与 CSS 契约。 */
        el.className = cls + ' preview-inline';
        header.appendChild(el);
    }
    el.textContent = p.more > 0 ? p.text + ' \u00b7 +' + p.more : p.text;

}

/* ===== 末行预览的增量跟踪器（流式路径专用）=====
   【为何不能直接复用 pickPreviewLine(…, true)】思考块每来一帧都会触发一次 afterRender，
   而 thinkingBuffer 是持续追加的：每帧对【全文】split('\n') 会分配「整行数组 + 每行一个字符串」，
   单帧 O(n)、整轮累计 O(n²)。实测（.tmp/preview_gc_bench.js）：
     19KB 思考 / 2000 帧 → 累计临时分配 44.8MB（增量版 0.58MB，77×）
     88KB 思考 / 8000 帧 → 累计临时分配 666MB（增量版 2.3MB，296×）
   注意这【不是掉帧问题】：CPU 维度 8000 帧累计 494ms ≈ 每帧 0.062ms，只占 16.7ms 帧预算 0.37%。
   真正的代价是分配速率（88KB 思考下平均 83KB/帧的垃圾），会显著抬高 minor GC 频率——
   为「一行摘要」这种低价值 UI 付出这个量级不划算，故做增量。

   【为何工具输出路径不做增量】它是 action_end 的单次调用（无流式工具输出帧），
   实测 1MB 输出 split 仅 0.508ms；而零分配 indexOf 扫描在回放批量场景反而更慢
   （60 卡：0.487ms/卡 vs split 0.324ms/卡）。单次调用 + 更简单 = 保持 split，不做过度优化。

   【生命周期】跟踪器状态必须与 thinkingBuffer 严格同步：buffer 被重置的三处
   （新建块 / 复用块 / 收敛）都要一并重置，否则 scanned 与实际内容错位。
   另有兜底：text.length < scanned 时自行全量重扫（防漏重置导致永久错位）。
   收敛帧（finishThinkingBlockCore）刻意走全量 pickPreviewLine 而非跟踪器——
   单次调用成本可忽略，却能把定稿摘要校正到权威值，等于给增量路径上了一道自检。 */
function createEndLineTracker() {
    return { scanned: 0, partial: '', lineIdx: 0, lastText: '', lastFull: '', lastIdx: -1 };
}
/* 增量推进并返回与 pickPreviewLine(text, true) 等价的结果（实测 2000 帧文本与 more 计数零差异）。
   more 口径：命中末行之前已完成的行数（与全量版的 hitIdx 一致，partial 行本身不计入）。 */
function trackEndLine(st, text) {
    if (!st) return pickPreviewLine(text, true);
    if (!text) { resetEndLineTracker(st); return null; }
    /* 兜底：文本比已扫描长度还短 = buffer 被外部重置过，跟踪器作废，从 0 重扫。
       （不做这个兜底的话，一次漏重置就会让 scanned 永久大于实际长度，
       之后每帧 slice 出空串、摘要永远定格在错位那一刻。） */
    if (text.length < st.scanned) resetEndLineTracker(st);

    var delta = text.slice(st.scanned);
    st.scanned = text.length;

    /* 快路径：本帧不含换行 → 行结构未变，只需把 delta 并入未完成的 partial 行。
       绝大多数流式帧走这里（token 粒度追加，换行是少数），成本从 O(全文) 降到 O(delta)。 */
    if (delta.indexOf('\n') < 0) {
        st.partial += delta;
        return endLineResult(st);
    }

    /* 慢路径：本帧跨了行边界，需把 partial+delta 里已完成的行结算进 lastText/lastIdx */
    var buf = st.partial + delta;
    var pos = 0, nl;
    while ((nl = buf.indexOf('\n', pos)) >= 0) {
        var done = buf.slice(pos, nl).trim();
        pos = nl + 1;
        if (done !== '') { var cd = clipPreview(done); st.lastText = cd.text; st.lastFull = cd.full; st.lastIdx = st.lineIdx; }
        st.lineIdx++;
    }
    st.partial = buf.slice(pos);
    return endLineResult(st);
}
function resetEndLineTracker(st) {
    st.scanned = 0; st.partial = ''; st.lineIdx = 0; st.lastText = ''; st.lastFull = ''; st.lastIdx = -1;
}
/* 由跟踪器当前状态产出与 pickPreviewLine(text, true) 等价的结果：
   优先取「正在输入的 partial 行」，为空则回退到最近一条已完成行。 */
function endLineResult(st) {
    /* 必须 .trim()（双端）：全量版 pickPreviewLine 对命中行做 .trim()，
       只去尾空白会让行首缩进保留下来，两条路径结果不一致（思考文本常有缩进列表）。 */
    var cur = st.partial.trim();
    if (cur !== '') {
        var c = clipPreview(cur);
        return { text: c.text, full: c.full, more: st.lineIdx };
    }
    if (st.lastIdx >= 0) return { text: st.lastText, full: st.lastFull, more: st.lastIdx };
    return null;
}
/* 超长行裁切。返回【裁切后的可见文本】与【未裁切的全文】两份：
   全文用于 title（悬停读到完整行），否则 title 与可见文本信息重复、毫无价值。
   （这是我实现时真实写出过的缺陷：title 直接存 clip 后的文本，
   而 textContent 还多了「· +N」后缀，结果 title 比可见文本还短——注释却声称「可悬停读全文」。） */
function clipPreview(s) {
    if (s.length <= PREVIEW_MAX_CHARS) return { text: s, full: s };
    return { text: s.substring(0, PREVIEW_MAX_CHARS - 1) + '…', full: s };
}
/* 增量写入预览行：与 setPreviewLine 同一套 DOM 规则（共用 applyPreviewLine），仅取行方式换成跟踪器。 */
function setPreviewLineIncremental(hostEl, cls, text, st) {
    if (!hostEl) return;
    applyPreviewLine(hostEl, cls, trackEndLine(st, text), false);
}
/* 思考预览跟踪器：挂在 holder 上，与 thinkingBuffer 同生命周期。
   为何不写进 app-base.js / 智能体 holder 的字面量初始化：惰创建即可，
   避免为两个 holder 定义各加一个字段（字段漏初始化比 undefined 更难查）。 */
function thinkingPreviewTracker(h) {
    if (!h._endLineTracker) h._endLineTracker = createEndLineTracker();
    return h._endLineTracker;
}
/* 与 thinkingBuffer 的重置严格配对：buffer 归零而跟踪器不归零，
   就会让 scanned 永久大于实际长度，之后每帧 slice 出空串、摘要定格在错位那一刻。
   （trackEndLine 内还有 text.length < scanned 的兜底重扫，两处一道防线。） */
function resetThinkingPreview(h) {
    if (h._endLineTracker) resetEndLineTracker(h._endLineTracker);
}

/* 卡体跟随底部：智能体卡体（.agent-card-body）是限高滚动容器，流式内容到达时需主动置底，
   否则新内容会隐在卡体视口下方（用户看不到正在输出什么）。用户在卡内主动向上翻看时停止跟随。

   停跟随的判据必须是【滚动方向】而非【距底部距离】，原因见下方 scroll 监听的注释。 */
function followAgentCardBody(bodyEl, st) {
    if (!bodyEl) return;
    if (st && st.bodyUserScrolledUp) return;
    bodyEl.scrollTop = bodyEl.scrollHeight;
}
/* holder 版跟随：主线路 holder（sess）无 bodyEl（正文直接落在消息区），对其为空操作。 */
function followHolderBody(h) {
    if (!h) return;
    followAgentCardBody(h.bodyEl, h);
}

/* ===== 智能体卡动作（全局委托的动作实现，见 app-event-delegate.js） ===== */

function agentCardToggle(card) {
    if (!card) return;
    $(card).toggleClass('expanded');
    notifyBatchWindowResize(card);
}
window.agentCardToggle = agentCardToggle;

/* 卡体滚动：用户主动向上翻看时停止自动跟随（写入各智能体自身状态，并行互不污染）。
   判据必须是【真实向上滚动】而非 gap>60，理由见建卡处注释（置底/内容增长都会拉大 gap，
   用距离判据会自锁成「卡内不再加载任何消息」）。 */
function agentBodyScroll(bodyEl) {
    if (!bodyEl) return;
    var agentState = bodyEl._agentState;
    if (!agentState) return;
    var top = bodyEl.scrollTop;
    var prev = agentState._lastBodyScrollTop == null ? top : agentState._lastBodyScrollTop;
    agentState._lastBodyScrollTop = top;
    var gap = bodyEl.scrollHeight - top - bodyEl.clientHeight;
    // 已在底部附近（含用户主动滚回底部）：无条件恢复跟随。
    if (gap <= 60) { agentState.bodyUserScrolledUp = false; return; }
    // 仅当位置真的往上走了，才认定为用户在翻看历史内容。
    if (top < prev) agentState.bodyUserScrolledUp = true;
}
window.agentBodyScroll = agentBodyScroll;

/* 通用「切 expanded 类」动作（并行批次组标题用）。 */
function toggleExpanded(el) {
    if (el) $(el).toggleClass('expanded');
}
window.toggleExpanded = toggleExpanded;

/* 在 holder 上确保 thinking-block。正文指针推进逻辑（主线路与智能体一致）：
   当前正文容器已有内容（含缓冲中待渲染内容）时先收敛并新开正文容器，新思考块落在旧正文之后、
   后续正文落在思考块之后；无内容时思考块就当前位置、复用当前正文容器。
   opts.placeFresh(freshMd)：新正文容器落点；opts.placeBlock(block, pointerEl)：思考块落点
   （pointerEl 为当前正文容器，可能为 null）。 */
function ensureThinkingBlockCore(sess, h, opts) {
    if (h.thinkingBlockEl) {
        /* 后台 agent_start 可以在主思考仍流式输出时推进正文指针。此时不能立刻
           finishThinkingBlockCore：app-streaming 对后台帧刻意不收敛主思考，插卡
           不能绕过这道保护而把「正在思考」提前改成「思考完成」。
           但旧块仍停在卡前，下一次主 reason 也绝不能继续写回那里。真正续写时
           再收口旧块，随后走下方正常新建流程，把新块落到卡后的当前正文指针旁。 */
        var activeBlock = h.thinkingBlockEl;
        var activePointer = h.currentBubbleEl;
        var activeParent = activeBlock.parentNode;
        if (activePointer && activeParent && activePointer.parentNode === activeParent) {
            var siblings = activeParent.children || [];
            var blockAt = Array.prototype.indexOf.call(siblings, activeBlock);
            var pointerAt = Array.prototype.indexOf.call(siblings, activePointer);
            var crossedAgent = false;
            if (blockAt >= 0 && pointerAt > blockAt) {
                for (var bi = blockAt + 1; bi < pointerAt; bi++) {
                    var between = siblings[bi];
                    if (between && between.classList && between.classList.contains('agent-card')) {
                        crossedAgent = true;
                        break;
                    }
                }
            }
            if (crossedAgent) {
                finishThinkingBlockCore(sess, h);
                // 智能体是真实时序边界，卡后思考不得在五秒窗口内搬回卡前复用。
                h._lastFinishedThinkingBlockEl = null;
                h._thinkingInterruptedByAction = true;
            } else {
                return activeBlock;
            }
        } else {
            return activeBlock;
        }
    }
    // 交错思考复用窗口：模型在同一 run 内交替产出思考与正文（interleaved thinking，
    // 真实会话实测单 run 21 次 reason/text 切换）时，每段正文都会收敛思考块并推进正文指针，
    // 下一段思考又新开块——UI 被撕成「N 个思考完成条 + N 段正文碎片」的交替矩阵（用户截图现象）。
    // 同 run、中间无工具派发、且距上次收敛未超阈值时复用刚收敛的块：恢复流式外观继续追加思考，
    // 正文指针不动，UI 收敛为「一个思考块 + 连续正文」。真轮边界（user/done/trace）与工具派发
    // 都会打破复用条件，多轮对话与工具夹心的版式不受影响。
    if (h._lastFinishedThinkingBlockEl && h._lastThinkingRunId
            && h._lastThinkingRunId === sess.currentRunId
            && !h._thinkingInterruptedByAction
            && (sess._replayClock || Date.now()) - (h._lastFinishedThinkingAt || 0) < 5000) {
        var reused = h._lastFinishedThinkingBlockEl;
        h._lastFinishedThinkingBlockEl = null;
        if (reused.parentNode) {
            h.thinkingBlockEl = reused;
            /* 【DOM 停泊 · 写方约定】复用块若处于折叠态，正文已被收成字符串：下面要按当前 DOM
               结构找 .thinking-inner-out 并追加新段，必须先还原，否则查询恒为 null、新段会
               掉到灰底块之外（裸文本贴左缘）。 */
            if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.restore(reused);
            h.thinkingBodyWrapEl = $(reused).find('.thinking-block-body')[0];
            /* 滚动委托按 wrap._thinkingHolder 反查写入对象，故**复用路径也必须打标**。
               新建路径打的标只覆盖那一次；复用块可能来自另一 holder（跨卡检测后另起、
               或历史块被本轮重新激活），不重打就会把「用户已上翻」写进上一个 holder，
               本轮的自动跟随判定失效（表现为思考区不再跟随或跟随停不下来）。 */
            if (h.thinkingBodyWrapEl) h.thinkingBodyWrapEl._thinkingHolder = h;
            // 旧体的增量渲染器已在 finish() 里全量收敛并释放 buf：再 append 会清空已渲染内容
            // 重来（createStreamMd 的 !active 重置分支）。故新思考段落在同块体内的新 md-content：
            // 视觉上仍是一个思考块，上段内容保留在上、新段流式续在下。
            var reuseBody = $('<div>').addClass('md-content')[0];
            /* 【code review 修复 2026-11】新段必须落进灰底块 .thinking-inner-out：
               直接 append 到 wrap 会绕过灰底/34px 缩进层，第二段思考变裸文本贴左缘
               （与首段形态分叉，正是用户报的「思考没有阴影块/缩进凸出」在复用路径回潮）。
               旧历史块无 inner 层时回落 wrap（不改造历史 DOM）。 */
            var reuseInner = h.thinkingBodyWrapEl
                ? $(h.thinkingBodyWrapEl).find('.thinking-inner-out')[0] : null;
            if (h.thinkingBodyWrapEl) (reuseInner || h.thinkingBodyWrapEl).appendChild(reuseBody);
            h.thinkingBodyMdEl = reuseBody;
            h.thinkingBuffer = '';
            resetThinkingPreview(h);   // 与上一行严格配对：复用块重开一段思考，跟踪器必须归零
            $(reused).addClass('streaming');
            var rlabel = $(reused).find('.thinking-block-label')[0];
            if (rlabel) {
                $(rlabel).text(GourdI18n.t('chat.thinking_in_progress'));
                rlabel.setAttribute('data-i18n-thinking', 'progress');
                rlabel.removeAttribute('data-i18n-elapsed');
            }
            var rheader = $(reused).find('.thinking-block-header')[0];
            if (rheader && !$(reused).find('.thinking-timer-wrap')[0]) {
                rheader.insertAdjacentHTML('beforeend',
                    '<span class="thinking-timer-wrap" style="margin-left:4px"><span class="thinking-current-timer">0s</span></span>');
            }
            startThinkingTimer(h, 'thinkingBlockTimerId', 'thinkingBlockStartTime', $(reused).find('.thinking-current-timer')[0]);
            return h.thinkingBlockEl;
        }
    }
    var cur = h.currentBubbleEl;
    // 「已有正文」不能只看 DOM：正文经 requestAnimationFrame 异步落盘，chunk 密集到达时
    // text 的内容可能仍缓存在 reasonBuffer 里、渲染帧尚未触发，此刻 md-content 还是空的。
    // 若此时仅凭 children/textContent 判空，会把思考块插到空气泡之前，随后待渲染的正文落进该气泡，
    // 造成「先到的正文反被顶到后到的思考块之下」（思考块错误置顶）。故把待渲染缓冲一并计入。
    var hasPendingText = !!(h.reasonBuffer && h.reasonBuffer.trim().length > 0);
    var hasContent = cur && ((cur.children && cur.children.length > 0) || (cur.textContent || '').trim().length > 0 || hasPendingText);
    if (hasContent) {
        // 先把增量渲染器挂起的尾部刷进旧气泡（finish 内部取消 rAF 并全量收敛），避免其稍后写入新（错误）气泡。
        // 判定条件用「渲染器仍处流式态」而非 hasPendingText：hasContent 也可能仅由 children/textContent
        // 成立（如 reasonBuffer 已被 advanceBodyPointer 清空），此时旧渲染器的 tail 区若仍挂着未提交尾部，
        // 不收尾就换容器会让它被永久遗弃在页面上（表现为与 stable 区并列的「重复正文」）。
        if (cur._streamMd && cur._streamMd.active) {
            cur._streamMd.finish();
            if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(cur);
            if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(cur);
        }
        h.reasonBuffer = '';
        var freshMd = $('<div>').addClass('md-content')[0];
        opts.placeFresh(freshMd);
        h.currentBubbleEl = freshMd;
        cur = freshMd;
    }
    var block = createThinkingBlockEl(sess);
    opts.placeBlock(block, cur);
    h.thinkingBlockEl = block;
    h.thinkingBodyMdEl = $(block).find('.thinking-block-body .md-content')[0];
    h.thinkingBodyWrapEl = $(block).find('.thinking-block-body')[0];
    /* 思考区域滚动（判断用户是否主动向上翻看）改由 app-event-delegate.js 在 document
       捕获阶段统一收（scroll 不冒泡），动作实现 thinkingBodyScroll 按 holder 反查。
       口径不变：写入 holder 自身，主线路与各智能体独立、互不污染。 */
    if (h.thinkingBodyWrapEl) h.thinkingBodyWrapEl._thinkingHolder = h;
    h.thinkingBuffer = '';
    resetThinkingPreview(h);   // 与上一行严格配对：新建思考块，跟踪器从空开始
    var currentTimerSpan = $(block).find('.thinking-current-timer')[0];
    startThinkingTimer(h, 'thinkingBlockTimerId', 'thinkingBlockStartTime', currentTimerSpan);
    return h.thinkingBlockEl;
}

/* 思考体滚动（委托动作，捕获阶段派发）：距底 >60px 视为用户主动上翻，停止自动跟随。
   holder 由建块时打的 _thinkingHolder 反查 —— 与原闭包同一个对象，主线/各智能体互不污染。 */
function thinkingBodyScroll(wrap) {
    if (!wrap) return;
    var h = wrap._thinkingHolder;
    if (!h) return;
    var gap = wrap.scrollHeight - wrap.scrollTop - wrap.clientHeight;
    h.thinkingUserScrolledUp = gap > 60;
}
window.thinkingBodyScroll = thinkingBodyScroll;

/* 收敛 holder 的 thinking-block（主线路与智能体卡片共用） */
function finishThinkingBlockCore(sess, h) {
    if (!h.thinkingBlockEl) return;
    stopThinkingTimer(h, 'thinkingBlockTimerId', 'thinkingBlockStartTime');
    if (h.thinkingBodyMdEl) {
        getStreamMd(h.thinkingBodyMdEl).finish();
    }
    if (h.thinkingBodyMdEl && typeof processMermaidBlocks === 'function') processMermaidBlocks(h.thinkingBodyMdEl);
    $(h.thinkingBlockEl).removeClass('streaming');
    var elapsed = '';
    if (h.thinkingBlockStartTime) {
        elapsed = ' (' + Math.floor((Date.now() - h.thinkingBlockStartTime) / 1000) + 's)';
    }
    var label = $(h.thinkingBlockEl).find('.thinking-block-label')[0];
    if (label) {
        $(label).text(GourdI18n.t('chat.action_thinking_done') + elapsed);
        label.setAttribute('data-i18n-thinking', 'finished');
        label.setAttribute('data-i18n-elapsed', elapsed);
    }
    $(h.thinkingBlockEl).find('.thinking-block-dots').remove();
    $(h.thinkingBlockEl).find('.thinking-timer-wrap').remove();
    /* 收敛后不再刷 afterRender，补写一次把摘要定在最后一行（否则停在收敛前那一帧）。
       此处刻意用【全量】setPreviewLine 而非跟踪器：单次调用成本可忽略，却能把定稿摘要
       校正到权威值——相当于给整轮流式增量路径上了一道自检（增量若有累积偏差，定稿即纠正）。 */
    setPreviewLine(h.thinkingBlockEl, 'thinking-block-preview', h.thinkingBuffer, true);
    // 登记复用窗口（见 ensureThinkingBlockCore 头部注释）：同 run 的交错思考在短时间内
    // 再次到来时复用本块，而不是新开一个「思考完成」条把正文撕碎。
    h._lastFinishedThinkingBlockEl = h.thinkingBlockEl;
    h._lastFinishedThinkingAt = sess._replayClock || Date.now();
    h._lastThinkingRunId = sess.currentRunId || null;
    // 思考块收敛即代表「上次收敛之后没有工具夹心」的窗口重新开启
    h._thinkingInterruptedByAction = false;
    h.thinkingBlockEl = null;
    h.thinkingBodyMdEl = null;
    h.thinkingBodyWrapEl = null;
    h.thinkingBuffer = '';
    resetThinkingPreview(h);   // 与上一行严格配对：收敛后 holder 可被复用，跟踪器必须归零
}

/* 思考 chunk 增量渲染（holder 的思考块体），主线路与智能体卡片共用 */
function appendReasonChunkCore(sess, h, text) {
    var clean = clearThinkTags(text);
    h.thinkingBuffer += clean;
    var mdEl = h.thinkingBodyMdEl;
    if (!mdEl) return;
    // 增量渲染：stable 块只追加一次，tail 每帧重建（极小），消除逐帧全量 innerHTML 重建引起的闪烁
    var r = getStreamMd(mdEl);
    r.afterRender = function() {
        if (!h.thinkingBlockEl) return;
        /* 收起态也要能看到「现在在想什么」：取末条非空行。思考是连续文本，
           首行往往是十几秒前的旧内容，故与工具输出相反口径取【末行】（同 ZCode）。
           流式高频路径，必须用增量跟踪器：每帧只处理新增片段，避免对全文 split 的 O(n²) 分配。 */
        setPreviewLineIncremental(h.thinkingBlockEl, 'thinking-block-preview', h.thinkingBuffer, thinkingPreviewTracker(h));
        if (h.thinkingBodyWrapEl) {
            // 仅当用户未主动向上滚动时才自动跟随底部
            if (!h.thinkingUserScrolledUp) {
                h.thinkingBodyWrapEl.scrollTop = h.thinkingBodyWrapEl.scrollHeight;
            }
        }
        // 智能体卡体自身也是滚动容器：内层思考块滚到底不代表它在卡体视口内，需同步跟随
        followHolderBody(h);
        // 统一走 scrollToBottom 协调器：内部复查用户上滚/回放 _skipScroll/锚定锁，
        // 直接同步赋值会绕开这些保护，把用户拉回底部（滚动抖动来源）
        if (sess.sessionId === activeSessionId && !sess._skipScroll) {
            scrollToBottom();
        }
    };
    r.append(clean);
}

/* 正文 chunk 增量渲染：reasonBuffer 同步记录待渲染文本（供思考块防置顶判定），
   afterRender 统一负责代码块按钮与滚动跟随。ensureEl 返回 holder 当前正文容器。 */
function appendBodyContentCore(sess, h, text, append, ensureEl) {
    var clean = clearThinkTags(text);
    h.reasonBuffer = append ? (h.reasonBuffer || '') + clean : clean;
    var el = ensureEl();
    /* 【Qoder 多折叠组】主线路正文到达 = 批次边界：把当前运行批次收口（成员折叠成
        「执行工具 N 次」组），随后工具/思考行开新盖子。一轮里因此并列存在多个折叠组，
        组间夹着常驻可见的正文 —— 与 Qoder 截图形态一致（用户 2026-11 指定）。
        【方案A · 卡内同构】子代理卡体内的正文到达同样是卡内批次的边界：closeBatch
        传 st（智能体状态）收口该卡体内部的 running 盖子（不动主气泡批次）。
        closeBatch 幂等（无运行盖子即 no-op）。

        【纯空白正文不是边界 · 2026-12-16 用户报障「用 responses 接口，一轮被拆成
        『执行工具 6 次 · 思考 1 次 / 5 次 · 思考 1 次 / 2 次 · 思考 1 次 / …』一串碎折叠组」】
        真实落盘帧实证：Responses 网关在每个推理回合开头会下发内容恰为空白字符的
        output_text.delta（`text` 帧 text=" "，成对出现）。旧实现把【任何】text 帧都当
        正文边界调 closeBatch，于是每个空白帧都把运行中批次收口、其后的工具/思考另开
        新盖子 —— 一轮里没有任何可见正文，却被切成 N 个折叠组（用该 run 的帧按旧口径
        复算，分组序列与用户截图逐组一致）。
        判据与回放重建 rebuildBatches（`el.textContent.trim()` 非空才切批）、整轮分类
        hasVisibleText 同源：**本帧**正文去掉首尾空白后非空才算边界；纯空白帧既不收口
        旧批，也不影响后续过程行归入当前批。
        【为何按本帧而非累计】累计判定（h.reasonBuffer）有真实隐患：reasonBuffer 只在
        advanceBodyPointer / 新建思考块 / 重传回滚时清空，action_start 并不清它。于是
        「真正文 → 工具开新批 → 空白帧」这一形态下，空白帧会因残留的旧正文被误判为
        边界，把**刚开的新批次**提前收口（碎组换一种方式复活）。本帧判定无此耦合：
        逐 token 流式到达时首帧恰为空白、后续帧补上真正文，仍在真正文那一帧正常收口。 */
    var visibleBody = clean.trim().length > 0;
    if (visibleBody && typeof window !== 'undefined' && window.GourdTurnBatch) {
        try {
            if (h === sess) window.GourdTurnBatch.closeBatch(sess);
            else if (h.bodyEl) window.GourdTurnBatch.closeBatch(sess, null, h);
        } catch (e) { /* 展示增强 */ }
    }
    // 增量渲染：stable 块只追加一次，tail 每帧重建（极小），消除逐帧全量 innerHTML 重建引起的闪烁
    var r = getStreamMd(el);
    r.afterRender = function() {
        // 流式接收过程中不写 data-md-raw（该属性是复制源，仅由 finishStream 后后端最终答案写入）；
        // 避免复制到被工具调用切开的中间片段。
        // 按钮仅添加一次（通过 data-hljs-collected 标记跳过已有按钮的 pre）
        if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(el);
        // 智能体卡体限高滚动，正文增量到达时跟随卡内底部（主线路无 bodyEl，空操作）
        followHolderBody(h);
        // 流式过程中不实时高亮，等 finishStream 时再一次性处理，避免高亮引起的布局跳动
        if (sess.sessionId === activeSessionId) {
            // 统一走 scrollToBottom 协调器（内部复查 userScrolledUp / _skipScroll / 锚定锁）：
            // 直接同步赋值虽快一帧，但绕开了回放与锚定保护，会把用户拉回底部造成抖动
            if (!sess._skipScroll) {
                scrollToBottom();
            }
        }
    };
    if (append) r.append(clean); else r.replace(clean);
}

/* 判定正文容器是否「视觉为空」：无文本且无块级内容。
   指针推进遗留的空 .md-content 会被 padding 撑高、夹在两张卡之间时阻止 margin 折叠，
   造成卡片间隔忽高忽低；仅空白文本 chunk 渲染出的空 <p> 残留同理，需清除。 */
function isVisuallyEmptyMd(el) {
    if (!el || !el.parentNode) return false;
    // 携带 data-md-raw 的容器是复制按钮的权威数据源（appendTraceBadge 写入的后端最终答案）。
    // 这类容器可能自身没渲染任何正文（正文被工具卡切走后指针新开的空容器），视觉上确实为空，
    // 但一旦被清扫掉，复制会静默回退到「尾部片段」甚至空串。故先于视觉判定短路保留。
    if (el.getAttribute && (el.getAttribute('data-md-raw') || '').trim()) return false;
    if ((el.textContent || '').trim()) return false;
    return !el.querySelector('img,pre,table,ul,ol,hr,blockquote,canvas,svg');
}

/* 清扫容器内视觉为空的正文容器（仅气泡/智能体卡体的直接子级，不动 thinking-block-body 内的 md）。
   智能体卡体与主气泡同构（thinking-block / tool-card / md-content），指针推进遗留的空 .md-content
   与空白 chunk 渲染出的空 <p> 残留同样会撑出参差间距，需一并清扫。 */
function purgeEmptyMdBlocks(container) {
    if (!container) return;
    $(container).find('.msg-bubble > .md-content, .agent-card-body > .md-content').each(function() {
        if (isVisuallyEmptyMd(this)) $(this).remove();
    });
}

/* 推进正文指针：工具卡/思考块产出后新开空 .md-content，让后续到达的正文写入卡片下方，
   而非停留在旧气泡里被卡片顶到上方。主线路与智能体卡片共用。 */
function advanceBodyPointer(sess, h, insertFresh) {
    if (!h) return;
    // 工具卡/插话是思考段的真实分界：派发后不得再复用上一个已收敛的思考块，
    // 否则「工具夹心」会被折叠进旧思考块，版式语义错乱（见 ensureThinkingBlockCore 复用窗口）。
    h._thinkingInterruptedByAction = true;
    // 换容器前必须收尾旧容器的流式渲染器：其 tail 区可能还挂着「未提交尾部」，而指针一推进，
    // 旧容器既不会再有帧驱动、也不会有人 finish 它（finishStream 只收尾当前容器），
    // 残留 tail 会与 stable 区并列固化成「重复正文」。finish() 内部取消挂起帧并全量收敛。
    var prev = h.currentBubbleEl;
    if (prev && prev._streamMd && prev._streamMd.active) {
        prev._streamMd.finish();
        // finish 会全量重建 innerHTML，复制按钮与高亮标记随之丢失，需补挂（与 ensureThinkingBlockCore 一致）
        if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(prev);
        if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(prev);
    }
    h.reasonBuffer = '';
    /* 【孤儿指针根因修复 · 2026-11-25 用户报障「卡片跑到上面/工具帧不全/思考跑出来」】
       旧顺序是「先 remove 空旧 md → 再 insertFresh」。remove 之后 currentBubbleEl
       仍指向已脱离 DOM 的旧节点（非 null 但 parentNode === null）；insertFresh
       （insertBeforeActions）的兜底守卫只判 null 不判游离，ensureAssistantBubble
       原样返回这个孤儿指针 → 兜底失败 → 新 md 被 append 进游离的 renderTarget，
       此后整轮正文/思考/工具全部写进不可见容器：用户看到变更卡压在残缺过程区上方、
       工具帧只剩零星几个、思考平铺外漏。修法：先插新壳、再摘旧空壳——指针交接全程
       不出现「非 null 但游离」的窗口，insertBeforeActions 恒以真实气泡为锚。 */
    var staleMd = h.currentBubbleEl;
    var freshMd = $('<div>').addClass('md-content')[0];
    insertFresh(freshMd);
    h.currentBubbleEl = freshMd;
    if (staleMd && staleMd !== freshMd && isVisuallyEmptyMd(staleMd)) $(staleMd).remove();
    /* 已经收敛的思考在指针交接后仍挂在上一个正文之前。只清「可复用引用」，
       保留 holder 上已运行的 thinkingBlockEl：后台智能体不得提前结束主思考；
       下一次 reason 会由 ensureThinkingBlockCore 检测跨卡并在新位置另起一块。 */
    h._lastFinishedThinkingBlockEl = null;
}

function ensureThinkingBlock(sess) {
    ensureAssistantBubble(sess);
    return ensureThinkingBlockCore(sess, sess, {
        placeFresh: function(el) { insertBeforeActions(sess, el); },
        placeBlock: function(block, pointerEl) { $(pointerEl).before(block); noteBatchInsert(sess, block); }
    });
}

function setAssistantTime(sess, ts) {
    var row = sess.currentBubbleEl ? $(sess.currentBubbleEl).closest('.msg-row')[0] : null;
    if (!row) return;
    var timeEl = $(row).find('.msg-time')[0];
    if (!timeEl) return;
    $(timeEl).text(formatMsgTime(ts || Date.now()));
    timeEl.style.display = '';
}

function insertBeforeActions(sess, el) {
    /* 插入序号：本函数是主气泡所有块级内容（正文/思考块/工具卡/徽标）的唯一插入漏斗，
       故在这里给每个块盖一个会话内单调递增的章，就能回答「这个块是哪一次尝试产出的」。
       用途只有一个——流中断重传时精确回滚（见 discardPartialRetryDom）。
       不能用 data-run-id 代替：一个 run 只有一个 .msg-bubble，里面装着该 run 所有 turn
       的块，而中断只作废<b>当前 turn</b>；按 runId 删会连带抹掉本 run 早前已执行完的
       工具卡（写过的文件、跑过的测试），那是必须保留的证据。 */
    if (sess && el && el.setAttribute) {
        sess._insSeq = (sess._insSeq || 0) + 1;
        el.setAttribute('data-ins-seq', String(sess._insSeq));
    }
    // 若存在常驻的内联等待指示器，新内容应插在其上方，保证指示器始终在气泡底部。
    var anchor = (sess.inlineThinkingEl && sess.inlineThinkingEl.parentNode) ? sess.inlineThinkingEl : null;
    if (anchor) { $(anchor).before(el); noteBatchInsert(sess, el); return; }
    /* currentBubbleEl 兜底重建：空闲态（finishStream 后）与回放态（replaySession 遇 done 后
       都会 resetStreamState 把 currentBubbleEl 置 null）下，任何需要插入内容块的调用方
       （appendAgentBadge 建智能体卡、问答记录、HITL 卡等）都会在下一行裸解引用
       currentBubbleEl.parentNode 时抛 TypeError，并被 onWebChunk 的 try/catch 静默吞掉——
       表现为「卡片根本不出现」且控制台无有效报错。在这里统一兜底，覆盖实时与回放两条路径
       及全部调用方，比在每个 case 里各自补 ensureAssistantBubble 更不易漏。 */
    if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) {
        if (typeof ensureAssistantBubble === 'function') {
            ensureAssistantBubble(sess);
        }
        // 仍拿不到（极端异常）：退回容器直接 append，保证内容至少可见，绝不静默丢弃
        if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) {
            var fallbackRoot = (typeof renderRoot === 'function') ? renderRoot(sess) : sess.container;
            if (fallbackRoot) $(fallbackRoot).append(el);
            noteBatchInsert(sess, el);
            return;
        }
    }
    // 否则插到「页脚」之上。页脚 = meta 行（时间/用量）+ 操作按钮，二者固定在气泡底部，
    // 正文一律累积在 meta 行之上。（曾有 bug：meta 行停在首个内容块之后，被后续流式内容顶到消息顶部。）
    var bubble = sess.currentBubbleEl.parentNode;
    var footer = $(bubble).find('.msg-meta-row').first()[0] || $(bubble).find('.msg-actions').first()[0];
    /* 【2026-11 用户报障「文件变更卡怎么跑到思考上面了」】变更卡宿主（.fch-host）
       也钉在页脚之前：run 收口前落卡（挂起段/迟到帧）后，恢复段的正文/思考/工具若仍
       以页脚为锚会插到宿主【后面】，卡片就压在过程区上方。新内容一律插到宿主【之前】
       （宿主恒在内容流末尾、页脚之前），与 placeHostInBubble 的「正文之后」锚定配合，
       恢复「过程 → 正文 → 变更卡 → 页脚」时序。多宿主（同 run 缝合）取首个。 */
    var fchHost = null;
    if (bubble.children) {
        for (var fh = 0; fh < bubble.children.length; fh++) {
            var fc = bubble.children[fh];
            if (fc && fc.classList && fc.classList.contains && fc.classList.contains('fch-host')) { fchHost = fc; break; }
        }
    }
    var refNode = fchHost || footer;
    /* 【2026-12-01 用户拍板 · 温馨提示行恒在本轮气泡底部】提示行（sess.thinkingEl）垫在页脚
       之上：发出即建，后台返回内容落在它【上方】（内容增长、提示行始终在底部，不隐藏），
       直到任务结束 purgeThinking 才整行移除。
       因此 insertBeforeActions 以本行为锚：新内容落在它上方。若以页脚为锚，工具卡会插到
       提示行与页脚之间，提示行不再是末尾，且工具卡前驱变成非成员行 → noteProcessInsert
       邻接校验判批次被切断（「一轮无正文却被拆成两个折叠组」的根因）。
       只认【本气泡内的直系子节点】，游离/已 purge 的行不作锚。变更卡宿主（fch-host）只在
       run 收口后出现（runSettled 门禁），彼时提示行已 purge，二者不会同屏争位。 */
    var waitRow = sess && sess.thinkingEl;
    if (waitRow && waitRow.parentNode === bubble) refNode = waitRow;
    if (refNode) $(refNode).before(el);
    else $(bubble).append(el);
    noteBatchInsert(sess, el);
}

/* 运行态批次折叠接线（app-turn-display.js 统一模块）：过程行落 DOM 后归入当前批次盖子。
   【2026-12 用户拍板】智能体卡与思考/工具同为过程行，落入当前批次，不再单独切断。
   【空壳不是边界 · code review 修复】.md-content 在这里【不】收口：本接线点收到的
   md 全部是 advanceBodyPointer 指针推进插的【空壳】（真正文 chunk 写进既有壳、不走
   insertBeforeActions），每个 action_end 都推进一次指针 —— 若空壳也收口，一轮 4 个
   工具会碎成 4 个「执行工具 1 次」单成员组（实证复现），正是用户报的碎组形态。
   真正文到达的收口由 appendBodyContentCore 的 closeBatch 负责（那里才有真文本）。
   纯展示增强：模块缺失 / 任何异常都不得影响主渲染链路（与 turn-compact 接线同口径）。 */
function noteBatchInsert(sess, el) {
    try {
        if (typeof window !== 'undefined' && window.GourdTurnBatch) {
            if (el && el.classList) {
                if (el.classList.contains('md-content')) return;   // 指针空壳：非边界，不收口
                /* 【交互卡边界 · 2026-11 用户报障「只要展示 HITL/智能体这两个，页面就会错乱」】
                   待审批 HITL 卡带 .tool-card 类，若走下方 noteProcessInsert 会被当成
                   过程行收进批次成员 → 批次收口时审批按钮随成员隐藏；问答记录同理被吞。
                   二者是等用户拍板 / 已拍板的交互边界：收口当前运行批次、自身永不进成员
                   （模块内 isInteractiveCard 单一判定源）。智能体卡已改与思考/工具同组。
                   【codereview 修复】宿主判定必须与模块 noteProcessInsert 的白名单一致
                   （msg-bubble + agent-card-body）：旧写法只认 msg-bubble，卡内待审批卡
                   （子代理派发需授权工具）会在此提前 return，既不收口卡内 running 盖子、
                   也不落到模块边界分支 = 静默失效。宿主校验整体下放给模块，不再本地复刻。 */
                if (window.GourdTurnBatch.isInteractiveCard
                        && window.GourdTurnBatch.isInteractiveCard(el)) {
                    window.GourdTurnBatch.noteProcessInsert(sess, el);
                    return;
                }
                /* 智能体卡不再是批次边界：落到下方 noteProcessInsert，与思考/工具同一套归组。 */
            }
            window.GourdTurnBatch.noteProcessInsert(sess, el);
        }
    } catch (e) { /* 展示增强失败静默 */ }
}

/* 交互卡（待审批 HITL 卡 / 问答记录）落 DOM 后的批次边界接线：与 noteBatchInsert 的
   交互卡分支同一语义，供【接管骨架卡】等不走 insertBeforeActions 漏斗的插入路径调用
   （appendHitlCard 接管分支：节点早已在消息流里，漏斗不会再见它一次）。
   纯展示增强：模块缺失 / 异常一律静默，绝不影响主渲染链路。 */
function noteInteractiveInsert(sess, el) {
    try {
        if (typeof window !== 'undefined' && window.GourdTurnBatch
                && window.GourdTurnBatch.isInteractiveCard
                && window.GourdTurnBatch.isInteractiveCard(el)) {
            noteBatchInsert(sess, el);
        }
    } catch (e) { /* 展示增强失败静默 */ }
}

/* 【放行/恢复后重算折叠 · 2026-11 codereview 修复】hitl-pending 的【每次】增删都要调一次。
   卡内穿透例外（模块 hasInteractiveCardInside）依赖该类名存在：
   · 摘除（批准 / 拒绝 / hitl_released 放行 / 切完全访问兜底）→ 例外失效，所在轮该重新折叠，
     但 classifyChildren 是纯函数、DOM 标记不会自动跟随 → 旧实现留下【永久常驻】的智能体卡
     与同轮其余过程卡形态分叉（探针实测 CONFIRMED：实时不折、刷新走回放才折）；
   · 加回（提交失败 restoreHitlCardPending）→ 例外重新成立，若之前已折则审批按钮仍被
     display:none 藏住，用户点不到 = 任务卡死。
   模块侧 refreshInteractiveBoundary 自带保守门禁：只重算【已折叠过】的气泡，
   不会给未折叠气泡凭空插按钮。纯展示增强：模块缺失 / 异常一律静默。 */
function refreshHitlFoldBoundary(card) {
    try {
        if (typeof window !== 'undefined' && window.GourdTurnCompact
                && window.GourdTurnCompact.refreshInteractiveBoundary) {
            window.GourdTurnCompact.refreshInteractiveBoundary(card);
        }
    } catch (e) { /* 展示增强失败静默 */ }
}

function finishThinkingBlock(sess) {
    finishThinkingBlockCore(sess, sess);
}

function clearThinkTags(text) {
    return text.replace(/<\s*\/?think\s*>/gi, '');
}

function appendReasonChunk(sess, text) {
    removeThinking(sess);
    ensureThinkingBlock(sess);
    appendReasonChunkCore(sess, sess, text);
}

function finishPendingTool(sess) {
    if (sess.pendingToolCard) {
        var icon = $(sess.pendingToolCard).find('.tool-status-icon')[0];
        if (icon) { icon.className = 'tool-status-icon done'; icon.innerHTML = ''; }

        sess.pendingToolCard = null;
    }
}

/* ===== Tool header meta helpers（类型图标 / 语言图标 / diff 统计 / 文件名回填） ===== */
/* 公共展示模型始终以裸工具名做 icon/i18n/renderer；nested 决定是否隐藏来源前缀。 */
function resolveToolPresentation(toolName, toolTitle, options) {
    options = options || {};
    var model = window.GourdToolPresentation.resolveToolPresentation(toolName, toolTitle, {
        nested: options.nested === true,
        internal: options.internal === true,
        agentName: options.agentName,
        translate: window.GourdI18n ? function(key) { return GourdI18n.t(key); } : null
    });
    return model;
}
window.resolveToolPresentation = resolveToolPresentation;

function toolTypeIcon(name) {
    return resolveToolPresentation(name, null).icon;
}

/* 兼容旧调用入口；新卡片路径应显式传 nested，避免只凭 title 猜测展示上下文。 */
function localizeToolName(toolName, toolTitle, options) {
    return resolveToolPresentation(toolName, toolTitle, options).displayName;
}
window.localizeToolName = localizeToolName;
/* 文件语言图标（emoji，按扩展名映射） */
function langIconEmoji(path) {
    var ext = (String(path).split('.').pop() || '').toLowerCase();
    var map = { java:'\u2615', js:'\ud83d\udfe8', mjs:'\ud83d\udfe8', ts:'\ud83d\udd37', jsx:'\u269b\ufe0f', tsx:'\u269b\ufe0f', py:'\ud83d\udc0d', css:'\ud83c\udfa8', scss:'\ud83c\udfa8', html:'\ud83c\udf10', json:'\ud83d\udd27', xml:'\ud83d\udcf0', md:'\ud83d\udcc4', sql:'\ud83d\uddc4\ufe0f', sh:'\ud83d\udc1a', go:'\ud83d\udc39', rs:'\ud83e\udd80', vue:'\ud83d\udc9a', yml:'\u2699\ufe0f', yaml:'\u2699\ufe0f' };
    return map[ext] || '\ud83d\udcc4';
}
/* 从 diff 文本统计增/删行数（排除 +++/--- 文件头） */
function computeDiffStat(args, text) {
    var diff = (args && typeof args.diff === 'string') ? args.diff : null;
    if (!diff && typeof text === 'string' && text.lastIndexOf('---', 0) === 0) diff = text;
    if (!diff) return null;
    var add = 0, del = 0;
    diff.split('\n').forEach(function(l) {
        if (l.charAt(0) === '+' && l.substr(0, 3) !== '+++') add++;
        else if (l.charAt(0) === '-' && l.substr(0, 3) !== '---') del++;
    });
    return { add: add, del: del };
}
/* 回填工具卡头部：文件名（带语言图标）+ diff 增删统计。幂等，可多次调用。 */
function updateToolHeaderMeta(cardEl, toolName, args, text) {
    var header = $(cardEl).find('.tool-card-header')[0];
    if (!header) return;
    var nameEl = $(header).find('.tool-name')[0];
    if (!nameEl) return;
    var fp = args && (args.file_path || args.path);
    if (fp) {
        var base = String(fp).split(/[\\/]/).pop();
        var fileEl = $(header).find('.tool-file')[0];
        if (!fileEl) {
            fileEl = document.createElement('span');
            fileEl.className = 'tool-file';
            nameEl.parentNode.insertBefore(fileEl, nameEl.nextSibling);
        }
        fileEl.innerHTML = '<span class="tool-file-lang">' + langIconEmoji(fp) + '</span>' + escapeHtml(base);

    }
    var stat = computeDiffStat(args, text);
    if (stat && (stat.add || stat.del)) {
        var anchor = $(header).find('.tool-file')[0] || nameEl;
        var statEl = $(header).find('.tool-diff-stat')[0];
        if (!statEl) {
            statEl = document.createElement('span');
            statEl.className = 'tool-diff-stat';
            anchor.parentNode.insertBefore(statEl, anchor.nextSibling);
        }
        statEl.innerHTML = (stat.add ? '<span class="add">+' + stat.add + '</span>' : '')
            + (stat.del ? '<span class="del">-' + stat.del + '</span>' : '');
    }
}
window.updateToolHeaderMeta = updateToolHeaderMeta;

/* 统一设置卡状态点：唯一真源 = 后端结构化 failed 布尔标识。
   text 文案只用于展示，绝不参与状态判定；失败显示红点，成功显示绿点。 */
function setToolCardStatus(cardEl, text, failed) {
    var icon = $(cardEl).find('.tool-status-icon').first()[0];
    if (!icon) return;

    // 失败判定唯一依赖 failed === true，不再嗅探任何文本前缀或旧帧兼容约定。
    var isError = failed === true;

    setTimeout(function() {
        requestAnimationFrame(function() {
            if (icon) {
                // R6 修复：本回调有 300ms 延迟，与 finishStream 存在竞态。
                // finishStream 对缺帧批次会先把卡片收成 warn（缺帧标记），
                // 若本回调随后无条件覆写为 done，缺帧批次就会被误报成功。
                // 故仅当图标仍处于 loading（尚未被任何收尾逻辑处置）时才落态。
                if (icon.className.indexOf('loading') < 0) return;
                if (isError) {
                    icon.className = 'tool-status-icon reject';
                } else {
                    icon.className = 'tool-status-icon done';
                }
                icon.innerHTML = '';
            }
        });
    }, 300);
}


window.setToolCardStatus = setToolCardStatus;

/* 展示后端下发的工具真实耗时（WebChunk.durationMs，来源 ToolCallEndEvent.getDurationMs()）。
   旧实现从未下发该值，工具卡只能自增计时，无法反映实际执行时长。
   插入位置固定在状态点之前：DOM 顺序与 CSS order（duration=5 < 状态点=6）一致。
   不再使用 has-duration 布局覆盖调整排序——类切换会让「排序」在过渡窗口里异步变化，
   圆点先瞬移回内容之后、再跳回行尾（实测表现为「从左侧闪一下跑到右侧」）。 */
function setToolCardDuration(cardEl, durationMs, failed) {
    if (typeof durationMs !== 'number' || !isFinite(durationMs) || durationMs < 0) return;
    if (!cardEl) return;
    var header = $(cardEl).find('.tool-card-header').first()[0];
    if (!header) return;
    if ($(header).find('.tool-duration').length) return; // 已有则不重复插入
    var label = durationMs >= 1000
        ? (Math.round(durationMs / 100) / 10) + 's'
        : Math.round(durationMs) + 'ms';
    var span = $('<span>').addClass('tool-duration' + (failed === true ? ' failed' : '')).text(label)[0];
    var statusEl = $(header).find('.tool-status-icon').first()[0];
    if (statusEl) $(statusEl).before(span);
    else $(header).append(span);
}
window.setToolCardDuration = setToolCardDuration;

/* 工具失败时把当前正在执行（loading）的卡片状态点置为红点。
   注：4.1 事件体系后，后端已不再吞掉失败的 ToolCallEndEvent（见 WebStreamBuilder#onToolFailure），
   失败会带 WebChunk.failed=true 下发，并由 appendActionEndChunk 就地把卡片收成红点；
   本函数保留作为 error 独立通道（整流异常）的兜底，把所有残留 loading 卡片一并置红，
   否则 finishStream 会将其强刷为绿点（误报成功）。 */
function markToolCardFailed(sess) {
    var icons = [];
    if (sess.pendingToolCard) {
        var pi = $(sess.pendingToolCard).find('.tool-status-icon').first()[0];
        if (pi) icons.push(pi);
    }
    // 并行批量 / id 模式下无 pendingToolCard，兑掉容器内所有残留 loading 的卡片。
    // 骨架卡（data-args-streaming：参数还在生成、工具压根没开始执行）必须排除在外：
    // 把它标红等于告诉用户「这个工具执行失败了」，而它从未被调用过。
    // 它的正确归宿是移除（removeOrphanArgsStreamingCards），不是留一张红色空卡。
    if (!icons.length && renderRoot(sess)) {
        $(renderRoot(sess)).find('.tool-card:not([data-args-streaming]) .tool-status-icon.loading, .tool-batch-header .tool-status-icon.loading')
            .each(function() { icons.push(this); });
    }
    icons.forEach(function(icon) { icon.className = 'tool-status-icon reject'; icon.innerHTML = ''; });
    removeOrphanArgsStreamingCards(sess);
    sess.pendingToolCard = null;
}
window.markToolCardFailed = markToolCardFailed;

/* ===== Tool Body Renderer Registry =====
   工具结果渲染注册表：按 toolName 注册专用渲染器，解耦硬编码的 if-else。
   renderer(bodyEl, text, args) 渲染成功返回 true；返回 falsy 则由调用方做纯文本兜底。
   新增工具的专用展示只需 window._toolRenderers[name] = fn，无需改动主流程。 */
window._toolRenderers = window._toolRenderers || {};

/* edit 兜底：用 old_str/new_str 合成 unified diff。
   【为何必须存在】Rust 内核 edit 的 action_end 不带 args（协议注释明确「回放由
   action_start + action_end 重建」，args 只在 start 帧上），也不带 args.diff
   （那是 Java 内核的扩展字段），结果文本只有一句 "Edited … (N replacement(s) at line L)"。
   旧渲染器只认 args.diff / '---' 前缀，成功时又把结果文本整段隐藏 → html 恒为空串
   却 return true，展开就是一块空板（用户报「编辑的消息点击无法展开」的真因）。
   本函数从 action_start 暂存的参数（cardEl._toolArgs）合成带行号的 diff；
   replace_all 多区间无法还原各处上下文，只合成首个区间并在 @@ 行保留原始匹配语义。
   首行号从结果文案 "at line L" 解析（内核按首个匹配区间计算，口径一致），解析不到则从 1 起。 */
function synthesizeEditDiff(args, text) {
    if (!args || typeof args.old_str !== 'string' || typeof args.new_str !== 'string') return null;
    if (!args.old_str && !args.new_str) return null;
    var startLine = 1;
    var m = (typeof text === 'string') ? text.match(/at line (\d+)/) : null;
    if (m) startLine = parseInt(m[1], 10) || 1;
    /* 【CRLF 归一化】模型 args 可能是 CRLF 而文件是 LF（内核匹配时做了 EOL 转写，
       落盘的是转写后的文本）；不归一化则每行末尾残留 \r，pre-wrap 下多画一个
       回车占位，且尾行判定 endsWith('\n') 之外的 '\r' 会漏删空行。 */
    var oldStr = args.old_str.replace(/\r\n/g, '\n');
    var newStr = args.new_str.replace(/\r\n/g, '\n');
    var oldLines = oldStr.split('\n');
    var newLines = newStr.split('\n');
    /* 尾部换行会 split 出一个空串元素，它不是真实行，去掉避免多画一行空删除/新增 */
    if (oldLines.length > 1 && oldLines[oldLines.length - 1] === '' && oldStr.endsWith('\n')) oldLines.pop();
    if (newLines.length > 1 && newLines[newLines.length - 1] === '' && newStr.endsWith('\n')) newLines.pop();
    var out = ['@@ -' + startLine + ',' + oldLines.length + ' +' + startLine + ',' + newLines.length + ' @@'];
    var i;
    for (i = 0; i < oldLines.length; i++) out.push('-' + oldLines[i]);
    for (i = 0; i < newLines.length; i++) out.push('+' + newLines[i]);
    return out.join('\n');
}
window.synthesizeEditDiff = synthesizeEditDiff;

/* edit：git-diff 风格逐行着色 + 行号 */
window._toolRenderers.edit = function(bodyEl, text, args, failed) {
    var diff = (args && typeof args.diff === 'string') ? args.diff : null;
    var result = (typeof text === 'string') ? text : null;
    if (!diff && result && result.startsWith('---')) { diff = result; result = null; }
    /* Rust 内核路径：无 args.diff 时由 old_str/new_str 合成（含实时与历史回放） */
    if (!diff) diff = synthesizeEditDiff(args, result);
    /* failed=true 不得提前交还兜底：帧文本可能为空串，兜底渲染空串又是空板，
       须走到下方失败态保底段自渲染警示标签 */
    if (!diff && !result && failed !== true) return false;
    /* 视觉参数全部走 CSS 类（.tool-card-body.is-edit + .git-diff-line），不再写内联样式：
       内联 fontSize/lineHeight 会压过 Qoder 对齐层 ⑦ 的 12.5px/1.6，造成 edit 卡与
       其它工具卡字号行距漂移（用户报「有的有阴影有的没有、宽度不一致」的伴生问题）。 */
    bodyEl.classList.add('is-edit');

    var lines = (diff || '').split('\n');
    var html = '';
    var oldLineNo = 0, newLineNo = 0;
    var hunkRe = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

    for (var i = 0; diff && i < lines.length; i++) {
        var rawLine = lines[i];
        var line = escapeHtml(rawLine);

        if (rawLine.startsWith('+++') || rawLine.startsWith('---')) {
            html += '<div class="git-diff-line git-line-head">'
                + '<span class="git-line-num"></span>'
                + '<span class="git-line-num"></span>'
                + '<span class="git-line-text">' + line + '</span></div>';
        } else if (rawLine.startsWith('@@')) {
            var m = rawLine.match(hunkRe);
            if (m) {
                oldLineNo = parseInt(m[1], 10);
                newLineNo = parseInt(m[2], 10);
            }
            html += '<div class="git-diff-line git-line-hunk">'
                + '<span class="git-line-num"></span>'
                + '<span class="git-line-num"></span>'
                + '<span class="git-line-text">' + line + '</span></div>';
        } else if (rawLine.startsWith('+')) {
            html += '<div class="git-diff-line git-line-add">'
                + '<span class="git-line-num"></span>'
                + '<span class="git-line-num">' + (newLineNo++) + '</span>'
                + '<span class="git-line-text">' + line + '</span></div>';
        } else if (rawLine.startsWith('-')) {
            html += '<div class="git-diff-line git-line-del">'
                + '<span class="git-line-num">' + (oldLineNo++) + '</span>'
                + '<span class="git-line-num"></span>'
                + '<span class="git-line-text">' + line + '</span></div>';
        } else {
            html += '<div class="git-diff-line git-line-ctx">'
                + '<span class="git-line-num">' + (oldLineNo++) + '</span>'
                + '<span class="git-line-num">' + (newLineNo++) + '</span>'
                + '<span class="git-line-text">' + line + '</span></div>';
        }
    }
    // 输出段：成功时结果摘要一行常显（Edited … 是「改在哪一行、替换几处」的唯一线索，
    // 旧实现整段隐藏，diff 又合成不出来时卡体就是空的）；失败时带警示标签。
    if (result && result !== diff) {
        // NOTE: 失败判定唯一依赖后端 failed 标识，不再嗅探成功文案（Rust 内核成功文案为英文 Edited ...，旧判定会误报失败）。
        var isErr = failed === true;
        if (diff) html += '<div class="edit-result-sep"></div>';
        if (isErr) {
            html += '<div class="edit-result is-error">'
                + '<span class="edit-result-label"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg> ' + GourdI18n.t('chat.edit_failed') + '</span>'
                + '<span class="edit-result-text">' + escapeHtml(result) + '</span></div>';
        } else {
            html += '<div class="edit-result is-ok"><span class="edit-result-text">' + escapeHtml(result) + '</span></div>';
        }
    }
    /* 【失败态保底】failed=true 却既无 diff 也无结果文案（如帧文本被上游截断成空串）时，
       至少给出警示标签段——否则 return false 落到纯文本兜底渲染空串，又是空板。 */
    if (!html && failed === true) {
        html = '<div class="edit-result is-error">'
            + '<span class="edit-result-label">' + GourdI18n.t('chat.edit_failed') + '</span></div>';
    }
    /* 终极兜底：diff 与 result 都没有可渲染内容时交还纯文本路径，绝不 return true 留空板 */
    if (!html) return false;
    bodyEl.innerHTML = html;
    return true;
};

/* write / read：按 file_path 推断语言，hljs 语法高亮 */
function renderHighlightedFile(bodyEl, text, args) {
    if (!text) return false;
    var filePath = (args && args.file_path) || '';
    var lang = (typeof window.guessLang === 'function') ? window.guessLang(filePath) : '';
    if (lang && typeof hljs !== 'undefined') {
        try {
            var highlighted = hljs.highlight(text, { language: lang, ignoreIllegals: true });
            /* 内边距/底色全部走 .tool-file-pre（CSS 统一），不再写内联样式：
               内联 padding 会让 read/write 的内容块与其它工具卡的 14px 节奏漂移。 */
            bodyEl.classList.add('is-file');
            bodyEl.innerHTML = '<pre class="tool-file-pre"><code class="hljs">' + highlighted.value + '</code></pre>';
            return true;
        } catch(e) {
            return false;
        }
    }
    return false;
}
window._toolRenderers.write = renderHighlightedFile;
window._toolRenderers.read = renderHighlightedFile;

/* grep：按 '路径:行号: 内容' 逐行解析，同一文件归组，行号高亮、内容等宽。
   命中"未找到结果。"等非结果文本则交还兜底。 */
window._toolRenderers.grep = function(bodyEl, text, args) {
    if (!text) return false;
    var lineRe = /^(.*?):(\d+):\s?(.*)$/;
    var lines = text.split('\n');
    var groups = [];
    var index = {};
    var matched = 0;
    for (var i = 0; i < lines.length; i++) {
        var raw = lines[i];
        if (!raw) continue;
        var m = raw.match(lineRe);
        if (!m) {
            if (groups.length && (raw.indexOf('\u672a\u5b8c') >= 0 || raw.indexOf('\u8b66\u544a') >= 0 || raw.indexOf('\u622a\u65ad') >= 0)) {
                groups[groups.length - 1].note = (groups[groups.length - 1].note || '') + raw + ' ';
            }
            continue;
        }
        matched++;
        var p = m[1];
        if (!(p in index)) { index[p] = groups.length; groups.push({ path: p, hits: [] }); }
        groups[index[p]].hits.push({ ln: m[2], content: m[3] });
    }
    if (matched === 0) return false;
    var html = '<div class="grep-result">';
    var totalHits = 0;
    groups.forEach(function(g) { totalHits += g.hits.length; });
    html += '<div class="tool-summary">' + groups.length + ' ' + GourdI18n.t('chat.files') + ' / ' + totalHits + ' ' + GourdI18n.t('chat.matches') + '</div>';
    groups.forEach(function(g) {
        html += '<div class="grep-file"><span class="grep-file-icon"><svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h4.75L12.5 5.75V13.5a1 1 0 01-1 1H4a1 1 0 01-1-1V2.5a1 1 0 011-1z" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/><path d="M8.75 1.5v4.25H12.5" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/></svg></span>' + escapeHtml(g.path) + '</div>';
        g.hits.forEach(function(h) {
            html += '<div class="grep-hit"><span class="grep-ln">' + escapeHtml(h.ln) + '</span>'
                + '<span class="grep-code">' + escapeHtml(h.content) + '</span></div>';
        });
        if (g.note) html += '<div class="grep-note">' + escapeHtml(g.note.trim()) + '</div>';
    });
    html += '</div>';
    bodyEl.innerHTML = html;
    return true;
};

/* glob / ls：按 '[FILE] path' / '[DIR] path/' 解析为带图标的文件列表；
   ls 递归 tree（缩进 + 树形字符）走兜底等宽展示，避免破坏对齐。 */
function renderFileListing(bodyEl, text, args) {
    if (!text) return false;
    if (text.indexOf('\u672a\u627e\u5230') >= 0 && text.indexOf('[') < 0) return false;
    var lines = text.split('\n');
    var entryRe = /^\[(FILE|DIR)\]\s+(.*)$/;
    var items = [];
    var hasTree = false;
    for (var i = 0; i < lines.length; i++) {
        var raw = lines[i];
        if (!raw) continue;
        var m = raw.match(entryRe);
        if (m) { items.push({ dir: m[1] === 'DIR', path: m[2] }); }
        else if (/[\u2502\u251c\u2514]/.test(raw)) { hasTree = true; break; }
    }
    if (hasTree || items.length === 0) return false;
    var html = '<div class="file-listing"><div class="tool-summary">' + items.length + ' ' + GourdI18n.t('chat.items') + '</div>';
    items.forEach(function(it) {
        var icon = it.dir
            ? '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M2 4a1 1 0 011-1h3.5l1.5 1.5H13a1 1 0 011 1V12a1 1 0 01-1 1H3a1 1 0 01-1-1V4z" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/></svg>'
            : '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M4 1.5h4.75L12.5 5.75V13.5a1 1 0 01-1 1H4a1 1 0 01-1-1V2.5a1 1 0 011-1z" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/><path d="M8.75 1.5v4.25H12.5" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/></svg>';
        html += '<div class="file-entry' + (it.dir ? ' is-dir' : '') + '">'
            + '<span class="file-entry-icon">' + icon + '</span>'
            + '<span class="file-entry-path">' + escapeHtml(it.path) + '</span></div>';
    });
    html += '</div>';
    bodyEl.innerHTML = html;
    return true;
}
window._toolRenderers.glob = renderFileListing;
window._toolRenderers.ls = renderFileListing;

/* bash：终端风格输出块，等宽、深色、保留换行 */
window._toolRenderers.bash = function(bodyEl, text, args) {
    bodyEl.classList.add('is-bash');
    var cmd = (args && args.command) ? args.command : '';
    var html = '<div class="bash-output">';
    if (cmd) html += '<div class="bash-cmd"><span class="bash-prompt">$</span> ' + escapeHtml(cmd) + '</div>';
    html += '<pre class="bash-stdout">' + escapeHtml(text || '(' + GourdI18n.t('chat.no_output') + ')') + '</pre>';
    html += '</div>';
    bodyEl.innerHTML = html;
    return true;
};

/* todowrite / todoread：内容为 markdown 任务清单，按 markdown 语法高亮展示原文（不做 HTML 渲染，保留 #、-、[ ] 等原始符号）。
   todowrite 优先取入参 todos（提交的清单原文），todoread 取返回值 text。 */
function renderTodoMarkdown(bodyEl, text, args) {
    var md = (args && typeof args.todos === 'string' && args.todos.trim()) ? args.todos : text;
    if (!md || typeof md !== 'string' || !md.trim()) return false;
    var inner;
    if (typeof hljs !== 'undefined') {
        try { inner = hljs.highlight(md, { language: 'markdown' }).value; } catch(e) {}
    }
    if (!inner) inner = md.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
    bodyEl.classList.add('is-file');
    bodyEl.innerHTML = '<pre class="tool-file-pre"><code class="hljs language-markdown">' + inner + '</code></pre>';
    return true;
}
window._toolRenderers.todowrite = renderTodoMarkdown;
window._toolRenderers.todoread = renderTodoMarkdown;

/* 分发：命中专用 renderer 且渲染成功返回 true，否则交由调用方做纯文本兜底。

   【ANSI 削离】在分发前先清洗 text —— 这是工具输出进 UI 的唯一门。
   为何必须在前端再做一遍（内核已削）：
   1) 历史会话里已落盘的脏数据（含 ESC）不会因为内核修复而重写，回放依旧带码；
   2) Java 内核目前未做削离（ProcessExecutor 直出），与 Rust 侧存在阶段差；
   3) 终端工具面板早就有 stripAnsi（app-terminal.js:159），工具卡却没有——
      同一份输出在两个面板里一个有颜色码、一个没有，本身就是不一致。
   只处理带 ESC 的序列，不碰方括号文本（正则/栈帧里的 `[31]` 必须原样保留）。 */
var ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
var ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g;
var ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;
function stripAnsiForDisplay(s) {
    if (typeof s !== 'string' || s.indexOf('\x1b') < 0) return s;
    return s.replace(ANSI_OSC_RE, '').replace(ANSI_CSI_RE, '').replace(ANSI_ESC_RE, '');
}
window.stripAnsiForDisplay = stripAnsiForDisplay;

function renderToolBody(bodyEl, toolName, text, args, failed) {
    text = stripAnsiForDisplay(text);
    var renderer = window._toolRenderers[toolName];
    if (typeof renderer === 'function') {
        try {
            if (renderer(bodyEl, text, args, failed)) return true;
        } catch(e) {}
    }
    return false;
}

/* 头部参数摘要的可见字符上限。原为 80 且被 key= 前缀吃掉大半，导致 bash 长命令
   在界面上读不到命令本体；内容键现在独占前缀位，可放宽到 120。 */
var ARG_MAX_CHARS = 120;
/* 抽取：把 args 对象格式化为短字符串（供所有工具卡创建与更新路径复用）。

   【为何不能按 Object.keys 原序拼、也不能一律加 key= 前缀】
   头部是整张卡唯一的语义承载位（折叠态看不到卡体），必须把「这条调用到底做了什么」
   放在最前。原序拼接会让 bash 的 command 被同级的 timeout/run_in_background 挤到
   截断线之后，用户读到的就是「timeout=120000」这种无意义前缀——正是「不点开就看不懂」的成因。
   故按 ARG_PRIORITY 语义优先级排序，且单键时省略 key= 前缀（bash 只剩命令本体，
   等价于 Codex 主消息流里的 `Ran npm test`）。 */
var ARG_PRIORITY = ['command', 'cmd', 'pattern', 'query', 'url', 'prompt', 'description',
    'question', 'skill', 'text', 'message', 'name', 'key', 'agent_name'];
/* 已由头部其他元素或卡体专门展示，重复出现只会挤掉有效信息：
   file_path/path → .tool-file（updateToolHeaderMeta 无条件建）；diff/content/todos → 卡体渲染器。 */
var ARG_SUPPRESSED = { file_path: 1, path: 1, diff: 1, content: 1, todos: 1 };
function formatToolArgsStr(args) {
    function formatArgValue(v) {
        if (v === null) return 'null';
        if (v === undefined) return 'undefined';
        if (typeof v === 'string') return v.replace(/\n/g, ' ').trim();
        if (typeof v === 'number' || typeof v === 'boolean') return String(v);
        if (Array.isArray(v)) {
            /* 字符串数组（如 files/globs）是「改了哪些文件」这类调用的本体，
               只报个数等于什么都没显示；故展开内容，超出再计数收尾。 */
            var strs = v.map(function(x) { return (x !== null && typeof x === 'object') ? null : String(x); });
            if (strs.some(function(x) { return x === null; })) return '[' + v.length + GourdI18n.t('chat.items') + ']';
            var head = strs.slice(0, 3).join(', ');
            return strs.length > 3 ? head + ' +' + (strs.length - 3) + GourdI18n.t('chat.items') : head;
        }
        if (typeof v === 'object') {
            var keys = Object.keys(v);
            if (keys.length === 0) return '{}';
            if (keys.length > 3) return '{' + keys.slice(0, 2).join(',') + ',...}';
            var inner = [];
            keys.forEach(function(k) { inner.push(k + ':' + formatArgValue(v[k])); });
            var s = '{' + inner.join(',') + '}';
            return s.length > 30 ? '{' + keys.join(',') + '}' : s;
        }
        return String(v);
    }
    if (!args || typeof args !== 'object') return '';
    var all = Object.keys(args).filter(function(k) { return !ARG_SUPPRESSED[k]; });
    /* 语义优先级排序：优先级表内的按表序在前，其余按键名原序附后 */
    var rank = function(k) {
        var i = ARG_PRIORITY.indexOf(k);
        return i < 0 ? ARG_PRIORITY.length : i;
    };
    var keys = all.slice().sort(function(a, b) { return rank(a) - rank(b); });
    var showKey = keys.length > 1;   // 多键才加 key= 前缀消歧，单键让本体占满可见宽度
    var parts = [];
    for (var i = 0; i < keys.length; i++) {
        var val = formatArgValue(args[keys[i]]);
        if (val === '' || val === null) continue;
        parts.push(showKey ? keys[i] + '=' + val : val);
    }
    var argsStr = parts.join('  ');
    if (argsStr.length > ARG_MAX_CHARS) argsStr = argsStr.substring(0, ARG_MAX_CHARS - 1) + '…';
    return argsStr;
}

/* 工具卡公共展示更新：标题、图标、裸 toolName 数据契约一次完成。
   nested 由调用点的实际归属容器决定，不从带前缀 title 隐式推断。 */
/* 工具卡短标签：bash 行显示名词形态的「终端命令」，而非工具名「执行命令」。
   仅作用于【过程行工具卡】的 .tool-name；HITL 审批卡、子代理进度心跳仍显示工具名
   （那里需要「需要授权 X」/「· X」的名词形态）。key 沿用历史名 action_bash_done，
   但其值已是名词而非完成式，改动时 12 语言 × 各 UI 副本须同步。
   缺键时 GourdI18n.t 回裸 key，故显式判 key 形态后回落原始 displayName。 */
function qoderToolLabel(presentation) {
    var key = (presentation.bareToolName === 'bash' || presentation.bareToolName === 'bash_output')
        ? 'chat.action_bash_done' : null;
    if (!key || typeof GourdI18n === 'undefined' || !GourdI18n.t) return presentation.displayName;
    var v = GourdI18n.t(key);
    if (typeof v !== 'string' || !v.trim() || /^chat\.[\w.]+$/.test(v.trim())) return presentation.displayName;
    return v;
}
function applyToolPresentation(cardEl, toolName, toolTitle, options) {
    if (!cardEl) return resolveToolPresentation(toolName, toolTitle, options);
    var presentation = resolveToolPresentation(toolName, toolTitle, options);
    var nameEl = $(cardEl).find('.tool-name').first()[0];
    var iconEl = $(cardEl).find('.tool-type-icon').first()[0];
    if (nameEl) {
        nameEl.textContent = qoderToolLabel(presentation);
        window.GourdToolPresentation.ordinaryToolNameCleanupAttributes().forEach(function(attr) {
            nameEl.removeAttribute(attr);
        });
        tagToolName(nameEl, presentation);
    }
    if (iconEl) iconEl.innerHTML = presentation.icon;
    cardEl.setAttribute('data-tool-name', presentation.bareToolName);
    return presentation;
}

function toolPresentationOptions(agentBody, args, cardEl) {
    return {
        nested: !!agentBody || !!(cardEl && $(cardEl).closest('.agent-card').length),
        agentName: args && args.agentName
    };
}

/* 解析 chunk 归属的智能体输出状态：args.agentName 非空且该智能体卡片仍在活跃登记中时，
   返回其独立状态对象（每个智能体一份，支持并行多智能体互不串卡）；否则返回 null。
   注意：本函数与 resolveAgentCardBody 必须定义在顶层作用域——app-streaming.js 的 onWebChunk
   会直接调用它们；若嵌在某个函数体内（曾误嵌入 appendActionStartChunk），调用处抛 ReferenceError
   且被 onWebChunk 的 try/catch 静默吞掉，导致全部 reason/text/action 块无法渲染。
   归一化：agentDesc 为 null/undefined 时按空串处理，与 appendAgentBadge 的 agentId 构造保持一致，
   否则 description 缺省时会因 "name:null" ≠ "name:" 而归属失配、内容漏进主对话。 */
function resolveAgentState(sess, args) {
    var agentName = args && args.agentName;
    var agentDesc = (args && args.description != null) ? args.description : ((args && args.agentDesc != null) ? args.agentDesc : '');
    var invocationId = args && args.invocationId;
    var key = invocationId || (agentName ? agentName + ':' + agentDesc : '');
    if (key && sess.agentCards && sess.agentCards[key] && sess.agentStates) {
        return sess.agentStates[key] || null;
    }
    // 兼容旧历史帧：没有 invocationId 时继续按 name:desc 配对。
    var legacyKey = agentName ? agentName + ':' + agentDesc : '';
    if (invocationId && legacyKey && sess.agentCards && sess.agentCards[legacyKey] && sess.agentStates) {
        return sess.agentStates[legacyKey] || null;
    }
    return null;
}

/* 解析 chunk 归属的智能体卡片 .agent-card-body 容器（供工具卡等需要直接插入元素的场景）。
   与 resolveAgentState 的归属判定保持一致。 */
function resolveAgentCardBody(sess, args) {
    var st = resolveAgentState(sess, args);
    return st ? st.bodyEl : null;
}

/* 归一化批量元数据：允许 action_start/action_end 任一侧缺帧；字段不完整时保留 batchId/size，
   由插入逻辑按到达顺序分配槽位，避免批量卡片退化成互相套叠的普通卡片。 */
function normalizeBatchMeta(batchMeta) {
    if (!batchMeta || typeof batchMeta !== 'object') return null;
    var batchId = batchMeta.batchId == null ? '' : String(batchMeta.batchId).trim();
    var batchSize = Number(batchMeta.batchSize);
    if (!batchId || !isFinite(batchSize) || batchSize < 2 || Math.floor(batchSize) !== batchSize) return null;
    var batchIndex = Number(batchMeta.batchIndex);
    var hasIndex = isFinite(batchIndex) && Math.floor(batchIndex) === batchIndex
        && batchIndex >= 0 && batchIndex < batchSize;
    return { batchId: batchId, batchIndex: hasIndex ? batchIndex : null, batchSize: batchSize, degraded: !hasIndex };
}

/* 批次键：同 run 内按 batchId 唯一（runId 参与键名，防止跨轮复用的 batchId 串组）。 */
function batchKeyFor(sess, batchId) {
    return (sess.currentRunId || '') + '|' + batchId;
}

/* 定位或创建批次容器（首次创建时插入 DOM 并登记），返回 batch 结构。
action_start / action_end / action_batch 三条路径共用，保证分组口径唯一。 */
function ensureBatchGroup(sess, meta, insertAgentBody) {
    if (!sess.toolBatchesById) sess.toolBatchesById = {};
    var batchKey = batchKeyFor(sess, meta.batchId);
    var batch = sess.toolBatchesById[batchKey];
    // 回放时渲染落点是 sess.renderTarget（tempDiv，不挂 document），必须用实际容器根检查，
    // 否则 document.contains 恒 false → 同一 batchKey 每帧重建新组 → 空白空组 + 卡片无法合并。
    var renderRoot = sess.renderTarget || document;
    if (batch && renderRoot.contains(batch.groupEl)) return batch;

    var group = $('<div>').addClass('tool-batch-group')[0];
    if (sess.currentRunId) group.setAttribute('data-run-id', sess.currentRunId);
    group.setAttribute('data-batch-id', meta.batchId);
    group.innerHTML = '<div class="tool-batch-header">'
        + '<span class="tool-type-icon"></span>'
        + '<span class="tool-batch-title"></span>'
        + '<span class="tool-batch-progress"></span>'
        + '<span class="tool-status-icon loading"></span>'
        + '</div>'
        + '<div class="batch-tool-items"></div>';
    /* 并行批次组标题的展开/收起改由全局委托派发（.tool-batch-header → toggleExpanded）。 */
    if (insertAgentBody) {
        $(insertAgentBody).append(group);
        followAgentCardBody(insertAgentBody, findAgentStateByBody(sess, insertAgentBody));
        noteBatchInsert(sess, group);
    } else {
        insertBeforeActions(sess, group);
    }
    batch = { groupEl: group, batchSize: meta.batchSize, doneCount: 0,
        slots: new Array(meta.batchSize), agentBody: insertAgentBody || null };
    sess.toolBatchesById[batchKey] = batch;
    updateBatchGroupHeaderExplicit(batch);
    return batch;
}

/* 根据 action_start/action_end 共享的批量元数据建组并插入卡片。缺少 index 时按当前空槽顺序兜底。 */
function appendCardToBatch(sess, card, batchMeta, insertAgentBody) {
    var meta = normalizeBatchMeta(batchMeta);
    if (!meta) return false;
    var batch = ensureBatchGroup(sess, meta, insertAgentBody);
    var batchKey = batchKeyFor(sess, meta.batchId);
    var slot = meta.batchIndex;
    if (slot == null || batch.slots[slot]) {
        slot = -1;
        for (var i = 0; i < batch.slots.length; i++) {
            if (!batch.slots[i]) { slot = i; break; }
        }
        // 同一批次槽位已满时不覆盖已渲染卡片，退回普通卡片插入。
        if (slot < 0) return false;
    }
    batch.slots[slot] = card;
    card.setAttribute('data-batch-key', batchKey);
    card.setAttribute('data-batch-index', slot);
    if (meta.degraded) card.setAttribute('data-batch-degraded', '1');
    var itemsEl = $(batch.groupEl).find('.batch-tool-items')[0];
    var fragment = document.createDocumentFragment();
    for (var si = 0; si < batch.slots.length; si++) if (batch.slots[si]) fragment.appendChild(batch.slots[si]);
    itemsEl.appendChild(fragment);
    updateBatchGroupHeaderExplicit(batch);
    return true;
}

/* action_batch：后端在整批工具执行前一次性声明批次（batchId/batchSize/成员清单）。
   收到即把成员骨架卡「同一时刻」收编进容器——消除旧行为「第一张卡先出 → 容器后到 →
   逐张搬入」的中间态跳变。尚未建卡的成员保留空槽，由随后 action_start/action_end 帧
   照常填充；一个卡都没收编到时不预建空容器，退化为按第一张正式卡懒建组的旧行为。 */
function applyActionBatchChunk(sess, chunk, insertAgentBody) {
    if (!chunk) return;
    var meta = normalizeBatchMeta({ batchId: chunk.batchId, batchSize: chunk.batchSize });
    if (!meta) return;
    var members = (chunk.batchMembers && chunk.batchMembers.length) ? chunk.batchMembers : [];

    for (var i = 0; i < members.length; i++) {
        var m = members[i] || {};
        var actionId = (m.actionId == null) ? '' : String(m.actionId);
        if (!actionId) continue;
        var card = sess.toolCardsById && sess.toolCardsById[actionId];
        if (!card || !card.parentNode) continue;
        // 已归组的卡不再搬移（重复帧/乱序防御）：直接再调 appendCardToBatch 会把同一张卡挪进第二个空槽
        if (card.getAttribute('data-batch-key')) continue;
        var idx = Number(m.index);
        appendCardToBatch(sess, card, {
            batchId: meta.batchId,
            batchIndex: (isFinite(idx) && Math.floor(idx) === idx) ? idx : null,
            batchSize: meta.batchSize
        }, insertAgentBody);
    }
}
window.applyActionBatchChunk = applyActionBatchChunk;
window.normalizeBatchMeta = normalizeBatchMeta;

/* ===== 工具卡骨架（参数流式生成期） =====
   背景：模型生成大参数（如 write 一整篇 md）时，参数本身可以连续流 80+ 秒。
   旧行为里这段时间屏幕零反馈（底部还错误地显示「输出中」），随后工具卡突然以完成态冒出来。
   现由后端新增的 action_draft（刚确定函数名）/ action_args（参数进度）两种帧驱动：
   draft 立刻建骨架卡占位，args 持续更新头部进度，action_start 到达后原地转正。
   三者共享同一个 actionId，因此整个生命周期只有一张 DOM 卡片。 */

/* 工具卡 DOM 模板的唯一构建入口（骨架卡与正式卡共用）。
   为何必须抽取：两处各写一份 innerHTML，任何一方改了 header 结构，另一方就会漂移，
   「原地转正」时会找不到要回填的节点（表现为参数/文件名/耗时静默丢失）。
   argsStr 显式传入：骨架阶段后端不下发参数（此刻参数还不存在），必须传空串。
   状态点固定在 header 末尾：视觉排序依赖它自身的 order（见 app.css），DOM 序必须与之一致，
   否则布局重排的瞬间它会落回内容一侧（历史上表现为「从左侧闪一下跑到右侧」）。 */
function createToolCardShell(sess, toolName, args, toolTitle, actionId, agentBody, argsStr) {
    var argsHtml = argsStr ? '<span class="tool-args">' + escapeHtml(argsStr) + '</span>' : '';
    var card = $('<div>').addClass('tool-card')[0];
    if (sess.currentRunId) {
        card.setAttribute('data-run-id', sess.currentRunId);
    }
    if (actionId) card.setAttribute('data-action-id', actionId);
    card.innerHTML = '<div class="tool-card-header">'
        + '<span class="tool-type-icon"></span>'
        + '<span class="tool-name"></span>'
        + argsHtml
        + '<span class="tool-status-icon loading"></span>'
        + '</div>'
        + '<div class="tool-card-body"></div>';
    applyToolPresentation(card, toolName, toolTitle, toolPresentationOptions(agentBody, args));
    updateToolHeaderMeta(card, toolName, args, null);
    /* 完整 args 暂存到卡片元素：action_end 帧不带 args（协议约定），结果体渲染
       （edit 合成 diff / bash 命令回显 / read-write 语言推断）要靠它取回。
       生命周期与卡片一致，容器清空即随之回收（与 _pendingToolBody 同一纪律）。 */
    if (args && typeof args === 'object') card._toolArgs = args;

    bindToolCardToggle(card);
    return card;
}
window.createToolCardShell = createToolCardShell;

/* 参数字节数 → 人类可读体积。骨架卡头部唯一的动态信息，必须一眼看出「还在涨」。 */
function formatArgsBytes(bytes) {
    var n = Number(bytes);
    if (!isFinite(n) || n < 0) n = 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (Math.round(n / 1024 * 10) / 10) + ' KB';
    return (Math.round(n / 1048576 * 10) / 10) + ' MB';
}
window.formatArgsBytes = formatArgsBytes;

/* action_draft：模型刚说出函数名、参数尚未开始/正在生成时立刻建骨架卡。
   幂等：同 actionId 已有卡片或已完成（completedActionIds）时直接返回，
   因为骨架帧与 action_start 用的是同一个原生 ToolCall.id，重复建卡会出现两张卡且其一永久 loading。 */
function appendActionDraftChunk(sess, toolName, toolTitle, actionId, args) {
    // 无 actionId 就无法与后续 action_start 幂等配对，宁可不建骨架（正式帧照常建卡）
    if (!actionId) return;
    if (sess.completedActionIds && sess.completedActionIds[actionId]) return;
    if (sess.toolCardsById && sess.toolCardsById[actionId]) return;

    ensureAssistantBubble(sess);
    // 子代理路由与 action_start 同机制：args.agentName 命中活跃智能体卡片时插进卡内
    var insertAgentBody = resolveAgentCardBody(sess, args);
    var presentation = resolveToolPresentation(toolName, toolTitle, toolPresentationOptions(insertAgentBody, args));
    var presentationTitle = toolTitle || (presentation.source ? presentation.source + '/' + presentation.bareToolName : null);
    var bareToolName = presentation.bareToolName;

    var card = createToolCardShell(sess, bareToolName, args, presentationTitle, actionId, insertAgentBody, '');
    // 骨架标记：供样式、孤儿清理、HITL 接管三处识别「尚未执行的卡」。
    // 状态点必须保持 loading 原样不动——setToolCardStatus 有 loading 守卫，
    // 一旦改了状态点 class，这张卡此后永远落不了态（永久闪烁）。
    $(card).addClass('args-streaming');
    card.setAttribute('data-args-streaming', '1');
    updateToolCardArgsProgress(sess, actionId, 0, card);

    if (!sess.toolCardsById) sess.toolCardsById = {};
    sess.toolCardsById[actionId] = card;

    // 骨架阶段没有批次元数据（后端此刻还不知道本轮并行几个调用），批量归组留到转正时处理
    if (insertAgentBody) {
        $(insertAgentBody).append(card);
        followAgentCardBody(insertAgentBody, findAgentStateByBody(sess, insertAgentBody));
        noteBatchInsert(sess, card);
    } else {
        insertBeforeActions(sess, card);
    }
    if (sess.sessionId === activeSessionId) scrollToBottom();
}
window.appendActionDraftChunk = appendActionDraftChunk;

/* action_args：按 actionId 更新骨架卡头部的「生成参数中 · N」。
   后端已做 200ms / 4096 字节双阈值节流，这里再用 requestAnimationFrame 合一次帧，
   保证同一帧内的多次进度只写一次文本，长参数期不会把主线程拖进反复重排。
   未命中卡片（帧早于建卡、卡已转正或已被移除）时静默返回，不得抛错打断 onWebChunk。 */
function updateToolCardArgsProgress(sess, actionId, argsBytes, cardEl) {
    var card = cardEl || ((actionId && sess && sess.toolCardsById) ? sess.toolCardsById[actionId] : null);
    if (!card || !card.getAttribute || !card.getAttribute('data-args-streaming')) return;
    var header = $(card).find('.tool-card-header').first()[0];
    if (!header) return;
    var bytes = Number(argsBytes);
    if (!isFinite(bytes) || bytes < 0) bytes = 0;
    var label = GourdI18n.t('chat.args_streaming', { size: formatArgsBytes(bytes) });
    var el = $(header).find('.tool-args-progress').first()[0];
    if (!el) {
        el = $('<span>').addClass('tool-args-progress')[0];
        var nameEl = $(header).find('.tool-name').first()[0];
        if (nameEl && nameEl.parentNode) nameEl.parentNode.insertBefore(el, nameEl.nextSibling);
        else header.appendChild(el);
        // 首帧同步落字：后台标签页的 rAF 会被冻结，异步写会让卡片只剩一个工具名
        el.setAttribute('data-args-bytes', String(bytes));
        el.textContent = label;
        return;
    }
    el.setAttribute('data-args-bytes', String(bytes));
    card._argsProgressText = label;
    if (card._argsProgressRaf) return;
    card._argsProgressRaf = requestAnimationFrame(function() {
        card._argsProgressRaf = 0;
        if (card._argsProgressText != null) el.textContent = card._argsProgressText;
    });
}
window.updateToolCardArgsProgress = updateToolCardArgsProgress;

/* 解除骨架态：摘标记、取消挂起的进度帧、移除进度文案。转正与 HITL 接管共用。 */
function clearArgsStreamingMark(card) {
    if (!card || !card.getAttribute) return;
    card.removeAttribute('data-args-streaming');
    $(card).removeClass('args-streaming');
    if (card._argsProgressRaf) { cancelAnimationFrame(card._argsProgressRaf); card._argsProgressRaf = 0; }
    card._argsProgressText = null;
    $(card).find('.tool-args-progress').remove();
}

/* 骨架卡转正：action_start 带完整参数到达时，把 draft 建的骨架卡原地改造成正式卡。
   状态点保持 loading 不动（语义正是「执行中」），落态仍交给 action_end。
   非骨架卡（真正重复的 action_start）返回 false，由调用方按原样忽略，不建第二张。 */
function adoptArgsStreamingCard(sess, card, toolName, args, presentationTitle, agentBody, batchMeta, argsStr) {
    if (!card || !card.getAttribute || !card.getAttribute('data-args-streaming')) return false;
    clearArgsStreamingMark(card);

    applyToolPresentation(card, toolName, presentationTitle, toolPresentationOptions(agentBody, args, card));
    updateToolHeaderMeta(card, toolName, args, null);
    /* 骨架转正时补存完整 args（draft 阶段参数尚不存在，createToolCardShell 存不到） */
    if (args && typeof args === 'object') card._toolArgs = args;
    if (argsStr == null) argsStr = formatToolArgsStr(args);
    if (argsStr) {
        var argsEl = $(card).find('.tool-args').first()[0];
        if (argsEl) argsEl.textContent = argsStr;
        else $('<span>').addClass('tool-args').text(argsStr).insertAfter($(card).find('.tool-name').first());
    }
    // 批次元数据只在正式帧下发，故转正时才可能需要把这张卡搬进批量容器
    if (!card.getAttribute('data-batch-key')) appendCardToBatch(sess, card, batchMeta, agentBody);
    if (sess.sessionId === activeSessionId) scrollToBottom();
    return true;
}

/* 取一张可被 HITL 审批卡接管的骨架卡（带 data-args-streaming）。
   优先按 actionId 精确命中：hitl 帧与 action_draft 的 actionId 同源于原生 ToolCall.getId()，
   故并发调用同名工具（如同时两个 bash、其中一个触发审批）也不会接管错卡片。
   actionId 缺失时（该字段新增前落盘的挂起任务、快照恢复而来）降级按工具名匹配，歧义时取最后一张。
   取出即解除登记与骨架标记，避免后续 action_start 再把它当骨架卡回填。 */
function takeoverArgsStreamingCard(sess, toolName, actionId) {
    if (!sess || !renderRoot(sess)) return null;
    var found = null;
    if (actionId && sess.toolCardsById) {
        var byId = sess.toolCardsById[actionId];
        // 必须仍带骨架标记：已收到 action_start 转正的卡不能被审批卡抢走
        if (byId && byId.getAttribute && byId.getAttribute('data-args-streaming') !== null) found = byId;
    }
    if (!found && toolName) {
        $(renderRoot(sess)).find('.tool-card[data-args-streaming]').each(function() {
            if (this.getAttribute('data-tool-name') === toolName) found = this;
        });
    }
    if (!found) return null;
    var foundId = found.getAttribute('data-action-id');
    if (foundId && sess.toolCardsById && sess.toolCardsById[foundId] === found) delete sess.toolCardsById[foundId];
    clearArgsStreamingMark(found);
    // 若该骨架卡已被 action_batch 批次声明帧提前收编进批量容器，接管时必须先摘出容器：
    // 容器默认折叠、折叠态子卡 display:none，审批按钮留在里面将不可见、无法操作。
    // 摘出时同步清槽位与批次标记，避免它继续参与该批次的完成计数。
    var group = $(found).closest('.tool-batch-group')[0];
    if (group) {
        var batchKey = found.getAttribute('data-batch-key');
        var batch = (batchKey && sess.toolBatchesById) ? sess.toolBatchesById[batchKey] : null;
        if (batch && batch.slots) {
            var idx = Number(found.getAttribute('data-batch-index'));
            if (isFinite(idx) && batch.slots[idx] === found) batch.slots[idx] = null;
        }
        found.removeAttribute('data-batch-key');
        found.removeAttribute('data-batch-index');
        found.removeAttribute('data-batch-degraded');
        $(group).before(found);
    }
    return found;
}

/* 移除孤儿骨架卡：只收到 action_draft、永远等不到 action_start 的卡片
   （用户点停止、模型吐参数途中出错、连接中断）。
   为何是移除而不是标黄：这张卡既无参数也无结果，留一个黄点空卡会被读成
   「这个工具执行失败了」，比什么都不显示更误导。由 finishStream / endTurn / 整流异常共用。 */
function removeOrphanArgsStreamingCards(sess) {
    if (!sess || !renderRoot(sess)) return 0;
    var removed = 0;
    $(renderRoot(sess)).find('.tool-card[data-args-streaming]').each(function() {
        var card = this;
        var actionId = card.getAttribute('data-action-id');
        if (actionId && sess.toolCardsById && sess.toolCardsById[actionId] === card) delete sess.toolCardsById[actionId];
        if (card._argsProgressRaf) { cancelAnimationFrame(card._argsProgressRaf); card._argsProgressRaf = 0; }
        $(card).remove();
        removed++;
    });
    return removed;
}
window.removeOrphanArgsStreamingCards = removeOrphanArgsStreamingCards;

/* action_start：工具调用前（来源引擎 ToolCallStartEvent）提前渲染 loading 卡片骨架。
   - 有 actionId（并发/并行场景）：卡片按 id 登记到 sess.toolCardsById，action_end 靠 id 精确配对，
     不再依赖到达顺序；后端下发 batchId/batchIndex/batchSize 时归入显式批量容器分组展示。
   - 无 actionId（旧数据/兼容）：退回原有 sess.pendingToolCard 位置配对逻辑，行为不变。 */
function appendActionStartChunk(sess, toolName, args, toolTitle, actionId, agentBody, batchMeta) {
    if (actionId && sess.completedActionIds && sess.completedActionIds[actionId]) return;
    batchMeta = normalizeBatchMeta(batchMeta);
    ensureAssistantBubble(sess);
    var insertAgentBody = agentBody || resolveAgentCardBody(sess, args);
    var presentation = resolveToolPresentation(toolName, toolTitle, toolPresentationOptions(insertAgentBody, args));
    var presentationTitle = toolTitle || (presentation.source ? presentation.source + '/' + presentation.bareToolName : null);
    toolName = presentation.bareToolName;

    var argsStr = formatToolArgsStr(args);
    var approvedState = window.GourdToolPresentation.resolveActionStartCardState(!!sess.approvedToolCard, actionId);

    // HITL 批准后的 action_start 必须接管原审批卡：有 actionId 时登记到 id 映射，
    // 无 actionId 时沿用 pending 配对；两种模式都立即消费 approvedToolCard，避免残留或重复建卡。
    if (approvedState.reuseApprovedCard) {
        var approvedCard = sess.approvedToolCard;
        sess.approvedToolCard = null;
        if (actionId) approvedCard.setAttribute('data-action-id', actionId);
        applyToolPresentation(approvedCard, toolName, presentationTitle, toolPresentationOptions(insertAgentBody, args, approvedCard));
        updateToolHeaderMeta(approvedCard, toolName, args, null);
        /* HITL 接管路径同样补存 args：审批卡由 hitl 帧创建，从未走过 createToolCardShell */
        if (args && typeof args === 'object') approvedCard._toolArgs = args;
        var approvedArgsEl = $(approvedCard).find('.tool-args').first()[0];
        if (argsStr) {
            if (approvedArgsEl) approvedArgsEl.textContent = argsStr;
            else $('<span>').addClass('tool-args').text(argsStr).insertAfter($(approvedCard).find('.tool-name').first());
        }
        var approvedBody = $(approvedCard).find('.tool-card-body').first()[0];
        if (approvedBody) {
            /* 【DOM 停泊 · 写方约定】接管审批卡要清空卡体：先作废停泊记录，避免审批命令文本
               在下次展开时被前置还原到新结果之上。 */
            if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.invalidate(approvedBody);
            approvedBody.removeAttribute('style'); approvedBody.innerHTML = '';
        }
        $(approvedCard).removeClass('expanded');

        if (approvedState.registerByActionId) {
            if (!sess.toolCardsById) sess.toolCardsById = {};
            sess.toolCardsById[actionId] = approvedCard;
        } else {
            sess.pendingToolCard = approvedCard;
            sess.pendingToolStarted = true;
        }
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }

    // 同 actionId 已有卡片：绝不建第二张。骨架卡（action_draft 建）在此原地转正——
    // 摘骨架标记、清进度文案、用完整 args 回填头部；旧实现直接 return，骨架卡会永远
    // 停在「生成参数中」。非骨架卡（真正重复的 action_start）仍旧忽略。
    // 判定放在建卡之前，避免每个重复帧都空造一张丢弃的 DOM。
    if (actionId && sess.toolCardsById && sess.toolCardsById[actionId]) {
        adoptArgsStreamingCard(sess, sess.toolCardsById[actionId], toolName, args, presentationTitle,
            insertAgentBody, batchMeta, argsStr);
        return;
    }

    // 骨架卡与正式卡共用同一套 DOM 模板，避免两处结构漂移（见 createToolCardShell 注释）
    var card = createToolCardShell(sess, toolName, args, presentationTitle, actionId, insertAgentBody, argsStr);

    if (actionId) {
        // id 模式：登记卡片，供 action_end 精确回填；后端显式批次时归入批量容器
        // （HITL 审批结果回填态例外——让位给位置配对，复用审批卡，避免多卡）
        if (!sess.toolCardsById) sess.toolCardsById = {};
        sess.toolCardsById[actionId] = card;

        // 显式或降级批次：统一由共享插入器建组；缺少 batchIndex 时按到达顺序放入空槽。
        if (appendCardToBatch(sess, card, batchMeta, insertAgentBody)) {
            // 已归入批次，继续走统一滚动收尾。
        } else if (insertAgentBody) {
            $(insertAgentBody).append(card);
            followAgentCardBody(insertAgentBody, findAgentStateByBody(sess, insertAgentBody));
            noteBatchInsert(sess, card);
        } else {
            insertBeforeActions(sess, card);
        }
    } else {
        // 兼容路径：无 id，沿用位置配对
        finishPendingTool(sess);
        // 决定插入位置
        if (insertAgentBody) {
            $(insertAgentBody).append(card);
            followAgentCardBody(insertAgentBody, findAgentStateByBody(sess, insertAgentBody));
            noteBatchInsert(sess, card);
        } else {
            insertBeforeActions(sess, card);
        }
        sess.pendingToolCard = card;
        sess.pendingToolStarted = true;
    }

    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/* 批量分组标题文案：单一工具用该工具名，混合工具用通用「工具」。
   name/count 一并交给 chat.batch_tool_title 模板，避免手工拼接——各语言的词序与
   词间空格不同（如 en 需要 "Batch Read"、zh 需要「批量读取」），拼接会丢空格。 */
function batchTitleText(toolName, total) {
    var name = toolName ? localizeToolName(toolName, null) : GourdI18n.t('chat.tools');
    return GourdI18n.t('chat.batch_tool_title', { name: name, count: total });
}

/* 更新批量分组头部：类型图标 + 标题 + 进度。
   兼容旧 currentBatch 结构（有 toolName/count）和新显式批次结构（有 batchSize/slots）。 */
function updateBatchGroupHeader(batch) {
    if (!batch || !batch.groupEl) return;
    var iconEl = $(batch.groupEl).find('.tool-type-icon')[0];
    var titleEl = $(batch.groupEl).find('.tool-batch-title')[0];
    var progEl = $(batch.groupEl).find('.tool-batch-progress')[0];
    var total = batch.batchSize || batch.count || 0;
    var done = batch.doneCount || 0;
    if (progEl) progEl.textContent = done + '/' + total;
    if (iconEl) iconEl.innerHTML = toolTypeIcon(batch.toolName || null);
    if (titleEl) {
        titleEl.textContent = batchTitleText(batch.toolName || null, total);
        titleEl.setAttribute('data-i18n-batch-tool', batch.toolName || '');
        titleEl.setAttribute('data-i18n-batch-count', total);
    }
}

/* 显式批次头部更新（方案 B）：混合工具名用通用文案，图标用通用工具图标 */
function updateBatchGroupHeaderExplicit(batch) {
    if (!batch || !batch.groupEl) return;
    var iconEl = $(batch.groupEl).find('.tool-type-icon')[0];
    var titleEl = $(batch.groupEl).find('.tool-batch-title')[0];
    var progEl = $(batch.groupEl).find('.tool-batch-progress')[0];
    var total = batch.batchSize || 0;
    var done = batch.doneCount || 0;
    var presentCount = batch.slots ? batch.slots.filter(Boolean).length : 0;
    if (progEl) progEl.textContent = done + '/' + total;
    // 图标：若所有已到达卡片工具名相同则用该图标，否则用通用工具图标
    var names = batch.slots ? batch.slots.filter(Boolean).map(function(c) { return c.getAttribute && c.getAttribute('data-tool-name'); }) : [];
    var uniqueNames = names.filter(function(n, i, a) { return n && a.indexOf(n) === i; });
    var iconTool = uniqueNames.length === 1 ? uniqueNames[0] : null;
    if (iconEl) iconEl.innerHTML = toolTypeIcon(iconTool);
    if (titleEl) {
        titleEl.textContent = batchTitleText(iconTool, total);
        // 混合工具名写空串：relocalizeDynamicLabels 靠属性存在与否选中元素，
        // 不写属性会让批量标题在切换语言时整体漏译。
        titleEl.setAttribute('data-i18n-batch-tool', iconTool || '');
        titleEl.setAttribute('data-i18n-batch-count', total);
    }
}

/* 批量卡片完成计数：无论结果来自 action_start 配对还是 action_end 兜底，都只计一次。 */
function markBatchCardDone(sess, card) {
    if (!sess || !card || !card.getAttribute) return;
    var batchKey = card.getAttribute('data-batch-key');
    if (!batchKey || !sess.toolBatchesById || !sess.toolBatchesById[batchKey]) return;
    var batch = sess.toolBatchesById[batchKey];
    if (card.hasAttribute('data-batch-done')) return;
    card.setAttribute('data-batch-done', '1');
    batch.doneCount = (batch.doneCount || 0) + 1;
    updateBatchGroupHeaderExplicit(batch);
    if (batch.doneCount >= batch.batchSize) finishBatchGroup(sess, batch, batchKey);
}

/* 批量分组收尾：全部完成后头部转完成态。方案 A 允许部分 start/end 缺失，
   因此 finishStream 仍会对未闭合分组做最终视觉兜底。 */
function finishBatchGroup(sess, batch, batchKey) {
    if (!batch || !batch.groupEl) return;
    var group = batch.groupEl;
    var icon = $(group).find('.tool-batch-header .tool-status-icon').first()[0];
    if (icon) {
        setTimeout(function() {
            if (icon) {
                icon.className = 'tool-status-icon done';
                icon.innerHTML = '';
            }
        }, 300);
    }
    // 从 toolBatchesById 移除（已完成的批次无需继续持有）
    if (batchKey && sess.toolBatchesById) {
        delete sess.toolBatchesById[batchKey];
    }
}

/* 统一填充工具卡片结果体：命中专用 renderer 则用之，否则纯文本兜底；
   若结果被后端预览截断（meta.truncated），在体末追加「展开全文」按钮，点击按 seq 拉全文重渲染。 */
function fillToolBody(sess, bodyEl, toolName, text, args, meta, failed) {
    if (!renderToolBody(bodyEl, toolName, text, args, failed)) {
        // 兜底路径：renderToolBody 分发前已削过一遍，这里再调一次是幂等的（无 ESC 时
    // 直接返回原串）。保留是为了让「未经 renderToolBody」的调用方也能复用本行语义，
    // 且阅读时不必回溯分发函数才能确信显示无颜色码。
    /* 包进 .tool-plain-out：与专用渲染器同底（--bg-code）同宽（全宽）同内距（14px），
       消灭「兜底工具无底色窄一圈、专用工具有底色全宽」的双轨观感。 */
    bodyEl.innerHTML = '<div class="tool-plain-out">' + escapeHtml(stripAnsiForDisplay(text || '')) + '</div>';
    }
    if (meta && meta.truncated && meta.seq) {
        appendExpandFullBtn(sess, bodyEl, toolName, args, meta);
    }
}

/* ===== 折叠态卡体延迟构建 =====
   为何必要：实测折叠工具卡【100% 已把结果体构建进 DOM】
   （work-mtsg8z30：20/20；work-muck13j8：25/25），仅靠 .tool-card-body { display:none } 隐藏。
   display:none 确实不参与 layout/paint，但节点创建、diff 逐行着色、innerHTML 解析成本全额付出，
   而绝大多数卡用户从不点开。

   做法：渲染参数暂存到卡片元素（_pendingToolBody），首次展开时才真正构建。
   为何暂存在元素上而不用 WeakMap：元素被 rerun / 容器清空删除时暂存数据随之可回收，
   无需额外清理；元素生命周期就是暂存数据的生命周期。

   【顺序陷阱】不得只靠 expanded 类判定：HITL 复用分支先调 updateToolCardContent、
   之后才 addClass('expanded')（见 appendActionEndChunk 的 approvedToolCard 分支），
   光判类会让那张卡停在「已展开但空体」。因此 setToolBodyPending 写完暂存后无条件调一次
   ensureToolCardBody（已展开则立即构建），且切换 expanded 类的调用点必须补调一次。 */
function ensureToolCardBody(cardEl) {
    if (!cardEl || !cardEl._pendingToolBody) return false;
    if (!cardEl.classList || !cardEl.classList.contains('expanded')) return false;
    var bodyEl = $(cardEl).find('.tool-card-body').first()[0];
    if (!bodyEl) return false;
    var p = cardEl._pendingToolBody;
    /* 先清暂存再构建：渲染器抛错时不得让卡体永远停在「待构建」而反复重试 */
    cardEl._pendingToolBody = null;
    /* 变量名保持 sess / bareToolName：tool-presentation.test.js 锁定的是
       「所有 action_end 路径复用同一个公共更新入口」这个契约，不是字面量，
       但用同名变量能让护栏继续生效（改成 p.sess 会让断言失配而静默退化）。 */
    var sess = p.sess, bareToolName = p.toolName;
    /* 【DOM 停泊 · 写方约定】这里要整块重写正文：必须先作废停泊记录，否则记录里的旧 HTML
       会在下次展开时被前置还原（表现为「上一版输出」叠在新输出之上）。 */
    if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.invalidate(bodyEl);
    bodyEl.removeAttribute('style');
    bodyEl.innerHTML = '';
    fillToolBody(sess, bodyEl, bareToolName, p.text, p.args, p.meta, p.failed);
    /* 【必须补】回放时 highlightCodeBlocks(realContainer) 只能高亮当时已存在的卡体；
       懒构建后卡体是展开才建的，不补这一步，todowrite/todoread 渲染器产出的
       <pre><code class="hljs language-markdown"> 会永远停在无高亮的裸代码。
       该函数自带 data-hljs-collected 幂等守卫，重复调用不会双重高亮。 */
    if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(bodyEl);
    return true;
}
window.ensureToolCardBody = ensureToolCardBody;
function setToolBodyPending(cardEl, sess, toolName, text, args, meta, failed) {
    if (!cardEl) return;
    cardEl._pendingToolBody = { sess: sess, toolName: toolName, text: text, args: args, meta: meta, failed: failed };
    /* 折叠态也要有一条可读的输出摘要：取首行，不构建卡体（展开时由 CSS 隐掉本行）。
       传完整 text 而非预览裁切片段——摘要函数自己取行，卡体将来展开仍是全文。 */
    setPreviewLine(cardEl, 'tool-card-preview', text, false);
    ensureToolCardBody(cardEl);
}

/* 工具卡折叠开关：切类后必须补一次构建，否则懒构建的卡展开是空的。
   为何抽函数：四处建卡路径（骨架卡 / 批量兜底卡 / 正式卡 / HITL 卡）原本各写一份内联 toggle，
   任一处漏补 ensureToolCardBody 就会出现「点开是空的」，且漏的那处很难被测到。

   【2026-12-30 内存治理】绑定改由 app-event-delegate.js 全局委托（.tool-card-header
   → toolCardToggle），四处建卡路径不再各挂一份监听器。动作实现仍是这一份，
   「切类 → 停泊同步 → 懒构建 → 批次窗重测」的顺序一字未改。 */
function toolCardToggle(card) {
    if (!card) return;
    $(card).toggleClass('expanded');
    /* 【DOM 停泊】展开 → 还原正文；收起 → 正文收成字符串。放在 ensureToolCardBody 之前：
       已构建过的卡还原的是原 HTML（无需重建），未构建过的卡这里仍是空体。 */
    if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.syncMember(card);
    ensureToolCardBody(card);
    /* 【滚动窗重测】卡体展开/收起改变成员高度：closed 批次窗没有流式触发源，
       不补这一次重测，clip/overflow/负 margin 全按旧几何裁（内容被裁/重叠）。 */
    notifyBatchWindowResize(card);
}
window.toolCardToggle = toolCardToggle;
/* 旧调用面保留为无操作（四处建卡代码仍调它）：绑定已由全局委托承担。 */
function bindToolCardToggle(card) { /* 委托层接管，见 app-event-delegate.js */ }

/* 成员高度变化（卡体展开/收起）后通知所属批次窗重测。
   盖子 = 成员上方最近的 .turn-batch-header 直接兄弟；无盖子时 no-op。
   【2026-12-08 真机实锤 · 平铺态点开卡体永不限高】旧实现要求盖子已带
   .turn-batch-windowed 才重算 —— 平铺态（成员总高未超 232px、从未建窗）的
   running 批次，用户点开一张卡后批次总高 392px 远超限高，却没有任何入口重新
   评估：本函数因无 windowed 类直接跳过，ticker 的 windowed 分支也限定已建窗。
   真机探针：点开后 5s 内 windowed 恒 false，直到下一个工具事件 noteProcessInsert
   才建窗。
   【归因边界】这是「运行中不切会话时点开卡体也不限高」这一【独立缺陷】的根因，
   【不是】用户最初报的「切会话再切回后限高失效」的根因 —— 切回时 refreshWindowsIn
   会兜住平铺态。用户那条症状的触发条件仍未捕获，靠 teardownWindow 的
   [turn-window] teardown 诊断日志定位。
   修法：open 的盖子一律 refreshWindow（幂等：量测不超窗不改任何样式）。 */
function notifyBatchWindowResize(el) {
    try {
        if (!el || !el.parentNode || typeof window === 'undefined' || !window.GourdTurnDisplay) return;
        var kids = el.parentNode.children || [];
        var idx = Array.prototype.indexOf.call(kids, el);
        for (var i = idx - 1; i >= 0; i--) {
            var k = kids[i];
            if (k.classList && k.classList.contains('turn-batch-header')) {
                if (k.getAttribute('data-batch-open') === 'true') window.GourdTurnDisplay.refreshWindow(k, false);
                return;
            }
        }
    } catch (e) { /* 展示增强失败静默 */ }
}

/* action_end 各配对/兜底路径共用：展示模型、参数、头部元数据与结果体一次回填。 */
function updateToolCardContent(sess, cardEl, toolName, toolTitle, args, text, meta, options, failed) {
    var presentation = applyToolPresentation(cardEl, toolName, toolTitle, options);
    var bareToolName = presentation.bareToolName;
    /* 【args 回填】协议约定 action_end 不带 args（回放由 action_start + action_end 重建，
       见 protocol/mod.rs），而 edit 渲染器合成 diff、bash 渲染器回显命令、read/write
       推断语言全部依赖 args。start 帧到达时已把完整 args 暂存到卡片（_toolArgs），
       此处 end 帧 args 缺失时取回，否则实时/回放的 edit 卡都拿不到 old_str/new_str。 */
    if (!args && cardEl && cardEl._toolArgs) args = cardEl._toolArgs;
    updateToolHeaderMeta(cardEl, bareToolName, args, text);
    var argsStr = formatToolArgsStr(args);
    var argsEl = $(cardEl).find('.tool-args').first()[0];
    if (argsStr) {
        if (argsEl) argsEl.textContent = argsStr;
        else $('<span>').addClass('tool-args').text(argsStr).insertAfter($(cardEl).find('.tool-name').first());
    }
    /* 结果体不再无条件构建：折叠态只暂存参数，首次展开才渲染（见 setToolBodyPending）。
       展开态（HITL 复用）由 ensureToolCardBody 立即构建，观感不变。 */
    setToolBodyPending(cardEl, sess, bareToolName, text, args, meta, failed);
    return bareToolName;
}

/* 为被截断的工具结果体追加「展开全文」按钮。点击调用 /web/chat/replay/full 按 seq 取全文，
   成功后用完整文本重渲染该体（去掉按钮）。拉取中禁用按钮防重复点击。 */
function appendExpandFullBtn(sess, bodyEl, toolName, args, meta) {
    var kb = meta.fullLength ? Math.round(meta.fullLength / 1024) : 0;
    var btn = $('<button>').addClass('tool-expand-full')
        .text(kb ? (GourdI18n.t('chat.expand_full_size', [kb])) : GourdI18n.t('chat.expand_full'))[0];
    btn.setAttribute('type', 'button');
    $(btn).on('click', function(e) {
        e.stopPropagation();   // 别冒泡到卡片头触发折叠
        if (btn.disabled) return;
        btn.disabled = true;
        btn.textContent = GourdI18n.t('chat.loading_dots');
        // 全文必须从卡片所属会话的根读取；用户切换项目后 currentProjectRoot 已不再代表本卡片。
        var sessionRoot = sess && sess.projectRoot ? sess.projectRoot : '';
        var rootQ = sessionRoot ? '&root=' + encodeURIComponent(sessionRoot) : '';
        $.get('/web/chat/replay/full?sessionId=' + encodeURIComponent(sess.sessionId)
                + '&seq=' + encodeURIComponent(meta.seq) + rootQ, function(resp) {
            var full = resp && resp.data;
            if (typeof full !== 'string' || !full) { btn.disabled = false; btn.textContent = GourdI18n.t('chat.expand_failed'); return; }
            /* 【DOM 停泊 · 写方约定】整块重写正文前先作废停泊记录，否则记录里的旧（截断）HTML
               会在下次展开时被前置还原，叠在全文之上。 */
            if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.invalidate(bodyEl);
            bodyEl.removeAttribute('style');
            bodyEl.innerHTML = '';
            /* 兜底路径必须自己过 stripAnsi：renderToolBody 内部虽已剥过一遍，但它
               剥的是自己的局部副本，返回 false 后我们手上这个 `full` 仍是原始串。
               直接 bodyEl.textContent = full 会把 ESC 原样写进 DOM（终端工具卡命中
               renderer 不暴露，只有 bash 以外的工具才落到这条兜底上，因此手测
               容易漏）。 */
            if (!renderToolBody(bodyEl, toolName, full, args, false)) {
                bodyEl.innerHTML = '<div class="tool-plain-out">' + escapeHtml(stripAnsiForDisplay(full)) + '</div>';
            }
            if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(bodyEl);
            if (sess.sessionId === activeSessionId) scrollToBottom();
        }).fail(function() {
            btn.disabled = false;
            btn.textContent = GourdI18n.t('chat.expand_failed');
        });
    });
    bodyEl.appendChild(btn);
}

function appendActionEndChunk(sess, toolName, text, args, toolTitle, actionId, meta, agentBody, batchMeta, failed, durationMs) {
    // id 分支：并发/并行场景按 actionId 精确回填对应卡片（不依赖到达顺序），并推进批量分组进度。
    // 若正处于 HITL 审批结果回填态（sess.approvedToolCard 存在），让位给下方审批卡复用逻辑，避免两张卡。
    if (actionId && sess.completedActionIds && sess.completedActionIds[actionId]) return;
    if (actionId && !sess.approvedToolCard && sess.toolCardsById && sess.toolCardsById[actionId]) {
        var idCard = sess.toolCardsById[actionId];
        delete sess.toolCardsById[actionId];
        if (!sess.completedActionIds) sess.completedActionIds = {};
        sess.completedActionIds[actionId] = true;

        var idOwner = agentBody || resolveAgentCardBody(sess, args);
        // 自愈：action_start 在传输 hop 单帧丢失时（WS 丢帧 / 序门跳gap / 内核按设计
        // 不为某工具发 start），骨架卡会带着「生成参数中」标签等到 action_end。
        // 本分支原先只填结果体+落状态点，从不清骨架标记 → 卡片永久停在
        // 「生成参数中 · N B」+ 绿点（用户可见的错误终态）。end 命中骨架卡时
        // 先原地转正（清标记+回填 args+归批），与 action_start 转正路径同口径。
        if (idCard.getAttribute && idCard.getAttribute('data-args-streaming')) {
            adoptArgsStreamingCard(sess, idCard, toolName, args,
                toolTitle || null, idOwner, batchMeta, null);
        }
        toolName = updateToolCardContent(sess, idCard, toolName, toolTitle, args, text, meta,
            toolPresentationOptions(idOwner, args, idCard), failed);
        setToolCardStatus(idCard, text, failed);
        setToolCardDuration(idCard, durationMs, failed);

        // 推进显式批量分组进度（方案 A）：根据卡片所属的 batchKey 定位批次，幂等推进。
        // 批次可能由 action_end 兜底创建，统一走 helper 保证计数口径一致。
        markBatchCardDone(sess, idCard);
        // 推进正文指针：新建空 .md-content 落在工具卡/分组「之后」，让工具执行完后到达的
        // text/agent 正文写入卡片下方，而非停留在旧气泡里被卡片顶到上方。
        // （与无 actionId 旧路径一致；缺此步会导致正文在上、工具卡垫底的错序渲染。）
        // 归属守卫：本卡属于智能体卡片内部时不动主对话正文指针，避免打断主气泡渲染；
        // 但智能体卡内部的正文指针同样要推进，让后续正文落在本卡之后（与主线路一致）
        if (!idOwner) {
            advanceBodyPointer(sess, sess, function(el) { insertBeforeActions(sess, el); });
        } else {
            var idOwnerState = findAgentStateByBody(sess, idOwner) || resolveAgentState(sess, args);
            advanceAgentBodyPointer(sess, idOwnerState);
            // 工具卡结果体填充后卡体高度突变，需重新跟随到卡内底部
            followAgentCardBody(idOwner, idOwnerState);
        }
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }

    // 复用分支：若该工具卡由 action_start 提前创建（loading 中），直接填充结果体并转完成态，避免重复建卡
    if (sess.pendingToolStarted && sess.pendingToolCard) {
        var pc = sess.pendingToolCard;
        sess.pendingToolStarted = false;
        toolName = updateToolCardContent(sess, pc, toolName, toolTitle, args, text, meta,
            toolPresentationOptions(agentBody, args, pc), failed);
        finishPendingTool(sess);
        setToolCardStatus(pc, text, failed);
        setToolCardDuration(pc, durationMs, failed);
        if (window._todoChunkHandlers) { /* todo 由 streaming 层单独处理，这里不重复 */ }
        // 归属守卫：该卡属于智能体卡片内部时不动主对话正文指针；卡内正文指针同样推进
        if (!$(pc).closest('.agent-card').length) {
            advanceBodyPointer(sess, sess, function(el) { insertBeforeActions(sess, el); });
        } else {
            advanceAgentBodyPointer(sess, findAgentStateByCard(sess, $(pc).closest('.agent-card')[0]));
        }
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }
    if (actionId && sess.completedActionIds && sess.completedActionIds[actionId]) return;
    var endBatchMeta = normalizeBatchMeta(batchMeta);
    if (endBatchMeta) {
        if (actionId) {
            if (!sess.completedActionIds) sess.completedActionIds = {};
            sess.completedActionIds[actionId] = true;
        }
        var fallbackCard = $('<div>').addClass('tool-card')[0];
        if (sess.currentRunId) fallbackCard.setAttribute('data-run-id', sess.currentRunId);
        if (actionId) fallbackCard.setAttribute('data-action-id', actionId);
        fallbackCard.innerHTML = '<div class="tool-card-header"><span class="tool-type-icon"></span><span class="tool-name"></span><span class="tool-status-icon loading"></span></div><div class="tool-card-body"></div>';
        var fallbackAgentBody = agentBody || resolveAgentCardBody(sess, args);
        toolName = updateToolCardContent(sess, fallbackCard, toolName, toolTitle, args, text, meta,
            toolPresentationOptions(fallbackAgentBody, args, fallbackCard), failed);
        setToolCardStatus(fallbackCard, text, failed);
        setToolCardDuration(fallbackCard, durationMs, failed);
        bindToolCardToggle(fallbackCard);
        if (appendCardToBatch(sess, fallbackCard, endBatchMeta, fallbackAgentBody)) markBatchCardDone(sess, fallbackCard);
        else if (fallbackAgentBody) $(fallbackAgentBody).append(fallbackCard);
        else insertBeforeActions(sess, fallbackCard);
        if (fallbackAgentBody) advanceAgentBodyPointer(sess, findAgentStateByBody(sess, fallbackAgentBody));
        else advanceBodyPointer(sess, sess, function(el) { insertBeforeActions(sess, el); });
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }

    // 复用分支：若刚批准过 HITL，结果渲染进同一张审批卡片，避免出现两张卡
    if (sess.approvedToolCard) {
        var rc = sess.approvedToolCard;
        sess.approvedToolCard = null;
        toolName = updateToolCardContent(sess, rc, toolName, toolTitle, args, text, meta,
            toolPresentationOptions(agentBody, args, rc), failed);
        setToolCardStatus(rc, text, failed);
        setToolCardDuration(rc, durationMs, failed);
        $(rc).removeClass('expanded');
        /* 【DOM 停泊】收口即折叠：正文收成字符串，展开时还原（早于下面的重测/构建）。 */
        if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.syncMember(rc);
        /* 【DOM 停泊 · 写方约定】上一行把审批命令文本停泊成了记录，而下面的 ensureToolCardBody 要把
           新结果写进同一个卡体：必须先作废记录，否则下次展开会把审批命令前置还原到结果之上。 */
        if (window.GourdDomPark && window.GourdDomPark.supported) window.GourdDomPark.invalidate(rc);
        /* 必须放在 expanded 类切换【之后】：updateToolCardContent 时这张卡还没拿到 expanded，
           光靠它内部那次 ensureToolCardBody 会漏构建，表现为「展开档下卡体是空的」。 */
        ensureToolCardBody(rc);
        sess.pendingToolCard = rc;
        advanceBodyPointer(sess, sess, function(el) { insertBeforeActions(sess, el); });
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }

    var fallbackOwner = agentBody || resolveAgentCardBody(sess, args);
    var card = $('<div>').addClass('tool-card')[0];
    // 存储当前 runId，用于后续删除同一运行的消息
    if (sess.currentRunId) {
        card.setAttribute('data-run-id', sess.currentRunId);
    }
    card.innerHTML = '<div class="tool-card-header">'
        + '<span class="tool-type-icon"></span>'
        + '<span class="tool-name"></span>'
        + '<span class="tool-status-icon loading"></span>'
        + '</div>'
        + '<div class="tool-card-body"></div>';
    toolName = updateToolCardContent(sess, card, toolName, toolTitle, args, text, meta,
        toolPresentationOptions(fallbackOwner, args, card), failed);

    // 工具结果渲染：公共更新方法已按裸 toolName 委托注册表并处理纯文本兜底/截断按钮
    setToolCardStatus(card, text, failed);
    setToolCardDuration(card, durationMs, failed);

    bindToolCardToggle(card);

    // 归属守卫：子代理的工具结果（无 action_start 前置建卡时）同样插入智能体卡片内部
    if (fallbackOwner) {
        $(fallbackOwner).append(card);
        advanceAgentBodyPointer(sess, findAgentStateByBody(sess, fallbackOwner));
        sess.pendingToolCard = card;
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }

    insertBeforeActions(sess, card);
    sess.pendingToolCard = card;

    advanceBodyPointer(sess, sess, function(el) { insertBeforeActions(sess, el); });
    if (sess.sessionId === activeSessionId) scrollToBottom();
}

function appendContentChunk(sess, text, append) {
    appendBodyContentCore(sess, sess, text, append, function() {
        return ensureAssistantBubble(sess);
    });
}

/**
 * `text_replace` 收尾：把本轮【已经渲染出来的最后一段正文】就地替换成内核下发的
 * 权威最终回答（complete_task 的 summary）。
 *
 * <p><b>为什么需要它</b>：模型常见形态是先把总结当正文逐 token 流式吐完、再调
 * `complete_task` 提交同一段话（往往略有扩写）。等内核在批末看到 `complete_task`
 * 时，那段正文早已画在屏幕上——内核无法撤回已发出的帧，旧实现只能「判重」，而
 * 判重在扩写一个词时就失效，于是正文 + summary = 用户看到的<b>两份总结</b>。
 * 本函数让前端把最后一段正文整段换成权威版本，位置不变，只剩一份。</p>
 *
 * <p><b>只换「收尾那一段」</b>：一轮里工具卡之前吐出的过程正文（产物链接、解释性
 * 说明）属于真实过程证据，绝不能被收尾覆盖——它们不是「最终回答」。判据因此不是
 * 「最后一个有内容的 .md-content」（那会在「过程正文 → 工具卡 → 直接 complete_task」
 * 的形态下把过程正文换成总结，抹掉过程并把总结塞到工具卡前面），而是<b>气泡里最后
 * 一个非空【内容】块</b>：只有它本身就是正文段时，那段才是模型流式吐出的最终回答；
 * 尾部是工具卡/思考块时说明本轮没有收尾正文，返回 false 交给调用方追加。</p>
 *
 * <p><b>骨架块必须先跳过</b>：真实气泡恒为「[内容块…, 页脚骨架]」（ensureAssistantBubble
 * 的 innerHTML），尾部还可能钉着温馨提示行 / 变更卡宿主 / 后台任务面板——它们恒在内容流
 * 末尾、页脚之前。尾部扫描若不跳过它们，第一个撞上的 .msg-actions 就会让本函数恒返回
 * false，修复等于空转（2026-12-08 code review P0 实证）。</p>
 *
 * <p><b>找不到就退回追加</b>：模型没流式任何正文就提交时，气泡尾部没有正文段，
 * 此时按普通 text 帧追加——等价于旧的「补发」，不会丢交付。</p>
 *
 * <p><b>替换必须走渲染器的 replace()</b>：直接改 innerHTML 会留下一个 active 的
 * `_streamMd`（其 buf 仍是旧正文），后续任何 finish()/append() 都会把旧内容再画回来。</p>
 */
function replaceLastTextSegment(sess, text) {
    if (!sess) return false;
    var clean = clearThinkTags(text || '');
    if (!clean) return false;

    var row = sess.currentBubbleEl ? $(sess.currentBubbleEl).closest('.msg-row')[0] : null;
    if (!row) row = $(renderRoot(sess)).find('.msg-row.assistant').last()[0] || null;
    if (!row) return false;
    var bubble = $(row).find('.msg-bubble').last()[0];
    if (!bubble) return false;

    // 【2026-12-08 code review P0 修复】真实气泡恒为「[内容块…, 页脚骨架]」，尾部扫描必须先
    // 跳过骨架块，否则第一个撞上的 .msg-actions 就让本函数恒返回 false —— 修复等于空转，
    // 屏幕上是 正文 + summary 两份（与修复前完全一样），且回放走同一路径同样两份。
    // 骨架块白名单（都不是「内容」，跳过它们继续往前找才是正确语义）：
    //   · .msg-meta-row / .msg-actions / .msg-time / .msg-trace —— 页脚骨架
    //     （与 app-turn-display.js 的 FOOTER_SELECTOR 同口径）；
    //   · .thinking-wait-row —— 发送即建的温馨提示行，恒钉在页脚之前、内容流末尾
    //     （insertBeforeActions / app-bg-tasks.ensurePanel 都以它为锚）；
    //   · .fch-host / .msg-run-changes-card —— 变更卡宿主，恒在内容流末尾、页脚之前。
    var SKELETON_CLASSES = ['msg-meta-row', 'msg-actions', 'msg-time', 'msg-trace',
        'thinking-wait-row', 'fch-host', 'msg-run-changes-card'];
    function isTailSkeleton(el) {
        if (!el) return false;
        if (el.matches) {
            try { if (el.matches('.' + SKELETON_CLASSES.join(', .'))) return true; } catch (e) { /* 假 DOM：走类名兜底 */ }
        }
        var cl = el.classList;
        if (!cl || !cl.contains) return false;
        for (var s = 0; s < SKELETON_CLASSES.length; s++) { if (cl.contains(SKELETON_CLASSES[s])) return true; }
        return false;
    }
    // 从气泡尾部往前：跳过页脚/提示行/变更卡等骨架块与正文指针推进留下的空壳
    // （isVisuallyEmptyMd 口径，含带 data-md-raw 的复制源壳），遇到第一个非空内容块即定案。
    var target = null;
    var kids = bubble.children ? bubble.children : [];
    for (var i = kids.length - 1; i >= 0; i--) {
        var el = kids[i];
        if (isTailSkeleton(el)) continue;                // 骨架块：不是内容，继续往前
        if (!el || !el.classList || !el.classList.contains('md-content')) {
            // 尾部是工具卡/思考块/批次盖子等真实过程块 → 本轮没有流式收尾正文。
            target = null;
            break;
        }
        if (isVisuallyEmptyMd(el)) continue;   // 空壳，继续往前
        target = el;
        break;
    }
    if (!target) return false;

    // 先收尾旧渲染器再整段替换：finish() 会全量重建并释放 buf，避免旧 buf 残留导致
    // 后续任何 finish()/append() 把旧正文再画回来（重复正文）。
    var prevMd = target._streamMd;
    try { if (prevMd && prevMd.active) prevMd.finish(); } catch (e) { /* 收尾失败不阻断替换 */ }

    var r = getStreamMd(target);
    r.afterRender = function() {
        if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(target);
        if (sess.sessionId === activeSessionId && !sess._skipScroll) scrollToBottom();
    };
    r.replace(clean);
    sess.currentBubbleEl = target;
    sess.reasonBuffer = clean;

    // 正文段落边界：换完之后本轮不再有正文，工具卡/思考块不得再往它后面插。
    if (typeof window !== 'undefined' && window.GourdTurnBatch) {
        try { window.GourdTurnBatch.closeBatch(sess); } catch (e) { /* 展示增强 */ }
    }
    return true;
}

function appendErrorChunk(sess, text) {
    ensureAssistantBubble(sess);
    var errEl = $('<div>').addClass('chunk-error').text(text)[0];
    insertBeforeActions(sess, errEl);
    // 错误到达同为批次边界：失败证据留在批次外保持可见，批次自身收口折叠
    if (typeof window !== 'undefined' && window.GourdTurnBatch) {
        try { window.GourdTurnBatch.closeBatch(sess); } catch (e) { /* 展示增强 */ }
    }
    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/* ===== 上下文压缩分隔线 =====
   后端在推理前确实执行了压缩（摘要/清理历史）时下发 context_compacted 帧，
   在内容区渲染一条「已压缩上下文」横向分隔线（对齐业界同类产品的压缩提示形态）。

   位置语义：分隔线必须落在「压缩前内容」与「压缩后内容」之间（压缩发生在
   新一轮推理开始之前），插入后指针推进，后续正文落到分隔线之下。

   【批次成员 · 2026-11-28 用户报障「整批没有把压缩的提示收缩，应该在对应批次
   里面，而不是和正文同级」】分隔线是过程证据（内核干了一次压缩）：
   · 不再先 closeBatch —— 收口旧盖子会把分隔线切成盖子外的孤行（本次报障形态）；
   · insertBeforeActions → noteBatchInsert → noteProcessInsert 自动归入当前
     运行批次（PROCESS_CLASSES 含 .context-compacted-divider；无盖子则自开），
     随批次收口折叠、随整轮 Compact 收起（PROCESS_SELECTOR 同口径）；
   · 展开批次/整轮时按原时序位置露出，「压缩前/后」分界语义保留在展开态。 */
function appendContextCompactedDivider(sess, chunk) {
    ensureAssistantBubble(sess);
    var el = document.createElement('div');
    el.className = 'context-compacted-divider';
    var args = (chunk && chunk.args) || {};
    var bm = args.beforeMessages, am = args.afterMessages;
    var detail = (typeof bm === 'number' && typeof am === 'number' && bm > am)
        ? bm + ' → ' + am
        : '';
    if (detail) el.setAttribute('data-detail', detail);
    var label = (typeof GourdI18n !== 'undefined' && GourdI18n.t)
        ? GourdI18n.t('chat.context_compacted') : 'chat.context_compacted';
    if (!label || label === 'chat.context_compacted') label = '已压缩上下文';
    var title = (typeof GourdI18n !== 'undefined' && GourdI18n.t)
        ? GourdI18n.t('chat.context_compacted_tip') : 'chat.context_compacted_tip';
    if (!title || title === 'chat.context_compacted_tip') {
        title = '上下文超出预算，历史已自动压缩（摘要/清理早期工具结果）';
    }
    if (detail) title += '（' + detail + '）';
    el.setAttribute('title', title);
    el.setAttribute('role', 'separator');
    el.innerHTML = '<span class="ccd-line" aria-hidden="true"></span>'
        + '<span class="ccd-label"><span class="ccd-icon" aria-hidden="true">'
        + '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.4">'
        + '<rect x="3" y="1.5" width="10" height="13" rx="1.5"></rect>'
        + '<path d="M5.5 5h5M5.5 8h5M5.5 11h3"></path></svg></span>'
        + '<span class="ccd-text"></span></span>'
        + '<span class="ccd-line" aria-hidden="true"></span>';
    el.querySelector('.ccd-text').textContent = label;
    insertBeforeActions(sess, el);
    // 指针推进：本轮后续正文落到分隔线之下，保持「压缩前/后」的视觉分界
    advanceBodyPointer(sess, sess, function (fresh) { insertBeforeActions(sess, fresh); });
    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/**
 * 渲染「正在重试」提示。同一次推理回合内多次重试会复用同一个提示元素（只更新文案），
 * 避免堆叠多条。待后续真实内容（reason/text/action 等）到达时由 clearRetryChunk 清除。
 */
function appendRetryChunk(sess, text) {
    ensureAssistantBubble(sess);
    if (sess.retryEl && sess.retryEl.parentNode) {
        // 复用已有提示，仅更新文案
        var txt = $(sess.retryEl).find('.chunk-retry-text')[0];
        if (txt) txt.textContent = text;
    } else {
        var el = $('<div>').addClass('chunk-retry')[0];
        el.appendChild($('<span>').addClass('chunk-retry-spinner')[0]);
        el.appendChild($('<span>').addClass('chunk-retry-text').text(text)[0]);
        sess.retryEl = el;
        insertBeforeActions(sess, el);
    }
    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/**
 * 清除重试提示（重试后成功产出内容，或本轮结束时调用）。
 */
function clearRetryChunk(sess) {
    if (sess.retryEl) {
        if (sess.retryEl.parentNode) sess.retryEl.parentNode.removeChild(sess.retryEl);
        sess.retryEl = null;
    }
}

/**
 * 流中断重传：丢弃本次尝试已经渲染出来的半成品 DOM。
 *
 * <p><b>为什么必须有这一步</b>：后端 transport 层重发请求时，react 会清掉自己的累加器
 * （content_buf / tool_calls / args_progress），但那些 delta <b>早已下发到前端并渲染成
 * DOM</b>。只清引擎状态的话，屏幕上是「半截答案 + 重传后又追加一遍完整答案」，外加几张
 * 参数永远不会补齐的骨架工具卡。前后端必须对「这次尝试没发生过」达成一致。</p>
 *
 * <p><b>判据 = 插入序号 &gt; 已提交水位</b>。insertBeforeActions 给每个块盖了会话内单调
 * 递增的 data-ins-seq，advanceCommitWatermark 在不可逆帧（action_end / hitl_released /
 * question_answered / context_size / trace）上把水位推到当前最大序号。序号在水位之上的
 * 块就是「本次尝试产出、且尚未产生任何真实副作用」的部分，可以安全删。</p>
 *
 * <p><b>刻意豁免的三类</b>：</p>
 * <ul>
 *   <li><b>无序号的块</b>：来源不明（历史回放、旧数据、其它路径直插）。误删的代价远大于
 *       留一个重复块，故一律放行。</li>
 *   <li><b>.agent-card</b>：子代理容器由 agent_start 创建，而 agent_start 只在工具执行
 *       阶段发出 —— 中断发生在 LLM 流式阶段，所以现存卡片必然属于<b>上一 turn</b> 或
 *       仍在跑的<b>后台子代理</b>。删掉等于把活跃后台任务的可视载体和已落盘的产出抹掉。</li>
 *   <li><b>页脚（.msg-meta-row / .msg-actions）</b>：气泡骨架，不是内容。</li>
 * </ul>
 *
 * @param {SessionState} sess - 会话状态
 * @returns {number} 实际移除的块数（0 表示无需回滚）
 */
function discardPartialRetryDom(sess) {
    if (!sess) return 0;
    var watermark = sess._commitSeq || 0;
    if (!(sess._insSeq > 0)) return 0;   // 从未盖过序号：无判据，不动 DOM

    var row = sess.currentBubbleEl ? $(sess.currentBubbleEl).closest('.msg-row')[0] : null;
    if (!row) {
        // 指针已丢：退回容器内最后一个助手气泡
        row = $(renderRoot(sess)).find('.msg-row.assistant').last()[0] || null;
    }
    if (!row) return 0;
    var bubble = $(row).find('.msg-bubble').last()[0];
    if (!bubble) return 0;

    /* 先收敛，再摘除：thinking-block 挂着 setInterval 计时器，.md-content 挂着增量渲染器
       （其 tail 区有未提交的挂起帧）。直接 remove 会让计时器与 rAF 永久失联，表现为
       「已消失的思考块还在偷偷计时、内存不降」。 */
    try { finishThinkingBlock(sess); } catch (e) { /* 收敛失败不阻断回滚 */ }
    try { finishPendingTool(sess); } catch (e) {}
    try { disposeSessionStreamMd(sess); } catch (e) {}

    var removed = 0;
    var children = $(bubble).children().toArray();
    for (var i = 0; i < children.length; i++) {
        var el = children[i];
        if (!el || !el.getAttribute) continue;
        if ($(el).is('.msg-meta-row, .msg-actions')) continue;      // 页脚骨架
        if ($(el).is('.agent-card')) continue;                      // 子代理容器（见上）
        var seqAttr = el.getAttribute('data-ins-seq');
        if (!seqAttr) continue;                                     // 无序号 → 豁免
        var seq = parseInt(seqAttr, 10);
        if (!isFinite(seq) || seq <= watermark) continue;           // 已提交，保留
        try {
            if (el._streamMd && el._streamMd.dispose) el._streamMd.dispose();
        } catch (e) {}
        if (el.parentNode) el.parentNode.removeChild(el);
        removed++;
    }

    /* 回滚后批次盖子可能失去全部成员（成员序号在水位之上被删）：空盖子必须移除，
       否则屏幕上留一个「正在执行中 · Ns」却无任何内容的孤儿盖子。 */
    if (removed > 0 && typeof window !== 'undefined' && window.GourdTurnBatch) {
        try { window.GourdTurnBatch.sweepOrphanBatchHeaders(bubble); } catch (e) { /* 展示增强 */ }
    }

    if (removed > 0) {
        clearRetryChunk(sess);
        /* 登记表里指向已摘除节点的引用必须清掉，否则后续 action_end 回填会写进游离节点
           （界面上「工具卡永远停在 loading」），且这些引用会钉住整棵已删子树不释放。 */
        var k;
        if (sess.toolCardsById) {
            for (k in sess.toolCardsById) {
                if (!Object.prototype.hasOwnProperty.call(sess.toolCardsById, k)) continue;
                var c = sess.toolCardsById[k];
                if (!c || !c.parentNode) delete sess.toolCardsById[k];
            }
        }
        if (sess.toolBatchesById) {
            for (k in sess.toolBatchesById) {
                if (!Object.prototype.hasOwnProperty.call(sess.toolBatchesById, k)) continue;
                var b = sess.toolBatchesById[k];
                if (!b || !b.groupEl || !b.groupEl.parentNode) delete sess.toolBatchesById[k];
            }
        }
        if (sess.pendingToolCard && !sess.pendingToolCard.parentNode) sess.pendingToolCard = null;
        if (sess.approvedToolCard && !sess.approvedToolCard.parentNode) sess.approvedToolCard = null;
        if (sess.thinkingBlockEl && !sess.thinkingBlockEl.parentNode) sess.thinkingBlockEl = null;
        if (sess.retryEl && !sess.retryEl.parentNode) sess.retryEl = null;

        /* 文本缓冲区与指针一并归零：引擎侧 content_buf 已清空，前端若留着 reasonBuffer，
           下一次增量渲染会把旧尾巴重新提交上去。 */
        sess.reasonBuffer = '';
        sess.thinkingBuffer = '';
        sess.thinkingBodyMdEl = null;
        sess.thinkingBodyWrapEl = null;
        sess._lastFinishedThinkingBlockEl = null;

        /* 正文指针若被删掉，必须在<b>原气泡内</b>重建一个空容器。
           置 null 会让 ensureAssistantBubble 另起一个 .msg-row —— 同一 run 出现两个气泡。 */
        if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) {
            var fresh = $('<div>').addClass('md-content')[0];
            insertBeforeActions(sess, fresh);   // 顺带盖上新序号
            sess.currentBubbleEl = fresh;
        }
        if (sess.sessionId === activeSessionId) scrollToBottom();
    }
    return removed;
}

/* ===== Trace Badge =====
    只展示耗时（一个时钟图标 + 文本）。用户已要求把 TPS / 首 Token 延迟 / 总用时
    统一收进底部「上下文用量」明细卡（app-context.js 的 buildContextRows），
    这里不再挂 hover/点击详情弹层，也不再计算速率。token 用量同理只在进度环展示一处
    （累计口径 vs 本次推理口径不同，并列会误以为统计错）。 */

/**
 * 耗时徽标文本。
 * <p>优先用毫秒字段 {@code elapsedMs}（四舍五入到秒，比旧的向下截断更准：27.6s 旧显 27s、今显 28s）；
 * 旧历史帧没有该字段，回退整秒 {@code elapsedSeconds}，行为与改动前一致。</p>
 * @param {Object} chunk - trace 帧
 * @param {Function} fmtSec - 秒→人读文本的格式化函数
 * @returns {?string} 无任何耗时字段时返回 null
 */
function traceElapsedText(chunk, fmtSec) {
    if (chunk.elapsedMs != null && chunk.elapsedMs >= 0) {
        var s = Math.round(chunk.elapsedMs / 1000);
        // 亚秒轮次不写 "0s"（会被读成「没执行」）
        return s < 1 ? '<1s' : fmtSec(s);
    }
    if (chunk.elapsedSeconds != null) return fmtSec(chunk.elapsedSeconds);
    return null;
}

function appendTraceBadge(sess, chunk) {
    ensureAssistantBubble(sess);
    // 后端携带的最终答案为权威复制源，写到当前 .md-content 的 data-md-raw（与历史消息统一属性名），供复制按钮读取。
    if (chunk.finalAnswer != null && sess.currentBubbleEl) {
        sess.currentBubbleEl.setAttribute('data-md-raw', chunk.finalAnswer);
    }
    function fmtSec(s) {
        if (s >= 3600) {
            var h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
            return h + 'h' + (m > 0 ? ' ' + m + 'min' : '') + (r > 0 ? ' ' + r + 's' : '');
        }
        if (s >= 60) { var m = Math.floor(s / 60), r = s % 60; return r > 0 ? m + 'min ' + r + 's' : m + 'min'; }
        return s + 's';
    }
    function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
    /** 纯展示的耗时徽标（时钟图标 + 文本）。TPS / TTFT / 总用时明细已移到底部用量卡，
     *  这里不再是可展开的 disclosure，仅保留一个带原生 title 的静态徽标。 */
    function item(icon, val) {
        return '<span class="trace-item" title="' + esc(GourdI18n.t('chat.elapsed_time')) + '">'
            + '<span class="trace-ic" aria-hidden="true">' + icon + '</span>'
            + esc(val) + '</span>';
    }
    var parts = [];
    var elapsedTxt = traceElapsedText(chunk, fmtSec);
    if (elapsedTxt != null) parts.push(item(TRACE_TIME_SVG, elapsedTxt));
    if (parts.length === 0) return;

    // 创建或更新 trace 元素
    var row = sess.currentBubbleEl ? $(sess.currentBubbleEl).closest('.msg-row')[0] : null;
    if (!row) return;

    var metaRow = $(row).find('.msg-meta-row')[0];
    if (!metaRow) return;

    var traceEl = $(metaRow).find('.msg-trace')[0];
    if (traceEl) {
        // 已存在：更新内容（同一 trace 重复回放不得追加出第二个徽标）
        traceEl.innerHTML = parts.join('');
    } else {
        // 不存在：创建新的 trace 元素
        var badge = $('<span>').addClass('msg-trace');
        badge[0].innerHTML = parts.join('');
        $(metaRow).append(badge[0]);
        traceEl = badge[0];
    }
    // data 属性挂在徽标容器上（innerHTML 重建不影响容器属性）；
    // 重复回放时以最新帧覆盖，与 innerHTML 更新同口径。
    if (traceEl && traceEl.setAttribute) {
        var em = (chunk.elapsedMs != null && chunk.elapsedMs >= 0) ? String(Math.round(chunk.elapsedMs)) : null;
        if (em != null) traceEl.setAttribute('data-elapsed-ms', em); else traceEl.removeAttribute('data-elapsed-ms');
        traceEl.setAttribute('data-turn-status', chunk.stopped ? 'stopped' : (chunk.suspended ? 'suspended' : 'done'));
    }

    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/* ===== Agent Card (子代理智能体卡片 — 容器型)
   结构：
     .agent-card (容器外壳)
       .agent-card-header (头部：状态点 + 图标 + 标签 + 描述)
       .agent-card-body (完整内容体 — 复用外部主智能体样式：thinking-block / tool-card / md-content)
  
   agent_start 创建容器并登记到 sess.agentCards，agent_end 更新状态并追加 resultSummary。
   子代理内部复用外部主智能体的渲染流程，所有内容都插入到 .agent-card-body 内。 */

/* 把 agent_end 的 resultSummary 追加到卡体末尾，两条路径共用：
   1) 正常结束（agent_start 登记过容器，命中上方 update 分支）——由去重守卫决定是否追加；
   2) 孤儿 agent_end（agent_start 被回放分页裁剪丢弃，见创建分支注释）——必须追加：
      否则卡体为空，被 `.agent-card-body:empty { display: none }` 挡死，
      点击展开在视觉上毫无反应（实测复现的「智能体点击展开打不开」直接成因）。
   返回是否确实追加了内容；无 summary / 无卡体时静默返回 false。 */
function appendAgentResultSummary(cardEl, chunk) {
    var summary = chunk && chunk.args && chunk.args.resultSummary;
    if (!summary || !cardEl) return false;
    var bodyEl = $(cardEl).find('.agent-card-body')[0];
    if (!bodyEl) return false;
    var summaryMd = $('<div>').addClass('md-content').addClass('agent-result-summary')[0];
    summaryMd.innerHTML = renderMd(summary);
    if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(summaryMd);
    if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(summaryMd);
    if (typeof processMermaidBlocks === 'function') processMermaidBlocks(summaryMd);
    bodyEl.appendChild(summaryMd);
    return true;
}

/* 判定一个子代理 agent 帧是否属于「上一轮」（陈旧帧）。两处判据共用此出口，避免漂移：
   1) app-streaming.js 的 agent_start/agent_end 分支（决定要不要做 finishThinkingBlock 收敛）；
   2) 本文件的 appendAgentBadge 收卡分支（决定要不要重建主对话的正文指针）。

   为何需要它：`args.background` 只描述帧的**来源**，而危险来自帧的**到达时机**。前台子代理的
   委派跑在 detach 的任务上（tools/agent.rs 前台分支），父 run 被取消/结束后它仍能跑完收尾，
   于是 agent_end 可能落在「用户已发下一条消息、新一轮正在流式输出」之后。此时 background=false，
   旧判据放行，会把新 run 的思考块提前定稿、并重建正文指针清空 reasonBuffer（内容丢/被撕成两段）。

   判据 = 该卡片建房时记下的 data-run-id 与**主代理当前活跃的 run**不同。

   为何用 sess.activeRunId 而不是 sess.currentRunId（实际踩过的坑）：onWebChunk 会在进入
   switch 之前无条件执行 `if (chunk.runId) sess.currentRunId = chunk.runId`
   （app-streaming.js:838）——迟到帧一到，currentRunId 就被**它自己**覆写，两边恒相等，
   判据永远失效（首版实现就因此完全没生效，被真实浏览器探针抓出）。
   activeRunId 恰好被那段代码刻意排除在 agent 帧之外（:840-841 明确跳 agent_start/agent_end），
   所以它才真正代表「主代理正在跑哪一轮」，能在迟到帧到达时保持 run-2 不变。

   卡片不存在时返回 false（非陈旧）：agent_start 的常态就是「还没建房」，此时必须保持原有
   行为；同理任一侧缺 run 信息（旧帧、历史回放）也返回 false，宁可按旧行为走也不误杀正常收敛。 */
function isStaleAgentFrame(sess, args, frame) {
    var active = sess && (sess.activeRunId || sess.currentRunId);
    if (!sess || !active || !args || sess._replaying) return false;
    var frameType = (frame && frame.type) || args.type;
    if (frameType === 'agent_start') {
        /* 正常 start 尚未建房；实时帧且显式属于旧 run 时，本地无卡也必须
           判陈旧，不能按「首次 start」切开新一轮正文。 */
        var frameRunId = (frame && frame.runId) || args.runId;
        return !!(sess.activeRunId && frameRunId && frameRunId !== sess.activeRunId);
    }
    if (!sess.agentCards) return false;
    var agentName = args.agentName;
    var agentDesc = (args.description != null) ? args.description : ((args.agentDesc != null) ? args.agentDesc : '');
    var key = args.invocationId || (agentName ? agentName + ':' + agentDesc : '');
    if (!key) return false;
    var card = sess.agentCards[key];
    if (!card && args.invocationId && agentName) card = sess.agentCards[agentName + ':' + agentDesc];
    if (!card || !card.getAttribute) return false;
    var cardRunId = card.getAttribute('data-run-id');
    return !!(cardRunId && cardRunId !== active);
}

/* 后台子代理的进度心跳：把「当前正在调用哪个工具」写进卡片头部的一行状态文本。

   刻意放在 header 而非 body：body 默认折叠（.agent-card-body），心跳若写进折叠区就完全不可见，
   与「卡片卡死」无法区分。header 常驻可见，一行「· 搜索」足以让用户确认子代理在动。

   卡片不存在时（agent_start 被回放分页裁剪丢弃，或空闲态非活跃会话被丢帧）静默忽略，
   绝不新建卡片：心跳帧不含成败位，据此建出的卡会永远停在 loading 态。归属键复用
   resolveAgentState（invocationId 优先），与 agent_start/end 完全同源，不会因并行同名代理串卡。 */

/* 心跳文案的唯一样式出口：前缀中点与展示名的拼接只在此处发生，
   让「流式写入」与「语言切换重译」两条路径不可能各自漂开一个格式。 */
function agentProgressHintText(displayName) {
    return '· ' + displayName;
}

function updateAgentProgress(sess, chunk) {
    var toolName = chunk && chunk.args && chunk.args.toolName;
    if (!toolName) return;
    var st = resolveAgentState(sess, chunk.args);
    if (!st || !st.card) return;
    var header = $(st.card).find('.agent-card-header').first()[0];
    if (!header) return;
    // 复用同一行（按类名查找而非缓存 DOM 引用）：卡片可能在 agent_end 后被重建，
    // 缓存的旧元素会写进已脱离文档的节点上，看起来「更新无效」。
    var hint = $(header).find('.agent-progress-hint').first()[0];
    if (!hint) {
        hint = $('<span>').addClass('agent-progress-hint')[0];
        // 追加到 header 末尾（在描述之后）：描述是任务语义、心跳是瞬时状态，语义上应居后
        header.appendChild(hint);
    }
    /* 展示名必须走公共展示模型（与工具卡同源），不能直接写后端回传的技术标识：
       ToolCallStartEvent.getToolName() 给的是 grep / read / skillread 这类「注册名」，
       裸拼到界面上就是中文界面里混入英文术语。未知名（MCP/OpenAPI 的动态工具）由
       resolveToolPresentation 兜底回退裸名，不会显示成空。
       nested: 心跳来自子代理内部工具，与 .agent-card-body 里的工具卡同口径，
       不加「来源/」前缀（前缀对同一个子代理的每张卡都是噪声）。 */
    var presentation = resolveToolPresentation(toolName, null, { nested: true });
    hint.textContent = agentProgressHintText(presentation.displayName);
    /* 存原始数据供语言切换重译：译文在此刻写死进 DOM 文本节点，translateDOM 的静态 key
       扫描覆盖不到；不存则切语言后这一行会停在旧语言（与工具卡同一类缺陷）。 */
    tagToolName(hint, presentation);
}

    function appendAgentBadge(sess, chunk, isStart) {
    var agentName = chunk.toolName || (chunk.args && chunk.args.agentName) || 'agent';
    var desc = chunk.text || (chunk.args && chunk.args.description) || '';
    var invocationId = chunk.args && chunk.args.invocationId;
    var agentId = invocationId || (agentName + ':' + desc);
    var frameType = isStart ? 'agent_start' : 'agent_end';
    if (!chunk.type) chunk.type = frameType;

    /* 开始帧按 invocationId 幂等：断线续帧 / 回放与实时交接都可能重复投递 start。
       重复 start 只能复用已有卡及其输出状态，不能再推进主正文、覆盖 agentState，
       否则旧卡永久 loading，后续子代理内容也会落进一张重复的新卡。 */
    if (isStart && sess.agentCards && sess.agentCards[agentId]) return;
    /* 显式旧 run 的迟到 start 在卡片已回收时没有可更新对象，必须整体忽略；
       只跳过指针推进仍会造出一张附着错误 run 的新卡。后台任务跨 run 生存，
       不走这条只适用于前台生命周期的丢弃规则。 */
    var isBgAgentFrame = chunk.background === true || !!(chunk.args && chunk.args.background);
    if (isStart && !isBgAgentFrame && isStaleAgentFrame(sess, chunk.args, chunk)) return;
    /* 只有 end 帧登记「已消费」。start 幂等已由上面的 agentCards 判活覆盖；若把 start 也
       记进来，一次 start 建卡后该键就永久命中，任何**合法的重建**（DOM 卸载后重挂、
       end 删掉活跃登记后同 invocationId 的续帧/回放补卡）都会被这条判重吞掉。 */
    var agentFrameKey = (chunk.runId || sess.currentRunId || '') + '|' + frameType + '|' + agentId;
    if (!sess._handledAgentFrames) sess._handledAgentFrames = Object.create(null);
    if (!isStart && sess._handledAgentFrames[agentFrameKey]) return;

    // agent_end：查找已有容器并更新
    if (!isStart) {
        if (sess.agentCards && sess.agentCards[agentId]) {
            var existCard = sess.agentCards[agentId];
            var statusIcon = $(existCard).find('.agent-status-icon').first()[0];
            var success = chunk.args && chunk.args.success !== false;
            if (statusIcon) {
                statusIcon.className = 'agent-status-icon ' + (success ? 'done' : 'reject');
            }

            // 强刷：确保该智能体 pending 的正文/思考都先渲染（按各自独立状态，支持并行）
            var endState = (sess.agentStates && sess.agentStates[agentId]) || null;
            if (endState) {
                if (endState.thinkingBlockEl) {
                    var endThinkingMd = endState.thinkingBodyMdEl;
                    if (endThinkingMd) {
                        getStreamMd(endThinkingMd).finish();
                        if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(endThinkingMd);
                        if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(endThinkingMd);
                    }
                    finishAgentThinkingBlock(sess, endState);
                }
                if (endState.currentBubbleEl && endState.bodyText) {
                    getStreamMd(endState.currentBubbleEl).finish();
                    if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(endState.currentBubbleEl);
                    if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(endState.currentBubbleEl);
                    if (typeof processMermaidBlocks === 'function') processMermaidBlocks(endState.currentBubbleEl);
                }
            }

            // 清扫卡体内视觉为空的正文容器（指针推进遗留的空 .md-content / 空 <p> 残留），
            // 统一卡体间隔（与主线路 finishStream 收尾清扫同口径）；放在 resultSummary 追加之前，
            // 确保摘要落在卡体真正的末尾。此时该智能体的增量渲染器已在上方强刷收敛，不会误删带内容的容器。
            purgeEmptyMdBlocks(existCard);

            /* 收卡时必须清掉进度心跳行：它展示的是「当前正在调用哪个工具」，任务已结束
               后留着就是一行陈旧的「· grep」，会让用户以为子代理还在跑——而状态点已转
               done/reject，两者语义直接矛盾。 */
            $(existCard).find('.agent-progress-hint').remove();

            // resultSummary 追加到卡体末尾（与孤儿 end 兜底共用同一 helper，防两条路径规则漂移）。
            // 去重守卫：卡片已有流式正文时（单任务 ReasonDeltaEvent 增量 / multitask ReasonEndEvent 结果），
            // resultSummary 与其同文，成功时不再追加，避免卡片内同一段内容出现两次；
            // 失败（success=false）时 summary 承载错误信息，仍需追加。
            var hasStreamedBody = !!(endState && endState.bodyText && endState.bodyText.trim());
            if (!success || !hasStreamedBody) {
                appendAgentResultSummary(existCard, chunk);
            }

            /* 【必须先算再删登记】2778 行那个判据依赖 sess.agentCards 里还有这张卡，
               而本段开头的 `delete sess.agentCards[agentId]` 会把登记拿掉。先删再算会让
               helper 恒返回 false（卡片不存在→保守不拦）——整个修复静默失效，而所有单测
               依然绿，因为单测不会走这段删除顺序。真实浏览器探针正是撞在这里：
               trace 显示 isStaleAgentFrame 第一次 true、第二次 false，而决定重建的是第二次。 */
            var agentCardStaleRun = isStaleAgentFrame(sess, chunk.args, chunk);

            /* 【方案A · 卡内批次收口】agent_end 收卡前把卡体内 running 盖子定格为
               closed（成员折叠成「执行工具 N 次」组）。与 purgeEmptyMdBlocks 同一
               收口位（摘要追加之前），保证卡体终态 = 外部气泡终态同构。 */
            try {
                if (window.GourdTurnBatch) {
                    window.GourdTurnBatch.closeBatchFor(endState ? endState.bodyEl : $(existCard).find('.agent-card-body')[0]);
                }
            } catch (e) { /* 展示增强 */ }

            $(existCard).removeClass('agent-card-streaming');
            /* 【批次成员重算 · 2026-12-30】运行中标记摘除 → memberKeepsVisible 失效，
               该卡应回归正常折叠；但上面 closeBatchFor 跑在摘类【之前】（当时还豁免），
               不重算就会留下「永久常驻」的智能体卡。纯展示增强，异常静默。 */
            try {
                if (window.GourdTurnBatch && window.GourdTurnBatch.refreshMemberVisibility) {
                    window.GourdTurnBatch.refreshMemberVisibility(existCard);
                }
            } catch (e) { /* 展示增强 */ }
            /* 登记「本 end 已消费」必须在**复用已有卡的这条早退路径**上就写下：
               正常收卡走的正是本分支（末尾 return），只在函数尾部登记等于永不登记，
               迟到的重复 end 会因为没有登记而落到下方补建分支，造出一张多余的完成卡。 */
            sess._handledAgentFrames[agentFrameKey] = true;
            var reusedKeys = Object.keys(sess._handledAgentFrames);
            if (reusedKeys.length > 256) delete sess._handledAgentFrames[reusedKeys[0]];
            delete sess.agentCards[agentId];
            if (sess.agentStates) delete sess.agentStates[agentId];
            
            /* 恢复 currentBubbleEl：在卡片后创建新的 md-content，让主代理后续正文不跑进智能体容器。

               【判据是「这张卡属于哪一轮」，不是「这个子代理是不是后台任务」。】
               前台子代理期间主代理阻塞在 ACTION 段，它的正文指针确实被「借走」过（内容渲染进
               卡片），收卡后重建是必要的；而后台 agent_end 到达时主代理可能正在往自己的
               currentBubbleEl 里流式输出正文（这正是 background 模式的目的：提交后继续推进）。
               此时重建指针会造成三重破坏：
               ① sess.reasonBuffer 被清空，已累积但尚未 flush 的增量丢失；
               ② getStreamMd 的增量渲染器仍绑在旧元素上，指针一换，下一个 text 帧会用新元素
                  另建一个渲染器实例，旧实例的未 flush 缓冲永久丢失；
               ③ 主代理的一段连续正文被撕裂成「旧 div + 新 div」两块。

               原有 `args.background` 判据描述的是帧的**来源**，而危险来自帧的**到达时机**：
               前台子代理的委派跑在 detach 的任务上（tools/agent.rs 前台分支），父 run 被取消
               后它仍会跑完收尾，于是 agent_end 可能落在「用户已发下一条消息、新一轮正在流式
               输出」之后。此时 background=false，旧判据放行，正好在新正文上执行上面三步破坏。

               改用「卡片所属 run ≠ 当前 run」判定陈旧帧（app-message.js:2754 建房时已把
               sess.currentRunId 记到 data-run-id）：两轮 runId 不相等时，这个指针已经不属于
               该卡片所在的轮次，后续正文不归它所有，跳过重建；两轮相等时（含正常的阻塞式
               前台场景与一切无 run 信息的旧帧）保持原有行为。注意不能用 sess.isStreaming
               当判据——正常前台场景下它恒为 true，会把必要的重建一并跳过。 */
            /* agentCardStaleRun 已在删除登记之前算好（见上方注释）。切勿在此重算：
               此处卡片登记已删，重算恒为 false，会让修复静默失效。 */
            /* 【2026-12-02 codereview】后台判定同时看帧顶层 background（内核真实写法）：真实后台
               agent_end 的 args 里没有 background，只读 args 会把它当帧 → 重建指针 → 上面注释的
               三重破坏（reasonBuffer 清空 / 渲染器分叉 / 正文撕裂）在后台子代理上原样复现。 */
            var isBgEndFrame = chunk.background === true || (chunk.args && chunk.args.background === true);
            if (!isBgEndFrame && !agentCardStaleRun) {
                /* start 已把正文指针推进到卡后。该指针若仍是**在位且视觉为空**的壳，
                   end 必须原样复用：再推进一层会在同一张卡后叠出第二个空 md，并让
                   「卡 → 正文」的锚点在每次收卡时漂移一次。只有指针已被写脏、已被摘走
                   （游离）或压根不存在时才重建，且统一走指针推进以收敛旧正文、
                   禁止后续思考跨卡复用。 */
                var keepMd = sess.currentBubbleEl;
                var reusable = keepMd && keepMd.parentNode && isVisuallyEmptyMd(keepMd);
                if (!reusable) {
                    advanceBodyPointer(sess, sess, function(newMdAfter) {
                        insertBeforeActions(sess, newMdAfter);
                    });
                }
            }

            // 清除该智能体的活跃状态（仅清自己，不影响并行的其他智能体；
            // endState 为 null 时不降级为全量清理，避免误伤并行中的其他智能体）
            if (endState) {
                clearAgentState(sess, endState);
            }

            if (sess.sessionId === activeSessionId) {
                setTimeout(scrollToBottom, 50);
            }
            return;
        }
    }

    // 创建容器型智能体卡片
    var card = $('<div>').addClass('agent-card')[0];
    if (sess.currentRunId) card.setAttribute('data-run-id', sess.currentRunId);
    /* 后台子代理：invocationId 仍是右栏「后台任务」分区（app-bg-tasks.js）的任务 key——agent_start
       帧不带 token，终止时按它作 taskKey 请求 /web/chat/bg/kill。回放态也会建卡，但分区对 _replaying 早退。
       【2026-12-02 codereview】内核 agent_start 的 background 在帧【顶层】（args 里没有），
       只读 args.background 会让真实后台子代理卡永远拿不到 data-bg-key。
       【2026-12-08 用户拍板 · 分区迁右栏】后台任务不再进气泡：卡上只留 data-bg-key 供样式/排查，
       没有任何面板要 bindCard（分区自己按帧建行），故不再调 bindCard。 */
    if (invocationId && (chunk.background === true || (chunk.args && chunk.args.background === true))) {
        card.setAttribute('data-bg-key', invocationId);
    }
    
    var statusClass = isStart ? 'loading' : 'done';
    var argsHtml = desc ? '<span class="tool-args">' + escapeHtml(desc) + '</span>' : '';
    /* 头部顺序与思考/工具行对齐：类型图标 → 标签 → 名称/摘要 → 行尾状态点。
       旧顺序是「状态点在图标左侧」，智能体行看起来像另一套卡片，而不是过程行。 */
    card.innerHTML = '<div class="agent-card-header">'
        + '<span class="agent-icon">' + AGENT_SVG + '</span>'
        + '<span class="agent-label" data-i18n="chat.agent_label">' + GourdI18n.t('chat.agent_label') + '</span>'
        + '<span class="agent-name">' + escapeHtml(agentName) + '</span>'
        + argsHtml
        + '<span class="agent-status-icon ' + statusClass + '"></span>'
        + '</div>'
        + '<div class="agent-card-body"></div>';
    
    if (isStart) $(card).addClass('agent-card-streaming');
    
    /* 智能体卡展开/收起改由全局委托派发（.agent-card-header → agentCardToggle）。 */
        
    /* 智能体卡是主消息流的时序边界，不只是展示浮层。
       旧实现只画卡，主正文指针仍停在卡片之前：后续思考会被插到旧空 md 之前，
       或在五秒窗口内重新激活卡片上方的旧思考，连同「正在执行中」盖子一起越卡。
       沿用现有指针推进（收敛旧正文/清理旧空壳），但把「卡片 + 新指针」成对插入：
       连续 agent_start 不会在两卡之间留下多余空段，后续主内容始终从卡片之后开始。 */
    if (isStart) {
        /* 后台 start 不拥有「主代理已阻塞」这一前提，不能提前 finish 主思考。
           仍在卡前运行的块由下一次 reason 的跨卡检测收口，再于卡后新建。
           已登记卡片的陈旧 start 已在函数入口幂等返回，不会走到这里切开新正文。 */
        var isBgAgentStart = chunk.background === true || !!(chunk.args && chunk.args.background);
        if (!isBgAgentStart) finishThinkingBlockCore(sess, sess);
        advanceBodyPointer(sess, sess, function(freshMd) {
            insertBeforeActions(sess, card);
            insertBeforeActions(sess, freshMd);
        });
    } else {
        /* 回放缺 start 时补建的完成卡同样是时序边界：后续正文/思考不能
           回写到这张卡的前面。 */
        advanceBodyPointer(sess, sess, function(newMdAfterEnd) {
            insertBeforeActions(sess, card);
            insertBeforeActions(sess, newMdAfterEnd);
        });
    }

    var agentCardBody = $(card).find('.agent-card-body')[0];

    /* 孤儿 agent_end 兜底：agent_start 因回放分页的字节预算裁剪被丢（保尾丢头），
       到达此处时没有已登记的容器可复用，上面刚建出的卡体是空的。空卡体会被
       `.agent-card.expanded .agent-card-body:empty { display: none; }` 挡死——
       用户点击后 expanded 类切换成功但视觉上毫无反应（实测复现的「点不开」）。
       把 resultSummary 落进卡体，保证展开必有内容可读；无 summary 的旧格式帧保持原状。 */
    if (!isStart) {
        appendAgentResultSummary(card, chunk);
    }

    // 每个智能体一份独立输出状态（支持并行 multitask，避免多卡片内容互串）。
    // 字段名与主线路 sess 完全同名（currentBubbleEl=正文指针、thinkingBlockEl/thinkingBlockTimerId 等），
    // 智能体卡片内部 thus 直接复用主线路的共享渲染核心，保证两条线路渲染一致。
    var agentState = {
        id: agentId,
        card: card,
        bodyEl: agentCardBody,
        bodyUserScrolledUp: false,
        currentBubbleEl: null,
        bodyText: '',
        reasonBuffer: '',
        thinkingBlockEl: null,
        thinkingBodyMdEl: null,
        thinkingBodyWrapEl: null,
        thinkingBuffer: '',
        thinkingUserScrolledUp: false,
        thinkingBlockTimerId: null,
        thinkingBlockStartTime: null
    };
    // 监听卡体滚动：用户主动向上翻看时停止自动跟随（写入各智能体自身状态，并行互不污染，
    // 与思考块 thinkingUserScrolledUp 同口径）。
    //
    // 必须只认【真实的向上滚动】。旧实现用「gap > 60 即视为用户上翻」，会被两类非用户行为误触发：
    //   1) followAgentCardBody 的置底赋值也会触发本监听，而 scroll 事件是异步派发的；等回调真正
    //      执行时，卡体内的异步渲染（highlightCodeBlocks / processMermaidBlocks / 工具卡展开）
    //      往往已把 scrollHeight 撑大，gap 凭空超阈；
    //   2) 流式追加内容本身就会拉大 gap（scrollTop 不变、scrollHeight 变大）。
    // 而 bodyUserScrolledUp 一旦置 true，除非用户手动滚回底部否则永不复位（跟随已停，卡体再也不会
    // 自己走到底部）→ 自锁。表现为「子智能体卡片只有状态点在闪、内部不再加载任何消息」，
    // 而实际 DOM 一直在增长、后端也一直在推流，只是视口定格在锁死那一刻。
    //
    // 方向判据天然免疫于上述两类误触发：置底与内容增长都不会让 scrollTop 变小，只有用户上翻会。
    // 不用「程序置底标记 + 监听器消费」的方案：浏览器会合并 scroll 事件，且置底时位置未变则
    // 根本不派发事件，残留标记会吞掉用户的下一次真实滚动。
    // 卡体滚动改由 app-event-delegate.js 在 document 捕获阶段统一收，动作实现
    // agentBodyScroll 按 bodyEl 反查 agentState（口径与上面注释逐字一致）。
    // 空值守卫：background start 等路径可能没有卡体（旧实现 $(null).on 是静默 no-op）。
    if (agentCardBody) agentCardBody._agentState = agentState;

    if (!sess.agentStates) sess.agentStates = {};
    sess.agentStates[agentId] = agentState;
    sess._agentStateLast = agentState;

    // 登记到 sess.agentCards 供后续工具调用嵌套
    if (isStart) {
        if (!sess.agentCards) sess.agentCards = {};
        sess.agentCards[agentId] = card;
    }
    if (!isStart) sess._handledAgentFrames[agentFrameKey] = true;
    var handledAgentFrameKeys = Object.keys(sess._handledAgentFrames);
    if (handledAgentFrameKeys.length > 256) {
        delete sess._handledAgentFrames[handledAgentFrameKeys[0]];
    }

    if (sess.sessionId === activeSessionId) {
        setTimeout(scrollToBottom, 50);
    }
}

/* 清理子智能体相关状态。传入 st 时仅清理该智能体（并行场景互不影响）；不传则全量清理。
   opts.keepActive=true 时保留【卡片仍在文档中】的活跃子代理（见 isAgentStateAlive）：
   供 resetStreamState 这类「重置主线路流式状态、但不销毁会话 DOM」的路径使用。

   【回放期间强制不保留】sess._replaying 为真时 keepActive 一律失效，原因有二：
     1) 回放不需要它——prepend 回放自己会在开始前 captureLiveStreamState 快照 agentCards/
        agentStates/_agentStateLast，并在 replayDone 里整体写回（见 app-history.js），
        实时卡的存活由那条路径负责，比在这里逐个甄别可靠；
     2) 保留反而有害——回放期间 sess.container 仍是文档里的真实容器（只切 renderTarget），
        被保留的实时卡因此始终「在文档中」。回放正文走的是同一个 resolveAgentState，
        一旦历史帧与实时卡撞键（无 invocationId 的旧帧退化成 agentName+':'+desc，
        重复跑同名同描述的子代理即可撞上），历史内容会被写进正在跑的那张实时卡里。 */
function isAgentStateAlive(st) {
    return !!(st && st.card && document.contains(st.card));
}

function clearAgentState(sess, st, opts) {
    if (st) {
        if (st.currentBubbleEl && st.currentBubbleEl._streamMd) st.currentBubbleEl._streamMd.dispose();
        if (st.thinkingBodyMdEl && st.thinkingBodyMdEl._streamMd) st.thinkingBodyMdEl._streamMd.dispose();
        stopThinkingTimer(st, 'thinkingBlockTimerId', 'thinkingBlockStartTime');
        if (sess.agentStates) delete sess.agentStates[st.id];
        if (sess._agentStateLast === st) sess._agentStateLast = null;
        return;
    }
    var keepActive = !!(opts && opts.keepActive) && !(sess && sess._replaying);
    // 全量清理（流重置/会话切换）
    if (sess.agentStates) {
        var kept = {};
        for (var k in sess.agentStates) {
            var s = sess.agentStates[k];
            // 活跃子代理（卡片仍挂在文档里、agent_end 尚未到达）不得被主线路重置误伤：
            // 清掉它会让后续帧全部失去归属（漏进主对话）且卡片永远收不掉。
            if (keepActive && isAgentStateAlive(s)) { kept[k] = s; continue; }
            if (s.currentBubbleEl && s.currentBubbleEl._streamMd) s.currentBubbleEl._streamMd.dispose();
            if (s.thinkingBodyMdEl && s.thinkingBodyMdEl._streamMd) s.thinkingBodyMdEl._streamMd.dispose();
            stopThinkingTimer(s, 'thinkingBlockTimerId', 'thinkingBlockStartTime');
        }
        sess.agentStates = kept;
    }
    // agentCards 必须与 agentStates 同步清空：它以 invocationId（旧帧为 agentName+':'+desc）为键
    // 持有 .agent-card DOM 强引用，仅在配对 agent_end 到达时才 delete（见本文件 agent_end 分支）。
    // 中断/报错/丢帧时条目永久残留，会钉住已被 evictInactiveSessions 的 $(container).empty() 摘除的
    // 卡片子树，使其无法 GC（连带卡片内各 .md-content 上的 _streamMd.buf 全文），
    // 表现为「清了 DOM 内存却不降」。注意：断线恢复路径会先保存再回填 agentCards
    // （app-history.js 的 resumeState），此处清空不影响该路径。
    // keepActive 时只保留上方存活的那几张卡，两张表口径必须严格一致：
    // 漏留 agentCards 会造成「有卡无态」（resolveAgentState 拿到 null 但又进不了新建分支），
    // 漏留 agentStates 则会让 resolveAgentState 的 agentCards 存在性检查直接失败。
    if (keepActive && sess.agentCards) {
        var keptCards = {};
        for (var ck in sess.agentCards) {
            if (sess.agentStates && sess.agentStates[ck]) keptCards[ck] = sess.agentCards[ck];
        }
        sess.agentCards = keptCards;
        // _agentStateLast 是归属兜底（见下方 resolveAgentStateWithFallback 与 app-streaming.js），
        // 必须指向【两表都真的留下了】的状态：光判 isAgentStateAlive 不够——状态虽存活，
        // 但若它是无对应卡片的孤儿而被上方裁掉，再拿它兜底就会把内容写进一张已不再登记的卡。
        var lastId = sess._agentStateLast && sess._agentStateLast.id;
        if (!lastId || sess.agentStates[lastId] !== sess._agentStateLast || !keptCards[lastId]) {
            sess._agentStateLast = null;
        }
        return;
    }
    sess.agentCards = {};
    sess._agentStateLast = null;
}

/* 按 .agent-card-body 容器元素 / 卡片外壳元素反查归属的智能体状态（action_end 等只有元素的配对场景） */
function findAgentStateByBody(sess, bodyEl) {
    if (!bodyEl || !sess.agentStates) return null;
    for (var k in sess.agentStates) {
        if (sess.agentStates[k].bodyEl === bodyEl) return sess.agentStates[k];
    }
    return null;
}
function findAgentStateByCard(sess, cardEl) {
    if (!cardEl || !sess.agentStates) return null;
    for (var k in sess.agentStates) {
        if (sess.agentStates[k].card === cardEl || $.contains(sess.agentStates[k].card, cardEl)) return sess.agentStates[k];
    }
    return null;
}

/* 推进子智能体正文指针（镜像主线路 action_end 推进 currentBubbleEl 的机制）：
   思考块/工具卡产出后新开空 md-content 追加到卡体末尾，后续正文落在时序位置。 */
function advanceAgentBodyPointer(sess, st) {
    if (!st) return;
    advanceBodyPointer(sess, st, function(el) { st.bodyEl.appendChild(el); });
}

    /* 在子智能体块内创建 thinking-block（复用主线路核心，新思考块按时序落在已有内容之后）。
       placeBlock 与主线路 1229 行同构：落 DOM 后接 noteBatchInsert 归入卡内批次盖子。 */
    function ensureAgentThinkingBlock(sess, st) {
        if (!st) return;
        ensureThinkingBlockCore(sess, st, {
            placeFresh: function(el) { st.bodyEl.appendChild(el); },
            placeBlock: function(block, pointerEl) {
                if (pointerEl && pointerEl.parentNode) $(pointerEl).before(block);
                else st.bodyEl.appendChild(block);
                noteBatchInsert(sess, block);
            }
        });
    }

/* 结束子智能体的 thinking-block。不传 st 时结束所有正打开的智能体思考块。 */
function finishAgentThinkingBlock(sess, st) {
    if (!st) {
        if (sess.agentStates) {
            for (var k in sess.agentStates) {
                if (sess.agentStates[k].thinkingBlockEl) finishThinkingBlockCore(sess, sess.agentStates[k]);
            }
        }
        return;
    }
    finishThinkingBlockCore(sess, st);
}

/* 子代理 reason chunk → thinking-block（复用主线路核心） */
function appendAgentReasonChunk(sess, text, st) {
    if (!st) return;
    ensureAgentThinkingBlock(sess, st);
    appendReasonChunkCore(sess, st, text);
}

/* 子代理正文 chunk → md-content（复用主线路核心；正文容器首次到达时懒创建并追加到卡体末尾） */
function appendAgentBodyContent(sess, text, st) {
    if (!st) st = sess._agentStateLast;
    if (!st || !st.bodyEl) return;
    st.bodyText = (st.bodyText || '') + text;
    appendBodyContentCore(sess, st, text, true, function() {
        if (!st.currentBubbleEl || !document.contains(st.currentBubbleEl)) {
            var newBodyMd = $('<div>').addClass('md-content')[0];
            st.bodyEl.appendChild(newBodyMd);
            st.currentBubbleEl = newBodyMd;
        }
        return st.currentBubbleEl;
    });
}

/* ===== Command Output ===== */
function appendCommandOutput(sess, text) {
    ensureAssistantBubble(sess);
    var mdEl = $('<div>').addClass('md-content')[0];
    mdEl.innerHTML = renderMd(text);
    if (typeof processMermaidBlocks === 'function') processMermaidBlocks(mdEl);
    insertBeforeActions(sess, mdEl);
    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/* ===== Thinking Indicators ===== */
function stopThinkingTimer(sess, timerKey, startTimeKey) {
    if (sess[timerKey]) { clearInterval(sess[timerKey]); sess[timerKey] = null; }
    sess[startTimeKey] = null;
}

function startThinkingTimer(sess, timerKey, startTimeKey, currentTimerSpan) {
    sess[startTimeKey] = Date.now();
    if (sess[timerKey]) clearInterval(sess[timerKey]);
    function tick() {
        if (!currentTimerSpan || !currentTimerSpan.parentNode) { clearInterval(sess[timerKey]); sess[timerKey] = null; return; }
        var elapsed = Math.floor((Date.now() - sess[startTimeKey]) / 1000);
        $(currentTimerSpan).text(elapsed + 's');
    }
    tick();
    sess[timerKey] = setInterval(tick, 1000);
}

// 按相位给等待指示器换上真实语义文案。
// 过去两个等待指示器（.thinking-row / .inline-thinking）连文字都没有，只有三个点，
// 因此无论在哪个相位长得都一模一样；现按 phase 显示「思考中 / 输出中 / 等待响应」。
function applyPhaseLabel(el, phase) {
    if (!el) return;
    var labelEl = $(el).find('.thinking-phase-label').first()[0];
    if (!labelEl) return;
    // 防御：PHASE_* 常量定义在 app-streaming.js，若本文件先于它加载则运行时可能未就绪；
    // 指示器只会在流式期间被调用（彼时全部脚本已加载），此处仅作兼容兜底。
    var keys = (typeof PHASE_I18N_KEY !== 'undefined') ? PHASE_I18N_KEY : null;
    var waitKey = (typeof PHASE_WAITING !== 'undefined') ? PHASE_WAITING : 'waiting';
    var key = (keys && (keys[phase] || keys[waitKey])) || 'chat.phase_waiting';
    $(labelEl).text(GourdI18n.t(key));
    labelEl.setAttribute('data-i18n', key);
    $(el).attr('data-phase', phase || waitKey);
}

// ===== 发送即时反馈（2026-11-27 用户拍板：WorkBuddy / Qoder 式「发出即有回应」）=====
// 用户报障「发送消息后有一段空白时间，首字响应慢会等更久才展示助手头像/AI 消息，
// 文案生硬」。本函数在消息发出的同一同步调用栈里立即建立助手气泡（头像 + 名称
// 走 ensureAssistantBubble 既有身份头链路），并在气泡内放一行【温馨提示】：
// 从 chat.wait_tip_0~7 文案池随机抽取（不重复上一条），每 4s 淡入淡出轮换一条。
//
// 与已退役的「底部思考中指示器」（qoder-indent-nojump 契约 D1/D2）本质不同：
// 旧指示器在【每个帧间隙】反复建删 + scrollToBottom，正是跳动根因；本行只在
// 【发送时】建一次（与用户气泡同一帧出现，属新消息自身的布局），此后：
//   · 【2026-12-01 用户拍板 · 整轮常驻】行恒在本轮气泡底部、首帧不隐藏：后续所有内容
//     （思考块 / 正文 / 工具卡 / 后台任务面板）都插在它【上方】（insertBeforeActions 以它为锚，
//     app-bg-tasks.ensurePanel 同口径插它之前），后台返回多少它都不动，用户全程可见。
//     首帧到达 → onWebChunk 入口统一调 removeThinking：只做兼容清理（摘历史残留的
//     .wait-done），不隐藏、不停表（reason/action/text/error/hitl/question/trace 全部同口径）；
//   · 收尾/重置（purgeThinking，resetStreamState / finishStream / 回放 endTurn 统一调用）
//     → 整行移除，此时气泡早已有真实内容顶上，不产生空塌。
// 轮换只换文字（单行省略号，不改行数），不触发 scrollToBottom。
// 回放（sess._replaying）与游离渲染容器一律不建：历史消息没有「正在等待」的语义。
var WAIT_TIP_COUNT = 8;
function pickWaitTipIndex(lastIdx) {
    var idx = Math.floor(Math.random() * WAIT_TIP_COUNT);
    if (WAIT_TIP_COUNT > 1 && idx === lastIdx) idx = (idx + 1) % WAIT_TIP_COUNT;
    return idx;
}
function waitTipText(idx) {
    return GourdI18n.t('chat.wait_tip_' + idx);
}
/* 在气泡内落一行温馨提示并启动轮换。showThinking 的「新建」与「接管既有气泡」两条
   路径共用；接管路径（首帧就是本函数被再次调用前气泡已存在）同样只建这一次。 */
function attachWaitTipRow(sess, bubble) {
    var row = $('<div>').addClass('thinking-wait-row')[0];
    var dots = $('<span>').addClass('thinking-dots')[0];
    dots.appendChild($('<span>')[0]); dots.appendChild($('<span>')[0]); dots.appendChild($('<span>')[0]);
    var label = $('<span>').addClass('wait-tip-label')[0];
    row.appendChild(dots); row.appendChild(label);
    /* 【2026-12-01 用户报障「中间没正文却被拆成两个折叠组」】提示行必须垫在页脚之前（内容流
       末尾），且 insertBeforeActions 以它为锚（新内容落在其上方）。旧写法插在初始正文指针
       md0 之后：思考块 placeBlock 是 $(md0).before(block)、盖子再插在思考块之前，工具卡落
       页脚前 → DOM「盖子,思考块,md0,提示行,工具卡」，noteProcessInsert 邻接校验看到工具卡
       前驱是提示行（非成员/非 md）→ 判批次被切断 → 开新盖子（截图「思考 1 次」+「执行工具
       N 次」两组，A/B 探针实证 headers=2 members=1,4）。 */
    var footer = $(bubble).find('.msg-meta-row').first()[0] || $(bubble).find('.msg-actions').first()[0];
    if (footer) bubble.insertBefore(row, footer);
    else bubble.appendChild(row);
    /* 行引用；轮换表由 startWaitTipRotation 登记到 sess.thinkingTimerId，收尾 purgeThinking 统一清 */
    sess.thinkingEl = row;
    sess._waitTipIdx = pickWaitTipIndex(sess._lastWaitTipIdx);
    sess._lastWaitTipIdx = sess._waitTipIdx;
    label.textContent = waitTipText(sess._waitTipIdx);
    label.setAttribute('data-i18n', 'chat.wait_tip_' + sess._waitTipIdx);
    /* 时钟图标：等待读取后台任务输出时替换跳动圆点用（见 setWaitTipPolling）。
       先建好但不显示，避免 bg_polling 到达时再插入节点引起布局抖动。 */
    row.appendChild($('<span>').addClass('wait-tip-clock').html(WAIT_CLOCK_SVG())[0]);
    startWaitTipRotation(sess, row, label);
    if (sess.sessionId === activeSessionId) scrollToBottom();
}
/* 轮换定时器：attachWaitTipRow 的「新建」与 setWaitTipPolling 的「恢复」共用。
   抽出原因：bg_polling 等待态要停掉轮换但记住之前状态，waiting 结束后必须以同一套
   规则重新起表；两处各写一遍必然漂移（间隔、自杀条件、跨行误清的 id 归属）。 */
function startWaitTipRotation(sess, row, label) {
    // 轮换：只换文字，CSS 过渡做淡入淡出；间隔 4s，够读完一条又不显得闪烁。
    /* 【codereview 修复 · 跨行误清】tick 自杀时必须 clearInterval(自己的 id) 再判归属：
       旧写法在闭包里读 sess.thinkingTimerId —— 若本行已被 purge、而新一行已建好自己的
       定时器，旧 tick（clearInterval 排在队列里尚未执行/已到期的边界）会把【新行的表】清掉，
       新行从此不再轮换。行引用同理：以闭包捕获的 row 为准，不读 sess.thinkingEl。
       .wait-polling（读取后台输出等待态）同样自杀：该态由 setWaitTipPolling 显式停表并接管文案。 */
    var myTimerId = setInterval(function() {
        if (!row.parentNode || row.classList.contains('wait-done') || row.classList.contains('wait-polling')) {
            clearInterval(myTimerId);
            if (sess.thinkingTimerId === myTimerId) sess.thinkingTimerId = null;
            return;
        }
        sess._waitTipIdx = pickWaitTipIndex(sess._waitTipIdx);
        sess._lastWaitTipIdx = sess._waitTipIdx;
        label.classList.add('tip-fading');
        setTimeout(function() {
            if (!row.parentNode || !label.parentNode || row.classList.contains('wait-polling')) return;
            label.textContent = waitTipText(sess._waitTipIdx);
            label.setAttribute('data-i18n', 'chat.wait_tip_' + sess._waitTipIdx);
            label.classList.remove('tip-fading');
        }, 220);
    }, 4000);
    sess.thinkingTimerId = myTimerId;
}
/* 等待态时钟：与 app-tool-presentation.js 的图标风格一致（viewBox 16、stroke=currentColor），
   不用 emoji（跨平台字形不一、无法跟 currentColor 变色）。做成函数而非顶层常量：
   attachWaitTipRow 被 vm 契约测试按函数名单独装载，顶层常量会脱离沙箱。 */
function WAIT_CLOCK_SVG() {
    return '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.5V8l2.4 1.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}
/* 等待读取后台任务输出（bg_polling 帧）：用户拍板不是独立面板，而是把现有温馨提示行
   在等待期间切成「正在读取任务输出」（chat.wait_tip_polling），等完复原。
   【2026-12-01 常驻改造后】行整轮可见，不再有 wait-done 态：
   · on=true：挂 .wait-polling（CSS 隐藏圆点、显示时钟）、文案固定、停轮换；
   · on=false：移除 .wait-polling、换一条文案、恢复轮换。
   行已被 purge（sess.thinkingEl 为 null）时 no-op。 */
function setWaitTipPolling(sess, on) {
    if (!sess || !sess.thinkingEl || !sess.thinkingEl.parentNode) return;
    var row = sess.thinkingEl;
    var label = $(row).find('.wait-tip-label')[0];
    if (on) {
        if (sess.thinkingTimerId) { clearInterval(sess.thinkingTimerId); sess.thinkingTimerId = null; }
        /* 淡出回调迟到也不得把轮换文案写回来：tick 与 220ms 回调均检查 .wait-polling */
        if (label) label.classList.remove('tip-fading');
        $(row).removeClass('wait-done').addClass('wait-polling');
        if (label) {
            label.textContent = GourdI18n.t('chat.wait_tip_polling');
            label.setAttribute('data-i18n', 'chat.wait_tip_polling');
        }
        if (sess.sessionId === activeSessionId) scrollToBottom();
        return;
    }
    if (!$(row).hasClass('wait-polling')) return;
    $(row).removeClass('wait-polling');
    if (label) {
        sess._waitTipIdx = pickWaitTipIndex(sess._lastWaitTipIdx);
        sess._lastWaitTipIdx = sess._waitTipIdx;
        label.textContent = waitTipText(sess._waitTipIdx);
        label.setAttribute('data-i18n', 'chat.wait_tip_' + sess._waitTipIdx);
    }
    startWaitTipRotation(sess, row, label);
}
function showThinking(sess) {
    purgeThinking(sess);
    if (!sess || sess._replaying) return;
    if (typeof isDetachedRenderTarget === 'function' && isDetachedRenderTarget(sess)) return;
    /* 立即建助手气泡：头像 + 名称随发送同帧出现，不再等首字。
       既有指针存活（rerun/continue 等保留气泡的场景）则原地接管，不重复建行——
       assistantRowShouldShowHead 对同轮续段自动省身份头，口径与流式帧一致。
       【2026-11-28 用户报障「产物卡片一直展示在底部，不在当轮对话下面」】
       发送即建行时【新 run 还没有任何帧】，sess.currentRunId 仍是【上一轮】的 runId
       （sendMessage / resetStreamState 都不清它）。ensureAssistantBubble 读它给行盖
       data-run-id —— 本轮的助手行就顶着上一轮的 run-id。首帧到达后 onWebChunk 才把
       currentRunId 换成新值，但行上属性【不会】跟着改。于是 app-file-changes.js 的
       runBubbleOf 按 `.msg-row.assistant[data-run-id="新run"]` 反查恒为空 → 快路径
       currentBubbleEl 也因 run-id 不等而落空 → bubble=null → 宿主被 append 到消息
       容器【根】而非本轮气泡：卡片浮在整个消息流底部，与「头像 + 已完成」那一气泡
       分家（截图形态）。改造前气泡由首帧建，currentRunId 天然已是新值，从未暴露。
       修法：建行期间暂置空 currentRunId（行不带陈旧 run-id）；首帧到达时
       app-streaming.js 的 noteRowRunId 给【当前指针所在行】补写新 run-id。 */
    var prevRunId = sess.currentRunId;
    sess.currentRunId = null;
    var bubbleEl;
    try { bubbleEl = ensureAssistantBubble(sess); }
    finally { sess.currentRunId = prevRunId; }
    if (!bubbleEl || !bubbleEl.parentNode) return;
    attachWaitTipRow(sess, bubbleEl.parentNode);
}
/* 【2026-12-01 用户拍板 · 常驻】首帧到达【不再隐藏】提示行：它整轮常驻在本轮气泡底部
   （WorkBuddy 式「等待模型响应 / 正在处理…」），文案由轮换定时器每 4s 更换、bg_polling
   等待期切成「正在读取任务输出」，直到收尾 purgeThinking 整行移除。
   保留本函数名与调用点（onWebChunk 入口 / 各收尾函数 / 契约锁都在调），语义收敛为：
   兼容清理——摘掉历史可能残留的 .wait-done（旧版本/回放写脏的行），其余 no-op；
   定时器归属不属本行时才清（重入安全）。
   TODO(收口后): 改名为 normalizeWaitRow 之类并同步 20+ 调用点与契约锁，避免新人按字面理解成「移除」。 */
function removeThinking(sess) {
    if (sess.thinkingEl && sess.thinkingEl.parentNode) $(sess.thinkingEl).removeClass('wait-done');
    sess.thinkingStartTime = null;
}
/* 整行移除 + 停表：resetStreamState / finishStream / 回放收尾等重置路径专用。 */
function purgeThinking(sess) {
    if (sess.thinkingTimerId) { clearInterval(sess.thinkingTimerId); sess.thinkingTimerId = null; }
    sess.thinkingStartTime = null;
    if (sess.thinkingEl) { $(sess.thinkingEl).remove(); sess.thinkingEl = null; }
}

// 气泡内的间隙等待指示器（「圆点 + 相位文案 + Ns」）——2026-11 用户拍板整体退役：
// 「底部的那个思考中不要再展示了，整个页面总是一跳一跳的」。即便有 visibility:hidden
// 占位，行本身仍常驻占高、且 showInlineThinking 每次都触发 scrollToBottom，
// 帧间隙反复显隐/置底正是跳动的另一半来源。showInlineThinking 已改为 no-op。
// 【code review 修复 2026-11-24】ensureInlineThinking 原本还留着「创建隐藏占位行」
// 的函数体且被 ensureAssistantBubble 流式分支调用——hidden-reserve 是
// visibility:hidden（仍占高 ~35px），收尾 purge 整行移除时气泡塌陷，跳动复发。
// 现函数体一并退役为 no-op：不建任何 DOM，历史残留由 remove/purge 统一清理。
function ensureInlineThinking(sess) {
    return null;
}
// no-op（2026-11 用户拍板：底部「思考中」指示器退役，见 ensureInlineThinking 注释）。
// 调用方 showPhaseIndicator 保留原相位判定逻辑，便于未来按需恢复；此处只清残留。
function showInlineThinking(sess, phase) {
    removeInlineThinking(sess);
}
function removeInlineThinking(sess) {
    stopThinkingTimer(sess, 'inlineThinkingTimerId', 'inlineThinkingStartTime');
    if (sess.inlineThinkingEl) { $(sess.inlineThinkingEl).addClass('hidden-reserve'); }
}
function purgeInlineThinking(sess) {
    stopThinkingTimer(sess, 'inlineThinkingTimerId', 'inlineThinkingStartTime');
    if (sess.inlineThinkingEl) { $(sess.inlineThinkingEl).remove(); sess.inlineThinkingEl = null; }
}



/* ===== HITL ===== */
/* actionId：触发审批的那次调用标识（由后端 hitl 帧透传，同源于 action_draft）。
   仅用于精确接管骨架卡，不登记到 sess.toolCardsById —— 审批通过后会重新走 Reason，
   届时 action_start 携带的是【新的】actionId 并由 sess.approvedToolCard 分支接管同一张卡
   （见 appendActionStartChunk），此处若按旧 id 登记只会留下一条永不被消费的悬挂引用。 */
/* 审批卡待定态的警示图标：appendHitlCard 初始渲染与 restoreHitlCardPending 失败恢复共用。 */
var HITL_WARN_SVG = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="6" x2="12" y2="14"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>';

function appendHitlCard(sess, toolName, command, actionId) {
    ensureAssistantBubble(sess);
    var presentation = resolveToolPresentation(toolName, null);
    toolName = presentation.bareToolName;

    // 采用 tool-card 视觉体系：审批通过后原地复用为工具结果卡片
    var argsHtml = command ? '<span class="tool-args">' + escapeHtml(command) + '</span>' : '';
    // 优先接管骨架卡（action_draft 已建、尚未收到 action_start）。不接管则同一工具会出现两张卡，
    // 其中骨架卡永久 loading（它等不到 action_start：批准后的 action_start 会被审批卡复用分支接走）。
    var card = takeoverArgsStreamingCard(sess, toolName, actionId);
    if (card) {
        $(card).addClass('hitl-pending expanded');
        /* 【HITL 接管吞卡修复】骨架卡已入批（data-turn-batch=1）：转交互态必须
           立即摘成员标记 + 折叠类 + 窗绘制，否则批次收口把待审批卡 display:none，
           批准/拒绝按钮消失、任务表面卡死。noteInteractiveInsert 里还有一道
           detachInteractiveMember 双保险，这里先摘保证收口前几何已正确。 */
        if (window.GourdTurnDisplay && window.GourdTurnDisplay.detachInteractiveMember) {
            window.GourdTurnDisplay.detachInteractiveMember(card);
        }
    } else {
        card = $('<div>').addClass('tool-card hitl-pending expanded')[0];
        // 存储当前 runId，用于后续删除同一运行的消息
        if (sess.currentRunId) {
            card.setAttribute('data-run-id', sess.currentRunId);
        }
    }
    card.setAttribute('data-tool-name', toolName);
    // 供提交失败恢复使用（restoreHitlCardPending 从属性重建上下文；不改 handleHitlResponse
    // 签名传卡引用——契约测试锁定了该函数与 appendHitlCard 内调用点的字面形态）
    card.setAttribute('data-hitl-action-id', actionId || '');
    card.innerHTML = '<div class="tool-card-header">'
        + '<span class="tool-name">' + GourdI18n.t('chat.need_auth') + escapeHtml(presentation.displayName || 'unknown') + '</span>'
        + argsHtml
        + '<span class="tool-status-icon warn">' + HITL_WARN_SVG + '</span>'
        + '</div>'
        // 命令包进 .hitl-command 代码块（与旧 .hitl-card 命令块同族）：外层卡体保持
        // padding:0 全宽契约，代码块的底色/内距/限高由内层承担（2026-11 授权卡重设计）
        + '<div class="tool-card-body">' + (command ? '<div class="hitl-command">' + escapeHtml(command) + '</div>' : GourdI18n.t('chat.waiting_auth')) + '</div>'
        + '<div class="hitl-card-actions">'
        + '<button class="hitl-btn hitl-btn-approve" data-i18n="chat.approve">' + GourdI18n.t('chat.approve') + '</button>'
        + '<button class="hitl-btn hitl-btn-reject" data-i18n="chat.reject">' + GourdI18n.t('chat.reject') + '</button>'
        + '</div>';
    (function() {
        var hn = $(card).find('.tool-name')[0];
        if (hn) { hn.setAttribute('data-i18n-hitl', 'need_auth'); hn.setAttribute('data-i18n-hitl-tool', toolName || 'unknown'); }
    })();

    bindToolCardToggle(card);

    // 接管骨架卡时节点已在消息流中（可能在智能体卡内），重插会把它搬到主对话底部
    if (!card.parentNode) insertBeforeActions(sess, card);
    /* 【交互卡边界接线】审批卡是等用户拍板的交互边界：收口当前运行批次、自身永不进
       批次成员（否则收口时审批按钮随成员隐藏 = 用户报「展示 HITL 页面就错乱」）。
       接管分支不走 insertBeforeActions 漏斗，必须在此补一次边界判定。 */
    noteInteractiveInsert(sess, card);
    /* 加回 .hitl-pending = 卡内穿透例外重新成立。接管的骨架卡可能位于【已折叠】的智能体
       卡内，不重算则审批按钮仍被 display:none 藏住（与 restoreHitlCardPending 同一机理）。
       helper 自带保守门禁：只对已折叠气泡生效，普通新建卡场景是空操作。 */
    refreshHitlFoldBoundary(card);

    var approveBtn = $(card).find('.hitl-btn-approve')[0];
    var rejectBtn = $(card).find('.hitl-btn-reject')[0];

    $(approveBtn).on('click', function() {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        // 转为"执行中"，标记后续 action 结果复用此卡片
        var icon = $(card).find('.tool-status-icon')[0];
        if (icon) { icon.className = 'tool-status-icon loading'; icon.innerHTML = ''; }
        $(card).find('.hitl-card-actions').remove();
        $(card).removeClass('hitl-pending');
        refreshHitlFoldBoundary(card);   // 卡内穿透例外失效 → 所在轮重算折叠
        sess.approvedToolCard = card;
        sess.pendingHitlCard = card;   // 供提交失败回退恢复（见 restoreHitlCardPending）
        handleHitlResponse(sess, 'approve', actionId);
    });

    $(rejectBtn).on('click', function() {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        var icon = $(card).find('.tool-status-icon')[0];
        if (icon) { icon.className = 'tool-status-icon reject'; icon.innerHTML = ''; }
        $(card).find('.tool-name').text(GourdI18n.t('chat.rejected') + (presentation.displayName || 'unknown'));
        (function() { var hn = $(card).find('.tool-name')[0]; if (hn) { hn.setAttribute('data-i18n-hitl', 'rejected'); hn.setAttribute('data-i18n-hitl-tool', toolName || 'unknown'); } })();
        $(card).find('.hitl-card-actions').remove();
        $(card).removeClass('hitl-pending expanded');
        refreshHitlFoldBoundary(card);   // 同批准分支：例外失效即重算折叠
        sess.approvedToolCard = null;
        sess.pendingHitlCard = card;   // 供提交失败回退恢复（见 restoreHitlCardPending）
        handleHitlResponse(sess, 'reject', actionId);
    });

    if (sess.sessionId === activeSessionId) scrollToBottom();
}

/* actionId：本张审批卡所对应的那一次工具调用标识（appendHitlCard 渲染时已持有）。
   必须随决策一起提交：后端只按 sessionId 取「当前待处理任务」，旧页面/旧卡的迟到点击
   会被应用到【另一次】调用上。工具审批一旦误批准不可逆（rm -rf 之类），故后端对本路径的
   校验比问答更严：带了 actionId 就必须与挂起任务完全一致，不一致直接拒绝（HTTP 409）。 */
function handleHitlResponse(sess, action, actionId) {
    if (sess.eventSource) { sess.eventSource.close(); sess.eventSource = null; }
    resetStreamState(sess);

    sess.isStreaming = true;
    if (sess.sessionId === activeSessionId) {
        isStreaming = true;
        setBtnStopMode();
    }
    showThinking(sess);

    // 通过统一提交入口发送 HITL 决策，结果通过 WebSocket 推送。
    // 不带 input 键：后端靠它的存在性区分「新一轮」与「续轮」。
    var fields = { hitlAction: action };
    // 空值不入表：后端据「是否携带 actionId」区分【严格校验】与【旧前端降级】两种模式，
    // 补空串会让旧快照恢复而来的无 id 审批任务也走进严格分支，永远批不动。
    if (actionId) fields.actionId = actionId;
    postChatInput(sess, fields, null, {
        onFail: function(err) {
            console.error('HITL error:', err);
            // 通过回调占位调用 finishStream（由 app-streaming.js 注册）
            if (onFinishStream) onFinishStream(sess);
            // 失败回退：恢复待审批态允许重试（409 迟到点击被拒/网络错误同走此路）。
            // 按钮已随提交移除、状态已转终态，不恢复即交互死胡同——挂起任务永远无人应答。
            // 与问答卡路径的「失败回退」（state.submitted = false + syncQuestionCard）同构。
            restoreHitlCardPending(sess, sess.pendingHitlCard);
        }
    });
}

/* HITL 提交失败后把卡片恢复为待审批态：上下文（工具名/actionId）从卡片属性重建，
   按钮绑定与 appendHitlCard 的初始绑定镜像（两处如改一处必须同步另一处）。 */
function restoreHitlCardPending(sess, card) {
    if (!card || !card.parentNode) return;

    var toolName = card.getAttribute('data-tool-name') || 'unknown';
    var actionId = card.getAttribute('data-hitl-action-id') || null;
    var presentation = resolveToolPresentation(toolName, null);

    var icon = $(card).find('.tool-status-icon')[0];
    if (icon) { icon.className = 'tool-status-icon warn'; icon.innerHTML = HITL_WARN_SVG; }
    var hn = $(card).find('.tool-name')[0];
    if (hn) {
        hn.setAttribute('data-i18n-hitl', 'need_auth');
        hn.setAttribute('data-i18n-hitl-tool', toolName);
        $(hn).text(GourdI18n.t('chat.need_auth') + (presentation.displayName || 'unknown'));
    }
    if (!$(card).find('.hitl-card-actions').length) {
        $(card).append('<div class="hitl-card-actions">'
            + '<button class="hitl-btn hitl-btn-approve" data-i18n="chat.approve">' + GourdI18n.t('chat.approve') + '</button>'
            + '<button class="hitl-btn hitl-btn-reject" data-i18n="chat.reject">' + GourdI18n.t('chat.reject') + '</button>'
            + '</div>');
    }
    $(card).addClass('hitl-pending');
    /* 恢复待审批态同样要摘批次成员标记（卡可能仍是旧批成员，下次收口会被吞） */
    if (window.GourdTurnDisplay && window.GourdTurnDisplay.detachInteractiveMember) {
        window.GourdTurnDisplay.detachInteractiveMember(card);
    }
    refreshHitlFoldBoundary(card);   // 例外重新成立：若之前已折，必须重算才能露出审批按钮
    if (sess.approvedToolCard === card) sess.approvedToolCard = null;
    if (sess.pendingHitlCard === card) sess.pendingHitlCard = null;

    var approveBtn = $(card).find('.hitl-btn-approve')[0];
    var rejectBtn = $(card).find('.hitl-btn-reject')[0];

    $(approveBtn).off('click').on('click', function() {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        // 转为"执行中"，标记后续 action 结果复用此卡片
        var ic = $(card).find('.tool-status-icon')[0];
        if (ic) { ic.className = 'tool-status-icon loading'; ic.innerHTML = ''; }
        $(card).find('.hitl-card-actions').remove();
        $(card).removeClass('hitl-pending');
        refreshHitlFoldBoundary(card);   // 镜像侧同样接线（见上方「两处如改一处必须同步」）
        sess.approvedToolCard = card;
        sess.pendingHitlCard = card;
        handleHitlResponse(sess, 'approve', actionId);
    });

    $(rejectBtn).off('click').on('click', function() {
        approveBtn.disabled = true;
        rejectBtn.disabled = true;
        var ic = $(card).find('.tool-status-icon')[0];
        if (ic) { ic.className = 'tool-status-icon reject'; ic.innerHTML = ''; }
        $(card).find('.tool-name').text(GourdI18n.t('chat.rejected') + (presentation.displayName || 'unknown'));
        (function() { var h = $(card).find('.tool-name')[0]; if (h) { h.setAttribute('data-i18n-hitl', 'rejected'); h.setAttribute('data-i18n-hitl-tool', toolName); } })();
        $(card).find('.hitl-card-actions').remove();
        $(card).removeClass('hitl-pending expanded');
        refreshHitlFoldBoundary(card);   // 镜像侧同样接线（见上方「两处如改一处必须同步」）
        sess.approvedToolCard = null;
        sess.pendingHitlCard = card;
        handleHitlResponse(sess, 'reject', actionId);
    });
}

/* 把待审批卡改为终态（后端已解除挂起，卡不再可点）。
   三个调用方：① hitl_released 帧（实时广播 + 回放重放同一条入口）；
   ② app-access-mode.js 切到完全访问且持久化确认 200 后的兜底（帧丢失时仍能收卡）；
   ③ 2026-11 手机审批——内核 handle_hitl_action 现在也广播 hitl_released（带
      args.approved），此前只有本机点击才收卡：手机批准后桌面卡永远停在待审批，
      按钮还能点、点了 409。decision：'approve' / 'reject' / null（=放行，旧语义）。
   reject 与本机点击拒绝同形态（「已拒绝：工具名」+ 红点）。
   approve（他机批准）与本机点击批准同形态：转「执行中」loading + 登记为
   sess.approvedToolCard，让随后到达的 action_start 接管【同一张卡】回填真实输出
   （appendActionStartChunk 的 reuseApprovedCard 分支）。此前直接置「已放行」+ 绿点
   终态，但续跑的 action_start/action_end 不认识这张卡，会另开一张带输出的工具卡——
   同一条命令在桌面上出现两行（codereview 2026-11-27）。
   null（切完全访问 / 旧内核无 approved 字段）保留「已放行」终态：那条路内核同样
   走 auto_approve_and_resume 续跑，但语义是「以后都不问」而非「批准这一条」，
   用户看到的是切换结果而不是命令结果，维持旧口径。 */
function releaseHitlCards(sess, actionId, decision) {
    var rejected = decision === 'reject';
    var approved = decision === 'approve';
    var root = null;
    if (sess) {
        root = (typeof renderRoot === 'function') ? renderRoot(sess) : sess.container;
    }
    if (!root) root = document;
    /* 收集本轮真正被解除的卡：折叠重算必须放在 .each 遍历【之后】统一做。
       compactBubble 会重排气泡子节点，在遍历中途重排虽然集合已物化、迭代仍安全，
       但会把「正在改类名的卡」与「正在被搬动的节点」交织在一起，没有必要承担这种风险。 */
    var releasedCards = [];
    var adoptedApprovedCard = null;
    $(root).find('.hitl-pending').each(function () {
        var $card = $(this);
        // 带 id 且对不上：不是本次被解除的那张，不动
        var cardId = $card.attr('data-hitl-action-id');
        if (actionId && cardId && cardId !== actionId) return;
        $card.find('.hitl-card-actions').remove();
        $card.removeClass('hitl-pending expanded');
        releasedCards.push(this);
        // 状态点用仓库既有的 .done / .reject：app.css 只有 loading/done/warn/reject 四条规则
        var $icon = $card.find('.tool-status-icon');
        var $name = $card.find('.tool-name');
        var remoteTool = $card.attr('data-tool-name') || 'unknown';
        var remotePresentation = resolveToolPresentation(remoteTool, null);
        if (approved) {
            // 与本机点击批准同形态：执行中，等 action_start 接管回填
            if ($icon.length) { $icon.removeClass('warn reject').addClass('loading').empty(); }
            $name.removeAttr('data-i18n-hitl').removeAttr('data-i18n-hitl-tool');
            if (sess && !adoptedApprovedCard) adoptedApprovedCard = this;
        } else {
            if ($icon.length) { $icon.removeClass('warn loading').addClass(rejected ? 'reject' : 'done').empty(); }
            if ($name.length) {
                $name.text(rejected
                    ? GourdI18n.t('chat.rejected') + (remotePresentation.displayName || 'unknown')
                    : GourdI18n.t('app.access_released'));
                // 摘掉重译锚：relocalizeDynamicLabels 按 [data-i18n-hitl] 全文档重译，
                // 不摘则切语言后这张「已放行」卡会被翻回「需要授权：xxx」。
                // 拒绝态保留拒绝锚（与本机点击拒绝同口径，切语言可重译）。
                if (rejected) {
                    $name.attr('data-i18n-hitl', 'rejected').attr('data-i18n-hitl-tool', remoteTool);
                } else {
                    $name.removeAttr('data-i18n-hitl').removeAttr('data-i18n-hitl-tool');
                }
            }
        }
        // 卡已不对应任何可提交任务，摘掉标识避免误导按属性重建上下文的逻辑
        // （approve 态同样摘：本机点击路径摘 .hitl-pending 后也不再靠此 id 配对，
        //   action_start 接管靠的是 approvedToolCard 引用 / data-action-id。）
        $card.removeAttr('data-hitl-action-id');
    });
    /* 卡内穿透例外随 .hitl-pending 摘除而失效 → 所在轮重算折叠，
       否则宿主智能体卡永久常驻（codereview 修复，refreshHitlFoldBoundary 注释有取证）。 */
    for (var ri = 0; ri < releasedCards.length; ri++) refreshHitlFoldBoundary(releasedCards[ri]);
    /* 他机批准：把最后一张被批准的卡交给 action_start 接管（一次释放通常只有一张；
       多张并存时取最后一张，与本机点击「一卡一批准」语义一致）。 */
    if (approved && sess && adoptedApprovedCard) sess.approvedToolCard = adoptedApprovedCard;
}
window.releaseHitlCards = releaseHitlCards;

/* ===== 结构化问答卡（ask_user） =====
   与 HITL 审批卡（消息流内、审批即放行）不同：问答卡是一张悬浮于输入框上方的交互卡片，
   承载「一至多道带选项的提问」。用户逐题作答/补充/跳过后一次性提交，或点 X 跳过剩余直接提交
   （防任务卡死）。状态挂在会话（sess._questionState），卡片只渲染当前活动会话的那一份：
   切走即隐藏，切回时由 loadMessages→replaySession 对 question / question_answered 帧的顺序
   重放自然重建（历史中问后有答则重建后随即隐藏）。
   帧契约（冻结）：question {actionId, toolName:"ask_user", args:{questions:[{header, detail?, options?:[{label, recommended?}], multiSelect?}]}}；
   question_answered {args:{answers:[...]}}，收到即隐藏。
   提交：POST /web/chat/input（SSE_ENDPOINT），FormData questionAnswer=JSON.stringify({answers:[{index,text,skipped,custom,texts?}]})
   + sessionId；本地流式态处理与 handleHitlResponse 同构（进入流式态→POST→失败回退）。 */

/* ---- 问答卡状态机（纯函数；行为测试整段提取执行，区块内不得引用 DOM/全局） ---- */

/* 选项呈现整形阈值与词表。

   取证（146 个会话 / 66 张卡 / 142 题 / 419 个选项）：label 中位 40 字、p90 111、最长 321，
   379/419（90%）是「标题：解释」整段塞一起的形态，另有 80 个 label 自带「推荐」字样而
   recommended 又同时为真；detail 中位 115 字、p90 280、最长 794。原样渲染就是一屏长段落，
   用户「选个选项得看半天」，推荐标记还会重复出现两次。

   整形只作用于展示：出站答案与选中判定一律用【原始 label】（见 applyQuestionOptionAnswer
   写入的 selectedLabel），故答案协议、后端 formatAnswerText 与既有契约测试全部不受影响。 */
/* 标题长度区间（码点）。下限取 2 而不是 4：取证里「方案A——…」「A｜…」是高频形态，
   「方案A」只有 3 字却是有意义的标题，下限过大会把它们整段不拆地渲染成长行。
   单字标题仍不合格（劈出「A」等于没有标题），序号徽章已经承担编号职责。 */
var QUESTION_LABEL_TITLE_MIN = 2;
var QUESTION_LABEL_TITLE_MAX = 24;
/* 候选分隔符：冒号、竖线、破折号、" - "。逗号/分号刻意不入表——它们常出现在标题内部
   （如「方案一 · 止血（最小改动，约 2 个文件）」），按逗号劈会把标题切碎。 */
var QUESTION_LABEL_SEPARATORS = ['：', ':', '｜', '|', '——', '—', ' - '];
/* 标题里自带的推荐字样：只认「推荐/推薦/recommended/rec」，不认「建议」——
   后者常是正文语义（如「采纳建议」），剥掉会改变含义。仅在 recommended 为真时才剥。 */
var QUESTION_RECO_LEAD_RE = /^[\s|｜·•\-\u2014\u2013]*[(\[【（]?\s*(?:推荐|推薦|recommended|rec(?![a-z]))\s*[)\]】）]?[\s:：|｜·•\-\u2014\u2013]*/i;
var QUESTION_RECO_TAIL_RE = /[\s,，、|｜·•\-\u2014\u2013]*[(\[【（]?\s*(?:推荐|推薦|recommended|rec(?![a-z]))\s*[)\]】）]?[\s.。!！?？]*$/i;
/* detail 折叠阈值：超过任一即默认收起（取证 p50=115，阈值取 120 让约半数长说明收起）。 */
var QUESTION_DETAIL_COLLAPSE_CHARS = 120;
var QUESTION_DETAIL_COLLAPSE_LINES = 3;

/* 字数按码点计（CJK 一字一计），与 String.length 在代理对上不同；仅用于阈值判定。 */
function questionTextLen(text) {
    var s = (text == null) ? '' : String(text);
    return (typeof Array.from === 'function') ? Array.from(s).length : s.length;
}

/* 把「标题：解释」形态的长 label 拆成短标题 + 说明。
   取【最靠前的、能让标题落在 4~24 字区间】的分隔点：最靠前保证标题尽量短（可扫读），
   区间下限避免劈出「A」这种无意义标题，上限避免把长句从中间截断。
   找不到合格分隔点时整段作标题——短 label 本就不需要拆。 */
function splitQuestionLabel(label) {
    var text = (label == null) ? '' : String(label);
    var bestAt = -1;
    var bestSep = '';
    for (var i = 0; i < QUESTION_LABEL_SEPARATORS.length; i++) {
        var sep = QUESTION_LABEL_SEPARATORS[i];
        var at = text.indexOf(sep);
        if (at <= 0) continue;
        var headLen = questionTextLen(text.slice(0, at));
        if (headLen < QUESTION_LABEL_TITLE_MIN || headLen > QUESTION_LABEL_TITLE_MAX) continue;
        if (bestAt < 0 || at < bestAt) { bestAt = at; bestSep = sep; }
    }
    if (bestAt < 0) return { title: text, desc: '' };
    // 说明开头若紧跟破折号/空白（「标题：—— 说明」形态），一并吃掉
    var desc = text.slice(bestAt + bestSep.length).replace(/^[\s\-\u2014\u2013]+/, '');
    return { title: text.slice(0, bestAt), desc: desc };
}

/* 剥掉标题里自带的推荐字样（配合 recommended 胶囊去重）。
   剥完为空则回退原标题（整段只有「推荐」二字时不能把标题剥没）；
   剥完可能留下悬空分隔符（如「B｜推荐」→「B｜」），末尾统一清理。 */
function stripQuestionRecoWord(title) {
    var raw = (title == null) ? '' : String(title);
    var out = raw.replace(QUESTION_RECO_LEAD_RE, '');
    if (!out.trim()) out = raw;
    out = out.replace(QUESTION_RECO_TAIL_RE, '');
    if (!out.trim()) out = raw;
    out = out.replace(/[\s:：|｜·•\-\u2014\u2013]+$/, '');
    return out.trim() || raw.trim();
}

/* 选项的展示视图：{title, desc, label}。label 始终是原始值（出站与选中判定用它）。
   模型已给 description（或旧字段 detail）时直接采用、绝不改动 label；否则按分隔符兜底拆分，
   保证旧模型/存量会话的长 label 同样能扫读。 */
function questionOptionView(option) {
    var o = option || {};
    var label = (o.label == null) ? '' : String(o.label);
    var rawDesc = (o.description == null) ? o.detail : o.description;
    var desc = (rawDesc == null) ? '' : String(rawDesc).trim();
    var title = label;
    if (!desc) {
        var split = splitQuestionLabel(label);
        title = split.title;
        desc = split.desc;
    }
    if (o.recommended) {
        title = stripQuestionRecoWord(title);
        /* 剥推荐字样可能把标题剥塌（真实形态「B｜推荐：提示词硬规则 + A」→ 拆出「B｜推荐」
           → 剥完只剩「B」），一个字的标题等于没有标题。此时真正的标题在说明的第一句里，
           取过来顶上，剩余说明继续作 desc —— 编号信息不丢（序号徽章 + 出站 label 原文都在）。 */
        if (questionTextLen(title) < QUESTION_LABEL_TITLE_MIN && desc) {
            var lifted = liftFirstSentence(desc);
            if (questionTextLen(lifted.head) >= QUESTION_LABEL_TITLE_MIN) {
                title = lifted.head;
                desc = lifted.rest;
            }
        }
        /* 说明末尾的推荐字样也要剥（真实形态「方案B：补齐信号源，根治（推荐）」拆分后
           desc 仍以「（推荐）」收尾）。推荐已由强调色胶囊统一表达一次，重复出现既冗余
           又让胶囊失去意义。只剥末尾括号形态，不动句中的「推荐」（那可能是正文语义）。 */
        if (desc) {
            var trimmedDesc = desc.replace(/[\s,，、]*[(\[【（]\s*(?:推荐|推薦|recommended|rec(?![a-z]))\s*[)\]】）][\s.。!！?？]*$/i, '');
            if (trimmedDesc.trim()) desc = trimmedDesc.trim();
        }
    }
    return { title: title, desc: desc, label: label };
}

/* 取出第一句作标题，其余作说明。按句末标点切；第一句仍超长时（说明没有句子结构）
   返回空 rest 由调用方按长度复核，绝不硬截断语义。 */
function liftFirstSentence(desc) {
    var text = (desc == null) ? '' : String(desc).trim();
    var m = text.match(/^(.*?[。．.！!？?；;\n])\s*([\s\S]*)$/);
    if (m && m[1]) {
        // 句末标点保留在标题里会显得冗余，去掉后不影响语义
        return { head: m[1].replace(/[。．.！!？?；;\n]+$/, '').trim(), rest: (m[2] || '').trim() };
    }
    return { head: text, rest: '' };
}

/* 题面补充说明是否需要折叠（默认收起 + 「展开」按钮）。空说明不折叠。 */
function questionDetailShouldCollapse(detail) {
    var t = (detail == null) ? '' : String(detail);
    if (!t.trim()) return false;
    if (questionTextLen(t) > QUESTION_DETAIL_COLLAPSE_CHARS) return true;
    return t.split('\n').length > QUESTION_DETAIL_COLLAPSE_LINES;
}

function normalizeQuestionArgs(args) {
    var list = (args && args.questions) || [];
    var out = [];
    for (var i = 0; i < list.length; i++) {
        var q = list[i] || {};
        var opts = [];
        var rawOpts = q.options || [];
        for (var j = 0; j < rawOpts.length; j++) {
            var o = rawOpts[j] || {};
            /* description 为可选新增字段；detail 是模型自发用过的别名（取证：419 个选项里
               7 个传 description、3 个传 detail），一并收下——旧实现只取 label/recommended，
               这些已经带上说明的选项反而被丢掉，等于惩罚了写得最规范的调用。 */
            var rawDesc = (o.description == null) ? o.detail : o.description;
            opts.push({
                label: (o.label == null) ? '' : String(o.label),
                description: (rawDesc == null) ? '' : String(rawDesc).trim(),
                recommended: !!o.recommended
            });
        }
        out.push({
            header: (q.header == null) ? '' : String(q.header),
            detail: (q.detail == null) ? '' : String(q.detail),
            options: opts,
            // multiSelect 为可选新增字段（契约 §5.1，默认 false）：仅当选项可同时成立时
            // 后端 schema 才允许置 true；旧帧不带该字段，!!undefined=false 走原单选路径。
            multiSelect: !!q.multiSelect
        });
    }
    return out;
}

/* detailOpen：按题号记录「补充说明是否展开」（默认收起，长 detail 不该把选项顶到屏外）。
   纯展示态，不入出站 payload；整卡重建时由它还原展开状态，不会因勾选/翻页而丢失。 */
function createQuestionCardState(actionId, questions) {
    return {
        actionId: actionId || '',
        questions: questions || [],
        answers: {},
        drafts: {},
        detailOpen: {},
        current: 0,
        submitted: false,
        collapsed: false
    };
}

function questionAnswerFor(state, index) {
    return (state && state.answers && state.answers[index]) || null;
}

/* 取某题的多选标记：题面可能来自 normalizeQuestionArgs（multiSelect 已整形）或旧快照
   （字段缺失），统一按 !! 收敛成布尔，避免各处重复判空。 */
function questionIsMultiSelect(state, index) {
    var q = (state && state.questions && state.questions[index]) || null;
    return !!(q && q.multiSelect);
}

/* 多选题的已选 label 列表（按点选顺序）。以 selectedLabels 数组为唯一事实源；
   旧状态/单选答案无该字段时回退到 selectedLabel 单值，保证升级前已渲染的卡不丢选中态。 */
function questionSelectedLabels(state, index) {
    var a = questionAnswerFor(state, index);
    if (!a || a.skipped) return [];
    if (Array.isArray(a.selectedLabels)) {
        return a.selectedLabels.filter(function(s) { return s != null && String(s) !== ''; })
            .map(function(s) { return String(s); });
    }
    if (a.selectedLabel) return [String(a.selectedLabel)];
    return [];
}

/* 选项高亮判定：以 selectedLabel(s) 为准（text 可能已拼入补充/多标签连接，不再等于纯标签）。
   多选题查 selectedLabels 数组；旧状态无 selectedLabel 字段时退回 text 比对，
   保证已落盘/已渲染的卡不闪失高亮。 */
function questionOptionSelected(state, index, label) {
    var a = questionAnswerFor(state, index);
    if (!a || a.skipped) return false;
    var want = (label == null) ? '' : String(label);
    if (questionIsMultiSelect(state, index)) {
        return questionSelectedLabels(state, index).indexOf(want) >= 0;
    }
    if (a.selectedLabel != null) return a.selectedLabel === want;
    return !a.custom && a.text === want;
}

/* 出站文本组装：点选选项与额外补充并存时拼成一段。
   单选路径沿用单行「选项（补充：XXX）」形态，与后端 formatAnswerText 既有的
   「（用户自定义回答）」括号风格一致，模型侧读起来是完整一句而非断裂的多行。 */
function composeQuestionAnswerText(selectedLabel, supplement) {
    var sel = (selectedLabel == null) ? '' : String(selectedLabel).trim();
    var sup = (supplement == null) ? '' : String(supplement).trim();
    if (!sel) return sup;
    if (!sup) return sel;
    return sel + '（补充：' + sup + '）';
}

/* 多选题出站组装（契约 §5.1/§5.2）：选中 label 按点选顺序以「、」连接为 text，
   自由输入（supplement 承载）作为【附加项】直接追加进同一串（不再是单选的
   「（补充：…）」注解形态）；texts 数组与 text 逐项对应，供新内核结构化读取，
   旧内核只读 text 仍拿到完整语义。空 label 剔除（退数据不参与组装）。 */
function composeMultiQuestionAnswer(labels, supplement) {
    var texts = [];
    var list = Array.isArray(labels) ? labels : [];
    for (var i = 0; i < list.length; i++) {
        var s = (list[i] == null) ? '' : String(list[i]);
        if (s) texts.push(s);
    }
    var sup = (supplement == null) ? '' : String(supplement).trim();
    if (sup) texts.push(sup);
    return { text: texts.join('、'), texts: texts };
}

function questionIsAllAnswered(state) {
    if (!state || !state.questions || state.questions.length === 0) return false;
    for (var i = 0; i < state.questions.length; i++) {
        if (!state.answers[i]) return false;
    }
    return true;
}

/* 除 index 以外的题是否都已有着落（已答或已跳过）：用于判断「确认当前题之后能否直接提交」。
   单题场景下恒为真——所以单题打完字，按钮显示「发送」而不是无处可去的「下一步」。 */
function questionOthersAllAnswered(state, index) {
    if (!state || !state.questions || state.questions.length === 0) return false;
    for (var i = 0; i < state.questions.length; i++) {
        if (i !== index && !state.answers[i]) return false;
    }
    return true;
}

/* 当前题是否存在「已经打了字、但还没确认成答案」的输入。两个输入面各查一处：
   ① 卡片内补充行的草稿（input 事件实时回写 drafts，Enter 之前不进 answers）；
   ② 底部主输入框的文本（由调用方读出后以 boxText 传入，本区块保持纯函数）。
   与已入库 supplement 完全相同的草稿不算新输入（幂等，与 harvestQuestionInputOnSubmit 同口径）。
   已明确跳过的题一律返回 false：与收割函数「尊重放弃意图」的口径一致，
   不让输入框里的残留文本把一道已跳过的题复活。 */
function questionHasPendingInput(state, boxText) {
    if (!state || !state.questions || state.questions.length === 0) return false;
    var idx = state.current;
    var applied = questionAnswerFor(state, idx);
    if (applied && applied.skipped) return false;
    if (String(boxText == null ? '' : boxText).trim()) return true;
    if (!state.drafts || !Object.prototype.hasOwnProperty.call(state.drafts, idx)) return false;
    var draft = String(state.drafts[idx] == null ? '' : state.drafts[idx]).trim();
    if (!draft) return false;
    var appliedSup = (applied && applied.supplement) ? String(applied.supplement).trim() : '';
    return draft !== appliedSup;
}

/* 底部按钮三态判定：submit = 提交全部；next = 确认本题后翻到下一题；skip = 本题记为跳过后翻页。
   文案与点击行为共用这一个判据，二者永不脱节。

   【为什么不能只看 questionIsAllAnswered】旧实现两态（全答=发送，否则=跳过）漏掉了两种情形：
   ① 用户在输入框打了字但没按 Enter —— 答案还没入库，按钮写着「跳过」，点下去走
      skipQuestionAnswer 把本题标记为 skipped，而收割函数遇到 skipped 会早退，
      那段文字彻底丢失（用户看到的症状就是「填了文本框按钮还是跳过」）；
   ② 当前题已点选选项、只是别的题还没答 —— 按钮同样写「跳过」，但点下去并不会跳过
      已答的题（skipQuestionAnswer 只对无答案的题置 skipped），实际只是翻页，文案骗人。 */
function questionSubmitMode(state, boxText) {
    if (questionIsAllAnswered(state)) return 'submit';
    if (!state || !state.questions || state.questions.length === 0) return 'skip';
    var idx = state.current;
    if (!questionAnswerFor(state, idx) && !questionHasPendingInput(state, boxText)) return 'skip';
    return questionOthersAllAnswered(state, idx) ? 'submit' : 'next';
}

function advanceQuestionCursor(state) {
    if (!state || !state.questions) return;
    if (state.current < state.questions.length - 1) state.current += 1;
}

/* 从 index 之后开始环绕查找第一道【尚无任何状态】的题，找不到返回 -1。
   「下一步」必须用它而不是 advanceQuestionCursor：后者只会 +1 且在末题是空操作，
   若用户先跳到最后一题作答（前面还空着），点「下一步」光标原地不动 = 按钮点了没反应，
   且此时 mode 恒为 next（本题已有答案、别题未答）→ 永远点不动，只能走 X 放弃剩余题。
   环绕查找保证「下一步」始终落到真正待办的那道题上。 */
function nextUnansweredQuestionIndex(state, index) {
    if (!state || !state.questions || state.questions.length === 0) return -1;
    var n = state.questions.length;
    for (var step = 1; step <= n; step++) {
        var i = (index + step) % n;
        if (!state.answers[i]) return i;
    }
    return -1;
}

/* 点选项 = 单选钮语义，可反悔：再点【已选中的那一项】即取消选择（见 unselectQuestionOption）。
   旧实现只有「写入 / 改选」两条出路，点已选项等于把同一份答案原样重写一遍 —— 用户看到的
   就是「选中后取消不了」，只能被迫改选别的选项或提交。
   多选题（q.multiSelect=true，契约 §5.2）改走 toggleQuestionMultiOption 数组累积语义。 */
function applyQuestionOptionAnswer(state, index, label) {
    if (!state) return;
    var sel = (label == null) ? '' : String(label);
    if (questionIsMultiSelect(state, index)) {
        toggleQuestionMultiOption(state, index, sel);
        return;
    }
    // 空 label 的选项规定上不存在（退数据），不参与 toggle，免得误碰「未选定」判定
    if (sel && questionOptionSelected(state, index, sel)) {
        unselectQuestionOption(state, index);
        return;
    }
    // 改选别的选项时保留已写的补充：用户先补一句再换选项，补充不该被顶掉
    var prev = questionAnswerFor(state, index);
    /* 【2026-12-02 用户报障「选项/补充信息丢失」】自定义回答的文本在 text 里、supplement 为空——
       改选时只读 supplement 会把用户先手写的那段话静默顶掉（与多选 toggleQuestionMultiOption
       「首次勾选收编 custom text」同一纪律）。此处一并收编为补充。 */
    var sup = (prev && !prev.skipped)
        ? String(prev.supplement || (prev.custom ? (prev.text || '') : '') || '')
        : '';
    state.answers[index] = {
        index: index,
        text: composeQuestionAnswerText(sel, sup),
        selectedLabel: sel,
        supplement: sup,
        skipped: false,
        custom: false
    };
    advanceQuestionCursor(state);
}

/* 多选题勾选：checkbox 语义，选中集合按点选顺序累积，再点已选项把该项移出（可反悔）。
   【为什么不推进光标】多选是「攒够再走」：每点一下就翻页会逼用户翻回来继续勾，
   与单选题「点完即答完」的语义刻意不同；翻页/提交由底部按钮统一承担。
   【自由输入并存】supplement 原样保留：先补一句再勾选、或先勾选再补一句，两个输入面互不顶掉；
   集合清空时若已有补充则降级为纯自定义答案（与 unselectQuestionOption 同构），否则整条撤回。 */
function toggleQuestionMultiOption(state, index, label) {
    if (!state) return;
    var sel = (label == null) ? '' : String(label);
    if (!sel) return;   // 空 label 退数据不参与勾选
    var prev = questionAnswerFor(state, index);
    /* 自审修复 F4：已跳过的题不被点选静默复活——与 unselectQuestionOption 的
       「X 已经表达过放弃」同一纪律。要改答先点「撤销跳过」（questionSkipToggle），
       而不是点一个选项就把 skipped 标记无提示改写。单选改选路径保留既有可覆盖
       语义（用户明确点另一选项=改答），多选累积语义下误触即复活，故在此设闸。 */
    if (prev && prev.skipped) return;
    /* 自由输入承载位有两处：已勾选时是 supplement；纯自定义答案（尚未勾选）时文本
       在 text 里、supplement 为空——首次勾选必须把它收编为附加项，否则「先打字再勾选项」
       会把用户已写的那段话静默顶掉（与单选「改选保留补充」同一纪律）。 */
    var sup = (prev && !prev.skipped)
        ? String(prev.supplement || (prev.custom ? (prev.text || '') : '') || '')
        : '';
    var labels = questionSelectedLabels(state, index);
    var at = labels.indexOf(sel);
    if (at >= 0) labels.splice(at, 1); else labels.push(sel);
    if (labels.length === 0) {
        if (!sup) {
            // 最后一项也取消且无自由输入：回到未作答态（skipped 的题上面读不到 labels，不会走到这）
            if (prev && !prev.skipped) delete state.answers[index];
            return;
        }
        state.answers[index] = {
            index: index, text: sup, selectedLabel: '', selectedLabels: [],
            texts: [sup], supplement: '', skipped: false, custom: true
        };
        return;
    }
    var composed = composeMultiQuestionAnswer(labels, sup);
    state.answers[index] = {
        index: index,
        text: composed.text,
        // selectedLabel 恒置空串：多选高亮只认 selectedLabels 数组，旧字段不参与判定
        selectedLabel: '',
        selectedLabels: labels,
        texts: composed.texts,
        supplement: sup,
        skipped: false,
        custom: false
    };
}

/* 取消本题的选项选择：这是「已点选项」唯一的撤回出口。
   【为什么不推进光标】取消表达的是「这题我反悔了、还没定」，与「答完了往前翻」相反；
   推进会让用户一点取消就被弹到下一题，回到本题还得手动翻页。
   【为什么保留补充】用户可能先写了「但先别动数据库」再决定不选任何一项：那段文字本身就是
   一个完整的自定义回答，撤选项不该顺手把字丢掉 → 降级为 custom 答案（与
   applyQuestionCustomAnswer 产出的形状一致：text 存正文、supplement 置空）。
   【已跳过的题】不动它的 skipped 标记：X 已经表达过放弃，此处不该把它复活成待答态。 */
function unselectQuestionOption(state, index) {
    if (!state) return;
    var prev = questionAnswerFor(state, index);
    if (!prev || prev.skipped) return;
    var sup = (prev.supplement == null) ? '' : String(prev.supplement);
    if (!sup) {
        // 纯选项答案：整条撤回，回到未作答态
        delete state.answers[index];
        return;
    }
    state.answers[index] = {
        index: index, text: sup, selectedLabel: '', supplement: '', skipped: false, custom: true
    };
}

/* 追加/更新补充说明：只写 supplement，绝不触碰已点选的选项。
   也不推进光标——补充是对当前题的注解，不是「这题答完了」的信号，
   推进会让用户补一句话就被翻到下一题。
   它同时是「清空本行」的实现入口（卡片内清空按钮与空输入按 Enter 都传空串）：
   已选选项时降级为「只选选项」，无选项时本题直接回到未作答态（允许反悔）。 */
function applyQuestionSupplement(state, index, text) {
    if (!state) return;
    var sup = (text == null) ? '' : String(text).trim();
    var prev = questionAnswerFor(state, index);
    /* 多选题：自由输入是【附加项】而非注解——与选中 label 一起拼进 text/texts
       （契约 §5.2「自由输入作为附加项追加」），清空输入即从附加项中移除。 */
    if (questionIsMultiSelect(state, index)) {
        state.drafts[index] = sup;
        var mLabels = questionSelectedLabels(state, index);
        if (!sup && mLabels.length === 0) {
            if (prev && !prev.skipped) delete state.answers[index];
            return;
        }
        if (mLabels.length === 0) {
            state.answers[index] = {
                index: index, text: sup, selectedLabel: '', selectedLabels: [],
                texts: [sup], supplement: '', skipped: false, custom: true
            };
            return;
        }
        var mComposed = composeMultiQuestionAnswer(mLabels, sup);
        state.answers[index] = {
            index: index,
            text: mComposed.text,
            selectedLabel: '',
            selectedLabels: mLabels,
            texts: mComposed.texts,
            supplement: sup,
            skipped: false,
            custom: false
        };
        return;
    }
    var sel = (prev && prev.selectedLabel) ? String(prev.selectedLabel) : '';
    state.drafts[index] = sup;
    if (!sup && !sel) {
        // 既没选项也没补充：撤掉这道题的答案，回到未作答态（允许用户反悔清空）
        delete state.answers[index];
        return;
    }
    state.answers[index] = {
        index: index,
        text: composeQuestionAnswerText(sel, sup),
        selectedLabel: sel,
        supplement: sup,
        skipped: false,
        // 没点任何选项、纯手写 = 用户自定义回答；已点选项则 custom 保持 false
        custom: !sel && !!sup
    };
}

/* 手写文本统一入口（卡片内补充行 Enter 与底部主输入框共用）：
   当前题已点选选项 → 作为补充追加，选项保留（这是本次修复的核心：
   旧实现无条件整条覆盖 answers[index]，用户选完选项再补一句，选项会被静默顶掉，
   后端只看到 custom=true 的补充文本，模型完全不知道用户选过什么）；
   当前题未点选 → 作为自定义答案替代（原语义不变）。 */
function applyQuestionCustomAnswer(state, index, text) {
    if (!state) return;
    var prev = questionAnswerFor(state, index);
    // 多选题已勾选任一选项时同样转「附加项追加」：勾了 A、B 再补一句，勾选集合不得被顶掉
    var hasMultiSel = questionIsMultiSelect(state, index) && questionSelectedLabels(state, index).length > 0;
    if (prev && !prev.skipped && (prev.selectedLabel || hasMultiSel)) {
        applyQuestionSupplement(state, index, text);
        return;
    }
    var val = (text == null) ? '' : String(text);
    state.answers[index] = {
        index: index, text: val, selectedLabel: '', supplement: '', skipped: false, custom: true
    };
    // 多选题的纯自定义回答也是单元素 texts（附加项语义：无勾选时它就是唯一项）
    if (questionIsMultiSelect(state, index) && val) state.answers[index].texts = [val];
    state.drafts[index] = val;
    // 自审修复 F5：多选题不推进光标——与 toggleQuestionMultiOption「攒够再走」同语义。
    // 先打字后勾选的用户若被 Enter 翻页，还得翻回来继续勾；翻页/提交由底部按钮统一承担。
    if (!questionIsMultiSelect(state, index)) advanceQuestionCursor(state);
}

function skipQuestionAnswer(state) {
    if (!state || !state.questions || state.questions.length === 0) return;
    var i = state.current;
    // 已有状态（已答/已跳过）的题只推进，不覆盖
    if (!state.answers[i]) state.answers[i] = skippedAnswer(i);
    advanceQuestionCursor(state);
}

function skippedAnswer(index) {
    return { index: index, text: '', selectedLabel: '', supplement: '', skipped: true, custom: false };
}

function fillUnansweredAsSkipped(state) {
    if (!state || !state.questions) return;
    for (var i = 0; i < state.questions.length; i++) {
        if (!state.answers[i]) state.answers[i] = skippedAnswer(i);
    }
}

/* 出站 payload 保持冻结四键 {index,text,skipped,custom}；多选题按契约 §5.1 追加
   可选 texts:[label,...]（选中 label 依点选顺序 + 自由输入附加项），旧内核只读 text 仍可用。
   selectedLabel(s) / supplement 只是本地渲染与「不覆盖」判定用的语义位，绝不入表。 */
function buildQuestionAnswersPayload(state) {
    var out = [];
    var n = (state && state.questions) ? state.questions.length : 0;
    for (var i = 0; i < n; i++) {
        var a = (state && state.answers && state.answers[i]) || null;
        if (!a) a = skippedAnswer(i);
        var item = {
            index: i,
            text: (a.text == null) ? '' : String(a.text),
            skipped: !!a.skipped,
            custom: !!a.custom
        };
        /* texts 仅在多选题且确有内容时入表（跳过的多选不带；单选题协议零改动）。
           本地语义位缺失的旧状态回退按「、」拆 text——与新组装口径互逆。 */
        if (!item.skipped && questionIsMultiSelect(state, i) && item.text) {
            item.texts = Array.isArray(a.texts)
                ? a.texts.map(function(s) { return (s == null) ? '' : String(s); })
                : item.text.split('、');
        }
        out.push(item);
    }
    return { answers: out };
}

/* 把一条答案整形为「内容区问答记录」的展示视图（纯函数）。
   答案 text 可能是：① 点选选项 → 原始 label（可能拼了「（补充：…）」）；② 自定义 → 用户手写文本。
   记录要可读，故对 ① 反查选项、用 questionOptionView 的短标题+说明呈现，并把补充单独拎出来；
   ② 原样呈现。反查不到（旧数据/文本被改）时退回原文，绝不丢信息。 */
function formatQuestionAnswerForRecord(question, answerItem) {
    var a = answerItem || {};
    var text = (a.text == null) ? '' : String(a.text);
    if (a.skipped || !text.trim()) {
        return { skipped: true, title: '', desc: '', supplement: '', custom: false };
    }
    var opts = (question && question.options) || [];
    /* 多选题记录：展示「label1、label2」（契约 §5.2）。texts 逐项反查选项取短标题
       （与单选记录同用 questionOptionView，长 label 才可扫读）；反查不到的项（自由输入
       附加项/旧数据）原样保留，绝不丢信息。不做单选的「（补充：…）」拆解——多选的
       自由输入本就是附加项，直接排在串尾。无 texts 的旧帧回退按「、」拆 text。 */
    if (question && question.multiSelect) {
        var parts = Array.isArray(a.texts) ? a.texts : text.split('、');
        var titles = [];
        for (var mi = 0; mi < parts.length; mi++) {
            var part = (parts[mi] == null) ? '' : String(parts[mi]);
            if (!part) continue;
            var title = part;
            for (var mj = 0; mj < opts.length; mj++) {
                var mLabel = (opts[mj].label == null) ? '' : String(opts[mj].label);
                if (mLabel && mLabel === part) { title = questionOptionView(opts[mj]).title; break; }
            }
            titles.push(title);
        }
        return { skipped: false, title: titles.join('、'), desc: '', supplement: '', custom: false };
    }
    var supPrefix = '（补充：';
    for (var i = 0; i < opts.length; i++) {
        var label = (opts[i].label == null) ? '' : String(opts[i].label);
        if (!label) continue;
        var supplement = '';
        if (text === label) {
            supplement = '';
        } else if (text.indexOf(label + supPrefix) === 0 && text.charAt(text.length - 1) === '）') {
            supplement = text.slice(label.length + supPrefix.length, -1);
        } else {
            continue;
        }
        var view = questionOptionView(opts[i]);
        return { skipped: false, title: view.title, desc: view.desc, supplement: supplement, custom: false };
    }
    // 自定义回答（或反查失败）：原样呈现
    return { skipped: false, title: text, desc: '', supplement: '', custom: true };
}

/* ---- 问答卡 DOM 渲染 ---- */
/* 卡片内联 SVG（currentColor 描边，禁止 layui 字体图标，见仓库图标硬约定） */
var QUESTION_CARD_SVG_PREV = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>';
var QUESTION_CARD_SVG_NEXT = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';
var QUESTION_CARD_SVG_CLOSE = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
/* 整卡折叠钮的两支箭头：COLLAPSE=∧ 上尖角、EXPAND=∨ 下尖角（SVG y 轴向下）。
   【契约】箭头表示【当前状态】，不是点击动作：展开态 ∨ 朝下（内容在下方铺开）、
   折叠态 ∧ 朝上，与 .ws-group-caret / .turn-batch-chevron / .model-group-arrow 的
   「展开态朝下」一致。用户 2026-11 报障「ask 弹层缩放箭头反了」即旧代码按动作取
   （展开态给 ∧）所致。tooltip 仍按动作取 question_collapse / question_expand，
   与箭头刻意不同；detail 的「展开/收起」文字按钮则按动作配箭头（CSS 旋转 180°），
   两者形态不同，勿为了「看起来统一」把整卡钮改回动作型。 */
var QUESTION_CARD_SVG_COLLAPSE = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>';
var QUESTION_CARD_SVG_EXPAND = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
var QUESTION_CARD_SVG_EDIT = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4z"/></svg>';
/* 下尖角：detail 展开/收起切换，展开态由 CSS 旋转 180° */
var QUESTION_CARD_SVG_CHEVRON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>';
/* 内容区问答记录的图标：对话气泡 + 已确认对勾（表达「问答已闭环」，与 HITL 审批卡同层级）。
   线框风格与全局图标约定一致：24 网格、1.6~2px 描边、currentColor。 */
var QUESTION_RECORD_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/><polyline points="8.5 12.2 10.8 14.5 15.3 10"/></svg>';

/* 底部按钮三态 → 文案键。源头在 questionSubmitMode，渲染与点击共用。 */
var QUESTION_SUBMIT_MODE_KEYS = {
    skip: 'chat.question_skip',
    next: 'chat.question_next',
    submit: 'chat.question_submit'
};

/* 底部主输入框当前文本（仅活动会话）。输入框全局共享，非活动会话的卡不得读走别人正在打的字，
   与 harvestQuestionInputOnSubmit 的归属口径一致（否则按钮会显示「下一步」但收割时早退，文案与行为脱节）。 */
function currentInputBoxText(sess) {
    if (!sess || sess.sessionId !== activeSessionId) return '';
    if (typeof getInputText !== 'function') return '';
    try { return getInputText() || ''; } catch (e) { return ''; }
}

/* 轻量刷新底部按钮文案（不重建整卡）。
   主输入框的每次敲键都会调到这里；若走 syncQuestionCard 整卡重建，卡内补充框会被重建而
   丢焦点与光标（用户正在卡内打字时直接被打断），故只改按钮的 textContent 与 data-mode。 */
function refreshQuestionSubmitLabel() {
    var host = document.getElementById('questionCardHost');
    if (!host) return;
    var btn = host.querySelector('.question-card-submit');
    if (!btn) return;
    var sess = activeSessionId ? sessionMap[activeSessionId] : null;
    var state = sess ? (sess._questionState || null) : null;
    if (!state || state.submitted) return;
    var mode = questionSubmitMode(state, currentInputBoxText(sess));
    if (btn.getAttribute('data-mode') === mode) return;
    btn.setAttribute('data-mode', mode);
    btn.textContent = GourdI18n.t(QUESTION_SUBMIT_MODE_KEYS[mode] || QUESTION_SUBMIT_MODE_KEYS.skip);
}
window.refreshQuestionSubmitLabel = refreshQuestionSubmitLabel;

/* 宿主容器：chat.html 已内建 #questionCardHost（.input-wrap 内、输入框上方）；
   本函数兜底自建（旧缓存页面）并保证委托事件只绑定一次。 */
function ensureQuestionCardHost() {
    var host = document.getElementById('questionCardHost');
    if (!host) {
        var wrap = document.querySelector('#chatView .input-wrap') || document.querySelector('.input-wrap');
        if (!wrap) return null;
        host = document.createElement('div');
        host.className = 'question-card-host';
        host.id = 'questionCardHost';
        host.style.display = 'none';
        var inputBox = wrap.querySelector('.input-box');
        if (inputBox) wrap.insertBefore(host, inputBox);
        else wrap.appendChild(host);
    }
    bindQuestionCardEvents(host);
    return host;
}

/* 宿主上的委托事件只绑定一次（卡片内容逐次重建，委托挂在宿主上不受重建影响） */
function bindQuestionCardEvents(host) {
    if (!host || host._questionCardBound) return;
    host._questionCardBound = true;

    // 选项行：记录该题答案并自动推进下一题
    $(host).on('click', '.question-card-option[data-opt-index]', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        var qi = parseInt($(this).attr('data-q-index'), 10);
        var oi = parseInt($(this).attr('data-opt-index'), 10);
        var q = st.questions[qi];
        var opt = q && q.options && q.options[oi];
        if (!opt) return;
        applyQuestionOptionAnswer(st, qi, opt.label);
        syncQuestionCard();
    });

    // detail 展开/收起：长补充说明默认收起（取证 p50=115 字），点「展开」看全文。
    // 只重建当前卡，展开态记在 state.detailOpen[idx]，不受整卡重建影响。
    $(host).on('click', '.question-card-detail-toggle', function() {
        var st = activeQuestionCardState();
        if (!st) return;
        var qi = parseInt($(this).attr('data-q-index'), 10);
        if (isNaN(qi)) return;
        st.detailOpen[qi] = !st.detailOpen[qi];
        syncQuestionCard();
    });

    // 「其他补充」输入：草稿实时写入状态（重建不丢字），并联动底部按钮文案
    //（打下第一个字就从「跳过」变成「下一步/发送」；只改按钮不重建卡，不打断输入）
    $(host).on('input', '.question-card-other-input', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        st.drafts[st.current] = this.value;
        refreshQuestionSubmitLabel();
    });

    // 「其他补充」输入：Enter 确认自定义答案并推进（空输入则清空本行）；Esc 失焦
    $(host).on('keydown', '.question-card-other-input', function(e) {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        if (e.key === 'Escape') {
            /* 输入框常驻后已无「收起」语义，Esc 改为失焦：让用户离开卡片内输入、
               回到主输入框或键盘导航，同时不必为此白白整卡重建一次。 */
            try { this.blur(); } catch (e2) {}
            return;
        }
        if (e.key !== 'Enter' || e.shiftKey) return;
        var val = (this.value || '').trim();
        if (val) {
            e.preventDefault();
            applyQuestionCustomAnswer(st, st.current, val);
            syncQuestionCard();
            return;
        }
        /* 空输入按 Enter：旧实现一律早退（「空输入不产生自定义答案」），于是用户把补充分
           全选删掉再回车，什么也不会发生 —— 已入库的那段补充根本撤不掉。现在把它当作
           「清空本行」：只清补充（选项另有自己的取消入口，即再点一次该选项）。 */
        var cur = questionAnswerFor(st, st.current);
        if (cur && !cur.skipped && (cur.supplement || cur.custom)) {
            e.preventDefault();
            applyQuestionSupplement(st, st.current, '');
            syncQuestionCard();
        }
    });

    /* 清空补充行：补上「已写自定义答案 / 已入库补充」的撤回出口。
       旧形态里改答案只有两条路（再选一个别的选项、再写一段补充盖掉），想让这一行回到
       空白根本没有入口 —— 输入框清空后按 Enter 会被旧的「空输入不产生答案」早退。 */
    $(host).on('click', '.question-card-other-clear', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        applyQuestionSupplement(st, st.current, '');
        syncQuestionCard();
        /* 必须手动补焦：本按钮重建后自己就不存在了（空行不再渲染它），
           而通用焦点恢复只能「按 key 找回同一个元素」，找不到宿主时焦点就掉回 body
           —— 用户刚清完内容却接着不了字（与上一轮「输入框常驻化」丢焦同构的回归）。 */
        var input = host.querySelector('.question-card-other-input');
        if (input) { try { input.focus(); } catch (e) {} }
    });

    // 翻页（仅多题时渲染）
    $(host).on('click', '.question-card-prev', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        if (st.current > 0) { st.current -= 1; syncQuestionCard(); }
    });
    $(host).on('click', '.question-card-next', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        if (st.current < st.questions.length - 1) { st.current += 1; syncQuestionCard(); }
    });

    // 折叠/展开：收起后只留头部（标题 + 操作按钮），再点展开继续作答
    $(host).on('click', '.question-card-collapse', function() {
        var st = activeQuestionCardState();
        if (!st) return;
        st.collapsed = !st.collapsed;
        syncQuestionCard();
    });

    // X：跳过剩余未答题并直接提交（防任务卡死）
    $(host).on('click', '.question-card-close', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        fillUnansweredAsSkipped(st);
        handleQuestionResponse(sessionMap[activeSessionId], st);
    });

    /* 底部按钮：严格按 questionSubmitMode 的实时结果执行，做到「看到什么就做什么」。
       这里实时重算而不读 data-mode：后者只是上一次渲染/刷新的快照，若刷新钩子未触发会与
       当下真实状态不符；宁可与文案差一拍，也不能按陈旧快照把用户刚打的字当成「跳过」丢掉。
       next：先把已打的字收割成本题答案（复用提交路径同一函数），再跳到下一道待办题；
       skip：本题确实无答案也无输入，记为跳过并推进（原语义）。 */
    $(host).on('click', '.question-card-submit', function() {
        var st = activeQuestionCardState();
        if (!st || st.submitted) return;
        var sess = sessionMap[activeSessionId];
        var mode = questionSubmitMode(st, currentInputBoxText(sess));
        if (mode === 'submit') {
            harvestQuestionInputOnSubmit(sess, st);
            handleQuestionResponse(sess, st);
        } else if (mode === 'next') {
            harvestQuestionInputOnSubmit(sess, st);
            // 收割后本题已有答案，环绕找下一道真正待办的题（不能用 +1：末题会原地卡死）；
            // 极端情况下收割未产生答案（如纯空白输入）则退回原有递进，保证按钮总有反馈。
            var nextIdx = nextUnansweredQuestionIndex(st, st.current);
            if (nextIdx >= 0) st.current = nextIdx; else advanceQuestionCursor(st);
            syncQuestionCard();
        } else {
            skipQuestionAnswer(st);
            syncQuestionCard();
        }
    });
}

/* 当前活动会话的问答状态（DOM 事件入口统一从活动会话取，避免闭包持有已切走会话） */
function activeQuestionCardState() {
    var sess = activeSessionId ? sessionMap[activeSessionId] : null;
    var st = (sess && sess._questionState) || null;
    if (!st || !st.questions || st.questions.length === 0) return null;
    return st;
}

/* 待作答状态：仅「存在题面且未提交」才算挂起（供 sendMessage 文本路由与卡片渲染共用） */
function getPendingQuestionState(sess) {
    var st = (sess && sess._questionState) || null;
    if (!st || st.submitted) return null;
    if (!st.questions || st.questions.length === 0) return null;
    return st;
}

/* pendingQuestion 兜底拉取（契约 §6，双内核端点已冻结）：
   GET /web/chat/pendingQuestion?sessionId= → {"code":200,"data":null|{actionId,questions}}。
   【为何必需】问答卡的唯一重建来源是 question 帧回放；旧落盘无 question 帧、他端已消费、
   或回放隔离跳过建卡时，后端明明还挂着提问，界面却没有任何作答入口 → 任务死等。
   会话回放结束后拉一次权威状态：data 非空且 actionId 与现状态不同 → 走 appendQuestionCard
   同构入口建卡（复用 normalizeQuestionArgs）；data 为 null 且本地有未提交状态 → 后端已无
   挂起（已消费/过期），清状态收卡，防僵尸卡。
   【纪律】请求失败静默忽略（不打断会话加载）；回放隔离规则不变——回放期间不 probe、
   迟到响应也不得改写用户正在作答的另一张卡；同一会话同一时刻只发一次
   （_pendingQuestionProbe 防抖标记，完成后清）。
   【请求封装】沿用 app-todos.js 的裸 fetch + r.ok 拦截惯例（桌面端 kernel-bridge 已改写
   fetch 层补基址，Web 端同源直达；X-Session-Cwd 头与 todos 同口径，多项目会话定位用）。 */
function probePendingQuestion(sess) {
    if (!sess || !sess.sessionId) return;
    if (sess._pendingQuestionProbe) return;
    if (sess._replaying) return;
    // 自审修复 F3：旧实现「已有未提交活跃卡 → 不探测」把契约 §6 的 null-清卡分支
    // 挡成死代码——后端已消费/过期但他端作答帧丢失时，本地僵尸卡永远收不掉。
    // 改为：活跃卡也探测，由响应侧按 actionId 裁决（同 id 保留、null 收卡、异 id 重建）。
    sess._pendingQuestionProbe = true;
    var headers = {};
    if (sess.projectRoot && typeof encodeSessionCwdHeader === 'function') {
        headers['X-Session-Cwd'] = encodeSessionCwdHeader(sess.projectRoot);
    }
    fetch('/web/chat/pendingQuestion?sessionId=' + encodeURIComponent(sess.sessionId), { headers: headers })
        .then(function(r) {
            // fetch 对 4xx/5xx 不会 reject，必须显式拦截（与 loadTodos 同口径）
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        })
        .then(function(res) {
            if (!res || Number(res.code) !== 200) return;
            // 迟到响应防越权：会话已切代（sessionMap 换对象）或正在回放
            if (typeof sessionMap !== 'undefined' && sessionMap[sess.sessionId] !== sess) return;
            if (sess._replaying) return;
            var cur = sess._questionState || null;
            var data = res.data;
            if (data && Array.isArray(data.questions) && data.questions.length > 0) {
                var actionId = data.actionId ? String(data.actionId) : '';
                // 同 id 不重复建卡：含用户正在作答的活跃卡（不得抢占）与已提交快照
                if (cur && cur.actionId === actionId) return;
                // 已有【另一张】未提交活跃卡：用户可能正在作答，探测不得抢占
                //（与 appendQuestionCard 回放隔离同一纪律）；无卡/已提交才重建。
                if (cur && !cur.submitted && cur.questions && cur.questions.length > 0) return;
                // 与实时 question 帧完全同构的入口：建卡/幂等/活动会话渲染全部复用
                appendQuestionCard(sess, {
                    type: 'question',
                    actionId: actionId,
                    toolName: 'ask_user',
                    args: { questions: data.questions }
                });
            } else if (!data && cur && !cur.submitted) {
                // 后端已无挂起（已消费/过期）：清僵尸状态收卡。
                // F3 后此分支对「未提交活跃卡」真实可达（前置门禁已放行探测）。
                sess._questionState = null;
                if (sess.sessionId === activeSessionId) syncQuestionCard();
            }
        })
        .catch(function() {
            // 静默忽略：兜底探测失败不得打断会话加载，也不留错误噪声
        })
        .then(function() {
            // 成功/失败统一在此释放防抖标记（then 体内抛错也会落到这里），下次加载可再探
            sess._pendingQuestionProbe = false;
        });
}
window.probePendingQuestion = probePendingQuestion;

/* question 帧入口（实时与历史回放共用）：状态挂会话；仅活动会话渲染 DOM。
   同 actionId 重复帧幂等（保留已作答进度，仅刷新题面）；不同 actionId 视为新一轮提问，替换旧状态。

   【回放隔离】回放期的历史 question 帧同样不得抢占当前活跃卡：用户正在作答 B 时上拉加载历史，
   历史里的问题 A 会先把状态改写成 A（随后的应答帧再把它清掉），结果同样是 B 的卡消失。
   故回放中遇到「已有未提交且 actionId 不同」的活跃状态时直接跳过；其余情形（无状态/同题/已提交）
   行为不变，初始加载时「切回会话重建待答卡」的回放路径照常生效。 */
function appendQuestionCard(sess, chunk) {
    if (!sess) return;
    var actionId = (chunk && chunk.actionId) ? String(chunk.actionId) : '';
    var prev = sess._questionState;
    if (sess._replaying && prev && !prev.submitted && prev.actionId !== actionId) return;
    if (!prev || prev.actionId !== actionId || prev.submitted) {
        sess._questionState = createQuestionCardState(actionId, normalizeQuestionArgs(chunk && chunk.args));
    } else {
        prev.questions = normalizeQuestionArgs(chunk && chunk.args);
        if (prev.current >= prev.questions.length) prev.current = Math.max(0, prev.questions.length - 1);
    }
    if (sess.sessionId === activeSessionId) syncQuestionCard();
}

/* 内容区问答记录：作答闭环后在对话流里落一条「问 + 答」记录。

   【为何必需】问答卡是悬浮在输入框上方的弹层，收到 question_answered 就整体消失——
   用户回看历史时根本看不出自己当时选了什么（取证：92 条 answered 帧全部只带 answers，
   题面不在帧里），模型后续引用「你选了方案 A」时用户无法对账。
   HITL 审批卡本来就留在消息流里，问答反而消失，两者语义不对等。

   【题面从哪来】question_answered 帧的 args 只有 answers（帧契约冻结），故题面取自
   先前 question 帧建立的 _questionState。回放时 appendQuestionCard 可能因隔离规则跳过
   （已有不同 actionId 的活跃卡），此时 state 与帧不同题——所以必须校验 actionId 一致
   才用其 questions；不一致则只渲染答案（宁可少题面，不可张冠李戴）。

   【幂等】按 actionId 去重：回放、他端作答、提交失败重试都可能重复触发同一帧。 */
function appendQuestionAnswerRecord(sess, state, chunk) {
    if (!sess) return;
    var answers = (chunk && chunk.args && chunk.args.answers) || null;
    if (!Array.isArray(answers) || answers.length === 0) return;

    var actionId = (chunk && chunk.actionId) ? String(chunk.actionId)
        : ((state && state.actionId) ? String(state.actionId) : '');
    var root = renderRoot(sess);
    if (!root) return;
    if (actionId && $(root).find('.qa-record[data-action-id="' + actionId.replace(/"/g, '\\"') + '"]').length) return;

    // 题面只在身份对得上时才可用（见上）
    var questions = (state && actionId && state.actionId === actionId) ? state.questions : null;

    ensureAssistantBubble(sess);
    var el = $('<div>').addClass('qa-record')[0];
    if (actionId) el.setAttribute('data-action-id', actionId);
    if (sess.currentRunId) el.setAttribute('data-run-id', sess.currentRunId);

    var html = '<div class="qa-record-head">'
        + '<span class="qa-record-icon">' + QUESTION_RECORD_SVG + '</span>'
        + '<span class="qa-record-label">' + escapeHtml(GourdI18n.t('chat.question_record_title')) + '</span>'
        + '</div>';
    html += '<div class="qa-record-items">';
    for (var i = 0; i < answers.length; i++) {
        var item = answers[i] || {};
        var idxNum = (item.index == null) ? i : Number(item.index);
        var q = (questions && questions[idxNum]) || null;
        var rec = formatQuestionAnswerForRecord(q, item);
        html += '<div class="qa-record-item">';
        if (q && q.header) html += '<div class="qa-record-q">' + escapeHtml(q.header) + '</div>';
        html += '<div class="qa-record-a' + (rec.skipped ? ' skipped' : '') + '">'
            + escapeHtml(rec.skipped ? GourdI18n.t('chat.question_skipped') : rec.title)
            + (rec.desc ? '<span class="qa-record-a-desc">' + escapeHtml(rec.desc) + '</span>' : '')
            + (rec.supplement ? '<span class="qa-record-a-sup">' + escapeHtml(rec.supplement) + '</span>' : '')
            + '</div>';
        html += '</div>';
    }
    html += '</div>';
    el.innerHTML = html;

    insertBeforeActions(sess, el);
    // 推进正文指针：记录之后的 AI 正文应落在它下方，不得回灌进上一个气泡
    advanceBodyPointer(sess, sess, function(freshMd) { insertBeforeActions(sess, freshMd); });
    if (sess.sessionId === activeSessionId && !isDetachedRenderTarget(sess)
            && document.contains(sess.container)) scrollToBottom(true);
}
window.appendQuestionAnswerRecord = appendQuestionAnswerRecord;

/* question_answered 帧入口：问答已闭环（本人提交或他端作答），落一条内容区记录后清状态并隐藏卡片。
   回放链路上「question 先建卡 → question_answered 随即隐藏」由顺序重放自然达成。

   【回放隔离】历史帧不得改写当前活跃会话的问答状态：用户正等待回答问题 B 时向上翻页，
   历史里问题 A 的 question_answered 会把 B 的卡直接清掉且回放结束后不恢复（卡永久消失）。
   按 actionId 区分而不是简单地「回放期一律不清」：同一道题的历史应答帧仍应收卡（他端已作答的真实闭环）。
   旧帧无 actionId（字段新增前落盘）：实时帧维持旧行为（无条件清），回放帧则不清——
   宁可多留一瞬已答卡，也好过把用户正在作答的当前卡弄没。 */
function handleQuestionAnsweredFrame(sess, chunk) {
    if (!sess) return;
    var st = sess._questionState;
    var frameActionId = (chunk && chunk.actionId) ? String(chunk.actionId) : '';

    /* 【2026-12-22 用户报障「问答卡提交后，内容区问答记录有的展示、有的不展示」】
       旧实现第一行就是 `if (!st) return;`（以及「不同题」两个分支也 return），于是
       **只要没有匹配状态，这条已作答的问答在内容区就一条记录都不落**：
         · 刷新 / 切走再切回后回放窗口里只有 question_answered（question 帧在上一页，
           或被 appendQuestionCard 的回放隔离规则跳过）；
         · probePendingQuestion 判定后端已无挂起，先把 _questionState 清成了 null。
       而 appendQuestionAnswerRecord 本来就支持「无题面只渲染答案」（其注释：
       「不一致则只渲染答案，宁可少题面，不可张冠李戴」），是调用方把它整个吞掉了。

       【codereview 修正 · 记录与状态必须解耦】「不能动当前卡」被上面三条 return 错误地扩大成了
       「这条问答一条记录都不落」，而且三个分支各写一遍 append + try/catch，口径必然走样
       （回放 + 状态无 actionId + 帧带 actionId 这一格就是被漏掉的）。现口径：
         · 记录：帧带 actionId（有去重键）就**必落**；题面只在同题时给，否则传 null 只渲染答案；
                 帧无 actionId 的旧帧维持旧行为（回放期不落，防无去重键的重复渲染）。
         · 状态：只有旧口径允许收卡时才清（实时：有状态且不是另一题；回放：必须同题）——
                 清卡语义一个字没改，改的只是「记录不再跟着状态一起被吞」。 */
    var sameQuestion = !!(st && frameActionId && st.actionId && st.actionId === frameActionId);
    if (frameActionId || (!sess._replaying && st)) {
        // 先落内容区记录再清状态：记录需要从 state 取题面（帧里没有）
        try { appendQuestionAnswerRecord(sess, (!frameActionId || sameQuestion) ? st : null, chunk); }
        catch (e) { console.error('[question] 问答记录渲染失败', e); }
    }
    var mayClear = !!st && (sess._replaying
        ? sameQuestion
        : !(frameActionId && st.actionId && st.actionId !== frameActionId));
    if (!mayClear) return;      // 没有状态可清 / 当前卡是另一题 / 回放期身份对不上：一律不动当前卡
    sess._questionState = null;
    if (sess.sessionId === activeSessionId) syncQuestionCard();
}

/* 按当前活动会话的问答状态同步卡片：无状态 → 隐藏；有状态 → 按状态重建内容。
   调用点：帧到达、卡片交互、会话切换（setActiveSession/deactivateSession）、语言切换。 */
function syncQuestionCard() {
    /* 问答挂起标志（app-base.js applyChatPlaceholder 消费）：活动会话存在未提交待答题时，
       主输入框 placeholder 切换为「输入想法即作答」指引——挂起期打字会被记为当前题答案，
       但入口零提示用户根本不知道这条路。host 缺失等异常路径不影响标志结算，故先于 host 取值。 */
    var sess = activeSessionId ? sessionMap[activeSessionId] : null;
    var pendingHint = !!getPendingQuestionState(sess);
    if (window._questionPendingHint !== pendingHint) {
        window._questionPendingHint = pendingHint;
        if (typeof applyChatPlaceholder === 'function') applyChatPlaceholder();
    }
    var host = ensureQuestionCardHost();
    if (!host) return;
    var state = sess ? (sess._questionState || null) : null;
    if (!state || !state.questions || state.questions.length === 0) {
        host.innerHTML = '';
        $(host).hide();
        return;
    }
    renderQuestionCard(host, sess, state);
    $(host).show();
}

/* 属性上下文转义：全局 escapeHtml 只覆盖 &<>，属性值里的引号会截断属性（自注入面）。
   与 app-model-settings.js 的 escapeAttr 同口径。 */
var escapeAttr = function (s) {
    return escapeHtml(s).replace(/"/g, '&quot;');
};

/* 渲染卡片到宿主（整卡重建；交互态与输入草稿全部来自 state，重建无损） */
function renderQuestionCard(host, sess, state) {
    var n = state.questions.length;
    var submitted = !!state.submitted;
    if (!n) { host.innerHTML = ''; $(host).hide(); return; }
    var idx = Math.min(Math.max(state.current || 0, 0), n - 1);
    state.current = idx;
    var q = state.questions[idx] || { header: '', detail: '', options: [] };
    var answer = questionAnswerFor(state, idx);

    /* 入场动画只在首次渲染播放（.question-card-enter）：勾选/翻页等交互会整卡重建，
       若动画挂在 .question-card 上会随每次重建重放，整卡闪一下（msg-in 的透明度/位移过渡）。 */
    var entering = state._entered ? '' : ' question-card-enter';
    state._entered = true;

    /* collapsed 记在 state.collapsed：收起后只留头部，想看上下文再展开选择。
       两个变量都必须先声明后使用：html 是整卡字符串累加器（声明一旦丢失，+= 会读未定义变量，
       卡片渲染直接抛 ReferenceError）；collapsed 参与根 div 类名三元，若放到后面声明，
       var 提升使此处取到 undefined，根节点永远挂不上 collapsed 类（CSS 折叠态兜底隐藏随之失效）。 */
    var collapsed = !!state.collapsed;
    var html = '<div class="question-card' + (submitted ? ' submitted' : '') + (collapsed ? ' collapsed' : '') + entering + '" data-action-id="' + escapeAttr(state.actionId || '') + '">';

    /* 题目行：题目文本（含可折叠详情/跳过标记）｜右侧折叠钮、‹ n/N ›（仅多题）与 X。
       detail 取证中位 115 字、p90 280：超阈值默认收起为两行（CSS 限高），「展开」按钮切换；
       展开态记在 state.detailOpen[idx]，整卡重建（勾选/翻页）不丢。 */
    var collapseTitle = collapsed ? GourdI18n.t('chat.question_expand') : GourdI18n.t('chat.question_collapse');
    /* 折叠钮箭头表示【当前状态】，不是点击动作（用户报障「ask 弹层缩放箭头反了」）：
       展开态 ∨ 向下（内容在下方铺开）、折叠态 ∧ 向上（内容收进头部），与 .ws-group-caret /
       .turn-batch-chevron 的「展开态向下」契约一致。故按 collapsed 取同名状态图标，
       不要再「顺」回按下一步动作取（展开态取 COLLAPSE）；tooltip 仍按动作取文案，二者刻意相反。 */
    var collapseSvg = collapsed ? QUESTION_CARD_SVG_COLLAPSE : QUESTION_CARD_SVG_EXPAND;
    html += '<div class="question-card-header">';
    html += '<div class="question-card-heading">';
    html += '<span class="question-card-title">' + escapeHtml(q.header || '') + '</span>';
    /* 多选题在题面旁挂「可多选」提示胶囊（契约 §5.2）：不提示的话用户会按单选直觉
       点一项就走，根本不知道还能继续勾。样式复用 skip-tag 的中性胶囊形态。 */
    if (q.multiSelect) {
        html += '<span class="question-card-multi-tag">' + escapeHtml(GourdI18n.t('chat.question_multi_hint')) + '</span>';
    }
    if (answer && answer.skipped) {
        html += '<span class="question-card-skip-tag">' + escapeHtml(GourdI18n.t('chat.question_skipped')) + '</span>';
    }
    html += '</div>';
    html += '<button type="button" class="question-card-collapse" aria-expanded="' + (collapsed ? 'false' : 'true') + '" title="' + escapeAttr(collapseTitle) + '">' + collapseSvg + '</button>';
    if (n > 1) {
        html += '<div class="question-card-nav">'
            + '<button type="button" class="question-card-nav-btn question-card-prev"' + (idx <= 0 || submitted ? ' disabled' : '') + '>' + QUESTION_CARD_SVG_PREV + '</button>'
            + '<span class="question-card-nav-count">' + (idx + 1) + '/' + n + '</span>'
            + '<button type="button" class="question-card-nav-btn question-card-next"' + (idx >= n - 1 || submitted ? ' disabled' : '') + '>' + QUESTION_CARD_SVG_NEXT + '</button>'
            + '</div>';
    }
    if (!submitted) {
        html += '<button type="button" class="question-card-close" data-i18n-title="chat.question_close" title="' + escapeAttr(GourdI18n.t('chat.question_close')) + '">' + QUESTION_CARD_SVG_CLOSE + '</button>';
    } else {
        html += '<span class="question-card-close-placeholder" aria-hidden="true"></span>';
    }
    html += '</div>';

    if (!collapsed) {
        if (q.detail) {
        var collapsible = questionDetailShouldCollapse(q.detail);
        var detailOpen = !!state.detailOpen[idx];
        html += '<div class="question-card-detail' + ((collapsible && !detailOpen) ? ' collapsed' : '') + '">' + escapeHtml(q.detail) + '</div>';
        if (collapsible) {
            html += '<button type="button" class="question-card-detail-toggle" data-q-index="' + idx + '" aria-expanded="' + (detailOpen ? 'true' : 'false') + '">'
                + escapeHtml(GourdI18n.t(detailOpen ? 'chat.question_detail_collapse' : 'chat.question_detail_expand'))
                + QUESTION_CARD_SVG_CHEVRON + '</button>';
        }
        }

    /* 选项区：单行可扫读形态 —— 序号徽章 + 粗体短标题 + 推荐胶囊 + 灰色说明。
       整形只影响展示（questionOptionView）：选中判定与出站答案仍用原始 label，
       答案协议零改动。选项多时由 CSS 限高滚动，不把输入框顶出屏幕。 */
    html += '<div class="question-card-options">';
    var optList = q.options || [];
    /* 多选题选项挂 checkbox 语义（role=checkbox + aria-checked + multi 修饰类），
       单选题保持现状 button + aria-pressed。视觉沿用同一套选项样式：multi 修饰类只把
       序号徽章改成方框对勾形态（CSS），选中态高亮仍走 .selected，交互差异由状态机承担。 */
    var multiSel = !!q.multiSelect;
    for (var oi = 0; oi < optList.length; oi++) {
        var o = optList[oi] || {};
        var view = questionOptionView(o);
        var selected = questionOptionSelected(state, idx, view.label);
        html += '<button type="button" class="question-card-option' + (multiSel ? ' multi' : '') + (selected ? ' selected' : '') + '"'
            + (submitted ? ' disabled' : '')
            /* 只在【已选中项】上挂取消提示：否则「再点一下就取消」这个能力只有知道内情的
               开发者看得见，用户依旧以为选中就撤不回（未选项挂提示反而是噪声）。 */
            + (!submitted && selected ? ' title="' + escapeAttr(GourdI18n.t('chat.question_unselect_hint')) + '"' : '')
            + (multiSel
                ? ' role="checkbox" aria-checked="' + (selected ? 'true' : 'false') + '"'
                : ' aria-pressed="' + (selected ? 'true' : 'false') + '"')
            + ' data-q-index="' + idx + '" data-opt-index="' + oi + '">'
            + '<span class="question-card-opt-index">' + (oi + 1) + '</span>'
            + '<span class="question-card-opt-main">'
            + '<span class="question-card-opt-title">' + escapeHtml(view.title)
            + (o.recommended ? '<span class="question-card-opt-reco">' + escapeHtml(GourdI18n.t('chat.question_recommended')) + '</span>' : '')
            + '</span>'
            + (view.desc ? '<span class="question-card-opt-desc">' + escapeHtml(view.desc) + '</span>' : '')
            + '</span>'
            + '</button>';
    }
    /* 常驻输入框：总是以编辑态呈现（旧版「点击才变输入框」多一步操作且入口不显眼，
       取证显示用户经常选完选项还想补一句）。placeholder 随本题状态切换：
       已点选选项时是「补充说明」（与选项一起提交），未点选时是「自己输入回答」（替代选项）。
       多选题的该行是【附加项】输入（与勾选集合一起提交），hasSel 需同时看数组语义位。
       提交后转为只读展示行（已入库的补充文本）。 */
    var selLabel = (answer && answer.selectedLabel) ? String(answer.selectedLabel) : '';
    var hasSel = !!selLabel || questionSelectedLabels(state, idx).length > 0;
    var supText = (answer && !answer.skipped)
        ? String(answer.supplement || (answer.custom ? (answer.text || '') : '') || '')
        : '';
    var draft = (state.drafts[idx] != null)
        ? String(state.drafts[idx])
        : supText;
    if (!submitted) {
        /* 清空入口只在「这一行确实有内容」时出现（已入库补充/自定义答案或未确认草稿）：
           空行旁挂个 X 是噪声，还会让人误以为它清的是上面的选项。 */
        var showClear = !!String(draft || '').trim();
        html += '<div class="question-card-other-row is-editing">'
            + '<span class="question-card-opt-index">' + QUESTION_CARD_SVG_EDIT + '</span>'
            + '<input type="text" class="question-card-other-input" autocomplete="off" spellcheck="false" placeholder="' + escapeAttr(hasSel ? GourdI18n.t('chat.question_supplement_placeholder') : GourdI18n.t('chat.question_other_placeholder')) + '" value="' + escapeAttr(draft) + '"/>'
            + (showClear
                ? '<button type="button" class="question-card-other-clear" data-q-index="' + idx + '" title="' + escapeAttr(GourdI18n.t('chat.question_clear_answer')) + '">' + QUESTION_CARD_SVG_CLOSE + '</button>'
                : '')
            + '</div>';
    } else if (supText) {
        html += '<div class="question-card-other-row selected" data-q-index="' + idx + '">'
            + '<span class="question-card-opt-index">' + QUESTION_CARD_SVG_EDIT + '</span>'
            + '<span class="question-card-opt-label">' + escapeHtml(GourdI18n.t('chat.question_supplement')) + '</span>'
            + '<span class="question-card-opt-answer">' + escapeHtml(supText) + '</span>'
            + '</div>';
    }
    html += '</div>';

    /* 底部行：左状态（等待您的回答… / 已提交），右按钮（跳过 / 下一步 / 发送）。
       按钮文案与 data-mode 同时由 questionSubmitMode 决定，点击处理器直接读 data-mode，
       保证「看到什么就执行什么」——不会出现写着「跳过」却在翻页、或写着「跳过」却丢字。 */
    html += '<div class="question-card-footer">';
    html += '<span class="question-card-status">'
        + escapeHtml(GourdI18n.t(submitted ? 'chat.question_answered' : 'chat.question_waiting'))
        + '</span>';
    if (!submitted) {
        var mode = questionSubmitMode(state, currentInputBoxText(sess));
        html += '<button type="button" class="question-card-submit" data-mode="' + escapeAttr(mode) + '">'
            + escapeHtml(GourdI18n.t(QUESTION_SUBMIT_MODE_KEYS[mode] || QUESTION_SUBMIT_MODE_KEYS.skip))
            + '</button>';
    }
    html += '</div>';
    }

    html += '</div>';
    /* 重建前先取现场：整卡是 innerHTML 全量重建，聚焦元素与滚动位置都会随之销毁。
       「输入框常驻化」后这是真实回归——旧版靠 focusOther 显式补焦，但其唯一调用方
       （点击入口行才渲染 input 的那条路径）已被本次改造删除，于是敲 Enter 提交补充、
       或点选任一选项后，焦点掉回 body：用户既不能接着打字，也失去了键盘导航能力。 */
    var focusKey = questionCardFocusKeyIn(host);
    var caret = questionCardCaretIn(host);
    var scroll = questionCardScrollSnapshot(host);

    host.innerHTML = html;

    questionCardRestoreView(host, focusKey, caret, scroll);
}

/* 焦点元素的稳定标识 = 标签名 + 非状态类名 + 全部 data-* 属性。
   刻意排除 selected / is-editing / collapsed 等状态类：点选选项后该类会被加上，
   若算进 key 就永远匹配不上，焦点恢复恰好在其最该生效的场景失效。
   用属性而非「第几个子元素」定位：detail 折叠/选项增减都不影响匹配。 */
var QUESTION_CARD_VOLATILE_CLASS = { selected: 1, 'is-editing': 1, collapsed: 1, disabled: 1, 'question-card-enter': 1 };

function questionCardFocusKeyOf(el) {
    if (!el || el.nodeType !== 1) return '';
    var parts = [el.tagName];
    var cls = (typeof el.className === 'string') ? el.className.trim().split(/\s+/) : [];
    for (var i = 0; i < cls.length; i++) {
        if (cls[i] && !QUESTION_CARD_VOLATILE_CLASS[cls[i]]) parts.push('.' + cls[i]);
    }
    var attrs = el.attributes || [];
    for (var j = 0; j < attrs.length; j++) {
        if (attrs[j].name.indexOf('data-') === 0) parts.push('[' + attrs[j].name + '="' + attrs[j].value + '"]');
    }
    return parts.join('');
}

/* 当前聚焦元素的 key（不在卡内则返回空，表示无需恢复） */
function questionCardFocusKeyIn(host) {
    if (!host || typeof document === 'undefined') return '';
    var el = document.activeElement;
    if (!el || el === document.body || !host.contains(el)) return '';
    return questionCardFocusKeyOf(el);
}

/* 光标区间：只有文本输入才有意义；部分 input 类型读 selectionStart 会抛错，整体兜底。 */
function questionCardCaretIn(host) {
    if (!host || typeof document === 'undefined') return null;
    var el = document.activeElement;
    if (!el || el === document.body || !host.contains(el)) return null;
    if (typeof el.selectionStart !== 'number') return null;
    try { return { start: el.selectionStart, end: el.selectionEnd }; } catch (e) { return null; }
}

/* 滚动现场：整卡与选项区都是限高滚动容器。用户滚到第 5 个长选项时点选，重建会把
   滚动条弹回顶部——焦点恢复只能救回焦点元素本身，救不回用户主动滚出的视野。 */
function questionCardScrollSnapshot(host) {
    if (!host) return null;
    var card = host.querySelector('.question-card');
    var list = host.querySelector('.question-card-options');
    return { card: card ? card.scrollTop : 0, list: list ? list.scrollTop : 0 };
}

/* 重建后还原视野：焦点 → 光标 → 滚动。顺序有意为之——focus() 自带滚动副作用，
   故滚动放在最后，让用户重建前看到的位置最终生效。 */
function questionCardRestoreView(host, key, caret, scroll) {
    if (!host) return;
    if (key) {
        var cands = host.querySelectorAll('input, textarea, button, [tabindex]');
        for (var i = 0; i < cands.length; i++) {
            if (questionCardFocusKeyOf(cands[i]) !== key) continue;
            try {
                cands[i].focus();
                if (caret && typeof cands[i].selectionStart === 'number') {
                    var max = (cands[i].value || '').length;
                    cands[i].setSelectionRange(Math.min(caret.start, max), Math.min(caret.end, max));
                }
            } catch (e2) {}
            break;
        }
    }
    if (!scroll) return;
    var card = host.querySelector('.question-card');
    var list = host.querySelector('.question-card-options');
    if (card && scroll.card) card.scrollTop = scroll.card;
    if (list && scroll.list) list.scrollTop = scroll.list;
}

/* 提交全部答案（镜像 handleHitlResponse 的本地状态处理：进入流式态 → POST → 失败回退）。
   payload：questionAnswer=JSON.stringify({answers:[{index,text,skipped,custom},...]})，恢复内容走 WebSocket。 */
function handleQuestionResponse(sess, state) {
    if (!sess || !state || state.submitted) return;
    // 先把「已打字但未回车」的卡片草稿与底部输入框文本收进答案，再置提交锁
    //（否则收割函数会被 submitted / getPendingQuestionState 拦住）
    harvestQuestionInputOnSubmit(sess, state);
    state.submitted = true;
    if (sess.sessionId === activeSessionId) syncQuestionCard();

    if (sess.eventSource) { sess.eventSource.close(); sess.eventSource = null; }
    resetStreamState(sess);

    sess.isStreaming = true;
    if (sess.sessionId === activeSessionId) {
        isStreaming = true;
        setBtnStopMode();
    }
    showThinking(sess);

    // 通过统一提交入口发送全部答案，结果通过 WebSocket 推送。
    // 不带 input 键：后端靠它的存在性区分「新一轮」与「续轮」。
    var fields = {
        questionAnswer: JSON.stringify(buildQuestionAnswersPayload(state))
    };
    // 携带本张卡所属的调用标识：后端只按 sessionId 取待处理任务，旧页面/旧卡的迟到提交
    // 会把答案写到【另一道题】上。空值不入表（旧快照恢复的挂起任务可能本就没有 actionId）。
    if (state.actionId) fields.actionId = String(state.actionId);
    postChatInput(sess, fields, null, {
        onDone: function(resp) {
            /* 提交成功即就地闭环问答卡，不再单纯依赖 question_answered 帧。
               【实测事故】work-mw205svw：后端已消费挂起任务并落盘 answered 帧，
               但恢复轮只吐 thinking、零正文零工具调用，卡片仍停在「已提交」，
               用户看到的是「答完了任务却没执行」。answer 记录按 actionId 幂等，
               故随后到达的 question_answered 帧不会重复落记录。 */
            if (resp && resp.code && Number(resp.code) !== 200) return;
            var st = sess._questionState;
            if (!st || st !== state) return;      // 另一道题已接管，不越权收卡
            try {
                /* 【2026-12-22 用户报障（桌面端）「卡能答，答完内容区没有问答记录」· 真因】
                   旧实现写的是 `args: { answers: buildQuestionAnswersPayload(st) }` —— **多包了一层**：
                   buildQuestionAnswersPayload() 返回的已经是 `{answers:[...]}` 对象，于是这里传出去的
                   `args.answers` 是个对象而不是数组；而 appendQuestionAnswerRecord 第一道门禁就是
                   `if (!Array.isArray(answers) || answers.length === 0) return;` → **记录被静默丢弃**。
                   紧接着 onDone 把 _questionState 清成 null，迟到的 question_answered 帧在旧实现里
                   又因 `if (!st) return` 一条不落 —— 「有没有记录」完全取决于 WS 帧与 HTTP 响应谁先到，
                   表现正是「有的展示、有的不展示 / 干脆一条都没有」。
                   现口径：payload 本身即 `{answers:[...]}`，直接作为 args 传入（不得再包一层）。 */
                appendQuestionAnswerRecord(sess, st, {
                    actionId: st.actionId,
                    args: buildQuestionAnswersPayload(st)
                });
            } catch (e) { console.error('[question] 提交后问答记录渲染失败', e); }
            sess._questionState = null;
            if (sess.sessionId === activeSessionId) syncQuestionCard();
        },
        onFail: function(err) {
            console.error('Question answer error:', err);
            // 失败回退：解除「已提交」锁，保留答案允许重试（否则卡片永卡禁用态而任务不会恢复）
            state.submitted = false;
            if (sess.sessionId === activeSessionId) syncQuestionCard();
            // 通过回调占位调用 finishStream（由 app-streaming.js 注册）——与 handleHitlResponse 同构
            if (onFinishStream) onFinishStream(sess);
        }
    });
}

/* 底部输入框路由入口：把待作答会话的输入文本记为当前题的自定义答案
   （语义等价卡片内「其他补充」输入 + Enter；由 sendMessage 在普通发送链路之前调用）。
   已点选选项时由 applyQuestionCustomAnswer 内部转为「追加补充」，选项不会被顶掉。 */
function applyQuestionCustomAnswerByText(sess, text) {
    var state = getPendingQuestionState(sess);
    if (!state) return false;
    var val = (text == null ? '' : String(text)).trim();
    if (!val) return false;
    applyQuestionCustomAnswer(state, state.current, val);
    clearInput();
    if (sess.sessionId === activeSessionId) syncQuestionCard();
    return true;
}

/* 提交前收割「用户已经打了但没回车」的两处文字，折进对应题的答案。

   【为什么必须有这一步】两个真实丢字路径：
   ① 卡片内补充行打了字但直接去点「发送」（没按 Enter）—— 草稿只在 drafts 里，不入 answers；
   ② 选完选项后在底部主输入框补一句，然后点卡片「发送」—— 这条路径不经 sendMessage，
      文字既不在 answers 里也没被清空，静静留在输入框（看起来像发出去了），模型完全收不到。

   【2026-12-02 用户报障「选了选项→下一步→切回上一题补一句→发送，补充/选项丢失」】
   真因（node 跑真实源码复现）：旧实现只收割 state.current【一道题】的草稿。用户在另一题打字
   不回车、再翻回本题点「发送」，那道题的 drafts 永远没人收，出站 payload 把它当无答案
   ——补充静默丢失。此外旧判定 `if (draft) sup = draft` 忽略「用户把补充全选删掉再发送」的
   清空意图（drafts[idx]='' 被当成无草稿，旧补充原样发出）。现口径：
     ① 遍历【全部题】逐题收割，底部主输入框文本只归属当前题（它是「对当前题说话」的面）；
     ② 草稿有键即以草稿为准（含空串 = 清空），不再拿旧补充顶替；
     ③ 已跳过的题不动（尊重放弃意图）。
   只收当前活动会话的输入框（输入框全局共享，卡片属于 sess）；附件不在收割范围内
   （答案协议只有 text 字段），保持原有暂存不动——附件留在输入框里，用户随后按 Enter
   会由 sendMessage 的问答分支落盘并排入队列（见 queueQuestionAttachments），不会丢。
   光标位置收割后还原：提交失败回退（submitted=false）时不给重试引入额外差异。 */
function harvestQuestionInputOnSubmit(sess, state) {
    if (!sess || !state || sess.sessionId !== activeSessionId) return;
    if (!state.questions || state.questions.length === 0) return;

    var boxText = (typeof getInputText === 'function') ? (getInputText() || '').trim() : '';
    var savedCursor = state.current;
    for (var idx = 0; idx < state.questions.length; idx++) {
        var applied = questionAnswerFor(state, idx);
        // 已被标记跳过（如点 X「跳过剩余直接提交」先走 fillUnansweredAsSkipped）：
        // 尊重用户的放弃意图，输入框残留不得把一道已跳过的题偷偷改成自定义答案。
        if (applied && applied.skipped) continue;
        var appliedSup = (applied && applied.supplement) ? String(applied.supplement).trim() : '';

        /* ① 卡片内补充行是该字段的编辑缓冲（input 事件实时回写），比已入库值更新，
              故直接取代——不得拼接，否则同一段话会写两遍。空串 = 用户清空。 */
        var sup = appliedSup;
        var hasDraft = state.drafts && Object.prototype.hasOwnProperty.call(state.drafts, idx);
        if (hasDraft) {
            sup = String(state.drafts[idx] == null ? '' : state.drafts[idx]).trim();
        }
        /* ② 底部主输入框的文本是【另一个输入面】，只追加到当前题（用户此刻对着它说话） */
        if (idx === savedCursor && boxText) sup = sup ? (sup + ' ' + boxText) : boxText;

        if (hasDraft ? (sup === appliedSup) : (!sup || sup === appliedSup)) continue;   // 无变化，不动答案

        state.current = idx;
        // 统一走 applyQuestionSupplement：已点选项→追加为补充（选项保留），未点选项→记为自定义回答
        applyQuestionSupplement(state, idx, sup);
    }
    state.current = savedCursor;
    if (boxText && typeof clearInput === 'function') clearInput();
}


/* ===== Rewind Handling ===== */
function handleRewind(sess, count) {
    if (count <= 0) return;
    // count = 要删除的消息条数，从末尾倒序删除
    var toRemove = count;
    var rows = $(renderRoot(sess)).find('.msg-row');
    var actual = Math.min(toRemove, rows.length);
    for (var i = 0; i < actual; i++) {
        $(rows[rows.length - 1]).remove();
        rows = $(renderRoot(sess)).find('.msg-row');
    }
    resetStreamState(sess);
    if (sess.sessionId === activeSessionId) scrollToBottom(true);
}

/* ===== HTML 代码块 sandbox 预览（借鉴 loopra PluginFrame 的隔离思路） =====
 * AI 输出的完整 HTML（含 SVG+rAF/SMIL 动画）此前只能看源码。这里在代码块下方
 * 内嵌 iframe 直接渲染：sandbox="allow-scripts"（无 allow-same-origin → 不透明
 * origin，脚本可跑但拿不到宿主 cookie/storage/Tauri IPC）；srcdoc 继承宿主 CSP，
 * 且 tauri.conf.json 已放行 frame-src blob: data:。iframe 限高可滚，避免动画页
 * 把消息流撑爆。 */
function toggleHtmlPreview(pre, html, btn) {
    var next = pre.nextElementSibling;
    if (next && next.classList && next.classList.contains('html-preview-frame-wrap')) {
        next.parentNode.removeChild(next);
        btn.textContent = GourdI18n.t('chat.html_preview');
        return;
    }
    var wrap = document.createElement('div');
    wrap.className = 'html-preview-frame-wrap';
    var frame = document.createElement('iframe');
    frame.className = 'html-preview-frame';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('loading', 'lazy');
    /* 【2026-12-10 外链修复】预览页里的链接点击只会让 iframe 自己导航（父文档的
       EXTERNAL-LINK-GUARD 看不到 iframe 内部），且 sandbox 无 allow-popups、
       window.open 被拦死 → 用户报障「在应用内打开、界面被遮挡且退不出去」。
       frame-link-guard 往 srcdoc 注入拦截脚本并把外链转交父窗口 → 系统浏览器。 */
    var guard = window.GourdFrameLinkGuard;
    if (guard && typeof guard.install === 'function') html = guard.install(frame, html);
    frame.srcdoc = html;
    wrap.appendChild(frame);
    if (pre.parentNode) pre.parentNode.insertBefore(wrap, pre.nextSibling);
    btn.textContent = GourdI18n.t('chat.html_preview_close');
}
window.toggleHtmlPreview = toggleHtmlPreview;

/* ===== 消息里的可预览链接（对齐 Codex / WorkBuddy：点开才看，不嵌进消息流） =====
 * 图片继续内联（灯箱放大）。网页、视频、音视频和本地产物不在消息里直接播放：
 * 点链接后交给右侧产物预览宿主；不支持预览或没有工作区的链接仍走系统浏览器。
 * 分类函数保持纯函数，便于单测锁住「点开预览」而不是「内嵌播放」。 */
var MESSAGE_MEDIA_EXTS = {
    png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', svg: 'image', bmp: 'image', ico: 'image',
    pdf: 'pdf',
    mp3: 'audio', wav: 'audio',
    mp4: 'video', webm: 'video'
};
function messageLinkExt(value) {
    var clean = String(value || '').split('?')[0].split('#')[0];
    var slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
    var name = slash >= 0 ? clean.slice(slash + 1) : clean;
    var dot = name.lastIndexOf('.');
    return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}
/* 协议前缀必须按「去空白后的 scheme:」判定。indexOf('javascript:') === 0
   会被 `java\\nscript:` / ` javascript:` 绕过，随后被当成网页交给预览宿主。 */
function messageLinkScheme(value) {
    return String(value || '').replace(/^[\s\u0000-\u001f]+/, '').split(/[\s\u0000-\u001f]+/).join('').toLowerCase();
}
function isDangerousMessageLink(value) {
    var scheme = messageLinkScheme(value);
    return scheme.indexOf('javascript:') === 0 || scheme.indexOf('data:') === 0
        || scheme.indexOf('vbscript:') === 0;
}
/* 「非 file: 的其它协议」（mailto: / tel: / vscode: / blob: / about: …）。
   这些不是本机路径，必须交回既有外链守卫，不得被当成本机文件去开文件夹。
   【盘符陷阱】协议名至少 2 个字符（`+`），否则 `C:/work/out/a.html` 会被当成
   协议 `c:` 判进这里，本机产物就再也预览不到了。 */
function isOtherSchemeLink(value) {
    return /^[a-z][a-z0-9+.-]+:/i.test(String(value || '').trim());
}
/* filer 只接受相对工作区根的路径。file:///C:/... 与 C:\\... 若原样下发，
   Windows 会把盘符当成相对段拼进工作区，预览稳定 404。这里先折成相对路径；
   折不回去（无工作区、越出工作区、UNC）就返回空，调用方走失败回退，不再打 filer。 */
function normalizeArtifactPath(localPath, root) {
    var local = String(localPath || '').replace(/\\/g, '/');
    var base = String(root || '').replace(/\\/g, '/');
    if (/^[a-z]:/i.test(local)) local = local.charAt(0).toUpperCase() + ':' + local.slice(2);
    if (/^[a-z]:/i.test(base)) base = base.charAt(0).toUpperCase() + ':' + base.slice(2);
    base = base.replace(/\/+$/, '');
    /* 【顺序是承重墙】必须先判绝对、再谈剥前导斜杠。
       旧实现先 `local.replace(/^\/+/, '')`，于是 `/etc/passwd`（POSIX 绝对）与
       `//server/share/x`（UNC）都被静默变成工作区下的相对路径 etc/passwd、
       server/share/x —— filer 必然 404，而且调用方以为「路径合法」，不会再走
       失败回退。绝对路径只有落在工作区内才折相对；UNC 一律拒绝。 */
    var isAbs = /^[a-z]:\//i.test(local) || local.charAt(0) === '/';
    if (isAbs) {
        if (!base) return '';
        if (local.indexOf('//') === 0) return '';
        var prefix = base + '/';
        if (local.toLowerCase() === base.toLowerCase()) return '';
        if (local.toLowerCase().indexOf(prefix.toLowerCase()) !== 0) return '';
        local = local.slice(prefix.length);
    }
    var parts = local.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part || part === '.') continue;
        if (part === '..') {
            if (!out.length) return '';
            out.pop();
            continue;
        }
        out.push(part);
    }
    return out.join('/');
}
function classifyMessageLink(href, root) {
    var raw = String(href || '').trim();
    if (!raw || raw.charAt(0) === '#') return { action: 'ignore' };
    /* 危险协议必须「拦」而不是「忽略」：ignore 会让 app-ui.js 放行默认导航，
       `javascript:` 一旦逃过净化就是应用页内执行。block 由守卫 preventDefault 掉。 */
    if (isDangerousMessageLink(raw)) return { action: 'block', url: raw };
    if (/^https?:\/\//i.test(messageLinkScheme(raw))) {
        var remoteExt = messageLinkExt(raw);
        if (MESSAGE_MEDIA_EXTS[remoteExt] === 'video' || MESSAGE_MEDIA_EXTS[remoteExt] === 'audio') {
            return { action: 'media-card', url: raw, kind: MESSAGE_MEDIA_EXTS[remoteExt] };
        }
        if (MESSAGE_MEDIA_EXTS[remoteExt] === 'image' || MESSAGE_MEDIA_EXTS[remoteExt] === 'pdf') {
            return { action: 'external', url: raw };
        }
        /* 应用自己的源（tauri.localhost / 回环内核 / 当前页同源）不是「网页」：
           塞进预览 iframe 等于把带完整 IPC 桥的应用页嵌进消息查看器，一律不预览，
           交回既有外链守卫按原语义处理。 */
        if (isAppOwnMessageLink(raw)) return { action: 'external', url: raw };
        return { action: 'web-card', url: raw };
    }
    /* 非 http(s)：file: 拆成本机路径；其余（裸绝对路径 C:/x、工作区相对路径 out/a.html）
       原样当本地路径。旧实现对非 file: 一律返回空串，于是消息里直接写的
       `C:\\work\\out\\demo.html` 永远落进 artifact-miss —— 而这恰恰是上一轮
       「盘符路径必须折成工作区相对路径」要覆盖的形态。
       其它协议（mailto: / tel: / vscode: / blob: / about: …）不是本机路径，保持
       external 交回既有守卫，不得被当成本机文件去开文件夹。 */
    var local;
    /* file: 必须按字面前缀判定：scheme 去空白后判定只用于「危险协议」，把混淆串
       当成本机路径去开文件夹是白送的行为面。 */
    if (/^file:/i.test(raw)) {
        local = messageFileLocalPath(raw);
        if (!local) return { action: 'artifact-miss', url: raw, path: raw };
    } else if (isOtherSchemeLink(raw)) {
        return { action: 'external', url: raw };
    } else {
        local = raw;
    }
    try { local = decodeURIComponent(local); } catch (eDec) { /* 保留原值 */ }
    var ext = messageLinkExt(local);
    if (!MESSAGE_MEDIA_EXTS[ext] && ext !== 'html' && ext !== 'htm') {
        /* 【不能吞成 external】app-ui.js 只对 external 走「默认导航 / 系统浏览器」，而本机路径
           的默认导航会被壳层 external_link.rs 拒绝（非 http(s)）→ 点击静默无反应。
           所以带扩展名的本机文件 / 盘符路径一律走 local-file：开所在文件夹，不行给失败页。
           【无扩展名的相对路径不算文件】`/settings`、`docs/guide` 这类是站内链接，
           保持 external 交回既有守卫，不得被误当成本机文件去开文件夹。 */
        var looksLikeFile = ext !== '' || /^[a-z]:[\/\\]/i.test(local);
        return looksLikeFile ? { action: 'local-file', url: raw, path: local }
                             : { action: 'external', url: raw };
    }
    var rel = normalizeArtifactPath(local, root);
    if (!rel) return { action: 'artifact-miss', url: raw, path: local };
    return { action: 'artifact', path: rel, kind: MESSAGE_MEDIA_EXTS[ext] || 'html' };
}
/* href → 本机路径。空串 = 不是本地路径（UNC / 非 file: 的协议）。
   classifyMessageLink 与「打开所在文件夹」回退共用，避免两份解析漂移。
   非 file: 的裸路径（`C:\\x`、`out/a.html`）原样返回。 */
function messageFileLocalPath(href) {
    var local = String(href || '').trim();
    if (!/^file:/i.test(local)) {
        /* 协议判定走「去空白后的 scheme」只为危险协议兜底；本机路径必须字面前缀匹配，
           `fi le:///C:/x` 这类混淆串不得被当成本机路径去开文件夹。 */
        return isOtherSchemeLink(local) ? '' : local;
    }
    local = local.replace(/^file:/i, '');
    if (local.indexOf('//') === 0) {
        local = local.slice(2);                       // 剥掉 authority 分隔符
        if (local.charAt(0) !== '/') return '';       // authority 非空 = 远端主机（UNC）
    }
    /* 现在是「空主机」形态：/C:/x 或 /home/me/a.html。盘符前那层斜杠是空主机，
       不是路径根；POSIX 绝对路径的那层斜杠必须留着（normalizeArtifactPath 按绝对判）。 */
    if (/^\/[a-z]:/i.test(local)) local = local.slice(1);
    return local;
}
/* 取 http(s) URL 的主机名（不含 userinfo、端口）。不用 new URL：本模块要能在
   无 DOM 构造器的最小沙箱里直跑（单测 vm 上下文没有 URL），正则足够。 */
function messageLinkHost(url) {
    var m = /^https?:\/\/([^/?#]*)/i.exec(String(url || ''));
    if (!m) return '';
    var authority = m[1];
    var at = authority.lastIndexOf('@');
    if (at >= 0) authority = authority.slice(at + 1);
    if (authority.charAt(0) === '[') {                    // IPv6 字面量
        var close = authority.indexOf(']');
        return close > 0 ? authority.slice(0, close + 1).toLowerCase() : '';
    }
    var colon = authority.indexOf(':');
    return (colon >= 0 ? authority.slice(0, colon) : authority).toLowerCase();
}
/* 与 Rust 侧 external_link::is_app_own_url / frame-link-guard 同口径：
   回环（含 127.x、0.0.0.0、*.localhost）与 tauri.localhost 都算「应用自己的源」。
   把它们塞进预览 iframe = 把带 IPC 桥的应用页嵌进消息查看器，一律不预览。 */
function isAppOwnMessageLink(url) {
    var host = messageLinkHost(url);
    if (!host) return true;
    if (host === 'localhost' || /\.localhost$/.test(host)) return true;
    if (host === 'tauri.localhost' || /\.tauri\.localhost$/.test(host)) return true;
    if (host === '0.0.0.0' || host === '[::]' || host === '::' || host === '[::1]') return true;
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    try {
        if (typeof location !== 'undefined' && location && location.hostname
                && host === String(location.hostname).toLowerCase()) return true;
    } catch (eLoc) { /* 忽略 */ }
    return false;
}
function messagePreviewRoot() {
    try {
        var sess = (typeof sessionMap !== 'undefined' && typeof activeSessionId !== 'undefined')
            ? sessionMap[activeSessionId] : null;
        if (sess && sess.projectRoot) return sess.projectRoot;
        /* code 模式当前项目：会话未回填 projectRoot 时用编辑器列选中的项目根，
           否则本地产物一律走「开所在文件夹」，明明在项目里却预览不了。 */
        if (window.appMode === 'code' && window.currentProjectRoot) return window.currentProjectRoot;
    } catch (eRoot) { /* 无会话时走外开 */ }
    return '';
}
/* 系统浏览器打开外链：桌面壳的 on_new_window 会把 window.open 的 http(s) 交给系统浏览器
   （src-tauri/src/external_link.rs），浏览器端则开新标签。
   壳上并没有 GourdDesktop.openExternal 这个对象，旧实现整条回退因此是死代码。 */
function openExternalUrl(url) {
    if (!/^https?:\/\//i.test(messageLinkScheme(url))) return false;
    try {
        window.open(String(url).trim(), '_blank', 'noopener,noreferrer');
        return true;
    } catch (eOpen) { return false; }
}
function revealArtifact(info) {
    var abs = info && (info.absolutePath || info.path);
    if (!abs) return false;
    /* 桥的唯一真名是 __GOURD_IPC__（src-tauri/src/ipc_bridge.rs 注入）。
       旧实现读的是一个全仓不存在的名字 → 「打开所在文件夹」回退从未生效。 */
    var ipc = window.__GOURD_IPC__;
    if (!ipc || typeof ipc.openLocalFolder !== 'function') return false;
    var folder = String(abs).replace(/[\\/][^\\/]+$/, '');
    /* 盘符根（`C:/x.html` → `C:`）不是绝对路径，Rust 侧 is_absolute() 会拒；补回斜杠。 */
    if (/^[a-z]:$/i.test(folder)) folder += '/';
    if (!folder || folder === abs) return false;
    /* Rust 侧还会再拒一次（不是目录 / 不存在 / 含控制字符）。拒绝时必须给可见失败页，
       否则用户看到的还是「点了没反应」——全端禁 toast，查看器占位是唯一合规反馈。 */
    Promise.resolve(ipc.openLocalFolder(folder))['catch'](function () { reportMessageLinkFailure(); });
    return true;
}
/* 绝对路径自身折叠（没有工作区根时用）：只消 . / ..，越出文件系统根返回空串。
   【为什么必须单独写一份】normalizeArtifactPath 在「无 root」时对绝对路径一律返回空，
   而「工作区外的本地产物」正是 artifact-miss 唯一能走的回退形态 —— 于是
   「打开所在文件夹」永远拿不到路径，点击被 preventDefault 吞掉后毫无反应。
   UNC 一律拒绝（远端主机不在本机文件系统里）。 */
function collapseAbsolutePath(local) {
    var rest = String(local || '');
    var drive = '';
    var m = /^([a-z]:)(\/.*)$/i.exec(rest);
    if (m) { drive = m[1].toUpperCase(); rest = m[2]; }
    else if (rest.charAt(0) !== '/') return '';
    if (rest.indexOf('//') === 0) return '';
    var parts = rest.split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part || part === '.') continue;
        if (part === '..') {
            if (!out.length) return '';
            out.pop();
            continue;
        }
        out.push(part);
    }
    return out.length ? drive + '/' + out.join('/') : '';
}
/* 给「打开所在文件夹」用：把 href（file: / 绝对路径 / 工作区相对路径）解析成绝对路径。
   revealArtifact 的入参只要求「绝对路径」，但这里必须补齐：相对路径（如 out/a.html）
   交给 open_local_folder 会被 Rust 侧 is_absolute() 拒绝，回退就又变成静默失败。 */
function messageArtifactAbsPath(href, root) {
    var raw = String(href || '').trim();
    if (!raw) return '';
    /* 与 classifyMessageLink 同一份解析（messageFileLocalPath）：file: 拆本机路径，
       其它协议返回空，裸路径原样返回 —— 两处各写一份必然漂移。 */
    var local = messageFileLocalPath(raw);
    if (!local) return '';
    try { local = decodeURIComponent(local); } catch (eDec) { /* 保留原值 */ }
    local = local.replace(/\\/g, '/');
    var base = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
    var isAbs = /^[a-z]:\//i.test(local) || local.charAt(0) === '/';
    if (!isAbs) {
        /* 相对路径必须有工作区根才能定位；`../../x.html` 这类越界由
           normalizeArtifactPath 判空 —— 少了这一步，回退会变成越权打开目录。 */
        var rel = normalizeArtifactPath(local, base);
        return rel && base ? base + '/' + rel : '';
    }
    if (!base) return collapseAbsolutePath(local);
    var norm = normalizeArtifactPath(local, base);
    /* 落在工作区内就折相对；落在工作区外则按链接自己写的绝对路径走（用户点的是这个
       地址，开它所在目录不构成越权 —— open_local_folder 只要求绝对路径 + 是目录）。 */
    return norm ? base + '/' + norm : collapseAbsolutePath(local);
}
/* 点击已被 preventDefault 吞掉、预览与「开文件夹」又都走不通时，必须给出可见的失败页。
   全端禁 toast（2026-12-15 用户明令），所以唯一合规的反馈是查看器里的错误占位。 */
function reportMessageLinkFailure() {
    var show = window.showMessageLinkError;
    return typeof show === 'function' && show() === true;
}
function openMessageLinkPreview(info) {
    if (!info || info.action === 'ignore') return true;
    /* 危险协议：守卫已 preventDefault，这里明确「已处理」，绝不落到默认导航。 */
    if (info.action === 'block') return true;
    if (info.action === 'web-card' || info.action === 'media-card') {
        var opener = window.openMessageWebPreview;
        if (typeof opener === 'function' && opener(info)) return true;
        /* 预览宿主不可用 / URL 带空白过不了校验 → 交系统浏览器，绝不静默吞掉点击 */
        return openExternalUrl(info.url);
    }
    if (info.action === 'artifact') {
        var preview = window.openArtifactPreview;
        var root = messagePreviewRoot();
        /* 【无 root 也要预览】chat 模式默认工作区下 messagePreviewRoot() 为空，旧实现
           直接 return false —— 而 app-ui.js 已经 preventDefault 过了，用户看到的就是
           「点了链接毫无反应」。filer 的 effective_root 在 root 参数为空/非绝对时回落到
           内核工作区（core/src/server/filer_api.rs），所以相对路径原样下发即可预览。 */
        if (info.path && typeof preview === 'function') {
            /* 预览宿主不存在（片段未注入）时 openArtifactPreview 返回 false，必须继续往下走
               回退，不能当成「已处理」——否则又是静默失败。 */
            if (preview(info.path, info.path.split(/[\\/]/).pop(), root, null, function () {
                /* 失败回退只对「有工作区根」的相对路径有意义；无根时无处定位，停在失败页。 */
                if (root) revealArtifact({ path: messageArtifactAbsPath(root.replace(/[\\/]+$/, '') + '/' + info.path, root) });
            }) !== false) return true;
        }
        if (root && info.path) {
            return revealArtifact({ path: messageArtifactAbsPath(info.path, root) }) || reportMessageLinkFailure();
        }
        return reportMessageLinkFailure();
    }
    if (info.action === 'artifact-miss') {
        /* 工作区外的绝对路径 / UNC / .. 越界：能开所在文件夹就开，开不了必须给失败页，
           不能让点击静默消失（旧实现 revealArtifact 返回 false 后就什么都不发生）。 */
        return revealArtifact({ path: messageArtifactAbsPath(info.path || info.url, '') }) || reportMessageLinkFailure();
    }
    if (info.action === 'local-file') {
        /* 本机路径但扩展名不支持预览（.zip / .xlsx / .py …）：开所在文件夹。 */
        var rootForFile = messagePreviewRoot();
        return revealArtifact({ path: messageArtifactAbsPath(info.path || info.url, rootForFile) }) || reportMessageLinkFailure();
    }
    return openExternalUrl(info.url);
}
window.classifyMessageLink = classifyMessageLink;
window.openMessageLinkPreview = openMessageLinkPreview;
window.messagePreviewRoot = messagePreviewRoot;
window.openExternalUrl = openExternalUrl;

/* ===== Code Block Copy Buttons ===== */
function addCodeBlockButtons(container) {
    if (!container) return;
    var pres = $(container).find('pre');
    for (var i = 0; i < pres.length; i++) {
        if ($(pres[i]).find('.code-copy-btn').length) continue;
        // HTML 代码块附加「预览」：显式 language-html/htm/xhtml，或内容以 doctype/<html 开头
        var codeEl = $(pres[i]).find('code')[0];
        var rawCode = codeEl ? (codeEl.textContent || '') : '';
        var isHtml = codeEl && (codeEl.classList.contains('language-html') ||
            codeEl.classList.contains('language-htm') ||
            codeEl.classList.contains('language-xhtml') ||
            /^\s*(<!doctype\s+html|<html[\s>])/i.test(rawCode));
        if (isHtml && rawCode.trim().length > 0) {
            var pv = $('<button>').addClass('code-preview-btn').text(GourdI18n.t('chat.html_preview'))[0];
            /* 【2026-12-30 内存治理】不再每块挂监听器：点击由 app-event-delegate.js
               全局委托派发到 codePreview（本文件下方）。 */
            $(pres[i]).append(pv);
        }
        var btn = $('<button>').addClass('code-copy-btn').text(GourdI18n.t('chat.copy'))[0];
        $(pres[i]).append(btn);
    }
}

/* 代码块「预览」/「复制」（委托动作）：宿主 pre 从按钮反查，行为与原闭包一致。 */
function codePreview(btn) {
    if (!btn) return;
    var hostPre = $(btn).closest('pre')[0];
    var code = hostPre ? $(hostPre).find('code')[0] : null;
    toggleHtmlPreview(hostPre, code ? (code.textContent || '') : '', btn);
}
window.codePreview = codePreview;

function codeCopy(btn) {
    if (!btn) return;
    var pre = $(btn).closest('pre')[0];
    var code = pre ? $(pre).find('code')[0] : null;
    var text = code ? $(code).text() : (pre ? $(pre).text() : '');
    if (navigator.clipboard) {
        navigator.clipboard.writeText(text).then(function() {
            $(btn).text(GourdI18n.t('chat.copy_success')).addClass('copied');
            setTimeout(function() {
                $(btn).text(GourdI18n.t('chat.copy')).removeClass('copied');
            }, 1500);
        });
    }
}
window.codeCopy = codeCopy;

/* ===== Image Lightbox ===== */
/* 附件图片挂在 .user-attach-imgs 下（气泡直接子节点），正文图片在 .md-content 下，
   队列面板的 22px 缩略图（.queue-attach-img）同样应可点开看大图；三者都要可点开。
   【2026-12-30 内存治理】只打标记 + 光标样式，点击由全局委托按 img[data-lightbox="1"]
   派发到 lightbox（每张图一个监听器是长会话里的大头之一）。
   标记必须写成**真实属性**（原先用 $.data 只存在 jQuery 内部缓存里，委托选择器看不到）。 */
function addImageLightbox(container) {
    if (!container) return;
    var imgs = $(container).find('.user-attach-imgs img, .queue-attach-img, .md-content img');
    for (var i = 0; i < imgs.length; i++) {
        if (imgs[i].getAttribute('data-lightbox') === '1') continue;
        imgs[i].setAttribute('data-lightbox', '1');
        imgs[i].style.cursor = 'zoom-in';
    }
}
window.addImageLightbox = addImageLightbox;

/* 图片灯箱（委托动作）。 */
function lightbox(img) {
    if (img && img.src) openLightbox(img.src);
}
window.lightbox = lightbox;

function openLightbox(src) {
    var overlay = $('<div>').addClass('lightbox-overlay')[0];
    var img = $('<img>').attr('src', src)[0];
    $(overlay).append(img);
    /* 点遮罩与 Esc 两条关闭路径共用 close，避免点遮罩关闭后 keydown 监听残留累积。
       【Esc 层级纪律 2026-10-15 实测缺陷修复】灯箱是最顶层模态：Esc 必须在
       【捕获阶段】消费并 stopPropagation。旧实现用 jQuery 冒泡监听，与页面其他
       Esc 消费者（任务监控抽屉 / diff viewer / 向导）同发竞跑——实测：从监控
       「来源」区点开图片灯箱后按 Esc，灯箱与整个监控抽屉被同一发事件一起关闭。
       捕获消费后语义正确：Esc 先关最上层（灯箱），再按一次才轮到下层。 */
    function onKey(e) {
        if (e.key !== 'Escape') return;
        e.stopPropagation();
        close();
    }
    function close() {
        $(overlay).remove();
        document.removeEventListener('keydown', onKey, true);
    }
    $(overlay).on('click', close);
    document.addEventListener('keydown', onKey, true);
    $(document.body).append(overlay);
}
window.openLightbox = openLightbox;

/* ===== 动态标签的语言切换重译 =====
   工具卡/思考块/批量分组/HITL 等在流式渲染时把译文写死进 DOM 文本节点，不带 data-i18n，
   translateDOM 扫不到；语言切换时按渲染阶段存下的原始数据（工具名/状态/耗时）用新语言重建。
   .agent-label、HITL 审批按钮为纯 key 独占元素，已加 data-i18n 交由 translateDOM 处理，此处不含。 */
function tagToolName(el, presentation) {
    if (!el || !presentation) return;
    el.setAttribute('data-i18n-tool', presentation.bareToolName || 'tool');
    if (presentation.toolTitle) el.setAttribute('data-i18n-tooltitle', presentation.toolTitle);
    else el.removeAttribute('data-i18n-tooltitle');
    el.setAttribute('data-i18n-tool-nested', presentation.nested ? '1' : '0');
    if (presentation.source) el.setAttribute('data-tool-source', presentation.source);
    else el.removeAttribute('data-tool-source');
    if (presentation.agentName) el.setAttribute('data-tool-agent', presentation.agentName);
    else el.removeAttribute('data-tool-agent');
}
window.tagToolName = tagToolName;

function relocalizeDynamicLabels() {
    if (!window.GourdI18n) return;
    document.querySelectorAll('.tool-name[data-i18n-tool]').forEach(function(el) {
        var presentation = resolveToolPresentation(
            el.getAttribute('data-i18n-tool'),
            el.getAttribute('data-i18n-tooltitle') || null,
            {
                nested: el.getAttribute('data-i18n-tool-nested') === '1',
                agentName: el.getAttribute('data-tool-agent') || null
            }
        );
        el.textContent = qoderToolLabel(presentation);
    });
    document.querySelectorAll('.tool-name[data-i18n-hitl]').forEach(function(el) {
        var hitlTool = el.getAttribute('data-i18n-hitl-tool') || 'unknown';
        var hitlPresentation = resolveToolPresentation(hitlTool, null);
        el.textContent = GourdI18n.t('chat.' + el.getAttribute('data-i18n-hitl')) + hitlPresentation.displayName;
    });
    /* 后台子代理的进度心跳行（「· 搜索」）：渲染时同样把译文写死进文本节点，且它不在
       .tool-name 里（在 .agent-progress-hint），上面的选择器摸不到。nested 必须与渲染时
       一致取 true，否则切一次语言就会凭空多出「来源/」前缀。 */
    document.querySelectorAll('.agent-progress-hint[data-i18n-tool]').forEach(function(el) {
        var progressPresentation = resolveToolPresentation(
            el.getAttribute('data-i18n-tool'),
            el.getAttribute('data-i18n-tooltitle') || null,
            { nested: true }
        );
        el.textContent = agentProgressHintText(progressPresentation.displayName);
    });
    document.querySelectorAll('.tool-batch-title[data-i18n-batch-tool]').forEach(function(el) {
        var tn = el.getAttribute('data-i18n-batch-tool');
        var c = el.getAttribute('data-i18n-batch-count') || '0';
        el.textContent = batchTitleText(tn || null, c);
    });
    document.querySelectorAll('.tool-args-progress[data-args-bytes]').forEach(function(el) {
        // 骨架卡进度文案（「生成参数中 · 1.2 KB」）同样是流式写死进 DOM 的译文；
        // 字节数存在 data-args-bytes 里，切语言时用新语言重建，否则整条漏译。
        el.textContent = GourdI18n.t('chat.args_streaming', { size: formatArgsBytes(el.getAttribute('data-args-bytes')) });
    });
    document.querySelectorAll('.thinking-block-label[data-i18n-thinking]').forEach(function(el) {
        var st = el.getAttribute('data-i18n-thinking');
        var suffix = el.getAttribute('data-i18n-elapsed') || '';
        el.textContent = GourdI18n.t(st === 'finished' ? 'chat.action_thinking_done' : 'chat.thinking_in_progress') + suffix;
    });
    // 结构化问答卡：题面计数（n/N）、推荐后缀、按钮等组合文案在渲染期以当时语言写死，
    // 语言切换时按已存状态整卡重建（drafts 实时同步，输入不受损）。
    if (typeof syncQuestionCard === 'function') syncQuestionCard();
}
window.relocalizeDynamicLabels = relocalizeDynamicLabels;
document.addEventListener('i18n:localeChanged', relocalizeDynamicLabels);

/* ===== 全局委托动作表（2026-12-30 内存治理） =====
   app-event-delegate.js 只负责「点到谁 → 派发到哪个动作」，动作实现全在本文件与
   app-turn-display.js。这里把实现登记成一张表，委托层按名取用：
     · 缺项时委托层静默跳过（不抛错、不影响其它监听器）；
     · 批次盖子 / 整轮摘要两个动作的实现住在 app-turn-display.js（UMD 模块），
       故这里做一层薄转发，保持「委托层不认识渲染细节」的边界。
   本表必须在 app-message.js 末尾登记：上面所有动作都是函数声明，此刻均已就位。 */
window.GourdMsgActions = {
    toolCardToggle: toolCardToggle,
    thinkingToggle: thinkingToggle,
    agentCardToggle: agentCardToggle,
    toggleExpanded: toggleExpanded,
    thinkingBodyScroll: thinkingBodyScroll,
    agentBodyScroll: agentBodyScroll,
    codePreview: codePreview,
    codeCopy: codeCopy,
    lightbox: lightbox,
    userCopy: userMsgCopy,
    assistantCopy: assistantCopy,
    assistantCommand: assistantCommand,
    turnCompactToggle: function (btn) {
        if (!btn) return;
        /* 用 closest 而不是 btn.parentNode：整轮摘要按钮的契约是「气泡直接子级」，
           但一旦被包一层（或未来插到 .msg-row 下）parentNode 反查会静默失效。 */
        var bubble = (typeof btn.closest === 'function') ? btn.closest('.msg-bubble') : null;
        if (!bubble || !bubble.classList) return;
        var open = bubble.classList.toggle('turn-compact-open');
        btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    },
    batchHeaderToggle: function (header) {
        var api = window.GourdTurnDisplay || window.GourdTurnBatch;
        if (!header || !api || typeof api.toggleBatchHeader !== 'function') return;
        api.toggleBatchHeader(header);
    }
};
