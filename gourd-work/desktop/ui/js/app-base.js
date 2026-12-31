/* ===== app-base.js ===== */
/* DOM引用 + 状态 + 工具函数（最先加载，无依赖） */

/* ===== DOM ===== */
var welcomeView = document.getElementById('welcomeView');
var chatView = document.getElementById('chatView');
var messagesWrap = document.getElementById('messagesWrap');
var welcomeInput = document.getElementById('welcomeInput');
var welcomeSendBtn = document.getElementById('welcomeSendBtn');
var chatInput = document.getElementById('chatInput');
var chatSendBtn = document.getElementById('chatSendBtn');
var newChatBtn = document.getElementById('newChatBtn');
var historyList = document.getElementById('historyList');

/* ===== Constants ===== */
var DOTS_HTML = '<span class="thinking-dots"><span></span><span></span><span></span></span>';

/* ===== Per-Session State ===== */
function SessionState(sessionId) {
    this.sessionId = sessionId;
    this.container = $('<div>')[0];
    // 渲染落点：null 表示新节点直接落进真实容器；回放期指向游离的临时容器（见 renderRoot）
    this.renderTarget = null;
    $(this.container).addClass('messages-inner');
    $(this.container).hide();
    $(messagesWrap).append(this.container);
    this.eventSource = null;
    // 会话所属根必须随会话保存；后台补发/队列发送不能读取当前活动会话的全局工作区。
    this.projectRoot = '';
    this.isStreaming = false;
    this.currentBubbleEl = null;
    this.reasonBuffer = '';
    this.thinkingBlockEl = null;
    this.thinkingBodyMdEl = null;
    this.thinkingBodyWrapEl = null;
    this.thinkingBuffer = '';
    this.pendingToolCard = null;
    this.pendingToolStarted = false;
    this.toolCardsById = {};
    this.completedActionIds = {};
    this.approvedToolCard = null;
    this.thinkingEl = null;
    this.inlineThinkingEl = null;
    this.silenceTimer = null;
    this.contentRafId = null;
    this.reasonRafId = null;
    this.thinkingTimerId = null;
    this.thinkingStartTime = null;
    this.inlineThinkingTimerId = null;
    this.inlineThinkingStartTime = null;
    this.thinkingBlockTimerId = null;
    this.thinkingBlockStartTime = null;
    // 当前生命周期相位（waiting/thinking/text/tool/hitl/retry/done），
    // 由后端 WebChunk.phase 驱动，旧历史帧降级按 type 推断。见 app-streaming.js 的相位状态机。
    this.phase = null;
    this.thinkingUserScrolledUp = false;  // 思考区用户主动向上滚动标记
    // 最近一次 context_size 快照：上下文指示器是全局单例 DOM，靠它按会话回填，使切会话不丢失用量/缓存指标
    this.lastContextChunk = null;
    // 最后一次被激活的时间戳，供容器 LRU 淘汰排序（见 evictInactiveSessions / pruneSessionDrafts）
    this.lastActiveAt = 0;
    // 未发送的输入草稿：输入框/附件区是全局单例 DOM，必须按会话存取（见 saveSessionDraft）
    this.draft = '';
    this.draftFiles = null;   // null=无草稿附件；数组=该会话暂存的附件（持有 File/dataUrl，需按 LRU 释放）

    // 断线恢复状态：lastEventSeq 是已应用的稳定游标，恢复期间实时帧先进入 _gateBuffer。
    this.lastEventSeq = 0;
    this._pendingClientMessageId = null;
    this._recovering = false;
    this._recoverGeneration = 0;
    this._resumePromise = null;
    this._recoverRetryTimer = null;
    this._recoverRetryCount = 0;
    this._gateBuffering = false;
    this._gateBuffer = [];
    this._requestStartSeq = null;
    this._awaitingSendAck = false;
    this._sendAckConfirmed = false;

    // 即时插话（steer）状态：activeRunId 仅追踪主代理运行，不能被子代理 chunk 覆盖。
    this.currentRunId = null;
    this.activeRunId = null;
    /* 本轮 done 是「挂起」（等用户作答/审批，引擎会带同一 runId 继续跑）而非真结束。
       由 finishStream 按 keepBatchIndex 落盘，供变更卡片区分「收口」与「挂起」（runSettled）。
       isStreaming 单独不够用：挂起后它同样是 false，卡片会在任务运行中就冒出来。 */
    this._runSuspended = false;
    this.steerPending = {};   // steerId -> {text, runId, createdAt, state}
    this.steerResolved = {};  // 已收到 applied/dropped/cancelled 的短期幂等集合
    this._steerSending = false;
    this._steerSendingItemId = null;
    /* 队列行在飞的插话请求，按 queueItemId 记账（两行可以并发在飞）。 */
    this._steerInflightItemIds = {};
    this._composerGeneration = 0;

    this.userMsgCounter = 0;
}

var sessionMap = {};
var activeSessionId = null;

/* ===== Global State ===== */
/* 应用模式：'chat'（默认，会话存安装目录全局区）| 'code'（会话存所选项目） */
var appMode = 'chat';
window.appMode = appMode;
/* Code 模式当前所选项目根目录绝对路径（chat 模式为空） */
window.currentProjectRoot = '';
/* Chat 模式当前所选工作空间根目录绝对路径（'' 表示默认工作区；会话按工作空间隔离存储） */
window.currentChatWorkspace = '';

/* 生成新会话 ID：统一 work- 前缀；落盘位置由发送时的 X-Session-Cwd 决定
   （有所属根→该根下=项目会话；无→安装目录=全局会话） */
function newSessionId() {
    return 'work-' + Date.now().toString(36);
}
window.newSessionId = newSessionId;

/* 发送消息时随请求头带上的工作目录（重定向 AI 工具到所选工作空间/项目）。
   code 模式取所选项目；chat 模式取所选工作空间；未选择返回空串（后端使用默认工作区）。 */
function getSessionCwd() {
    if (window.appMode === 'code' && window.currentProjectRoot) return window.currentProjectRoot;
    if (window.appMode !== 'code' && window.currentChatWorkspace) return window.currentChatWorkspace;
    return '';
}
window.getSessionCwd = getSessionCwd;

/* 【中文路径修复】HTTP 头值只允许 ISO-8859-1 字符：工作区路径含中文/emoji 等非 ASCII
   字符时，浏览器对 setRequestHeader/Headers 构造直接抛异常（Chromium 实测:
   "String contains non ISO-8859-1 code point"），请求根本发不出去，用户侧表现为
   「消息发送失败」。因此 X-Session-Cwd 头必须经本函数 encodeURIComponent 后再携带。
   后端读到 %XX 序列会同步解码（Java SessionCwdCodec / Rust proxy_http），纯 ASCII
   路径不受影响；空值返回空串，与「空 cwd 不带头」的既有约定一致。
   写点收敛清单见各调用处：发送/附件上传/插话（app-streaming）、代码保存与监听注册
   （app-code）、git 四操作（app-gitdiff）、记忆（app-memory）、todos、队列补发
   （message-queue）——新代码带 X-Session-Cwd 时必须走本函数，不得再裸放路径。 */
function encodeSessionCwdHeader(cwd) {
    var t = (cwd == null) ? '' : String(cwd);
    if (!t) return '';
    try { return encodeURIComponent(t); } catch (e) { return t; }
}
window.encodeSessionCwdHeader = encodeSessionCwdHeader;


/* 工作区路径归一（归属比对键）：**全站唯一口径**，与 Rust 侧 server.rs::scope_key 对齐。

   为什么必须全局共享而不是各模块各写一份：这个键是「这个目录属于本地还是哪台远端」
   的比对依据（双拉去重、选中时声明归属），一旦两处口径不一致就会错配。实测踩过：
   上一轮把 Rust 侧改成「POSIX 保留大小写」时，app-code.js 的无条件 lower 没跟着改，
   于是 Linux 上 `/home/u/Proj`（本地）与 `/home/u/proj`（远端）归一后相等 → 本地目录
   被误归到远端（跳机读写）。

   规则：仅 Windows 风格路径（盘符 `C:\` `C:/` 或 UNC `\\host\share`）转小写并把
   分隔符归一为反斜杠（NTFS 大小写不敏感）；POSIX 路径保留大小写（Linux/macOS 上
   仅大小写不同的两个目录是真实存在的不同目录）。 */
