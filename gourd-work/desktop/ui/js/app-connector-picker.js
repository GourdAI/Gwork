/* ===== app-connector-picker.js =====
   对话内连接器选择器（WorkBuddy 式，2026-11 用户拍板「默认不启用」）。

   语义（关键，勿改）：
   - 选择随会话走：勾选哪些连接器，本会话的模型才能看到/调用它们的能力。
     不选 = 本会话没有任何连接器（新会话默认干净起步）。
   - 【两种形态同一逻辑，2026-12 用户拍板】MCP 与厂商 CLI 连接器在同一个列表里、
     同一个勾选交互、同一个持久化数组里，**只有勾了才生效**：
     · MCP 的能力是工具，由 ToolGate::mcp_servers 在可见 + 执行双端门控；
     · CLI 的能力是内核发布的 SKILL.md，由内核在技能注入与 `skillread`
       两处按同一个会话选择过滤（`ToolContext::skill_registry`，2026-12 工具
       收敛后 `skillrefresh` / `skillsearch` 已移除，原「四处」只剩这两处）。
     此前 CLI 被渲染成只读行并标「全局生效」（技能全局注入、不经会话门控），
     与该语义直接冲突：不勾选的会话模型照样能调企微/钉钉/飞书。本轮已修掉。
   - CLI 勾选值必须用内核下发的 `pick_key`（`cli:<id>`），绝不能用裸 id：
     它与 MCP 服务器名共用同一个数组，裸 id 会让恰好同名（如 `wecom`）的 MCP
     服务器连带开启对应连接器。老内核不发 `pick_key` 时该条目不渲染。
   - 列表只列「已启用」的连接器（设置里关掉的不出现在这里）。
   - CLI/ACP 不经此选择器，保持全部已启用连接器。
   - 定时任务（循环任务）**也走「只有勾了才生效」**（2026-12-23）：任务级选集由
     app-automation.js 持有、app-scheduled-runs-monitor.js 套进执行会话，内核 scheduled_runner
     按同一份选集门控；未设置 / 空集 = 一个连接器都不给（此前「未设置 = 全开」是
     「创建时没选、执行时全选」的根因）。

   对接接口：
   - POST /web/chat/mcp/select             表单 { sessionId, servers: JSON数组 } → 持久化
   - GET  /web/chat/models?sessionId=      data.mcpServers 回显（null=从未选过=无）
   （清单两路 GET /web/settings/mcp/servers 与 /web/settings/mcp/cli/list 已收敛到公共层）

   会话语义与 app-access-mode.js 同构：本端缓存 sessionPickMap 优先，
   刷新后由 refreshSessionModel 的同一响应回填（applyServerSelection）；
   新建会话在 inheritSelectionToSession 里继承当前选择（含空选择）。

   【2026-12-17 公共封装 + 上游功能合并】本文件与上游同日的大改（串行提交链、失败回滚、
   权威重同步、会话切换竞态防护、工具条「已选连接器摘要」）合并后，职责边界是：
     · **交给公共层** `GourdComposerKit`（app-composer-kit.js，定时任务页复用同一份）：
       两路清单拉取、图标口径、选项 HTML、空态文案、存活集合 —— 纯「取」与「画」。
     · **留在本页**：一切**会话级**语义 —— 选集真源、会话继承与回显、串行持久化与失败
       回滚、清单请求的竞态防护与「两路都成功才修剪」的判定。两条都与会话强耦合，
       定时任务页有自己的一套（任务级选集落 ScheduledTask，不是会话 context）。
   ⚠ 公共层缺席时本文件**不可用**（kit() 返回 undefined 会在首次 render 就抛）——
   装载顺序由 app-bootstrap.js 的 APP_SCRIPTS 保证（kit 在本文件之前）。

   浮层互斥：开合走 closeAllToolbarPanels 同款协议；点击外部/Esc 关闭。 */
