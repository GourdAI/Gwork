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
   - CLI/ACP/循环任务不经此选择器，保持全部已启用连接器。

   对接接口：
   - GET  /web/settings/mcp/servers        → 已安装连接器（name/displayName/iconUrl/enabled）
   - GET  /web/settings/mcp/cli/list       → CLI 连接器（authorized/enabled/logo_url/pick_key）
   - POST /web/chat/mcp/select             表单 { sessionId, servers: JSON数组 } → 持久化
   - GET  /web/chat/models?sessionId=      data.mcpServers 回显（null=从未选过=无）

   会话语义与 app-access-mode.js 同构：本端缓存 sessionPickMap 优先，
   刷新后由 refreshSessionModel 的同一响应回填（applyServerSelection）；
   新建会话在 inheritSelectionToSession 里继承当前选择（含空选择）。

   浮层互斥：开合走 closeAllToolbarPanels 同款协议；点击外部/Esc 关闭。 */
(function () {
    'use strict';

    var SERVERS_URL = '/web/settings/mcp/servers';
    var CLI_LIST_URL = '/web/settings/mcp/cli/list';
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

    function t(key) {
        if (window.GourdI18n && typeof window.GourdI18n.t === 'function') return window.GourdI18n.t(key);
        return key;
    }

    function esc(s) {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function escAttr(s) {
        return esc(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function currentSessionId() {
        if (typeof window.SESSION_ID === 'string' && window.SESSION_ID) return window.SESSION_ID;
        if (typeof window.activeSessionId === 'string' && window.activeSessionId) return window.activeSessionId;
        return '';
    }

    function apiUrl(path) {
        return (typeof window.__gworkApiUrl === 'function') ? window.__gworkApiUrl(path) : path;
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

    function isPicked(name) {
        return currentPicked.indexOf(name) >= 0;
    }

    /* ===== 渲染 ===== */

    // 图标：与技能/连接器已安装卡同款——名字前两字母底 + 代理 img 叠上层，
    // 加载失败自毁露字母底。小尺寸（18px）由 .conn-pick-icon 控制。
    //
    // ⚠ **内置图标例外**（精选/CLI 连接器落盘的 `iconUrl` = `img/connectors/xxx`）：
    // 它是随安装包分发的 UI 资源，必须直接用页面相对地址。塞进内核代理会被
    // SSRF 门禁拒（非 http(s) 一律不放行）→ 404 → 图标退回字母底——这正是
    // 「企微/钉钉/飞书在对话内选择器里没有图标」的真因。判定口径与
    // app-mcp-market.js iconSrc / app-settings-mcp.js mcpIconSrc 完全一致。
    function iconSrc(url) {
        if (!url) return '';
        if (url.indexOf('img/') === 0) return url;
        var path = '/web/settings/skills/icon?url=' + encodeURIComponent(url);
        return apiUrl(path);
    }

    function iconHtml(item) {
        var displayName = item.displayName || item.name || 'M';
        var letter = displayName.substring(0, 2).toUpperCase();
        var img = item.iconUrl
            ? '<img src="' + escAttr(iconSrc(item.iconUrl)) + '" alt="" onerror="this.remove()">'
            : '';
        return '<span class="conn-pick-icon"><span>' + esc(letter) + '</span>' + img + '</span>';
    }

    function optionHtml(item) {
        var name = item.name || '';
        var displayName = item.displayName || name;
        var picked = isPicked(name);
        return '<button type="button" role="option" aria-selected="' + (picked ? 'true' : 'false') + '" class="conn-pick-option' + (picked ? ' picked' : '') + '" data-name="' + escAttr(name) + '">'
            + iconHtml(item)
            + '<span class="conn-pick-name" title="' + escAttr(displayName) + '">' + esc(displayName) + '</span>'
            + '<svg class="conn-pick-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
            + '</button>';
    }

    /* CLI 形态连接器行：**与 MCP 完全同款的可勾选项**。
     *
     * 2026-12 用户拍板「连接器逻辑都是一致的，只有选择使用连接器后才会生效」：
     * 此前这里把 CLI 渲染成只读行并标「全局生效」，与该语义直接冲突——不勾选
     * 的会话模型照样能调企微/钉钉/飞书的 CLI。现在它们和 MCP 走同一条勾选与
     * 持久化链路，由内核在技能注入 + skillread/refresh/search 四处按会话选择过滤。
     *
     * ⚠ `data-name` 必须是内核下发的 `pick_key`（`cli:<id>`），**绝不能**用裸 id：
     * 勾选值与 MCP 服务器名共用同一个数组，裸 id 会让一个恰好叫 `wecom` 的 MCP
     * 服务器连带开启企微连接器。内核不发 `pick_key`（老内核）时该条目不渲染——
     * 宁可少一行，也不能提交一个内核不认的值。 */
    function cliOptionHtml(item) {
        var key = item.pick_key || '';
        if (!key) return '';
        var displayName = item.chinese_name || item.name || item.id || '';
        // enabled=false = 用户在技能页·连接器里关掉了它（授权与凭据仍在）。它与
        // MCP 的「已停用」同义：不在这里出现，用户重新打开即可再见。
        if (item.enabled === false) return '';
        return optionHtml({
            name: key,
            displayName: displayName,
            iconUrl: item.logo_url
        });
    }

    function renderOptions(query) {
        query = String(query || '').trim().toLowerCase();
        var servers = (serverList || []).filter(function (it) { return it && it.enabled !== false; });
        var clis = cliList.filter(function (it) { return it && it.authorized && it.enabled !== false && it.pick_key; });
        function matches(name, display, description) {
            return !query || [name, display, description || ''].some(function (value) {
                return String(value || '').toLowerCase().indexOf(query) >= 0;
            });
        }
        var filteredServers = servers.filter(function (it) { return matches(it.name, it.displayName || it.name, it.description); });
        var filteredClis = clis.filter(function (it) { return matches(it.pick_key, it.chinese_name || it.name || it.id, it.description); });
        if (!filteredServers.length && !filteredClis.length) {
            var key = query ? 'settings.mcp.market.empty' : 'app.conn_pick_empty';
            var text = t(key);
            if (!text || text === key) text = query ? '未找到连接器' : '暂无已启用的连接器';
            return '<div class="conn-pick-empty">' + esc(text) + '</div>';
        }
        var html = '';
        for (var i = 0; i < filteredServers.length; i++) html += optionHtml(filteredServers[i]);
        for (var j = 0; j < filteredClis.length; j++) html += cliOptionHtml(filteredClis[j]);
        return html;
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
        $('.plus-submenu-trigger[data-submenu$="ConnectorPanel"]').each(function () {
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

    /* ===== 列表加载 ===== */

    /* CLI 形态连接器清单：与 MCP 清单**分两路独立拉取**（它们不落 settings.json，
     * 永远不在 serverList 里）。它失败绝不能连带 MCP 列表不渲染（否则一个端点抖动
     * 整个下拉空白）；老内核没有该端点时静默按「无 CLI」处理。
     * 它的勾选值（`pick_key`）与 MCP 服务器名进同一个 currentPicked 数组，由内核统一
     * 解释——前端不区分形态，只提交选择。 */
    function loadCliServers() {
        var succeeded = false;
        var request = $.get(apiUrl(CLI_LIST_URL), function (resp) {
            if (!resp || resp.code !== 200 || !resp.data || !Array.isArray(resp.data.connectors)) {
                // 响应结构异常 ≠「没有 CLI」：保留上一份缓存（与 MCP 分支同口径），
                // 否则一次抖动就让 CLI 选项整体消失、已选摘要退回字母底。
                return;
            }
            cliList = resp.data.connectors;
            succeeded = true;
        }).fail(function () {
            // 网络失败同样保留最近一份 CLI 元信息；succeeded 保持 false，本次不参与修剪。
        });
        return { request: request, succeeded: function () { return succeeded; } };
    }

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

        var cliLoad = loadCliServers();
        var loadSession = currentSession;
        var loadSessionSeq = sessionSwitchSeq;
        var mcpFinished = false;
        var cliFinished = false;
        var mcpSucceeded = false;
        var finished = false;

        function finish() {
            if (finished || !mcpFinished || !cliFinished) return;
            finished = true;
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
            if (shouldPrune && mcpSucceeded && cliLoad.succeeded()
                && pruneSession === currentSession && loadSession === currentSession
                && loadSessionSeq === sessionSwitchSeq && pruneSequence === sessionSwitchSeq) {
                var alive = {};
                for (var i = 0; i < serverList.length; i++) {
                    var it = serverList[i];
                    if (it && it.name && it.enabled !== false) alive[it.name] = true;
                }
                for (var j = 0; j < cliList.length; j++) {
                    var c = cliList[j];
                    if (c && c.authorized && c.enabled !== false && c.pick_key) alive[c.pick_key] = true;
                }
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
        }

        var mcpRequest = $.get(apiUrl(SERVERS_URL), function (resp) {
            if (!resp || resp.code !== 200 || !Array.isArray(resp.data)) return;
            serverList = resp.data;
            mcpSucceeded = true;
        });
        mcpRequest.fail(function () {
            // 保留最近一份 MCP 元信息；网络失败不能让会话摘要丢失或触发清理。
        });
        mcpRequest.always(function () {
            mcpFinished = true;
            finish();
        });
        cliLoad.request.always(function () {
            cliFinished = true;
            finish();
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
            var $list = $(this).closest('.plus-submenu').find('.conn-submenu-list');
            $list.html(renderOptions($(this).val()));
            if (typeof window.repositionPlusSubmenus === 'function') window.repositionPlusSubmenus();
        });
        $(document).on('keydown', '.plus-submenu-connectors .plus-submenu-search-input', function (e) {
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
        inheritToSession: inheritToSession,
        onSessionSwitch: onSessionSwitch
    };
})();