function pathScopeKey(p) {
    var t = String(p == null ? '' : p).replace(/[\\/]+$/, '');
    var win = /^[a-zA-Z]:[\\/]/.test(t) || /^[\\/]{2}[^\\/]/.test(t);
    return win ? t.replace(/\//g, '\\').toLowerCase() : t;
}
window.pathScopeKey = pathScopeKey;

/* 远端归属 → 主机展示名（列表条目 title 用）。对标 ZCode 的
   formatRemoteWorkspaceDisplayLabel（远端条目带 `[SSH: alias]` 后缀）。

   为何放 app-base（无 IIFE、最先加载）：app-workspace 与 app-history 两处合并列表
   都要给远端条目补主机名，各写一份 typeof 守卫必漏。查不到（未连远端/旧壳
   无此函数）返回空串，调用方自行回退到通用文案——绝不把 connectionId
   （rc-host:port:user 内部键）当主机名展示。 */
function remoteHostLabel(scope) {
    if (!scope || scope === 'local') return '';
    if (typeof window.__remoteHostLabel !== 'function') return '';
    return window.__remoteHostLabel(scope) || '';
}
window.remoteHostLabel = remoteHostLabel;

/* 项目登记表（projects.json）变更广播：重命名 / 新增 / 移除 / 新建 成功后调用。
   各持有项目列表副本的视图（欢迎页工作空间选择器、记忆页项目选择器、自动化工作空间选择器）
   监听 'projects:changed' 重拉列表即可即时跟上新显示名，无需刷新页面或手动点刷新。 */
function notifyProjectsChanged() {
    document.dispatchEvent(new CustomEvent('projects:changed'));
}
window.notifyProjectsChanged = notifyProjectsChanged;

var SESSION_ID = newSessionId();
var isStreaming = false;
var inChatMode = false;
var chatHistory = [];
var currentChatIndex = -1;
var pendingFiles = [];
var MAX_ATTACHMENTS = 10;
// 输入超过 64 KiB UTF-8 时折叠为 TXT 附件；上传大小由后端配置决定，不在前端人为限制。
var LONG_INPUT_THRESHOLD_BYTES = 64 * 1024;
var userScrolledUp = false;

var onFinishStream = null;

/* ===== Session Helpers ===== */
function getOrCreateSession(sessionId) {
    if (!sessionMap[sessionId]) {
        sessionMap[sessionId] = new SessionState(sessionId);
    }
    return sessionMap[sessionId];
}

/* 会话容器 LRU 淘汰：
   切会话只 hide 不移除 DOM，长时间使用会把浏览过的每个会话的完整消息 DOM 全部累积在
   messagesWrap 中且无上限（长对话单会话可达数千节点），是渲染进程内存的主要增长源。
   这里保留最近 KEEP_ALIVE_SESSIONS 个会话的 DOM，更早的清空其容器内容（容器本身保留，
   仍挂在 messagesWrap 上，sess.container 引用不变）。
   再次进入被淘汰的会话时，selectSession 的 `container.children.length === 0` 判据会
   自动触发 loadMessages 重新拉取，故必须同步重置回放分页状态，否则会误判为「已加载完」。 */
var KEEP_ALIVE_SESSIONS = 1;

/* DOM 正在被写入的会话绝不能走普通 idle 淘汰/释放。删除入口会先关闭事件源、作废旧恢复
   代际并显式清掉这些门禁；除此之外，即使 sessionId 已等于 activeSessionId 也不放行，
   防止删除确认回调与新一轮后台流之间的竞态把活跃行的落点清掉。
   【后台子代理不是门禁】background=true 的子代理帧由 WebGate 直连推送，落在本轮 done 之后的
   空闲窗口时 handleIdleAgentChunk 刻意【不】进流式态（app-streaming.js），因此这类会话的
   isStreaming/eventSource 全为空 —— 若把它们也算「活跃」，一个跑几分钟的后台子代理就会让
   该会话的 DOM 在 LRU 里永不可回收。帧已落盘，切回时由 loadMessages 完整重建，故照常淘汰。 */
function sessionDomIsActive(sess, sessionId) {
    if (!sess) return false;
    if (sess.isStreaming || sess._replaying || sess._gateBuffering || sess._replayLoadingMore
            || sess._recovering || sess._resumePromise || sess._historyLoadXhr
            || sess._gateBufferRebuildRequired || sess._gateBufferRebuildPending) return true;
    if (sess.eventSource) return true;
    return false;
}

/* 会话 DOM 的唯一完整释放出口，幂等。container 为空也必须执行：_fchHosts/_fchCards、
   agentStates 与增量渲染器都可能仍持有 detached 子树，children.length 不能代表无泄漏。
   调用顺序有意固定：先让所有停泊记录失效，再停流式/回放写入，最后清空真正的 DOM 与各张表。 */
function releaseSessionDom(sess, sessionId, force) {
    if (!sess) return false;
    sessionId = sessionId || sess.sessionId;
    if (!sessionId || (!force && sessionDomIsActive(sess, sessionId))) return false;
    var dp = window.GourdDomPark;
    /* 先失效全部异步代际，再触发 abort/drain：任何回调都不能把已释放 DOM 复活。 */
    sess._historyLoadGeneration = (sess._historyLoadGeneration || 0) + 1;
    sess._recoverGeneration = (sess._recoverGeneration || 0) + 1;
    sess._replayLoadingMoreToken = null;
    if (sess._historyLoadXhr && typeof sess._historyLoadXhr.abort === 'function') {
        try { sess._historyLoadXhr.abort(); } catch (eHistoryAbort) {}
    }
    sess._historyLoadXhr = null;
    if (sess._resumePromise && typeof sess._resumePromise.abort === 'function') {
        try { sess._resumePromise.abort(); } catch (eResumeAbort) {}
    }
    sess._resumePromise = null;
    if (sess._recoverRetryTimer) { clearTimeout(sess._recoverRetryTimer); sess._recoverRetryTimer = null; }
    if (sess._gateBufferRebuildTimer) { clearTimeout(sess._gateBufferRebuildTimer); sess._gateBufferRebuildTimer = null; }
    if (sess._replayLoadMoreAnchorTimer) {
        clearInterval(sess._replayLoadMoreAnchorTimer);
        sess._replayLoadMoreAnchorTimer = null;
    }
    if (window._replayLoadMoreAnchorOwners) delete window._replayLoadMoreAnchorOwners[sessionId];
    if (sess._loadMoreObserver) {
        // 新格式显式持有 recheck timer；兼容旧 observer 的 duck-type disconnect。
        if (typeof sess._loadMoreObserver.dispose === 'function') {
            try { sess._loadMoreObserver.dispose(); } catch (eDisposeObserver) {}
        } else if (typeof sess._loadMoreObserver.disconnect === 'function') {
            try { sess._loadMoreObserver.disconnect(); } catch (eObserver) {}
        }
        sess._loadMoreObserver = null;
    }
    // 分页按钮是容器的兄弟节点，不在 innerHTML 清理范围内。
    if (sess.container) {
        try { $(sess.container).prev('.chat-load-more-wrapper').remove(); } catch (eLoadMore) {}
    }
    sess._gateBufferRebuildRequired = false;
    sess._gateBufferRebuildPending = false;
    sess._recovering = false;
    sess._gateBuffering = false;
    try { if (typeof clearHistoryLoadingTimer === 'function') clearHistoryLoadingTimer(sessionId); } catch (eLoadingTimer) {}
    try { if (typeof abortReplay === 'function') abortReplay(sess); } catch (eAbort) {}
    // 回放中止可能排空 gate，故停泊失效放在其后，保证“先失效、再 reset/丢弃、最后清空”。
    try {
        if (dp && typeof dp.invalidateDescendants === 'function') dp.invalidateDescendants(sess.container);
        else if (dp && typeof dp.invalidate === 'function') dp.invalidate(sess.container);
    } catch (eDomPark) { /* 同上 */ }
    try {
        // destroying：全量子代理计时器/渲染器必须随 DOM 一起回收，不能按普通 reset 保留活跃卡。
        if (typeof resetStreamState === 'function') resetStreamState(sess, { destroying: true });
    } catch (eReset) { /* 后续 discard 与清表仍是必须的兜底 */ }
    try { if (typeof invalidateFileChangesView === 'function') invalidateFileChangesView(sess); } catch (eFch) {}
    try {
        if (typeof discardSessionStreamMd === 'function') discardSessionStreamMd(sess);
        else if (typeof disposeSessionStreamMd === 'function') disposeSessionStreamMd(sess);
    } catch (eMd) {}
    try { if (typeof discardAttachmentMetaSession === 'function') discardAttachmentMetaSession(sessionId); } catch (eAttach) {}
    try { if (typeof disposePreviewIframes === 'function') disposePreviewIframes(sess.container); } catch (ePreview) {}
    if (window.GourdBgTasks && typeof window.GourdBgTasks.evictSessionDom === 'function') {
        try { window.GourdBgTasks.evictSessionDom(sessionId); } catch (eBgEvict) { /* 展示缓存清理失败不阻断 */ }
    }

    var c = sess.container;
    try {
        // 不使用 jQuery.empty：fake DOM/降级环境也必须执行真实清理；有原生接口时 innerHTML
        // 与逐节点 removeChild 双保险，避免被停泊占位或旧缓存留下空壳假阳性。
        if (c) {
            c.innerHTML = '';
            while (c.firstChild) c.removeChild(c.firstChild);
        }
    } catch (eEmpty) {
        try { if (c) $(c).empty(); } catch (eJqEmpty) {}
    }
    sess.renderTarget = null;
    sess._replayHasMore = false;
    sess._replayRemainingRounds = 0;
    /* 总轮数与 DOM 同生共死：容器已清空，刻度带的占位刻度必须随之作废，
       否则切回时会在「空容器 + 旧总轮数」上画出一排指向不存在内容的刻度。 */
    sess._replayTotalRounds = 0;
    sess._replayFirstSeq = 0;
    sess._replayCoverage = null;
    sess._replayLoadingMore = false;
    sess.toolCardsById = {};
    sess.toolBatchesById = {};
    sess.completedActionIds = {};
    sess.agentCards = {};
    sess.agentStates = {};
    /* agent_end 去重表必须与 DOM 同生共死：键是 runId|agent_end|invocationId，
       而释放后重新进入会话走的是【完整回放重建】，同 run 的 end 帧会再次到达。
       留着旧键 → 回放的 end 被判「已消费」直接 return → 新建的卡永远停在
       streaming/loading。resetStreamState 刻意不清它（跨轮同一 run 的迟到重复 end
       仍需幂等），所以只有这条「整体释放」出口负责清。 */
    sess._handledAgentFrames = null;
    sess.pendingToolCard = null;
    sess.approvedToolCard = null;
    sess.retryEl = null;
    sess.thinkingEl = null;
    sess.inlineThinkingEl = null;
    sess.currentBubbleEl = null;
    sess.thinkingBlockEl = null;
    sess.thinkingBodyMdEl = null;
    sess.thinkingBodyWrapEl = null;
    sess._gateBuffer = [];
    sess._gateBufferBytes = 0;
    sess._fileChangesByRun = {};
    sess._fileChangesLatestRun = null;
    sess._fileChangesReconciledAt = {};
    sess._fileChangesReplayPending = null;
    sess._fchRenderPending = null;
    sess._fchReconcilePending = null;
    /* detached 泄漏的权威修复：空容器同样清空这两张 DOM 表。 */
    sess._fchHosts = {};
    sess._fchCards = {};
    sess.steerResolved = {};
    sess.steerPending = {};
    sess._steerSending = false;
    /* 在飞的那一行同样要清：否则它会带着陈旧的 queueItemId 一直禁用发送键，
       而一次失败的晋升请求已经不再有任何回调能把它解锁。 */
    sess._steerSendingItemId = null;
    sess._steerInflightItemIds = {};
    return true;
}
window.releaseSessionDom = releaseSessionDom;

/* 【codereview 2026-12-30 · P3】「视觉上的空壳」判定 —— 与 CSS 守卫口径对齐，并补上 CSS 的盲区。
   CSS `:empty` 的语义：注释节点不算内容，但**任何**文本节点（哪怕全是空白）都算 —— 真实浏览器
   实测：含 `"\n  "` 文本节点的空壳不被 `.messages-inner:empty` 命中，照样靠 padding 占高。
   统一口径：
     · 有元素子节点       → 不是空壳（可能正承载内容），CSS 不隐藏、JS 不摘
     · 只有注释节点       → 空壳：CSS 已隐藏，JS 也摘（不留永远看不见的节点）
     · 只有空白文本节点   → 空壳：CSS 盲区不隐藏，JS 摘掉，补上这一段留白
   放在 evictInactiveSessions 之前：它是后者的依赖，顺序显式化，不靠函数声明提升。 */
function isVisuallyEmptyShell(el) {
    if (!el || !el.childNodes) return false;
    for (var i = 0; i < el.childNodes.length; i++) {
        var n = el.childNodes[i];
        if (n.nodeType === 1) return false;               // 元素：可能有内容
        if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim() !== '') return false;  // 真实文本
        /* 注释(8) / 纯空白文本(3) / 其他：不算内容 */
    }
    return true;
}
window.isVisuallyEmptyShell = isVisuallyEmptyShell;

