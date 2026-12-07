/* ===== app-bg-tasks.js =====
   对话气泡内的「后台任务」面板（2026-11 用户拍板：WorkBuddy 形态；2026-12-02 用户定口径）。

   【定位 · 当轮反馈，不常驻】面板只反映「本轮正在执行」的后台任务：bash run_in_background 与
   task/multitask background=true 提交之后，主代理继续推进，用户只能从「查看后台输出」这类
   工具卡名猜测有东西在跑。本面板把「有什么在后台、跑了多久、是否完成」收进本轮助手气泡内的
   一块面板，并提供终止入口。【用户明令】它不是全局任务列表——不常驻、不跨轮汇总。

   数据来源（全部由 app-streaming.js 喂入 onFrame，本模块不自己订阅流）：
     ① bg_running 帧（transient，不落盘）→ 新增 bash 行，key = args.bgKey；
     ② bg_done 帧（transient）→ bash 行按 args.bgKey 收口（exitCode≠0 → failed）。
        【不要用 action_end 收 bash 行】bg_running 后紧跟的 action_end(toolName=bash) 是
        「bash 工具调用返回了 bg-xxxx」，不是「命令跑完了」——用它配对会让行一启动就被标完成。
     ③ agent_start（args.background===true）→ 新增子代理行，key = invocationId，
        终止键 killKey = args.bgKey（内核 agent_start_with_key 带出的 bg_gate 注册键
        `task-<id>`）；旧内核不回 bgKey 时退回 invocationId，内核多半回 not_found
        → 按「任务已结束」处理，不在前端拼 token；
     ④ agent_end（后台子代理结束）→ 对应行置 done / failed（已被用户终止的行保持 killed）。
        【2026-12-02 真因】内核 Frame::agent_end 把 `background:true` 写在【帧顶层】
        （chunk.background），args 里没有；旧实现只读 args.background → 后台子代理的结束帧
        永远匹配不上：行永远 running、🗑 永远在、头部计数永不归零、面板永远「N 个运行中」。
        现两处都读（顶层优先）。

   【面板归属 · 按 run 不按会话】面板缓存 st.panel 只在「同一 run」内复用：新一轮（runId
   变化）的 bg 帧到达时若旧面板还挂在上一轮气泡里，不得复用——否则用户在新一轮看不到面板，
   行被追加进历史气泡（用户报障「看不到有哪些在跑」的来源之一）。旧面板就地收口（见 rotateStoreForRun）。

   【done 不收口 running 行 · 2026-12-03 用户拍板（codereview 纠偏）】上一版为修「任务都结束了
   还显示执行中」改成「done 即把 running 行标完成」，前提是「内核有 bg_gate，能走到 done 就意味着
   后台任务都结束了」——这个前提【是错的】（core/src/react/bg_gate.rs 原文）：门禁最多推迟
   2 次（MAX_BG_GATE_DEFERRALS），且明确给模型第二条出路「如实交代后结束」；ask_user / HITL
   挂起更是直接 done_suspended 返回，【不杀】后台任务。于是真实在跑的命令被标成 ✓「已完成」，
   迟到的 bg_done(exit≠0) 又被 settleTerminal 忽略——面板把失败谎报成完成。
   现口径：done【不动】running 行，只把头部切成「后台任务仍在运行」（bg_task_still_running），
   行继续走表、🗑 可终止；真实终态只认 bg_done / agent_end 帧。仍全终态 → 头部「已完成」。
   【可见性联动】有 running 行的面板【不随整轮折叠】（app-turn-display.js classifyChildren 按
   .bg-task-panel:not(.bg-all-done) 归 keep），否则「还在跑却被藏起来」失去唯一终止入口；
   全终态才作为过程证据折叠。done 之后又来建行帧（内核 post_run_tx 保活会继续推后台子代理
   帧）时，若面板已被折叠，render 会经 refreshInteractiveBoundary 重算把它放出来。

   【终态行 · 保留不淡出】done / failed / killed 行【不】在 3s 后淡出移除（用户拍板「真终止 +
   行保留『已终止』」）：用户点 🗑 后要能看到结果；淡出移除还会让 tk.el=null 后被 render 重新
   buildRow 复活（旧实现的「幽灵行」bug）。终态行由 bg_done / agent_end 帧收口；本轮 done
   到达时若已全部终态，头部显示「后台任务已完成」且 × 可收起（仍 running 的见上段）。

   【折叠归属 · 2026-12-03 用户报障】「现在任务卡片也随正文展示，和产物卡片一样了，这个不对吧」：
   全终态的面板是「本轮 agent 干了什么」的过程证据，不是常驻结论：不在 app-turn-display.js 的
   KEEP_VISIBLE 白名单里，轮结束随过程区一起被整轮 Compact 折叠，点摘要展开才见。
   【例外】仍有 running 行的面板不折叠（见上段「可见性联动」）：运行态它是气泡里的一级块，随时可终止。

   面板 DOM：插在温馨提示行（.thinking-wait-row）之前、页脚之前，每条助手气泡最多一块
   （提示行恒在气泡底部，面板不能挤到它下方；见 ensurePanel）。
   回放态（sess._replaying）不建：bg_running/bg_done 不落盘不会回放；历史里的 agent_start
   即使 background=true 任务也早已结束，建「运行中」行是谎言。

   【为什么文案存 i18n key 不存译文】translateDOM 只扫 data-i18n，面板文案是运行时
   动态文本（含 {n}/{dur} 插值）；监听 i18n:localeChanged 时按任务表重绘即可（tagToolName 思路）。 */
