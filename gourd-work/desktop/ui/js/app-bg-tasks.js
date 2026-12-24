/* ===== app-bg-tasks.js =====
   右侧任务监控栏的「后台任务」分区（2026-12-08 用户拍板：从对话气泡迁到右栏）。

   【为什么不在气泡里】旧形态把面板插在助手气泡内（提示行之前），本轮所有后台任务都往这一块
   卡片里追加：卡片钉在正文上方、越插越长，把对话流撑得很难受（用户报障「一直在顶部这块展示，
   后续任务都往这里面插入，这交互你不觉得有问题嘛」）。现整体迁到右栏（技能调用下方、记忆行
   上方），气泡内【不再】产生任何后台任务 DOM。

   【口径 · 用户拍板】
     · 整会话累计：任务表按会话 id 存，跨轮不清空；已结束的行也留着供回看；
     · 「清空已结束」按钮：只清终态行，running 行不动；
     · 右栏关着就看不见——不自动弹开、不加角标，用户重新打开右栏即可看到（用户原话：
       「隐藏了看不见就看不见呗，再打开的时候能看见不就好了」）；
     · 本会话一条后台任务都没有时整块分区隐藏（空分区是纯噪音）。

   数据来源（全部由 app-streaming.js 喂入 onFrame，本模块不自己订阅流）：
     ① bg_running 帧（transient，不落盘）→ 新增 bash 行，key = args.bgKey；
     ② bg_done 帧（transient）→ bash 行按 args.bgKey 收口（exitCode≠0 → failed）。
        【不要用 action_end 收 bash 行】bg_running 后紧跟的 action_end(toolName=bash) 是
        「bash 工具调用返回了 bg-xxxx」，不是「命令跑完了」——用它配对会让行一启动就被标完成。
     ③ agent_start（background===true）→ 新增子代理行，key = invocationId，
        终止键 killKey = args.bgKey（内核 agent_start_with_key 带出的 bg_gate 注册键
        `task-<id>`）；旧内核不回 bgKey 时退回 invocationId，内核多半回 not_found
        → 按「任务已结束」处理，不在前端拼 token；
     ④ agent_end（后台子代理结束）→ 对应行置 done / failed（已被用户终止的行保持 killed）。
        【2026-12-02 真因】内核 Frame::agent_end 把 `background:true` 写在【帧顶层】
        （chunk.background），args 里没有；旧实现只读 args.background → 后台子代理的结束帧
        永远匹配不上。现两处都读（顶层优先）。

   【done 不收口 running 行 · 2026-12-03 用户拍板（codereview 纠偏）】内核 bg_gate 最多推迟
   2 次（MAX_BG_GATE_DEFERRALS）且明确给模型第二条出路「如实交代后结束」；ask_user / HITL
   挂起更是直接 done_suspended 返回，【不杀】后台任务。于是真实在跑的命令不能被 done 标成
   ✓「已完成」（迟到的 bg_done(exit≠0) 会被忽略，失败被谎报成完成）。现口径：done 只重绘，
   【不动】任何行；真实终态只认 bg_done / agent_end 帧。

   【终态行 · 保留不淡出】done / failed / killed 行【不】在 3s 后淡出移除（用户点 🗑 后要能看到
   结果）；只有用户主动点「清空已结束」才移除。

   【分区 DOM】静态骨架在 index.html（#tmSecBgTasks / #tmBgTasksCount / #tmBgTasksClear /
   #tmBgTasksBody），本模块只往 #tmBgTasksBody 里画行、刷计数与清空按钮可见性。

   【为什么文案存 i18n key 不存译文】translateDOM 只扫 data-i18n，行文案是运行时动态文本
   （含 {dur} 插值）；监听 i18n:localeChanged 时按任务表重绘即可。 */