function evictInactiveSessions() {
    var alive = [];
    var hidden = [];
    var chatVisible = window.inChatMode !== false;
    var chatEl = typeof document !== 'undefined' ? document.getElementById('chatView') : null;
    if (chatEl && chatEl.classList) chatVisible = chatEl.classList.contains('active');
    for (var sid in sessionMap) {
        if (!sessionMap.hasOwnProperty(sid)) continue;
        var s = sessionMap[sid];
        if (!s || sid === activeSessionId || sessionDomIsActive(s, sid)) continue;
        // 空壳也要进入 LRU： detached 表/渲染器持有者不能靠 children.length 豁免释放。
        alive.push(s);
        if (!chatVisible) hidden.push(s);
    }
    /* A separate navigation view hides the whole chat. Its visible-session
       exemption must not turn into permanent DOM retention: background frames
       are buffered and the normal replay path rebuilds the view on return. */
    var keep = chatVisible ? KEEP_ALIVE_SESSIONS : 0;
    /* 游离容器清扫必须在 LRU 提前返回之前跑：会话数还没超过 KEEP_ALIVE_SESSIONS 时
       同样可能已经堆了空壳（历史加载、异常回放路径都会留下），不能被 `alive.length <= keep`
       挡住。 */
    pruneOrphanMessageContainers();
    if (alive.length <= keep) return;
    alive.sort(function (a, b) { return (b.lastActiveAt || 0) - (a.lastActiveAt || 0); });
    var candidates = chatVisible ? alive.slice(keep) : hidden;
    for (var i = 0; i < candidates.length; i++) {
        var sess = candidates[i];
        // 排序后、实际清理前再查一次，覆盖回调期间开始的后台流/replay。
        if (sessionDomIsActive(sess, sess.sessionId)) continue;
        if (chatVisible && sess.sessionId === activeSessionId) continue;
        releaseSessionDom(sess, sess.sessionId);
        /* 统一出口内的既有清理锚点：discardSessionStreamMd(sess)、
           discardAttachmentMetaSession(sess.sessionId)、disposePreviewIframes(sess.container)，
           以及 sess._fchHosts = {}; / sess._fchCards = {};。保留在此便于内存契约定位调用关系。 */
    }
    /* 【2026-12-30 用户报障 · 内容区下方大片空白】
       释放只清空容器内容，容器节点仍挂在 #messagesWrap 上。被淘汰的会话若是**活动会话**
       （上方的 continue 正是为它保留的），它的容器就停在「空 + 参与布局」——
       .messages-inner 自带 padding:28px 24px 12px，一个空壳恒占 40px，且按 DOM 顺序排在
       仍在显示的会话内容之后，用户看到的就是「内容区下面空一大片」。
       CSS 侧已有 `:empty` 守卫兜底；这里再把已释放的容器显式收起来，语义与既有
       「setActiveSession 靠 .show() 显形」一致，且不依赖样式表是否已热载。 */
    for (var sid2 in sessionMap) {
        if (!sessionMap.hasOwnProperty(sid2)) continue;
        var shell = sessionMap[sid2];
        if (!shell || !shell.container) continue;
        if (shell.container && isVisuallyEmptyShell(shell.container) && !shell.isStreaming
                && !shell._replaying && sid2 !== activeSessionId) {
            try { $(shell.container).hide(); } catch (eShell) { /* 纯展示兜底，失败不阻断淘汰 */ }
        }
    }
}

/* 清扫 #messagesWrap 里「不属于任何会话」的游离容器。
   实测（2026-12-30，本机 CDP）：#messagesWrap 下 25 个 .messages-inner，其中 13 个处于
   「参与布局且 childNodes=0」状态，每个靠 padding:28px 24px 12px 占 40px，合计 520px
   空白堆在活动会话内容之后 —— 这就是用户截图里内容区下方那片空白。
   ⚠ 来源只确认到「不属于任何 sessionMap 条目」这一层，具体是哪条路径留下的没有实测到调用栈，
   故本函数对任何来源一视同仁，不做来源假设。
   ⚠ 只摘「已经没人引用」的节点：刚 new SessionState 出来、还没写进 sessionMap 的容器
   （openTurn 就是这么用的）在登记完成前会被误判成孤儿，因此清扫**只摘空壳**（childNodes=0），
   有内容的节点一律不碰 —— 宁可不摘，也不动正在承载内容的 DOM。
   定时任务宿主（#scheduledRunView）与懒加载临时容器都自带 id / 标记，必须放行，不能误删。
   CSS 侧 `.messages-wrap > .messages-inner:empty:not(#scheduledRunView)` 是同一意图的纯样式兜底，
   两者互补：这里摘节点，样式表兜住「摘不掉 / 还没轮到清扫」的窗口。 */
function pruneOrphanMessageContainers() {
    if (typeof messagesWrap === 'undefined' || !messagesWrap || !messagesWrap.children) return 0;
    var registered = [];
    for (var sid in sessionMap) {
        if (!sessionMap.hasOwnProperty(sid)) continue;
        var s = sessionMap[sid];
        if (s && s.container) registered.push(s.container);
    }
    var removed = 0;
    var kids = Array.prototype.slice.call(messagesWrap.children);
    for (var i = 0; i < kids.length; i++) {
        var el = kids[i];
        if (!el || el.nodeType !== 1) continue;
        if (!el.classList || !el.classList.contains('messages-inner')) continue;
        if (el.id === 'scheduledRunView') continue;
        if (el.getAttribute && el.getAttribute('data-lazy-turn-temp') === '1') continue;
        if (registered.indexOf(el) >= 0) continue;
        /* 只摘空壳：有内容却没登记的节点可能正处在「刚建好、还没写进 sessionMap」的窗口里，
           摘掉会丢正文。空白问题只由空壳造成，不必为它冒丢内容的风险。 */
        if (!isVisuallyEmptyShell(el)) continue;
        try {
            if (el.parentNode) el.parentNode.removeChild(el);
            removed++;
        } catch (ePrune) { /* 摘不掉就留着，由 CSS :empty 守卫继续兜底 */ }
    }
    return removed;
}
window.pruneOrphanMessageContainers = pruneOrphanMessageContainers;

/* ===== Per-Session Input Draft =====
   输入框与附件区都是全局单例 DOM，而会话是多路的：不按会话存取草稿，在 A 输入到一半切到 B，
   内容会跟着显示在 B，且切回 A 也回不来。
   约定：chatInput 始终持有 activeSessionId 的草稿——切走时存回原会话，切入时取出目标会话的。
   欢迎页文本不走按会话草稿：输入框是常驻 DOM，hide/show 不丢值，未发送内容天然保留，
   只在发送消费后清空（clearInput(fromWelcome)）。
   欢迎页附件另走全局槽 welcomeDraftFiles：pendingFiles 是全局单例，切会话时会被存进
   「欢迎页临时会话」的 draftFiles 孤儿化，故在模式切换边界显式 stash/restore（见下）。

   注：不能按 inChatMode 判断该读哪个输入框——switchToWelcomeMode 先置 inChatMode=false 再调
   setActiveSession，此时读到的会是欢迎框而非离开会话的真实草稿。 */

/* 草稿保留上限（分两档，因为两类草稿的内存量级差一个数量级）：
   - 附件（draftFiles）：持有 File 与 base64 dataUrl，单会话可达数 MB（最多 10 个附件），
     是真正的内存大头，只保留最近几个会话。
   - 文本（draft）：单条上限 64 KiB（超过即在发送时折叠为 TXT 附件，见
     LONG_INPUT_THRESHOLD_BYTES），为省几 KB 就静默吐掉用户打了一半的字得不偿失；
     给个显著更大的上限做兵底，保证总量有界（最坏约 30 × 64 KiB ≈ 2 MB）。 */
var KEEP_DRAFT_FILE_SESSIONS = 5;
var KEEP_DRAFT_TEXT_SESSIONS = 30;

function saveSessionDraft(sess) {
    if (!sess || !chatInput) return;
    sess.draft = chatInput.value;
    if (typeof pendingFiles === 'undefined') return;
    sess.draftFiles = pendingFiles.length > 0 ? pendingFiles.slice() : null;
}

function restoreSessionDraft(sess) {
    if (!sess || !chatInput) return;
    chatInput.value = sess.draft || '';
    autoResize(chatInput);
    // 补全弹层是按旧输入内容算出来的，换了草稿就失效，不收会跟着悬在新会话上
    if (typeof hideCmdComplete === 'function') hideCmdComplete();
    if (typeof pendingFiles === 'undefined') return;
    // 保持 pendingFiles 数组本身的引用不变（多处模块直接读写它），只换内容
    pendingFiles.length = 0;
    var df = sess.draftFiles;
    if (df) {
        for (var i = 0; i < df.length; i++) pendingFiles.push(df[i]);
    }
    if (typeof renderAttachments === 'function') renderAttachments();
}

