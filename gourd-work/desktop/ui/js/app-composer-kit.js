/* ===== app-composer-kit.js =====
   输入框（composer）共享能力层 —— 聊天页与定时任务页**共用同一份实现**。

   【为什么抽这一层（2026-12-17 用户拍板）】
   用户要求「定时任务页的输入框和对话任务页保持一致」，并明确「不行你就抽个公共封装」。
   此前两页各自实现同一件事：连接器清单拉取 + 选项渲染（app-connector-picker.js）、
   电脑控制的风险确认弹窗（app-computer-use.js）。两份实现必然漂移 —— 事实也已经
   漂移过：定时任务页干脆没有这两项，连接器图标在内核代理下退回字母底也是各写一份
   才修好的。这里把它们收敛成唯一真源：

     · 连接器：清单两路并行拉取（MCP + CLI）、图标地址口径、选项 HTML、空态文案；
       **只负责「画」与「取」**，不碰任何持久化 —— 会话级（聊天）与任务级（定时任务）
       的落盘语义不同，由各自宿主持有。
     · 电脑控制：打开前的风险确认弹窗（三条风险 + 必须勾选才可点 + layer 不可用时
       降级到 layConfirm，绝不静默开启）。

   宿主约定：调用方必须自己持有状态（选集 / 开关）并在回调里落盘；本层不做任何
   session 判定，也不发任何写请求。 */
