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
    // 已启用连接器清单缓存（打开下拉时刷新；安装/开关后下次打开自然更新）
    var serverList = null;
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
        renderDropdown();
    }

    /* ===== 选择与持久化 ===== */
    function persist(session, picked) {
        if (!session) return;
        $.ajax({
            url: SELECT_URL,
            type: 'POST',
            // 与模型/档位选择器同一归属口径：缺头会写出第二份 context.json
            headers: (typeof window.sessionCwdHeaders === 'function') ? window.sessionCwdHeaders(session) : {},
            data: { sessionId: session, servers: JSON.stringify(picked) }
        }).fail(function (err) {
            console.error('[conn-picker] select failed:', err && err.status);
            if (typeof window.showToast === 'function') window.showToast(t('app.conn_pick_failed'), 'error');
        });
    }

    function toggle(name) {
        if (!name) return;
        var idx = currentPicked.indexOf(name);
        if (idx >= 0) currentPicked.splice(idx, 1);
        else currentPicked.push(name);
        currentSession = currentSessionId();
        if (currentSession) sessionPickMap[currentSession] = currentPicked.slice();
        render();
        persist(currentSession, currentPicked.slice());
    }

    /* ===== 会话联动（与 app-access-mode.js 同构） ===== */

    // 后端回填：refreshSessionModel 同一响应调用；本端已有认知时不覆盖。
    function applyServerSelection(sessionId, picked) {
        if (!sessionId) return;
        if (sessionPickMap[sessionId]) return;
        sessionPickMap[sessionId] = normalizePicked(picked); // null → []
        if (sessionId === currentSessionId() && currentSession === sessionId) {
            currentPicked = sessionPickMap[sessionId].slice();
            render();
        }
    }

    // 新建会话继承（inheritSelectionToSession 调用）：写缓存 + 异步落盘。
    // 空选择也继承并落盘：新会话必须明确「无连接器」，不能回落到未定义态。
    function inheritToSession(newSessionId) {
        if (!newSessionId) return;
        var picked = currentPicked.slice();
        sessionPickMap[newSessionId] = picked;
        persist(newSessionId, picked);
    }

    function onSessionSwitch(sessionId) {
        sessionId = sessionId || currentSessionId();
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
        return $.get(apiUrl(CLI_LIST_URL), function (resp) {
            cliList = (resp && resp.code === 200 && resp.data && Array.isArray(resp.data.connectors))
                ? resp.data.connectors : [];
        }).fail(function () {
            cliList = [];
        });
    }

    function loadServers(cb) {
        // 两路并行，渲染以**都回来**为准（否则会先画一次缺 CLI 的中间态再闪一下）。
        var cliDone = loadCliServers();
        $.get(apiUrl(SERVERS_URL), function (resp) {
            serverList = (resp && resp.code === 200 && Array.isArray(resp.data)) ? resp.data : [];
            cliDone.always(function () {
                // 选择项与清单对齐：连接器被删除/停用后，label 的「· N」不得虚计，
                // 否则用户以为它还生效（实际内核已无此服务器）。仅修剪显示与内存，
                // 持久化留给下一次用户操作——打开下拉这种读动作不产生写副作用。
                //
                // ⚠ 存活集合必须是**两路清单的并集**：CLI 的勾选值（`cli:<id>`）
                // 永远不在 settings.json 的 MCP 清单里，若只按 MCP 清单修剪，用户
                // 一打开下拉勾选就被清空，label 的数字也随之消失。
                // 两路都空（请求竞态/一个都没装）时不修剪，避免误清空。
                var alive = {};
                for (var i = 0; i < serverList.length; i++) {
                    var it = serverList[i];
                    if (it && it.name && it.enabled !== false) alive[it.name] = true;
                }
                for (var j = 0; j < cliList.length; j++) {
                    var c = cliList[j];
                    if (c && c.authorized && c.enabled !== false && c.pick_key) alive[c.pick_key] = true;
                }
                if (serverList.length || cliList.length) {
                    var pruned = currentPicked.filter(function (n) { return alive[n]; });
                    if (pruned.length !== currentPicked.length) {
                        currentPicked = pruned;
                        if (currentSession) sessionPickMap[currentSession] = currentPicked.slice();
                    }
                }
                render();
                if (cb) cb();
            });
        }).fail(function () {
            serverList = [];
            cliDone.always(function () {
                render();
                if (cb) cb();
            });
        });
    }

    /* ===== DOM 绑定 ===== */

    function bindUI() {
        $(document).on('plus:submenu-open', function (e, panelId) {
            if (panelId !== 'welcomeConnectorPanel' && panelId !== 'chatConnectorPanel') return;
            render();
            loadServers(); // 每次打开连接器面板刷新可用列表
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