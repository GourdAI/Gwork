/* app-task-notify.js — 任务收尾提醒（PC 桌面壳 + 浏览器 Web 端共用）。
 *
 * 事件源：内核 `session_task_finished` 帧（`*` 通道，不占 seq、不落盘、不回放），
 * 一次 run 走到终态后广播一次，带 `status`（completed | question | hitl | max_turns | error）、
 * `title`（会话标题）、`preview`（completed 时为最终回答前 80 字）。用户主动取消不发。
 *
 * 为什么不能靠 `done` 帧触发：`done` 只发给**订阅了该会话**的客户端，本端在看别的任务时
 * 根本没订阅它；而收尾帧是会话无关广播，正是为「用户没在看」这个场景设计的。
 *
 * 两端分流：
 *   - 桌面壳（window.__GOURD_IPC__ 存在）：notifyTaskFinished → notify.rs → 系统 Toast。
 *     窗口是否「在后台」用 document.hasFocus() + document.hidden 判定。
 *   - 浏览器：window.Notification（首次先 requestPermission）；同一判定。
 * 两端都维护窗口标题未读计数 `(n) 原标题`，窗口重新获得焦点/可见即清零。
 *
 * 不弹的情形：用户正看着这个会话且窗口有焦点（正文就在眼前，再弹是噪音）。
 * 【不做】点击通知跳转会话：三平台点击回调差异大，本轮只做提醒；用户切回窗口后
 * 侧栏已有 running 翻转 + 列表刷新，点进去即可。 */
(function () {
    'use strict';

    var unreadCount = 0;
    var baseTitle = null;
    var focusBound = false;
    var notifyCount = 0;

    function t(key, params) {
        if (window.GourdI18n && typeof GourdI18n.t === 'function') return GourdI18n.t(key, params);
        return key;
    }

    /* 状态 → 文案。挂起态是用户最需要被提醒的（任务卡住等输入），文案要说清「要做什么」。 */
    function headlineFor(status, title) {
        var name = title || t('task_notify.untitled');
        var map = {
            completed: t('task_notify.completed'),
            question: t('task_notify.question'),
            hitl: t('task_notify.hitl'),
            max_turns: t('task_notify.max_turns'),
            error: t('task_notify.error')
        };
        var head = map[status] || map.completed;
        return head + ' · ' + name;
    }

    function bodyFor(status, preview) {
        if (status === 'question') return t('task_notify.body_question');
        if (status === 'hitl') return t('task_notify.body_hitl');
        if (status === 'max_turns') return t('task_notify.body_max_turns');
        if (status === 'error') return preview || t('task_notify.body_error');
        return preview || t('task_notify.body_completed');
    }

    /* 窗口「在后台」的口径：页面不可见（最小化 / 切了标签页）或没有键盘焦点。
     * 两者都看：Windows 下点击另一窗口后本窗口 blurred 但仍 visible；浏览器切标签页
     * 则是 hidden 而不一定 blurred。 */
    function isBackground() {
        return document.hidden || !documentHasFocus();
    }
    function documentHasFocus() {
        try { return !!document.hasFocus(); } catch (e) { return true; }
    }

    function baseTitleOf() {
        if (baseTitle == null) baseTitle = document.title || '';
        return baseTitle;
    }

    function renderTitle() {
        var base = baseTitleOf();
        document.title = unreadCount > 0 ? '(' + unreadCount + ') ' + base : base;
    }

    /* app-bootstrap.js 会在切工作区时重写 document.title；重写后要保留未读前缀。 */
    function hookTitleWrites() {
        var desc = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
        if (!desc || !desc.set || !desc.get) return;
        Object.defineProperty(document, 'title', {
            configurable: true,
            get: desc.get,
            set: function (v) {
                var raw = String(v || '');
                var m = /^\((\d+)\)\s/.exec(raw);
                if (m) raw = raw.slice(m[0].length);
                baseTitle = raw;
                desc.set.call(document, unreadCount > 0 ? '(' + unreadCount + ') ' + raw : raw);
            }
        });
    }

    function clearUnread() {
        if (unreadCount === 0) return;
        unreadCount = 0;
        renderTitle();
    }

    function bindFocusClear() {
        if (focusBound) return;
        focusBound = true;
        window.addEventListener('focus', clearUnread);
        window.addEventListener('visibilitychange', function () { if (!document.hidden) clearUnread(); });
    }

    function desktopNotify(title, body, sessionId) {
        var ipc = window.__GOURD_IPC__;
        if (!ipc || typeof ipc.notifyTaskFinished !== 'function') return false;
        ipc.notifyTaskFinished({ title: title, body: body, sessionId: sessionId || '' });
        return true;
    }

    function browserNotify(title, body) {
        var N = window.Notification;
        if (!N) return false;
        if (N.permission === 'denied') return false;
        if (N.permission === 'default') {
            /* 不在回调里补发这一条：请求框弹出时用户正在看着这个页面的概率很高，
             * 补发反而成了「刚点允许就弹一条」的突兀体验。授权留给下一次收尾用。 */
            try { N.requestPermission(function () {}); } catch (e) { /* 旧 Safari 回调式 */ }
            return false;
        }
        try {
            var n = new N(title, { body: body, tag: 'gwork-task-finished', renotify: true });
            n.onclick = function () { try { window.focus(); } catch (e) {} n.close(); };
            return true;
        } catch (e) {
            return false;
        }
    }

    /* 去重：同一 (sessionId, runId, status) 只算一次（`*` 通道与旧订阅路径可能各送达一次）。
     * 【不能按时间去重】多个会话同一毫秒内先后收尾是现实场景（并行任务/子代理），
     * 按时间吞帧会把第二个任务的通知静默吃掉。按身份去重，保留最近 32 条。 */
    var seenKeys = {};
    var seenOrder = [];
    function isDuplicate(chunk) {
        var key = (chunk.sessionId || '') + '\u0001' + (chunk.runId || '') + '\u0001' + (chunk.status || '');
        if (seenKeys[key]) return true;
        seenKeys[key] = true;
        seenOrder.push(key);
        if (seenOrder.length > 32) delete seenKeys[seenOrder.shift()];
        return false;
    }

    /* 唯一入口：由 app-streaming.js dispatchGateChunk 的 session_task_finished 分支调用。 */
    function handleTaskFinishedChunk(chunk) {
        if (!chunk || chunk.type !== 'session_task_finished') return;
        if (isDuplicate(chunk)) return;

        var sid = chunk.sessionId || '';
        var status = chunk.status || 'completed';
        var title = headlineFor(status, chunk.title);
        var body = bodyFor(status, chunk.preview || '');

        /* 用户正看着这个会话且窗口在前台：不打扰。 */
        var viewingThis = (sid && typeof activeSessionId !== 'undefined' && activeSessionId === sid);
        if (viewingThis && !isBackground()) return;

        bindFocusClear();
        unreadCount++;
        renderTitle();
        notifyCount++;
        if (!desktopNotify(title, body, sid)) browserNotify(title, body);
    }

    window.handleTaskFinishedChunk = handleTaskFinishedChunk;
    window.__gworkTaskNotifyStats = function () { return { unread: unreadCount, raised: notifyCount }; };

    /* 标题拦截要尽早装：app-bootstrap.js 可能在本文件之后才改标题。 */
    hookTitleWrites();
})();
