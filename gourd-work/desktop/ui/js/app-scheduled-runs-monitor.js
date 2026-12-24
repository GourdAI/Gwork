/* ===== app-scheduled-runs-monitor.js =====
   右栏「定时任务执行记录」分区（2026-12-18 用户拍板）。

   【为什么需要它】
   用户报障：「右侧我记得上次说了根据我上次发的展示定时任务执行记录，现在怎么还是对话任务的
   那种」。查证结论：定时任务的「运行记录」右栏只在左侧「定时任务」独立页里做过（2026-12-16），
   **对话页右栏从未接入过** —— 不是被覆盖，是这个联动从未实现。本模块补上它。

   【2026-12-21】定时任务独立页的右栏「运行记录」已按用户要求整块删除（点任务卡直接
   进该任务的执行对话），本模块成为「运行记录」的唯一宿主。下文提到的「独立页 /
   app-automation.js 的 runItemHtml / renderRunDetail / formatRunHeadTime /
   formatRunDuration / scheduleRunsPoll」都是当时的参照实现，那些函数已随独立页右栏
   一并删除 —— 口径以本模块为准，别再照旧注释去找它们。

   【判定：当前会话是不是某定时任务的执行会话】
   不新增内核接口：`/web/chat/scheduled/list` 的每个任务已带 `runtimeSessionId`（执行会话 id，
   形如 `work-xxxxxxxx`），与当前 `activeSessionId` 逐一比对即可。命中即展示该任务的记录。
   ⚠ 任务被内核收走（目标达成 / 跑满轮次会自动 remove）时列表里查不到 → 分区隐藏，
   这是正确行为（会话本身还在，但已经没有「任务」可展示记录）。

   【数据】
   复用定时任务页同一对端点，语义与列表页完全一致：
     GET /web/chat/scheduled/history?taskId=  → { taskId, running, sessionId, runs: [...] }
     GET /web/chat/scheduled/run?taskId=&runId= → 单次详情（prompt / answer / steps）
   渲染口径沿用原独立页右栏那套「一条 = 一次执行」的卡片式记录（历史参照，那些函数已
   随独立页右栏一并删除）。

   【装载顺序】必须在 app-automation.js 之后（复用其口径已无必要，但依赖
   GourdI18n 与会话切换钩子）；app-bootstrap.js 的 APP_SCRIPTS 已按此排列。

   【2026-12-18 无头浏览器实测修掉的一批缺陷】见各函数处的 ⚠ 注释，勿回退：
     ① 老格式记录（只有 completed/result，无 status）被渲染成红色「执行失败」；
     ② i18n 参数没传 → 界面出现裸 `{0}`（「第 {0} 次执行」「耗时 {0}」「工具调用（{0}）」）；
     ③ 详情只读 `answer`，老格式正文在 `result` → 老记录点开显示「本次执行未产出结果」；
     ④ 错误原因 `error` 没渲染；工具步骤丢了 `summary` 与失败态；
     ⑤ 老格式记录谎报「本次执行没有工具调用」（它压根没有 steps 字段）；
     ⑥ 详情请求与列表请求共用一个序号 → 一次列表刷新就把在途详情作废，**内容永久停在「加载中」**；
     ⑦ `hide()` 不清标题/计数 → 切到普通会话后标题仍留着上一个任务名；
     ⑧ 右栏用标题栏按钮（toggleTaskMonitor）打开时**不刷新** —— 关闭期间新跑完的执行看不到；
     ⑨ 右栏关闭时每次切会话仍打一次 `/scheduled/list`（无谓请求，且与 app-task-monitor 的门禁口径不一致）；
     ⑩ 时间格式与独立页不一致（独立页是参照稿形态「周二 12月15日 19:30」）。 */
