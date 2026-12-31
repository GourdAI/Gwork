/* app-automation.js — 定时任务（原「自动化」）独立主视图
 *
 * 由 settings 浮层的「定时任务」tab 迁移而来（原 app-settings-scheduled.js）：
 *  - 列表页（内页内容区 #automationInner）+ 新建/编辑弹层（#autoModalOverlay / 表单宿主 #autoFormBody）
 *  - 指令区对齐首页欢迎态 composer：textarea + 工具条（附件 / 技能 / 子代理 / 模型）+ 托盘（工作空间 / 权限）
 *    技能沿用共享命令补全；automation 的表单态不挂首页聊天专属 skill chip
 *
 * 事件绑定原则（避坑）：
 *  1) 全部委托到本视图容器 #automationInner / #automationView 上，不用 document 级委托，
 *     避免与聊天页 app-workspace.js、app-streaming.js、app-history.js 的全局委托互相劫持；
 *  2) 工作空间选择器不复用 .workspace-selector* / .workspace-dropdown / .project-dropdown-item
 *     等 class（它们被 app-workspace.js 的 document 委托接管，点击会改全局工作空间并跳欢迎页），
 *     改用 .auto-ws-* 自有命名，只写页面局部状态；
 *  3) 指令区容器不用 .input-box / .welcome-input-box（被 app-streaming.js 抢焦点到聊天输入框）；
 *  4) 模型选择器沿用 .model-selector 视觉类但 id 唯一（#autoModelSelector），
 *     开合/搜索/分组折叠/思考档位/上下文 chips 全部由公共组件 GourdModelSelector 驱动
 *     （model-selector.js，行为基准为对话页），本页只提供状态存取与静态骨架。
 */
