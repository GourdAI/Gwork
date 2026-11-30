/* ===== app-bg-tasks.js =====
   对话气泡内的「后台任务」面板（2026-11 用户拍板：WorkBuddy 形态）。

   【为什么要有它】bash run_in_background 与 task/multitask background=true 提交之后，
   主代理继续推进，用户只能从「查看后台输出」这类工具卡名猜测有东西在跑。本面板把
   「有什么在后台、跑了多久、是否完成」收进一条助手气泡内的一块面板，并提供终止入口。

   数据来源（全部由 app-streaming.js 喂入 onFrame，本模块不自己订阅流）：
     ① bg_running 帧（transient，不落盘）→ 新增 bash 行，key = args.bgKey；
     ② bg_done 帧（transient）→ bash 行按 args.bgKey 收口（exitCode≠0 → failed）。
        【不要用 action_end 收 bash 行】bg_running 后紧跟的 action_end(toolName=bash) 是
        「bash 工具调用返回了 bg-xxxx」，不是「命令跑完了」——用它配对会让行一启动就被标完成。
     ③ agent_start（args.background===true）→ 新增子代理行，key = invocationId，
        终止键 killKey = args.bgKey（内核 agent_start_with_key 带出的 bg_gate 注册键
        `task-<id>`）；旧内核不回 bgKey 时退回 invocationId，内核多半回 not_found
        → 按「任务已结束」处理，不在前端拼 token；
     ④ agent_end（background）→ 对应行置 done / failed（已被用户终止的行保持 killed）。
   面板 DOM：插在温馨提示行（.thinking-wait-row）之后、页脚之前，每条助手气泡最多一块。
   回放态（sess._replaying）不建：bg_running/bg_done 不落盘不会回放；历史里的 agent_start
   即使 background=true 任务也早已结束，建「运行中」行是谎言。

   【为什么文案存 i18n key 不存译文】translateDOM 只扫 data-i18n，面板文案是运行时
   动态文本（含 {n}/{dur} 插值）；监听 i18n:localeChanged 时按任务表重绘即可（tagToolName 思路）。 */