(function () {
    'use strict';

    var TICK_MS = 1000;
    var DESC_MAX = 120;
    /* 旧内核不带 bgKey 时的兜底 key 序号：用计数器而不是 Date.now()——同一毫秒
       两条后台命令会撞 key，后一条会被 upsert 当成前一条的重发而丢行。 */
    var fallbackSeq = 0;

    /* 与 app-tool-presentation.js 的图标风格一致：viewBox 16、stroke=currentColor。 */
    var SVG_CLOCK = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.5V8l2.4 1.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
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
    /* 后台标记：内核 agent_start / agent_end 两个【生命周期帧】都把 background 写在帧【顶层】
       （protocol/mod.rs agent_start_with_key:409 / agent_end:465 `f.extra("background", true)`，
       #[serde(flatten)] 提升到顶层），args 里没有；只有子代理【内部帧】（它的 action/reason
       转发）经 team/mod.rs::stamp 写 args.background。两处都读（顶层优先），不按帧型分别猜。 */
    function isBgAgent(chunk) {
        if (!chunk) return false;
        if (chunk.background === true) return true;
        var a = chunk.args || {};
        return a.background === true;
    }

    /* ===== 任务表（按会话）===== */
    var sessions = Object.create(null);
    function storeOf(sess) {
        var id = sess && (sess.sessionId || sess._bgStoreKey);
        if (!id) return null;
        var st = sessions[id];
        if (!st) {
            st = { tasks: [], panel: null, panelRow: null, panelRunId: null, tick: null, closed: false, turnDone: false, sess: sess };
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
                desc: def.desc || '', actionId: def.actionId || null, startedAt: def.startedAt || Date.now(),
                endedAt: null, status: 'running', failed: false, killing: false, el: null, card: null, runId: st.panelRunId || null };
            st.tasks.push(tk);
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
        /* 退役表（跨轮未结束的任务，面板仍在上一轮气泡里）：终止请求的 owner 从退役表的 sess 取。 */
        for (var i = 0; i < retiredStores.length; i++) {
            if (retiredStores[i].tasks.indexOf(tk) >= 0) return retiredStores[i];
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
        /* 【按 run 归属 · 建行之前】runId 变化（新一轮）时旧面板留在上一轮气泡里不复用，
           任务表清空重开——必须在 upsert 之前做，否则刚建的本轮行会被清掉。详见 ensurePanel。 */
        if (type === 'bg_running' || (type === 'agent_start' && isBgAgent(chunk))) rotateStoreForRun(sess, st);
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
            var bDone = taskByKeyAny(st, args.bgKey || '');
            settleTerminal(bDone, args.exitCode !== 0);
            render(sess, st);
            return;
        }
        if (type === 'agent_start' && isBgAgent(chunk)) {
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
        if (type === 'agent_end' && isBgAgent(chunk)) {
            /* 【2026-12-02】background 判定兼容帧顶层（内核真实写法），详见文件头 ④。
               agent_end 不带 bgKey：按 invocationId 建行时 key 就是 invocationId，直接命中。
               被 kill 的子代理：内核 cancel 后 agent_end 带 success:false——但那是用户主动终止，
               不是失败，行保持 killed（「已终止」）。 */
            var aEnd = taskByKeyAny(st, args.invocationId || '');
            settleTerminal(aEnd, args.success === false);
            render(sess, st);
            return;
        }
        /* action_end 不再参与 bash 行收口（见文件头 ②）。 */
    }

    /* 把 appendAgentBadge 建出的卡片引用交给任务表（面板行与卡片的归属对齐，供后续扩展）。 */
    function bindCard(sess, invocationId, card) {
        if (!sess || !invocationId || !card) return null;
        var st = storeOf(sess);
        if (!st) return null;
        var tk = taskByKey(st, invocationId);
        if (tk) tk.card = card;
        return tk;
    }

    /* done 帧（本轮收口）。【2026-12-03 用户拍板 · codereview 纠偏】只记 turnDone 标记并重绘头部，
       【不动】任何 running 行：内核 bg_gate 最多推迟 2 次、允许「如实交代后结束」，ask_user /
       HITL 挂起直接 done_suspended 返回且不杀任务——done 时后台任务完全可能还在跑。把它标成
       ✓「已完成」是谎报（且迟到的 bg_done(exit≠0) 会被 settleTerminal 忽略，失败被吞成完成）。
       上一版「done 即收口」要解决的截图报障（go test 早已结束仍「已运行 6m 58s」）真因是
       bg_done 帧丢失/迟到，不是 done 没收口——现口径下：头部切「后台任务仍在运行」与运行态
       区分开，行继续走表等待真实终态帧；用户仍可 🗑 终止。 */
    function onDone(sess) {
        if (!sess) return;
        var st = sessions[sess.sessionId];
        if (!st) return;
        st.turnDone = true;
        if (!st.panel || !st.panel.parentNode) return;
        settlePanel(sess, st);
    }

    /* 头部文案 / 计数 / bg-all-done 类的【唯一】写点：
         · 有 running 行：主轮未 done → 「N 个后台任务运行中」+ 计数徽标；
                       主轮已 done（turnDone / 退役表）→ 「后台任务仍在运行」+ 计数徽标；
         · 无 running 行：「后台任务已完成」，无徽标，挂 .bg-all-done。
       bg-all-done 同时是 app-turn-display.js 折叠归类的判据（有它才允许随整轮折叠）。 */
    function paintHead(st, panel) {
        if (!panel) return;
        var n = runningCount(st);
        var headKey = n > 0 ? (st.turnDone ? 'chat.bg_task_still_running' : 'chat.bg_task_running_count') : 'chat.bg_task_all_done';
        var headTextEl = panel.querySelector('.bg-task-head-text');
        if (headTextEl) {
            headTextEl.textContent = n > 0 ? t(headKey, { n: n }) : t(headKey);
            headTextEl.setAttribute('data-bg-i18n', headKey);
        }
        var cnt = panel.querySelector('.bg-task-head-count');
        if (cnt) cnt.textContent = n > 0 ? String(n) : '';
        panel.classList.toggle('bg-all-done', n === 0);
    }

    /* 面板收口：按当前任务表决定保留/移除。全部终态 → 头部「已完成」；零行 → 整块移除。 */
    function settlePanel(sess, st) {
        var panel = st.panel;
        if (!panel || !panel.parentNode) return;
        var alive = 0;
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].el && st.tasks[i].el.parentNode) alive++;
        if (alive === 0) {
            if (panel.parentNode) panel.parentNode.removeChild(panel);
            st.panel = null; st.panelRow = null; st.panelRunId = null;
            stopTick(sess, st);
            return;
        }
        render(sess, st);
    }

    /* 按 run 归属：本轮第一条建行帧到达时，若缓存面板属于别的 run：整张表（含面板）退役——
       面板留在上一轮气泡里（终态行保留供回看；跨轮未结束的任务继续走表、可终止），本轮新面板
       另起一张任务表。只在【建行帧】入口调用（upsert 之前），收口帧（bg_done / agent_end）不触发
       轮换——它们属于旧 run 的收尾，必须继续命中旧任务表（taskByKeyAny 反查退役表）。
       零可见行的空面板（极少见）才整块移除。 */
    function rotateStoreForRun(sess, st) {
        var runId = sess.currentRunId || null;
        if (!st.panel || !st.panel.parentNode || st.panelRunId == null || runId == null || st.panelRunId === runId) return;
        var alive = 0;
        for (var i = 0; i < st.tasks.length; i++) if (st.tasks[i].el && st.tasks[i].el.parentNode) alive++;
        if (alive === 0) { settlePanel(sess, st); return; }
        /* 退役表所属的轮已结束：头部按「仍在运行」口径（turnDone），其 running 行不折叠。 */
        retiredStores.push({ tasks: st.tasks, panel: st.panel, panelRow: st.panelRow, panelRunId: st.panelRunId, sess: sess, turnDone: true });
        if (retiredStores.length > 20) retiredStores.shift();
        st.panel = null; st.panelRow = null; st.panelRunId = null;
        st.tasks = [];
        st.closed = false;
        st.turnDone = false;
    }
    var retiredStores = [];
    function retiredRunning() {
        for (var i = 0; i < retiredStores.length; i++) if (runningCount(retiredStores[i]) > 0) return true;
        return false;
    }
    /* 收口帧查行：先查当前表，再查已退役的旧 run 表（跨轮未结束任务的 bg_done / agent_end）。 */
    function taskByKeyAny(st, key) {
        var tk = taskByKey(st, key);
        if (tk) return tk;
        for (var i = retiredStores.length - 1; i >= 0; i--) {
            tk = taskByKey(retiredStores[i], key);
            if (tk) return tk;
        }
        return null;
    }
    /* 退役表里的行收口后重绘其所属面板（面板仍挂在旧气泡，所属轮已 done）。 */
    function repaintRetired() {
        for (var i = 0; i < retiredStores.length; i++) {
            var rs = retiredStores[i];
            for (var j = 0; j < rs.tasks.length; j++) paintRow(rs.tasks[j]);
            if (rs.panel) paintHead(rs, rs.panel);
        }
    }

    /* ===== 面板渲染 ===== */
    function ensurePanel(sess, st) {
        if (st.panel && st.panel.parentNode) return st.panel;
        /* 落点（2026-12-01 与提示行「恒在气泡底部」口径对齐）：面板插在提示行【之前】，
           提示行不存在时插在页脚之前。这样后续工具卡以提示行为锚插到它上方时，会
           自然落在面板之后（md > tool > panel > [提示行] > footer），不会把面板顶离
           内容流末尾，也不会挤走提示行的底部位置。 */
        if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) {
            if (typeof ensureAssistantBubble === 'function') ensureAssistantBubble(sess);
        }
        if (!sess.currentBubbleEl || !sess.currentBubbleEl.parentNode) return null;
        var runId = sess.currentRunId || null;
        var bubble = sess.currentBubbleEl.parentNode;
        if (bubble.querySelector && bubble.querySelector('.bg-task-panel')) {
            st.panel = bubble.querySelector('.bg-task-panel');
            st.panelRunId = runId;
            return st.panel;
        }
        var panel = document.createElement('div');
        panel.className = 'bg-task-panel';
        panel.setAttribute('data-bg-panel', '1');
        if (runId) panel.setAttribute('data-run-id', runId);
        var footer = bubble.querySelector('.msg-meta-row') || bubble.querySelector('.msg-actions');
        /* 锚点优先级：提示行（须仍挂在本气泡内）> 页脚 > 气泡末尾 */
        var anchor = sess.thinkingEl && sess.thinkingEl.parentNode === bubble ? sess.thinkingEl : (footer || null);
        bubble.insertBefore(panel, anchor);
        /* 面板不进批次成员（不走 noteProcessInsert）。整轮 Compact 归类在 app-turn-display.js：
           全终态 → 过程证据随摘要折叠；仍有 running 行 → keep 常驻（终止入口）。 */
        st.panel = panel;
        st.panelRow = bubble;
        st.panelRunId = runId;
        return panel;
    }

    /* 【折叠联动 · 2026-12-03】面板被整轮 Compact 标了 data-turn-process（全终态时折叠的）
       之后又来建行帧（内核 post_run_tx 保活会在 run 结束后继续推后台子代理帧；或挂起恢复段
       带同一 runId 的新任务），行进了隐藏面板 = 「还在跑却被藏起来」，用户失去终止入口。
       有 running 行时必须重算所属气泡的折叠：refreshInteractiveBoundary 只对【已折过】
       （有 .turn-compact-toggle）的气泡重跑，未折过的零改动；classifyChildren 按
       .bg-task-panel:not(.bg-all-done) 把它归 keep。纯展示增强：异常吞掉。 */
    function ensureFoldRefresh(panel) {
        if (!panel || !panel.parentNode) return;
        if (panel.getAttribute('data-turn-process') === null) return;
        if (!window.GourdTurnCompact || typeof window.GourdTurnCompact.refreshInteractiveBoundary !== 'function') return;
        try { window.GourdTurnCompact.refreshInteractiveBoundary(panel, { ended: true }); } catch (e) { /* 展示增强 */ }
    }

    function render(sess, st) {
        var panel = ensurePanel(sess, st);
        if (!panel) return;
        var n = runningCount(st);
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
            panel.querySelector('.bg-task-close').addEventListener('click', function () {
                /* 只收起不改任务。用类名而不是 inline style：展开态 app.css 的
                   `.turn-compact-open > [data-turn-process]{display:block!important}` 会压过
                   inline display:none（!important 规则胜过非 important 的 inline），
                   bg-panel-closed 以更高特异性 + !important 反压（bg-tasks.css）。 */
                panel.classList.add('bg-panel-closed');
                st.closed = true;
            });
        }
        paintHead(st, panel);
        panel.classList.toggle('bg-panel-closed', !!st.closed);

        var list = panel.querySelector('.bg-task-list');
        for (var i = 0; i < st.tasks.length; i++) {
            var tk = st.tasks[i];
            if (!tk.el || !tk.el.parentNode) {
                tk.el = buildRow(tk);
                list.appendChild(tk.el);
            }
            paintRow(tk);
        }
        if (!st.tick && (n > 0 || retiredRunning())) startTick(sess, st);
        if (st.tick && n === 0 && !retiredRunning()) stopTick(sess, st);
        repaintRetired();
        if (n > 0) ensureFoldRefresh(panel);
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
        /* 【2026-12-02 用户拍板】终态行保留，不淡出移除。 */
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
        var st = storeOfTask(tk);
        var ownerSess = st && st.sess;
        var payload = { sessionId: (ownerSess && ownerSess.sessionId) || '', taskKey: tk.killKey || tk.key };
        if (typeof $ !== 'function' || !$.post) { toast('chat.bg_task_kill_failed'); if (btn) btn.disabled = false; return; }
        tk.killing = true;
        if (st) render(st.sess, st);
        $.post('/web/chat/bg/kill', payload)
            .done(function (res) {
                var data = res && res.data ? res.data : {};
                tk.killing = false;
                if (res && res.code === 200 && data.status === 'killed') {
                    if (tk.status === 'running') { tk.status = 'killed'; tk.endedAt = Date.now(); }
                    if (st) render(st.sess, st);
                } else if (res && res.code === 200 && data.status === 'not_found') {
                    /* 旧内核不回 bgKey 时 killKey 退回了 invocationId，查表必然不中：任务多半早已结束。 */
                    tk.status = 'done';
                    tk.endedAt = Date.now();
                    if (st) render(st.sess, st);
                    toast('chat.bg_task_not_found');
                } else {
                    if (st) render(st.sess, st);
                    toast('chat.bg_task_kill_failed', 'error');
                }
            })
            .fail(function () {
                /* 403（非该会话的任务）与网络失败同口径：通用失败提示，不向用户暴露鉴权细节。 */
                tk.killing = false;
                if (st) render(st.sess, st);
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

    /* ===== 1s 走表 ===== */
    function tickTable(tasks) {
        var n = 0;
        for (var i = 0; i < tasks.length; i++) {
            var tk = tasks[i];
            if (tk.status !== 'running') continue;
            n++;
            if (tk.el && tk.el.parentNode) {
                tk.el.querySelector('.bg-task-row-elapsed').textContent =
                    tk.killing ? t('chat.bg_task_killing') : t('chat.bg_task_elapsed_running', { dur: fmtDur(Date.now() - tk.startedAt) });
            }
        }
        return n;
    }
    function startTick(sess, st) {
        if (st.tick) return;
        st.tick = setInterval(function () {
            var n = tickTable(st.tasks);
            for (var i = 0; i < retiredStores.length; i++) n += tickTable(retiredStores[i].tasks);
            if (n === 0) stopTick(sess, st);
        }, TICK_MS);
    }
    function stopTick(sess, st) {
        if (st.tick) { clearInterval(st.tick); st.tick = null; }
    }

    /* ===== 语言切换：按任务表重绘（文案只存 key）。退役表面板同样要重绘头部。 ===== */
    document.addEventListener('i18n:localeChanged', function () {
        for (var id in sessions) {
            var st = sessions[id];
            if (!st) continue;
            if (st.panel && st.panel.parentNode) {
                for (var i = 0; i < st.tasks.length; i++) paintRow(st.tasks[i]);
                paintHead(st, st.panel);
                var closeBtn = st.panel.querySelector('.bg-task-close');
                if (closeBtn) closeBtn.setAttribute('aria-label', t('chat.bg_task_close'));
            }
        }
        repaintRetired();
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
