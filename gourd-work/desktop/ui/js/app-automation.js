/* app-automation.js — 定时任务（原「自动化」）独立主视图
 *
 * 由 settings 浮层的「定时任务」tab 迁移而来（原 app-settings-loop.js）：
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
           **三态**，`null` 与 `[]` 语义不同，绝不能合并：
             · null = 任务从未设置过选集 → 内核沿用历史行为「放行全部已启用连接器」
                     （桌面端此前根本没有这个入口，老任务全是这一态；编辑它们时若默默
                     收窄成「一个都不给」就是静默改行为）；
             · []   = 显式选集，且一个连接器都不给（与聊天页「默认不启用」一致）；
             · [..] = 只放行勾选的这些。
           用户一旦勾选/取消任何一项就从 null 转成显式数组；「全部可用」按钮把它放回 null。 */
        mcpServers: null,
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

    /* ===== 右侧栏「运行记录」状态（2026-12-16）=====
     * 之前定时任务没有「每次执行」的概念：点「查看执行对话」直接跳聊天页打开 runtime
     * 会话，同一任务的历次执行全堆在同一个会话内容区里 → 用户报障「所有会话展示在一个
     * 会话内容区」。现在右栏一条 = 一次执行（runId），点开看那一次的详情。
     *
     * runsTaskId    : 右栏当前展示的任务 id。**同时就是列表里的「选中任务」** —— 卡片高亮
     *                 与右栏内容必须同源，拆成两个变量必然出现「高亮的不是右栏那个」。
     *                 空串 = 右栏收起。
     * runsDetailRunId: 非空 = 右栏正在看某一次执行的详情（空 = 列表态）。
     * runsCache     : 最近一次 /loop/history 的 data（列表 + running + sessionId）。
     * runsSeq       : 请求序号。快速连点不同任务时晚到的旧响应必须丢弃，否则右栏会展示
     *                 上一个任务的记录（看着像「点了没反应/串了」）。
     * runsPollTimer : 任务运行中时的刷新定时器（只在列表态轮询，不打断正在读的详情）。 */
    var runsTaskId = '';
    var runsTaskName = '';
    var runsTaskRoot = '';
    var runsDetailRunId = '';
    var runsLegacyRow = null;     // 老格式记录（无 runId）本地展开时留住那一条，语言切换重绘要用
    var runsCache = null;
    var runsSeq = 0;
    var runsPollTimer = null;
    var runsLastRunning = null;   // 上一次 /loop/history 的 running（null = 还没查过）；用于跑完/开跑时同步左侧任务卡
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
        // list / get / history / run 在后端是 @Get 映射，用 POST 打会 405（方法白名单），必须走 GET
        var isGet = (action === 'list' || action === 'get' || action === 'history' || action === 'run');
        var sessionId = sid();
        if (!sessionId) {
            if (cb) cb(null);
            return;
        }
        $.ajax({
            url: '/web/chat/loop/' + action,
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

    // ===================== 右侧栏：运行记录 =====================
    //
    // 数据源两个端点（内核 loop_api.rs）：
    //   GET /web/chat/loop/history?sessionId&taskId → 轻量索引列表（新的在前）+ running
    //   GET /web/chat/loop/run?sessionId&taskId&runId → 那一次执行的完整产物
    // 列表只搬索引（摘要），点开某一次才取详情（答复全文 + 工具步骤），
    // 一个跑了几十次的任务不会因为「每次答复都很长」把右栏拖死。

    /** 一次执行的时刻：同年只显示「月-日 时:分」，跨年带年份 */
    function formatRunTime(iso) {
        if (!iso) return '';
        try {
            var d = new Date(iso);
            if (isNaN(d.getTime())) return iso;
            var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
            var md = p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
            return d.getFullYear() === new Date().getFullYear() ? md : (d.getFullYear() + '-' + md);
        } catch (e) { return iso; }
    }

    /** 耗时：1h3m / 3m12s / 42s / 4.2s（跨语言可读，不引 i18n 数字单位） */
    function formatRunDuration(ms) {
        var secs = Math.max(0, (ms || 0) / 1000);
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

    /** 三档状态文案（内核 status 字段：completed / interrupted / error；running 是前端占位） */
    function runStatusLabel(status) {
        if (status === 'completed') return t('automation.runs.status_completed');
        if (status === 'error') return t('automation.runs.status_error');
        if (status === 'running') return t('automation.runs.status_running');
        return t('automation.runs.status_interrupted');
    }

    /** 老记录没有 status 字段（本版本之前只有 completed / result）：按 completed 还原 */
    function runStatusOf(x) {
        if (!x) return 'interrupted';
        if (x.status) return x.status;
        return x.completed ? 'completed' : 'interrupted';
    }

    function $runsBody() { return $('#autoRunsBody'); }

    function stopRunsPoll() {
        if (runsPollTimer) { clearTimeout(runsPollTimer); runsPollTimer = null; }
    }

    /** 任务运行中：4 秒后再拉一次索引（只在列表态轮询，不打断用户正在读的详情） */
    function scheduleRunsPoll() {
        stopRunsPoll();
        runsPollTimer = setTimeout(function () {
            runsPollTimer = null;
            if (!runsTaskId || !$('#autoRunsPanel').hasClass('show')) return;
            // 【codereview 2026-12-17】离开本视图后不得继续轮询。
            // closeAutomation() 只停掉「当时已存在」的那个定时器；在途的 /loop/history
            // 响应回来后仍会走到 loadRuns 回调末尾的 scheduleRunsPoll() 重新挂上 ——
            // 于是用户已经在聊天页了，每 4 秒还在打一次 loop/history、并往隐藏的右栏写 DOM。
            // 面板的 .show 在离开视图时并不会被清掉（openAutomation 还要靠它恢复右栏），
            // 所以这里必须单独判视图是否仍在前台。
            if (!$('#automationView').hasClass('active')) return;
            if (runsDetailRunId) return;
            loadRuns();
        }, 4000);
    }

    function markSelectedTaskCard() {
        if (!runsTaskId) return;
        $('.auto-task-item').each(function () {
            $(this).toggleClass('selected', $(this).attr('data-id') === runsTaskId);
        });
    }

    /** 打开右栏并展示某任务的运行记录（同一次点击里右栏与选中态同源切换） */
    function openRunsPanel(taskId, taskName, taskRoot) {
        runsTaskId = taskId;
        runsTaskName = taskName || '';
        runsTaskRoot = taskRoot || '';
        runsDetailRunId = '';
        runsLegacyRow = null;
        runsCache = null;
        runsLastRunning = null;
        $('#autoRunsPanel').addClass('show');
        $('#autoRunsBack').prop('hidden', true);
        $('#autoRunsTitle').text(runsTaskName || t('automation.runs.title'));
        $runsBody().html('<div class="auto-runs-empty">' + escapeHtml(t('settings.loop.loading')) + '</div>');
        markSelectedTaskCard();
        loadRuns();
    }

    function closeRunsPanel() {
        runsTaskId = '';
        runsTaskName = '';
        runsTaskRoot = '';
        runsDetailRunId = '';
        runsLegacyRow = null;
        runsCache = null;
        runsLastRunning = null;
        stopRunsPoll();
        $('#autoRunsPanel').removeClass('show');
        $('.auto-task-item').removeClass('selected');
    }

    /** 点任务卡 / 点「运行记录」按钮：右栏切到该任务；再点同一个任务 = 刷新一次 */
    function selectTaskForRuns(taskId, $card) {
        if (!taskId) return;
        if (runsTaskId === taskId && $('#autoRunsPanel').hasClass('show')) {
            runsDetailRunId = '';
            runsLegacyRow = null;
            loadRuns();
            return;
        }
        var name = $card && $card.length ? $card.find('.auto-task-name').text() : '';
        var root = $card && $card.length ? ($card.attr('data-root') || '') : '';
        openRunsPanel(taskId, name, root);
    }

    /** 拉运行记录索引（列表态渲染列表；详情态只更新缓存，不顶掉正在看的内容） */
    function loadRuns() {
        var taskId = runsTaskId;
        if (!taskId) return;
        var seq = ++runsSeq;
        api('history', { taskId: taskId }, function (r) {
            // 竞态：晚到的旧响应（用户已经点了别的任务）直接丢弃
            if (seq !== runsSeq || taskId !== runsTaskId) return;
            if (!r || r.code !== 200 || !r.data) {
                stopRunsPoll();
                // 【codereview 2026-12-17】任务已不存在（内核在「目标达成 / 跑满轮次」时会
                // 自动 remove 任务，连同它的运行记录目录一起删掉）：这时再显示「运行记录
                // 加载失败」是误导 —— 用户看到的其实是「任务成功收尾后被内核收走了」。
                // 收起右栏并按服务端刷新左侧列表（那张卡此时也已经不在了）。
                if (r && r.code === 404) {
                    closeRunsPanel();
                    if ($('#automationView').hasClass('active')) showList();
                    return;
                }
                // 已经有列表时（轮询中的一次抖动）不要把列表整页换成错误页：保留已拿到的
                // 执行记录，只是不再继续轮询（移动端 app-loop-runs-sheet 同口径）。否则一次
                // 网络抖动就把右栏清空，而轮询又已经停了 —— 用户得手动再点一次任务卡。
                var hasList = !!(runsCache && runsCache.runs && runsCache.runs.length);
                if (!runsDetailRunId && !hasList) {
                    $runsBody().html('<div class="auto-runs-empty">' + escapeHtml(t('automation.runs.load_failed')) + '</div>');
                }
                return;
            }
            runsCache = r.data;
            if (!runsDetailRunId) renderRunsList();
            // running 由内核在 /loop/history 里实时给（loop/list 的 running 也是同一份）：
            // 状态一翻转就把左侧任务卡刷一遍，否则卡片会停在「运行中」不动（跑完了还显示
            // 运行中），或者反过来跑起来了还写「就绪」——右栏与左卡必须是同一个事实。
            var runningNow = !!runsCache.running;
            // 【codereview 2026-12-17】视图已切走时既不重绘左侧列表、也不再续上轮询：
            // 这一条响应可能是离开视图**之前**发出去的，回来时用户早已在别的页面。
            var viewActive = $('#automationView').hasClass('active');
            if (viewActive && runsLastRunning !== null && runsLastRunning !== runningNow) showList();
            runsLastRunning = runningNow;
            if (runsCache.running && viewActive) scheduleRunsPoll();
            else stopRunsPoll();
        });
    }

    function runItemHtml(x, idx) {
        var status = runStatusOf(x);
        var runId = x.runId || '';
        var summary = x.summary || x.result || '';
        // 摘要为空（中断/出错没有正文）→ 兜底文案，绝不留一张空白卡
        if (!summary) summary = t('automation.runs.no_result');
        var iter = x.iteration ? t('automation.runs.iteration', [x.iteration]) : '';
        // data-idx：老格式索引条目没有 runId，点它得靠下标从 runsCache 里回取这条记录
        // （空 runId 交给 /loop/run 只会回最新一条 —— 点 A 显示 B）
        var h = '<div class="auto-run-item" data-run="' + escapeHtml(runId) + '" data-idx="' + (idx || 0)
            + '" title="' + escapeHtml(t('automation.runs.open')) + '">';
        h += '<div class="auto-run-item-head">';
        h += '<span class="auto-run-time">' + escapeHtml(formatRunTime(x.time || x.finishedAt || x.startedAt || '')) + '</span>';
        if (iter) h += '<span class="auto-run-iter">' + escapeHtml(iter) + '</span>';
        h += '<span class="auto-run-badge ' + escapeHtml(status) + '">' + escapeHtml(runStatusLabel(status)) + '</span>';
        h += '</div>';
        h += '<div class="auto-run-summary">' + escapeHtml(summary) + '</div>';
        if (x.durationMs) {
            h += '<div class="auto-run-dur">' + escapeHtml(t('automation.runs.duration', [formatRunDuration(x.durationMs)])) + '</div>';
        }
        h += '</div>';
        return h;
    }

    function renderRunsList() {
        runsDetailRunId = '';
        runsLegacyRow = null;
        $('#autoRunsBack').prop('hidden', true);
        $('#autoRunsTitle').text(runsTaskName || t('automation.runs.title'));
        var data = runsCache || {};
        var runs = data.runs || [];
        var html = '';
        // 运行中的占位卡：从「手动触发」到「内核落索引」中间有几秒，没有这张卡右栏看着像没反应
        if (data.running) {
            html += '<div class="auto-run-item" data-run="">';
            html += '<div class="auto-run-item-head">';
            html += '<span class="auto-run-time">' + escapeHtml(t('automation.runs.just_now')) + '</span>';
            html += '<span class="auto-run-badge running">' + escapeHtml(t('automation.runs.status_running')) + '</span>';
            html += '</div>';
            html += '<div class="auto-run-summary">' + escapeHtml(t('automation.runs.running_hint')) + '</div>';
            html += '</div>';
        }
        if (!runs.length && !data.running) {
            html += '<div class="auto-runs-empty">' + escapeHtml(t('automation.runs.empty')) + '</div>';
        }
        for (var i = 0; i < runs.length; i++) html += runItemHtml(runs[i], i);
        $runsBody().html(html);
    }

    /** 详情态的人工标记：老记录没有 runId，用它表示「本地展开、不要去请求 /loop/run」 */
    var LEGACY_RUN_MARK = '#local';

    /**
     * 老格式索引条目（本版本之前落的记录：只有 result，没有 runId、没有 runs/<runId>.json）。
     * 空 runId 交给 /loop/run 只会回「最新一条」—— 用户点第 3 条却看到第 1 条的内容。
     * 整段答复就在索引的 result 里，直接本地展开，不发请求。
     */
    function openLegacyRunDetail(row) {
        if (!runsTaskId || !row) return;
        runsDetailRunId = LEGACY_RUN_MARK;
        runsLegacyRow = row;
        $('#autoRunsBack').prop('hidden', false);
        renderRunDetail(row);
    }

    /** 点开某一次执行 → 换掉右栏内容（标题换成「第 N 次执行」，返回箭头露出） */
    function openRunDetail(runId) {
        if (!runsTaskId || !runId) return;
        if (runId === LEGACY_RUN_MARK) return; // 人工标记：本地展开，不得发请求
        runsLegacyRow = null;
        runsDetailRunId = runId;
        $('#autoRunsBack').prop('hidden', false);
        $runsBody().html('<div class="auto-runs-empty">' + escapeHtml(t('settings.loop.loading')) + '</div>');
        var taskId = runsTaskId;
        api('run', { taskId: taskId, runId: runId }, function (r) {
            if (taskId !== runsTaskId || runsDetailRunId !== runId) return;
            if (!r || r.code !== 200 || !r.data) {
                // 【codereview 2026-12-17】404 重试永远不会成功，各自有不同收尾：
                //  · 任务已被内核移除（目标达成 / 跑满轮次，连运行记录目录一起删）→ 收起右栏
                //    并按服务端刷新列表（那张卡此时也已经不在了）；
                //  · 这一次执行已被挤出索引（详情文件被 prune 删掉）→ 退回列表重拉一次。
                // 旧实现一律显示「本次运行详情加载失败」，用户只会对着一张永远重试不出来的
                // 错误页（与 loadRuns 的 404 处理同口径）。
                if (r && r.code === 404) {
                    var goneTask = (r.description || '') === 'Task not found';
                    if (goneTask) {
                        closeRunsPanel();
                        if ($('#automationView').hasClass('active')) showList();
                    } else {
                        runsDetailRunId = '';
                        runsLegacyRow = null;
                        loadRuns();
                    }
                    return;
                }
                $runsBody().html('<div class="auto-runs-empty">' + escapeHtml(t('automation.runs.detail_failed')) + '</div>');
                return;
            }
            renderRunDetail(r.data);
        });
    }

    function renderRunDetail(x) {
        var status = runStatusOf(x);
        var iter = x.iteration ? t('automation.runs.iteration', [x.iteration]) : '';
        $('#autoRunsTitle').text(iter || t('automation.runs.title'));
        var h = '<div class="auto-run-detail">';
        h += '<div class="auto-run-detail-meta">';
        h += '<span class="auto-run-badge ' + escapeHtml(status) + '">' + escapeHtml(runStatusLabel(status)) + '</span>';
        var when = formatRunTime(x.time || x.finishedAt || x.startedAt || '');
        if (when) h += '<span>' + escapeHtml(when) + '</span>';
        if (x.durationMs) h += '<span>' + escapeHtml(t('automation.runs.duration', [formatRunDuration(x.durationMs)])) + '</span>';
        if (x.modelName) h += '<span>' + escapeHtml(x.modelName) + '</span>';
        if (x.goalAchieved) h += '<span>' + escapeHtml(t('automation.runs.goal_achieved')) + '</span>';
        h += '</div>';

        var prompt = x.prompt || '';
        if (prompt) {
            h += '<div><div class="auto-run-section-title">' + escapeHtml(t('automation.runs.prompt')) + '</div>';
            h += '<div class="auto-run-prompt">' + escapeHtml(prompt) + '</div></div>';
        }

        var answer = x.answer || x.result || '';
        h += '<div><div class="auto-run-section-title">' + escapeHtml(t('automation.runs.result')) + '</div>';
        if (answer) {
            // 与聊天页同一套 Markdown 渲染（renderMd，app-ui.js 全局）：代码块/表格/列表都可读
            h += '<div class="auto-run-md">' + (typeof renderMd === 'function' ? renderMd(answer) : escapeHtml(answer)) + '</div>';
        } else {
            // 中断/出错：没有答复正文，把内核给的错误原因顶上来（没有就写「未产出结果」）
            h += '<div class="auto-runs-empty">' + escapeHtml(x.error || t('automation.runs.no_result')) + '</div>';
        }
        h += '</div>';

        // 工具步骤只在新格式记录上有（runs/<runId>.json）；老格式索引条目根本没落过它，
        // 写「本次执行没有工具调用」是不实陈述 → 整段藏掉（移动端同口径）
        if (x.runId) {
            var steps = x.steps || [];
            h += '<div><div class="auto-run-section-title">' + escapeHtml(t('automation.runs.steps', [steps.length])) + '</div>';
            if (!steps.length) {
                h += '<div class="auto-runs-empty">' + escapeHtml(t('automation.runs.steps_empty')) + '</div>';
            } else {
                for (var i = 0; i < steps.length; i++) {
                    var st = steps[i] || {};
                    var ok = st.ok !== false;
                    h += '<div class="auto-run-step' + (ok ? '' : ' failed') + '">';
                    h += '<span class="auto-run-step-dot"></span>';
                    h += '<span class="auto-run-step-name">' + escapeHtml(st.tool || '') + '</span>';
                    h += '<span class="auto-run-step-sum">' + escapeHtml(st.summary || '') + '</span>';
                    h += '</div>';
                }
            }
            h += '</div>';
        }

        var sessId = x.sessionId || (runsCache && runsCache.sessionId) || '';
        if (sessId) {
            // 完整执行轨迹（工具卡片 / 待办 / 文件变更）仍在会话里：需要细看时从这里跳过去
            h += '<button class="auto-run-open-chat" id="autoRunOpenChat" type="button" data-sid="' + escapeHtml(sessId)
                + '" data-root="' + escapeHtml(runsTaskRoot || '') + '">'
                + escapeHtml(t('automation.runs.open_chat')) + '</button>';
        }
        h += '</div>';
        $runsBody().html(h);
    }

    // ===================== 定时任务模板 =====================
    // cron 采用 Quartz 星期号（1=SUN..7=SAT），与 fillForm 的反解析口径一致：
    //   形式 "0 m H ? * DAYS" 会被识别为 daily 模式并回填时间/星期。

    var TEMPLATES = [
        {
            key: 'standup',
            cron: '0 0 9 ? * 2,3,4,5,6',
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>'
        },
        {
            key: 'risk',
            cron: '0 0 10 ? * *',
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>'
        },
        {
            key: 'release',
            cron: '0 0 17 ? * 6',
            icon: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>'
        },
        {
            key: 'docsync',
            // Quartz 星期号 1=SUN..7=SAT：5=THU（周四）。切勿写 4（=周三），
            // 否则与 locale 里 automation.tpl.docsync.sched（每周四）矛盾且实际在周三执行
            cron: '0 0 15 ? * 5',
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
    // 注意：界面星期为 1=MON..7=SUN，Quartz 为 1=SUN..7=SAT，双向转换逻辑与旧实现保持完全一致，
    // 否则历史任务的星期显示会错位。

    function buildCron(activeTab) {
        if (activeTab === 'cron') {
            return $('#autoCron').val().trim();
        }
        if (activeTab === 'daily') {
            var time = $('#autoDailyTime').val() || '09:00';
            var parts = time.split(':');
            var h = parseInt(parts[0]) || 0;
            var m = parseInt(parts[1]) || 0;
            var selectedDays = [];
            $('#autoWeekdays .loop-weekday-btn.active').each(function () {
                var d = parseInt($(this).data('day'));
                if (d >= 1 && d <= 7) {
                    var quartzDay = d === 7 ? 1 : (d + 1);
                    selectedDays.push(quartzDay);
                }
            });
            selectedDays.sort(function (a, b) { return a - b; });
            var daysStr = (selectedDays.length === 7 || selectedDays.length === 0) ? '*' : selectedDays.join(',');
            return '0 ' + m + ' ' + h + ' ? * ' + daysStr;
        }
        // interval
        var num = parseInt($('#autoInterval').val()) || 5;
        var mins = formState.intervalUnit === 'h' ? num * 60 : num;
        var days = [];
        $('#autoIntervalWeekdays .loop-weekday-btn.active').each(function () {
            var d = parseInt($(this).data('day'));
            if (d >= 1 && d <= 7) {
                var qd = d === 7 ? 1 : (d + 1);
                days.push(qd);
            }
        });
        days.sort(function (a, b) { return a - b; });
        var dStr = (days.length === 7 || days.length === 0) ? '*' : days.join(',');
        return '0 */' + mins + ' * ? * ' + dStr;
    }

    function switchSchedTab(tab) {
        var $root = $c();
        $root.find('.loop-schedule-tab').removeClass('active');
        $root.find('.loop-schedule-tab[data-sched="' + tab + '"]').addClass('active');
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
                // 列表整块重建会把 .selected 冲掉：右栏开着时按 runsTaskId 重新点亮选中卡
                // （同时也让「列表刷新后右栏内容与高亮不同源」这种错位不可能发生）。
                markSelectedTaskCard();
            });
        });
    }

    function taskCardHtml(x) {
        var statusText = x.cancelled ? t('settings.loop.status_cancelled')
            : (!x.enabled ? t('settings.loop.status_disabled')
                : (x.running ? t('settings.loop.status_running') : t('settings.loop.status_ready')));
        var statusClass = x.cancelled ? 'cancelled' : (!x.enabled ? 'disabled' : (x.running ? 'running' : 'ready'));
        var scheduleText = x.cron
            ? t('settings.loop.cron_format', [x.cron])
            : t('settings.loop.interval_format', [x.intervalMinutes]);
        var toggleIcon = x.enabled
            ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>'
            : '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5,3 19,12 5,21"/></svg>';

        // data-root = 归属工作空间（右栏里「在对话中查看」跳转要用它拉历史消息）；
        // selected = 右栏当前展示的就是这个任务的运行记录（与右栏内容同源，见 runsTaskId 注释）
        var h = '<div class="auto-task-item' + (runsTaskId === x.id ? ' selected' : '') + '" data-id="'
            + escapeHtml(x.id) + '" data-root="' + escapeHtml(toSelection(x.workspace)) + '">';
        h += '<div class="auto-task-row">';
        h += '<span class="auto-task-dot ' + statusClass + '"></span>';
        h += '<span class="auto-task-name">' + escapeHtml(x.name || ('#' + x.id)) + '</span>';
        h += '<span class="auto-task-schedule">' + escapeHtml(scheduleText) + '</span>';
        h += '<span class="auto-task-status ' + statusClass + '">' + escapeHtml(statusText) + '</span>';
        h += '<div class="auto-task-actions">';
        // 「运行记录」按钮（2026-12-16）：以前这里是「查看执行对话」——点开直接跳进聊天页的
        // runtime 会话，同一任务的历次执行全混在一个会话内容区。现在改成在右侧栏按「每次
        // 执行」列出来，点哪条看哪条；要细看完整轨迹再从详情里跳会话。
        h += '<button class="auto-task-btn auto-act" data-action="runs" data-id="' + escapeHtml(x.id) + '" title="'
            + escapeHtml(t('automation.runs.view')) + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg></button>';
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
            // 连接器 / 电脑控制：新建一律回到「未设置」——连接器 null = 内核沿用历史行为
            // （全部已启用连接器），电脑控制永远默认关（默认必须安全）。
            formState.mcpServers = null;
            formState.computerUse = false;
        }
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
            wHtml += '<button type="button" class="loop-weekday-btn active" data-day="' + (d + 1) + '">' + escapeHtml(days[d]) + '</button>';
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
        html += '<div class="loop-schedule-tabs">';
        html += '<button type="button" class="loop-schedule-tab active" data-sched="daily">' + escapeHtml(t('settings.loop.daily')) + '</button>';
        html += '<button type="button" class="loop-schedule-tab" data-sched="interval">' + escapeHtml(t('settings.loop.interval')) + '</button>';
        html += '<button type="button" class="loop-schedule-tab" data-sched="cron">' + escapeHtml(t('settings.loop.loop_cron')) + '</button>';
        html += '</div>';

        html += '<div id="autoSchedDaily" class="auto-sched-pane">';
        html += '<input type="text" id="autoDailyTime" class="auto-input auto-input-sm" value="09:00" placeholder="' + escapeHtml(t('settings.loop.daily_time_placeholder')) + '"/>';
        html += '<div class="loop-weekdays" id="autoWeekdays">' + wHtml + '</div>';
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
        html += '<div class="loop-weekdays" id="autoIntervalWeekdays">' + wHtml + '</div>';
        html += '</div>';

        html += '<div id="autoSchedCron" class="auto-sched-pane" style="display:none">';
        html += '<input type="text" id="autoCron" class="auto-input" placeholder="0 */5 * * * ?"/>';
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
           清单一律**等用户真的展开面板才拉**（与聊天页 picker 同口径），这里只把
           已有状态画出来：新建态 = 连接器未设置（标签无数字）+ 电脑控制关。 */
        renderAutoConnectorLabel();
        renderComputerUI();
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

    /** 模板预填：写入名称/指令，并把 cron 交给 fillForm 同一套反解析，避免两套调度回填逻辑 */
    function applyTemplate(key) {
        var tp = templateByKey(key);
        if (!tp) return;
        var base = 'automation.tpl.' + tp.key + '.';
        $('#autoName').val(t(base + 'name'));
        $('#autoPrompt').val(t(base + 'prompt'));
        autoGrowPrompt();
        applySchedule({ cron: tp.cron });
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
     *  @param $panel 浮层面板（不含触发按钮） */
    function keepPanelInView($panel) {
        var body = document.getElementById('autoFormBody');
        if (!body || !$panel || !$panel.length) return;
        var br = body.getBoundingClientRect();
        var pr = $panel[0].getBoundingClientRect();
        if (!pr.height) return;                       // 面板没展开，量不到
        var over = Math.round(br.top - pr.top);        // >0 = 顶部被裁
        if (over <= 0) return;
        // 上推留 8px 余量；scrollTop 不会被 clamp 成负数
        body.scrollTop = Math.max(0, body.scrollTop - (over + 8));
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
        });
    }

    /** 菜单项标签：显式选集显示「连接器 · N」；null（未设置 = 全部可用）不加数字。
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

    /* 【2026-12-17 用户拍板「两页完全一致，统一按照对话的那个」】
       原先任务页的连接器面板比聊天页多两样：顶部一行状态说明（null=全部可用 / 已选），
       以及 footer 的「全部可用」按钮 —— 这正是用户看到的「连接器展示和外面的不一样」。
       骨架收进公共组件后两页同一份，这两样一并移除。
       ⚠ 语义没有丢：null（未设置 = 内核放行全部已启用连接器）与 []（一个都不给）在
       **保存口径**上仍然严格区分（见 doSave 的 mcpServers 分支与 fillForm），
       只是不再在面板里画额外 UI；面板形态与聊天页完全一致。 */
    function toggleAutoConnector(name) {
        if (!name) return;
        // 从「未设置」起，第一次勾选/取消都转成显式选集（null → [] 再操作），
        // 语义从此明确，不再依赖「历史行为」。
        var picked = Array.isArray(formState.mcpServers) ? formState.mcpServers.slice() : [];
        var idx = picked.indexOf(name);
        if (idx >= 0) picked.splice(idx, 1);
        else picked.push(name);
        formState.mcpServers = picked;
        renderAutoConnectorLabel();
        renderAutoConnectorList();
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
        /* 连接器选集：必须区分「没这个键 / null」（未设置 → 内核沿用全开历史行为）与
           「显式数组（含空数组 = 一个都不给）」。老任务没有 mcpServers 键 → null，
           此时若默认成 [] 就等于把历史任务悄悄改成「一个连接器都不给」。 */
        formState.mcpServers = Array.isArray(x.mcpServers) ? x.mcpServers.slice() : null;
        // 电脑控制：缺省 / false 一律关（默认必须安全）
        formState.computerUse = x.computerUse === true;
        renderSelects();
        renderWorkspaceUI();
        renderAccessUI();
        renderAutoConnectorLabel();
        renderComputerUI();
        // 旧附件回填（无本地字节：chip 显示图标 + 名称 + 大小，删除 = 从保留清单移除）
        restoreAutoAttachments(x);
        refreshAutoSelector();

        applySchedule(x);
    }

    /** 调度回填（编辑与模板共用）：{intervalMinutes, cron} */
    function applySchedule(x) {
        if (x.intervalMinutes && !x.cron) {
            switchSchedTab('interval');
            applyIntervalMinutes(x.intervalMinutes);
            return;
        }
        if (!x.cron) return;
        var parts = x.cron.split(' ');
        // interval 格式: "0 */M * ? * DAYS"（新）或 "0 */M * * DAYS ?"（旧）
        var isIntervalLike = parts.length === 6 && parts[0] === '0' && parts[1].indexOf('*/') === 0
            && (parts[3] === '?' || parts[5] === '?');
        if (isIntervalLike) {
            switchSchedTab('interval');
            applyIntervalMinutes(parseInt(parts[1].substring(2)) || 5);
            var daysPart = parts[3] === '?' ? parts[5] : parts[4];
            applyWeekdays('#autoIntervalWeekdays', daysPart);
            return;
        }
        var isDailyLike = parts.length === 6 && parts[0] === '0' && parts[3] === '?';
        if (isDailyLike) {
            switchSchedTab('daily');
            $('#autoDailyTime').val(('0' + parts[2]).slice(-2) + ':' + ('0' + parts[1]).slice(-2));
            applyWeekdays('#autoWeekdays', parts[5]);
        } else {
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

    /** Quartz(1=SUN..7=SAT) → 界面(1=MON..7=SUN) */
    function applyWeekdays(containerSel, daysPart) {
        if (!daysPart || daysPart === '*') return;
        var $btns = $(containerSel + ' .loop-weekday-btn');
        $btns.removeClass('active');
        var arr = daysPart.split(',');
        for (var i = 0; i < arr.length; i++) {
            var qd = parseInt(arr[i]);
            if (!isNaN(qd)) {
                var uiDay = qd === 1 ? 7 : (qd - 1);
                $(containerSel + ' .loop-weekday-btn[data-day="' + uiDay + '"]').addClass('active');
            }
        }
    }

    // ===================== 保存 =====================

    /**
     * multipart 提交（loop/add 与 loop/update）。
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
            url: '/web/chat/loop/' + action,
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
        var activeTab = $c().find('.loop-schedule-tab.active').data('sched');
        var cronVal = buildCron(activeTab);
        if (!cronVal) { showFormError(t('settings.loop.please_fill_time'), 'autoCron'); return; }

        var intervalVal = null;
        if (activeTab === 'interval') {
            var num = parseInt($('#autoInterval').val()) || 5;
            intervalVal = formState.intervalUnit === 'h' ? num * 60 : num;
        }

        $saveBtn.prop('disabled', true).text(t('settings.loop.saving'));

        // 不提交已移除的轮次上限字段：LoopUpdateForm 为 optional patch，缺参保留既有值。
        // 空串在后端 LoopTask 会归一为 null（= 跟随默认），故更新时也能清除已有选择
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
            /* 连接器选集（2026-12-17）：必须区分「未设置」与「显式空选集」，两者语义相反：
               · null（任务从未设置过 / 用户点「全部可用」）→ 不传 → 内核沿用「放行全部已启用连接器」；
               · []（用户一个都没勾）→ 传 "[]" → 内核一个连接器都不给；
               · [..] → 只放行这些。
               apiPostForm 对 null 不 append，正好落在「add 缺字段 = None」；update 侧
               `mcpServers` 字段缺失 = 不改，所以编辑老任务（null）不会悄悄收窄它的能力。 */
            mcpServers: Array.isArray(formState.mcpServers) ? JSON.stringify(formState.mcpServers) : null,
            // 电脑控制：显式传 true/false（内核 fail-closed，只认明确真值）
            computerUse: formState.computerUse === true ? 'true' : 'false'
        };

        var generation = formGeneration;
        var taskId = editId;
        var action = taskId ? 'update' : 'add';
        if (taskId) {
            params.taskId = taskId;
            /* 编辑态必须**显式**表达「未设置」：update 的 `mcpServers` 字段缺失 = 不改，
               而用户可能刚把选集改回「全部可用」（null）。此时发空串 → 内核写 null，
               语义正好等于「放行全部已启用连接器」，对老任务（本来就是 null）幂等。 */
            if (params.mcpServers === null) params.mcpServers = '';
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
                        // 右栏正开着这个任务：立刻刷一次（后面 running=true 会接管成轮询），
                        // 否则用户点了「手动触发」右栏一动不动，看着像没生效。
                        if (runsTaskId === id) loadRuns();
                    }
                });
            } else if (action === 'remove') {
                var run = function () {
                    api('remove', { taskId: id }, function (r) {
                        if (r && r.code === 200) {
                            toast(t('settings.loop.deleted'), 'success');
                            // 删掉的正是右栏在看的任务 → 收起右栏，别留着一份「已删除任务」的记录
                            if (runsTaskId === id) closeRunsPanel();
                            showList();
                        }
                    });
                };
                // layConfirm 内置无 layer 兜底（app-base.js），不再回落原生 confirm
                if (typeof window.layConfirm === 'function') window.layConfirm(t('settings.loop.confirm_delete'), run);
            } else if (action === 'edit') {
                editId = id;
                showForm();
            } else if (action === 'runs') {
                // 「运行记录」：右栏按「每次执行」列出来（不再跳聊天页把历次执行混成一个会话）
                selectTaskForRuns(id, $(this).closest('.auto-task-item'));
            }
        });

        // ---- 运行记录右栏（2026-12-16） ----
        // 点任务卡空白处 = 选中该任务并在右栏看它的运行记录；点卡片上的图标按钮不算
        // （它们各有独立动作：编辑/删除/触发/运行记录）。
        $view.on('click', '.auto-task-item', function (e) {
            if ($(e.target).closest('.auto-task-btn').length) return;
            selectTaskForRuns($(this).attr('data-id') || '', $(this));
        });
        $view.on('click', '#autoRunsClose', function (e) { e.stopPropagation(); closeRunsPanel(); });
        // 返回：详情 → 列表（重新拉一次索引，进详情期间可能又跑完一次）
        $view.on('click', '#autoRunsBack', function (e) {
            e.stopPropagation();
            if (!runsTaskId) return;
            runsDetailRunId = '';
            runsLegacyRow = null;
            loadRuns();
        });
        // 点某一次执行 → 在右栏原地展示那一次的内容
        $view.on('click', '.auto-run-item', function (e) {
            e.stopPropagation();
            var rid = $(this).attr('data-run') || '';
            if (rid) { openRunDetail(rid); return; }
            // 没有 runId 的条目分两种：运行中占位卡（runsCache 里没它）和
            // 老格式索引记录（有 data-idx）—— 后者本地展开，别做成「点了没反应」
            var idx = parseInt($(this).attr('data-idx') || '', 10);
            var rows = (runsCache && runsCache.runs) || [];
            if (!isNaN(idx) && rows[idx]) openLegacyRunDetail(rows[idx]);
        });
        // 详情里的「在对话中查看」：完整执行轨迹（工具卡片/待办/文件变更）仍在会话里
        $view.on('click', '#autoRunOpenChat', function (e) {
            e.stopPropagation();
            var sessId = $(this).attr('data-sid');
            var sessRoot = $(this).attr('data-root') || '';
            if (!sessId || typeof window.openSessionById !== 'function') return;
            // 提示条不再由这里注入任务定义参数：任务可能被删除/编辑，定义值 ≠ 本轮实际生效值。
            // 恢复改由 app-history.js refreshSessionModel → /web/chat/loop-run 取证端点统一负责
            // （刷新后/任意入口打开执行会话都能恢复，数据源是会话快照里的本轮生效值）。
            window.openSessionById(sessId, runsTaskName, sessRoot);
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
        $view.on('click', '.loop-schedule-tab', function () { switchSchedTab($(this).data('sched')); });
        $view.on('click', '.loop-weekday-btn', function () { $(this).toggleClass('active'); });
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
                    $('#autoModalTitle').text(editId ? t('settings.loop.edit_task') : t('settings.loop.new_task'));
                    $('#autoModalSub').text(t('automation.desc'));
                } else {
                    showList();
                    // 右栏文案也跟着换：列表态重新拉索引，详情态重新取那一次的详情
                    if (runsTaskId) {
                        $('#autoRunsTitle').text(runsTaskName || t('automation.runs.title'));
                        if (runsDetailRunId === LEGACY_RUN_MARK && runsLegacyRow) renderRunDetail(runsLegacyRow);
                        else if (runsDetailRunId) openRunDetail(runsDetailRunId);
                        else loadRuns();
                    }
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

        // 关掉可能打开的设置浮层（浮层为高 z-index 遮罩，会盖住本视图）
        if (typeof window.closeSettings === 'function') window.closeSettings();
        else if ($('#settingsOverlay').is(':visible')) $('#settingsCloseBtn').trigger('click');

        // 列表始终渲染：弹层盖在上面，关掉弹层就能看到任务列表，不会留在白板
        showList();
        // 上次离开时右栏开着的任务：重新打开并刷一次索引（离开期间可能又跑过几次）。
        // 若该任务已被删除（内核在「目标达成 / 跑满轮次」时会自动 remove），loadRuns 收到
        // 404 会自己收起右栏并重拉列表，不会留下一个「选不中」的幽灵选中态。
        if (runsTaskId) {
            $('#autoRunsPanel').addClass('show');
            loadRuns();
        }
        if (taskId) { editId = taskId; showForm(); }
    }

    /** 离开定时任务视图（切回聊天/欢迎/Code 时由对应切换函数调用） */
    function closeAutomation() {
        closeModal();   // 弹层若开着先收掉，否则下次进入会带着旧草稿直接弹出
        if (autoSelector) { autoSelector.destroy(); autoSelector = null; }
        // 离开本视图就停轮询（否则去聊天页了还每 4 秒打一次 loop/history）
        stopRunsPoll();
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