(function () {
    'use strict';

    var LIST_URL = '/web/chat/scheduled/list';
    var HISTORY_URL = '/web/chat/scheduled/history';
    var RUN_URL = '/web/chat/scheduled/run';

    var $sec = null, $body = null, $title = null, $count = null;
    /* 【2026-12-19 用户拍板】点某一次执行 → 该次记录在**内容区**按【对话形态】展示
       （不是自造一套详情页）。宿主是盖在消息区上的一个同构容器（见 openTurn），
       里面放的是与真实会话完全同一套 DOM，由现有对话渲染管线产出。 */
    var turnSess = null;       // 渲染这一轮用的**伪会话**（不进 sessionMap，不参与流式/回放）
    var viewOpen = false;      // 内容区当前是否正盖着某一次执行记录
    var currentTaskId = '';
    var currentTaskName = '';
    var runsCache = null;
    var detailRunId = '';
    var shownSid = '';       // 当前分区内容对应的会话 id（防「A 会话显示 B 任务」与陈旧闪现）
    var reqSeq = 0;          // 列表请求序号：晚到的旧响应直接丢弃
    var detailSeq = 0;       // ⚠ 详情请求**独立**序号（与 reqSeq 分开，见 openDetail 注释）
    var taskLookupSeq = 0;   // 反查任务那一步单独一个序号（它自己也会被会话切换打断）

    /* ⚠ 必须把 params 透传给 GourdI18n.t —— 它按 `{0}` / `{key}` 做替换。
       旧实现 `t(key)` 只有一个形参，于是 `automation.runs.iteration` / `duration` /
       `steps` 三个带参键在界面上渲染成裸的「第 {0} 次执行」「耗时 {0}」「工具调用（{0}）」
       （浏览器实测截图确认）。 */
    function t(key, params) {
        if (window.GourdI18n && typeof window.GourdI18n.t === 'function') return window.GourdI18n.t(key, params);
        return key;
    }
    function tt(key, fallback, params) {
        var v = t(key, params);
        return (v && v !== key) ? v : fallback;
    }
    /* ⚠【codereview 2026-12-18 · P1】转义必须走 app-base.js 的**全局函数** `escapeHtml`，
       不能读 `window.escapeHtml` —— app-base.js 里它是 `function escapeHtml(str){...}`（顶层
       函数声明），在浏览器里顶层 `function` 会成为 window 属性，但本仓同时被 Electron /
       打包器 / 测试沙箱装载，属性是否落到 window 上并不保证（app-access-mode.js 与
       app-composer-kit.js 的同款守卫就是为了这个）。一旦取不到就会落到下面的**手写弱分支**，
       而它只转 `& < >`，**漏了双引号** —— 本模块有多处把值拼进 `attr="..."`（data-run /
       title / aria-label），内核下发的 `runId` / `summary` 含一个 `"` 就能截断属性、
       注入 `onerror=`。故：先试 window 属性，再试全局标识符，两者都取不到就**拒绝拼接**
       （返回全转义的兜底串，含引号与单引号）。 */
    function esc(s) {
        var str = String(s == null ? '' : s);
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(str);
        // 全局标识符分支：app-base.js 的顶层 function 在多数装载形态下可直接按名字取到
        try {
            if (typeof escapeHtml === 'function') return escapeHtml(str);
        } catch (e) { /* 未声明时 typeof 不会抛，这里只是防御 */ }
        return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function apiUrl(path) {
        return (typeof window.__gworkApiUrl === 'function') ? window.__gworkApiUrl(path) : path;
    }
    function currentSession() {
        if (typeof window.activeSessionId === 'string' && window.activeSessionId) return window.activeSessionId;
        if (typeof window.SESSION_ID === 'string' && window.SESSION_ID) return window.SESSION_ID;
        return '';
    }
    /** 右栏是否开着：与 app-task-monitor.js 的 isOpen() 同一判据（body 上的类）。
     *  ⚠ 关闭时**不得**发任何请求 —— 旧实现每次切会话都打一次 /scheduled/list（实测：右栏关闭
     *  状态下连切 3 个会话发出 3 个请求），既是无谓开销，也与 app-task-monitor 的
     *  `refreshTaskMonitor`（`if (!isOpen()) return`）口径不一致。 */
    function isDrawerOpen() {
        return !!(document.body && document.body.classList
            && document.body.classList.contains('task-monitor-open'));
    }
    /** 当前是不是对话视图（口径与 app-task-monitor.js 的 isWelcomePage() 同源：
     *  `#chatView` 带 .active 才是）。右栏本身在欢迎页是打不开的，但**本模块的分区不归
     *  openMonitor 管** —— 反查响应晚到时会绕过那道门禁，故每个响应回来都得自己再判一次。 */
    function isChatView() {
        var cv = document.getElementById('chatView');
        return !!(cv && cv.classList && cv.classList.contains('active'));
    }

    /* ---------- 内容区：当轮记录按【对话形态】渲染（2026-12-19 用户拍板） ----------
       用户原话：「内容区按照对话任务的形式展示当轮的就好了，不要又造个展现形态」。
       故这里**不**自造任何排版：宿主只是「盖在消息区上的一个容器」，里面放的是
       与真实会话**完全同一套 DOM**（.messages-inner > .msg-row.user / .msg-row.assistant
       / .tool-card / .chunk-error），全部由现有对话渲染管线产出：
         任务指令 → appendUserMessage（用户气泡）
         工具步骤 → appendActionStartChunk + appendActionEndChunk（工具卡）
         答复     → ensureAssistantBubble + renderMd（助手气泡正文）
         失败原因 → appendErrorChunk（错误块，折叠白名单，永远可见）
       宿主本身必须存在（不能清空真实会话容器：那会毁掉正在流式的那一轮），
       但它只是容器，不构成新的展现形态。 */

    /* 伪会话 id：绝不能与真实会话 id（work-…）相同，也绝不能等于 activeSessionId ——
       渲染管线里一票「只对活动会话生效」的副作用（自动滚到底、重建刻度带、rerun/continue
       触发）全靠 sessionId !== activeSessionId 这个判据被挡掉。 */
    var TURN_SID = 'scheduled-run-turn';
    var prevScrollTop = 0;     // 关闭后还原真实会话的阅读位置
    var openedSid = '';        // 打开那一刻的活动会话（关闭时只在会话没变的情况下还原滚动位置）

    function toMs(raw) {
        if (!raw) return 0;
        var ms = (typeof raw === 'number') ? raw : Date.parse(String(raw));
        return (isFinite(ms) && ms > 0) ? ms : 0;
    }

    /** 伪会话：优先用 app-base.js 的 SessionState（字段最全，渲染管线就是按它写的），
     *  取不到时退到手写的最小字段集。**绝不登记进 sessionMap** —— 登记了会被
     *  evictInactiveSessions 当成真实会话清 DOM、会被 setActiveSession 当成活动会话。 */
    function makeTurnSession() {
        if (typeof SessionState === 'function') {
            try { return new SessionState(TURN_SID); } catch (e) { /* 落到手写兜底 */ }
        }
        var el = document.createElement('div');
        el.className = 'messages-inner';
        return {
            sessionId: TURN_SID, container: el, renderTarget: null,
            userMsgCounter: 0, toolCardsById: {}, completedActionIds: {},
            agentStates: {}, agentCards: {}, isStreaming: false
        };
    }

    /** 建（或重建）内容区宿主：与真实会话容器**同构**（.messages-inner，同一个父节点
     *  #messagesWrap → 同一套 CSS、同一套滚动）。
     *  ⚠ 让位一律只靠 CSS 挂类（#messagesWrap.scheduled-run-turn-open > :not(#scheduledRunView)），
     *    **绝不**去动真实会话容器 / 加载更多按钮 / 刻度带的 display —— 靠 JS hide 再 show
     *    还原有两条回不去的路：① 会话切走时 setActiveSession 已把它 hide 过，closeTurn
     *    若仍 show 会同时显示两个会话；② 期间别的模块（updateLoadMoreBtn 等）按自己的
     *    口径重建/移除过节点，还原时会把过期状态写回去。挂类则由 CSS 一条规则收口，
     *    摘类即复原，不存在状态漂移。 */
    function openTurn() {
        var wrap = document.getElementById('messagesWrap');
        if (!wrap) return null;
        if (!viewOpen) {
            prevScrollTop = wrap.scrollTop || 0;
            openedSid = currentSession();
            /* 用户正在读这条记录：期间真实会话若还在流式输出，自动置底不得把视口拽走
               （app-base.js 的视口锚定锁就是干这个的，带安全阀定时器，不会永久锁死）。
               ⚠【codereview 2026-12-19 · P1】用**具名**持有：那把锁是全局单例且无主，
               历史向上翻页也在用它；若这里收口时无条件 release，会把翻页仍在生效的锁
               提前放掉（用户正在读旧历史却被流式拽回底部）。具名 API 保证只放自己加的锁。 */
            if (typeof holdScrollAnchorAs === 'function') { try { holdScrollAnchorAs('scheduled-runs', 120000); } catch (e) { /* 增强 */ } }
            else if (typeof holdScrollAnchor === 'function') { try { holdScrollAnchor(120000); } catch (e2) { /* 增强 */ } }
            viewOpen = true;
        }
        if (wrap.classList) wrap.classList.add('scheduled-run-turn-open');
        /* 每次渲染都换一个新的空宿主：上一轮的工具卡可能还挂着 300ms 后的状态点定时器，
           复用容器会让「加载中」态与新内容混在一起。 */
        if (turnSess) {
            try { if (typeof resetStreamState === 'function') resetStreamState(turnSess); } catch (e1) { /* 清理失败不阻断 */ }
            if (turnSess.container && turnSess.container.parentNode) {
                try { $(turnSess.container).remove(); } catch (e2) { /* 摘不掉也不阻断新建 */ }
            }
        }
        turnSess = makeTurnSession();
        if (!turnSess || !turnSess.container) { turnSess = null; return null; }
        var host = turnSess.container;
        /* ⚠ SessionState 构造时给容器挂了内联 display:none（它是为「会话容器」准备的，
           靠 setActiveSession 的 $(container).show() 显形）——这里必须自己显形。 */
        if (host.style) host.style.display = '';
        if (!host.parentNode) wrap.appendChild(host);
        host.id = 'scheduledRunView';
        host.setAttribute('tabindex', '-1');
        return turnSess;
    }

    function closeTurn() {
        if (turnSess) {
            try { if (typeof resetStreamState === 'function') resetStreamState(turnSess); } catch (e) { /* 清理失败不阻断还原 */ }
            if (turnSess.container && turnSess.container.parentNode) {
                try { $(turnSess.container).remove(); } catch (e1) { /* 摘不掉也不阻断还原 */ }
            }
        }
        turnSess = null;
        if (!viewOpen) return;
        viewOpen = false;
        var wrap = document.getElementById('messagesWrap');
        if (wrap) {
            if (wrap.classList) wrap.classList.remove('scheduled-run-turn-open');
            /* ⚠【codereview 2026-12-19 · P1】滚动位置只在「还是打开时的那个会话」时还原。
               打开期间用户可能已经切到别的会话（切走会走 hide() → closeTurn()，但也可能
               经由 backToList 等路径先收口），此时 wrap 里已是另一个会话的 DOM，把
               prevScrollTop 写回去等于把 B 会话直接跳到一个与它无关的位置（旧会话的阅读
               位置套在 B 上），用户看到的是「一打开就滚到了莫名其妙的地方」。
               宿主是独立节点、被摘掉后不影响真实会话，所以这里只需放弃还原即可。 */
            if (openedSid && openedSid === currentSession()) {
                try { wrap.scrollTop = prevScrollTop; } catch (e2) { /* 还原失败不阻断 */ }
            }
        }
        openedSid = '';
        /* 具名释放：只放本模块自己加的锁（见 openTurn 的注释）。 */
        if (typeof releaseScrollAnchorAs === 'function') { try { releaseScrollAnchorAs('scheduled-runs'); } catch (e3) { /* 同上 */ } }
        else if (typeof releaseScrollAnchor === 'function') { try { releaseScrollAnchor(); } catch (e4) { /* 同上 */ } }
    }

    function i18nTranslate(key) {
        return (window.GourdI18n && typeof window.GourdI18n.t === 'function') ? window.GourdI18n.t(key) : key;
    }

    /** 右栏「只展示运行记录」开关：命中执行会话时挂 scheduled-only（CSS 隐藏环境/产出/来源/
     *  技能调用/后台任务/记忆行），非执行会话摘掉。 */
    function setScheduledOnly(on) {
        var drawer = document.getElementById('taskMonitorDrawer');
        if (!drawer || !drawer.classList) return;
        if (on) drawer.classList.add('scheduled-only');
        else drawer.classList.remove('scheduled-only');
    }

    /* ---------- 任务设置 → composer（2026-12-19 用户拍板） ----------
       用户报障：执行会话底部的模型 / 权限 / 电脑控制 / 连接器 / 技能显示的不是定时任务
       设置里选中的那套。口径与 WorkBuddy 一致：**进入执行会话时按任务设置套一次，
       之后用户自己改就按用户的** —— 故每个会话按「任务设置指纹」记忆套用过的值
       （appliedSettingsSids[sid] = 指纹），指纹不变就不会在每次 sync / 轮询时把用户的
       改动覆盖回去；任务设置本身被改过（指纹变了）才会重新套一次。
       ⚠【codereview 2026-12-19 · P1】「每会话一次」必须**按会话记**，不能用一个单槽字符串：
       执行会话 A → 执行会话 B → 切回 A 时单槽里已经是 B，`appliedSettingsSid === sid` 不成立
       → 把用户在 A 里手改的模型/权限/连接器又按任务设置覆盖回去，直接违背「用户想自己改就
       自己改」。改为按 sessionId 记的映射（含「已反查过但不是执行会话」的否定结论，见
       checkedNoTaskSids —— 避免每次切会话都重复打 /scheduled/list）。 */

    var appliedSettingsSids = {};
    var checkedNoTaskSids = {};
    /* 本次已按任务设置套用的值（供 app-history 的回显优先采用，见 applyTaskSettings 注释） */
    var appliedOverrides = {};
    /* 套用序号 + 正在套用的会话：异步回调（技能清单 / 连接器清单）回来时据此判断
       「还是不是发起时那一次套用、还是不是那个会话」——见 applyTaskSkills 注释。 */
    var settingsApplySeq = 0;
    var applyingSid = '';

    function normTaskThinking(depth) {
        var d = String(depth == null ? '' : depth).toLowerCase();
        if (!d || d === 'off') return 'auto';
        if (d === 'minimal') return 'low';
        return d;
    }

    function applyTaskSkills(prompt) {
        if (typeof window.addSkillChip !== 'function') return;
        var input = (typeof chatInput !== 'undefined' && chatInput) ? chatInput : document.getElementById('chatInput');
        if (!input) return;
        var text = String(prompt || '');
        if (!text) return;
        /* ⚠【codereview 2026-12-19 · P1】异步回调必须校验「还是不是发起时那个会话 / 那一次套用」。
           loadSkillHints 是网络请求：响应回来前用户可能已切到别的会话，或任务设置被改过
           又套了一次。不校验就 clearSkillChips() 会把**别的会话**输入框上用户自己挂的技能
           chip 清掉，并把上一个任务的技能挂到新会话上 —— 直接违背「用户想自己改就自己改」。 */
        var sid = applyingSid;
        var seq = settingsApplySeq;
        var attach = function (skills) {
            if (seq !== settingsApplySeq || sid !== currentSession()) return;
            var list = skills || [];
            if (typeof window.clearSkillChips === 'function') window.clearSkillChips(false);
            for (var i = 0; i < list.length; i++) {
                var it = list[i];
                if (!it || !it.name) continue;
                var id = String(it.name);
                /* 定时任务的技能以 `/id ` 文本形态留在指令里（app-automation.js 的
                   autoAttachedSkillIds 同款判据），命中才挂 chip。 */
                if (text.indexOf('/' + id + ' ') >= 0 || text.indexOf('/' + id + '\n') >= 0
                    || text.trim() === '/' + id) {
                    window.addSkillChip(input, { name: id, displayName: it.displayName || it.display || id });
                }
            }
        };
        var kit = window.GourdComposerKit;
        if (kit && typeof kit.loadSkillHints === 'function') kit.loadSkillHints(attach);
    }

    /* 任务设置指纹：定时任务被改过（换模型 / 改权限 / 增删技能…）后，**同一执行会话必须重新套用**，
       否则底部 composer 会一直停在上一次的任务设置上（用户报障「底部展示的不是定时任务选中的
       那套」的另一条复现路径）。指纹相同 = 同一个会话里已经套过，之后用户自己手改的按用户的。 */
    function settingsSignature(hit) {
        if (!hit) return '';
        /* JSON 编码整份元组，而不是用分隔符拼字段：连接器名合法包含逗号，
           `['x,y']` 与 `['x', 'y']` 用 join(',') 会得到同一个指纹，导致后续设置变更
           被误判为已套用；prompt 等字段若包含分隔符也有同类跨字段碰撞。未设置与空集
           在执行语义上相同（都 fail-closed），因此这里统一编码为 []。 */
        return JSON.stringify([
            String(hit.modelName || ''),
            String(hit.thinkingDepth || ''),
            String(hit.contextLength || 0),
            String(hit.accessMode || ''),
            hit.computerUse === true,
            Array.isArray(hit.mcpServers) ? hit.mcpServers : [],
            String(hit.prompt || '')
        ]);
    }

    function applyTaskSettings(hit, sid) {
        if (!hit || !sid) return;
        var sig = settingsSignature(hit);
        if (appliedSettingsSids[sid] === sig) return;
        appliedSettingsSids[sid] = sig;
        /* 推进套用序号 + 记下正在套用的会话：本次触发的异步回调（技能清单 / 连接器清单）
           回来时据此作废——见 applyTaskSkills 与下方连接器回调的注释。 */
        var applySeq = ++settingsApplySeq;
        applyingSid = sid;
        /* ⚠【codereview 2026-12-19 · P1】必须记下「任务给了哪些值」，供 app-history 的
           refreshSessionModel 在回显时优先采用：切进执行会话时 `setActiveSession` 会**同时**
           发起 GET /web/chat/models（会话存档值）与本模块的 GET /scheduled/list。若前者的响应晚于
           本次套用，它会把 composer 又改回会话旧值 —— 用户报障「底部显示的不是定时任务选中的
           那套」会以「偶发」的形态复现。故由 app-history 在回显时按本表覆盖。
           ⚠【codereview 2026-12-19 · P1】必须带**过期时间**：这份覆盖只用来挡「同一次进入会话
           时并发在途的那一个 /web/chat/models 响应」。若那个响应先于本次套用到达（或根本没发
           —— 缓存命中就不发），这份覆盖会一直滞留；此后任何一次针对该会话的回显都会把用户在
           会话里手改的模型/档位又改回任务设置，直接违背「用户想自己改就自己改」。 */
        appliedOverrides[sid] = {
            modelName: hit.modelName || '',
            thinkingDepth: hit.thinkingDepth ? normTaskThinking(hit.thinkingDepth) : '',
            contextLength: hit.contextLength || 0,
            at: Date.now()
        };
        /* 模型 / 思考档位 / 上下文窗口 */
        try {
            if (hit.modelName && typeof selectModel === 'function') selectModel(hit.modelName);
            if (typeof selectThinking === 'function') selectThinking(normTaskThinking(hit.thinkingDepth));
            if (hit.contextLength && typeof selectContext === 'function') selectContext(hit.contextLength);
        } catch (e) { console.error('[scheduled-runs] apply model settings failed:', e); }
        /* 权限（任务未显式设置 = 跟随会话已存档位，不覆盖）。
           `{ force: true, silent: true }`：force 让本轮套用一定压过「会话存档回显」
           （applyServerMode 见本端已有认知就不再改），silent 避免进会话时莫名弹 toast。 */
        try {
            var am = window.GourdAccessMode;
            if (am && typeof am.setMode === 'function' && hit.accessMode) {
                am.setMode(String(hit.accessMode), { force: true, silent: true });
            }
        } catch (e2) { console.error('[scheduled-runs] apply access mode failed:', e2); }
        /* 电脑控制：任务未开 = 必须关（默认安全）。opts 口径同上。 */
        try {
            var cu = window.GourdComputerUse;
            if (cu && typeof cu.setEnabled === 'function') {
                cu.setEnabled(hit.computerUse === true, { force: true, silent: true });
            }
        } catch (e3) { console.error('[scheduled-runs] apply computer use failed:', e3); }
        /* 连接器：数组 = 只放行这些；**null / 缺省也按「一个都不放行」**（2026-12-23 用户报障
           「创建定时任务时一个都没选，执行时却把所有已启用连接器全选中」）。
           旧实现对 null 走异步拉清单 → 把**全部已启用连接器**写进执行会话，既让界面显示成
           「全选」，也与内核实际门控脱节。现在与前端表单 / 内核 scheduled_runner 同口径 fail-closed：
           没选就是没选。同步套用，没有异步回调可作废（原来那段 in-flight 守卫随之不需要）。 */
        try {
            var cp = window.GourdConnPicker;
            if (cp && typeof cp.applyTaskSelection === 'function') {
                cp.applyTaskSelection(sid, Array.isArray(hit.mcpServers) ? hit.mcpServers : []);
            }
        } catch (e4) { console.error('[scheduled-runs] apply connectors failed:', e4); }
        try { applyTaskSkills(hit.prompt); } catch (e5) { console.error('[scheduled-runs] apply skills failed:', e5); }
    }

    function hide() {
        currentTaskId = '';
        currentTaskName = '';
        runsCache = null;
        detailRunId = '';
        shownSid = '';
        /* ⚠ 必须推进两个请求序号：hide 之后在途的列表/详情响应回来时若仍被放行，
           会把已经隐藏的分区重新画上内容（用户看到「切走了又闪回来」）。 */
        reqSeq++;
        detailSeq++;
        /* ⚠ 轮询也要停：hide 是所有「会话不再匹配 / 右栏关闭 / 视图切走」的收口点，
           漏这里就等于隐藏后仍每 4s 打一次 /scheduled/history。 */
        stopPoll();
        closeTurn();
        setScheduledOnly(false);
        if ($sec) $sec.prop('hidden', true);
        if ($body) $body.html('');
        /* ⚠ 标题与计数也要清：旧实现只清 body，于是切到普通会话后分区虽隐藏，
           标题仍留着上一个任务名、计数仍停在旧条数（实测：title=「运行记录 · 每日代码CodeReview」
           count=3）。下次命中别的任务时若标题请求失败，就会顶着一个错名字。 */
        if ($title) $title.text(tt('automation.runs.title', '运行记录'));
        if ($count) $count.text('');
    }

    /* ---------- 渲染（一条 = 一次执行的卡片式记录） ---------- */

    /* ⚠【浏览器实测 2026-12-18 · P0】老格式记录必须按 `completed` 还原状态。
       本版本之前落的索引条目只有 `completed` / `result`，**没有 `status` 字段**；
       旧实现 `statusOf` 缺省就 `return 'error'`，于是一条 `completed: true` 的成功记录
       在右栏被渲染成红色「执行失败」（实测截图确认）。与 app-automation.js 的
       `runStatusOf`（`x.completed ? 'completed' : 'interrupted'`）对齐。 */
    function statusOf(x) {
        if (!x) return 'interrupted';
        var s = String(x.status || '').toLowerCase();
        if (s === 'completed' || s === 'success' || s === 'ok') return 'completed';
        if (s === 'interrupted' || s === 'cancelled' || s === 'canceled' || s === 'stopped') return 'interrupted';
        if (s === 'running') return 'running';
        if (s === 'error' || s === 'failed') return 'error';
        // 老格式：没有 status，只有 completed 布尔
        return x.completed ? 'completed' : 'interrupted';
    }
    function statusLabel(status) {
        if (status === 'completed') return tt('automation.runs.status_completed', '已完成');
        if (status === 'interrupted') return tt('automation.runs.status_interrupted', '已中断');
        if (status === 'running') return tt('automation.runs.status_running', '运行中');
        return tt('automation.runs.status_error', '执行失败');
    }
    /* 时间格式 = 用户参照稿形态「周二 12月15日 19:30」。
       ⚠ 旧实现是「12-15 19:30」—— 与参照稿不符。星期文案复用 settings.loop.weekday_N
       （12 份语言包都有，不新增键）。 */
    function formatHeadTime(raw) {
        if (!raw) return '';
        try {
            var d = new Date(raw);
            if (isNaN(d.getTime())) return String(raw);
            var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
            // JS getDay(): 0=SUN..6=SAT；语言包 weekday_1=周一 .. weekday_7=周日
            var wd = d.getDay() === 0 ? 7 : d.getDay();
            var wk = t('settings.loop.weekday_' + wd);
            // 星期文案取不到时退回空串（不留裸键名到界面上）
            if (wk && wk.indexOf('settings.loop.weekday_') === 0) wk = '';
            var md = d.getMonth() + 1 + '月' + d.getDate() + '日';
            var hm = p2(d.getHours()) + ':' + p2(d.getMinutes());
            var core = (wk ? wk + ' ' : '') + md + ' ' + hm;
            return d.getFullYear() === new Date().getFullYear() ? core : (d.getFullYear() + '-' + core);
        } catch (e) { return String(raw); }
    }
    /* 耗时格式：<10s 带一位小数 / <60s 整秒 / <60m 省略零秒 / 之后进位到小时。
       ⚠ 旧实现只分「<60s」与「≥60s」两档且不省零秒（跑 3 分钟整显示「3m0s」、跑 1 小时
       显示「63m0s」），与界面其它处的同一份数据写法不一致。 */
    function formatDuration(ms) {
        var secs = Math.max(0, (Number(ms) || 0) / 1000);
        if (secs < 10) return (Math.round(secs * 10) / 10) + 's';
        if (secs < 60) return Math.round(secs) + 's';
        var total = Math.round(secs);
        var m = Math.floor(total / 60);
        var s = total % 60;
        if (m < 60) return s ? (m + 'm' + s + 's') : (m + 'm');
        var h = Math.floor(m / 60);
        var mm = m % 60;
        return mm ? (h + 'h' + mm + 'm') : (h + 'h');
    }

    function runItemHtml(x, idx) {
        var status = statusOf(x);
        var runId = (x && x.runId) || '';
        var summary = (x && (x.summary || x.result)) || '';
        // 摘要为空（中断/出错没有正文）→ 优先把内核给的错误原因顶上来，再退回兜底文案
        if (!summary) summary = (x && x.error) || tt('automation.runs.no_result', '本次执行未产出结果');
        var iter = (x && x.iteration) ? t('automation.runs.iteration', [x.iteration]) : '';
        var when = formatHeadTime((x && (x.time || x.finishedAt || x.startedAt)) || '');
        /* 摘要被 -webkit-line-clamp 截到 3 行 → title 给出全文。
           同时它充当 div[role=button] 的可访问名补充：色点的 title 不算 reliable 的可访问名，
           读屏只读得到 DOM 文本（时间 + 徽标 + 摘要），这里把状态也带上。 */
        var aria = [statusLabel(status), iter, when, summary].filter(Boolean).join(' · ');
        var h = '<div class="tm-scheduled-run" data-run="' + esc(runId) + '" data-idx="' + idx + '"'
            + ' role="button" tabindex="0" title="' + esc(summary) + '" aria-label="' + esc(aria) + '">';
        h += '<div class="tm-scheduled-run-head">';
        h += '<span class="tm-scheduled-run-time">' + esc(when) + '</span>';
        /* 状态色点 + 文字徽标并存：右栏窄，色点给「一眼扫」，
           徽标给「不确定时确认」，两者同源同一个 status。 */
        h += '<span class="tm-scheduled-run-dot ' + esc(status) + '" title="' + esc(statusLabel(status)) + '"></span>';
        if (iter) h += '<span class="tm-scheduled-run-iter">' + esc(iter) + '</span>';
        h += '<span class="tm-scheduled-run-badge ' + esc(status) + '">' + esc(statusLabel(status)) + '</span>';
        h += '</div>';
        h += '<div class="tm-scheduled-run-summary">' + esc(summary) + '</div>';
        if (x && x.durationMs) {
            h += '<div class="tm-scheduled-run-dur">' + esc(t('automation.runs.duration', [formatDuration(x.durationMs)])) + '</div>';
        }
        h += '</div>';
        return h;
    }

    /* 焦点收口：整块重绘会销毁焦点所在的 DOM，焦点落回 <body>，键盘用户得从文档开头
       重新 Tab 一遍才够得到「返回」。故重绘后若焦点确实丢了（activeElement === body），
       就把它挪到新视图的入口上。鼠标用户不受影响（点完焦点本来就在 body）。 */
    function focusIfLost(el) {
        try {
            if (!el || !el.focus) return;
            if (document.activeElement && document.activeElement !== document.body) return;
            el.focus();
        } catch (e) { /* 焦点是增强，失败静默 */ }
    }

    function renderList() {
        /* ⚠ 这里**不**清 detailRunId —— 由调用方各自负责（loadRuns 的 `if (!detailRunId)`
           守卫、#tmScheduledBack 的显式清空）。若在此无条件清空，将来新增一个「强制回列表」的
           调用点会顺手把详情标志抹掉却不推进 detailSeq，在途详情响应回来就会被放行并
           顶掉刚画好的列表。 */
        if (!$body) return;
        var data = runsCache || {};
        var runs = data.runs || [];
        var html = '';
        if (data.running) {
            html += '<div class="tm-scheduled-run is-running" data-run="" data-idx="-1">'
                + '<div class="tm-scheduled-run-head"><span class="tm-scheduled-run-time">'
                + esc(tt('automation.runs.just_now', '刚刚'))
                + '</span><span class="tm-scheduled-run-dot running"></span><span class="tm-scheduled-run-badge running">'
                + esc(statusLabel('running')) + '</span></div>'
                + '<div class="tm-scheduled-run-summary">'
                + esc(tt('automation.runs.running_hint', '任务正在执行，完成后会自动刷新。'))
                + '</div></div>';
        }
        if (!runs.length && !data.running) {
            html += '<div class="tm-scheduled-empty">' + esc(tt('automation.runs.empty', '暂无运行记录')) + '</div>';
        }
        for (var i = 0; i < runs.length; i++) html += runItemHtml(runs[i], i);
        $body.html(html);
        /* 内容区正在展示的那一次在右栏列表里常亮（is-active），用户随时看得出「看的是哪条」。 */
        if (detailRunId && detailRunId !== '#local') {
            $body.find('.tm-scheduled-run').each(function () {
                if ($(this).attr('data-run') === detailRunId) $(this).addClass('is-active');
            });
        }
        if ($count) $count.text(runs.length ? String(runs.length) : '');
        if ($body[0]) focusIfLost($body[0].querySelector('.tm-scheduled-run'));
    }

    /** 把一次执行按【对话形态】渲染进内容区宿主 —— 不新造任何展现形态：
     *  用户原话「内容区按照对话任务的形式展示当轮的就好了，不要又造个展现形态」。
     *  宿主只是与真实会话同构的 .messages-inner（见 openTurn），里面每一个节点都由
     *  现有对话渲染管线产出：任务指令 = 用户气泡、工具步骤 = 工具卡、答复 = 助手气泡正文、
     *  失败原因 = 错误块（折叠白名单，永远可见）。 */
    function renderDetail(x) {
        if (!x) return;
        var sess = openTurn();
        if (!sess) return;
        /* 历史态：与回放同一口径 —— 不挂 agent-live 运行态样式、不建运行态批次盖子
           （noteProcessInsert 有 _replaying 门禁），收尾统一按历史重建折叠。 */
        sess._replaying = true;
        var host = sess.container;

        /* 顶部一行系统提示（既有形态）：状态 / 第几次 / 时间 / 耗时 / 模型 + 「返回」。 */
        var meta = [statusLabel(statusOf(x))];
        var iter = (x && x.iteration) ? t('automation.runs.iteration', [x.iteration]) : '';
        if (iter) meta.push(iter);
        var when = formatHeadTime(x.time || x.finishedAt || x.startedAt || '');
        if (when) meta.push(when);
        if (x.durationMs) meta.push(t('automation.runs.duration', [formatDuration(x.durationMs)]));
        if (x.modelName) meta.push(String(x.modelName));
        if (x.goalAchieved) meta.push(tt('automation.runs.goal_achieved', '目标已达成'));
        try { appendSystemNotice(sess, meta.join(' · ')); }
        catch (e0) { console.error('[scheduled-runs] meta notice failed:', e0); }
        var notice = host.querySelector ? host.querySelector('.msg-row.system-notice .system-notice-bubble') : null;
        if (notice) {
            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tm-scheduled-back';
            btn.id = 'tmScheduledBack';
            btn.textContent = tt('settings.common.back', '返回');
            notice.appendChild(document.createTextNode(' '));
            notice.appendChild(btn);
        }

        /* 任务指令 → 用户气泡 */
        var createdAt = toMs(x.time || x.finishedAt || x.startedAt || '');
        if (x.prompt) {
            try { appendUserMessage(sess, String(x.prompt), null, null, createdAt || undefined); }
            catch (e1) { console.error('[scheduled-runs] prompt bubble failed:', e1); }
        }

        /* ⚠【浏览器实测 2026-12-18 · P0】正文必须 `answer || result` 双读：
           新格式的正文在 runs/<runId>.json 的 `answer`，**老格式索引条目的正文在 `result`**
           （内核 scheduled_task.rs 至今仍保留 `result` 键「读老记录时不至于缺字段」）。
           旧实现只读 `answer`，于是老记录点开显示「本次执行未产出结果」而列表里明明有摘要。 */
        var answer = x.answer || x.result || '';
        /* ⚠ 工具步骤只在新格式记录上有（runs/<runId>.json）；老格式索引条目根本没落过它。
           老记录既不渲染工具卡，也**不**谎报「本次执行没有工具调用」（不实陈述）。 */
        var steps = x.runId ? (x.steps || []) : [];

        if (steps.length || answer || x.error) {
            try {
                /* 工具步骤 → 工具卡（start + end 一对，形态与真实会话完全一致） */
                for (var i = 0; i < steps.length; i++) {
                    var s = steps[i] || {};
                    var toolName = String(s.tool || s.name || 'tool');
                    var actionId = 'scheduled-step-' + i;
                    appendActionStartChunk(sess, toolName, null, null, actionId);
                    /* steps[].summary 是内核 build_tool_trace 落的**结果摘要**（工具输出正文），
                       失败态由 ok 派生 —— 两者都必须落到卡上，否则只剩一串裸工具名。 */
                    appendActionEndChunk(sess, toolName, String(s.summary || ''), null, null,
                        actionId, null, null, null, s.ok === false);
                }
                /* 答复 → 助手气泡正文（与 loadMessagesLegacy 同口径：整段 renderMd + data-md-raw）
                   ⚠【codereview 2026-12-19 · P2】不要用 `sess.currentBubbleEl || ensureAssistantBubble(sess)`
                   短路：短路会跳过 ensureAssistantBubble 自带的「孤儿指针自愈」——指针非空但
                   已脱离文档时（工具卡渲染中途抛错被本函数外层 catch 吞掉等异常路径），
                   正文会被写进游离节点，用户看到「这一轮没有答复」。一律交给
                   ensureAssistantBubble：指针仍在文档里时它原样返回，脱离时它重建气泡。 */
                if (answer) {
                    var el = ensureAssistantBubble(sess);
                    if (el) {
                        el.setAttribute('data-md-raw', answer);
                        $(el).html(typeof renderMd === 'function' ? renderMd(answer) : esc(answer));
                        if (typeof addCodeBlockButtons === 'function') addCodeBlockButtons(el);
                    }
                }
                /* 失败原因 → 错误块（KEEP_VISIBLE 白名单，折叠也藏不住） */
                if (x.error) {
                    try { appendErrorChunk(sess, String(x.error)); }
                    catch (e2) { console.error('[scheduled-runs] error block failed:', e2); }
                }
                if (typeof setAssistantTime === 'function') setAssistantTime(sess, createdAt || Date.now());
                if (typeof finishPendingTool === 'function') finishPendingTool(sess);
                /* 指针推进留下的空 .md-content 壳必须扫掉（与回放 endTurn 同口径） */
                if (typeof purgeEmptyMdBlocks === 'function') purgeEmptyMdBlocks(host);
            } catch (e3) { console.error('[scheduled-runs] render turn failed:', e3); }
        } else {
            try { appendSystemNotice(sess, tt('automation.runs.no_result', '本次执行未产出结果')); }
            catch (e4) { console.error('[scheduled-runs] empty notice failed:', e4); }
        }

        /* 收尾与回放同口径（历史 = 运行态）：补建 closed 态批次盖子 + 整轮 Compact 折叠。 */
        try {
            var tb = window.GourdTurnBatch;
            if (tb && typeof tb.rebuildBatchesIn === 'function') tb.rebuildBatchesIn(host, { translate: i18nTranslate });
            var tc = window.GourdTurnCompact;
            if (tc && typeof tc.applyTurnCompact === 'function') {
                tc.applyTurnCompact(host, { lastTurnClosed: true, ended: true, translate: i18nTranslate });
            }
        } catch (e5) { console.error('[scheduled-runs] fold turn failed:', e5); }
        try {
            if (typeof highlightCodeBlocks === 'function') highlightCodeBlocks(host);
            if (typeof processMermaidBlocks === 'function') processMermaidBlocks(host);
        } catch (e6) { /* 展示增强失败静默 */ }

        /* 这一轮是从头读起的：视口落在顶部（宿主期间挂着视口锚定锁，不会被流式拽走）。 */
        var wrap = document.getElementById('messagesWrap');
        if (wrap) { try { wrap.scrollTop = 0; } catch (e7) { /* 同上 */ } }
        focusIfLost(document.getElementById('tmScheduledBack'));
    }

    /* ---------- 数据 ---------- */

    /* ⚠【codereview 2026-12-18 · P0】运行中必须续拉，否则「完成后会自动刷新」是空头承诺。
       本模块原先**没有任何定时器、也不订阅任何完成事件**（grep 确认 setInterval /
       setTimeout / task_finished 全部零命中），四个数据入口全是用户交互触发。而界面上
       明确写着「任务正在执行，完成后会自动刷新」—— 用户恰恰是在执行会话里盯着看它跑完，
       结果右栏永远停在「运行中」，一条新记录都不出现，直到手动切走再切回。
       4s 一轮，且只在列表态轮询（详情态不打断用户正在读的内容）。 */
    var POLL_MS = 4000;
    var pollTimer = null;
    function stopPoll() {
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    }
    function schedulePoll() {
        stopPoll();
        pollTimer = setTimeout(function () {
            pollTimer = null;
            /* 三个「不续挂」判据缺一不可：
               - 右栏已关 / 会话已切走 / 视图已回欢迎页 → 停（否则隐藏后仍每 4s 打一次接口）；
               - 正在读详情 → 停（不打断用户正在看的内容）。 */
            if (!isDrawerOpen() || !currentTaskId || !shownSid) return;
            if (shownSid !== currentSession() || !isChatView()) { hide(); return; }
            if (detailRunId) return;
            loadRuns();
        }, POLL_MS);
    }

    function loadRuns() {
        if (!currentTaskId) return;
        var taskId = currentTaskId;
        var seq = ++reqSeq;
        $.ajax({
            url: apiUrl(HISTORY_URL),
            method: 'GET',
            data: { sessionId: currentSession(), taskId: taskId },
            dataType: 'json'
        }).done(function (r) {
            if (seq !== reqSeq || taskId !== currentTaskId) return;
            if (!$body) return;
            if (!r || r.code !== 200 || !r.data) {
                // 任务已被内核收走 / 索引读失败：整块隐藏（不留一个永远转不出来的错误页）
                if (r && r.code === 404) { hide(); return; }
                if (!runsCache) {
                    $body.html('<div class="tm-scheduled-empty">'
                        + esc(tt('automation.runs.load_failed', '运行记录加载失败')) + '</div>');
                }
                stopPoll();
                return;
            }
            runsCache = r.data;
            // 详情态不顶掉用户正在读的内容
            if (!detailRunId) renderList();
            /* 仍在跑 → 4s 后再拉；跑完了 → 停（不空转打接口）。 */
            if (runsCache.running) schedulePoll(); else stopPoll();
        }).fail(function () {
            if (seq !== reqSeq || taskId !== currentTaskId) return;
            if (!$body) return;
            if (!runsCache) {
                $body.html('<div class="tm-scheduled-empty">'
                    + esc(tt('automation.runs.load_failed', '运行记录加载失败')) + '</div>');
            }
            stopPoll();
        });
    }

    function openDetail(runId, idx) {
        if (!currentTaskId) return;
        // 老格式索引条目没有 runId：整段答复就在索引的 result 里，本地展开。
        // 空 runId 交给 /scheduled/run 只会回「最新一条」—— 点 A 显示 B。
        var rows = (runsCache && runsCache.runs) || [];
        if (!runId) {
            if (idx >= 0 && rows[idx]) {
                /* ⚠【codereview 2026-12-19 · P1】本地展开也必须作废在途详情。
                   旧实现只在有 runId 的分支里 `++detailSeq`：先点一条新格式记录（请求在途）、
                   紧接着点一条老格式记录（本地展开，无请求），在途响应回来时 `dseq` 仍匹配
                   → 把用户正在看的老记录顶成那条新格式记录的内容（点 A 显示 B 的变体）。
                   两处都必须推进序号。 */
                detailSeq++;
                detailRunId = '#local';
                renderDetail(rows[idx]);
            }
            return;
        }
        var taskId = currentTaskId;
        /* ⚠【浏览器实测 2026-12-18 · P0】详情必须用**独立**序号。
           旧实现与列表共用 `reqSeq`：详情在途时任何一次 loadRuns（会话切换、右栏重开、
           轮询）都会 `++reqSeq`，详情响应回来时 `seq !== reqSeq` 被丢弃 —— 而 body 早已
           被写成「加载中…」、列表又因 `detailRunId` 非空不再重绘 → **内容区永久停在
           「加载中」，用户只能刷新页面**。两个请求序列必须互不干扰。 */
        var dseq = ++detailSeq;
        detailRunId = runId;
        /* 先把内容区让给这一轮（真实会话容器只藏不清空），放一条「加载中」占位。
           加载态也走对话管线的系统提示行，不另造形态。 */
        var loadSess = openTurn();
        if (loadSess) {
            try {
                loadSess._replaying = true;
                appendSystemNotice(loadSess, tt('settings.loop.loading', '加载中…'));
            } catch (eLoad) { console.error('[scheduled-runs] loading notice failed:', eLoad); }
        }
        /* 右栏列表保持不变，只把「正在看的那条」标亮 */
        if ($body) $body.find('.tm-scheduled-run').removeClass('is-active')
            .filter('[data-run="' + (window.CSS && CSS.escape ? CSS.escape(runId) : runId) + '"]').addClass('is-active');
        $.ajax({
            url: apiUrl(RUN_URL),
            method: 'GET',
            data: { sessionId: currentSession(), taskId: taskId, runId: runId },
            dataType: 'json'
        }).done(function (r) {
            if (dseq !== detailSeq || taskId !== currentTaskId) return;
            if (!r || r.code !== 200 || !r.data) {
                // 这一次执行已被挤出索引：退回列表重拉
                detailRunId = '';
                closeTurn();
                loadRuns();
                return;
            }
            renderDetail(r.data);
        }).fail(function () {
            if (dseq !== detailSeq || taskId !== currentTaskId) return;
            detailRunId = '';
            closeTurn();
            loadRuns();
        });
    }

    /* 【codereview 2026-12-19 · P1】底部 composer 的任务设置**不得**受右栏开合影响。
       本模块原先只在 syncWithSession 里套设置，而那个函数第一行是「右栏关着 → hide() 并
       return」；用户把右栏关掉（或 tm-default-open='0'）后进执行会话，底部模型/权限/电脑控制/
       连接器/技能一个都不会套 —— 正是用户报障「底部展示的不是定时任务设置选中的那套」在
       「右栏关闭」这条路径上的原样复现。
       故补一路与右栏无关的轻量反查：只在右栏关着时走（开着时 syncWithSession 那次反查会
       顺带套用，不重复发请求）。命中即套，**但不得因为「这会话套过了」就不查** ——
       定时任务被改过（换模型/改权限/增删技能…）后要能重新套用，靠 applyTaskSettings 的
       设置指纹判断该不该真套；未命中（非执行会话）才记否定标记，避免每次切会话都重查。 */
    var settingsLookupSeq = 0;
    function ensureTaskSettings() {
        if (isDrawerOpen()) return;      // 右栏开着：syncWithSession 的反查会顺带套用
        if (!isChatView()) return;
        var sid = currentSession();
        if (!sid) return;
        if (checkedNoTaskSids[sid]) return;
        var seq = ++settingsLookupSeq;
        $.ajax({
            url: apiUrl(LIST_URL),
            method: 'GET',
            data: { sessionId: sid },
            dataType: 'json'
        }).done(function (r) {
            if (seq !== settingsLookupSeq) return;
            if (sid !== currentSession() || !isChatView()) return;
            var list = (r && r.code === 200 && r.data) ? r.data : [];
            var hit = null;
            for (var i = 0; i < list.length; i++) {
                if (list[i] && list[i].runtimeSessionId === sid) { hit = list[i]; break; }
            }
            if (!hit) { checkedNoTaskSids[sid] = true; return; }
            try { applyTaskSettings(hit, sid); } catch (e) { console.error('[scheduled-runs] apply task settings failed:', e); }
        });
    }

    /** 反查当前会话属于哪个定时任务；命中才展示分区 */
    function syncWithSession() {
        /* 底部 composer 的任务设置与右栏开合无关（见 ensureTaskSettings 注释）。 */
        try { ensureTaskSettings(); } catch (e0) { console.error('[scheduled-runs] ensure settings failed:', e0); }
        /* 右栏关着：什么都不做（打开时会再 sync 一次，见 bind 的三个钩子）。
           ⚠ 但**必须**在这里就把分区收起来（不能只 return）——
           app-task-monitor.js 的「自动打开」路径（回欢迎页→再进对话，MutationObserver 调
           `syncWithView()` → 模块内部的 `openMonitor()`）**绕过** window.openTaskMonitor /
           toggleTaskMonitor 两个包装器。实测：执行会话 A（分区有 3 条）→ 关抽屉 → 抽屉关着
           切到普通会话 B（sync 被本门禁挡掉，分区仍留着 A 的内容）→ 自动打开 → **B 会话右栏
           显示 A 任务的执行记录**，且再也等不到刷新（打开后没有新 sync）。
           这正是本模块一直在防的「A 会话显示 B 任务」，只是换了入口。 */
        if (!isDrawerOpen()) { hide(); return; }
        if (!isChatView()) { hide(); return; }
        var sid = currentSession();
        if (!sid) { hide(); return; }
        /* ⚠ 这里**不**做「同会话已展示就跳过」的省请求优化：任务被内核收走（目标达成 /
           跑满轮次会自动 remove）时 /scheduled/list 里就查不到它了，必须靠重新反查才能把分区
           收起来。同会话重复激活（发送消息、selectSession、初始化都会触发 setActiveSession）
           确实会多打一次 /scheduled/list，但漏掉这条就等于让「任务已不存在」的会话一直挂着
           别人的执行记录 —— 正确性优先。
           右栏开合瞬间的重复请求由下面的 MutationObserver 只在**状态真变化**时才触发来控制。 */
        /* 会话与当前展示内容不是同一个 → 先收起来再查。
           否则在反查响应回来之前，右栏会**继续显示上一个会话的任务记录**（陈旧闪现，
           也正是「A 会话显示 B 任务记录」的窗口期）。 */
        if (sid !== shownSid) hide();
        var seq = ++taskLookupSeq;
        $.ajax({
            url: apiUrl(LIST_URL),
            method: 'GET',
            data: { sessionId: sid },
            dataType: 'json'
        }).done(function (r) {
            if (seq !== taskLookupSeq) return;   // 会话已切走，丢弃
            /* ⚠【codereview 2026-12-18 · P1】序号只挡「同一查询被更新查询取代」，
               挡不住「查询发出后用户又切了会话、而**没有**新的 sync 被触发」——
               例如右栏打开时发起的反查，回来前用户点了别的会话（那次切换若没走到
               setActiveSession 包装器，比如纯前端视图切换）。此时 `seq` 仍匹配，
               但 `currentSession()` 已经变了：不校验就会把**B 任务的执行记录**挂到
               **A 会话**的右栏上（用户看到「这个会话怎么多出几条没见过的记录」）。
               故必须连当前会话一起比对。 */
            if (sid !== currentSession()) { hide(); return; }
            /* ⚠【codereview 2026-12-18 · P0】光比会话还不够 —— `deactivateSession()`
               （app-base.js:591）只把 `activeSessionId` 置 null，**不调 setActiveSession**，
               于是「新建对话 → 回欢迎页」这条路径既不触发包装器、也不会推进 taskLookupSeq。
               而 `currentSession()` 在 activeSessionId 为空时会**退回 `window.SESSION_ID`**，
               它仍是离开前的旧值 → `sid !== currentSession()` 这一关**照样放行**。
               结果：反查响应晚到（/scheduled/list 是全量任务表，任务多时可达数百 ms）时，
               A 任务的执行记录会在欢迎页的右栏里被重新画出来。
               故响应回来时必须自己再判一次「视图还在对话页」。 */
            if (!isDrawerOpen() || !isChatView()) { hide(); return; }
            var list = (r && r.code === 200 && r.data) ? r.data : [];
            var hit = null;
            for (var i = 0; i < list.length; i++) {
                if (list[i] && list[i].runtimeSessionId === sid) { hit = list[i]; break; }
            }
            if (!hit) { hide(); return; }
            var taskId = hit.taskId || hit.id || '';
            if (!taskId) { hide(); return; }
            currentTaskId = taskId;
            currentTaskName = hit.name || '';
            shownSid = sid;
            /* 【2026-12-19】执行会话的右栏只展示运行记录（环境/产出/来源/技能/后台任务/记忆行
               由 CSS 在 drawer.scheduled-only 下整块隐藏），且任务设置套到 composer（每会话一次）。 */
            setScheduledOnly(true);
            try { applyTaskSettings(hit, sid); } catch (e) { console.error('[scheduled-runs] apply task settings failed:', e); }
            if ($title) {
                $title.text(currentTaskName
                    ? (tt('automation.runs.title', '运行记录') + ' · ' + currentTaskName)
                    : tt('automation.runs.title', '运行记录'));
            }
            if ($sec) $sec.prop('hidden', false);
            loadRuns();
        }).fail(function () {
            if (seq !== taskLookupSeq) return;
            if (sid !== currentSession()) return;
            hide();
        });
    }

    /* ---------- 绑定 ---------- */

    /* 列表项的统一入口：click 与 keydown 共用同一套取参逻辑。
       ⚠ 旧实现在 keydown 里 `$(this).trigger('click')`，把「取 data-run / data-idx」这段
       在两个 handler 里各写一遍。改成共用函数后：
       · 两处口径不会再漂移（旧写法若只改一边，鼠标点得开、键盘点不开）；
       · 不再依赖 jQuery 的 trigger 语义。
       📌 修正一次误判：code review 曾断言「trigger('click') 会先触发原生 click 再跑模拟
       队列 → 一次按键发两个 /scheduled/run」。**无头浏览器实测证伪**（键盘 Enter 前后
       /scheduled/run 计数 delta 恒为 1，把 keydown 改回 trigger('click') 复测仍是 1）——
       jQuery 在 `jQuery.event.trigger` 里用 `jQuery.event.triggered` 标记把那次原生 click
       在委托 handler 入口处 return 掉了。故这不是缺陷，只是可读性/防漂移的整理。 */
    function openFromEl(el) {
        var $el = $(el);
        var idx = parseInt($el.attr('data-idx') || '-1', 10);
        if (idx < 0) return;   // 运行中占位卡不可点开
        openDetail($el.attr('data-run') || '', idx);
    }
    /** 回列表：#tmScheduledBack 点击与 Esc 共用同一套收口。 */
    function backToList() {
        /* 已被 hide() 过（会话切走 / 右栏关过）：别在空 body 上画列表，也别把
           currentTaskId 为空的 loadRuns 打出去（它会直接 return，body 就永久空白）。 */
        if (!currentTaskId) { hide(); return; }
        detailRunId = '';
        detailSeq++;   // 作废在途详情（否则它回来会把刚回到的列表顶成详情）
        /* 【2026-12-19】详情在内容区 → 「返回」= 收起内容区覆盖层，右栏列表原样保留 */
        closeTurn();
        if ($body) $body.find('.tm-scheduled-run').removeClass('is-active');
        if (runsCache) {
            renderList();
            /* 详情态下轮询已自然停掉（schedulePoll 的回调遇到 detailRunId 直接 bail），
               回列表后必须按 running 重新挂上，否则「完成后自动刷新」又断了。 */
            if (runsCache.running) schedulePoll(); else stopPoll();
        } else {
            loadRuns();   // 自己会在 done 里按 running 续挂
        }
    }

    function bind() {
        $sec = $('#tmSecScheduledRuns');
        $body = $('#tmScheduledRunsBody');
        $title = $('#tmScheduledRunsTitle');
        $count = $('#tmScheduledRunsCount');
        if (!$sec.length || !$body.length) return false;

        $(document).on('click', '#tmScheduledRunsBody .tm-scheduled-run', function () { openFromEl(this); });
        $(document).on('keydown', '#tmScheduledRunsBody .tm-scheduled-run', function (e) {
            if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFromEl(this); }
        });
        $(document).on('click', '#tmScheduledBack', function (e) {
            e.stopPropagation();
            backToList();
        });
        /* ⚠【codereview 2026-12-18 · P0】详情态按 Esc 必须是「返回列表」，不是关掉整个右栏。
           app-task-monitor.js:522 有个全局 `keydown → isOpen() && closeMonitor()`（冒泡阶段
           挂在 document 上），本模块原先不拦截：详情态按 Esc 直接把右栏关掉，用户正在读的
           那条记录随之消失，且「返回」语义丢失。
           用**捕获阶段**监听抢在它前面：capture 阶段的 document 监听器先于 bubble 阶段的
           document 监听器触发，`stopPropagation()` 会让派发在下一个节点前终止（DOM 规范
           dispatch 第 4 步逐节点检查 stop propagation flag），冒泡阶段那个监听器就收不到了。
           ⚠ 只在焦点确实在本分区里时拦截 —— 用户焦点在聊天输入框时按 Esc，仍按既有行为关右栏，
           不抢别处的 Esc（git diff 浮层等也各有自己的 Esc 处理）。 */
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape') return;
            if (!isDrawerOpen() || !detailRunId) return;
            var t = e.target;
            /* 【2026-12-19】详情已挪到内容区：焦点在内容区宿主或右栏分区内都算「正在读详情」。 */
            if (!(t && t.closest && (t.closest('#scheduledRunView') || t.closest('#tmSecScheduledRuns')))) return;
            e.stopPropagation();
            e.preventDefault();
            backToList();
        }, true);

        /* 折叠态：**不自己绑**。
           `#tmSecScheduledRuns` 的 `.tm-sec-head[data-tm-sec="loopruns"]` 就在 `#taskMonitorDrawer`
           里，app-task-monitor.js 的 initSections 已经扫全 drawer 的 `.tm-sec-head` 统一
           toggle + 写 localStorage['tm-sec-collapsed']。这里再绑一份会让同一次点击 toggle
           两次互相抵消（点了没反应），且两套 localStorage 口径不一致（刷新后突然折起来）。
           故只跟随，不重复实现。 */

        /* 会话切换：右栏本来就会重拉（window.refreshTaskMonitor），这里挂同一钩子 */
        var orig = window.setActiveSession;
        if (typeof orig === 'function') {
            window.setActiveSession = function (sid) {
                var ret = orig.apply(this, arguments);
                try { syncWithSession(); } catch (e) { console.error('[scheduled-runs] session sync failed:', e); }
                return ret;
            };
        }
        /* 右栏打开时补一次（首次装载 / 右栏从收起变打开时都要有内容）。
           ⚠【浏览器实测 2026-12-18 · P1】**必须同时包装 toggleTaskMonitor**：
           标题栏按钮走的是 `toggleMonitor` → 模块内部的 `openMonitor`（闭包引用），
           **不经过** `window.openTaskMonitor` 包装器。实测「关掉右栏 → 切会话 → 用标题栏
           按钮打开」发出 **0 个** loop 请求 → 关闭期间新跑完的执行一条都看不到，
           分区内容停在关闭前的旧快照。 */
        var origOpen = window.openTaskMonitor;
        if (typeof origOpen === 'function') {
            window.openTaskMonitor = function () {
                var ret = origOpen.apply(this, arguments);
                try { syncWithSession(); } catch (e) { console.error('[scheduled-runs] open sync failed:', e); }
                return ret;
            };
        }
        var origToggle = window.toggleTaskMonitor;
        if (typeof origToggle === 'function') {
            window.toggleTaskMonitor = function () {
                var ret = origToggle.apply(this, arguments);
                try { syncWithSession(); } catch (e) { console.error('[scheduled-runs] toggle sync failed:', e); }
                return ret;
            };
        }
        /* ⚠【浏览器实测 2026-12-18 · P1】**自动打开**这条路径必须自己监听 body 的类变化：
           app-task-monitor.js 的 `syncWithView()`（回欢迎页→再进对话时由
           `#chatView` 的 MutationObserver 触发）直接调模块内部的 `openMonitor()`，
           上面两个 window 包装器**都拦不到**（内部引用，不经过 window 属性）。
           实测：执行会话 A → 关抽屉 → 切普通会话 B → 自动打开 → **0 个 loop 请求**，
           B 会话右栏显示的是 A 任务的记录。syncWithSession 已带「关着就 hide()」，
           这里补的是「打开的那一刻再拉一次」，两者合起来才闭环。
           ⚠【codereview 2026-12-18 · P1】必须只在「开合状态真的变了」时才动手：
           body 上还有一票与本分区无关的类（terminal-open / chat-review-* / viewer-open /
           is-busy），其中 `chat-review-resizing` 在**拖拽分隔条期间每个 mousemove 帧**都会
           增删。旧实现只看 `isDrawerOpen()`，于是右栏开着拖 git diff 分隔条时，每个帧都打一次
           /scheduled/list 并推进 taskLookupSeq（把在途反查丢掉 → 右栏内容闪烁）。 */
        if (document.body && window.MutationObserver) {
            var wasOpen = isDrawerOpen();
            new MutationObserver(function () {
                var nowOpen = isDrawerOpen();
                if (nowOpen === wasOpen) return;   // 其它 class 变动：与本分区无关，忽略
                wasOpen = nowOpen;
                try { syncWithSession(); } catch (e) { console.error('[scheduled-runs] drawer toggle sync failed:', e); }
            }).observe(document.body, { attributes: true, attributeFilter: ['class'] });
        }
        syncWithSession();
        return true;
    }

    window.GourdScheduledRunsMonitor = {
        sync: syncWithSession,
        /* 供测试/取证：当前分区绑定的任务 id（'' = 非执行会话） */
        currentTaskId: function () { return currentTaskId; },
        /* 供测试/取证：轮询是否挂着（防止「完成后会自动刷新」再次退化成空头承诺） */
        polling: function () { return !!pollTimer; },
        /* 供 app-history.js 的回显链路读取：本会话已按定时任务套用的模型/思考/上下文。
           返回 null = 本会话没套过（按会话存档回显即可）。
           ⚠ 一次性消费：只挡那一次「晚到的 /web/chat/models 回显」的覆盖，之后不再干预 ——
           否则用户在会话里自己改的模型/档位会被任务设置长期钉住（违背「用户想自己改就自己改」）。
           ⚠【codereview 2026-12-19 · P1】还必须带**有效期**：要挡的是「同一次进入会话时
           并发在途的那个 /web/chat/models 响应」。若它先于套用到达（或压根没发 —— 缓存命中
           就不发请求），这份覆盖会一直滞留，此后任何一次回显都会把用户手改的值改回任务设置。
           窗口取 15s：远大于两个并发请求的正常往返，又短到不可能跨到用户下一次手动切换。 */
        taskOverridesFor: function (sid) {
            if (!sid || !appliedOverrides[sid]) return null;
            var ov = appliedOverrides[sid];
            delete appliedOverrides[sid];
            if (!ov.at || (Date.now() - ov.at) > 15000) return null;
            return ov;
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }
})();
