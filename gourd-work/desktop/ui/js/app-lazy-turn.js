/* ===== app-lazy-turn.js =====
 * 已结束 run 的过程 DOM 惰性卸载 / 按需回放。
 *
 * 折叠只负责视觉隐藏；本模块在 idle 或页面隐藏后摘除 bubble 直接子级
 * [data-turn-process]，不保存 outerHTML、事件列表或被摘除节点的备份。
 * 展开时从服务端重放该 run，并只搬运同 runId 的 assistant 行。
 *
 * UMD 纯函数出口同时供 node:test 使用；浏览器在 app-streaming.js 后装载。
 */
(function (root, factory) {
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) {
        root.GourdTurnLazyTurn = api;
        if (root.document) api.install();
    }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
    'use strict';

    var DELAY_MS = 30000;
    var DETACHED_ATTR = 'data-turn-process-detached';
    var installed = false;

    function hasClass(el, name) {
        return !!(el && el.classList && el.classList.contains(name));
    }

    function attr(el, name) {
        return el && el.getAttribute ? el.getAttribute(name) : null;
    }

    function setDetached(bubble, on) {
        if (!bubble) return;
        if (on) {
            if (bubble.dataset) bubble.dataset.turnProcessDetached = '1';
            if (bubble.setAttribute) bubble.setAttribute(DETACHED_ATTR, '1');
        } else {
            if (bubble.dataset) {
                try { delete bubble.dataset.turnProcessDetached; } catch (e) { bubble.dataset.turnProcessDetached = ''; }
            }
            if (bubble.removeAttribute) bubble.removeAttribute(DETACHED_ATTR);
        }
    }

    function isDetached(bubble) {
        return !!(bubble && ((bubble.dataset && bubble.dataset.turnProcessDetached === '1')
            || attr(bubble, DETACHED_ATTR) === '1'));
    }

    function directBubble(row) {
        var kids = row && row.children ? row.children : [];
        for (var i = 0; i < kids.length; i++) {
            if (hasClass(kids[i], 'msg-bubble')) return kids[i];
        }
        return row && row.querySelector ? row.querySelector('.msg-bubble') : null;
    }

    function directToggle(bubble) {
        var kids = bubble && bubble.children ? bubble.children : [];
        for (var i = 0; i < kids.length; i++) {
            if (hasClass(kids[i], 'turn-compact-toggle')) return kids[i];
        }
        return bubble && bubble.querySelector ? bubble.querySelector(':scope > .turn-compact-toggle') : null;
    }

    function within(ancestor, node) {
        if (!ancestor || !node) return false;
        if (ancestor === node) return true;
        if (typeof ancestor.contains === 'function') {
            try { return ancestor.contains(node); } catch (e) { /* 走父链兜底 */ }
        }
        var p = node.parentNode;
        while (p) {
            if (p === ancestor) return true;
            p = p.parentNode;
        }
        return false;
    }

    function own(obj, key) {
        return Object.prototype.hasOwnProperty.call(obj, key);
    }

    /* 释放一个过程子树上的大对象。调用方随后负责 remove；本函数自身不摘除节点，
       因而也可独立验证 renderer discard、预览 iframe 与全文私有字段的释放。 */
    function releaseNodePayload(el, disposePreview) {
        if (!el) return false;
        var dispose = typeof disposePreview === 'function' ? disposePreview
            : (root && typeof root.disposePreviewIframes === 'function' ? root.disposePreviewIframes : null);
        if (dispose) {
            try { dispose(el); } catch (ePreview) { /* 其余载荷仍必须释放 */ }
        }

        var fields = [
            '_toolArgs', '_pendingToolBody', '_toolArgsText', '_actionArgs',
            'thinkingBuffer', 'thinkingRaw', 'reasonBuffer',
            '_thinkingBuffer', '_thinkingRaw', '_reasonBuffer', '_reasonRaw',
            '_fullMarkdown', '_markdownRaw', '_rawMarkdown'
        ];
        function releaseOne(node) {
            if (!node || node.nodeType !== 1) return;
            var md = node._streamMd;
            if (md) {
                try {
                    if (typeof md.discard === 'function') md.discard();
                    else if (typeof md.dispose === 'function') md.dispose();
                } catch (eMd) { /* null 引用仍要落下 */ }
                try { node._streamMd = null; } catch (eMdNull) {}
            }
            for (var i = 0; i < fields.length; i++) {
                try { if (node[fields[i]] != null) node[fields[i]] = null; } catch (eField) {}
            }
            /* 过程正文不是最终正文；若别处暂持有该节点，也不能留下第二份 Markdown。 */
            if (node.removeAttribute) {
                try { node.removeAttribute('data-md-raw'); } catch (eRaw) {}
            }
            if (String(node.tagName || '').toLowerCase() === 'iframe') {
                try { node.srcdoc = ''; } catch (eSrcdoc) {}
                try { node.removeAttribute('src'); } catch (eSrc) {}
            }
        }

        releaseOne(el);
        if (el.querySelectorAll) {
            var descendants = el.querySelectorAll('*');
            for (var i = 0; i < descendants.length; i++) releaseOne(descendants[i]);
        }
        return true;
    }

    function sessionFromContext(ctx) {
        if (!ctx) return null;
        return ctx.session || ctx.sess || (ctx.sessionId && ctx.sessionMap ? ctx.sessionMap[ctx.sessionId] : null);
    }

    /* 仅处理 sessionMap 中仍登记、已经静默的会话内，已折叠且有 runId 的旧行。 */
    function shouldDetachRow(row, ctx) {
        if (!row || !hasClass(row, 'msg-row') || !hasClass(row, 'assistant') || hasClass(row, 'agent-live')) return false;
        var runId = attr(row, 'data-run-id');
        if (!runId) return false;
        var sess = sessionFromContext(ctx) || {};
        var activeRunId = ctx && ctx.activeRunId !== undefined ? ctx.activeRunId : sess.activeRunId;
        var streaming = ctx && ctx.isStreaming !== undefined ? ctx.isStreaming : sess.isStreaming;
        var replaying = ctx && ctx.isReplaying !== undefined ? ctx.isReplaying
            : (ctx && ctx._replaying !== undefined ? ctx._replaying : sess._replaying);
        if (streaming || replaying || activeRunId) return false;
        if (sess._runSuspended || sess._gateBuffering || sess._recovering) return false;
        var bubble = directBubble(row);
        if (!bubble || hasClass(bubble, 'turn-compact-open') || isDetached(bubble)) return false;
        if (attr(bubble, 'data-lazy-turn-incomplete-lineage') === '1') return false;
        if (!directToggle(bubble)) return false;
        var kids = bubble.children || [];
        for (var i = 0; i < kids.length; i++) {
            var node = kids[i];
            if (attr(node, 'data-turn-process') === null) continue;
            /* 父 run 的 done 不等于后台子代理/工具已停。任何存活标记都整行保留，
               绝不能靠 sess.isStreaming=false 推断整棵过程子树已经静止。 */
            if (hasClass(node, 'agent-card-streaming') || hasClass(node, 'streaming')) return false;
            if (node.querySelector && node.querySelector(
                '.agent-card-streaming, .thinking-block.streaming, .tool-status-icon.loading, .agent-status-icon.loading, .hitl-pending, .ask-user-pending, [data-hitl-pending="1"], [data-pending-question="1"]'
            )) return false;
            return true;
        }
        return false;
    }

    function eachOwn(map, fn) {
        if (!map) return;
        for (var key in map) {
            if (own(map, key)) fn(key, map[key]);
        }
    }

    function elementRunId(el) {
        return attr(el, 'data-run-id') || '';
    }

    function clearActionIdsIn(sess, row) {
        if (!sess || !sess.completedActionIds || !row || !row.querySelectorAll) return;
        var cards = row.querySelectorAll('[data-action-id]');
        for (var i = 0; i < cards.length; i++) {
            var id = attr(cards[i], 'data-action-id');
            if (id) delete sess.completedActionIds[id];
        }
    }

    /* 保留 map 对象本身（实时管线可继续写），只删除这个已结束 run 的条目。 */
    function cleanupSessionRefs(sess, row, runId) {
        if (!sess || sess.isStreaming || sess._replaying || sess.activeRunId) return;
        clearActionIdsIn(sess, row);
        eachOwn(sess.toolCardsById, function (key, card) {
            if (!card || elementRunId(card) === runId || within(row, card)) {
                delete sess.toolCardsById[key];
                if (sess.completedActionIds) delete sess.completedActionIds[key];
            }
        });
        eachOwn(sess.toolBatchesById, function (key, batch) {
            var group = batch && batch.groupEl;
            if (key.indexOf(runId + '|') === 0 || elementRunId(group) === runId || within(row, group)) {
                delete sess.toolBatchesById[key];
            }
        });
        eachOwn(sess.agentStates, function (key, state) {
            var card = state && state.card;
            var stateRun = (state && state.runId) || elementRunId(card);
            if (stateRun !== runId && !within(row, card)) return;
            if (state.thinkingBlockTimerId && root && typeof root.clearTimeout === 'function') {
                try { root.clearTimeout(state.thinkingBlockTimerId); } catch (eTimer) {}
            }
            state.thinkingBlockTimerId = null;
            state.thinkingBlockStartTime = null;
            state.reasonBuffer = '';
            state.thinkingBuffer = '';
            if (sess._agentStateLast === state) sess._agentStateLast = null;
            delete sess.agentStates[key];
            if (sess.agentCards && own(sess.agentCards, key)) delete sess.agentCards[key];
        });
        /* agentCards 可能在丢帧后已无对应 state，仍需按 run/row 清掉 DOM 强引用。 */
        eachOwn(sess.agentCards, function (key, card) {
            if (elementRunId(card) === runId || within(row, card)) delete sess.agentCards[key];
        });
    }

    function removeNode(node) {
        if (!node) return;
        if (typeof node.remove === 'function') node.remove();
        else if (node.parentNode) node.parentNode.removeChild(node);
    }

    function detachRow(row, sess) {
        if (!shouldDetachRow(row, { session: sess })) return 0;
        var runId = attr(row, 'data-run-id');
        var bubble = directBubble(row);
        cleanupSessionRefs(sess, row, runId);
        var removed = 0;
        /* 倒序遍历直接子级；最终正文、错误、文件变更卡和页脚均无此标记。 */
        for (var i = bubble.children.length - 1; i >= 0; i--) {
            var node = bubble.children[i];
            if (attr(node, 'data-turn-process') === null) continue;
            try { releaseNodePayload(node); } catch (eRelease) { /* remove 兜底仍执行 */ }
            try { removeNode(node); removed++; } catch (eRemove) { /* 留下原节点，不伪报完整卸载 */ }
        }
        if (removed) setDetached(bubble, true);
        return removed;
    }

    function registeredSessionForContainer(container) {
        var map = root && root.sessionMap;
        if (!map || !container) return null;
        for (var sid in map) {
            if (!own(map, sid)) continue;
            var sess = map[sid];
            if (sess && sess.container === container) return sess;
        }
        return null;
    }

    function sessionForRow(row) {
        var map = root && root.sessionMap;
        if (!map || !row) return null;
        for (var sid in map) {
            if (!own(map, sid)) continue;
            var sess = map[sid];
            if (sess && sess.container && within(sess.container, row)) return sess;
        }
        return null;
    }

    function sweepContainer(container) {
        var sess = registeredSessionForContainer(container);
        if (!sess || sess.isStreaming || sess._replaying || sess.activeRunId) return 0;
        var removed = 0;
        var rows = container.children || [];
        for (var i = 0; i < rows.length; i++) {
            try { removed += detachRow(rows[i], sess); } catch (eRow) {
                if (root.console && root.console.warn) root.console.warn('[lazy-turn] 跳过无法卸载的行', eRow);
            }
        }
        return removed;
    }

    function cancelSchedule(container) {
        if (!container) return;
        container._lazyTurnScheduleGeneration = (container._lazyTurnScheduleGeneration || 0) + 1;
        if (container._lazyTurnTimer && root && typeof root.clearTimeout === 'function') {
            root.clearTimeout(container._lazyTurnTimer);
        }
        if (container._lazyTurnIdleId && root && typeof root.cancelIdleCallback === 'function') {
            root.cancelIdleCallback(container._lazyTurnIdleId);
        }
        container._lazyTurnTimer = null;
        container._lazyTurnIdleId = null;
    }

    function schedule(container, delay) {
        if (!container || !root || typeof root.setTimeout !== 'function') return false;
        /* 游离临时 SessionState 的折叠调用不应留下 30s 定时器钉住整棵回放 DOM。 */
        if (root.sessionMap && !registeredSessionForContainer(container)) return false;
        var generation = (container._lazyTurnScheduleGeneration || 0) + 1;
        container._lazyTurnScheduleGeneration = generation;
        if (container._lazyTurnTimer && typeof root.clearTimeout === 'function') {
            root.clearTimeout(container._lazyTurnTimer);
        }
        if (container._lazyTurnIdleId && typeof root.cancelIdleCallback === 'function') {
            root.cancelIdleCallback(container._lazyTurnIdleId);
        }
        container._lazyTurnTimer = root.setTimeout(function () {
            container._lazyTurnTimer = null;
            if (container._lazyTurnScheduleGeneration !== generation) return;
            function run() {
                container._lazyTurnIdleId = null;
                if (container._lazyTurnScheduleGeneration !== generation) return;
                sweepContainer(container);
            }
            if (typeof root.requestIdleCallback === 'function') {
                container._lazyTurnIdleId = root.requestIdleCallback(run, { timeout: 1500 });
            } else {
                container._lazyTurnIdleId = root.setTimeout(run, 0);
            }
        }, delay == null ? DELAY_MS : Math.max(0, delay));
        return true;
    }

    function buildReplayUrl(sessionId, runId, projectRoot) {
        /* 单 run 恢复必须拿全量事件；字节预算会只留尾帧并令 truncated=true。 */
        return '/web/chat/replay?sessionId=' + encodeURIComponent(sessionId || '')
            + '&runId=' + encodeURIComponent(runId || '')
            + '&root=' + encodeURIComponent(projectRoot || '');
    }

    function fetchReplay(sess, runId) {
        if (!root || typeof root.fetch !== 'function') return Promise.reject(new Error('fetch unavailable'));
        return root.fetch(buildReplayUrl(sess.sessionId, runId, sess.projectRoot), {
            method: 'GET', credentials: 'same-origin', headers: { 'Accept': 'application/json' }
        }).then(function (response) {
            if (!response || response.ok === false) throw new Error('replay HTTP failed');
            return response.json();
        }).then(function (payload) {
            var data = payload && payload.data;
            if (!payload || Number(payload.code) !== 200 || !data || data.runIdMatched !== true
                    || data.truncated !== false || data.hasMore !== false
                    || !Array.isArray(data.events) || !data.events.length) {
                /* 缺字段、旧内核、过滤未命中或截断尾帧都不能替换原行。 */
                throw new Error('complete replay unavailable');
            }
            var parentByRun = {};
            for (var i = 0; i < data.events.length; i++) {
                var event = data.events[i];
                if (!event || typeof event.type !== 'string' || !event.type
                        || event.sessionId !== sess.sessionId
                        || (event.runId != null && typeof event.runId !== 'string')) {
                    throw new Error('replay event ownership mismatch');
                }
                /* 只信内核顶层归属。args 是工具负载，可能伪造同名字段。 */
                var parentRunId = event.parentRunId;
                if (parentRunId != null && typeof parentRunId !== 'string') {
                    throw new Error('replay event ownership mismatch');
                }
                if (event.runId && parentRunId) parentByRun[event.runId] = parentRunId;
            }
            function belongsToRun(event) {
                if (event.runId === runId || event.parentRunId === runId) return true;
                var current = event.runId;
                var remaining = data.events.length + 1;
                while (current && remaining-- > 0) {
                    current = parentByRun[current];
                    if (current === runId) return true;
                }
                return false;
            }
            for (var j = 0; j < data.events.length; j++) {
                if (!belongsToRun(data.events[j])) {
                    /* 子代理保留 sub-* runId 供卡片路由；必须凭显式父归属恢复，
                       不能因为 ID 不同就拒绝，也不能按事件位置猜测归属。 */
                    throw new Error('replay event ownership mismatch');
                }
            }
            return data.events;
        });
    }

    function clearTemporaryState(temp, keepMovedRows) {
        if (!temp) return;
        var generation = temp._lazyTurnReplayGeneration || 0;
        var movedRows = temp._lazyTurnMovedRows || [];
        var realContainer = temp.container;
        var replayRoot = temp.renderTarget && temp.renderTarget !== realContainer
            ? temp.renderTarget : realContainer;
        function collectAndDispose(container, preserveMoved) {
            if (!container) return;
            var children = container.children ? Array.prototype.slice.call(container.children) : [];
            for (var i = 0; i < children.length; i++) {
                var child = children[i];
                if (movedRows.indexOf(child) >= 0) {
                    /* 成功：新行留在真实容器，renderer/预览完全不动。
                       失败/回滚：仅解除游离节点引用，也不 discard 可能已搬运的 renderer。 */
                    if (!preserveMoved) removeNode(child);
                    continue;
                }
                try { releaseNodePayload(child); } catch (eRelease) {}
                removeNode(child);
            }
            while (container.firstChild && movedRows.indexOf(container.firstChild) < 0) {
                removeNode(container.firstChild);
            }
            if (!preserveMoved && root && typeof root.disposePreviewIframes === 'function') {
                try { root.disposePreviewIframes(container); } catch (ePreview) {}
            }
        }
        /* 防止我们放弃的 replay 后续再次 onComplete：代际校验在回调入口。 */
        temp._lazyTurnReplayGeneration = generation + 1;
        collectAndDispose(replayRoot, !!keepMovedRows && replayRoot === realContainer);
        if (realContainer && realContainer !== replayRoot) collectAndDispose(realContainer, !!keepMovedRows);
        temp._lazyTurnMovedRows = [];
        temp.renderTarget = null;
        temp.currentBubbleEl = null;
        temp.thinkingBlockEl = null;
        temp.thinkingBodyMdEl = null;
        temp.thinkingBodyWrapEl = null;
        temp.pendingToolCard = null;
        temp.approvedToolCard = null;
        temp.toolCardsById = {};
        temp.toolBatchesById = {};
        temp.completedActionIds = {};
        temp.agentCards = {};
        temp.agentStates = {};
        temp._agentStateLast = null;
        temp.reasonBuffer = '';
        temp.thinkingBuffer = '';
        temp._gateBuffer = [];
        temp._gateBufferBytes = 0;
        temp._fileChangesByRun = {};
        temp._fileChangesReplayPending = null;
        temp._fchRenderPending = null;
        temp._fchReconcilePending = null;
        temp._fchHosts = {};
        temp._fchCards = {};
        temp.container = null;
    }

    function makeTemporarySession(mainSess, sid) {
        if (!root || typeof root.SessionState !== 'function') throw new Error('SessionState unavailable');
        var temp = new root.SessionState(sid);
        /* 构造函数为正常会话会把自己挂到 messagesWrap；隔离回放必须是游离容器。 */
        if (temp.container) removeNode(temp.container);
        temp.container = root.document.createElement('div');
        /* 【2026-12-30 内容区空白】这个游离容器万一被别的路径挂回 #messagesWrap，
           必须让 pruneOrphanMessageContainers 一眼认出它是「在用的临时回放落点」，
           而不是把它当孤儿摘掉（摘掉 = 展开历史轮时回放内容全丢）。 */
        try { temp.container.setAttribute('data-lazy-turn-temp', '1'); } catch (eMark) { /* 打不上标记也不影响回放本身 */ }
        temp.renderTarget = null;
        temp.sessionId = sid;
        temp.projectRoot = mainSess.projectRoot || '';
        temp.isStreaming = false;
        temp.activeRunId = null;
        temp._runSuspended = false;
        /* 渲染管线据此避开真实 done 路由、加载层、灯箱及 live gate。 */
        temp._isolatedReplay = true;
        temp._lazyTurnReplayGeneration = 1;
        return temp;
    }

    function replayAndReplace(oldRow, mainSess, runId, events, activeAtStart) {
        var sid = mainSess.sessionId;
        var temp = makeTemporarySession(mainSess, sid);
        var generation = temp._lazyTurnReplayGeneration;
        var settled = false;
        function stillCurrent() {
            return !!((!root.sessionMap || root.sessionMap[sid] === mainSess)
                && root.activeSessionId === activeAtStart
                && oldRowStillCurrent(oldRow, mainSess)
                && !mainSess.isStreaming && !mainSess._replaying && !mainSess.activeRunId);
        }
        function cleanup(keepMovedRows) {
            /* 先使回调代际失效，再取消仍在排队的分片/内容 rAF。 */
            temp._lazyTurnReplayGeneration = generation + 1;
            /* 不调用通用 abortReplay：它会释放真实会话的全局滚动锚；隔离回放只取消自己的帧。 */
            temp._replaying = false;
            var rafFields = ['_replayRafId', 'contentRafId', 'reasonRafId'];
            for (var i = 0; i < rafFields.length; i++) {
                var field = rafFields[i];
                if (temp[field] != null && typeof root.cancelAnimationFrame === 'function') {
                    try { root.cancelAnimationFrame(temp[field]); } catch (eRaf) {}
                }
                temp[field] = null;
            }
            if (temp.silenceTimer && typeof root.clearTimeout === 'function') {
                try { root.clearTimeout(temp.silenceTimer); } catch (eSilence) {}
            }
            temp.silenceTimer = null;
            try { cancelSchedule(temp.container); } catch (eTimer) {}
            try { cancelSchedule(temp.renderTarget); } catch (eTargetTimer) {}
            try { clearTemporaryState(temp, keepMovedRows); } catch (eClear) {
                if (root.console && root.console.warn) root.console.warn('[lazy-turn] 临时回放状态清理失败', eClear);
            }
            temp.lastEventSeq = 0;
            temp._replayCoverage = null;
            temp._gateBuffering = false;
            temp._recovering = false;
            temp._isolatedReplay = false;
        }
        return new Promise(function (resolve, reject) {
            function finish(err) {
                if (settled) return;
                settled = true;
                if (err) reject(err); else resolve();
            }
            try {
                root.replaySession(temp, events, false, false, {
                    isolated: true,
                    onComplete: function (replayedContainer, ok) {
                        if (temp._lazyTurnReplayGeneration !== generation || settled) return;
                        var target = null;
                        var oldParent = null;
                        var moved = [];
                        try {
                            if (!ok) throw new Error('replay failed');
                            if (!stillCurrent()) throw new Error('session changed during replay');
                            target = replayedContainer || temp.container;
                            oldParent = oldRow.parentNode;
                            /* 先确认存在同 run 行，再动旧行；不同 run 的临时行全部销毁。 */
                            var candidates = target && target.querySelectorAll
                                ? target.querySelectorAll('.msg-row.assistant') : [];
                            var matched = 0;
                            for (var i = 0; i < candidates.length; i++) {
                                if (attr(candidates[i], 'data-run-id') === runId) matched++;
                            }
                            if (!matched) throw new Error('matching assistant row missing');
                            /* insertBefore 是移动而非克隆；中途异常时逆序退回 target，旧行仍在。 */
                            for (var j = 0; j < candidates.length; j++) {
                                var candidate = candidates[j];
                                if (attr(candidate, 'data-run-id') !== runId) continue;
                                if (!stillCurrent()) throw new Error('session changed before replacement');
                                oldParent.insertBefore(candidate, oldRow);
                                moved.push(candidate);
                                var bubble = directBubble(candidate);
                                if (bubble) {
                                    setDetached(bubble, false);
                                    /* 原折叠点击已被捕获阻止；这里显式恢复用户请求的展开态。 */
                                    bubble.classList.add('turn-compact-open');
                                    var toggle = directToggle(bubble);
                                    if (toggle) toggle.setAttribute('aria-expanded', 'true');
                                }
                            }
                            if (!stillCurrent()) throw new Error('session changed before commit');
                            removeNode(oldRow);
                            temp._lazyTurnMovedRows = moved.slice();
                            /* appendSteerNote 在隔离期跳过全局灯箱；只对刚落地的行补绑。 */
                            if (typeof root.addImageLightbox === 'function') {
                                for (var k = 0; k < moved.length; k++) {
                                    try { root.addImageLightbox(moved[k]); } catch (eLightbox) {}
                                }
                            }
                            finish();
                        } catch (eComplete) {
                            for (var m = moved.length - 1; m >= 0; m--) {
                                try {
                                    if (moved[m].parentNode === oldParent) oldParent.removeChild(moved[m]);
                                    if (target) target.appendChild(moved[m]);
                                } catch (eRollback) { /* 保留原行；未成功移动的部分由临时清理兜底 */ }
                            }
                            finish(eComplete);
                        }
                    }
                });
            } catch (eReplay) { finish(eReplay); }
        }).then(function (value) {
            cleanup(true);
            return value;
        }, function (err) {
            cleanup(false);
            throw err;
        });
    }

    function setBusy(toggle, bubble, busy) {
        bubble._lazyTurnRestoreBusy = !!busy;
        if (!toggle) return;
        if (busy) {
            toggle.classList.add('lazy-turn-loading');
            toggle.setAttribute('aria-busy', 'true');
            toggle.disabled = true;
        } else {
            toggle.classList.remove('lazy-turn-loading');
            toggle.removeAttribute('aria-busy');
            toggle.disabled = false;
        }
    }

    function restoreRow(row) {
        var bubble = directBubble(row);
        var toggle = directToggle(bubble);
        var sess = sessionForRow(row);
        var runId = attr(row, 'data-run-id');
        if (!bubble || !toggle || !sess || !runId || !isDetached(bubble)) return Promise.resolve(false);
        if (bubble._lazyTurnRestoreBusy) return Promise.resolve(false);
        if (sess.isStreaming || sess._replaying || sess.activeRunId) return Promise.resolve(false);
        setBusy(toggle, bubble, true);
        var activeAtStart = root.activeSessionId;
        var events = null;
        function requestStillCurrent() {
            return !!((!root.sessionMap || root.sessionMap[sess.sessionId] === sess)
                && root.activeSessionId === activeAtStart
                && oldRowStillCurrent(row, sess)
                && !sess.isStreaming && !sess._replaying && !sess.activeRunId);
        }
        return fetchReplay(sess, runId).then(function (loaded) {
            if (!requestStillCurrent()) throw new Error('session changed before replay');
            /* 只有完整校验通过后才把事件交给临时会话，失败路径立即释放整批引用。 */
            events = loaded;
            return replayAndReplace(row, sess, runId, events, activeAtStart);
        }).then(function () {
            events = null;
            setBusy(toggle, bubble, false);
            schedule(sess.container, DELAY_MS);
            return true;
        }, function (err) {
            /* 不缓存 events；旧 row 只有完整替换成功后才 remove，可直接重试。 */
            events = null;
            setBusy(toggle, bubble, false);
            if (root.console && root.console.warn) root.console.warn('[lazy-turn] 回放恢复失败，保留原行', err);
            return false;
        });
    }

    function oldRowStillCurrent(row, sess) {
        return !!(row && row.parentNode && sess && within(sess.container, row));
    }

    function onToggleCapture(ev) {
        var target = ev && ev.target;
        var toggle = target && target.closest ? target.closest('.turn-compact-toggle') : null;
        if (!toggle) return;
        var bubble = toggle.parentNode;
        while (bubble && !hasClass(bubble, 'msg-bubble')) bubble = bubble.parentNode;
        var row = bubble ? bubble.parentNode : null;
        while (row && !hasClass(row, 'msg-row')) row = row.parentNode;
        if (!row) return;
        var opening = !hasClass(bubble, 'turn-compact-open');
        if (opening && isDetached(bubble)) {
            /* 阻止原折叠监听器先把空 bubble 展开；恢复成功后由本模块统一展开。 */
            if (ev.preventDefault) ev.preventDefault();
            if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
            else if (ev.stopPropagation) ev.stopPropagation();
            restoreRow(row);
            return;
        }
        if (!opening) {
            var sess = sessionForRow(row);
            if (sess) schedule(sess.container, DELAY_MS);
        }
    }

    function install() {
        if (installed || !root || !root.document) return api;
        installed = true;
        var compact = root.GourdTurnCompact;
        if (compact && typeof compact.applyTurnCompact === 'function') {
            var originalApply = compact.applyTurnCompact;
            compact.applyTurnCompact = function (container, options) {
                var result = originalApply.call(this, container, options);
                schedule(container, DELAY_MS);
                return result;
            };
        }
        /* 点击/可见性监听不依赖折叠 API，隔离回放及隐藏态调度不能因 API 缺失而失声。 */
        root.document.addEventListener('click', onToggleCapture, true);
        root.document.addEventListener('visibilitychange', function () {
            if (!root.document.hidden || !root.sessionMap) return;
            eachOwn(root.sessionMap, function (sid, sess) {
                if (sess && sess.container) schedule(sess.container, 0);
            });
        });
        return api;
    }

    var api = {
        DELAY_MS: DELAY_MS,
        DETACHED_ATTR: DETACHED_ATTR,
        releaseNodePayload: releaseNodePayload,
        shouldDetachRow: shouldDetachRow,
        detachRow: detachRow,
        cleanupSessionRefs: cleanupSessionRefs,
        sweepContainer: sweepContainer,
        schedule: schedule,
        buildReplayUrl: buildReplayUrl,
        restoreRow: restoreRow,
        install: install
    };
    return api;
});