/* 只释放草稿附件中的 File/dataUrl 大对象（保留文本） */
function releaseSessionDraftFiles(sess) {
    if (!sess || !sess.draftFiles) return;
    for (var i = 0; i < sess.draftFiles.length; i++) {
        if (typeof releaseAttachmentData === 'function') releaseAttachmentData(sess.draftFiles[i]);
    }
    sess.draftFiles = null;
}

/* 释放某会话的全部草稿（会话被删除时用） */
function releaseSessionDraft(sess) {
    if (!sess) return;
    releaseSessionDraftFiles(sess);
    sess.draft = '';
}

/* ===== Welcome-page Attachment Draft =====
   欢迎页输入区可见期间（welcomeFilesActive），pendingFiles 归属欢迎页；离开欢迎页
   （切会话/发送/新建对话）前 stash 进槽，回欢迎页时 restore，避免被 setActiveSession
   存进临时会话 draftFiles 后孤儿化回收。
   槽仅在「已 stash」态非空（此时 welcomeFilesActive 必为 false），两态互斥，保证同一批
   附件对象不同时被槽与某会话 draftFiles 持有而被 pruneSessionDrafts 误释放。 */
var welcomeDraftFiles = null;
var welcomeFilesActive = false;

function stashWelcomeDraftFiles() {
    if (!welcomeFilesActive) return;
    welcomeFilesActive = false;
    if (pendingFiles.length === 0) return;
    releaseWelcomeDraftFiles();
    welcomeDraftFiles = pendingFiles.slice();
    pendingFiles.length = 0;
    if (typeof renderAttachments === 'function') renderAttachments();
}

function restoreWelcomeDraftFiles() {
    if (!welcomeDraftFiles) return;
    pendingFiles.length = 0;
    for (var i = 0; i < welcomeDraftFiles.length; i++) pendingFiles.push(welcomeDraftFiles[i]);
    welcomeDraftFiles = null;
    welcomeFilesActive = true;
    if (typeof renderAttachments === 'function') renderAttachments();
}

function releaseWelcomeDraftFiles() {
    if (!welcomeDraftFiles) return;
    for (var i = 0; i < welcomeDraftFiles.length; i++) {
        if (typeof releaseAttachmentData === 'function') releaseAttachmentData(welcomeDraftFiles[i]);
    }
    welcomeDraftFiles = null;
}

/* 草稿 LRU 回收：与 evictInactiveSessions 分开实现，因为后者会跳过「容器为空」的会话
   （`container.children.length === 0` 直接 continue），而只输入过未发送的会话恰好就是空容器，
   放在那里会永远收不掉。 */
function pruneSessionDrafts() {
    var withFiles = [];
    var withText = [];
    for (var sid in sessionMap) {
        if (!sessionMap.hasOwnProperty(sid)) continue;
        var s = sessionMap[sid];
        if (!s || sid === activeSessionId) continue;   // 当前会话的草稿正显示在输入框里，不能动
        if (s.draftFiles) withFiles.push(s);
        if (s.draft) withText.push(s);
    }
    function byRecencyDesc(a, b) { return (b.lastActiveAt || 0) - (a.lastActiveAt || 0); }
    // 先回收附件（大头），文本单独保留：只掉附件的会话，切回去文字仍在
    if (withFiles.length > KEEP_DRAFT_FILE_SESSIONS) {
        withFiles.sort(byRecencyDesc);
        for (var i = KEEP_DRAFT_FILE_SESSIONS; i < withFiles.length; i++) {
            releaseSessionDraftFiles(withFiles[i]);
        }
    }
    if (withText.length > KEEP_DRAFT_TEXT_SESSIONS) {
        withText.sort(byRecencyDesc);
        for (var k = KEEP_DRAFT_TEXT_SESSIONS; k < withText.length; k++) {
            withText[k].draft = '';
        }
    }
}

function setActiveSession(sessionId) {
    // 撤掉「不属于新活动会话」的历史加载覆盖层：切回已缓存会话不会再发
    // loadMessages，没有 show/hide 配对，旧会话的骨架/失败卡必须在此收口。
    // typeof 守卫：app-base 先于 app-history 装载（定义纪律同 syncQuestionCard）。
    if (typeof window.dismissHistoryLoadingExcept === 'function') window.dismissHistoryLoadingExcept(sessionId);
    // 同会话重复激活（发送、selectSession、初始化都会触发）不能走草稿交换：
    // 那是无谓的 renderAttachments 重建，也会白白作废正在读取的附件回调。
    var switching = (sessionId !== activeSessionId);
    if (activeSessionId && sessionMap[activeSessionId]) {
        $(sessionMap[activeSessionId].container).hide();
        // 切走前把输入框内容存回原会话，切回来才能原样恢复
        if (switching) saveSessionDraft(sessionMap[activeSessionId]);
    }
    var sess = getOrCreateSession(sessionId);
    if (switching) {
        // 使切换途中到达的 FileReader 回调失效，避免上一个会话正在读取的附件落进新会话
        if (typeof _pendingFilesVersion !== 'undefined') _pendingFilesVersion++;
        restoreSessionDraft(sess);
    }
    $(sess.container).show();
    sess.lastActiveAt = Date.now();
    activeSessionId = sessionId;
    /* 【切回会话重建批次限高窗 · 2026-11-25 用户报障「切到别的任务再切回来，没有限高，
       过一会儿才恢复」】切走期间容器 display:none：批次窗的周期重量（ticker 每秒对全部
       windowed 盖子 refreshWindow）在隐藏态量到零几何，旧实现据此 overflow=0 →
       teardownWindow 把限高窗拆掉；切回后无任何重建入口，直到下一个工具事件
       noteProcessInsert 才重建（即「等过一会儿才恢复」）。模块侧已加隐藏链守卫
       （refreshWindow 隐藏态不量测不拆窗，hiddenFromRoot）；此处再补一道：会话重新
       可见时立即对全部 open 批次盖子重建限高窗，双保险覆盖其他零几何路径拆窗的历史态。
       typeof 守卫：app-base 先于 app-turn-display 装载（同 syncQuestionCard 纪律）；
       空容器/无批次时 refreshWindowsIn 幂等 no-op；纯展示增强失败静默。 */
    if (switching && typeof window.GourdTurnDisplay === 'object'
            && window.GourdTurnDisplay && typeof window.GourdTurnDisplay.refreshWindowsIn === 'function') {
        try { window.GourdTurnDisplay.refreshWindowsIn(sess.container); } catch (eWin) { /* 展示增强静默 */ }
    }
    // 结构化问答卡归属活动会话：切换即按新会话状态重建/隐藏（切回时由回放重建）
    if (typeof syncQuestionCard === 'function') syncQuestionCard();
    SESSION_ID = sessionId;
    isStreaming = sess.isStreaming;
    userScrolledUp = false;
    // 队列 chip/面板的渲染归属活动会话：切走后残留的是上一会话的队列数，
    // 必须按新会话重新拉取渲染（否则「幽灵计数」跨会话显示，误以为每个对话都有队列）。
    // force 绕过 messageQueue.caches——缓存里可能还是上一个会话或本会话的过期快照。
    // app-ui.js 晚于本文件加载，运行期已就绪；typeof 守卫对齐 syncQuestionCard 的调用模式。
    if (typeof window.updateMessageQueueUI === 'function') window.updateMessageQueueUI({ force: true });
    // 切会话必须释放可能残留的视口锚锁（上一个会话的翻页还在飞行中就切走），
    // 否则新会话的自动滚到底部会被锁死，表现为流式输出不跟随。
    if (typeof releaseScrollAnchor === 'function') releaseScrollAnchor();
    if (isStreaming) setBtnStopMode();
    else setBtnSendMode();
    // 清除 messagesWrap 中所有残留的加载按钮（按钮是 messagesWrap 直接子元素，不属于 sess.container，
    // 切会话时不会被 hide，需主动清除；后续 updateLoadMoreBtn 按需重建当前会话的按钮）
    $(messagesWrap).find('.chat-load-more-wrapper').remove();
    // 仅统一前缀（work-）的会话才刷新模型选择器（旧前缀残留 id 跳过，避免误建会话目录）
    if (typeof modelsLoaded !== 'undefined' && modelsLoaded) {
        if (sessionId && sessionId.indexOf('work-') === 0) {
            refreshSessionModel(sessionId);
        }
    }
    // 按会话恢复上下文指示器（该会话有历史用量则回填，否则清空）
    if (typeof restoreContextIndicator === 'function') restoreContextIndicator(sess);
    else if (typeof resetContextIndicator === 'function') resetContextIndicator();
    // 任务执行会话的运行参数提示条（scheduled 任务）：按新活动会话重建/隐藏
    if (typeof renderScheduledRunBanner === 'function') renderScheduledRunBanner();
    /* 任务监控右栏按会话展示数据：切换活动会话必须立即通知它重拉。
       WHY 挂在这里：setActiveSession 是全部会话切换入口的唯一汇聚点
       （侧栏 selectSession / openSessionById / 流式回跳 / 视图恢复共 8 处调用），
       而监控面板自身的刷新触发只有「打开时 / workspace:changed / 6s 轮询」——
       workspace:changed 仅在工作区真变化时派发，同工作区内切会话不派发，
       面板只能干等轮询 tick（0-6s 均匀分布、均值 3s）：用户报障「切会话后
       监控内容等 2-3 秒才刷新」的根因。事件驱动后切会话即刷新（<300ms）。
       同 updateMessageQueueUI 纪律：typeof 守卫（app-task-monitor 晚于本文件装载）。 */
    if (switching && typeof window.refreshTaskMonitor === 'function') window.refreshTaskMonitor();
    /* 右栏「后台任务」分区归属活动会话：切会话即按新会话任务表重绘（app-bg-tasks 晚于本文件装载，
       typeof 守卫同纪律）。 */
    if (switching && window.GourdBgTasks && typeof window.GourdBgTasks.refresh === 'function') {
        try { window.GourdBgTasks.refresh(); } catch (eBg) { /* 纯展示增强失败静默 */ }
    }
    // 切换完成后回收较早会话的 DOM 与草稿（当前会话已置为 active，不会被误淘汰）
    evictInactiveSessions();
    pruneSessionDrafts();
    // 标题栏「当前任务名」随活动会话切换即时刷新（typeof 守卫：本文件先于它装载）
    if (typeof window.renderTitlebarTask === 'function') window.renderTitlebarTask();
    /* 右侧导航刻度带归属活动会话：切会话后必须按新会话的消息集合重建。
       与旧「输入历史浮层」的差别：浮层要【收起】（它里面是上一个会话的内容，误点会把
       别处文本灌进输入框）；刻度带只需【重建】——它按 activeSessionId 取数据，
       会话没有用户消息时重建结果天然是隐藏态。 */
    if (typeof window.refreshHistoryRail === 'function') window.refreshHistoryRail(true);
}