(function () {
    'use strict';

    var SERVERS_URL = '/web/settings/mcp/servers';
    var CLI_LIST_URL = '/web/settings/mcp/cli/list';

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

    function apiUrl(path) {
        return (typeof window.__gworkApiUrl === 'function') ? window.__gworkApiUrl(path) : path;
    }

    /* ===== 连接器：图标 ===== */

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

    /* ===== 连接器：选项渲染 ===== */

    // 一个可勾选项。`picked` 由调用方按自己的状态判定（本层不持有选集）。
    function optionHtml(item, picked) {
        var name = item.name || '';
        var displayName = item.displayName || name;
        return '<button type="button" role="option" aria-selected="' + (picked ? 'true' : 'false') + '" class="conn-pick-option' + (picked ? ' picked' : '') + '" data-name="' + escAttr(name) + '">'
            + iconHtml(item)
            + '<span class="conn-pick-name" title="' + escAttr(displayName) + '">' + esc(displayName) + '</span>'
            + '<svg class="conn-pick-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
            + '</button>';
    }

    /* CLI 形态连接器行：**与 MCP 完全同款的可勾选项**。
     *
     * 2026-12 用户拍板「连接器逻辑都是一致的，只有选择使用连接器后才会生效」：
     * CLI 曾被渲染成只读行并标「全局生效」，与该语义直接冲突——不勾选的会话/任务
     * 模型照样能调企微/钉钉/飞书。现在它们和 MCP 走同一条勾选与持久化链路。
     *
     * ⚠ `data-name` 必须是内核下发的 `pick_key`（`cli:<id>`），**绝不能**用裸 id：
     * 勾选值与 MCP 服务器名共用同一个数组，裸 id 会让一个恰好叫 `wecom` 的 MCP
     * 服务器连带开启企微连接器。内核不发 `pick_key`（老内核）时该条目不渲染——
     * 宁可少一行，也不能提交一个内核不认的值。 */
    function cliOptionHtml(item, picked) {
        var key = item.pick_key || '';
        if (!key) return '';
        // enabled=false = 用户在技能页·连接器里关掉了它（授权与凭据仍在）。它与
        // MCP 的「已停用」同义：不在这里出现，用户重新打开即可再见。
        if (item.enabled === false) return '';
        return optionHtml({
            name: key,
            displayName: item.chinese_name || item.name || item.id || '',
            iconUrl: item.logo_url
        }, picked);
    }

    // 只列「已启用」的连接器（设置里关掉的不出现在这里）。
    /* 【codereview 2026-12-17 · P1】必须同时要求有 `name`：后端下发缺 name 的条目（老版本 /
       序列化异常）时，旧实现会渲染出一行 `data-name=""` 的选项 —— 点它被 toggle 的
       `if (!name) return` 挡掉，用户看到的是一个**点不动的死行**。与 usableClis 要求
       `pick_key` 同口径：宁可少一行，也不能提交/展示一个内核不认的值。 */
    function usableServers(servers) {
        return (servers || []).filter(function (it) { return it && it.name && it.enabled !== false; });
    }

    function usableClis(clis) {
        return (clis || []).filter(function (it) { return it && it.authorized && it.enabled !== false && it.pick_key; });
    }

    function matchesQuery(query, name, display, description) {
        if (!query) return true;
        return [name, display, description || ''].some(function (value) {
            return String(value || '').toLowerCase().indexOf(query) >= 0;
        });
    }

    /* 渲染整份连接器选项列表。
     *
     * opts.servers / opts.clis : 两路清单（原始数组即可，本函数自己过滤）
     * opts.picked             : 当前选集（字符串数组；元素是 MCP 名或 `cli:<id>`）
     * opts.query              : 搜索词（可空）
     * 返回 HTML 串；空态由调用方决定文案（聊天页与任务页的空态措辞可以不同）。 */
    function renderConnectorOptions(opts) {
        opts = opts || {};
        var query = String(opts.query || '').trim().toLowerCase();
        var picked = opts.picked || [];
        var isPicked = function (name) { return picked.indexOf(name) >= 0; };
        var servers = usableServers(opts.servers).filter(function (it) {
            return matchesQuery(query, it.name, it.displayName || it.name, it.description);
        });
        var clis = usableClis(opts.clis).filter(function (it) {
            return matchesQuery(query, it.pick_key, it.chinese_name || it.name || it.id, it.description);
        });
        if (!servers.length && !clis.length) {
            var key = query ? 'settings.mcp.market.empty' : 'app.conn_pick_empty';
            var text = t(key);
            if (!text || text === key) text = query ? '未找到连接器' : '暂无已启用的连接器';
            return '<div class="conn-pick-empty">' + esc(text) + '</div>';
        }
        var html = '';
        for (var i = 0; i < servers.length; i++) html += optionHtml(servers[i], isPicked(servers[i].name));
        for (var j = 0; j < clis.length; j++) html += cliOptionHtml(clis[j], isPicked(clis[j].pick_key));
        return html;
    }

    /* 存活集合（两路清单的并集）。
     *
     * ⚠ CLI 的勾选值（`cli:<id>`）永远不在 settings.json 的 MCP 清单里，若只按 MCP
     * 清单修剪，用户一打开下拉勾选就被清空。
     *
     * 【2026-12-17 与上游对齐】本函数**只算集合**，不做「要不要修剪」的判断：
     * 两路都成功且都为空 = 所有选择都已失效，**必须**修剪（上游契约：修剪要落盘，
     * 否则连接器重新启用后会在下一轮自己「复活」）。旧实现在两路都空时返回 null
     * 让调用方跳过修剪，那是为了防「请求竞态」—— 但竞态现在由调用方按
     * `loadConnectorLists` 的 `ok` 标志判断（失败的一路不参与修剪），语义更准确。 */
    function aliveSet(servers, clis) {
        var alive = {};
        var s = usableServers(servers);
        for (var i = 0; i < s.length; i++) if (s[i].name) alive[s[i].name] = true;
        var c = usableClis(clis);
        for (var j = 0; j < c.length; j++) alive[c[j].pick_key] = true;
        return alive;
    }

    /* ===== 技能：清单与选项 ===== */

    var HINTS_URL = '/web/chat/hints';

    /* 技能清单：与聊天输入框的 `/` 补全**同一个数据源**（内核 /web/chat/hints 的
     * `type === 'skill'` 行），因此两处看到的技能集合永远一致 —— 只认 `load_enabled`，
     * 禁用技能不进面板；展示名取内核下发的 `displayName`（市场元数据），缺失回退 id。
     *
     * 【2026-12 交互修复】必须带会话作用域：内核按**会话绑定的项目根**扫描技能与子代理
     * （见 chat_hints），不带 sessionId / X-Session-Cwd 时后端只能回落到内核默认工作区，
     * 于是绑定到另一个项目的会话里，这个二级面板列出的是另一个项目的技能 —— 与 `/` 补全
     * 面板（app-history.js 的 loadCommands）也会不一致。作用域判定与它复用同一套
     * `sessionCwdHeaders`。 */
    function loadSkillHints(cb) {
        var sid = (typeof activeSessionId !== 'undefined' && activeSessionId) ? activeSessionId : '';
        var url = apiUrl(HINTS_URL) + (sid ? '?sessionId=' + encodeURIComponent(sid) : '');
        var headers = (sid && typeof window.sessionCwdHeaders === 'function')
            ? window.sessionCwdHeaders(sid) : {};
        $.ajax({ url: url, method: 'GET', headers: headers }).done(function (resp) {
            var rows = (resp && resp.code === 200 && Array.isArray(resp.data)) ? resp.data : [];
            var skills = rows.filter(function (it) { return it && it.type === 'skill' && it.name; });
            if (cb) cb(skills);
        }).fail(function () {
            if (cb) cb([]);
        });
    }

    /* 一个技能行。`attached` = 该技能已经挂在当前输入框上（chip 已存在），
     * 仍可点（点第二下不重复挂卡，由 addSkillChip 自己拒重）。 */
    function skillOptionHtml(item, attached) {
        var name = String(item.name || '');
        var display = String(item.displayName || name);
        var desc = String(item.description || '');
        return '<button type="button" role="option" aria-selected="' + (attached ? 'true' : 'false') + '"'
            + ' class="skill-pick-option' + (attached ? ' picked' : '') + '"'
            + ' data-skill-id="' + escAttr(name) + '" data-skill-name="' + escAttr(display) + '">'
            + '<span class="skill-pick-icon" aria-hidden="true">'
            + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>'
            + '</span>'
            + '<span class="skill-pick-copy">'
            + '<span class="skill-pick-name" title="' + escAttr(display) + '">' + esc(display) + '</span>'
            + '<span class="skill-pick-desc" title="' + escAttr(desc) + '">' + esc(desc) + '</span>'
            + '</span>'
            + '<span class="skill-pick-id" title="' + escAttr(name) + '">' + esc(name) + '</span>'
            + '</button>';
    }

    /* 渲染整份技能列表。
     * opts.skills    : loadSkillHints 给的数组
     * opts.attached  : 已挂在当前输入框上的技能 id 数组（只影响高亮，不影响可点性）
     * opts.query     : 搜索词（按 id 与展示名任一包含匹配，与 `/` 补全同口径）
     * opts.loading   : 清单还没回来（此时无论有没有搜索词都必须显示「加载中」）
     * opts.emptyKey  : **无搜索词**时的空态文案键（两个宿主的措辞可以不同） */
    function renderSkillOptions(opts) {
        opts = opts || {};
        var query = String(opts.query || '').trim().toLowerCase();
        var attached = opts.attached || [];
        var rows = (opts.skills || []).filter(function (it) {
            if (!query) return true;
            var name = String(it.name || '').toLowerCase();
            var display = String(it.displayName || it.name || '').toLowerCase();
            return name.indexOf(query) >= 0 || display.indexOf(query) >= 0;
        });
        if (!rows.length) {
            /* 【codereview 2026-12-17 · P2】三档必须**显式分开**，优先级：加载中 > 搜索无结果 >
               完全没有技能。旧写法 `opts.emptyKey || (query ? … : …)` 把 emptyKey 放在最前，
               而两个调用方**无条件**传了 emptyKey —— 于是搜「不存在的技能名」时显示的是
               「暂无已启用的技能」（无技能态文案），用户会误以为技能被卸载了；与连接器面板的
               「未找到连接器」不一致。加载中必须压过搜索词：清单还没回来时显示「未找到」是错的。 */
            var key = opts.loading ? 'settings.skills.loading'
                : (query ? 'app.skill_pick_no_match' : (opts.emptyKey || 'app.skill_pick_empty'));
            var text = t(key);
            if (!text || text === key) text = query ? '未找到技能' : '暂无已启用的技能';
            return '<div class="conn-pick-empty">' + esc(text) + '</div>';
        }
        var html = '';
        for (var i = 0; i < rows.length; i++) {
            html += skillOptionHtml(rows[i], attached.indexOf(String(rows[i].name)) >= 0);
        }
        return html;
    }

    /* ===== 连接器：清单加载 ===== */

    var serverCache = null;
    var cliCache = [];

    /* CLI 形态连接器清单：与 MCP 清单**分两路独立拉取**（它们不落 settings.json，
     * 永远不在 serverList 里）。它失败绝不能连带 MCP 列表不渲染（否则一个端点抖动
     * 整个下拉空白）。
     *
     * 【2026-12-17 与上游对齐】失败时必须**保留上一份缓存**，绝不能清空：
     * 响应结构异常 ≠「没有 CLI」—— 清空会让 CLI 选项整体消失、已选摘要退回字母底，
     * 用户以为连接器被卸载了。`succeeded()` 让调用方知道这一路本次是否可信，
     * 「失败的一路不参与修剪」。 */
    function loadCliServers() {
        var succeeded = false;
        var request = $.get(apiUrl(CLI_LIST_URL), function (resp) {
            if (!resp || resp.code !== 200 || !resp.data || !Array.isArray(resp.data.connectors)) {
                return; // 结构异常：保留上一份缓存
            }
            cliCache = resp.data.connectors;
            succeeded = true;
        }).fail(function () {
            // 网络失败同样保留最近一份 CLI 元信息；succeeded 保持 false，本次不参与修剪。
        });
        return { request: request, succeeded: function () { return succeeded; } };
    }

    function loadMcpServers() {
        var succeeded = false;
        var request = $.get(apiUrl(SERVERS_URL), function (resp) {
            if (!resp || resp.code !== 200 || !Array.isArray(resp.data)) {
                return; // 结构异常：保留上一份缓存
            }
            serverCache = resp.data;
            succeeded = true;
        }).fail(function () {
            // 保留最近一份 MCP 元信息；网络失败不能让会话摘要丢失或触发清理。
        });
        return { request: request, succeeded: function () { return succeeded; } };
    }

    /* 两路并行，**都回来**才回调（否则会先画一次缺 CLI 的中间态再闪一下）。
     *
     * cb(servers, clis, ok)：`ok = { mcp, cli }` 分别是这一路**本次**是否成功。
     * 失败的一路返回的是上一份缓存（首次失败即空数组），调用方据此决定是否修剪选集
     * —— 只有两路都成功，修剪才安全（否则会把「请求抖了一下」当成「连接器被删了」）。 */
    function loadConnectorLists(cb) {
        var mcpLoad = loadMcpServers();
        var cliLoad = loadCliServers();
        var mcpDone = false;
        var cliDone = false;
        var fired = false;
        function finish() {
            if (fired || !mcpDone || !cliDone) return;
            fired = true;
            if (cb) {
                cb(serverCache || [], cliCache || [], {
                    mcp: mcpLoad.succeeded(),
                    cli: cliLoad.succeeded()
                });
            }
        }
        mcpLoad.request.always(function () { mcpDone = true; finish(); });
        cliLoad.request.always(function () { cliDone = true; finish(); });
    }

    /* ===== 电脑控制：打开前的风险确认 ===== */

    function getLayer() {
        if (window.layer) return window.layer;
        if (window.layui && window.layui.layer) return window.layui.layer;
        return null;
    }

    var RISK_ICONS = {
        screen: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
        click: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l7.07 17 2.51-7.39L21 11.07z"/></svg>',
        key: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="6" y1="9" x2="6.01" y2="9"/><line x1="10" y1="9" x2="10.01" y2="9"/><line x1="7" y1="15" x2="17" y2="15"/></svg>'
    };

    // 弹窗左上角的警示徽标（标题旁的语义锚点：一眼看出这是「交出键鼠」级别的授权）
    var BADGE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';

    function riskItemHtml(kind) {
        var nameKey = 'app.computer_risk_' + kind;
        var descKey = nameKey + '_desc';
        return '<div class="access-risk-item">'
            + '<span class="access-risk-icon">' + (RISK_ICONS[kind] || '') + '</span>'
            + '<div class="access-risk-body">'
            + '<div class="access-risk-name" data-i18n="' + nameKey + '">' + esc(t(nameKey)) + '</div>'
            + '<div class="access-risk-desc" data-i18n="' + descKey + '">' + esc(t(descKey)) + '</div>'
            + '</div></div>';
    }

    /* 打开电脑控制前的风险确认（聊天页开关与定时任务页开关共用）。
     *
     * onAllow 只在用户**勾选 + 点「允许」**之后才会被调用；任何其它出口（取消 /
     * 关闭 / layer 与 layConfirm 都不可用）都**不会**调用它 —— 绝不静默交出键鼠。 */
    function openComputerConfirm(onAllow) {
        var layer = getLayer();
        if (!layer) {
            /* 极端兜底（layer 未就绪）：降级为应用内通用确认框。
               【为什么不能只写控制台】全端已禁 toast（app-base.js showToast 只写控制台），
               原实现走 window.showToast 报错 → 界面上什么都没有 = 用户点了按钮毫无反应的死按钮。
               底线不变：仍然必须过一道确认才允许打开，绝不静默开启。 */
            if (typeof window.layConfirm === 'function') {
                window.layConfirm(t('app.computer_confirm_title') + '\n' + t('app.computer_ack'), function () { if (onAllow) onAllow(); });
            } else {
                console.error('[composer-kit] layer 与 layConfirm 均不可用，拒绝静默开启电脑控制');
            }
            return;
        }

        var html = '<div class="access-confirm">'
            + '<div class="access-confirm-head">'
            + '<span class="access-confirm-badge">' + BADGE_ICON + '</span>'
            + '<div class="access-confirm-heading">'
            + '<div class="access-confirm-title" data-i18n="app.computer_confirm_title">' + esc(t('app.computer_confirm_title')) + '</div>'
            + '<div class="access-confirm-desc" data-i18n="app.computer_confirm_desc">' + esc(t('app.computer_confirm_desc')) + '</div>'
            + '</div></div>'
            + '<div class="access-risk-list">'
            + riskItemHtml('screen')
            + riskItemHtml('click')
            + riskItemHtml('key')
            + '</div>'
            + '<label class="access-ack">'
            + '<input type="checkbox" class="access-ack-checkbox"/>'
            + '<span class="access-ack-box" aria-hidden="true"></span>'
            + '<span class="access-ack-text" data-i18n="app.computer_ack">' + esc(t('app.computer_ack')) + '</span>'
            + '</label>'
            + '<div class="access-confirm-btns">'
            + '<button class="kd-btn access-cancel-btn" data-i18n="app.computer_cancel">' + esc(t('app.computer_cancel')) + '</button>'
            + '<button class="kd-btn access-allow-btn" disabled>'
            + '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
            + '<span data-i18n="app.computer_allow">' + esc(t('app.computer_allow')) + '</span></button>'
            + '</div>'
            + '</div>';

        var idx = layer.open({
            type: 1,
            content: html,
            title: false,
            closeBtn: 0,
            shade: 0.3,
            shadeClose: false,
            skin: 'kd-layer',
            area: 'auto',
            success: function (layero) {
                var $ack = layero.find('.access-ack-checkbox');
                var $allow = layero.find('.access-allow-btn');
                var $ackRow = layero.find('.access-ack');
                // 未勾选风险确认时按钮保持 ghost 禁用态；勾选后才亮起为危险实底
                $ack.on('change', function () {
                    $allow.prop('disabled', !this.checked);
                    $ackRow.toggleClass('is-checked', this.checked);
                });
                $allow.on('click', function () {
                    if ($ack.length && !$ack.prop('checked')) return;
                    layer.close(idx);
                    if (onAllow) onAllow();
                });
                layero.find('.access-cancel-btn').on('click', function () { layer.close(idx); });
            }
        });
    }

    window.GourdComposerKit = {
        // 技能
        loadSkillHints: loadSkillHints,
        renderSkillOptions: renderSkillOptions,
        skillOptionHtml: skillOptionHtml,
        // 连接器
        iconSrc: iconSrc,
        iconHtml: iconHtml,
        optionHtml: optionHtml,
        cliOptionHtml: cliOptionHtml,
        usableServers: usableServers,
        usableClis: usableClis,
        renderConnectorOptions: renderConnectorOptions,
        aliveSet: aliveSet,
        loadConnectorLists: loadConnectorLists,
        // 电脑控制
        openComputerConfirm: openComputerConfirm
    };
})();