(function () {
    'use strict';

    var SELECT_URL = '/web/chat/mcp/select';

    // 当前会话生效选择（内存真源；null = 从未选过，语义同空数组）
    var currentPicked = [];
    var currentSession = '';
    // 会话级缓存 { sessionId: [names] }
    var sessionPickMap = {};
    // 该会话是否已有**权威基线**（后端回填 / 新建继承）。false = 服务端值还没到，
    // 此时的本地选择只是「基线未知的乐观值」，不能当成会话真源。
    var sessionBackfilled = {};
    // 回填到达**之前**用户先做的勾选增量 { sessionId: [{ name, on }] }。
    // 回填到达时以服务端值为基线重放，避免「先点一下」把会话原有选择整份覆盖。
    var pendingToggles = {};
    // 每会话一条串行提交链 { sessionId: { seq, inFlight, pending, base, baseKnown,
    // confirmed, confirmedKnown } }。后端 /web/chat/mcp/select 是 last-write-wins、
    // 没有版本号，所以顺序只能由前端保证：同一会话同时最多一个在途 POST，
    // 期间的新快照只保留最新一份。
    var persistState = {};
    // 已启用连接器清单缓存（首屏加载图标元信息；每次打开面板再刷新）
    var serverList = null;
    var listLoadInFlight = false;
    var listLoadInFlightPrunes = false;
    var listLoadRefreshQueued = false;
    var listLoadPruneSession = '';
    var listLoadPruneSequence = 0;
    var sessionSwitchSeq = 0;

    // 已授权的 CLI 形态连接器（企微/钉钉/飞书…）。它们**不落 settings.json**，
    // 永远不在 serverList 里，但用户装了就得看得见 —— 2026-12-12 报障「连接器装了，
    // 创建任务时却选不到」的真因就是这里只有 MCP 一路。
    var cliList = [];

    function kit() { return window.GourdComposerKit; }

    /* ⚠ 【codereview 2026-12-17 · P0】本页的委托挂在 document 上、按**类名**匹配，而定时
       任务页的二级面板（#autoConnectorPanel）为了复用同一套样式与渲染，带了**完全相同**的
       `.plus-submenu-connectors` / `.conn-submenu-list` / `.conn-pick-option` 类名。两页同处
       一个文档，于是任务表单里的搜索框一打字，本页的 input 委托就被触发，用**聊天会话的**
       选集重画任务面板（勾选态与实际要保存的完全无关）。click 路径目前靠任务页自己的
       stopPropagation 挡住，但那是隐式依赖 —— 这里显式排除，任务级面板一律由
       app-automation.js 自己处理。 */
    function isTaskLevel(el) {
        /* 【codereview 2026-12-17 · P0】`el` 是 jQuery 委托回调里的 `this` —— **原生 DOM
           元素**，`Element.closest()` 返回 `Element` 或 `null`，都没有 `.length`。原写法
           在聊天页元素上读 `null.length` 抛 TypeError（连接器搜索 / 键盘 / 点选落盘全部
           静默失效），在任务页元素上恒为 false（闸门形同虚设）。与 app-skill-picker.js
           同一判据。 */
        return !!(el && el.closest && el.closest('#autoPlusWrap'));
    }

    function t(key) {
        if (window.GourdI18n && typeof window.GourdI18n.t === 'function') return window.GourdI18n.t(key);
        return key;
    }

    function currentSessionId() {
        if (typeof window.SESSION_ID === 'string' && window.SESSION_ID) return window.SESSION_ID;
        if (typeof window.activeSessionId === 'string' && window.activeSessionId) return window.activeSessionId;
        return '';
    }

    function apiUrl(path) {
        return (typeof window.__gworkApiUrl === 'function') ? window.__gworkApiUrl(path) : path;
    }

    /* 图标：口径在公共层（app-composer-kit.js 的 iconHtml —— 内置 `img/` 直连、远程走内核
     * 代理、字母底 + onerror 自毁），本页只做转发。摘要按钮的图标由这里产出，
     * 与面板里选项的图标必须逐字同源，否则「摘要里有图标、面板里退回字母底」。 */
    function iconHtml(item) {
        return kit().iconHtml(item);
    }

    function normalizePicked(v) {
        if (!Array.isArray(v)) return [];
        var out = [];
        for (var i = 0; i < v.length; i++) {
            var s = String(v[i] || '').trim();
            if (s && out.indexOf(s) < 0) out.push(s);
        }
        return out;
    }

    /* ===== 渲染（清单 / 图标 / 选项全部交给公共层） ===== */

    function renderOptions(query) {
        return kit().renderConnectorOptions({
            servers: serverList || [],
            clis: cliList || [],
            picked: currentPicked,
            query: query
        });
    }

    function renderDropdown() {
        $('#welcomeConnectorList, #chatConnectorList').each(function () {
            var $list = $(this);
            var query = $list.closest('.plus-submenu').find('.plus-submenu-search-input').val() || '';
            $list.html(renderOptions(query));
        });
        // 兼容旧宿主页；chat.html 不再渲染重复选择器。
        if (typeof window.repositionPlusSubmenus === 'function') window.repositionPlusSubmenus();
    }

    // 摘要只显示选择本身的前三个图标，数量始终是完整选择总数（绝不是剩余项数）。
    // 未加载元信息或清单请求失败时仍用选择键生成字母底；清单稍后到达会原位补齐图标。
    function pickedIconItem(name) {
        for (var i = 0; i < (serverList || []).length; i++) {
            var server = serverList[i];
            if (server && server.name === name && server.enabled !== false) return server;
        }
        for (var j = 0; j < cliList.length; j++) {
            var cli = cliList[j];
            if (cli && cli.pick_key === name && cli.authorized && cli.enabled !== false) {
                return {
                    name: name,
                    displayName: cli.chinese_name || cli.name || cli.id || name,
                    iconUrl: cli.logo_url
                };
            }
        }
        return { name: name, displayName: name };
    }

    function renderPickedSummary() {
        var count = currentPicked.length;
        var label = t('app.conn_pick_label') + ' · ' + count;
        $('.conn-picked-summary').each(function () {
            /* 【codereview 2026-12-17 · P1】与 renderLabel 同一类跨页污染，必须同样设闸。
               ⚠ 这道闸现在**真的在挡东西**（2026-12-23）：CONFIGS.auto 已打开 showConnSummary，
               任务页工具条上有摘要按钮，内容由 app-automation.js 按**任务级选集**自己画。
               若这里不 return，聊天页每次 render() 都会用**会话选集**重画任务级摘要
               （两个数字语义完全不同）。
               ⚠ 判据比 isTaskLevel 更宽：摘要按钮在 toolbar-left，**不在** #autoPlusWrap 内，
               故这里锚任务视图根 #automationView（聊天页两处宿主都不在它里面）。 */
            if (this.closest && this.closest('#automationView')) return;
            var $button = $(this);
            $button.prop('hidden', count === 0);
            if (!count) {
                $button.html('').attr('aria-label', t('app.conn_pick_label')).attr('title', t('app.conn_pick_label'));
                return;
            }
            var icons = '';
            for (var i = 0; i < Math.min(3, count); i++) {
                icons += iconHtml(pickedIconItem(currentPicked[i]));
            }
            $button.html('<span class="conn-picked-icons" aria-hidden="true">' + icons + '</span>'
                + '<span class="conn-picked-count" aria-hidden="true">' + count + '</span>')
                .attr('aria-label', label)
                .attr('title', label);
        });
    }

    function renderLabel() {
        var n = currentPicked.length;
        /* ⚠ 必须跳过定时任务页的 #autoConnectorBtn：它的 data-submenu 恰好也以
           "ConnectorPanel" 结尾，会被这个后缀选择器命中 —— 于是聊天页每次 render()
           都会用**聊天会话的**勾选数覆盖任务级标签（两个数字语义完全不同）。
           用与 bindUI 四处委托**同一个** `isTaskLevel` 守卫，而不是给这里单写一个
           `.not('#autoConnectorBtn')`：判据只有一份，将来任务页换 id 也不用回来改。 */
        $('.plus-submenu-trigger[data-submenu$="ConnectorPanel"]').each(function () {
            if (isTaskLevel(this)) return;
            var $trigger = $(this);
            var $label = $trigger.children('span').first();
            $trigger.toggleClass('has-picked', n > 0);
            if (n > 0) {
                $label.removeAttr('data-i18n').text(t('app.conn_pick_label') + ' · ' + n);
            } else {
                $label.attr('data-i18n', 'app.conn_pick_label').text(t('app.conn_pick_label'));
            }
        });
    }

    function render() {
        renderLabel();
        renderPickedSummary();
        renderDropdown();
    }

    /* ===== 选择与持久化 ===== */

    function sameList(a, b) {
        if (a.length !== b.length) return false;
        for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
        return true;
    }

    function persistStateFor(session) {
        return persistState[session] || (persistState[session] = {
            seq: 0,
            inFlight: false,
            pending: null,
            base: null,          // 最近一次后端回填的服务端值
            baseKnown: false,
            confirmed: null,     // 最近一次服务端确认（HTTP+业务 code 200）写入的值
            confirmedKnown: false
        });
    }

    function setLocalSelection(session, picked) {
        sessionPickMap[session] = picked.slice();
        if (session === currentSession) currentPicked = picked.slice();
    }

    function persist(session, picked) {
        if (!session) return;
        var st = persistStateFor(session);
        st.seq++;
        // 只保留最新一份快照：在途期间的中间态既不该发出去，也不该排在旧快照后面。
        st.pending = { seq: st.seq, picked: normalizePicked(picked) };
        pumpPersist(session);
    }

    function pumpPersist(session) {
        var st = persistState[session];
        if (!st || st.inFlight || !st.pending) return;
        var job = st.pending;
        var picked = job.picked;
        st.pending = null;
        st.inFlight = true;
        var settled = false;
        function settle(ok) {
            if (settled) return;
            settled = true;
            st.inFlight = false;
            if (ok) {
                st.confirmed = job.picked.slice();
                st.confirmedKnown = true;
            }
            // 期间又产生了新快照 → 串行续发（服务端只会按点击顺序看到快照）。
            if (st.pending) { pumpPersist(session); return; }
            if (!ok) revertFailedPersist(session, st);
        }
        $.ajax({
            url: SELECT_URL,
            type: 'POST',
            // 与模型/档位选择器同一归属口径：缺头会写出第二份 context.json
            headers: (typeof window.sessionCwdHeaders === 'function') ? window.sessionCwdHeaders(session) : {},
            data: { sessionId: session, servers: JSON.stringify(picked) }
        }).done(function (resp) {
            // HTTP 200 ≠ 业务成功：code!=200（载荷被拒）时服务端什么都没写，必须按失败回滚。
            if (resp && resp.code === 200) { settle(true); return; }
            console.error('[conn-picker] select rejected:', resp && resp.code);
            if (typeof window.showToast === 'function') window.showToast(t('app.conn_pick_failed'), 'error');
            settle(false);
        }).fail(function (err) {
            console.error('[conn-picker] select failed:', err && err.status);
            if (typeof window.showToast === 'function') window.showToast(t('app.conn_pick_failed'), 'error');
            settle(false);
        });
    }

    // 提交失败后界面不能停在没写进去的乐观值：回滚到服务端真实状态。
    function revertFailedPersist(session, st) {
        if (st.confirmedKnown) {
            setLocalSelection(session, st.confirmed);
        } else if (st.baseKnown) {
            setLocalSelection(session, st.base);
        } else {
            // 服务端状态完全未知（回填未到 + 首次写入就失败）：丢掉回填前的本地增量，
            // 允许在途回填按服务端基线生效，并主动重拉一次权威值。
            delete pendingToggles[session];
            delete sessionBackfilled[session];
            delete sessionPickMap[session];
            if (session === currentSession) currentPicked = [];
            resyncSelection(session);
        }
        render();
    }

    // 权威重同步：与 refreshSessionModel 同一 URL 口径（同一 __scope 段），只取 mcpServers。
    function resyncSelection(session) {
        var url = (typeof window.__gworkSessionModelsUrl === 'function')
            ? window.__gworkSessionModelsUrl(session)
            : '/web/chat/models?sessionId=' + encodeURIComponent(session);
        $.ajax({
            url: apiUrl(url),
            type: 'GET',
            headers: (typeof window.sessionCwdHeaders === 'function') ? window.sessionCwdHeaders(session) : {}
        }).done(function (resp) {
            if (!resp || resp.code !== 200 || !resp.data) return;
            applyAuthoritativeSelection(session, resp.data.mcpServers);
        });
    }

    function applyAuthoritativeSelection(sessionId, picked) {
        if (!sessionId) return;
        var st = persistState[sessionId];
        // 重同步在途期间用户又改了选择 / 还有写入没落地：以用户操作为准，不覆盖。
        if (pendingToggles[sessionId] || (st && (st.inFlight || st.pending))) return;
        var value = normalizePicked(picked);
        sessionBackfilled[sessionId] = true;
        setLocalSelection(sessionId, value);
        var state = persistStateFor(sessionId);
        state.base = value.slice();
        state.baseKnown = true;
        state.confirmed = value.slice();
        state.confirmedKnown = true;
        render();
    }

    function toggle(name) {
        if (!name) return;
        var session = currentSessionId();
        var idx = currentPicked.indexOf(name);
        var on = idx < 0;
        if (on) currentPicked.push(name);
        else currentPicked.splice(idx, 1);
        currentSession = session;
        if (session) {
            sessionPickMap[session] = currentPicked.slice();
            if (!sessionBackfilled[session]) {
                // 该会话的服务端基线还没回填：先记增量，回填到达后以基线重放。
                // 否则这一下点击提交的快照不含会话原有选择，会把它们整份覆盖掉。
                (pendingToggles[session] = pendingToggles[session] || []).push({ name: name, on: on });
            }
        }
        render();
        persist(session, currentPicked.slice());
    }

    /* ===== 会话联动（与 app-access-mode.js 同构） ===== */

    // 后端回填：refreshSessionModel 同一响应调用。
    // 已有权威基线的会话不覆盖（本地选择优先）；回填前用户先点过的那几下，
    // 以服务端值为基线重放，并把合并结果补写回服务端。
    function applyServerSelection(sessionId, picked) {
        if (!sessionId) return;
        if (sessionBackfilled[sessionId]) return;
        var base = normalizePicked(picked); // null → []
        sessionBackfilled[sessionId] = true;
        var deltas = pendingToggles[sessionId] || [];
        delete pendingToggles[sessionId];
        var merged = base.slice();
        for (var i = 0; i < deltas.length; i++) {
            var at = merged.indexOf(deltas[i].name);
            if (deltas[i].on && at < 0) merged.push(deltas[i].name);
            if (!deltas[i].on && at >= 0) merged.splice(at, 1);
        }
        sessionPickMap[sessionId] = merged.slice();
        var st = persistStateFor(sessionId);
        st.base = base.slice();
        st.baseKnown = true;
        if (!st.inFlight && !st.pending) {
            st.confirmed = base.slice();
            st.confirmedKnown = true;
        }
        if (sessionId === currentSessionId() && currentSession === sessionId) {
            currentPicked = merged.slice();
            render();
        }
        // 回填前点过：先发出去的那份快照不含基线，必须把合并结果补写回去。
        if (deltas.length && !sameList(merged, base)) persist(sessionId, merged.slice());
    }

    // 新建会话继承（inheritSelectionToSession 调用）：写缓存 + 异步落盘。
    // 空选择也继承并落盘：新会话必须明确「无连接器」，不能回落到未定义态。
    function inheritToSession(newSessionId) {
        if (!newSessionId) return;
        var picked = currentPicked.slice();
        sessionPickMap[newSessionId] = picked;
        sessionBackfilled[newSessionId] = true;
        delete pendingToggles[newSessionId];
        persist(newSessionId, picked);
    }

    /* 【2026-12-19 用户拍板】定时任务设置 → 会话（app-scheduled-runs-monitor.js 调用）。
       与 applyServerSelection 的区别：那是「服务端回填、已有本端认知就不覆盖」，这里是
       **任务设置主动套用**，不受 sessionBackfilled 门禁 —— 否则执行会话里用户先前选过
       连接器，任务设置就永远套不上去（用户报障：底部连接器显示的不是定时任务选中的那套）。 */
    function applyTaskSelection(sessionId, picked) {
        if (!sessionId) return;
        var value = normalizePicked(picked);
        sessionBackfilled[sessionId] = true;
        delete pendingToggles[sessionId];
        sessionPickMap[sessionId] = value.slice();
        var st = persistStateFor(sessionId);
        st.base = value.slice();
        st.baseKnown = true;
        if (sessionId === currentSessionId()) {
            currentSession = sessionId;
            currentPicked = value.slice();
            render();
        }
        persist(sessionId, value.slice());
    }

    function onSessionSwitch(sessionId) {
        sessionId = sessionId || currentSessionId();
        if (sessionId !== currentSession) {
            sessionSwitchSeq++;
            if (listLoadInFlightPrunes && listLoadPruneSession !== sessionId) {
                listLoadInFlightPrunes = false;
                listLoadRefreshQueued = true;
                listLoadPruneSequence = sessionSwitchSeq;
            } else if (listLoadRefreshQueued) {
                listLoadPruneSequence = sessionSwitchSeq;
            }
        }
        currentSession = sessionId;
        currentPicked = (sessionId && sessionPickMap[sessionId]) ? sessionPickMap[sessionId].slice() : [];
        render();
        // 无缓存时由 refreshSessionModel → applyServerSelection 回填；
        // 这里不单独发请求（正常路径零额外请求，与档位选择器同口径）。
    }

    function hookSetActiveSession() {
        var orig = window.setActiveSession;
        if (typeof orig !== 'function') return;
        window.setActiveSession = function (sid) {
            var ret = orig.apply(this, arguments);
            try { onSessionSwitch(sid); } catch (e) { console.error('[conn-picker] session switch hook failed:', e); }
            return ret;
        };
    }

    /* ===== 列表加载（两路拉取交给公共层，竞态与修剪判定留在本页） ===== */

    /* CLI 形态连接器清单与 MCP 清单**分两路独立拉取**（CLI 不落 settings.json，永远
     * 不在 serverList 里）。它失败绝不能连带 MCP 列表不渲染（否则一个端点抖动整个
     * 下拉空白）；它的勾选值（`pick_key`）与 MCP 服务器名进同一个 currentPicked 数组，
     * 由内核统一解释——前端不区分形态，只提交选择。
     *
     * 【2026-12-17 公共封装】两路的**请求**收敛到 `GourdComposerKit.loadConnectorLists`
     * （定时任务页复用同一份），本函数只持有本页独有的部分：竞态防护（会话切换序号、
     * 在途合并）与「两路都成功才修剪」的判定 —— 这两条与会话级选集强耦合，留在本页。 */
    function loadServers(pruneSelection) {
        // init 正在拉图标元信息时用户打开了面板，则在首轮响应后再做一次权威刷新；
        // 若在途请求本身就是打开面板的刷新，则后续打开直接合并。
        if (listLoadInFlight) {
            if (pruneSelection && !listLoadInFlightPrunes) {
                listLoadRefreshQueued = true;
                listLoadPruneSequence = sessionSwitchSeq;
            }
            return;
        }
        listLoadInFlight = true;
        listLoadInFlightPrunes = !!pruneSelection;
        listLoadPruneSession = pruneSelection ? currentSession : '';
        listLoadPruneSequence = pruneSelection ? sessionSwitchSeq : 0;

        var loadSession = currentSession;
        var loadSessionSeq = sessionSwitchSeq;

        kit().loadConnectorLists(function (servers, clis, ok) {
            serverList = servers;
            cliList = clis;

            var shouldPrune = listLoadInFlightPrunes;
            var pruneSession = listLoadPruneSession;
            var pruneSequence = listLoadPruneSequence;
            var queuedSequence = listLoadRefreshQueued ? listLoadPruneSequence : -1;
            listLoadInFlight = false;
            listLoadInFlightPrunes = false;
            listLoadPruneSession = '';
            listLoadPruneSequence = 0;

            // 初始元信息读取只为摘要图标服务，不触碰 selection/sessionPickMap；只有用户主动
            // 打开选择面板触发的刷新，才保留既有「清单对齐」语义。
            // 两路都成功才可修剪：失败的一路给的是上一份缓存，拿它修剪会把「端点抖了一下」
            // 当成「连接器被删了」，直接清掉用户的选择。
            if (shouldPrune && ok && ok.mcp && ok.cli
                && pruneSession === currentSession && loadSession === currentSession
                && loadSessionSeq === sessionSwitchSeq && pruneSequence === sessionSwitchSeq) {
                var alive = kit().aliveSet(serverList, cliList);
                var pruned = currentPicked.filter(function (n) { return alive[n]; });
                if (pruned.length !== currentPicked.length) {
                    currentPicked = pruned;
                    if (currentSession) sessionPickMap[currentSession] = currentPicked.slice();
                    // 修剪必须落盘：只改前端的话服务端仍留着已失效的选择，
                    // 连接器重新启用后会在下一轮自己「复活」。两路清单都成功返回空
                    // 数组同样要修剪（那时所有选择都已失效），不能再用长度短路跳过。
                    persist(currentSession, currentPicked.slice());
                }
            }
            render();
            if (listLoadRefreshQueued) {
                listLoadRefreshQueued = false;
                listLoadInFlightPrunes = false;
                if (queuedSequence === sessionSwitchSeq) loadServers(true);
                else listLoadPruneSequence = 0;
            }
        });
    }

    /* ===== DOM 绑定 ===== */

    function bindUI() {
        $(document).on('plus:submenu-open', function (e, panelId) {
            if (panelId !== 'welcomeConnectorPanel' && panelId !== 'chatConnectorPanel') return;
            render();
            loadServers(true); // 每次打开面板刷新列表，并按活跃集合修剪已失效选择
        });
        $(document).on('input', '.plus-submenu-connectors .plus-submenu-search-input', function () {
            if (isTaskLevel(this)) return;
            var $list = $(this).closest('.plus-submenu').find('.conn-submenu-list');
            $list.html(renderOptions($(this).val()));
            if (typeof window.repositionPlusSubmenus === 'function') window.repositionPlusSubmenus();
        });
        $(document).on('keydown', '.plus-submenu-connectors .plus-submenu-search-input', function (e) {
            if (isTaskLevel(this)) return;
            if (e.key === 'ArrowDown' || e.key === 'Enter') {
                e.preventDefault();
                var $option = $(this).closest('.plus-submenu').find('.conn-pick-option').first();
                if ($option.length) {
                    if (e.key === 'Enter') $option.trigger('click');
                    else $option.trigger('focus');
                }
            }
        });
        $(document).on('keydown', '.plus-submenu-connectors .conn-pick-option', function (e) {
            if (isTaskLevel(this)) return;
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            var $items = $(this).closest('.conn-submenu-list').find('.conn-pick-option');
            var index = $items.index(this) + (e.key === 'ArrowDown' ? 1 : -1);
            if (index < 0) $(this).closest('.plus-submenu').find('.plus-submenu-search-input').trigger('focus');
            else $items.eq(Math.min(index, $items.length - 1)).trigger('focus');
        });
        // 摘要复用原始 + 菜单入口，避免第二套弹层状态与 aria-expanded 状态机。
        // ⚠ 不得在 mousedown 里先 closePlusMenus：app-ui 的「点击外部关闭」已经放行摘要，
        // 提前关闭会把原 trigger 的 aria-expanded 抹成 false，随后的 click 就把「已打开」
        // 误判成「未打开」而重新打开 —— 摘要永远收不起来。开合判定统一放在 click。
        $(document).on('click', '.conn-picked-summary', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var panel = this.getAttribute('data-panel');
            var $trigger = $('.plus-submenu-trigger[data-submenu="' + panel + '"]').first();
            if (!$trigger.length) return;
            // 展开态必须在关闭之前读：closePlusMenus 会把所有 trigger 抹成 false。
            var wasOpen = $trigger.attr('aria-expanded') === 'true';
            if (typeof window.closePlusMenus === 'function') window.closePlusMenus(null);
            // 同面板已开 → 上面已经把整套 + 菜单收掉，这里直接结束（toggle 关闭）；
            // 未开 → 走原 trigger 的打开逻辑，状态机与 + 菜单完全一致。
            if (wasOpen) return;
            $trigger.trigger('click');
        });
        $('.conn-selector').each(function () {
            var el = this;
            var $sel = $(el);
            $sel.find('.conn-selector-current').on('click', function (e) {
                e.stopPropagation();
                var opening = !$sel.hasClass('open');
                $('.conn-selector').not(el).removeClass('open');
                $('.access-selector').removeClass('open');
                if (opening && typeof window.closeAllToolbarPanels === 'function') window.closeAllToolbarPanels();
                if (opening) {
                    render();
                    loadServers(); // 每次打开刷新清单（安装/开关后无需重启页面）
                }
                $sel.toggleClass('open', opening);
            });
        });

        // 面板选项与旧选择器共用 DOM delegate、toggle、session persistence 和 pick_key。
        $(document).on('click', '.conn-pick-option', function (e) {
            if (isTaskLevel(this)) return; // 任务级选集归 app-automation.js，不写聊天会话
            e.stopPropagation();
            var $option = $(this);
            var name = $option.attr('data-name');
            var fromSubmenu = $option.closest('.plus-submenu-connectors').length > 0;
            toggle(name);
            if (fromSubmenu) {
                var $list = $option.closest('.conn-submenu-list');
                $list.find('.conn-pick-option').filter(function () {
                    return $(this).attr('data-name') === name;
                }).trigger('focus');
            }
        });

        // 旧选择器保留时的兼容管理入口；当前界面由 + 面板 footer 接管。
        $(document).on('click', '.conn-pick-manage', function (e) {
            e.stopPropagation();
            $('.conn-selector').removeClass('open');
            if (typeof window.openSkills === 'function') window.openSkills();
            if (typeof window.switchSkillsView === 'function') window.switchSkillsView('connectors');
        });

        $(document).on('mousedown', function (e) {
            if ($(e.target).closest('.conn-picked-summary').length) return;
            var inside = $(e.target).closest('.conn-selector')[0];
            $('.conn-selector').each(function () {
                if (this !== inside) $(this).removeClass('open');
            });
        });

        $(document).on('keydown', function (e) {
            if (e.key === 'Escape') $('.conn-selector').removeClass('open');
        });
    }

    /* ===== 引导 ===== */

    function init() {
        currentSession = currentSessionId();
        if (currentSession && sessionPickMap[currentSession]) {
            currentPicked = sessionPickMap[currentSession].slice();
        }
        render();
        // 首屏主动加载两路图标元信息：刷新后会话选择由 models 回填，不能等用户先打开 + 面板。
        // 请求只在 init 与打开面板时发起，不放进 render，避免状态更新导致重复请求。
        loadServers();
    }

    bindUI();
    hookSetActiveSession();

    document.addEventListener('i18n:localeChanged', function () {
        try { render(); } catch (err) { console.error('[i18n] conn picker render failed:', err); }
    });

    (function boot() {
        function start() { init(); }
        function whenI18nReady(fn) {
            if (window.GourdI18n && typeof window.GourdI18n.whenReady === 'function') {
                window.GourdI18n.whenReady(fn);
            } else fn();
        }
        whenI18nReady(function () {
            if (typeof window.__whenBackendReady === 'function') window.__whenBackendReady(start);
            else start();
        });
    })();

    window.GourdConnPicker = {
        init: init,
        // 发送路径不需要携带字段（内核从会话 context 读），保留只读口径供取证/测试
        pickedForSession: function (sessionId) {
            if (!sessionId || sessionId === currentSession) return currentPicked.slice();
            return (sessionPickMap[sessionId] || []).slice();
        },
        applyServerSelection: applyServerSelection,
        applyTaskSelection: applyTaskSelection,
        inheritToSession: inheritToSession,
        onSessionSwitch: onSessionSwitch
    };
})();