/* ===== 任务执行会话的运行参数提示条 =====
   背景：定时任务的模型/思考/上下文/权限是 transient 的，仅为该任务的自动执行生效，
   刻意不写入会话上下文（避免污染用户前台选择）。因此执行会话的 composer 展示的是
   会话自己的值，用户会误以为「任务参数没生效/对不上」。本提示条在打开执行会话时
   显式展示任务运行参数，并注明“仅任务自动执行使用”。

   数据由 app-automation.js 打开执行对话时经 setScheduledRunBanner 注入；按 sessionId 存储，
   切走再切回仍能恢复；会话本身在侧栏直接打开时未注入则不显示。 */
var scheduledRunBannerBySession = {};

/** 登记某会话的任务运行参数（覆盖式），若该会话正活动则立即重绘。 */
function setScheduledRunBanner(sessionId, info) {
    if (!sessionId || !info) return;
    scheduledRunBannerBySession[sessionId] = info;
    if (typeof activeSessionId !== 'undefined' && activeSessionId === sessionId) {
        renderScheduledRunBanner();
    }
}

/** 清除某会话的提示条（会话删除/任务删除后由调用方决定是否清理；幂等）。 */
function clearScheduledRunBanner(sessionId) {
    if (sessionId && scheduledRunBannerBySession[sessionId]) {
        delete scheduledRunBannerBySession[sessionId];
        if (typeof activeSessionId !== 'undefined' && activeSessionId === sessionId) {
            renderScheduledRunBanner();
        }
    }
}

/** 按当前活动会话渲染提示条（无数据则隐藏）。 */
function renderScheduledRunBanner() {
    var host = document.getElementById('scheduledRunBanner');
    if (!host) return;
    var info = (typeof activeSessionId !== 'undefined' && activeSessionId) ? scheduledRunBannerBySession[activeSessionId] : null;
    if (!info) {
        host.style.display = 'none';
        host.innerHTML = '';
        return;
    }
    var tFn = (window.GourdI18n && typeof window.GourdI18n.t === 'function') ? window.GourdI18n.t : null;
    function tt(key, fallback) {
        var v = tFn ? tFn.call(window.GourdI18n, key) : null;
        return (v && v !== key) ? v : fallback;
    }
    function esc(s) { return (typeof escapeHtml === 'function') ? escapeHtml(String(s == null ? '' : s)) : String(s == null ? '' : s); }

    var html = '';
    // 任务名（取证数据携带；旧注入路径无 name 时仅显示通用标题）
    var titleText = tt('settings.loop.run_banner_title', '任务运行参数');
    if (info.name) titleText += ' · ' + info.name;
    html += '<span class="scheduled-run-banner-title">'
        + '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>'
        + esc(titleText) + '</span>';

    // 模型：任务指定优先，未指定显示「默认模型」。
    // 【字段契约 2026-10-17 review 修复】取证端点 /web/chat/scheduled-run 输出键是 model
    // （WebController#scheduledRunEvidenceFromContext 与旧快照派生路径同键）；旧实现误读
    // 早期任务定义注入链路的残留字段名 modelName → 模型栏恒显「默认模型」。
    html += '<span class="scheduled-run-tag">' + esc(tt('settings.loop.run_banner_model', '模型')) + ': <b>'
        + esc(info.model || tt('history.default_model', '默认模型')) + '</b></span>';

    // 思考：未指定显示「默认」
    if (info.thinkingDepth && String(info.thinkingDepth).toLowerCase() !== 'auto') {
        html += '<span class="scheduled-run-tag">' + esc(tt('settings.loop.run_banner_thinking', '思考')) + ': <b>'
            + esc(info.thinkingDepth) + '</b></span>';
    } else {
        html += '<span class="scheduled-run-tag">' + esc(tt('settings.loop.run_banner_thinking', '思考')) + ': <b>'
            + esc(tt('settings.loop.run_banner_default', '默认')) + '</b></span>';
    }

    // 上下文：未指定显示「默认」
    var ctxLabel = '';
    if (info.contextLength && typeof window.GourdModelSelector !== 'undefined' && GourdModelSelector.contextLengthLabel) {
        ctxLabel = GourdModelSelector.contextLengthLabel(info.contextLength);
    } else if (info.contextLength) {
        ctxLabel = String(info.contextLength);
    }
    html += '<span class="scheduled-run-tag">' + esc(tt('settings.loop.run_banner_context', '上下文')) + ': <b>'
        + esc(ctxLabel || tt('settings.loop.run_banner_default', '默认')) + '</b></span>';

    // 权限：null=跟随会话（未见即显“默认权限”同款文案前缀）；full 高亮警示
    var mode = info.accessMode ? String(info.accessMode).toLowerCase() : '';
    var modeLabel, modeCls = '';
    if (mode === 'full') {
        modeLabel = tt('settings.loop.access_full', '完全访问');
        modeCls = ' is-full';
    } else if (mode === 'default') {
        modeLabel = tt('settings.loop.access_default', '默认权限');
    } else {
        modeLabel = tt('settings.loop.access_mode_default', '默认（跟随会话）');
    }
    html += '<span class="scheduled-run-tag' + modeCls + '">' + esc(tt('settings.loop.access_mode', '权限档位')) + ': <b>'
        + esc(modeLabel) + '</b></span>';

    html += '<span class="scheduled-run-banner-note">' + esc(tt('settings.loop.run_banner_desc', '仅用于该任务的自动执行，不影响本会话手动对话')) + '</span>';

    host.innerHTML = html;
    host.style.display = 'flex';
}

window.setScheduledRunBanner = setScheduledRunBanner;
window.clearScheduledRunBanner = clearScheduledRunBanner;
window.renderScheduledRunBanner = renderScheduledRunBanner;

function deactivateSession() {
    if (activeSessionId && sessionMap[activeSessionId]) {
        $(sessionMap[activeSessionId].container).hide();
        // 与 setActiveSession 对齐：startFreshSession 会先 deactivate 再激活新会话，
        // 不在这里存一次，离开会话的草稿就丢了
        saveSessionDraft(sessionMap[activeSessionId]);
    }
    activeSessionId = null;
    // 结构化问答卡归属活动会话：离开即隐藏（切回时由回放重建）
    if (typeof syncQuestionCard === 'function') syncQuestionCard();
    isStreaming = false;
    setBtnSendMode();
    /* 标题栏「当前任务名」：本函数把 activeSessionId 置 null 后即处于「无活动会话」
       态，标题必须随之消失。缺这一行时走「离开会话→欢迎页」路径会残留上一个会话名
       （typeof 守卫同上方 syncQuestionCard：app-titlebar-task 晚于本文件装载）。 */
    if (typeof window.renderTitlebarTask === 'function') window.renderTitlebarTask();
    // 离开会话＝无活动会话，刻度带随之隐藏（refreshHistoryRail 内部按 activeSessionId 判定）
    if (typeof window.refreshHistoryRail === 'function') window.refreshHistoryRail(true);
}

/* ===== Helpers ===== */
/* 文件线性图标：内联 SVG 以 currentColor 跟随主题色；📎 emoji 在深色主题/无 emoji 字体下
   渲染为黑框轮廓字形，与芯片样式冲突，故弃用 */
function fileIconSvg(size) {
    var s = size || 14;
    return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 16 16" fill="none" aria-hidden="true">'
        + '<path d="M4 1.5h4.75L12.5 5.75V13.5a1 1 0 01-1 1H4a1 1 0 01-1-1V2.5a1 1 0 011-1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/>'
        + '<path d="M8.75 1.5v4.25H12.5" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';
}

/* 滚动意图判定与统一置底（唯一的 messagesWrap 外层滚动入口）
   抖动教训（三条，缺一不可）：
   1) 调度期预清 userScrolledUp（旧 `if (force) userScrolledUp = false;`）会让调度与落地
      之间夹进的上滚被残留帧覆盖 → 往复抖动。复位点必须挪到「落地成功之后」。
   2) 不要用时间窗滤除程序性 scroll 事件：连续输出时每个 chunk 都在刷新窗口，窗口恒常开启，
      会把用户滚轮的真实事件一并吞掉，userScrolledUp 永远置不起来 → 跟随停不下来，抖动依旧。
      程序性置底把视口放到底部，gap≈0，裸判自然得出 false，无需任何过滤。
   3) userScrolledUp 需要一条可靠复位通道：force 置底（showThinking / Scheduled 注入 / 历史跳转）
      落地后立即复位，否则标志停在 true，人在底部却不再跟随。
   另：滚动请求带 generation，被更新一世的请求取代后，旧世代挂起帧一律作废。 */