(function () {
    'use strict';

    var CONTAINER = 'automationInner';
    var editId = null;
    var formMode = false; // 新建表单也没有 editId，视图模式需独立维护
    var formGeneration = 0; // 弹层每次打开 / 关闭都换代，使迟到的 get / save 回调不能操作新表单
    var initialized = false;
    var modalReturnFocus = null; // 弹层关闭后要归还焦点的元素（开弹层前的 activeElement）

    /** 表单态：不进 DOM 的选择值（工作空间 / 模型 / 思考档位 / layui select 值） */
    var formState = {
        workspace: '',      // '' = 不选 = 全局（与聊天页语义一致）
        modelName: '',      // '' = 未显式选模，运行时跟随默认模型
        thinking: 'auto',
        contextLength: '',  // '' = 未显式设置，运行时跟随默认（256K）/绑定会话
        accessMode: '',     // '' = 未设置（跟随会话已存档位）；'default' / 'full'
        /* 连接器选集（2026-12-17，与聊天输入框的「+ 面板 → 连接器」同一语义）。
           **永远是一个显式数组**（2026-12-23 用户报障「创建时一个都没选，执行时却把所有
           已启用连接器全选」后收敛为两态）：
             · []   = 一个连接器都不给（= 新建任务的默认态，与聊天页「默认不启用」一致）；
             · [..] = 只放行勾选的这些。
           旧实现还有第三态 `null` = 「未设置 → 内核放行全部已启用连接器」，那正是报障的根因
           （表单不碰连接器面板 → 存成 null → 执行会话全开）。现在 `null`（历史任务落盘值 /
           后端没下发该字段）在**读入时一律归一成 []**，保存时也永远发显式数组。
           内核侧同口径 fail-closed（scheduled_runner 的连接器轴），两边不会再各说各话。 */
        mcpServers: [],
        computerUse: false, // 电脑控制（任务级）：默认关，打开必须过风险确认
        intervalUnit: 'm',  // 间隔单位（同上）
        projects: [],       // [{name, path}]
        models: [],         // [{name, provider, standard}]
        defaultModel: '',   // 后端解析后的实际生效模型名（/web/chat/models 的 selected）
        projectsLoaded: false,
        modelsLoaded: false
    };

    /** layui form.on 只能绑一次（form 每次重建 DOM，重复绑定会导致回调叠加） */
    var layuiFormBound = false;

    var SELECT_FILTER = 'autoSelectForm';

    function escapeHtml(s) {
        if (window._settingsCore && window._settingsCore.escapeHtml) {
            return window._settingsCore.escapeHtml(s);
        }
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function t(key, params) {
        return (window.GourdI18n && GourdI18n.t) ? GourdI18n.t(key, params) : key;
    }

    /* 提示消息统一只写控制台（用户明令全端禁 toast，见 app-base.js showToast 注释）。
       不再回落 layer.msg：layer.msg 同样是自动消失的顶部提示条。 */
    function toast(msg, type) {
        if (typeof console !== 'undefined' && console.log) {
            console.log('[automation:' + (type === 'error' ? 'error' : 'info') + '] ' + msg);
        }
    }

    /** 当前会话 ID：定时任务是全局的，sessionId 仅用于后端校验，取不到时回退 SESSION_ID */
    function sid() {
        return window.activeSessionId || window.SESSION_ID || '';
    }

    function api(action, params, cb) {
        // list / get 在后端是 @Get 映射，用 POST 打会 405（方法白名单），必须走 GET
        var isGet = (action === 'list' || action === 'get');
        var sessionId = sid();
        if (!sessionId) {
            if (cb) cb(null);
            return;
        }
        $.ajax({
            url: '/web/chat/scheduled/' + action,
            method: isGet ? 'GET' : 'POST',
            data: $.extend({ sessionId: sessionId }, params || {}),
            dataType: 'json',
            success: function (r) { if (cb) cb(r); },
            error: function () {
                toast(t('settings.loop.operation_failed'), 'error');
                if (cb) cb(null);
            }
        });
    }

    /** 当前渲染宿主：列表态 = #automationInner（内页内容区）；表单态 = #autoFormBody（弹层内）。
     *  表单改用弹层承载后，两个态的 DOM 分离，列表无需为「不覆盖草稿」而放弃渲染。 */
    function $c() { return formMode ? $('#autoFormBody') : $('#' + CONTAINER); }

    /** 弹层宿主（开合只切 .show，DOM 由 automation.html 片段一次性提供） */
    function $modal() { return $('#autoModalOverlay'); }


    function formatAgo(isoStr) {
        if (!isoStr) return '';
        try {
            var d = Math.floor((new Date() - new Date(isoStr)) / 1000);
            if (d < 60) return t('settings.loop.seconds_ago', [d]);
            if (d < 3600) return t('settings.loop.minutes_ago', [Math.floor(d / 60)]);
            if (d < 86400) return t('settings.loop.hours_ago', [Math.floor(d / 3600)]);
            return t('settings.loop.days_ago', [Math.floor(d / 86400)]);
        } catch (e) { return isoStr; }
    }

    // ===================== 定时任务模板 =====================
    // 【2026-12-23】模板不再写死 cron：cron 是 **UTC** 语义，写死就等于把「本地 09:00」钉成
    // 「UTC 09:00」（东八区实际 17:00 触发）。模板改成本地语义 {hm, days}，
    // 由 buildCron → GourdScheduledSchedule.buildDailyCron 统一换算。
    // days 用界面星期号 1=MON..7=SUN；空数组 = 每天。

    var TEMPLATES = [
        {
            key: 'standup',
            hm: '09:00',
            days: [1, 2, 3, 4, 5],
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>'
        },
        {
            key: 'risk',
            hm: '10:00',
            days: [],
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>'
        },
        {
            key: 'release',
            hm: '17:00',
            days: [5],
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>'
        },
        {
            key: 'docsync',
            // 每周四：界面星期号 4=THU（与 locale 里 automation.tpl.docsync.sched「每周四」一致）
            hm: '15:00',
            days: [4],
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="9 11 12 14 22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>'
        }
    ];

    function templateByKey(key) {
        for (var i = 0; i < TEMPLATES.length; i++) {
            if (TEMPLATES[i].key === key) return TEMPLATES[i];
        }
        return null;
    }

    function templatesHtml() {
        var h = '<div class="automation-tpl-head">' + escapeHtml(t('automation.templates')) + '</div>';
        h += '<div class="automation-tpl-grid">';
        for (var i = 0; i < TEMPLATES.length; i++) {
            var tp = TEMPLATES[i];
            var base = 'automation.tpl.' + tp.key + '.';
            h += '<div class="auto-tpl-card" data-tpl="' + escapeHtml(tp.key) + '">';
            h += '<div class="auto-tpl-title">' + tp.icon + '<span>' + escapeHtml(t(base + 'name')) + '</span></div>';
            h += '<div class="auto-tpl-desc">' + escapeHtml(t(base + 'desc')) + '</div>';
            h += '<div class="auto-tpl-sched">' + escapeHtml(t(base + 'sched')) + '</div>';
            h += '</div>';
        }
        h += '</div>';
        return h;
    }

    // ===================== cron 组装 / 反解析 =====================
    /* 【2026-12-23】组装/反解析整体搬进 app-scheduled-schedule.js（GourdScheduledSchedule）——
       内核按 **UTC** 解释 cron（与移动端同口径），而界面选的是**本地**时刻/星期，
       换算必须可单测（跨零点时星期位要跟着换）。本页只负责「从 DOM 取值」和「回填 DOM」。
       界面星期为 1=MON..7=SUN，JS 0=SUN..6=SAT，Quartz 1=SUN..7=SAT，转换全在模块里。 */

    function scheduledSched() { return window.GourdScheduledSchedule; }

    /** 读取星期按钮选集 → JS 星期集合（0=SUN..6=SAT） */
    function collectJsDays(containerSel) {
        var S = scheduledSched();
        var out = [];
        $(containerSel + ' .scheduled-weekday-btn.active').each(function () {
            var d = parseInt($(this).data('day'), 10);
            if (d >= 1 && d <= 7) out.push(S.uiDayToJs(d));
        });
        return out;
    }

    /** 间隔页签当前值（分钟） */
    function currentIntervalMinutes() {
        var num = parseInt($('#autoInterval').val(), 10);
        if (isNaN(num) || num <= 0) num = 5;
        return formState.intervalUnit === 'h' ? num * 60 : num;
    }

    function buildCron(activeTab) {
        var S = scheduledSched();
        if (!S) { console.error('[automation] GourdScheduledSchedule 不可用（app-scheduled-schedule.js 未装载）'); return ''; }
        if (activeTab === 'cron') {
            return $('#autoCron').val().trim();
        }
        if (activeTab === 'daily') {
            return S.buildDailyCron($('#autoDailyTime').val() || '09:00', collectJsDays('#autoWeekdays'));
        }
        // interval：不能被 cron 精确表达的间隔返回 ''（doSave 里有专门的报错，不让它退化成无 cron 的间隔任务）
        return S.buildIntervalCron(currentIntervalMinutes(), collectJsDays('#autoIntervalWeekdays'));
    }

    /** 任务卡上的调度摘要：能精确解析的显示**本地**语义（cron 落盘是 UTC，直接显示原始串会误导） */
    function scheduleSummary(x) {
        if (!x.cron) return t('settings.loop.interval_format', [x.intervalMinutes]);
        var S = scheduledSched();
        if (S) {
            try {
                var shape = S.parseCron(x.cron);
                if (shape.mode === 'daily') {
                    var days = [];
                    for (var i = 0; i < shape.days.length; i++) {
                        days.push(t('settings.loop.weekday_' + S.jsDayToUi(shape.days[i])));
                    }
                    var dayText = (shape.days.length === 0 || shape.days.length === 7)
                        ? t('settings.loop.daily') : days.join(', ');
                    return dayText + ' ' + shape.hm;
                }
                if (shape.mode === 'interval') return t('settings.loop.interval_format', [shape.minutes]);
            } catch (e) { /* 解析异常一律回落到原始 cron 文本，绝不让列表渲染炸掉 */ }
        }
        return t('settings.loop.cron_format', [x.cron]);
    }

    function switchSchedTab(tab) {
        var $root = $c();
        $root.find('.scheduled-schedule-tab').removeClass('active');
        $root.find('.scheduled-schedule-tab[data-sched="' + tab + '"]').addClass('active');
        $('#autoSchedDaily, #autoSchedInterval, #autoSchedCron').hide();
        if (tab === 'daily') $('#autoSchedDaily').show();
        else if (tab === 'interval') $('#autoSchedInterval').show();
        else $('#autoSchedCron').show();
    }

    // ===================== 数据加载：工作空间 / 模型 =====================

    function loadProjects(cb) {
        if (formState.projectsLoaded) { if (cb) cb(); return; }
        $.get('/web/chat/projects', function (resp) {
            formState.projects = (resp && resp.data) ? resp.data : [];
            formState.projectsLoaded = true;
            if (cb) cb();
        }).fail(function () {
            formState.projects = [];
            formState.projectsLoaded = true;
            if (cb) cb();
        });
    }

    function loadModels(cb) {
        if (formState.modelsLoaded) { if (cb) cb(); return; }
        $.get('/web/chat/models', function (resp) {
            var d = (resp && resp.data) ? resp.data : {};
            formState.models = d.list || [];
            // selected 为后端解析后的实际生效模型名，供任务未显式选模时作展示回落（同会话页）
            formState.defaultModel = d.selected || '';
            formState.modelsLoaded = true;
            if (cb) cb();
        }).fail(function () {
            formState.models = [];
            formState.defaultModel = '';
            formState.modelsLoaded = true;
            if (cb) cb();
        });
    }

    function defaultWorkspacePath() {
        return (window.__appMeta && window.__appMeta.workspace) ? window.__appMeta.workspace : '';
    }

    function baseName(p) {
        if (!p) return '';
        var s = String(p).replace(/[\\/]+$/, '');
        var i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
        return i >= 0 ? s.substring(i + 1) : s;
    }

    /** 路径归一：去尾部分隔符。与 app-workspace.js trimTrail 同口径 */
    function trimTrail(p) {
        return String(p == null ? '' : p).replace(/[\\/]+$/, '');
    }

    /**
     * 选择值归一：空 / 等于默认工作区的路径 → ''（= 不选 = 全局）。
     * 与聊天页 app-workspace.js:26 toSelection() 保持一致，
     * 否则“默认工作区本体也在项目列表里”时会出现两个等价但取值不同的选项。
     */
    function toSelection(path) {
        var p = trimTrail(String(path == null ? '' : path).trim());
        if (!p) return '';
        var def = trimTrail(defaultWorkspacePath());
        if (def && p.toLowerCase() === def.toLowerCase()) return '';
        return p;
    }

    /** 登记名优先，未登记（或列表未就绪）回退目录名。
     *  重命名只改 projects.json 的展示名、不动磁盘目录，故只靠 baseName(path) 永远读不到新名字，
     *  会出现「侧栏/欢迎页显新名、任务卡标签显旧目录名」的不一致。 */
    function projectNameOf(path) {
        if (!path) return '';
        for (var i = 0; i < formState.projects.length; i++) {
            if (formState.projects[i].path === path) {
                return formState.projects[i].name || baseName(path);
            }
        }
        return baseName(path);
    }

    /** 未选 = 全局：按钮仅提示“选择项目”，不展示默认/全局信息（同聊天页 displayName） */
    function workspaceLabel() {
        if (!formState.workspace) return t('code.select_project');
        return projectNameOf(formState.workspace);
    }

    /** 历史档位值归一（与后端 ThinkingDepth.normalize 同口径）：'off' 是 'auto' 的旧名，不再有 minimal 档 */
    function normThinking(depth) {
        var d = String(depth == null ? '' : depth).toLowerCase();
        if (!d || d === 'off') return 'auto';
        if (d === 'minimal') return 'low';
        return d;
    }

    /* 展示用的生效模型：任务未显式选模（modelName 为空）时回落后端解析的默认模型；
     * 已保存模型被删除/禁用时同样回落——与运行时 getModelOrMain 的兜底保持一致，
     * 避免「界面高亮失效模型、实际执行已回落默认」的不一致。
     * 存储语义不变：保存时仍写原值（空串 = 跟随默认），换全局默认模型后存量任务照样跟随。 */
    function effectiveModel() {
        var m = formState.modelName;
        if (!m) return formState.defaultModel || '';
        if (formState.modelsLoaded && formState.models.length) {
            for (var i = 0; i < formState.models.length; i++) {
                if (formState.models[i].name === m) return m;
            }
            return formState.defaultModel || m;
        }
        return m;
    }

    // ===================== 列表视图 =====================

    /* 先备齐登记项目列表再渲染：任务卡的工作空间标签需要登记名（projectNameOf），
       否则首次打开时列表未就绪，标签会回退成目录名（重命名后与侧栏不一致）。
       列表与表单（弹层）分属两个容器，故此处不再需要「表单打开就放弃渲染」的守卫：
       迟到的列表响应只写列表容器，不会覆盖弹层里的草稿。 */
    function showList() {
        loadProjects(function () {
            api('list', null, function (res) {
                var items = (res && res.data) ? res.data : [];
                var html = '<div class="automation-header">';
                html += '<div class="automation-header-text">';
                html += '<div class="automation-title">' + escapeHtml(t('automation.title')) + '</div>';
                html += '<div class="automation-desc">' + escapeHtml(t('automation.desc')) + '</div>';
                html += '</div>';
                // 主操作按钮：图标 + 文案（原先只是 "+ 文字" 的小胶囊，视觉重量与页面主操作不匹配）
                html += '<button class="automation-add-btn" id="autoAddBtn" type="button">';
                html += '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';
                html += '<span>' + escapeHtml(t('settings.loop.new_task')) + '</span>';
                html += '</button>';
                html += '</div>';

                html += '<div class="automation-section">';
                html += '<div class="automation-section-head">';
                html += '<span class="automation-section-title">' + escapeHtml(t('automation.created_tasks')) + '</span>';
                if (items.length > 0) html += '<span class="automation-count">' + items.length + '</span>';
                html += '</div>';

                if (items.length === 0) {
                    html += '<div class="automation-empty">';
                    html += '<div class="automation-empty-icon" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg></div>';
                    html += '<div class="automation-empty-title">' + escapeHtml(t('settings.loop.empty')) + '</div>';
                    html += '<div class="automation-empty-hint">' + escapeHtml(t('automation.empty_hint')) + '</div>';
                    html += '</div>';
                } else {
                    html += '<div class="automation-task-list">';
                    for (var i = 0; i < items.length; i++) {
                        html += taskCardHtml(items[i]);
                    }
                    html += '</div>';
                }
                html += '</div>';

                // 模板区（点卡片 = 带预填值进新建表单）
                html += '<div class="automation-tpl-wrap">' + templatesHtml() + '</div>';

                // 显式写列表容器：弹层打开期间（formMode=true）$c() 已指向表单宿主，
                // 但列表仍要在弹层背后正常渲染，关掉弹层才不是白板。
                $('#' + CONTAINER).html(html);
            });
        });
    }

    function taskCardHtml(x) {
        var statusText = x.cancelled ? t('settings.loop.status_cancelled')
            : (!x.enabled ? t('settings.loop.status_disabled')
                : (x.running ? t('settings.loop.status_running') : t('settings.loop.status_ready')));
        var statusClass = x.cancelled ? 'cancelled' : (!x.enabled ? 'disabled' : (x.running ? 'running' : 'ready'));
        var scheduleText = scheduleSummary(x);
        var toggleIcon = x.enabled
            ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
            : '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';

        /* data-sid = 该任务的执行会话 id（内核在任务首次执行时生成；从未跑过则为空串）；
           data-root = 归属工作空间（跳执行会话时按它拉该工作区的历史消息）。
           点任务卡 / 点「查看执行对话」都进这个会话（见 openTaskSession）。 */
        var sessId = x.runtimeSessionId || '';
        var h = '<div class="auto-task-item' + (sessId ? ' has-session' : '') + '" data-id="'
            + escapeHtml(x.id) + '" data-sid="' + escapeHtml(sessId)
            + '" data-root="' + escapeHtml(toSelection(x.workspace)) + '">';
        h += '<div class="auto-task-row">';
        h += '<span class="auto-task-dot ' + statusClass + '"></span>';
        h += '<span class="auto-task-name">' + escapeHtml(x.name || ('#' + x.id)) + '</span>';
        h += '<span class="auto-task-schedule">' + escapeHtml(scheduleText) + '</span>';
        h += '<span class="auto-task-status ' + statusClass + '">' + escapeHtml(statusText) + '</span>';
        h += '<div class="auto-task-actions">';
        // 「查看执行对话」：进聊天页打开该任务的 runtime 会话（从未执行过 = 没有会话，不渲染）
        if (sessId) {
            h += '<button class="auto-task-btn auto-act" data-action="session" data-id="' + escapeHtml(x.id) + '" title="'
                + escapeHtml(t('settings.loop.view_session')) + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></button>';
        }
        if (!x.cancelled) {
            h += '<button class="auto-task-btn auto-act" data-action="toggle" data-id="' + escapeHtml(x.id) + '" title="'
                + escapeHtml(x.enabled ? t('settings.loop.disable') : t('settings.loop.enable')) + '">' + toggleIcon + '</button>';
            h += '<button class="auto-task-btn auto-act" data-action="trigger" data-id="' + escapeHtml(x.id) + '" title="'
                + escapeHtml(t('settings.loop.trigger')) + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg></button>';
            h += '<button class="auto-task-btn auto-act" data-action="edit" data-id="' + escapeHtml(x.id) + '" title="'
                + escapeHtml(t('settings.loop.edit')) + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg></button>';
        }
        h += '<button class="auto-task-btn auto-act danger" data-action="remove" data-id="' + escapeHtml(x.id) + '" title="'
            + escapeHtml(t('settings.loop.delete')) + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg></button>';
        h += '</div></div>';

        h += '<div class="auto-task-prompt">' + escapeHtml(x.prompt) + '</div>';

        var tags = [];
        if (x.workspace) tags.push('<span class="auto-task-tag">' + escapeHtml(projectNameOf(x.workspace)) + '</span>');
        if (x.modelName) tags.push('<span class="auto-task-tag">' + escapeHtml(x.modelName) + '</span>');
        if (x.thinkingDepth && normThinking(x.thinkingDepth) !== 'auto') tags.push('<span class="auto-task-tag">' + escapeHtml(x.thinkingDepth) + '</span>');
        if (x.contextLength) tags.push('<span class="auto-task-tag">' + escapeHtml(GourdModelSelector.contextLengthLabel(x.contextLength)) + '</span>');
        // 附件数：无专用 i18n key（不新增），直接用回形针 + 数字，与列表其它 tag 同款轻量形态
        if (x.attachmentPaths && x.attachmentPaths.length > 0) {
            tags.push('<span class="auto-task-tag">\ud83d\udcce' + x.attachmentPaths.length + '</span>');
        }
        if (x.accessMode) tags.push('<span class="auto-task-tag">' + escapeHtml(t(x.accessMode === 'full' ? 'settings.loop.access_full' : 'settings.loop.access_default')) + '</span>');
        if (x.goalCondition) tags.push('<span class="auto-task-tag">goal</span>');

        var info = '';
        if (x.lastExecutedAt) info += '<span class="auto-task-meta">' + escapeHtml(t('settings.loop.last_exec', [formatAgo(x.lastExecutedAt)])) + '</span>';
        if (x.currentIteration > 0) info += '<span class="auto-task-meta">' + escapeHtml(t('settings.loop.iteration', [x.currentIteration])) + '</span>';
        var tagsHtml = tags.length ? '<span class="auto-task-tags">' + tags.join('') + '</span>' : '';
        if (info || tagsHtml) h += '<div class="auto-task-info">' + info + tagsHtml + '</div>';

        if (x.lastResult) {
            var rs = x.lastResult.length > 80 ? x.lastResult.substring(0, 80) + '...' : x.lastResult;
            var rc = x.lastResult.indexOf('[GOAL_ACHIEVED]') >= 0 ? 'achieved' : (x.lastResult.indexOf('error') >= 0 ? 'error' : '');
            h += '<div class="auto-task-result ' + rc + '">' + escapeHtml(rs) + '</div>';
        }
        h += '</div>';
        return h;
    }

    // ===================== 表单视图（弹层） =====================

    /** 清掉 laydate 挂在 body 上的时间面板。
     *  laydate 的面板不在表单 DOM 里，而是 append 到 document.body（见 layui.laydate 源码），
     *  所以关弹层/重建表单都不会带走它。弹层新增的关闭出口（Esc / 点遮罩 / ×）一旦在面板
     *  展开时触发，面板就会变成孤儿浮在任务列表上（实测 z-index 99999999，挡住列表）。
     *  全站只有本页用 laydate（grep 确认），故直接按类名清不会误伤其它视图。 */
    function cleanupLaydate() {
        var panels = document.querySelectorAll('.layui-laydate, .layui-laydate-shade');
        for (var i = 0; i < panels.length; i++) {
            if (panels[i].parentNode) panels[i].parentNode.removeChild(panels[i]);
        }
    }

    /** 打开弹层外壳（只切显隐，内容由 showForm 填）。
     *  背景列表无需锁滚动：弹层是 #automationView 的直接子节点、不在 .automation-scroll 里，
     *  滚轮事件不会穿透到列表（滚动链上只有 overflow:hidden 的容器与 body）。 */
    function openModalShell() {
        // 记住开弹层前的焦点，关闭时归还（否则键盘用户关完弹层焦点掉到 body，Tab 从头开始）。
        // 仅在弹层未开时记录：已开着又重绘表单时，activeElement 是弹层内的节点，
        // 记下来会让关闭后的归还目标指向即将被 empty() 移除的元素（等于不还）。
        if (!$modal().hasClass('show')) modalReturnFocus = document.activeElement;
        $modal().addClass('show');
        var body = document.getElementById('autoFormBody');
        if (body) body.scrollTop = 0;
    }

    /* 二级面板清单缓存（表单级：随弹层关闭作废，下一次展开面板重新拉）。
       刻意声明在 closeModal 之前：closeModal 里会清它们，声明在后会踩 TDZ。 */
    var autoConnServers = null;
    var autoConnClis = [];
    var autoSkills = null;
    /* 【codereview 2026-12-17 · P1】清单的**在途请求**也必须随表单作废。
       旧实现只清缓存、不动作废在途回调，于是：任务 A 展开连接器面板 → 关弹层 → 打开任务 B
       → A 的迟到响应把 autoConnServers 写成旧值并重画 B 的面板；期间用户在设置里启停了
       连接器的话，B 画出的就是过期选项，勾选后内核会落盘一个已不存在的连接器名。
       generation 每次重置都递增：只有与发起时一致的回调允许写。
       两个 loading 标志是 in-flight 去重：连点两下触发器会并发两次请求，响应顺序不定 ——
       「成功先到、失败后到」会把真列表覆盖成空列表（用户以为连接器/技能被卸载了）。
       与聊天页 app-connector-picker.js 的 listLoadInFlight 同一意图。 */
    var autoListGeneration = 0;
    var autoConnLoading = false;
    var autoSkillLoading = false;

    function resetAutoListCache() {
        autoListGeneration++;
        autoConnLoading = false;
        autoSkillLoading = false;
        autoConnServers = null;
        autoConnClis = [];
        autoSkills = null;
    }

    /** 关闭弹层并复位表单态。
     *  取消 / 右上角关闭 / Esc / 点遮罩 / 保存成功后统一走这里，避免各出口状态不一致。 */
    function closeModal() {
        formGeneration++;
        if (!$modal().hasClass('show')) return;
        formMode = false;
        editId = null;
        if (autoSelector) { autoSelector.destroy(); autoSelector = null; }
        closeAutoPanels();
        cleanupLaydate();           // 时间面板挂在 body 上，不随表单 DOM 一起走
        autoAttachVersion++;          // 作废在途的 FileReader 回调
        autoAttachments.length = 0;
        // 二级面板清单缓存与在途请求随表单一起作废：下一个任务打开面板时重新拉。
        resetAutoListCache();
        $modal().removeClass('show');
        /* 表单节点即将被 empty() 销毁：先把 ResizeObserver 从托盘上摘掉。
           不摘的话 ResizeObserver 会一直强引用这批已脱离文档的节点（内存泄漏），
           且「弹层关着却仍在跑回调」是典型的空转。 */
        if (trayResizeObserver && trayResizeObserved) {
            trayResizeObserver.unobserve(trayResizeObserved);
            trayResizeObserved = null;
        }
        // 清空内容：迟到的 api('get') / 列表响应不得再写进已关闭的弹层
        $('#autoFormBody').empty();
        $('#autoFormFoot').empty();
        // 焦点归还原处（弹层内被聚焦的元素已被 empty() 移除，不还就会掉到 body）。
        // 仅在本视图仍在展示时归还：切走视图（closeAutomation）时焦点已无意义，
        // 而且那时的归还目标是列表里的按钮，交还反而会打扰新视图的焦点。
        var back = modalReturnFocus;
        modalReturnFocus = null;
        if (back && back.focus && document.body.contains(back) && $('#automationView').hasClass('active')) {
            try { back.focus(); } catch (e) { /* 元素已不可聚焦则忽略 */ }
        }
    }

    function isCurrentForm(generation, taskId) {
        return formMode && formGeneration === generation && editId === taskId;
    }

    /** @param tplKey 可选：模板 key，仅新建（editId 为空）时生效 */
    function showForm(tplKey) {
        /* 【codereview 2026-12-17 · P3】公共骨架可用性必须在**开弹层之前**判。
           旧位置在 openModalShell() 之后：弹层已经 .show、formGeneration 已递增，
           才 `return` —— 于是 $c().html(html) 与页脚渲染都没跑到，用户看到的是一个
           只有标题、连「取消」都没有的空白弹层，只能靠 Esc / 点遮罩退出。
           脚本装载顺序被破坏时这正是用户会撞上的画面，故提前到入口拦截。 */
        if (!window.GourdComposerDom) {
            console.error('[automation] GourdComposerDom 不可用（app-composer-dom.js 未装载），拒绝打开空表单');
            return;
        }
        var generation = ++formGeneration;
        // 清单缓存与在途请求随表单一起作废（不关弹层直接换任务时也必须作废）。
        resetAutoListCache();
        var taskId = editId;
        formMode = true;
        // 仅新建时重置：编辑态下真实值要等 api('get') 异步回来，
        // 若先清空会让首屏闪现“不推送 / 分钟”等错值
        if (!editId) {
            formState.workspace = '';
            formState.modelName = '';
            formState.thinking = 'auto';
            formState.contextLength = '';
            formState.accessMode = '';
            formState.intervalUnit = 'm';
            // 连接器 / 电脑控制：新建一律回到「一个连接器都不给」+ 电脑控制关
            // （连接器默认必须干净起步，与聊天页「默认不启用」同口径；电脑控制默认必须安全）。
            formState.mcpServers = [];
            formState.computerUse = false;
        }
        /* 连接器选集在**编辑态也先清空**：真实值要等 `api('get') → fillForm` 异步回填，
           此刻留着的是**上一个任务**的选集 —— 工具条摘要会闪一下别人的连接器图标，
           比空更糟（新建态已在上面清空，这里只补编辑态）。 */
        formState.mcpServers = [];
        // 附件一律先清空（不分新建/编辑）：它是本页局部态，不进 formState。
        // 编辑态看似应「等 api('get') 回来再填」，但残留的是【上一个任务】的 chips，
        // 闪一下错附件比闪一下空附件条糟糕得多；空行本身就是正确的加载态，
        // 真值由 fillForm → restoreAutoAttachments(x) 按服务端响应重建。
        // 版本号递增：让上一份附件的 FileReader 回调作废，不得写进新表单。
        autoAttachVersion++;
        autoAttachments.length = 0;

        var days = [];
        for (var i = 1; i <= 7; i++) days.push(t('settings.loop.weekday_' + i));
        var wHtml = '';
        for (var d = 0; d < 7; d++) {
            wHtml += '<button type="button" class="scheduled-weekday-btn active" data-day="' + (d + 1) + '">' + escapeHtml(days[d]) + '</button>';
        }

        // 弹层先显示再写内容：laydate / autoGrowPrompt 等都要量真实尺寸，
        // display:none 下量到的全是 0（会算出 0 高度）。
        openModalShell();

        var html = '';

        // 任务标题（整行）
        html += '<div class="auto-form-group"><label>' + escapeHtml(t('settings.loop.task_name')) + ' <span class="auto-required">*</span></label>';
        html += '<input type="text" id="autoName" class="auto-input" placeholder="' + escapeHtml(t('settings.loop.task_name_placeholder')) + '"/></div>';

        // 调度
        html += '<div class="auto-form-group"><label>' + escapeHtml(t('settings.loop.exec_time')) + ' <span class="auto-required">*</span></label>';
        html += '<div class="scheduled-schedule-tabs">';
        html += '<button type="button" class="scheduled-schedule-tab active" data-sched="daily">' + escapeHtml(t('settings.loop.daily')) + '</button>';
        html += '<button type="button" class="scheduled-schedule-tab" data-sched="interval">' + escapeHtml(t('settings.loop.interval')) + '</button>';
        html += '<button type="button" class="scheduled-schedule-tab" data-sched="cron">' + escapeHtml(t('settings.loop.loop_cron')) + '</button>';
        html += '</div>';

        html += '<div id="autoSchedDaily" class="auto-sched-pane">';
        html += '<input type="text" id="autoDailyTime" class="auto-input auto-input-sm" value="09:00" placeholder="' + escapeHtml(t('settings.loop.daily_time_placeholder')) + '"/>';
        html += '<div class="scheduled-weekdays" id="autoWeekdays">' + wHtml + '</div>';
        html += '</div>';

        html += '<div id="autoSchedInterval" class="auto-sched-pane" style="display:none">';
        html += '<div class="auto-interval-row">';
        html += '<span>' + escapeHtml(t('settings.loop.every')) + '</span>';
        html += '<input type="number" id="autoInterval" class="auto-input auto-input-xs" value="5" min="1" max="1440"/>';
        html += '<div class="layui-form auto-select-wrap auto-select-wrap-xs" lay-filter="' + SELECT_FILTER + 'Unit">';
        html += '<select id="autoIntervalUnit" lay-filter="autoIntervalUnit">';
        html += '<option value="m">' + escapeHtml(t('settings.loop.minute')) + '</option>';
        html += '<option value="h">' + escapeHtml(t('settings.loop.hour')) + '</option>';
        html += '</select></div>';
        html += '</div>';
        html += '<div class="scheduled-weekdays" id="autoIntervalWeekdays">' + wHtml + '</div>';
        html += '</div>';

        html += '<div id="autoSchedCron" class="auto-sched-pane" style="display:none">';
        html += '<input type="text" id="autoCron" class="auto-input" placeholder="0 */5 * * * ?"/>';
        html += '<div class="auto-form-hint">' + escapeHtml(t('settings.loop.cron_utc_hint')) + '</div>';
        html += '</div>';
        html += '</div>';

        // ===== 指令区（与欢迎页 / 对话页同一份公共骨架，见下方注释） =====
        /* 【2026-12-17 用户拍板「整个对话框抽成公共的，三处共用一个组件」】
           骨架由 GourdComposerDom（app-composer-dom.js）统一产出 —— 与欢迎页 / 对话页
           同一份实现、同一套类名与结构。此前本页用字符串另拼一份（约 119 行），
           两份骨架必然漂移：连接器面板多了状态说明行与「全部可用」按钮、托盘少图标、
           类名换了一套（.auto-ws-*）…… 于是「连接器展示和外面对话的不一样」。
           现在本页只持有**任务级状态**（工作空间 / 权限 / 电脑控制 / 连接器选集），
           骨架与渲染全部走公共层；事件仍委托在 #automationView（见文件头原则 1）。
           公共层缺席时宁可报错也不自拼一份 —— 那正是漂移的源头。
           ⚠ 可用性判定已在 showForm 入口（openModalShell 之前）完成：这里若再 return，
             弹层已开着而表单没写，用户会看到一个连「取消」都没有的空白弹层。 */
        html += '<div class="auto-form-group"><label>' + escapeHtml(t('automation.instruction')) + ' <span class="auto-required">*</span></label>';
        html += window.GourdComposerDom.html(window.GourdComposerDom.CONFIGS.auto);
        html += '</div>';   // form-group

        $c().html(html);

        // 操作区（弹层页脚，不随表单内容滚动）
        var foot = '';
        foot += '<button class="auto-btn-ghost" id="autoCancelBtn" type="button">' + escapeHtml(t('common.cancel')) + '</button>';
        /* 保存失败说明条（2026-12-17 用户报障「定时任务保存不了」P0）。
           放在取消与操作按钮之间、页脚内常驻：校验失败 / 内核拒绝 / 网络错误都在这里
           说清楚，页脚不随表单滚动所以不会被滚出视野。默认隐藏（无 .show）。
           刻意不用 toast —— 全端已禁（app-base.js showToast 只写控制台），那正是
           「点了保存毫无反应」的直接原因。 */
        foot += '<div class="auto-form-error" id="autoFormError" role="alert" aria-live="polite"></div>';
        foot += '<div class="auto-form-actions">';
        foot += '<button class="auto-btn-secondary" id="autoTriggerBtn" type="button" style="display:' + (editId ? 'inline-flex' : 'none') + '">'
            + escapeHtml(t('settings.loop.test_run')) + '</button>';
        foot += '<button class="auto-btn-primary" id="autoSaveBtn" type="button">' + escapeHtml(t('settings.loop.save')) + '</button>';
        foot += '</div>';
        $('#autoFormFoot').html(foot);

        // 弹层标题（新建 / 编辑）
        $('#autoModalTitle').text(editId ? t('settings.loop.edit_task') : t('settings.loop.new_task'));
        $('#autoModalSub').text(t('automation.desc'));

        // 时间选择器（laydate 只对存在的元素渲染；DOM 每次重建，无残留实例问题）
        if (typeof layui !== 'undefined' && layui.laydate) {
            layui.laydate.render({ elem: '#autoDailyTime', type: 'time', format: 'HH:mm', theme: (getComputedStyle(document.body).getPropertyValue('--accent') || '#18181b').trim() });
        }

        renderSelects();
        renderWorkspaceUI();
        setupAutoSelector();
        bindAccessEvents();
        renderAccessUI();
        renderAutoAttachments();
        bindComposerEvents();
        /* 连接器 / 电脑控制 / 技能的初始渲染（2026-12-17）。
           清单在**打开表单时就拉一次**（与聊天页 picker 的 init 同口径）：工具条上的
           「已选连接器摘要」要用清单里的图标元信息画出来，等用户展开面板才拉的话，
           摘要会一直停在字母底（用户报障「选了连接器，对话框下没显示对应连接器图标」）。 */
        renderAutoConnectorLabel();
        renderAutoConnectorSummary();
        loadAutoConnectors();
        renderComputerUI();
        /* sticky 底座的工具条要按托盘实测高度定位（托盘高度随窗口宽度换行而变）。
           弹层此刻已 .show，量得到真实高度；异步的 loadProjects 回来还会再量一次。
           observeTrayResize 接管后续的一切尺寸变化（窗口 / 文字 / 语言 / 字体）。 */
        syncTrayHeightVar();
        observeTrayResize();
        loadProjects(function () { renderWorkspaceUI(); });
        loadModels(function () { refreshAutoSelector(); });

        // 模板预填（仅新建；editId 存在时由 fillForm 接管，不得被模板覆盖）
        if (!editId && tplKey) applyTemplate(tplKey);

        // 新建：光标直接落到「任务名称」，省一次点击（编辑态不抢焦点，避免打断浏览既有配置）
        if (!editId) {
            setTimeout(function () {
                if (!isCurrentForm(generation, taskId)) return;
                var nameEl = document.getElementById('autoName');
                if (nameEl && $('#autoModalOverlay').hasClass('show')) nameEl.focus();
            }, 60);
        }

        if (editId) {
            var $saveBtn = $('#autoSaveBtn');
            $saveBtn.prop('disabled', true).text(t('settings.loop.loading'));
            api('get', { taskId: taskId }, function (r) {
                if (!isCurrentForm(generation, taskId)) return;
                if (r && r.code === 200 && r.data) {
                    fillForm(r.data);
                    $saveBtn.prop('disabled', false).text(t('settings.loop.save'));
                } else {
                    // 任务已被删除 / 请求失败：关掉弹层退回列表，避免用户在空白表单上误建或误更新
                    toast((r && r.description) || t('settings.loop.operation_failed'), 'error');
                    closeModal();
                    showList();
                }
            });
        }
    }

    // ===================== 工具条渲染 =====================

    /**
     * 指令框自适应高度（resize:none 后的替代方案）。
     * 先置 auto 才能拿到真实 scrollHeight（否则只会单向变高、删文本不回缩）；
     * 上限与 CSS max-height 保持一致（320px），超出后交给内部滚动。
     */
    function autoGrowPrompt() {
        var el = document.getElementById('autoPrompt');
        if (!el) return;
        el.style.height = 'auto';
        var h = Math.min(el.scrollHeight, 320);
        el.style.height = h + 'px';
        el.style.overflowY = el.scrollHeight > 320 ? 'auto' : 'hidden';
    }

    // ===================== 指令区附件（与首页 composer 同构） =====================

    /* 本页局部附件数组（不复用首页的 pendingFiles：那是会话草稿态，
       被 app-base/app-ui/app-streaming 的发送链路共享，混用会把任务附件误发到当前会话）。
       元素形态：
         新选：{ name, size, type:'image'|'file', file:File, dataUrl?:string }
         回填（已保存的旧附件，无本地字节）：{ name, size, type, keptPath:string }
       keptPath 存在 = 旧附件，保存时走 attachmentKeepPaths 而非重新上传。 */
    var autoAttachments = [];
    var AUTO_MAX_ATTACHMENTS = 8;
    // 图片 FileReader 回调的版本号：清空/重建表单后递增，让过期回调作废
    var autoAttachVersion = 0;

    function autoAttachIconSvg() {
        // fileIconSvg 是 app-base.js 的全局（线性图标，📎 emoji 在深色主题下渲染为黑框）；
        // typeof 守卫：契约测试的 vm 沙箱不注入该全局
        if (typeof fileIconSvg === 'function') return fileIconSvg(18);
        return '';
    }

    function autoAttachSize(bytes) {
        if (!bytes) return '';
        if (typeof formatFileSize === 'function') return formatFileSize(bytes);
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / 1048576).toFixed(1) + ' MB';
    }

    /** 渲染附件 chips（类名与 DOM 结构与首页 renderAttachmentsWrap 一致，样式直接复用全局规则）。
     *  用 html() 整体重建而非逐个 append：表单 DOM 每次重建，残留节点无处可去；
     *  且删除按钮走视图级委托（data-idx），不需要逐元素绑事件。 */
    function renderAutoAttachments() {
        var $wrap = $('#autoAttachmentsWrap');
        if (!$wrap.length) return;
        if (autoAttachments.length === 0) {
            $wrap.removeClass('has-items').html('');
            return;
        }
        var html = '';
        for (var i = 0; i < autoAttachments.length; i++) {
            var item = autoAttachments[i];
            var label = escapeHtml(item.name);
            var sizeStr = autoAttachSize(item.size);
            var title = escapeHtml(sizeStr ? (item.name + ' · ' + sizeStr) : item.name);
            html += '<div class="attachment-item">';
            if (item.type === 'image' && item.dataUrl) {
                html += '<img src="' + item.dataUrl + '" title="' + title + '"/>';
            } else {
                // 非图片（以及尚未存缩略图的旧图片附件）一律走方形文件瓦片
                html += '<div class="attachment-item-file" title="' + title + '">'
                    + '<span class="file-icon">' + autoAttachIconSvg() + '</span>'
                    + '<span class="file-name">' + label + '</span>'
                    + '</div>';
            }
            html += '<button type="button" class="attachment-item-remove" data-idx="' + i + '">&times;</button>';
            html += '</div>';
        }
        $wrap.addClass('has-items').html(html);
    }

    /** 受理一批文件（kind = 'image' | 'file'）。
     *  名额用本地计数器累加，不能只看 autoAttachments.length：图片分支的 push 在
     *  FileReader.onload 里，循环同步执行期间 length 纹丝不动（与首页 processSelectedFiles 同一类缺陷）。 */
    function acceptAutoAttachments(fileList, kind) {
        if (!fileList || !fileList.length) return;
        var room = AUTO_MAX_ATTACHMENTS - autoAttachments.length;
        if (room <= 0) {
            toast(t('ui.attachment_limit', [AUTO_MAX_ATTACHMENTS]), 'error');
            return;
        }
        var taken = 0;
        var version = autoAttachVersion;
        for (var i = 0; i < fileList.length; i++) {
            if (taken >= room) {
                toast(t('ui.attachment_partial_limit', [AUTO_MAX_ATTACHMENTS]), 'error');
                break;
            }
            var file = fileList[i];
            if (!file) continue;
            taken++;
            // 类型以受理入口为准（与首页一致：「附加文件」选中的图片仍作 file 上传，但展示缩略图）
            var isImageKind = (kind === 'image');
            var hasImageBytes = String(file.type || '').indexOf('image/') === 0;
            if (isImageKind || hasImageBytes) {
                var entry = { name: file.name, size: file.size, type: 'image', file: file, dataUrl: '' };
                autoAttachments.push(entry);
                if (typeof FileReader === 'function') {
                    (function (ent) {
                        var reader = new FileReader();
                        reader.onload = function (evt) {
                            if (autoAttachVersion !== version) return; // 过期回调，丢弃
                            ent.dataUrl = evt.target.result;
                            renderAutoAttachments();
                        };
                        reader.readAsDataURL(ent.file);
                    })(entry);
                }
            } else {
                autoAttachments.push({ name: file.name, size: file.size, type: 'file', file: file });
            }
        }
        renderAutoAttachments();
    }

    function removeAutoAttachment(idx) {
        if (isNaN(idx) || idx < 0 || idx >= autoAttachments.length) return;
        autoAttachments.splice(idx, 1);
        renderAutoAttachments();
    }

    /** 编辑回填：后端只给路径/类型/大小，没有本地字节，因此渲染为无缩略图的文件瓦片 */
    function restoreAutoAttachments(x) {
        autoAttachVersion++;
        autoAttachments.length = 0;
        var paths = x.attachmentPaths || [];
        var types = x.attachmentTypes || [];
        var sizes = x.attachmentSizes || [];
        for (var i = 0; i < paths.length; i++) {
            var p = paths[i];
            if (!p) continue;
            autoAttachments.push({
                name: baseName(p),
                size: (typeof sizes[i] === 'number') ? sizes[i] : 0,
                // 旧图片附件也按 file 渲染（无 dataUrl 可预览），但类型仍如实上报，
                // 保存时 attachmentKeepPaths 不携带类型，故类型仅供展示/提交新附件使用
                type: (types[i] === 'image') ? 'image' : 'file',
                keptPath: p
            });
        }
        renderAutoAttachments();
    }

    /** layui select 渲染 + 回写 formState。
     * layui 会隐藏原生 <select>（.layui-form select{display:none}）并另建面板，
     * 故值以 formState 为准；事件回调只能绑一次（DOM 每次重建，重复 bind 会叠加）。
     */
    function renderSelects() {
        if (typeof layui === 'undefined' || !layui.form) return;
        $('#autoIntervalUnit').val(formState.intervalUnit || 'm');
        layui.form.render('select');
        if (!layuiFormBound) {
            layuiFormBound = true;
            layui.form.on('select(autoIntervalUnit)', function (data) {
                formState.intervalUnit = data.value || 'm';
            });
        }
    }

    function renderWorkspaceUI() {
        var $sel = $('#autoWsSelector');
        if (!$sel.length) return;
        // 未选时 title 置空（不展示默认工作区路径），与聊天页 renderSelectors 一致
        $('#autoWsName').text(workspaceLabel());
        // 已选时才开启 hover 清除按钮（CSS 门控）
        $sel.toggleClass('ws-has-selection', !!formState.workspace);

        // 全局（默认工作区）不是可选项：不选即全局，列表不再展示该项
        var defKey = trimTrail(defaultWorkspacePath()).toLowerCase();
        var html = '';
        for (var i = 0; i < formState.projects.length; i++) {
            var p = formState.projects[i];
            if (!p || !p.path) continue;
            if (defKey && trimTrail(p.path).toLowerCase() === defKey) continue;
            html += '<div class="auto-ws-item' + (p.path === formState.workspace ? ' active' : '') + '" data-path="' + escapeHtml(p.path) + '">';
            html += '<div class="auto-ws-item-name">' + escapeHtml(p.name || baseName(p.path)) + '</div>';
            html += '<div class="auto-ws-item-path">' + escapeHtml(p.path) + '</div>';
            html += '</div>';
        }
        // 项目全被过滤（仅有默认工作区）或尚未加载时，避免弹出空白面板
        if (!html) {
            html = '<div class="auto-ws-empty">' + escapeHtml(t('code.no_projects')) + '</div>';
        }
        /* 【2026-12-17 用户报障「工作空间怎么无法选择文件夹，只能选择已有项目」】
           列表底部常驻「打开文件夹」入口，与聊天页工作空间下拉同一个动作、同一个文案键。
           之前这里只有已登记项目 —— 想给任务挂一个没登记过的目录完全无路可走。
           登记链路复用 app-workspace.js 暴露的 window.pickAndRegisterLocalWorkspace
           （选目录 → /web/chat/projects/add → 校 code → 广播），本页绝不另抄一份内联 ajax。 */
        html += '<button type="button" class="auto-ws-add-btn" id="autoWsAddBtn">'
            + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>'
            + '<span>' + escapeHtml(t('code.open_folder')) + '</span>'
            + '</button>';
        $('#autoWsDropdown').html(html);
        /* 工作空间名称长短会改托盘高度（托盘在窄窗口会换行），工具条的 sticky bottom 跟着走。 */
        syncTrayHeightVar();
    }

    /** 打开文件夹（任务级）：复用聊天页的登记链路，登记成功后把它选为本任务的工作空间。
     *
     *  ⚠ 登记只写「项目登记表」，**不动聊天页当前工作空间**（pickAndRegisterLocalWorkspace
     *  的 autoSelect 恒为 false）—— 用户只是配一个定时任务，不该被切走聊天环境。
     *  失败（目录不存在 / 请求失败 / 公共入口缺席）一律收起下拉、保持原选择不变；
     *  全端已禁 toast，故不在此处弹任何提示条。 */
    function addWorkspaceFromFolder() {
        if (typeof window.pickAndRegisterLocalWorkspace !== 'function') {
            console.error('[automation] pickAndRegisterLocalWorkspace 不可用（app-workspace.js 未装载）');
            return;
        }
        $('#autoWsSelector').removeClass('open');
        window.pickAndRegisterLocalWorkspace(function (picked) {
            if (!picked) return;
            formState.workspace = toSelection(picked);
            // 登记表已变：作废缓存重拉，让新目录立刻出现在下拉里（并带上登记名）
            formState.projectsLoaded = false;
            loadProjects(function () { renderWorkspaceUI(); });
        });
    }

    /** 模板预填：写入名称/指令 + 本地时刻/星期（模板是**本地**语义，cron 由 buildCron 统一换算） */
    function applyTemplate(key) {
        var tp = templateByKey(key);
        if (!tp) return;
        var base = 'automation.tpl.' + tp.key + '.';
        $('#autoName').val(t(base + 'name'));
        $('#autoPrompt').val(t(base + 'prompt'));
        autoGrowPrompt();
        var S = scheduledSched();
        switchSchedTab('daily');
        $('#autoDailyTime').val(tp.hm);
        var jsDays = (tp.days || []).map(function (d) { return S.uiDayToJs(d); });
        applyJsDays('#autoWeekdays', jsDays);
    }

    // ===================== 模型选择器（公共组件驱动） =====================

    var autoSelector = null;

    /** 创建/重建选择器实例（表单骨架重建后调用）。先销毁旧实例：document 级收起监听必须显式解绑，
     * 否则每次进表单都会泄漏一份；同时避免旧实例指向已脱离文档的旧骨架。 */
    function setupAutoSelector() {
        if (autoSelector) { autoSelector.destroy(); autoSelector = null; }
        if (!$('#autoModelSelector').length) return;
        autoSelector = GourdModelSelector.create({
            root: '#autoModelSelector',
            models: function () { return formState.models; },
            currentModel: effectiveModel,
            onSelect: applyModelSelection,
            // 开模型下拉时收起本页其余浮层（浮层互斥；组件已在按钮点击上 stopPropagation，
            // 页面级委托收不到该事件，只能靠这个回调）
            onOpen: function () {
                closeAutoPanels('model');
                // 组件在 onOpen 之后才加 .open，此刻面板还是 display:none（量不到高度），
                // 故推到下一个宏任务再量；同理不能靠 $view 委托（组件在根节点 stopPropagation）。
                setTimeout(function () { keepPanelInView($('#autoModelSelector .model-dropdown')); }, 0);
            },
            thinking: {
                value: function () { return formState.thinking; },
                onChange: function (v) { formState.thinking = v; }
            },
            context: {
                value: function () { return formState.contextLength; },
                onChange: function (v) { formState.contextLength = v; }
            }
        });
        autoSelector.update();
    }

    function refreshAutoSelector() {
        if (autoSelector) autoSelector.update();
    }

    // ===================== 权限档位选择器（与前台 access-selector 同构） =====================

    /** 任务级权限档位渲染：'' = 跟随会话；default / full 见后端 AccessMode。
     *  下拉每次全量重建；选 full 需风险确认（与聊天页 openFullConfirm 同范式，此处简化为 layConfirm）。
     *  optionHtml 结构抄 app-access-mode.js（含 access-option-check svg）；
     *  「跟随会话」无 desc 行时不渲染 desc span（避免空行）。 */
    function accessOptionHtml(mode) {
        var nameKey = mode === 'full' ? 'settings.loop.access_full'
            : (mode === 'default' ? 'settings.loop.access_default' : 'settings.loop.access_mode_default');
        // desc 仅 default/full 两档有（复用 app.access_default_desc / app.access_full_desc）；跟随会话无 desc
        var descKey = mode === 'full' ? 'app.access_full_desc'
            : (mode === 'default' ? 'app.access_default_desc' : '');
        var active = formState.accessMode === mode;
        var h = '<button type="button" class="access-option' + (active ? ' active' : '')
            + (mode === 'full' ? ' is-full' : '') + '" data-mode="' + mode + '"'
            + (active ? ' aria-current="true"' : '') + '>'
            + '<div class="access-option-body">'
            + '<span class="access-option-name">' + escapeHtml(t(nameKey)) + '</span>';
        if (descKey) {
            h += '<span class="access-option-desc">' + escapeHtml(t(descKey)) + '</span>';
        }
        h += '</div>'
            + '<svg class="access-option-check" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>'
            + '</button>';
        return h;
    }

    function renderAccessUI() {
        var $sel = $('#autoAccessSelector');
        if (!$sel.length) return;
        var isFull = formState.accessMode === 'full';
        var hasChoice = !!formState.accessMode;
        var labelKey = !hasChoice ? 'settings.loop.access_mode_default'
            : (isFull ? 'settings.loop.access_full' : 'settings.loop.access_default');
        $sel.toggleClass('is-full', isFull);
        $('#autoAccessLabel').attr('data-i18n', labelKey).text(t(labelKey));
        $('#autoAccessDropdown').html(
            accessOptionHtml('') + accessOptionHtml('default') + accessOptionHtml('full'));
    }

    /** 把弹层滚动容器顶到位，保证刚打开的浮层不被 .auto-modal-body（overflow-y:auto）裁掉。
     *
     *  表单搬进弹层后新增的约束：内页时代表单在 .automation-scroll 里，浮层可以溢出到
     *  页面空白处；弹层的 body 是独立滚动容器，浮层（模型/工作空间/权限/+菜单/命令补全
     *  全部是 bottom:100% 向上弹）一旦超出 body 上边界就被裁掉，实测 900×600 窗口下最多裁 58px
     *  （首屏 1280×860 不受影响）。
     *
     *  做法：先按浮层的自然高度量出溢出量，再把滚动条上推同等像素。必须在「已加 open 类、
     *  面板已 display:block」之后调用（display:none 量不到高度）。
     *
     *  【2026-12-18】两个前提被 sticky 底座改写了，别照着旧注释理解：
     *   ① 浮层溢出的是**滚动内容区**，不是滚动容器的 padding box —— sticky 底座钉在容器底，
     *      浮层向上弹时底边仍然落在底座上方，不会被底座盖住（本函数量到的 over 依旧有效）。
     *   ② 只有「触发按钮本身在可视区外」时本函数才无能为力（点不到按钮 → 面板根本打不开）。
     *      那正是权限控制 / + 号「无法展开」的旧根因，已由 sticky 底座根治（见 syncTrayHeightVar）。
     *   ③ **滚动自救对 sticky 触发器无效**：触发按钮被钉住后，滚动 body 不再移动它，
     *      于是 `scrollTop -= over` 什么都救不了 —— 实测 900×600 下模型下拉顶部被裁 44px
     *      （HEAD 是 26px：HEAD 靠滚动能救回一部分，sticky 后一像素都救不回）。
     *      故裁剪量改为**由面板自己让位**：把 `max-height` 压到「触发器上方到 body 上边界的
     *      可用高度」，面板整体落回可视区，底部由面板内部滚动兜底（模型下拉自带 overflow-y:auto）。
     *      实测 900×600：裁剪 44px → -4px（完全落回可视区），面板高度 340px → 292px
     *      （内部列表可视高度 288px → 240px，仍有 40 项可滚），模型搜索框与首项均可点。
     *      1280×720 / 1280×860 本来就不裁（-61 / -185），max-height 不动。
     *  @param $panel 浮层面板（不含触发按钮） */
    function keepPanelInView($panel) {
        var body = document.getElementById('autoFormBody');
        if (!body || !$panel || !$panel.length) return;
        var br = body.getBoundingClientRect();
        var pr = $panel[0].getBoundingClientRect();
        if (!pr.height) return;                       // 面板没展开，量不到
        var over = Math.round(br.top - pr.top);        // >0 = 顶部被裁
        if (over <= 0) {
            /* 上一轮可能压过 max-height；这次不裁就恢复自然高度（否则会残留上次的小高度）。 */
            if ($panel[0].style.maxHeight) $panel[0].style.maxHeight = '';
            return;
        }
        /* 先试老办法：把滚动条上推同等像素。触发器不是 sticky 时这能把面板整体带进可视区，
           且不牺牲面板高度（长列表更舒服）。 */
        var before = body.scrollTop;
        body.scrollTop = Math.max(0, before - (over + 8));
        var moved = before - body.scrollTop;
        if (moved >= over) {
            if ($panel[0].style.maxHeight) $panel[0].style.maxHeight = '';
            return;                                    // 滚动救回来了，面板保持自然高度
        }
        /* 滚动救不回来（sticky 触发器 / 已到顶）：改由面板让出被裁的那一段。
           剩余溢出 = 原本被裁量 - 滚动已救回量；把高度压掉这么多，面板顶边正好回到 body 上边界。 */
        var rest = over - moved;
        if (!canShrink($panel[0])) {
            /* 面板自己不会滚（权限下拉 / + 菜单都是纯列表、无 overflow）：压高度等于把选项
               直接裁掉且用户无从自救 —— 宁可保持原样（顶部裁掉一点），也不制造「选项消失」。
               实测这两个面板在可达尺寸下从不被裁（矩阵 36/36 各项可点），这里是纯防御。 */
            return;
        }
        var natural = pr.height;
        $panel[0].style.maxHeight = Math.max(120, Math.round(natural - rest - 4)) + 'px';
        /* max-height 只压外框：模型下拉是 flex column，内部 `.model-dropdown-list` 自带
           overflow-y:auto + min-height:0，压缩后由列表自己滚，搜索框与首项始终可见可点。 */
    }

    /** 面板能否靠「压高度」让出顶部空间：自己或某个后代必须能内部滚动。
     *  否则压高度 = 把内容裁掉且无滚动条自救（权限下拉 / + 菜单即属此类）。 */
    function canShrink(panel) {
        if (!panel || !panel.querySelectorAll) return false;
        var nodes = [panel].concat([].slice.call(panel.querySelectorAll('*')));
        for (var i = 0; i < nodes.length; i++) {
            var oy = getComputedStyle(nodes[i]).overflowY;
            if (oy === 'auto' || oy === 'scroll') return true;
        }
        return false;
    }

    /** 把托盘实测高度写进 `--auto-tray-h`，供工具条的 `bottom: var(--auto-tray-h)` 定位。
     *
     *  【为什么需要】2026-12-18 修「任务页权限控制无法展开」时把底座两件套（工具条 + 托盘）
     *  都钉在弹层 body 底部（automation.css）。工具条的 `bottom` 必须等于**托盘实际高度**，
     *  而托盘在窄窗口会换行变高（`flex-wrap: wrap`）—— CSS 里写死像素必然重叠。
     *
     *  【怎么保持同步】两种机制并存，缺一不可：
     *   ① ResizeObserver（observeTrayResize）：托盘自身尺寸一变就重测，覆盖窗口 resize、
     *      文字改写、i18n 切语言、字体加载完成等**所有**来源 —— 不必逐个猜触发点。
     *   ② 显式调用（showForm / renderWorkspaceUI / 语言切换）：ResizeObserver 只在
     *      **尺寸变化**时回调，首次渲染、以及「改了文字但高度恰好没变」都不会触发；
     *      且它是异步的（下一帧），首帧需要 CSS 兜底值先顶上。
     *
     *  【为什么不在表单外也跑】规则限定在 `.auto-modal-body` 内（CSS），欢迎页 / 对话页的
     *  托盘是普通流式布局，本变量对它们无副作用；这里只在表单宿主里找元素，找不到就 no-op。
     *
     *  ⚠ 用 `offsetHeight` 而非 getBoundingClientRect：后者含 transform 缩放，
     *  弹层入场动画（auto-modal-pop 的 scale(.985)）期间会量到偏小的值。 */
    function syncTrayHeightVar() {
        var tray = document.querySelector('#autoFormBody #autoComposer > .composer-tray');
        if (!tray) return;
        var h = tray.offsetHeight;
        if (!h) return;                               // 弹层 display:none 时量不到，留 CSS 兜底
        var composer = document.getElementById('autoComposer');
        if (composer) composer.style.setProperty('--auto-tray-h', h + 'px');
    }

    /* ResizeObserver 句柄。表单 DOM 每次重建（showForm）都换一批新节点，
       旧观察目标必须先 unobserve，否则会对着已脱离文档的节点空转（内存泄漏）。
       旧节点不会被回收：ResizeObserver 对已脱离文档的元素仍持有强引用。 */
    var trayResizeObserver = null;
    var trayResizeObserved = null;

    /** 让托盘尺寸变化自动重测 `--auto-tray-h`（表单重建后调用，幂等）。
     *
     *  ⚠ 刻意用原生 ResizeObserver 而**不是** `$(window).on('resize')`：
     *    · resize 只覆盖窗口尺寸变化，文字改写 / i18n / 字体加载导致的换行它收不到；
     *    · 本页的 `$(…)` 只接受「视图内节点」（事件一律委托到 #automationView），
     *      传 window 进去会直接抛错 —— 契约测试的 vm 沙箱如实复现了这一点（32 条生命周期
     *      用例全红），那正是「别把 window 塞进本页 $()」的硬约束。
     *  ⚠ 环境不支持时静默降级：只剩 ② 的显式调用 + CSS 兜底值（46px），
     *    宽窗口下托盘不换行、兜底值恰好够用，不会重叠。 */
    function observeTrayResize() {
        var tray = document.querySelector('#autoFormBody #autoComposer > .composer-tray');
        if (typeof ResizeObserver !== 'function') return;
        if (!trayResizeObserver) {
            trayResizeObserver = new ResizeObserver(function () { syncTrayHeightVar(); });
        }
        if (trayResizeObserved === tray) return;
        if (trayResizeObserved) trayResizeObserver.unobserve(trayResizeObserved);
        trayResizeObserved = tray;
        if (tray) trayResizeObserver.observe(tray);
    }

    /** 收起本页所有浮层（+菜单 / 二级面板 / 工作空间 / 模型 / 权限 / 电脑控制 / 命令补全），
     *  except 除外。浮层互斥统一走这里。 */
    function closeAutoPanels(except) {
        if (except !== 'plus') $('#autoPlusWrap').removeClass('open');
        if (except !== 'submenu') closeAutoSubmenus();
        if (except !== 'ws') $('#autoWsSelector').removeClass('open');
        if (except !== 'model') $('#autoModelSelector').removeClass('open');
        if (except !== 'access') $('#autoAccessSelector').removeClass('open');
        if (except !== 'cmd') {
            // 传真实面板元素：hide(null) 会退化成全局 hideCmdComplete()，误伤聊天页面板
            var completeEl = document.getElementById('autoCmdComplete');
            if (completeEl && window.GourdCmdComplete) window.GourdCmdComplete.hide(completeEl);
        }
    }

    /* ===================== 二级面板（技能 / 连接器）=====================
       与聊天页的 + 菜单同构：`.plus-submenu-trigger[data-submenu]` → `#<panelId>`。
       app-ui.js 的二级面板开合是初始化时对 $('.plus-menu-wrap') 的**快照**绑定，
       本页 DOM 后建（且每次重建）不在那份快照里，必须本页自绑 —— 与 + 菜单同理。 */

    function closeAutoSubmenus() {
        $('#autoPlusWrap').find('.plus-submenu')
            .removeClass('open opens-left opens-down').attr('aria-hidden', 'true').css({ maxHeight: '', left: '', top: '', width: '' });
        $('#autoPlusWrap').find('.plus-submenu-trigger').attr('aria-expanded', 'false');
    }

    /** 二级面板定位：与 app-ui.js 的 layoutSubmenu 同一套算法（固定定位、贴父菜单右/左侧、
     *  视口内夹紧）。父菜单是 `.plus-menu`，在弹层的滚动容器里，量它的真实 rect 即可。 */
    function layoutAutoSubmenu($trigger, $panel) {
        if (!$trigger.length || !$panel.length) return;
        var rect = $trigger[0].getBoundingClientRect();
        var margin = 12;
        var vw = window.innerWidth || document.documentElement.clientWidth || 0;
        var vh = window.innerHeight || document.documentElement.clientHeight || 0;
        var menu = $trigger.closest('.plus-menu')[0];
        var anchor = menu ? menu.getBoundingClientRect() : rect;
        var width = Math.max(0, Math.min(320, vw - margin * 2));
        var maxHeight = Math.max(0, Math.min(440, vh - margin * 2));
        $panel.css({ width: width + 'px', maxHeight: maxHeight + 'px' });
        var panelWidth = $panel.outerWidth() || width;
        var panelHeight = Math.min($panel.outerHeight() || maxHeight, maxHeight);
        var openLeft = anchor.right + panelWidth + 8 > vw - margin && anchor.left - panelWidth - 8 >= margin;
        var left = openLeft ? anchor.left - panelWidth - 8 : anchor.right + 8;
        left = Math.max(margin, Math.min(left, vw - panelWidth - margin));
        var top = Math.max(margin, Math.min(rect.top, vh - panelHeight - margin));
        $panel.toggleClass('opens-left', openLeft).css({ left: left + 'px', right: 'auto', top: top + 'px', bottom: 'auto' });
    }

    function openAutoSubmenu($trigger) {
        var panelId = $trigger.attr('data-submenu');
        if (!panelId) return;
        var $wrap = $('#autoPlusWrap');
        closeAutoPanels('submenu');
        $wrap.addClass('open');
        closeAutoSubmenus();
        var $panel = $('#' + panelId);
        if (!$panel.length) return;
        $panel.addClass('open').attr('aria-hidden', 'false');
        $trigger.attr('aria-expanded', 'true');
        layoutAutoSubmenu($trigger, $panel);
        if (panelId === 'autoSkillPanel') {
            renderAutoSkillList();
            loadAutoSkills();
        } else if (panelId === 'autoConnectorPanel') {
            renderAutoConnectorList();
            loadAutoConnectors();
        }
        var $search = $panel.find('.plus-submenu-search-input').first();
        if ($search.length) setTimeout(function () { $search.trigger('focus'); }, 0);
    }

    // ===================== 连接器（任务级）=====================


    function kit() { return window.GourdComposerKit; }

    function autoConnectorQuery() {
        return $('#autoConnectorSearch').val() || '';
    }

    function renderAutoConnectorList() {
        var $list = $('#autoConnectorList');
        if (!$list.length) return;
        /* 【codereview 2026-12-17 · P1】公共层缺席时不得静默 return：面板照样能展开，
           列表空白且没有任何提示 = 一个「点了没反应」的死控件。画一行可见错误。 */
        if (!kit()) {
            $list.html('<div class="conn-pick-empty">' + escapeHtml(t('code.dir_load_failed')) + '</div>');
            return;
        }
        $list.html(kit().renderConnectorOptions({
            servers: autoConnServers || [],
            clis: autoConnClis || [],
            picked: formState.mcpServers || [],
            query: autoConnectorQuery()
        }));
    }

    function loadAutoConnectors() {
        if (!kit() || autoConnLoading) return; // in-flight 去重（见 autoListGeneration 注释）
        autoConnLoading = true;
        var generation = autoListGeneration;
        kit().loadConnectorLists(function (servers, clis) {
            // 表单已关 / 已换任务：迟到的响应作废，且**不动** loading 标志（那是新表单那一次的状态）
            if (generation !== autoListGeneration) return;
            autoConnLoading = false;
            autoConnServers = servers;
            autoConnClis = clis;
            renderAutoConnectorList();
            // 清单到达后摘要图标才有元信息（否则一直是字母底），必须原位重画。
            renderAutoConnectorSummary();
        });
    }

    /** 菜单项标签：显式选集显示「连接器 · N」；一个都没勾不加数字。
     *
     *  ⚠ 标签文字写在 `<span data-i18n="app.conn_pick_label">` 上（公共骨架产出，与聊天页
     *  同构），本页**不再给 span 挂 id**：聊天页 app-connector-picker.js 的 renderLabel()
     *  按 `.plus-submenu-trigger[data-submenu$="ConnectorPanel"]` 找触发器写文案，
     *  两页同一份骨架后，靠类名与结构就能定位，不需要各自再留一个 id。
     *  这里仍需一个稳定锚点刷新「· N」，故按触发器内的 span 取（与聊天页同口径）。 */
    function renderAutoConnectorLabel() {
        var $btn = $('#autoConnectorBtn');
        if (!$btn.length) return;
        var $label = $btn.children('span').first();
        var n = Array.isArray(formState.mcpServers) ? formState.mcpServers.length : 0;
        $btn.toggleClass('has-picked', n > 0);
        if (n > 0) {
            $label.removeAttr('data-i18n').text(t('app.conn_pick_label') + ' · ' + n);
        } else {
            $label.attr('data-i18n', 'app.conn_pick_label').text(t('app.conn_pick_label'));
        }
    }

    /** 选集里某个键的图标元信息（与聊天页 picker 的 pickedIconItem 同口径）：
     *  MCP 清单按 `name` 命中，CLI 清单按内核下发的 `pick_key`（`cli:<id>`）命中；
     *  清单还没到 / 已停用时退回「只有名字」，公共层会画成字母底。 */
    function autoPickedIconItem(name) {
        for (var i = 0; i < (autoConnServers || []).length; i++) {
            var server = autoConnServers[i];
            if (server && server.name === name && server.enabled !== false) return server;
        }
        for (var j = 0; j < (autoConnClis || []).length; j++) {
            var cli = autoConnClis[j];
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

    /** 工具条上的「已选连接器摘要」：前三个图标 + 完整总数（与聊天页同一形态）。
     *
     *  ⚠ 必须由**本页**画：聊天页 app-connector-picker.js 的 renderPickedSummary() 显式
     *  跳过 #automationView（会话选集与任务选集语义不同），所以这个按钮在本页是「没人写
     *  就永远是死的」—— 2026-12-23 用户报障「选了连接器，对话框下没显示对应连接器图标」。
     *  ⚠ 图标必须与面板选项**同源**（都走公共层 kit().iconHtml），否则会出现「摘要里是
     *  字母底、面板里是真图标」的两套口径。 */
    function renderAutoConnectorSummary() {
        var $btn = $('#automationView .conn-picked-summary');
        if (!$btn.length) return;
        var picked = Array.isArray(formState.mcpServers) ? formState.mcpServers : [];
        var count = picked.length;
        var label = t('app.conn_pick_label') + ' · ' + count;
        $btn.prop('hidden', count === 0);
        if (!count) {
            $btn.html('').attr('aria-label', t('app.conn_pick_label')).attr('title', t('app.conn_pick_label'));
            return;
        }
        if (!kit()) {
            // 公共层缺席：宁可不画图标，也不能拼一份自己的图标口径（那正是漂移的源头）。
            $btn.html('<span class="conn-picked-count" aria-hidden="true">' + count + '</span>')
                .attr('aria-label', label).attr('title', label);
            return;
        }
        var icons = '';
        for (var i = 0; i < Math.min(3, count); i++) {
            icons += kit().iconHtml(autoPickedIconItem(picked[i]));
        }
        $btn.html('<span class="conn-picked-icons" aria-hidden="true">' + icons + '</span>'
            + '<span class="conn-picked-count" aria-hidden="true">' + count + '</span>')
            .attr('aria-label', label)
            .attr('title', label);
    }

    /* 【2026-12-17 用户拍板「两页完全一致，统一按照对话的那个」】
       原先任务页的连接器面板比聊天页多两样：顶部一行状态说明（未设置=全部可用 / 已选），
       以及 footer 的「全部可用」按钮 —— 这正是用户看到的「连接器展示和外面的不一样」。
       骨架收进公共组件后两页同一份，这两样一并移除。
       ⚠ 语义也没有丢，而且比原先更简单（2026-12-23）：选集**永远**是显式数组，
       「一个都不勾 = 一个连接器都不给」；保存口径见 doSave 的 mcpServers 分支与 fillForm。 */
    function toggleAutoConnector(name) {
        if (!name) return;
        var picked = Array.isArray(formState.mcpServers) ? formState.mcpServers.slice() : [];
        var idx = picked.indexOf(name);
        if (idx >= 0) picked.splice(idx, 1);
        else picked.push(name);
        formState.mcpServers = picked;
        renderAutoConnectorLabel();
        renderAutoConnectorList();
        // 工具条摘要必须跟着勾选实时变（用户报障「选了连接器，对话框下没显示图标」）。
        renderAutoConnectorSummary();
    }

    // ===================== 技能（任务级二级面板）=====================


    function autoSkillQuery() { return $('#autoSkillSearch').val() || ''; }

    /** 定时任务没有 chip 行：技能以 `/id ` 文本形态留在指令里（applyCmdSelection 对非聊天
     *  宿主走文本回填）。所以「已选」判据就是当前指令里有没有 `/id ` 前缀。 */
    function autoAttachedSkillIds() {
        var text = $('#autoPrompt').val() || '';
        var out = [];
        (autoSkills || []).forEach(function (it) {
            if (!it || !it.name) return;
            if (text.indexOf('/' + it.name + ' ') >= 0 || text.indexOf('/' + it.name + '\n') >= 0
                || text.trim() === '/' + it.name) out.push(String(it.name));
        });
        return out;
    }

    function renderAutoSkillList() {
        var $list = $('#autoSkillList');
        if (!$list.length) return;
        // 公共层缺席时画可见错误，不留空白死面板（同 renderAutoConnectorList）
        if (!kit()) {
            $list.html('<div class="conn-pick-empty">' + escapeHtml(t('code.dir_load_failed')) + '</div>');
            return;
        }
        $list.html(kit().renderSkillOptions({
            skills: autoSkills || [],
            attached: autoAttachedSkillIds(),
            query: autoSkillQuery(),
            loading: autoSkills === null,
            emptyKey: 'app.skill_pick_empty'
        }));
    }

    function loadAutoSkills() {
        if (!kit() || autoSkillLoading) return; // in-flight 去重（见 autoListGeneration 注释）
        autoSkillLoading = true;
        var generation = autoListGeneration;
        kit().loadSkillHints(function (skills) {
            if (generation !== autoListGeneration) return; // 表单已关 / 已换任务：作废
            autoSkillLoading = false;
            autoSkills = skills;
            renderAutoSkillList();
        });
    }

    /** 点技能行：把 `/id ` 写进指令（与 `/` 补全对非聊天宿主的行为一致），
     *  面板保持打开，可连选多个。 */
    function pickAutoSkill(id) {
        if (!id) return;
        var el = autoPromptEl();
        if (!el) return;
        var value = el.value || '';
        var token = '/{id} '.replace('{id}', id);
        if (value.indexOf(token) >= 0) return; // 已在指令里，不重复插
        var sep = (value.length && !/\s$/.test(value)) ? ' ' : '';
        el.value = value + sep + token;
        autoGrowPrompt();
        renderAutoSkillList();
    }

    // ===================== 电脑控制（任务级）=====================

    function renderComputerUI() {
        var $sel = $('#autoComputerSelector');
        if (!$sel.length) return;
        var on = formState.computerUse === true;
        var labelKey = on ? 'app.computer_on' : 'app.computer_off';
        $sel.toggleClass('is-on', on);
        // data-i18n 同步改写：否则语言切换时 translateDOM 会把 label 翻回另一个状态文案
        $sel.find('.computer-label').attr('data-i18n', labelKey).text(t(labelKey));
        $sel.find('.computer-selector-current').attr('aria-pressed', on ? 'true' : 'false');
    }

    /** 绑定权限选择器事件（委托到 #automationView，表单骨架重建后依然有效；只绑一次）。
     *
     *  为何不能委托到 document（重要，勿改回）：app-access-mode.js 在 document 上以
     *  bubble 委托接管了 `.access-option`（会话级权限），且它在 app-bootstrap.js 里
     *  先于本文件加载 —— 同一元素上的 handler 按绑定顺序执行，本页的 stopPropagation()
     *  根本挡不住它：点任务档位会被误当成切会话权限（甚至弹会话级完全访问确认框）。
     *  委托到 #automationView（document 的后代）后，本页 handler 在 bubble 上行到该节点
     *  时先执行，再 stopPropagation() 就能真正断流。这也是文件头设计原则第 1 条。 */
    var accessEventsBound = false;
    function bindAccessEvents() {
        if (accessEventsBound) return;
        accessEventsBound = true;
        var $view = $('#automationView');
        $view.on('click', '#autoAccessCurrent', function (e) {
            e.stopPropagation();
            var opening = !$('#autoAccessSelector').hasClass('open');
            closeAutoPanels(opening ? 'access' : null);
            if (opening) renderAccessUI();
            $('#autoAccessSelector').toggleClass('open', opening);
            if (opening) keepPanelInView($('#autoAccessDropdown'));
        });
        $view.on('click', '#autoAccessDropdown .access-option', function (e) {
            e.stopPropagation();
            var mode = $(this).attr('data-mode') || '';
            $('#autoAccessSelector').removeClass('open');
            if (mode === formState.accessMode) return; // 选当前档：只收起，不弹确认
            if (mode === 'full' && typeof window.layConfirm === 'function') {
                // 与聊天页同款风险确认：完全访问需用户显式确认
                window.layConfirm(t('app.access_confirm_title') + '\n' + t('app.access_ack'), function () {
                    formState.accessMode = 'full';
                    renderAccessUI();
                }, function () { /* 取消：保持原选择 */ });
                return;
            }
            formState.accessMode = mode;
            renderAccessUI();
        });
        // 点击外部 / Esc 收起（与其它浮层同款；document 级只读不写全局状态，不会与首页互扰）
        $(document).on('mousedown', function (e) {
            if (!$(e.target).closest('#autoAccessSelector')[0]) $('#autoAccessSelector').removeClass('open');
        });
        $(document).on('keydown', function (e) {
            if (e.key === 'Escape') $('#autoAccessSelector').removeClass('open');
        });
    }

    // 切模型：思考档位集可能变化，当前档位不在新集合内则回落「默认」（auto）
    function applyModelSelection(name) {
        formState.modelName = name;
        var opts = GourdModelSelector.thinkingOptionsFor(formState.models, name);
        var ok = false;
        for (var i = 0; i < opts.length; i++) { if (opts[i].value === formState.thinking) { ok = true; break; } }
        if (!ok) formState.thinking = 'auto';
    }

    // ===================== 编辑回填 =====================

    function fillForm(x) {
        $('#autoName').val(x.name || '');
        $('#autoPrompt').val(x.prompt || '');
        autoGrowPrompt();

        // 工作空间归一：旧任务可能存了“默认工作区绝对路径”，归一为 '' 以匹配新语义
        formState.workspace = toSelection(x.workspace);
        formState.modelName = x.modelName || '';
        // 旧任务 thinkingDepth 为 null 或历史值 "off" 时一律展示为「默认」（auto = 不传参、跟随模型默认）
        formState.thinking = normThinking(x.thinkingDepth);
        // 任务级上下文窗口：缺省（null）表示跟随默认，表单存 '' 保持「未显式设置」语义
        formState.contextLength = x.contextLength || '';
        // 权限档位：缺省（null）表示跟随会话已存档位，表单存 '' 保持同语义
        formState.accessMode = x.accessMode || '';
        /* 连接器选集：读入时**一律归一成显式数组**（2026-12-23）。历史任务落盘值是
           null（没有 mcpServers 键 / 未设置），旧口径把它当成「内核放行全部已启用连接器」
           —— 正是「创建时没选、执行时全开」的根因；现在内核与前端同口径 fail-closed，
           null 与 [] 都是「一个连接器都不给」，所以这里不必再保留第三态。 */
        formState.mcpServers = Array.isArray(x.mcpServers) ? x.mcpServers.slice() : [];
        // 电脑控制：缺省 / false 一律关（默认必须安全）
        formState.computerUse = x.computerUse === true;
        renderSelects();
        renderWorkspaceUI();
        renderAccessUI();
        renderAutoConnectorLabel();
        renderAutoConnectorSummary();
        renderComputerUI();
        // 旧附件回填（无本地字节：chip 显示图标 + 名称 + 大小，删除 = 从保留清单移除）
        restoreAutoAttachments(x);
        refreshAutoSelector();

        applySchedule(x);
    }

    /** 调度回填（编辑与模板共用）：{intervalMinutes, cron}；cron 为 UTC 语义，回填前换算回本地 */
    function applySchedule(x) {
        if (x.intervalMinutes && !x.cron) {
            switchSchedTab('interval');
            applyIntervalMinutes(x.intervalMinutes);
            return;
        }
        if (!x.cron) return;
        var S = scheduledSched();
        if (!S) { switchSchedTab('cron'); $('#autoCron').val(x.cron); return; }
        var shape = S.parseCron(x.cron);
        if (shape.mode === 'interval') {
            switchSchedTab('interval');
            applyIntervalMinutes(shape.minutes);
            applyJsDays('#autoIntervalWeekdays', shape.days);
        } else if (shape.mode === 'daily') {
            switchSchedTab('daily');
            $('#autoDailyTime').val(shape.hm);
            applyJsDays('#autoWeekdays', shape.days);
        } else {
            // raw：含「无法被 cron 精确表达的旧间隔表达式」——原样展示，用户不碰就不会被改写
            switchSchedTab('cron');
            $('#autoCron').val(x.cron);
        }
    }

    function applyIntervalMinutes(mins) {
        if (mins >= 60 && mins % 60 === 0) {
            $('#autoInterval').val(mins / 60);
            formState.intervalUnit = 'h';
        } else {
            $('#autoInterval').val(mins);
            formState.intervalUnit = 'm';
        }
        renderSelects();
    }

    /** JS 星期集合（0=SUN..6=SAT）→ 界面按钮（1=MON..7=SUN）；空集按「每天」处理（全选） */
    function applyJsDays(containerSel, jsDays) {
        var S = scheduledSched();
        var $btns = $(containerSel + ' .scheduled-weekday-btn');
        $btns.removeClass('active');
        if (!jsDays || jsDays.length === 0 || jsDays.length === 7) {
            $btns.addClass('active');
            return;
        }
        for (var i = 0; i < jsDays.length; i++) {
            $(containerSel + ' .scheduled-weekday-btn[data-day="' + S.jsDayToUi(jsDays[i]) + '"]').addClass('active');
        }
    }

    // ===================== 保存 =====================

    /**
     * multipart 提交（scheduled/add 与 scheduled/update）。
     *
     * 带附件时必须走 FormData（File 无法进普通表单编码）；为保持「无附件也走同一条路径」
     * （后端只认一种 Content-Type 口径，两条分支会造成字段序列化差异），有 FormData 就一律用。
     * 同名键多次 append = 数组：attachments / attachmentTypes / attachmentKeepPaths 三者按序一一对应。
     *
     * 无 FormData 环境（如契约测试的 vm 沙箱）降级为 api() 普通表单提交：
     * 此时附件不可能存在（受理入口同样依赖浏览器 File API），字段语义完全等价。
     */
    function apiPostForm(action, params, cb) {
        var sessionId = sid();
        if (!sessionId) { if (cb) cb(null); return; }
        if (typeof FormData !== 'function') { api(action, params, cb); return; }

        var fd = new FormData();
        fd.append('sessionId', sessionId);
        for (var k in params) {
            if (!Object.prototype.hasOwnProperty.call(params, k)) continue;
            var v = params[k];
            // null（如 intervalMinutes 缺省）不 append：后端 @Param 缺参即 null，
            // 而 append('k', null) 会传字面量 "null" 字符串
            if (v === null || v === undefined) continue;
            fd.append(k, v);
        }
        var keepSent = false;
        for (var i = 0; i < autoAttachments.length; i++) {
            var item = autoAttachments[i];
            if (item.keptPath) {
                // 编辑态保留的旧附件：不重传字节，只告知后端「这个路径留着」
                fd.append('attachmentKeepPaths', item.keptPath);
                keepSent = true;
                continue;
            }
            if (!item.file) continue;
            fd.append('attachments', item.file, item.name);
            fd.append('attachmentTypes', item.type === 'image' ? 'image' : 'file');
        }
        // 编辑态 keep 清单必须显式发送：后端「未声明(null)=全部保留」，缺省会把
        // 「清空全部旧附件」的意图静默吞掉。无保留项时发哨兵 '.'——
        // 后端 normalizeNames 会把它判为非法名丢弃，得到空清单=显式清空。
        if (action === 'update' && !keepSent) fd.append('attachmentKeepPaths', '.');

        $.ajax({
            url: '/web/chat/scheduled/' + action,
            method: 'POST',
            data: fd,
            processData: false,
            contentType: false,
            dataType: 'json',
            success: function (r) { if (cb) cb(r); },
            error: function () {
                toast(t('settings.loop.operation_failed'), 'error');
                if (cb) cb(null);
            }
        });
    }

    /** 表单错误提示条（弹层页脚内，持久可见，直到下一次保存尝试）。
     *
     *  【为什么必须有，2026-12-17 用户报障「定时任务保存不了」P0】
     *  全端已按用户明令禁掉 toast（app-base.js showToast 只写控制台），而本页的
     *  `toast()` 也刻意只写控制台。于是**校验失败（没填任务名 / 没填指令 / 没选时间）
     *  与后端拒绝（400 / 404 / 网络错误）时界面上一个像素都不会变** —— 用户点「保存」
     *  看到的就是「按钮没反应、任务没建」，与真实的失败原因完全脱节。
     *  这不是提示风格问题，是失败不可见：表单页脚常驻一行错误说明是唯一能自证的口径。
     *  刻意不用 toast / layer.msg（自动消失的顶部横条，全端已禁），也不用 alert。 */
    function showFormError(msg, fieldId) {
        var $bar = $('#autoFormError');
        if (!$bar.length) return;
        if (!msg) { $bar.removeClass('show').text(''); return; }
        $bar.text(msg).addClass('show');
        // 校验类错误：把焦点送到出错的那个输入框，键盘用户不用自己找
        if (fieldId) {
            var el = document.getElementById(fieldId);
            if (el && el.focus) { try { el.focus(); } catch (e) { /* 不可聚焦则忽略 */ } }
        }
    }

    function doSave() {
        var $saveBtn = $('#autoSaveBtn');
        if ($saveBtn.prop('disabled')) return;
        // 每次重新提交都先清上一轮的报错（否则旧错误会一直挂着，用户以为这次也没成功）
        showFormError('');

        var name = $('#autoName').val().trim();
        if (!name) { showFormError(t('settings.loop.please_input_name'), 'autoName'); return; }
        var prompt = $('#autoPrompt').val().trim();
        if (!prompt) { showFormError(t('settings.loop.please_input_prompt'), 'autoPrompt'); return; }
        var activeTab = $c().find('.scheduled-schedule-tab.active').data('sched');
        var intervalVal = null;
        if (activeTab === 'interval') {
            intervalVal = currentIntervalMinutes();
            // 【2026-12-23】cron 表达不了「滚动每 N 分钟」（45 / 90 / 7 分钟…）：
            // 分钟位步进 `0 */90 * ? * *` 实际是**每小时**，`0 */45 * ? * *` 是 45/15 分钟交替。
            // 此前界面照存不误 → 用户看到的「频率不对」。现在宁可报错，绝不存一个跑起来频率不对的任务。
            // （⚠️ 这几行必须用 `//`：块注释里出现 cron 字面量会被 `*/` 提前截断，页面脚本直接语法错误。）
            var S = scheduledSched();
            if (S && !S.intervalIsExact(intervalVal)) {
                showFormError(t('settings.loop.interval_not_exact'), 'autoInterval');
                return;
            }
        }
        var cronVal = buildCron(activeTab);
        if (!cronVal) { showFormError(t('settings.loop.please_fill_time'), 'autoCron'); return; }

        $saveBtn.prop('disabled', true).text(t('settings.loop.saving'));

        // 不提交已移除的轮次上限字段：ScheduledUpdateForm 为 optional patch，缺参保留既有值。
        // 空串在后端 ScheduledTask 会归一为 null（= 跟随默认），故更新时也能清除已有选择
        var params = {
            name: name,
            prompt: prompt,
            intervalMinutes: intervalVal,
            cron: cronVal,
            taskWorkspace: formState.workspace || '',
            modelName: formState.modelName || '',
            thinkingDepth: formState.thinking || 'auto',
            // 空串 = 清除任务级上下文（跟随默认）；后端空串归一为 null
            contextLength: formState.contextLength || '',
            // 空串 = 清除任务级权限（跟随会话已存档位）；后端空串归一为 null
            accessMode: formState.accessMode || '',
            /* 连接器选集（2026-12-23 收敛为两态）：**永远**发显式 JSON 数组 ——
               · []（用户一个都没勾 / 新建任务的默认态）→ 传 "[]" → 内核一个连接器都不给；
               · [..] → 只放行这些。
               旧实现区分「未设置（null → 不传 → 内核放行全部已启用连接器）」与「显式空集」，
               正是「创建时没选连接器、执行时全部已启用连接器全被选中」的根因：表单不碰
               连接器面板 → 存成 null → 执行会话全开。现在前端永远发数组，内核侧对
               未设置也 fail-closed（scheduled_runner），两边同口径。 */
            mcpServers: JSON.stringify(Array.isArray(formState.mcpServers) ? formState.mcpServers : []),
            // 电脑控制：显式传 true/false（内核 fail-closed，只认明确真值）
            computerUse: formState.computerUse === true ? 'true' : 'false'
        };

        var generation = formGeneration;
        var taskId = editId;
        var action = taskId ? 'update' : 'add';
        if (taskId) {
            params.taskId = taskId;
        }
        apiPostForm(action, params, function (r) {
            var current = isCurrentForm(generation, taskId);
            if (r && r.code === 200) {
                toast(t(action === 'update' ? 'settings.loop.updated' : 'settings.loop.created'), 'success');
                // 关闭表单不撤销已发出的保存；只允许本次保存关闭原表单，不能关闭后来打开的弹层。
                if (current) closeModal();
                if ($('#automationView').hasClass('active')) showList();
            } else if (current) {
                $saveBtn.prop('disabled', false).text(t('settings.loop.save'));
                /* 【2026-12-17 用户报障「保存不了」P0】失败必须写在弹层里让用户看见。
                   r 为 null = 网络层失败（apiPostForm 的 error 回调只写控制台）；
                   r.code 非 200 = 内核业务拒绝（如 mcpServers 格式非法 / 任务已被删）。
                   两者都把后端给的原因（description）原样透出来，没有原因才回落到通用文案。 */
                showFormError(
                    (r && r.description)
                    || t(action === 'update' ? 'settings.loop.update_failed' : 'settings.loop.create_failed')
                );
            }
        });
    }

    // ===================== 指令区事件（+菜单 / 命令补全 / 附件受理） =====================

    /**
     * 命令补全（/ 技能、@ 子代理）：完整复用 app-history.js 导出的 GourdCmdComplete，
     * 本页只提供宿主元素与事件接线（候选集过滤/键盘导航/插入语义不在这里重写一份，避免两份漂移）。
     */
    function autoPromptEl() { return document.getElementById('autoPrompt'); }
    function autoCmdEl() { return document.getElementById('autoCmdComplete'); }

    function triggerAutoCmd(prefix) {
        var inputEl = autoPromptEl();
        var completeEl = autoCmdEl();
        if (!inputEl || !completeEl || !window.GourdCmdComplete) return;
        closeAutoPanels();
        window.GourdCmdComplete.trigger(inputEl, completeEl, prefix);
        // trigger 内部改了 value 但不触发 input，高度需自己跟上
        autoGrowPrompt();
        keepPanelInView($(completeEl));
    }

    /** textarea input：除自适应高度外，接命令补全。触发段判定复用
     *  GourdCmdComplete.findToken（与 app-history.js handleInputForCommands 同一函数，
     *  不在此另写一份）：本页曾自留「以 / @ 开头且光标前无空格」的旧口径，于是
     *  prompt 里一旦有了内容（或已选过一个技能）再打 / 就唤不出面板，
     *  与聊天页同一个「技能只能触发一次」的病根。 */
    function autoCmdCompleteOnInput() {
        var inputEl = autoPromptEl();
        var completeEl = autoCmdEl();
        if (!inputEl || !completeEl || !window.GourdCmdComplete) return;
        var token = window.GourdCmdComplete.findToken(inputEl);
        if (token) {
            window.GourdCmdComplete.show(inputEl, completeEl, inputEl.value.substring(token.start, token.end));
            // show 同步加 .show（display:block），可直接量；面板 max-height 240px，
            // 在窄窗口下同样会被弹层滚动容器裁掉
            keepPanelInView($(completeEl));
            return;
        }
        window.GourdCmdComplete.hide(completeEl);
    }

    /** 指令区事件绑定。
     *
     *  一律委托到 #automationView（而非 document）：表单 DOM 每次重建，委托才能免重绑；
     *  更关键的是 #automationView 是 document 的后代，本页 handler 在 bubble 上行时先于
     *  app-history.js / app-ui.js 的 document 级委托执行，stopPropagation() 才真能断流
     *  （否则 app-history 的 document click 会 hideCmdComplete() 清掉刚弹出的候选集）。
     *  只绑一次（composerEventsBound），不持有已脱离文档的旧节点。 */
    var composerEventsBound = false;
    function bindComposerEvents() {
        if (composerEventsBound) return;
        // 沙箱/骨架未就绪时不绑（契约测试的 vm 沙箱只驱动保存与渲染路径）
        if (!$('#autoComposer').length) return;
        composerEventsBound = true;
        var $view = $('#automationView');

        // ---- + 菜单开合 ----
        // app-ui.js 的 closePlusMenus 是初始化时对 $('.plus-menu-wrap') 的快照绑定，
        // 自动化页 DOM 后建（且每次重建），不在那份快照里，必须本页自绑。
        $view.on('click', '#autoPlusBtn', function (e) {
            e.stopPropagation();
            var opening = !$('#autoPlusWrap').hasClass('open');
            closeAutoPanels(opening ? 'plus' : null);
            $('#autoPlusWrap').toggleClass('open', opening);
            if (opening) keepPanelInView($('#autoPlusWrap .plus-menu'));
        });
        /* 菜单项点击后统一收起（setTimeout 保证晚于同一元素上的动作处理器）。
           ⚠ 必须排除 `.plus-submenu-trigger`：它同时匹配 `.plus-menu-item`，而两个委托
           处理器都挂在 #automationView 上、**都会触发**。不排除的话，二级面板刚展开，
           这里的 setTimeout 就在下一帧把父菜单的 `open` 摘掉 —— 面板是 position:fixed
           还能看见，但父菜单已经收起、`aria-expanded` 与实际状态不符，Esc 的两级语义
           也随之失效。与 app-ui.js 的 `.plus-menu-item:not(.plus-submenu-trigger)` 同口径。 */
        $view.on('click', '#autoPlusWrap .plus-menu-item:not(.plus-submenu-trigger)', function () {
            setTimeout(function () { $('#autoPlusWrap').removeClass('open'); }, 0);
        });

        // ---- 附件：+菜单项 → 隐藏 file input → change 受理 ----
        $view.on('click', '#autoAttachBtn', function (e) {
            e.stopPropagation();
            var el = document.getElementById('autoAttachInput');
            if (el) el.click();
        });
        $view.on('click', '#autoImageBtn', function (e) {
            e.stopPropagation();
            var el = document.getElementById('autoImageInput');
            if (el) el.click();
        });
        $view.on('change', '#autoAttachInput', function (e) {
            if (e.target.files && e.target.files.length > 0) acceptAutoAttachments(e.target.files, 'file');
            e.target.value = '';
        });
        $view.on('change', '#autoImageInput', function (e) {
            if (e.target.files && e.target.files.length > 0) acceptAutoAttachments(e.target.files, 'image');
            e.target.value = '';
        });
        // 附件删除（委托回本页数组；data-idx 为渲染时的下标）
        $view.on('click', '#autoAttachmentsWrap .attachment-item-remove', function (e) {
            e.stopPropagation();
            removeAutoAttachment(parseInt($(this).attr('data-idx'), 10));
        });

        // ---- 技能 / 连接器：二级面板（与聊天页同构；触发器保持父菜单打开） ----
        $view.on('click', '#autoPlusWrap .plus-submenu-trigger', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var $trigger = $(this);
            if ($trigger.attr('aria-expanded') === 'true') {
                closeAutoSubmenus();
            } else {
                openAutoSubmenu($trigger);
            }
        });
        /* 工具条上的「已选连接器摘要」（2026-12-23）：与聊天页 app-connector-picker.js 的
           同款入口同构 —— 点它等价于点 + 菜单里的连接器项，共用同一套 open/close 语义。
           ⚠ 必须本页自绑：聊天页 picker 的 `.conn-picked-summary` 委托挂在 document 上，
           若不 stopPropagation，它会拿 `data-panel` 去找聊天页的 `.plus-submenu-trigger`
           （任务页根本没有那个 data-submenu）→ 点了没反应。绑在 #automationView 上先执行，
           stopPropagation 即可真正断流（与 bindAccessEvents 同一套理由）。 */
        $view.on('click', '.conn-picked-summary', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var $trigger = $('#autoConnectorBtn');
            if (!$trigger.length) return;
            var wasOpen = $trigger.attr('aria-expanded') === 'true';
            closeAutoPanels(null);
            if (wasOpen) return;          // 已开 → 收起（点摘要本身就是开关）
            openAutoSubmenu($trigger);    // 未开 → 走原触发器那套打开逻辑（含首次拉清单）
        });
        // 二级面板内的搜索框：只重画本面板（与聊天页 picker 同款）
        $view.on('input', '#autoSkillSearch', function () { renderAutoSkillList(); });
        $view.on('input', '#autoConnectorSearch', function () { renderAutoConnectorList(); });
        // 键盘：Enter / ↓ 落到第一个选项（与连接器面板同款）
        $view.on('keydown', '#autoSkillSearch, #autoConnectorSearch', function (e) {
            if (e.key !== 'ArrowDown' && e.key !== 'Enter') return;
            e.preventDefault();
            var $panel = $(this).closest('.plus-submenu');
            var $first = $panel.find('.skill-pick-option, .conn-pick-option').first();
            if (!$first.length) return;
            if (e.key === 'Enter') $first.trigger('click');
            else $first.trigger('focus');
        });
        // 点技能行：把 `/id ` 写进指令（面板保持打开，可连选）
        $view.on('click', '#autoSkillList .skill-pick-option', function (e) {
            e.stopPropagation();
            pickAutoSkill($(this).attr('data-skill-id') || '');
        });
        // 点连接器行：勾选/取消（任务级选集，保存时随表单落盘）
        $view.on('click', '#autoConnectorList .conn-pick-option', function (e) {
            e.stopPropagation();
            toggleAutoConnector($(this).attr('data-name') || '');
            // 勾完把焦点还给同一个选项（键盘可连续操作）
            var name = $(this).attr('data-name');
            $('#autoConnectorList .conn-pick-option').filter(function () {
                return $(this).attr('data-name') === name;
            }).trigger('focus');
        });
        // 「管理技能 / 管理连接器」：直达技能页对应视图（与聊天页 footer 同入口）
        $view.on('click', '#autoPlusWrap .plus-submenu-manage[data-skills-view]', function (e) {
            e.preventDefault();
            e.stopPropagation();
            var view = $(this).attr('data-skills-view') || 'installed';
            closeAutoPanels(null);
            if (typeof window.openSkills === 'function') window.openSkills();
            if (typeof window.switchSkillsView === 'function') window.switchSkillsView(view);
        });
        // 「全部可用」按钮已随骨架统一移除（2026-12-17 用户要求两页完全一致）：
        // 面板里不再有它，绑定一并删掉，避免留一个永远点不到的委托。

        // ---- 子代理：统一通过 / 打开补全 ----
        // stopPropagation 防止 document 级外部收起器立即清空候选集。
        $view.on('click', '#autoAgentBtn', function (e) { e.stopPropagation(); triggerAutoCmd('/'); });

        // ---- 电脑控制（任务级）：打开必须过风险确认（公共层，与聊天页同一个弹窗） ----
        $view.on('click', '#autoComputerCurrent', function (e) {
            e.stopPropagation();
            if (formState.computerUse === true) { formState.computerUse = false; renderComputerUI(); return; }
            if (window.GourdComposerKit && typeof window.GourdComposerKit.openComputerConfirm === 'function') {
                window.GourdComposerKit.openComputerConfirm(function () {
                    formState.computerUse = true;
                    renderComputerUI();
                });
            } else {
                // 公共层缺席时绝不放行：宁可点不动，也不能没有确认就把键鼠交出去。
                console.error('[automation] GourdComposerKit 不可用，拒绝静默开启电脑控制');
            }
        });

        // ---- textarea：命令补全接线 ----
        // 刻意不在这里另绑一个 input：initEvents 已在 #automationView 上绑了同选择器的
        // input 委托（autoGrowPrompt），同一宿主同一选择器重复绑会让两个处理器争高度/面板。
        // 高度与补全统一由那一处串行调用（见 initEvents）。
        $view.on('keydown', '#autoPrompt', function (e) {
            if (!window.GourdCmdComplete) return;
            // 补全面板导航优先；刻意不加 Enter 发送语义（保存走底部按钮）
            window.GourdCmdComplete.navigate(e, autoPromptEl(), autoCmdEl());
        });

        // ---- 补全面板候选项点击（同 app-history.js 的面板点击范式） ----
        $view.on('click', '#autoCmdComplete .cmd-complete-item', function (e) {
            e.stopPropagation();
            if (!window.GourdCmdComplete) return;
            window.GourdCmdComplete.setIndex(parseInt($(this).attr('data-index'), 10));
            window.GourdCmdComplete.apply(autoPromptEl(), autoCmdEl());
            // apply 内部调 autoResize（只改 height，不管 overflowY），高度语义收回本页
            autoGrowPrompt();
            var el = autoPromptEl();
            if (el && el.focus) el.focus();
        });

        // ---- 点击外部 / Esc 收起（+菜单 / 二级面板 / 补全面板；权限气泡由 bindAccessEvents 自管） ----
        // 这三个留在 document：它们是「点哪儿都要收」的全局语义，且只读不写共享状态
        $(document).on('mousedown.autoComposer', function (e) {
            /* ⚠ 摘要按钮必须排除：它在 #autoPlusWrap **之外**（工具条上的兄弟节点），
               按「点哪儿都要收」的语义会在 mousedown 里先把面板收掉、把触发器的
               aria-expanded 抹成 false；随后的 click 就把「已打开」误判成「未打开」而
               重新打开 —— 摘要永远收不起来（与聊天页 picker 记录的是同一个坑）。 */
            if ($(e.target).closest('#automationView .conn-picked-summary').length) return;
            if (!$(e.target).closest('#autoPlusWrap').length) {
                $('#autoPlusWrap').removeClass('open');
                closeAutoSubmenus();
            }
        });
        $(document).on('keydown.autoComposer', function (e) {
            if (e.key !== 'Escape') return;
            // Esc 先收二级面板，再收父菜单（与聊天页 app-ui.js 的两级语义一致）。
            if ($('#autoPlusWrap .plus-submenu.open').length) {
                closeAutoSubmenus();
                return;
            }
            $('#autoPlusWrap').removeClass('open');
            // 仅在自动化表单真的挂着时才收面板：表单未挂载时 autoCmdEl() 为 null，
            // 而 hide(null) 会退化成全局 hideCmdComplete() —— 那会把聊天页正在用的
            // 命令补全面板一并关掉（跨视图误伤）。
            var completeEl = autoCmdEl();
            if (completeEl && window.GourdCmdComplete) window.GourdCmdComplete.hide(completeEl);
        });
        $(document).on('click.autoComposer', function (e) {
            var completeEl = autoCmdEl();
            // 同上：表单未挂载时完全不介入，把聊天页面板的收起权留给 app-history.js
            // （它的外部收起器排除了所有 textarea，而本处只认 #autoPrompt）。
            if (!completeEl || !window.GourdCmdComplete) return;
            var $target = $(e.target);
            if ($target.closest('#autoCmdComplete').length || $target.closest('#autoPrompt').length) return;
            window.GourdCmdComplete.hide(completeEl);
        });
    }

    /** 进入任务的执行对话（聊天页里的 runtime 会话）。
     *  会话 id 是内核首次执行该任务时生成的 `runtimeSessionId`：从未跑过的任务没有会话
     *  可进（卡片上不渲染「查看执行对话」，点卡片也不动作）。
     *  ⚠ 提示条不再由这里注入任务定义参数：任务可能被删除/编辑，定义值 ≠ 本轮实际生效值。
     *  恢复改由 app-history.js refreshSessionModel → /web/chat/scheduled-run 取证端点统一负责
     *  （刷新后/任意入口打开执行会话都能恢复，数据源是会话快照里的本轮生效值）。 */
    function openTaskSession($card) {
        if (!$card || !$card.length) return;
        var sessId = $card.attr('data-sid') || '';
        if (!sessId || typeof window.openSessionById !== 'function') return;
        // 【2026-12-24 用户报障 · P0】`{ scheduledRuntime: true }` = 声明「这是定时任务自己的执行会话」。
        // 由此主区只加载最近一次执行（app-history.js loadMessages rounds=1），历史各次执行
        // 留在右栏「运行记录」逐条回看。**只有这一条入口**能打这个标记：会话 id 全部是
        // `work-` 前缀（普通会话同款），靠前缀猜会把普通会话全误判成定时任务。
        // 名字用 scheduledRuntime 而非 loop：与内核 session_item 的两个信号同名同义（`loop` 还覆盖
        // 「被任务绑定的普通对话」，见 core server::scheduled_session_ids_split）。
        window.openSessionById(sessId, $card.find('.auto-task-name').text(), $card.attr('data-root') || '', { scheduledRuntime: true });
    }

    // ===================== 事件（仅绑定在本视图容器内） =====================

    function initEvents() {
        if (initialized) return;
        initialized = true;

        var $view = $('#automationView');

        // ---- 列表操作 ----
        $view.on('click', '#autoAddBtn', function () { editId = null; showForm(); });

        // ---- 模板卡片：带预填值进新建表单 ----
        $view.on('click', '.auto-tpl-card', function () {
            editId = null;
            showForm($(this).attr('data-tpl'));
        });

        $view.on('click', '.auto-act', function (e) {
            e.stopPropagation();
            var action = $(this).data('action');
            var id = $(this).data('id');
            if (action === 'toggle') {
                api('toggle', { taskId: id }, function (r) {
                    if (r && r.code === 200) {
                        toast(t('settings.loop.operation_success'), 'success');
                        showList();
                    }
                });
            } else if (action === 'trigger') {
                api('trigger', { taskId: id }, function (r) {
                    if (r && r.code === 200) {
                        toast(t('settings.loop.triggered'), 'success');
                    }
                });
            } else if (action === 'remove') {
                var run = function () {
                    api('remove', { taskId: id }, function (r) {
                        if (r && r.code === 200) {
                            toast(t('settings.loop.deleted'), 'success');
                            showList();
                        }
                    });
                };
                // layConfirm 内置无 layer 兜底（app-base.js），不再回落原生 confirm
                if (typeof window.layConfirm === 'function') window.layConfirm(t('settings.loop.confirm_delete'), run);
            } else if (action === 'edit') {
                editId = id;
                showForm();
            } else if (action === 'session') {
                openTaskSession($(this).closest('.auto-task-item'));
            }
        });

        // ---- 点任务卡 = 进该任务的执行对话（聊天页的 runtime 会话） ----
        // 卡片上的图标按钮各有独立动作（查看执行对话/切换/触发/编辑/删除），点它们不算；
        // 拖选文字（想复制 prompt）也不算 —— 否则一松手就把你带去会话页了。
        $view.on('click', '.auto-task-item', function (e) {
            if ($(e.target).closest('.auto-task-btn').length) return;
            if (window.getSelection && String(window.getSelection())) return;
            openTaskSession($(this));
        });

        // ---- 弹层：关闭 / 取消 / 点遮罩 / Esc ----
        $view.on('click', '#autoModalClose', function (e) { e.stopPropagation(); closeModal(); });
        $view.on('click', '#autoCancelBtn', function (e) { e.stopPropagation(); closeModal(); });
        // 遮罩点击：只在「按下与松开都落在遮罩上」时才关，避免从表单里拖选文字、
        // 在遮罩上松手被误判成取消（丢掉刚填的草稿）。
        var modalBackdropDown = false;
        $view.on('mousedown', '#autoModalOverlay', function (e) {
            modalBackdropDown = (e.target === this);
        });
        $view.on('click', '#autoModalOverlay', function (e) {
            if (e.target !== this || !modalBackdropDown) { modalBackdropDown = false; return; }
            modalBackdropDown = false;
            closeModal();
        });
        // Esc 关闭弹层。本处理器绑在 document 上（弹层内焦点可能在任意输入框），
        // 但只在弹层打开时生效；下拉/补全面板展开时先让它们收面板（那一层的 handler 在
        // 本函数之后绑定，故这里必须自己跳过，否则 Esc 会连弹层一起关掉）。
        $(document).on('keydown.autoModal', function (e) {
            if (e.key !== 'Escape') return;
            if (!$('#autoModalOverlay').hasClass('show')) return;
            if ($('#autoFormBody').find('.open').length) return;
            // 弹层之上还有确认框（如「完全访问」二次确认）时，Esc 不得把底下的弹层一起关掉：
            // layer 的确认框自身不响应 Esc，若这里放行，确认框会留在空弹层上成为孤儿。
            if (document.querySelector('.kd-confirm')) return;
            var completeEl = document.getElementById('autoCmdComplete');
            if (completeEl && completeEl.offsetParent !== null) return;
            closeModal();
        });

        // ---- 表单：调度 tab / 星期 / 试跑 / 保存 ----
        $view.on('click', '.scheduled-schedule-tab', function () { switchSchedTab($(this).data('sched')); });
        $view.on('click', '.scheduled-weekday-btn', function () { $(this).toggleClass('active'); });
        $view.on('click', '#autoTriggerBtn', function () {
            if (editId) api('trigger', { taskId: editId }, function () { toast(t('settings.loop.triggered'), 'success'); });
        });
        $view.on('click', '#autoSaveBtn', doSave);

        // ---- 指令输入框：自适应高度（代替原生 resize 手柄）+ 命令补全 ----
        // 两者必须串在同一处理器里：同一宿主同一选择器重复绑 input 会互相覆盖/竞争
        $view.on('input', '#autoPrompt', function () {
            autoGrowPrompt();
            autoCmdCompleteOnInput();
        });

        // ---- 工作空间选择器（局部委托 + stopPropagation） ----
        // 清除按钮必须先于 #autoWsCurrent 处理：它是 current 的子元素，
        // 不阻止冒泡会在清除后紧接着把下拉弹开
        $view.on('click', '#autoWsClear', function (e) {
            e.stopPropagation();
            formState.workspace = '';
            $('#autoWsSelector').removeClass('open');
            renderWorkspaceUI();
        });
        $view.on('click', '#autoWsCurrent', function (e) {
            e.stopPropagation();
            var opening = !$('#autoWsSelector').hasClass('open');
            closeAutoPanels(opening ? 'ws' : null);
            $('#autoWsSelector').toggleClass('open', opening);
            if (opening) keepPanelInView($('#autoWsDropdown'));
        });
        $view.on('click', '#autoWsDropdown .auto-ws-item', function (e) {
            e.stopPropagation();
            formState.workspace = $(this).attr('data-path') || '';
            $('#autoWsSelector').removeClass('open');
            renderWorkspaceUI();
        });
        // 「打开文件夹」（2026-12-17 用户报障「选不了文件夹」）：登记新目录并选为本任务工作空间
        $view.on('click', '#autoWsAddBtn', function (e) {
            e.stopPropagation();
            addWorkspaceFromFolder();
        });

        // ---- 模型选择器：开合/搜索/分组/档位/上下文 chips 全部由公共组件接管 ----
        // （「点开模型下拉时收起工作空间下拉」的互斥由组件 onOpen 回调处理，
        //   组件在按钮点击上 stopPropagation 防被全局收起器关掉，故页面级委托收不到该事件）

        // 视图内空白处点击：收起工作空间下拉（模型选择器由公共组件的 document 级监听收起）
        $view.on('click', function (e) {
            if (!$(e.target).closest('#autoWsSelector').length) $('#autoWsSelector').removeClass('open');
        });

        // 语言切换后重绘当前页
        document.addEventListener('i18n:localeChanged', function () {
            if ($('#automationView').hasClass('active')) {
                // 模型选择器文案由公共组件自行重绘，这里只补工作空间与列表
                if (formMode) {
                    // 弹层开着：只刷新工作空间标签与弹层标题，不重绘表单（否则会丢草稿）
                    renderWorkspaceUI();
                    /* 切语言后权限 / 电脑控制 / 模型按钮的文案长度都变了，托盘可能换行。
                       renderWorkspaceUI 只覆盖了工作空间标签，这里补一次全量重测
                       （ResizeObserver 也会异步兜住，但语言切换是用户看得见的一次跳动，
                       同步量一次可避免「先重叠一帧再弹开」）。 */
                    syncTrayHeightVar();
                    $('#autoModalTitle').text(editId ? t('settings.loop.edit_task') : t('settings.loop.new_task'));
                    $('#autoModalSub').text(t('automation.desc'));
                } else {
                    showList();
                }
            }
        });
    }

    // ===================== 视图入口 =====================

    /** 打开定时任务视图（由左侧栏「定时任务」导航触发；taskId 直接打开对应编辑弹层） */
    function openAutomation(taskId) {
        initEvents();

        // 与聊天/欢迎视图互斥：隐藏它们，显示本视图
        if (typeof window.exitCodeMode === 'function' && window.appMode === 'code') {
            window.exitCodeMode();
        }
        if (typeof window.closeSkills === 'function') window.closeSkills();
        if (typeof window.closeModelSettings === 'function') window.closeModelSettings();
        if (typeof window.closeMemoryView === 'function') window.closeMemoryView();
        if (typeof window.closeUsage === 'function') window.closeUsage();
        $('#welcomeView').hide();
        $('#chatView').removeClass('active');
        $('#automationView').addClass('active');
        $('.main-nav-item').removeClass('active');
        $('#automationNavBtn').addClass('active');

        // 关键：自动化视图既不属于 chat 也不属于 welcome，必须让出 inChatMode。
        // 否则 app-history.selectSession 的 `if (idx===cur && inChatMode) return`
        // 与各处 `if (!inChatMode) switchToChatMode()` 会被短路，
        // 导致从本视图切回聊天时 #chatView 拿不回 .active（主区停留在自动化页 = 白屏）。
        window.inChatMode = false;
        // A hidden chat is no longer an active session view. Release its DOM
        // while background streams continue into the gate, not only after the
        // user happens to open another conversation.
        if (typeof evictInactiveSessions === 'function') evictInactiveSessions();

        // 关掉可能打开的设置浮层（浮层为高 z-index 遮罩，会盖住本视图）
        if (typeof window.closeSettings === 'function') window.closeSettings();
        else if ($('#settingsOverlay').is(':visible')) $('#settingsCloseBtn').trigger('click');

        // 列表始终渲染：弹层盖在上面，关掉弹层就能看到任务列表，不会留在白板
        showList();
        if (taskId) { editId = taskId; showForm(); }
    }

    /** 离开定时任务视图（切回聊天/欢迎/Code 时由对应切换函数调用） */
    function closeAutomation() {
        closeModal();   // 弹层若开着先收掉，否则下次进入会带着旧草稿直接弹出
        if (autoSelector) { autoSelector.destroy(); autoSelector = null; }
        $('#automationView').removeClass('active');
        $('#automationNavBtn').removeClass('active');
    }

    /* 项目登记表变更（侧栏重命名 / 新增 / 移除）：作废缓存并重拉，
       已打开的自动化页（任务卡标签 / 表单工作空间按钮）即时跟上新显示名。 */
    document.addEventListener('projects:changed', function () {
        formState.projectsLoaded = false;
        loadProjects(function () {
            if (!$('#automationView').hasClass('active')) return;
            if (formMode) renderWorkspaceUI();
            else showList();
        });
    });

    window.openAutomation = openAutomation;
    window.closeAutomation = closeAutomation;
    window.isAutomationOpen = function () { return $('#automationView').hasClass('active'); };
})();