(function () {
    'use strict';

    var TICK_MS = 1000;
    var DESC_MAX = 120;
    /* 旧内核不带 bgKey 时的兜底 key 序号：用计数器而不是 Date.now()——同一毫秒
       两条后台命令会撞 key，后一条会被 upsert 当成前一条的重发而丢行。 */
    var fallbackSeq = 0;

    /* 与 app-tool-presentation.js 的图标风格一致：viewBox 16、stroke=currentColor。 */
    var SVG_TRASH = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><path d="M2.5 4.5h11M6.5 2.5h3M4 4.5l.7 8.3a1 1 0 0 0 1 .7h4.6a1 1 0 0 0 1-.7L12 4.5M6.6 7v3.6M9.4 7v3.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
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
    /* 「Xm Ys」时长：小时位不单列，长任务按分钟累加即可（行宽有限）。 */
    function fmtDur(ms) {
        var s = Math.max(0, Math.floor(ms / 1000));
        var m = Math.floor(s / 60);
        s = s % 60;
        return m > 0 ? (m + 'm ' + s + 's') : (s + 's');
    }
    /* 后台标记：内核 agent_start / agent_end 两个【生命周期帧】都把 background 写在帧【顶层】
       （protocol/mod.rs agent_start_with_key / agent_end `f.extra("background", true)`，
       #[serde(flatten)] 提升到顶层），args 里没有；只有子代理【内部帧】经 team/mod.rs::stamp
       写 args.background。两处都读（顶层优先），不按帧型分别猜。 */
    function isBgAgent(chunk) {
        if (!chunk) return false;
        if (chunk.background === true) return true;
        var a = chunk.args || {};
        return a.background === true;
    }

    /* ===== 任务表（按会话 · 整会话累计）===== */
    var sessions = Object.create(null);
    function storeOf(sess) {
        var id = sess && (sess.sessionId || sess._bgStoreKey);
        if (!id) return null;
        var st = sessions[id];
        if (!st) {
            st = { tasks: [], sessionId: String(id) };
            sessions[id] = st;
        }
        return st;
    }
    function taskByKey(st, key) {
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].key === key) return st.tasks[i];
        return null;
    }
    function runningCount(st) {
        var n = 0;
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].status === 'running') n++;
        return n;
    }
    function finishedCount(st) {
        var n = 0;
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].status !== 'running') n++;
        return n;
    }

    function upsert(st, def) {
        var tk = taskByKey(st, def.key);
        if (!tk) {
            tk = { key: def.key, killKey: def.killKey || def.key, kind: def.kind, titleKey: def.titleKey || null,
                title: def.title || '', desc: def.desc || '', actionId: def.actionId || null,
                startedAt: def.startedAt || Date.now(), endedAt: null, status: 'running',
                failed: false, killing: false, el: null };
            st.tasks.push(tk);
            return tk;
        }
        if (def.actionId) tk.actionId = tk.actionId || def.actionId;
        return tk;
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
            render();
            return;
        }
        if (type === 'bg_done') {
            /* 命令真正跑完（exit / 被 kill / Stop）。按 bgKey 精确收口；exitCode≠0 → failed。
               行已被用户 kill（status=killed）时不再改写——内核 kill 后本帧仍会到。 */
            settleTerminal(taskByKey(st, args.bgKey || ''), args.exitCode !== 0);
            render();
            return;
        }
        if (type === 'agent_start' && isBgAgent(chunk)) {
            var invId = args.invocationId;
            if (!invId) return;
            /* killKey 优先取 args.bgKey（内核 agent_start_with_key 带出的 bg_gate 注册键
               `task-<id>`，与 /web/chat/bg/kill 的查表键严格一致）。旧内核不回该字段时退回
               invocationId（裸 id，内核多半回 not_found → 行置 done + toast「任务已结束」）。 */
            upsert(st, { key: invId, killKey: args.bgKey || invId, kind: 'agent', title: chunk.toolName || args.agentName || 'agent', desc: chunk.text || args.description || '' });
            render();
            return;
        }
        if (type === 'agent_end' && isBgAgent(chunk)) {
            /* agent_end 不带 bgKey：按 invocationId 建行时 key 就是 invocationId，直接命中。
               被 kill 的子代理：内核 cancel 后 agent_end 带 success:false——但那是用户主动终止，
               不是失败，行保持 killed（「已终止」）。 */
            settleTerminal(taskByKey(st, args.invocationId || ''), args.success === false);
            render();
            return;
        }
        /* action_end 不参与 bash 行收口（见文件头 ②）。 */
    }

    /* done 帧（本轮收口）。【2026-12-03 用户拍板 · codereview 纠偏】只重绘，【不动】任何
       running 行（真在跑的任务不能谎报完成）；终态判定仍由 bg_done / agent_end 帧给出。 */
    function onDone(sess) {
        if (!sess) return;
        var st = sessions[sess.sessionId];
        if (!st) return;
        render();
    }

    /* ===== 右栏渲染（只画当前活动会话的任务表：右栏全局唯一，归属跟随活动会话）=====
       【列表顺序】running 置顶、终态按结束时间倒序：整会话累计后「还在跑的」永远在最上面，
       用户第一眼就能看到并终止；已结束的往下沉。 */
    function currentSid() {
        return (typeof activeSessionId !== 'undefined' && activeSessionId) ? activeSessionId : null;
    }
    function el(id) { return document.getElementById(id); }

    /* 排序只用于「挂载顺序」：有 parentNode 的行不重复插（appendChild 会把它搬到末尾，
       所以每次 render 都按序重排一遍才是幂等的）。 */
    function orderedTasks(st) {
        var list = st.tasks.slice();
        list.sort(function (a, b) {
            var ra = a.status === 'running' ? 0 : 1, rb = b.status === 'running' ? 0 : 1;
            if (ra !== rb) return ra - rb;
            if (ra === 1) return (b.endedAt || 0) - (a.endedAt || 0);   // 终态：最近结束的在上
            return a.startedAt - b.startedAt;                           // running：先启动的在上
        });
        return list;
    }

    function render() {
        var sec = el('tmSecBgTasks');
        if (!sec) return;
        var host = el('tmBgTasksBody');
        var sid = currentSid();
        var st = sid ? sessions[sid] : null;
        var tasks = st ? st.tasks : [];
        if (!tasks.length) {
            sec.hidden = true;
            if (host) host.innerHTML = '';
            ensureTick();
            return;
        }
        sec.hidden = false;
        var n = runningCount(st);
        var cnt = el('tmBgTasksCount');
        if (cnt) cnt.textContent = n > 0 ? String(n) : '';
        var clearBtn = el('tmBgTasksClear');
        if (clearBtn) {
            clearBtn.textContent = t('chat.bg_task_clear_done');
            clearBtn.hidden = finishedCount(st) === 0;
        }
        if (host) {
            /* 切会话后 host 里可能残留上一个会话的行：按 key 归位/清理 */
            var order = orderedTasks(st);
            var mine = Object.create(null);
            for (var i = 0; i < order.length; i++) mine[order[i].key] = true;
            var stale = [];
            for (var c = 0; c < host.children.length; c++) {
                var kid = host.children[c];
                var k = kid.getAttribute && kid.getAttribute('data-bg-key');
                if (!k || !mine[k]) stale.push(kid);
            }
            for (var s = 0; s < stale.length; s++) host.removeChild(stale[s]);
            for (var j = 0; j < order.length; j++) {
                var tk = order[j];
                if (!tk.el) tk.el = buildRow(tk);
                host.appendChild(tk.el);
                paintRow(tk);
            }
        }
        ensureTick();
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
        else if (tk.status === 'killed') icon.innerHTML = '<span class="bg-task-mark bg-mark-killed">' + SVG_CROSS + '</span>';
        else icon.innerHTML = '<span class="bg-task-mark bg-mark-fail">' + SVG_CROSS + '</span>';
        var titleEl = row.querySelector('.bg-task-row-title');
        titleEl.textContent = tk.titleKey ? t(tk.titleKey) : tk.title;
        if (tk.titleKey) titleEl.setAttribute('data-bg-i18n', tk.titleKey);
        var descEl = row.querySelector('.bg-task-row-desc');
        descEl.textContent = clip(tk.desc, DESC_MAX);
        descEl.title = tk.desc;
        var elapsed = row.querySelector('.bg-task-row-elapsed');
        var elapsedText;
        if (tk.status === 'running') {
            elapsedText = tk.killing
                ? t('chat.bg_task_killing')
                : t('chat.bg_task_elapsed_running', { dur: fmtDur(Date.now() - tk.startedAt) });
        }
        else if (tk.status === 'killed') elapsedText = t('chat.bg_task_killed');
        else if (tk.status === 'failed') elapsedText = t('chat.bg_task_failed');
        else elapsedText = t('chat.bg_task_elapsed_done');
        elapsed.textContent = elapsedText;
        var kill = row.querySelector('.bg-task-kill');
        /* 终态行不显示 🗑；killing（已发 kill、等内核收口）期间禁用防连点。 */
        kill.style.display = tk.status === 'running' ? '' : 'none';
        kill.disabled = !!tk.killing;
        /* 【2026-12-02 用户拍板】终态行保留，不淡出移除（只有「清空已结束」会移除）。 */
    }

    /* ===== 清空已结束（用户拍板：整会话累计 + 可清空）===== */
    function clearFinished() {
        var sid = currentSid();
        var st = sid ? sessions[sid] : null;
        if (!st) return;
        var keep = [];
        for (var i = 0; i < st.tasks.length; i++) {
            var tk = st.tasks[i];
            if (tk.status === 'running') { keep.push(tk); continue; }
            if (tk.el && tk.el.parentNode) tk.el.parentNode.removeChild(tk.el);
            tk.el = null;
        }
        st.tasks = keep;
        render();
    }

    /* ===== 终止 ===== */
    /* 点击即本地置「终止中」（killing=true，行仍 running、文案「终止中…」、🗑 禁用），
        内核 cancel 后的 bg_done / agent_end(success:false) 到达时：
          - HTTP 已回 killed → 行定格 killed（「已终止」），后续帧不改写；
          - HTTP 未回（慢）→ 帧到时若 killing 仍为 true，同样定格 killed（内核 cancel 的事实
            就是「被终止」，不是「失败」）。
        HTTP 失败 → 回滚 running（killing=false，🗑 重新可点）；not_found → 任务其实已结束，置 done。 */
    function killTask(tk, row) {
        if (tk.status !== 'running' || tk.killing) return;
        var btn = row.querySelector('.bg-task-kill');
        if (btn) btn.disabled = true;
        var ownerSessionId = '';
        for (var id in sessions) {
            if (sessions[id].tasks.indexOf(tk) >= 0) { ownerSessionId = sessions[id].sessionId; break; }
        }
        var payload = { sessionId: ownerSessionId, taskKey: tk.killKey || tk.key };
        if (typeof $ !== 'function' || !$.post) { toast('chat.bg_task_kill_failed'); if (btn) btn.disabled = false; return; }
        tk.killing = true;
        render();
        $.post('/web/chat/bg/kill', payload)
            .done(function (res) {
                var data = res && res.data ? res.data : {};
                tk.killing = false;
                if (res && res.code === 200 && data.status === 'killed') {
                    if (tk.status === 'running') { tk.status = 'killed'; tk.endedAt = Date.now(); }
                    render();
                } else if (res && res.code === 200 && data.status === 'not_found') {
                    /* 旧内核不回 bgKey 时 killKey 退回了 invocationId，查表必然不中：任务多半早已结束。 */
                    tk.status = 'done';
                    tk.endedAt = Date.now();
                    render();
                    toast('chat.bg_task_not_found');
                } else {
                    render();
                    toast('chat.bg_task_kill_failed', 'error');
                }
            })
            .fail(function () {
                /* 403（非该会话的任务）与网络失败同口径：通用失败提示，不向用户暴露鉴权细节。 */
                tk.killing = false;
                render();
                toast('chat.bg_task_kill_failed');
            });
    }
    function toast(key, type) {
        var msg = t(key);
        if (typeof showToast === 'function') showToast(msg, type || 'info');
        else if (window.console) console.log('[bg-task]', msg);
    }

    /* 收口帧（bg_done / agent_end）到达时的 killed 判定：HTTP 未回但 killing 已发 → 定格 killed。 */
    function settleTerminal(tk, failedIfRunning) {
        if (!tk || tk.status !== 'running') return;
        if (tk.killing) { tk.status = 'killed'; tk.killing = false; tk.endedAt = Date.now(); return; }
        tk.status = failedIfRunning ? 'failed' : 'done';
        tk.failed = !!failedIfRunning;
        tk.endedAt = Date.now();
    }

    /* DOM 淘汰不是会话删除：保留 running 任务的业务状态/killKey，仅丢弃行 DOM；终态数据一并释放。 */
    function evictSessionDom(sessionId) {
        if (!sessionId) return;
        var st = sessions[sessionId];
        if (!st) return;
        var keep = [];
        for (var i = 0; i < st.tasks.length; i++) {
            var tk = st.tasks[i];
            if (tk.el && tk.el.parentNode) tk.el.parentNode.removeChild(tk.el);
            tk.el = null;
            if (tk.status === 'running') keep.push(tk);
        }
        st.tasks = keep;
        render();
        ensureTick();
    }

    /* 真正删除会话时调用：不按数量裁剪、不碰其它会话，也不改变 clearFinished 的手动语义。 */
    function removeSession(sessionId) {
        if (!sessionId) return;
        var st = sessions[sessionId];
        if (!st) { ensureTick(); return; }
        for (var i = 0; i < st.tasks.length; i++) {
            var tk = st.tasks[i];
            if (tk.el && tk.el.parentNode) tk.el.parentNode.removeChild(tk.el);
            tk.el = null;
        }
        st.tasks.length = 0;
        st.sess = null;
        delete sessions[sessionId];
        render();
        ensureTick();
    }

    /* ===== 1s 走表（全局单表：任一会话有 running 行就走）===== */
    var tickTimer = null;
    function anyRunning() {
        for (var id in sessions) if (runningCount(sessions[id]) > 0) return true;
        return false;
    }
    function ensureTick() {
        var any = anyRunning();
        if (any && !tickTimer) tickTimer = setInterval(tick, TICK_MS);
        else if (!any && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    }
    function tick() {
        var sid = currentSid();
        var st = sid ? sessions[sid] : null;
        if (st) {
            for (var i = 0; i < st.tasks.length; i++) {
                var tk = st.tasks[i];
                if (tk.status !== 'running' || !tk.el || !tk.el.parentNode) continue;
                tk.el.querySelector('.bg-task-row-elapsed').textContent =
                    tk.killing ? t('chat.bg_task_killing') : t('chat.bg_task_elapsed_running', { dur: fmtDur(Date.now() - tk.startedAt) });
            }
        }
        ensureTick();
    }

    /* ===== 分区折叠 / 清空按钮接线 =====
       折叠由 app-task-monitor.js 的 initSections 统一接管（它遍历全部 .tm-sec-head，
       本分区在 index.html 里就是同构的 .tm-section/.tm-sec-head，data-tm-sec="bgtasks"）；
       本模块只接「清空已结束」。 */
    (function initActions() {
        var clearBtn = el('tmBgTasksClear');
        if (clearBtn) clearBtn.addEventListener('click', function () { clearFinished(); });
    })();

    /* ===== 语言切换：按任务表重绘（文案只存 key）===== */
    document.addEventListener('i18n:localeChanged', function () { render(); });

    window.GourdBgTasks = {
        onFrame: onFrame,
        onDone: onDone,
        /* 右栏打开 / 活动会话切换时调用（app-task-monitor.openMonitor、app-base.setActiveSession） */
        refresh: render,
        clearFinished: clearFinished,
        evictSessionDom: evictSessionDom,
        removeSession: removeSession,
        _sessions: sessions
    };
})();