var _scrollGen = 0;
$(messagesWrap).on('scroll', function() {
    // 裸判：程序置底后 gap≈0 自然得 false，不需要来源过滤（过滤会误吞用户事件）
    var gap = messagesWrap.scrollHeight - messagesWrap.scrollTop - messagesWrap.clientHeight;
    userScrolledUp = gap > 80;
});
function scrollToBottom(force) {
    if (isScrollAnchorHeld()) return;
    if (!force && userScrolledUp) return;
    // 同一时间只保留最新一代请求：被更新世代取代的挂起帧一律作废，
    // 杜绝「用户上滚 → 被残留帧拉回 → 再上滚」的往复抖动
    var gen = ++_scrollGen;
    // 两帧共用同一守卫：落地前复查锚定锁与用户意图，
    // 调度到落地之间发生的上滚不会被残留帧覆盖；不用 applied 去重——
    // 第二帧若内容高度已稳定且不在底部需再次修正（同值赋值浏览器为 no-op，不产生多余 scroll 事件）
    var applyIfAllowed = function() {
        if (isScrollAnchorHeld() || (!force && userScrolledUp)) return;
        messagesWrap.scrollTop = messagesWrap.scrollHeight;
        // 落地后复位：此刻视口确实在底部，标志与实际位置保持一致。
        // force 路径尤其依赖这里 —— 否则标志永久停在 true，后续非 force 帧全被入口挡掉。
        userScrolledUp = false;
    };
    requestAnimationFrame(function() {
        if (gen !== _scrollGen) return;
        applyIfAllowed();
        // 内容高度可能跨帧变化（图片/Mermaid/代码块），下一帧复查后再修正
        requestAnimationFrame(function() {
            if (gen !== _scrollGen) return;
            applyIfAllowed();
        });
    });
}
/* ===== 视口锚定锁（历史向上翻页期间禁用一切自动滚动） =====
   向上翻页时用户明确在读旧内容，而此时任务可能仍在运行：回放缓冲排空会补发实时帧。
   done 帧本身已改为非 force（见 finishStream），但 force 调用者仍在（showThinking /
   Scheduled 注入的 user_input / 历史跳转），force 语义会无视 userScrolledUp 直接把视口拽到底部，
   正是「往上拉后位置乱跳」的元凶。翻页窗口内统一挂锁屏蔽。
   锁带安全阀定时器：请求失败等异常路径没走到 release 时，不会永久锁死自动滚动。 */
var _scrollAnchorHold = false;
var _scrollAnchorHoldTimer = null;
function holdScrollAnchor(maxMs) {
    _scrollAnchorHold = true;
    if (_scrollAnchorHoldTimer) clearTimeout(_scrollAnchorHoldTimer);
    _scrollAnchorHoldTimer = setTimeout(releaseScrollAnchor, maxMs || 8000);
}
function releaseScrollAnchor() {
    _scrollAnchorHold = false;
    if (_scrollAnchorHoldTimer) { clearTimeout(_scrollAnchorHoldTimer); _scrollAnchorHoldTimer = null; }
}
function isScrollAnchorHeld() { return _scrollAnchorHold; }

/* ===== 具名持有（谁加锁谁解锁）=====
   【codereview 2026-12-19 · P1】上面这把锁是**全局单例且无主**：任何持有者都能被后来者
   覆盖定时器，任何调用方 release 都会把**别人**的锁一起放掉。已存在多来源共用同一把锁
   （历史向上翻页 loadMoreMessages、内容区单次执行记录 app-scheduled-runs-monitor），一旦某个
   来源在收口时无条件 release，就会把另一个来源仍在生效的锁提前放掉 —— 表现为「正在往上
   翻历史时视口突然被流式拽到底部」。

   具名 API 只解决一件事：**不是自己加的锁，绝不放**。
     · preHeld：加锁那一刻锁是否已被别人持有。是 → 收口时直接放手（不 release），因为
       release 会连带放掉那位持有者的锁；
     · 多来源并存时，谁最后放手谁才真正 release。
   ⚠ 残余（不修，勿在注释里虚报已彻底解决）：老调用方仍用无主 API，若它在具名持有期间
   调 releaseScrollAnchor()，本具名锁会一起被放掉。要根治需把老调用方全部迁到具名 API，
   那是独立改动，本轮不做。 */
var _scrollAnchorOwners = {};
function holdScrollAnchorAs(owner, maxMs) {
    if (!owner) { holdScrollAnchor(maxMs); return; }
    if (_scrollAnchorOwners[owner]) { holdScrollAnchor(maxMs); return; }
    _scrollAnchorOwners[owner] = { preHeld: _scrollAnchorHold };
    holdScrollAnchor(maxMs);
}
function releaseScrollAnchorAs(owner) {
    if (!owner) { releaseScrollAnchor(); return; }
    var rec = _scrollAnchorOwners[owner];
    if (!rec) return;                        // 不是自己加的锁：绝不放
    delete _scrollAnchorOwners[owner];
    for (var k in _scrollAnchorOwners) return; // 还有别的具名持有者：不动
    if (rec.preHeld) return;                  // 加锁前就有别人持有：不是我们的锁，放手即可
    releaseScrollAnchor();
}

/* ===== 渲染落点（render target） =====
   sess.container 的语义恒定：永远是该会话挂在文档里的真实消息容器。任何时候都可以安全地
   用它做滚动计算、相对定位（「加载更多」按钮是它的前兄弟节点）、存在性检查与整体清空。

   历史回放需要先把大批 DOM 建在游离的临时容器里、再一次性移入真实容器（避免逐条 append
   触发几百次 layout）。旧实现的做法是回放期间把 sess.container 整个替换成临时 div、结束再
   换回，这让「容器」在一段时间内既不是真实容器、也不在文档中，代价是两类严重缺陷：
     1) 回放一旦被打断（分片 rAF 被 resetStreamState 取消、或回放中途抛异常），替换永不回滚，
        sess.container 就永久指向那个孤儿节点。此后所有渲染都写进看不见的地方，后端照常推流，
        界面却再也不更新——即「任务一直在执行中，但没有后续消息展示」。
     2) 依赖真实容器语义的逻辑（updateLoadMoreBtn 的 document.contains 与 .prev()、会话判空、
        异常兜底清空半成品）在整个回放窗口内静默失效。

   现在容器字段不动，另设 sess.renderTarget 显式表达「这一刻新节点该落在哪」：回放期指向临时
   容器，平时为 null。渲染类代码一律经 renderRoot(sess) 取落点，真实容器语义的代码继续直接用
   sess.container。两种语义不再共用一个字段，回放中断也就不可能再让界面僵死。*/
function renderRoot(sess) {
    if (!sess) return null;
    return sess.renderTarget || sess.container;
}

/* 当前是否正在把内容渲染进游离的临时容器（即回放进行中）。
   面向用户可见区域的副作用（滚动跟随等）在这种时候必须跳过：节点还没进文档，
   滚动既无意义又会打断用户正在看的位置。 */
function isDetachedRenderTarget(sess) {
    return !!(sess && sess.renderTarget && sess.renderTarget !== sess.container);
}

/* 节点归属会话：全局委托（app-event-delegate.js）拿到一个卡/按钮后要反查它属于哪个会话。
   必须同时认真实容器与**回放期的游离渲染落点**：回放把整页先建在 tempDiv 里，
   只查 container 会在回放窗口内一律反查失败（点击/滚动判定静默失灵）。
   命中顺序：活动会话优先（绝大多数交互都发生在它身上，省掉全表扫描），
   其余按 sessionMap 遍历；用 DOM contains 判定，天然覆盖智能体卡体内的嵌套卡。 */
function sessionOfNode(node) {
    if (!node || typeof sessionMap === 'undefined' || !sessionMap) return null;
    function owns(sess) {
        if (!sess) return false;
        var roots = [sess.container, sess.renderTarget];
        for (var i = 0; i < roots.length; i++) {
            var r = roots[i];
            if (r && (r === node || (r.contains && r.contains(node)))) return true;
        }
        return false;
    }
    var active = (typeof activeSessionId !== 'undefined' && activeSessionId) ? sessionMap[activeSessionId] : null;
    if (owns(active)) return active;
    for (var sid in sessionMap) {
        if (!Object.prototype.hasOwnProperty.call(sessionMap, sid)) continue;
        if (owns(sessionMap[sid])) return sessionMap[sid];
    }
    return null;
}
window.sessionOfNode = sessionOfNode;

/* ===== 流式管线异常留痕 =====
   帧分发链路（onmessage → applySequencedGateChunk → dispatchGateChunk → onWebChunk）上
   原本散布着数个 `catch (e) {}` 空捕获。它们的本意是「单帧出错不拖垮整条流」，方向没错，
   但空捕获把证据一起销毁了，于是留下一类无法排查的事故：

     done 帧在 dispatchGateChunk 的前置分支里处理完即 return，根本不经过 onWebChunk；
     而正文/思考/工具帧全部走 onWebChunk。一旦某个渲染状态损坏使 onWebChunk 稳定抛异常，
     内容帧被逐条静默丢弃，done 却畅通无阻 —— 界面定格在中途、停止按钮却正常复位成发送态，
     控制台一行日志都没有。事故会话 work-mub8ph5g 即是此形态：后端跑完 12 分钟约 370 帧，
     界面停在一个空白思考框上。

   故统一走本函数：仍然不让异常上抛（保持「不崩主流程」语义不变），但必须留下现场。
   同一 where 只详细打印首次（含堆栈），其后仅累加计数，避免高频帧把控制台刷爆。 */
var streamPipelineErrorStats = {};
function reportStreamPipelineError(where, err, chunk) {
    try {
        var stat = streamPipelineErrorStats[where];
        if (!stat) stat = streamPipelineErrorStats[where] = { count: 0, firstAt: Date.now(), lastErr: null };
        stat.count++;
        stat.lastAt = Date.now();
        stat.lastErr = err;
        // 帧身份信息是定位的关键：出事那一帧的 type/seq 决定了该去看哪条渲染分支
        var id = chunk
            ? (chunk.type || '?') + ' seq=' + (chunk.eventSeq || '-')
                + (chunk.toolName ? ' tool=' + chunk.toolName : '')
                + (chunk.runId ? ' run=' + String(chunk.runId).slice(0, 8) : '')
            : '(no chunk)';
        if (stat.count === 1) {
            console.error('[stream-pipeline] ' + where + ' 处理帧失败: ' + id, err);
            if (err && err.stack) console.error(err.stack);
        } else if (stat.count === 5 || stat.count % 50 === 0) {
            console.error('[stream-pipeline] ' + where + ' 已累计失败 ' + stat.count + ' 帧（最近: ' + id + '）', err);
        }
    } catch (e) { /* 留痕本身绝不能成为新的故障源 */ }
}