(function () {
    'use strict';

    /* 终态行保留时长：与用户拍板「终态后 3s 内保留，之后整行淡出」一致。 */
    var TERMINAL_HOLD_MS = 3000;
    var FADE_MS = 400;
    var TICK_MS = 1000;
    var DESC_MAX = 120;
    /* 旧内核不带 bgKey 时的兜底 key 序号：用计数器而不是 Date.now()——同一毫秒
       两条后台命令会撞 key，后一条会被 upsert 当成前一条的重发而丢行。 */
    var fallbackSeq = 0;

    /* 与 app-tool-presentation.js 的图标风格一致：viewBox 16、stroke=currentColor。 */
    var SVG_CLOCK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.5V8l2.4 1.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    var SVG_TERMINAL = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" stroke-width="1.2"/><path d="m4.5 6 2 2-2 2M8.5 10h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    var SVG_AGENT = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M8 4.2V2.7" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><circle cx="8" cy="1.9" r=".8" fill="currentColor" stroke="none"/><rect x="2.6" y="4.2" width="10.8" height="8.2" rx="2.4" stroke="currentColor" stroke-width="1.2"/><circle cx="5.9" cy="8.3" r=".9" fill="currentColor" stroke="none"/><circle cx="10.1" cy="8.3" r=".9" fill="currentColor" stroke="none"/><path d="M6.5 10.6h3" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>';
    /* 🗑 用 SVG 画而不是 emoji：emoji 跨平台字形不一、无法跟 currentColor 变色。 */
    var SVG_TRASH = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M2.5 4.5h11M6.5 2.5h3M4 4.5l.7 8.3a1 1 0 0 0 1 .7h4.6a1 1 0 0 0 1-.7L12 4.5M6.6 7v3.6M9.4 7v3.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    var SVG_CLOSE = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    var SVG_CHECK = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    var SVG_CROSS = '<svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true"><path d="m4.5 4.5 7 7M11.5 4.5l-7 7" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';

    function t(key, params) {
        if (window.GourdI18n && window.GourdI18n.t) return window.GourdI18n.t(key, params);
        return key;
    }
    function esc(s) {
        if (typeof escapeHtml === 'function') return escapeHtml(s == null ? '' : String(s));
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function clip(s, n) {
        s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
        return s.length > n ? s.slice(0, n - 1) + '…' : s;
    }
    /* 「Xm Ys」时长：小时位不单列，长任务按分钟累加即可（面板行宽有限）。 */
    function fmtDur(ms) {
        var s = Math.max(0, Math.floor(ms / 1000));
        var m = Math.floor(s / 60);
        s = s % 60;
        return m > 0 ? (m + 'm ' + s + 's') : (s + 's');
    }

    /* ===== 任务表（按会话）===== */
    var sessions = Object.create(null);
    function storeOf(sess) {
        var id = sess && (sess.sessionId || sess._bgStoreKey);
        if (!id) return null;
        var st = sessions[id];
        if (!st) {
            st = { tasks: [], panel: null, panelRow: null, tick: null, closed: false, sess: sess };
            sessions[id] = st;
        }
        return st;
    }
    function taskByKey(st, key) {
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].key === key) return st.tasks[i];
        return null;
    }

    function upsert(st, def) {
        var tk = taskByKey(st, def.key);
        if (!tk) {
            tk = { key: def.key, killKey: def.killKey || def.key, kind: def.kind, titleKey: def.titleKey || null, title: def.title || '',
                desc: def.desc || '', actionId: def.actionId || null, startedAt: Date.now(),
                endedAt: null, status: 'running', failed: false, el: null, card: null };
            st.tasks.push(tk);
            tk.startedAt = def.startedAt || Date.now();
            return tk;
        }
        if (def.actionId) tk.actionId = tk.actionId || def.actionId;
        if (def.card) tk.card = def.card;
        return tk;
    }

    /* 行 -> 会话的反查：终止请求必须带 owner 会话 id（内核按会话鉴权，不匹配回 403）。 */
    function storeOfTask(tk) {
        for (var id in sessions) {
            if (sessions[id].tasks.indexOf(tk) >= 0) return sessions[id];
        }
        return null;
    }

    function runningCount(st) {
        var n = 0;
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].status === 'running') n++;
        return n;
    }

    /* ===== 帧入口：app-streaming.js 在 bg_running / bg_done 短路 / agent_start / agent_end 处调用 ===== */
    function onFrame(sess, chunk) {
        if (!sess || !chunk || !chunk.type) return;
        if (sess._replaying) return;
        if (typeof isDetachedRenderTarget === 'function' && isDetachedRenderTarget(sess)) return;
        var st = storeOf(sess);
        if (!st) return;
        var type = chunk.type;
        var args = chunk.args || {};
        if (type === 'bg_running') {
            var cmd = args.command || chunk.text || '';
            fallbackSeq++;
            upsert(st, { key: args.bgKey || ('bg-' + (chunk.actionId || '') + '-' + fallbackSeq), kind: 'bash', titleKey: 'chat.bg_task_bash', desc: cmd, actionId: chunk.actionId });
            st.closed = false;
            render(sess, st);
            return;
        }
        if (type === 'bg_done') {
            /* 命令真正跑完（exit / 被 kill / Stop）。按 bgKey 精确收口；exitCode≠0 → failed。
               行已被用户 kill（status=killed）时不再改写——内核 kill 后本帧仍会到。 */
            var bDone = taskByKey(st, args.bgKey || '');
            if (bDone && bDone.status === 'running') {
                bDone.status = (args.exitCode === 0) ? 'done' : 'failed';
                bDone.failed = args.exitCode !== 0;
                bDone.endedAt = Date.now();
            }
            render(sess, st);
            return;
        }
        if (type === 'agent_start' && args.background === true) {
            var invId = args.invocationId;
            if (!invId) return;
            /* killKey 优先取 args.bgKey（内核 agent_start_with_key 带出的 bg_gate 注册键
               `task-<id>`，与 /web/chat/bg/kill 的查表键严格一致）。旧内核不回该字段时退回
               invocationId（裸 id，内核多半回 not_found → 行置 done + toast「任务已结束」）。 */
            upsert(st, { key: invId, killKey: args.bgKey || invId, kind: 'agent', title: chunk.toolName || args.agentName || 'agent', desc: chunk.text || args.description || '' });
            st.closed = false;
            render(sess, st);
            return;
        }
        if (type === 'agent_end' && args.background === true) {
            /* agent_end 不带 bgKey：按 invocationId 建行时 key 就是 invocationId，直接命中。
               被 kill 的子代理：内核 cancel 后 agent_end 带 success:false——但那是用户主动终止，
               不是失败，行保持 killed（「已终止」）。 */
            var aEnd = taskByKey(st, args.invocationId || '');
            if (aEnd && aEnd.status === 'running') {
                aEnd.status = (args.success === false) ? 'failed' : 'done';
                aEnd.failed = args.success === false;
                aEnd.endedAt = Date.now();
            }
            render(sess, st);
            return;
        }
        /* action_end 不再参与 bash 行收口（见文件头 ②）。 */
    }

    /* 把 appendAgentBadge 建出的卡片引用交给任务表（面板行与卡片的归属对齐，供后续扩展）。 */
    function bindCard(sess, invocationId, card) {
        if (!sess || !invocationId || !card) return;
        var st = storeOf(sess);
        if (!st) return;
        var tk = taskByKey(st, invocationId);
        if (tk) tk.card = card;
    }

    /* done 帧：真正的后台任务在 done 后仍可能运行，故只处理【非 background】的残留
       （当前任务表只收后台任务，此函数留作扫尾口径与 agent-status-icon 同步的挂点）。 */
    function onDone(sess) {
        if (!sess) return;
        var st = sessions[sess.sessionId];
        if (!st) return;
        render(sess, st);
    }

    /* ===== 面板渲染 ===== */
    function ensurePanel(sess, st) {
        if (st.panel && st.panel.parentNode) return st.panel;
        /* 落点：与提示行同口径——当前气泡内、页脚之前；提示行存在时紧随其后。 */
        if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) {
            if (typeof ensureAssistantBubble === 'function') ensureAssistantBubble(sess);
        }
        if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) return null;
        var bubble = sess.currentBubbleEl.parentNode;
        if (bubble.querySelector && bubble.querySelector('.bg-task-panel')) {
            st.panel = bubble.querySelector('.bg-task-panel');
            return st.panel;
        }
        var panel = document.createElement('div');
        panel.className = 'bg-task-panel';
        panel.setAttribute('data-bg-panel', '1');
        if (sess.currentRunId) panel.setAttribute('data-run-id', sess.currentRunId);
        var footer = bubble.querySelector('.msg-meta-row') || bubble.querySelector('.msg-actions');
        var waitRow = sess.thinkingEl && sess.thinkingEl.parentNode === bubble ? sess.thinkingEl : null;
        var ref = waitRow && waitRow.nextSibling ? waitRow.nextSibling : footer;
        bubble.insertBefore(panel, ref || null);
        /* 面板自身不是过程行：不进批次成员、不被整轮 Compact 折叠（用户要随时能终止任务）。 */
        st.panel = panel;
        st.panelRow = bubble;
        return panel;
    }

    function render(sess, st) {
        var panel = ensurePanel(sess, st);
        if (!panel) return;
        var n = runningCount(st);
        panel.classList.toggle('bg-all-done', n === 0);
        var headKey = n > 0 ? 'chat.bg_task_running_count' : 'chat.bg_task_all_done';
        var headText = n > 0 ? t(headKey, { n: n }) : t(headKey);
        var headTextEl = panel.querySelector('.bg-task-head-text');
        if (!headTextEl) {
            panel.innerHTML = ''
                + '<div class="bg-task-head">'
                + '<span class="bg-task-head-icon">' + SVG_CLOCK + '</span>'
                + '<span class="bg-task-head-text"></span>'
                + '<span class="bg-task-head-count"></span>'
                + '<button type="button" class="bg-task-close" data-i18n-title="chat.bg_task_close" aria-label="' + esc(t('chat.bg_task_close')) + '">' + SVG_CLOSE + '</button>'
                + '</div>'
                + '<div class="bg-task-list"></div>';
            headTextEl = panel.querySelector('.bg-task-head-text');
            panel.querySelector('.bg-task-close').addEventListener('click', function () {
                /* 只收起不改任务：用户拍板「× = 收起面板 display:none」。 */
                panel.style.display = 'none';
                st.closed = true;
            });
        }
        headTextEl.textContent = headText;
        headTextEl.setAttribute('data-bg-i18n', headKey);
        panel.querySelector('.bg-task-head-count').textContent = n > 0 ? String(n) : '';
        panel.style.display = st.closed ? 'none' : '';

        var list = panel.querySelector('.bg-task-list');
        for (var i = 0; i < st.tasks.length; i++) {
            var tk = st.tasks[i];
            if (!tk.el || !tk.el.parentNode) {
                tk.el = buildRow(tk);
                list.appendChild(tk.el);
            }
            paintRow(tk);
        }
        if (!st.tick && n > 0) startTick(sess, st);
        if (st.tick && n === 0) stopTick(sess, st);
    }

    function buildRow(tk) {
        var row = document.createElement('div');
        row.className = 'bg-task-row';
        row.setAttribute('data-bg-key', tk.key);
        row.innerHTML = ''
            + '<span class="bg-task-row-icon"></span>'
            + '<span class="bg-task-row-main"><span class="bg-task-row-title"></span><span class="bg-task-row-desc"></span></span>'
            + '<span class="bg-task-row-elapsed"></span>'
            + '<button type="button" class="bg-task-kill" title="' + esc(t('chat.bg_task_kill')) + '" aria-label="' + esc(t('chat.bg_task_kill')) + '">' + SVG_TRASH + '</button>';
        row.querySelector('.bg-task-kill').addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            killTask(tk, row);
        });
        return row;
    }

    function paintRow(tk) {
        var row = tk.el;
        if (!row) return;
        row.className = 'bg-task-row bg-' + tk.status + (tk.kind === 'agent' ? ' bg-kind-agent' : ' bg-kind-bash');
        var icon = row.querySelector('.bg-task-row-icon');
        if (tk.status === 'running') icon.innerHTML = '<span class="bg-task-spinner"></span>';
        else if (tk.status === 'done') icon.innerHTML = '<span class="bg-task-mark bg-mark-done">' + SVG_CHECK + '</span>';
        else icon.innerHTML = '<span class="bg-task-mark bg-mark-fail">' + SVG_CROSS + '</span>';
        var titleEl = row.querySelector('.bg-task-row-title');
        titleEl.textContent = tk.titleKey ? t(tk.titleKey) : tk.title;
        if (tk.titleKey) titleEl.setAttribute('data-bg-i18n', tk.titleKey);
        var descEl = row.querySelector('.bg-task-row-desc');
        descEl.textContent = clip(tk.desc, DESC_MAX);
        descEl.title = tk.desc;
        var elapsed = row.querySelector('.bg-task-row-elapsed');
        var elapsedText;
        if (tk.status === 'running') elapsedText = t('chat.bg_task_elapsed_running', { dur: fmtDur(Date.now() - tk.startedAt) });
        else if (tk.status === 'killed') elapsedText = t('chat.bg_task_killed');
        else if (tk.status === 'failed') elapsedText = t('chat.bg_task_elapsed_done');
        else elapsedText = t('chat.bg_task_elapsed_done');
        elapsed.textContent = elapsedText;
        var kill = row.querySelector('.bg-task-kill');
        kill.style.display = tk.status === 'running' ? '' : 'none';
        /* 终态后 3s 内保留，之后整行淡出移除（面板保留直到用户点 ×）。 */
        if (tk.status !== 'running' && !tk._fadeScheduled) {
            tk._fadeScheduled = true;
            var delay = Math.max(0, TERMINAL_HOLD_MS - (Date.now() - (tk.endedAt || Date.now())));
            setTimeout(function () {
                if (!row.parentNode) return;
                row.classList.add('bg-task-row-leaving');
                setTimeout(function () {
                    if (row.parentNode) row.parentNode.removeChild(row);
                    tk.el = null;
                }, FADE_MS);
            }, delay);
        }
    }

    /* ===== 终止 ===== */
    /* 点击即本地置 killed（不等 HTTP）：内核 cancel 后紧跟的 bg_done / agent_end(success:false)
       代表「被终止」而不是「失败」，它们只改写 running 行，所以这里先定格就能保证终态文案
       是「已终止」。HTTP 失败 → 回滚 running；not_found → 任务其实已结束，置 done。 */
    function killTask(tk, row) {
        if (tk.status !== 'running') return;
        var btn = row.querySelector('.bg-task-kill');
        if (btn) btn.disabled = true;
        var st = storeOfTask(tk);
        var ownerSess = st && st.sess;
        var payload = { sessionId: (ownerSess && ownerSess.sessionId) || '', taskKey: tk.killKey || tk.key };
        if (typeof $ !== 'function' || !$.post) { toast('chat.bg_task_kill_failed'); return; }
        tk.status = 'killed';
        tk.killing = true;
        if (st) render(st.sess, st);
        $.post('/web/chat/bg/kill', payload)
            .done(function (res) {
                var data = res && res.data ? res.data : {};
                tk.killing = false;
                if (res && res.code === 200 && data.status === 'killed') {
                    tk.endedAt = Date.now();
                    if (st) render(st.sess, st);
                } else if (res && res.code === 200 && data.status === 'not_found') {
                    /* 旧内核不回 bgKey 时 killKey 退回了 invocationId，查表必然不中：任务多半早已结束。 */
                    tk.status = 'done';
                    tk.endedAt = Date.now();
                    if (st) render(st.sess, st);
                    toast('chat.bg_task_not_found');
                } else {
                    tk.status = 'running';
                    if (st) render(st.sess, st);
                    toast('chat.bg_task_kill_failed', 'error');
                }
            })
            .fail(function () {
                /* 403（非该会话的任务）与网络失败同口径：通用失败提示，不向用户暴露鉴权细节。 */
                tk.killing = false;
                tk.status = 'running';
                if (st) render(st.sess, st);
                toast('chat.bg_task_kill_failed');
            });
    }
    function toast(key, type) {
        var msg = t(key);
        if (typeof showToast === 'function') showToast(msg, type || 'info');
        else if (window.console) console.log('[bg-task]', msg);
    }

    /* ===== 1s 走表 ===== */
    function startTick(sess, st) {
        if (st.tick) return;
        st.tick = setInterval(function () {
            if (!st.panel || !st.panel.parentNode) { stopTick(sess, st); return; }
            var n = runningCount(st);
            if (n === 0) { stopTick(sess, st); return; }
            for (var i = 0; i < st.tasks.length; i++) {
                var tk = st.tasks[i];
                if (tk.status === 'running' && tk.el) {
                    tk.el.querySelector('.bg-task-row-elapsed').textContent =
                        t('chat.bg_task_elapsed_running', { dur: fmtDur(Date.now() - tk.startedAt) });
                }
            }
        }, TICK_MS);
    }
    function stopTick(sess, st) {
        if (st.tick) { clearInterval(st.tick); st.tick = null; }
    }

    /* ===== 语言切换：按任务表重绘（文案只存 key） ===== */
    document.addEventListener('i18n:localeChanged', function () {
        for (var id in sessions) {
            var st = sessions[id];
            if (!st || !st.panel || !st.panel.parentNode) continue;
            for (var i = 0; i < st.tasks.length; i++) paintRow(st.tasks[i]);
            var n = runningCount(st);
            var headKey = n > 0 ? 'chat.bg_task_running_count' : 'chat.bg_task_all_done';
            var headTextEl = st.panel.querySelector('.bg-task-head-text');
            if (headTextEl) {
                headTextEl.textContent = n > 0 ? t(headKey, { n: n }) : t(headKey);
                headTextEl.setAttribute('data-bg-i18n', headKey);
            }
            var closeBtn = st.panel.querySelector('.bg-task-close');
            if (closeBtn) closeBtn.setAttribute('aria-label', t('chat.bg_task_close'));
        }
    });

    /* 会话重置（resetStreamState / 回放 endTurn）：面板留在历史气泡里，任务表按会话 id 保留；
       只有会话对象被销毁时表才会随之无主（内存量级：每会话几条记录，可忽略）。 */
    function resetSession(sess) {
        var st = sess && sessions[sess.sessionId];
        if (!st) return;
        stopTick(sess, st);
    }

    window.GourdBgTasks = {
        onFrame: onFrame,
        onDone: onDone,
        bindCard: bindCard,
        resetSession: resetSession,
        _sessions: sessions
    };
})();