/* 控制台自查入口：卡住时执行 gourdStreamDiag() 即可看到各环节的失败计数与最近一次异常。 */
function gourdStreamDiag() {
    var out = {};
    for (var k in streamPipelineErrorStats) {
        if (!streamPipelineErrorStats.hasOwnProperty(k)) continue;
        var s = streamPipelineErrorStats[k];
        out[k] = { count: s.count, firstAt: new Date(s.firstAt).toLocaleString(), lastAt: new Date(s.lastAt).toLocaleString(), lastErr: String(s.lastErr) };
    }
    if (!Object.keys(out).length) console.log('[stream-pipeline] 无异常记录');
    else console.table(out);
    return out;
}
if (typeof window !== 'undefined') window.gourdStreamDiag = gourdStreamDiag;

/* 中止进行中的历史回放并完整收尾。
   注意 resetStreamState 已不再负责取消回放分片（见其内注释）：只有真正要销毁或重建会话 DOM
   的路径（LRU 淘汰、删除会话）才应调用本函数。收尾必须同时做三件事，缺任何一件都会留下
   「后端在跑、界面不动」的僵死态：还原渲染落点、释放回放/缓冲门禁、排空已堆积的实时帧。
   半成品随临时容器一起丢弃——调用方本就要重建 DOM，下次进入会重新拉取。 */
function abortReplay(sess) {
    if (!sess) return false;
    /* rAF 句柄的清理放在门禁判定之前，且不受 _replaying 约束：正常收尾路径
       （replayDoneCore / finishReplayFallback）都是「释放门禁」与「清句柄」同步成对，
       但那是约定而非结构保证。将来若有路径只释放门禁却漏清句柄，残留的挂起帧会在容器
       被清空后继续往已摘除的节点渲染。提前无条件清理即可覆盖该情形，代价为零。 */
    if (sess._replayRafId) { cancelAnimationFrame(sess._replayRafId); sess._replayRafId = null; }
    // 返回值只表示「是否真的中止了一次进行中的回放」：非回放态必须原样返回 false，
    // 尤其不得误排空 _gateBuffer（那会把尚未轮到的实时帧提前喂给一个没有落点的会话）。
    if (!sess._replaying) return false;
    sess._replaying = false;
    sess._replayClock = null;
    sess._skipScroll = false;
    sess.renderTarget = null;
    sess._replayLoadingMore = false;
    /* 运行身份还原的**第三出口**。回放复用 onWebChunk，历史帧的 runId 会覆写
       activeRunId / currentRunId；replayDoneCore 与 finishReplayFallback 各自按闭包里的
       runIdentityBefore 还原，但中止路径（切会话 / 驱逐 / 门禁重建）走的是本函数，拿不到
       那个闭包。不在这里还原，被中止的会话就带着历史 runId 停在静止态，
       app-lazy-turn 的 shouldDetachRow / sweepContainer / restoreRow（均要求 !activeRunId）
       恒不成立 —— 过程 DOM 永不卸载，正是本次要修的内存高水位。
       判据与另两处一致：仍在跑就不动（实时帧的 runId 才是权威），否则回到回放前的值。 */
    var identityBefore = sess._replayRunIdentity;
    if (identityBefore && !sess.isStreaming) {
        sess.activeRunId = identityBefore.activeRunId;
        sess.currentRunId = identityBefore.currentRunId;
    }
    sess._replayRunIdentity = null;
    if (typeof releaseScrollAnchor === 'function') releaseScrollAnchor();
    if (typeof drainGateBuffer === 'function') drainGateBuffer(sess);
    return true;
}

/* opts.destroying=true：调用方紧接着就要销毁会话 DOM（evictInactiveSessions 的 $(container).empty()），
   此时必须全量清理子代理状态，不得保留任何活跃卡——理由见下方 clearAgentState 调用处的注释。 */
function resetStreamState(sess, opts) {
    // R2 修复：思考块引用被清空前，必须先走正规收敛（停 setInterval + 摘 .streaming 闪烁类）。
    // 旧实现直接把 thinkingBlockEl 置 null，DOM 上的闪烁动画与计时器就此失联：
    // 会话切换 / 中断等不经过 finishStream 的路径下，思考块会永久闪烁且计时器永久持有。
    // 必须放在 disposeSessionStreamMd 之前：收敛过程需要调用增量渲染器的 finish()。
    try {
        if (typeof finishThinkingBlockCore === 'function') finishThinkingBlockCore(sess, sess);
        if (typeof finishAgentThinkingBlock === 'function') finishAgentThinkingBlock(sess);
        // removeThinking 只做「首帧到达隐藏 + 停表」（2026-11-27 发送即时反馈改造），
        // 重置路径必须再走 purgeThinking【整行移除】：会话切换/中断等不经过 finishStream
        // 的路径若只调 remove，提示行会以隐藏态永久残留 DOM（节点与引用不释放）。
        if (typeof removeThinking === 'function') removeThinking(sess);
        if (typeof purgeThinking === 'function') purgeThinking(sess);
        if (typeof purgeInlineThinking === 'function') purgeInlineThinking(sess);
    } catch (e) { /* 收敛失败不应阻断状态重置 */ }
    // 相位一并复位，避免下一轮沿用上一轮的相位误报等待语义
    sess.phase = null;
    // 本轮进入流式的起点：看门狗在“尚无任何 chunk 事件”时用它判断是否已停摆
    sess._streamStartAt = Date.now();
    // lastEventAt 是上一轮遗留值，必须一并归零：停摆判定若短路取到它，
    // 会把「新 run 刚发起、服务端 running 尚为 false」的启动窗口误判为停摆而误砍。
    sess.lastEventAt = 0;
    // 先处置增量渲染器（取消挂起帧），再清空元素引用，避免会话切换后残留帧写入旧 DOM
    if (typeof disposeSessionStreamMd === 'function') disposeSessionStreamMd(sess);
    sess.currentBubbleEl = null;
    sess.pendingToolStarted = false;
    sess.completedActionIds = {};
    sess.reasonBuffer = '';
        sess.thinkingBlockEl = null;
        sess.thinkingBodyMdEl = null;
        sess.thinkingBodyWrapEl = null;
        sess.thinkingBuffer = '';
        sess.thinkingUserScrolledUp = false;
    // 交错思考复用窗口一并清零：跨轮/跨会话不得复用旧 run 的思考块（见 app-message.js ensureThinkingBlockCore）
    sess._lastFinishedThinkingBlockEl = null;
    sess._lastFinishedThinkingAt = 0;
    sess._lastThinkingRunId = null;
    sess._thinkingInterruptedByAction = false;
    if (sess.contentRafId) { cancelAnimationFrame(sess.contentRafId); sess.contentRafId = null; }
    if (sess.reasonRafId) { cancelAnimationFrame(sess.reasonRafId); sess.reasonRafId = null; }
    /* 回放分片链不能在这里取消——这正是「任务执行中但界面停止更新」的直接成因。
       回放按帧分片执行（每帧 50 事件，上万事件的会话要跑几百帧、十几秒），而本函数会被
       发送消息、静默命令、问答卡作答等多条路径无条件调用。旧实现在此
       cancelAnimationFrame(sess._replayRafId)，回放链一旦被掐断，replayDone 永不执行 →
       _replaying/_gateBuffering 门禁永不释放 → 后续实时帧全被扣在 _gateBuffer 里：
       后端照常推流、底部任务计数照常跳动，消息区却定格在最后一条。
       渲染落点与真实容器解耦后（见 renderRoot），回放继续跑不会污染实时流——它写进自己的
       临时容器，结束时整体移入。确需销毁回放的路径请显式调用 abortReplay。*/
    /* 清除智能体输出标记——但必须保留【卡片仍在文档中】的活跃子代理。
       本函数会被发消息、静默命令、问答卡作答等多条路径无条件调用，而这些动作都可能发生在
       子代理正跑的时候（子代理动辄跑几分钟）。旧实现在此全量清空 agentStates/agentCards，
       后果是两重的：
         1) resolveAgentState 对后续所有子代理帧返回 null → 内容全部漏进主对话，
            卡片内部再也不增加任何消息；
         2) agent_end 因 agentCards[agentId] 已不存在而进不了收卡分支，改去新建第二张卡，
            原卡的 .agent-status-icon.loading （infinite 动画）永远闪烁。
       合起来就是「只有状态标在闪、子智能体内部不再加载任何消息，而后台接口一直在调」。

       【destroying 必须由销毁方显式传入，不能靠「卡片已离开文档」自动兜底】
       evictInactiveSessions 的顺序是 resetStreamState() → $(container).empty()：调用本函数时
       卡片仍挂在文档上（会话容器即便 hide() 也在 document 内），isAgentStateAlive 恒为真 →
       活跃状态被留下；而 empty() 之后该会话不会再有第二次调用来回收它们，agentStates 就会
       长期钉住已摘除的卡片子树（连带 _streamMd.buf 全文）且思考计时器不停——正是
       clearAgentState 注释里警告的那类「清了 DOM 内存却不降」。
       回放路径无需在此传参：clearAgentState 内部按 sess._replaying 另行否决（见该函数注释）。 */
    if (typeof clearAgentState === 'function') {
        clearAgentState(sess, null, { keepActive: !(opts && opts.destroying) });
    }
}

function setBtnStopMode() {
    chatSendBtn.disabled = false;
    $(chatSendBtn).addClass('stop-mode');
    $(chatSendBtn).html('<div class="stop-icon"></div>');
    chatSendBtn.title = GourdI18n.t('base.stop_generating');
    setRunHintVisible(true);
}
function setBtnSendMode() {
    $(chatSendBtn).removeClass('stop-mode');
    $(chatSendBtn).html('<svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>');
    chatSendBtn.title = GourdI18n.t('base.send');
    chatSendBtn.disabled = false;
    setRunHintVisible(false);
}

/* ===== 任务执行中的输入提示 =====
   Enter 统一入队，Tab 恢复正常焦点导航；只切换输入框 placeholder，
   不再额外展示一排与输入提示重复的快捷键图标。 */
window._runHintVisible = false;
/* 问答挂起标志：app-message.js syncQuestionCard 按活动会话维护（存在未提交待答题 = true）。
   优先级高于运行态提示——问答挂起期会话不在 streaming，主输入框打字会被记为当前题答案。 */
window._questionPendingHint = false;
function setRunHintVisible(show) {
    show = !!show;
    window._runHintVisible = show;
    applyChatPlaceholder();
}

/* 按当前状态回填对话输入框 placeholder，优先级：问答挂起 > 任务执行中 > 空闲。
   注：data-i18n-placeholder 会在语言包就绪/切语言时被 i18n 无条件重写，
   所以这里不改 data-i18n-placeholder 属性，而是在 localeChanged 之后再跡一次。 */
function applyChatPlaceholder() {
    if (!chatInput || !window.GourdI18n) return;
    var key = 'app.placeholder_chat';
    if (window._questionPendingHint) key = 'app.placeholder_chat_question';
    else if (window._runHintVisible) key = 'app.placeholder_chat_running';
    chatInput.placeholder = GourdI18n.t(key);
}

// 语言包就绪 / 用户切语言后，i18n 会把 placeholder 重置回空闲态文案，在其之后重新应用执行态文案
document.addEventListener('i18n:localeChanged', applyChatPlaceholder);

// Input box height: by default auto-adapts to content (capped at 320px);
// after the user drags the top drag bar, el._manualH is written and switches to manual fixed height (double-click the drag bar to restore auto).
function autoResize(el) {
    if (el._manualH) { el.style.height = el._manualH + 'px'; return; }
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 320) + 'px';
}

function escapeHtml(str) {
    var div = $('<div>')[0];
    $(div).text(str);
    return div.innerHTML;
}

function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function formatMsgTime(ts) {
    if (!ts) return '';
    var d = new Date(typeof ts === 'number' ? ts : parseInt(ts));
    if (isNaN(d.getTime())) return '';
    var hh = String(d.getHours()).padStart(2, '0');
    var mm = String(d.getMinutes()).padStart(2, '0');
    var now = new Date();
    var sameDay = d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth()
        && d.getDate() === now.getDate();
    if (sameDay) return hh + ':' + mm;
    var yyyy = d.getFullYear();
    var MM = String(d.getMonth() + 1).padStart(2, '0');
    var dd = String(d.getDate()).padStart(2, '0');
    return yyyy + '-' + MM + '-' + dd + ' ' + hh + ':' + mm;
}

function getInputText() {
    if (inChatMode) return chatInput.value.trim();
    return welcomeInput.value.trim();
}
function clearInput(fromWelcome) {
    // chatInput 必清；welcomeInput 仅在本次发送源自欢迎页时清：
    // 欢迎页草稿现在要跨页保留，会话模式发送若连带清空，会把欢迎页未发送的草稿一起丢掉。
    // 欢迎页发送会先 switchToChatMode() 把 inChatMode 置为 true，按当前模式判断不了来源，
    // 须由调用方显式传入（sendMessage 在切换前捕获）。
    // Go through autoResize uniformly: if there is no manual height, revert to the default min-height; if there is, preserve the height selected by the user
    chatInput.value = '';
    autoResize(chatInput);
    // 技能小卡片随输入一起消费（发送链路已把其 id 注入 wire 文本）
    if (typeof clearSkillChips === 'function') clearSkillChips(fromWelcome);
    if (fromWelcome) {
        welcomeInput.value = '';
        autoResize(welcomeInput);
        // 发送已消费欢迎页附件（switchToChatMode 将其 stash 进槽），同步释放槽内大对象
        releaseWelcomeDraftFiles();
    }
    // 同步清掉当前会话的草稿，否则发送后切走再切回，已发送的内容会被再恢复出来
    if (activeSessionId && sessionMap[activeSessionId]) {
        sessionMap[activeSessionId].draft = '';
    }
}

/* ===== Toast Notification =====
   【2026-12-15 用户明令 · 全端禁 toast】用户报「我之前不是说了嘛，不要再展示这些提示消息了，
   怎么现在还是有」——排查确认：移动端早已按同一口径把 uni.showToast 全量清零（并有回归锁），
   但 PC 端这条 showToast 一直没清，PC 上所有操作反馈（开关切换、保存成功、校验失败……）
   都会在顶部弹一条 3 秒的横条。

   本函数保留**签名与全局名**（全仓约 200 个调用点分布在 20+ 个模块里，逐个删调用会漏、
   还会把「操作失败」这类分支改出空函数体），但实现降级为【只写控制台】：
   界面上不再产生任何 DOM。所有调用方的分支结构、return/rollback 语义完全不变。

   保留的两类弹窗（与移动端口径一致）：风险确认框（layer.open + .access-confirm）、
   二次确认框（layConfirm）。二者都不是「提示消息」，是用户必须做决定的门。
   回归锁：desktop/test/no-toast-policy.test.js（扫 ui/js 全仓，任何 DOM 构造都会判红）。 */
function showToast(message, type, duration) {
    if (typeof console !== 'undefined' && console.log) {
        console.log('[toast:' + (type || 'info') + '] ' + message);
    }
}

/* ===== Network Status Bar ===== */
var networkBar = null;
function showNetworkBar(type, message) {
    if (!networkBar) {
        networkBar = $('<div>')[0];
        $(networkBar).addClass('network-bar');
        $('body').append(networkBar);
    }
    $(networkBar).attr('class', 'network-bar show ' + type);
    $(networkBar).text(message);
}
function hideNetworkBar() {
    if (networkBar) {
        $(networkBar).attr('class', 'network-bar');
    }
}

/* ===== Layer Dialog Helpers ===== */
/* 统一用 layui layer 替代原生 confirm/alert，自动跟随主题。
   【桌面端规约】原生 confirm/alert/prompt 带浏览器来源抬头（如「localhost:4808 显示」），
   在桌面壳里是明显违和的网页语义，全仓禁用：layer 缺失（极端时序）时走下方 DOM 兜底，
   绝不回落原生对话框。 */
function getLayerRef() {
    if (typeof layer !== 'undefined' && layer) return layer;
    if (typeof layui !== 'undefined' && layui && layui.layer) return layui.layer;
    return null;
}

/* yesFn=确认回调；noFn=取消回调（可选，含 Esc/遮罩点击）。 */
function layConfirm(msg, yesFn, noFn) {
    var lay = getLayerRef();
    if (!lay) { fallbackConfirm(msg, yesFn, noFn); return; }
    var html = '<div class="kd-confirm">'
        + '<div class="kd-confirm-msg">' + escapeHtml(msg) + '</div>'
        + '<div class="kd-confirm-btns">'
         + '<button class="kd-btn kd-btn-cancel">' + GourdI18n.t('base.cancel') + '</button>'
         + '<button class="kd-btn kd-btn-ok">' + GourdI18n.t('base.confirm') + '</button>'
        + '</div></div>';
    var idx = lay.open({
        type: 1,
        content: html,
        title: false,
        closeBtn: 0,
        shade: 0.3,
        shadeClose: false,
        skin: 'kd-layer',
        area: 'auto',
        success: function(layero) {
            layero.find('.kd-btn-ok').on('click', function() {
                lay.close(idx);
                yesFn();
            });
            layero.find('.kd-btn-cancel').on('click', function() {
                lay.close(idx);
                if (typeof noFn === 'function') noFn();
            });
        }
    });
}

/* layAlert 与 fallbackAlert：同属「提示消息」，与 showToast 一并降级为只写控制台
   （用户明令全端禁 toast，见上方 showToast 注释）。签名与全局名保留：app-gitdiff / app-memory / app-model-settings / app-settings* 都有调用点。 */
function layAlert(msg) {
    if (typeof console !== 'undefined' && console.log) console.log('[alert] ' + msg);
}

/* ===== 无 layer 兜底（DOM 自建，样式复用 .kd-confirm / .kd-layer 令牌，跟随主题） =====
   单实例语义：同时只保留一个兜底确认框（后开者顶替前者，前者按取消处理），
   避免 layer 缺失时连点堆积多层遮罩。 */
var _fallbackConfirmEl = null;

function fallbackConfirm(msg, yesFn, noFn) {
    if (_fallbackConfirmEl) {
        var old = _fallbackConfirmEl;
        _fallbackConfirmEl = null;
        if (old && old.parentNode) old.parentNode.removeChild(old);
    }
    var overlay = document.createElement('div');
    overlay.className = 'kd-fallback-overlay';
    var box = document.createElement('div');
    box.className = 'kd-confirm';
    var msgEl = document.createElement('div');
    msgEl.className = 'kd-confirm-msg';
    msgEl.textContent = msg;
    var btns = document.createElement('div');
    btns.className = 'kd-confirm-btns';
    var cancelBtn = document.createElement('button');
    cancelBtn.className = 'kd-btn kd-btn-cancel';
    cancelBtn.textContent = GourdI18n.t('base.cancel');
    var okBtn = document.createElement('button');
    okBtn.className = 'kd-btn kd-btn-ok';
    okBtn.textContent = GourdI18n.t('base.confirm');
    btns.appendChild(cancelBtn);
    btns.appendChild(okBtn);
    box.appendChild(msgEl);
    box.appendChild(btns);
    overlay.appendChild(box);
    document.body.appendChild(overlay);
    _fallbackConfirmEl = overlay;
    function dismiss(run) {
        if (_fallbackConfirmEl === overlay) _fallbackConfirmEl = null;
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        document.removeEventListener('keydown', onKey, true);
        if (run) { if (typeof yesFn === 'function') yesFn(); }
        else if (typeof noFn === 'function') noFn();
    }
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); dismiss(false); }
        else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); dismiss(true); }
    }
    document.addEventListener('keydown', onKey, true);
    okBtn.addEventListener('click', function () { dismiss(true); });
    cancelBtn.addEventListener('click', function () { dismiss(false); });
    overlay.addEventListener('mousedown', function (e) {
        if (e.target === overlay) dismiss(false);
    });
    okBtn.focus();
}

/* fallbackAlert 同属提示消息，一并降级为只写控制台（不再自建 .kd-fallback-toast 节点）。 */
function fallbackAlert(msg) {
    if (typeof console !== 'undefined' && console.log) console.log('[alert] ' + msg);
}
