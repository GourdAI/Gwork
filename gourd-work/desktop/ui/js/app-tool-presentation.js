/* ===== tool-presentation.js ===== */
/* 工具卡展示模型：浏览器全局与 Node.js 契约测试共用，无第三方依赖。 */
(function(root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.GourdToolPresentation = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function() {
    'use strict';

    /* TOOL_I18N_KEY 必须覆盖「所有会在工具卡 / 子代理进度心跳里出现的注册名」。
       漏一个，对应位置就退化成显示裸英文名（resolveToolPresentation 的 localized 兜底是
       bareToolName 本身）——用户看到的是 grep / create_plan 这样的技术标识而不是「搜索 / 制定计划」。

       【为什么不能只盯“会建工具卡”的工具】WebToolVisibilityPolicy 只把 task / multitask /
       memory_* / ask_user 排除在 action_start/action_end 之外；但后台子代理的心跳帧由
       TaskTalent.emitBackgroundProgress 直接透传 ToolCallStartEvent.getToolName()，那条链路
       不读可见性策略。于是同一批工具「卡上不出现、心跳里出现」，仍需要映射。

       【注册名的三种写法】@ToolMapping 的 name 可以写字面量、写常量（如 TOOL_AWAIT_TASKS）、
       或干脆省略——省略时 MethodFunctionTool 走 Utils.valueOr(name, 方法名)，真实名字就是 Java
       方法名（PlanTalent 的 create_plan / update_plan_progress / revise_plan 正是这种）。靠人工
       记忆必然漏，所以由 tools-name-coverage 契约测试从 Java 源码反向穷举核对（见
       test/js/tools-name-coverage.test.js），三种写法都要求被提取到。
       分组原则：同一能力的别名共用一个 key（skillread/skillrefresh 都算「技能」），语义不同才新增 key。 */
    var TOOL_I18N_KEY = {
        read: 'chat.tool_read', write: 'chat.tool_write', edit: 'chat.tool_edit',
        glob: 'chat.tool_glob', grep: 'chat.tool_grep', ls: 'chat.tool_ls',
        bash: 'chat.tool_bash', bash_output: 'chat.tool_bash_output',
        // 技能族：skill 是 ToolGateway 聚合入口，其余 4 个是 SkillTalent 的具体动作
        skill: 'chat.tool_skill',
        skilllist: 'chat.tool_skill', skillsearch: 'chat.tool_skill',
        skillread: 'chat.tool_skill', skillrefresh: 'chat.tool_skill',
        todo: 'chat.tool_todo', todowrite: 'chat.tool_todo', todoread: 'chat.tool_todo',
        code: 'chat.tool_code', codesearch: 'chat.tool_codesearch',
        websearch: 'chat.tool_websearch', web_search: 'chat.tool_websearch',
        webfetch: 'chat.tool_webfetch', crawl_url: 'chat.tool_webfetch',
        // 子代理族：await_tasks 是同一套子代理机制的取结果动作，归「子代理」
        task: 'chat.tool_task', multitask: 'chat.tool_multitask', await_tasks: 'chat.tool_task',
        generate: 'chat.tool_generate',
        /* MCP 折叠网关：工具数达到阈值后，Rust 内核不再平铺全部 MCP schema，
           而是只暴露这几个中转动作（四阶段 FULL→SUMMARY→LIST→SEARCH，阈值
           8/40/100，见 core/src/tools/registry.rs）。这四个名字是该网关自身的
           动作，与具体 mcp 工具同族，因此共用一个展示 key。
           历史坑：早期只有 Java 内核实现了 search_tools/get_tool_detail，
           Rust 内核长期零实现，下面这行映射因此指向不存在的工具（断链）；
           四阶段折叠补齐后，四个名字都已在 registry.execute 中真实可调用。 */
        mcp: 'chat.tool_mcp', list_mcp_tools: 'chat.tool_mcp',
        search_tools: 'chat.tool_mcp', get_tool_detail: 'chat.tool_mcp', call_tool: 'chat.tool_mcp',
        // OpenAPI 网关同理（call_api 等三个是网关动作）
        openapi: 'chat.tool_openapi', search_apis: 'chat.tool_openapi',
        get_api_detail: 'chat.tool_openapi', call_api: 'chat.tool_openapi',
        lsp: 'chat.tool_lsp',
        // 记忆族：MemoryTalent 的 5 个动作
        memory: 'chat.tool_memory', memory_extract: 'chat.tool_memory',
        memory_search: 'chat.tool_memory', memory_recall: 'chat.tool_memory',
        memory_consolidate: 'chat.tool_memory', memory_prune: 'chat.tool_memory',
        recall_history: 'chat.tool_recall',
        // 交互与配置族
        ask_user: 'chat.tool_ask_user',
        add_model: 'chat.tool_config', add_mcp_server: 'chat.tool_config',
        add_api_server: 'chat.tool_config',
        now: 'chat.tool_clock',
        // 计划族：PlanTalent 的三个工具（注解未写 name=，注册名 == Java 方法名），
        // 只对子代理（planningMode）开放，会渲染进子代理卡体与进度心跳行。
        // 三个动作语义互不相同（制定 / 推进 / 修订），而心跳行的价值就是告知「此刻在做什么」，
        // 共用一个 key 会把「推进进度」显示成「制定计划」，那比裸英文名更容易误导。
        create_plan: 'chat.tool_plan',
        update_plan_progress: 'chat.tool_plan_progress',
        revise_plan: 'chat.tool_plan_revise',
        /* 电脑控制族（core/src/tools/computer.rs 的 COMPUTER_TOOL_NAMES，17 个独立工具）。
           协议名必须保持英文稳定（模型按名字调用），但工具卡 / HITL / 子代理心跳走的是
           本表。漏一个就会在中文界面露出 screenshot / left_click 这类裸英文名。
           点击类语义互不相同，不能并成一个「点击」——心跳行的价值就是告知此刻在做什么。
           注册名与本表的对齐由 desktop/test/computer-use-contract.test.js 反向钉死。 */
        list_windows: 'chat.tool_list_windows',
        screenshot: 'chat.tool_screenshot',
        cursor_position: 'chat.tool_cursor_position',
        left_click: 'chat.tool_left_click',
        right_click: 'chat.tool_right_click',
        middle_click: 'chat.tool_middle_click',
        double_click: 'chat.tool_double_click',
        triple_click: 'chat.tool_triple_click',
        mouse_move: 'chat.tool_mouse_move',
        left_click_drag: 'chat.tool_left_click_drag',
        left_mouse_down: 'chat.tool_left_mouse_down',
        left_mouse_up: 'chat.tool_left_mouse_up',
        scroll: 'chat.tool_scroll',
        type: 'chat.tool_type',
        key: 'chat.tool_key',
        hold_key: 'chat.tool_hold_key',
        wait: 'chat.tool_wait',
        stop_computer_control: 'chat.tool_stop_computer'
    };

    /* 工具图标统一采用 currentColor 的线性 SVG，不使用 emoji：emoji 在不同系统上会
       以彩色字形渲染，和聊天区的灰阶卡片视觉不一致。图标只表达工具类别，不承担状态颜色。 */
    var TOOL_ICON = {
        edit: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3 11.8-.6 2.1 2.1-.6L12.8 5a1.6 1.6 0 0 0-2.3-2.3L2.2 11.1Z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="m9.5 3.5 3 3" stroke="currentColor" stroke-width="1.2"/></svg>',
        write: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 1.8h6l4 4v8.4H3z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M9 1.8v4h4M5 9h6M5 11.5h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        read: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 3.2A5.5 5.5 0 0 1 8 4.8a5.5 5.5 0 0 1 5.5-1.6v9.6A5.5 5.5 0 0 0 8 14.4a5.5 5.5 0 0 0-5.5-1.6z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M8 4.8v9.6" stroke="currentColor" stroke-width="1.2"/></svg>',
        grep: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="6.8" cy="6.8" r="3.8" stroke="currentColor" stroke-width="1.2"/><path d="m9.7 9.7 3.5 3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        glob: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 4a1 1 0 0 1 1-1h3.4L8 4.5h4a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        ls: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2 4a1 1 0 0 1 1-1h3.4L8 4.5h4a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        bash: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="1.5" stroke="currentColor" stroke-width="1.2"/><path d="m4.5 6 2 2-2 2M8.5 10h3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
        bash_output: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 12.5V8M6.5 12.5V4M10 12.5V6M13 12.5V2.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
        todowrite: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.2"/><path d="m5 8 2 2 4-4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
        todoread: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2" stroke="currentColor" stroke-width="1.2"/><path d="M5 5.5h6M5 8h6M5 10.5h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        websearch: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.5" stroke="currentColor" stroke-width="1.2"/><path d="M2.8 8h10.4M8 2.5c1.5 1.5 2.2 3.3 2.2 5.5S9.5 12 8 13.5C6.5 12 5.8 10.2 5.8 8S6.5 4 8 2.5Z" stroke="currentColor" stroke-width="1.1"/></svg>',
        webfetch: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6.2 9.8 9.8 6.2M5 11H4a2.5 2.5 0 0 1 0-5h2M11 5h1a2.5 2.5 0 0 1 0 5h-2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        codesearch: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="6.8" cy="6.8" r="3.8" stroke="currentColor" stroke-width="1.2"/><path d="m9.7 9.7 3.5 3.5M5.2 6.8h3.2M6.8 5.2v3.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        skill: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m8 2 1.1 2.2 2.4.3-1.7 1.7.4 2.4L8 7.5 5.8 8.6l.4-2.4-1.7-1.7 2.4-.3zM3 10.5h10M4.5 13h7" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/></svg>',
        task: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="5" r="2.5" stroke="currentColor" stroke-width="1.2"/><path d="M3.5 13c.4-2.2 2-3.5 4.5-3.5s4.1 1.3 4.5 3.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        multitask: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="5" cy="5" r="2" stroke="currentColor" stroke-width="1.1"/><circle cx="11" cy="5" r="2" stroke="currentColor" stroke-width="1.1"/><path d="M2.5 12c.3-1.6 1.2-2.5 2.5-2.5s2.2.9 2.5 2.5M8.5 12c.3-1.6 1.2-2.5 2.2-2.5 1.3 0 2.2.9 2.8 2.5" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        generate: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m8 2 .8 4.2L13 7l-4.2.8L8 12l-.8-4.2L3 7l4.2-.8zM12.5 11.5l.3 1.5 1.5.3-1.5.3-.3 1.4-.3-1.4-1.5-.3 1.5-.3z" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>',
        /* 电脑控制图标只表达类别（屏幕 / 指针 / 键盘 / 滚轮 / 等待 / 停止），
           不靠图标区分左键右键——那一层由文案承担。 */
        list_windows: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="3" width="9" height="7" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M5 13h8.5a.5.5 0 0 0 .5-.5V6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        screenshot: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="3" width="12" height="8" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M6 13h4M8 11v2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
        cursor_position: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        left_click: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        right_click: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        middle_click: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        double_click: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        triple_click: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        mouse_move: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        left_click_drag: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/><path d="M11 11.5h3M12.5 10v3" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        left_mouse_down: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        left_mouse_up: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m3.2 2.4 9.2 4.2-4.1 1.3-1.3 4.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>',
        scroll: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5v11M5.2 5 8 2.5 10.8 5M5.2 11 8 13.5 10.8 11" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
        type: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="4" width="12" height="8" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M4.5 9.5h1.2M7.4 9.5h1.2M10.3 9.5h1.2M6 7h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        key: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="4" width="12" height="8" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M4.5 9.5h1.2M7.4 9.5h1.2M10.3 9.5h1.2M6 7h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        hold_key: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2" y="4" width="12" height="8" rx="1.2" stroke="currentColor" stroke-width="1.2"/><path d="M4.5 9.5h1.2M7.4 9.5h1.2M10.3 9.5h1.2M6 7h4" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>',
        wait: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.2"/><path d="M8 5v3.2l2 1.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
        stop_computer_control: '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="5.2" stroke="currentColor" stroke-width="1.2"/><rect x="6" y="6" width="4" height="4" rx="0.6" stroke="currentColor" stroke-width="1.1"/></svg>'
    };
    var DEFAULT_TOOL_ICON = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="m9.2 2.2 4.6 4.6-2.1 2.1-1.1-1.1-4.4 4.4-2.2.2.2-2.2 4.4-4.4-1.1-1.1z" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"/></svg>';

    function text(value) {
        return value == null ? '' : String(value).trim();
    }

    function bareName(toolName, toolTitle) {
        var name = text(toolName);
        if (name) {
            var slash = name.lastIndexOf('/');
            return slash >= 0 ? (name.slice(slash + 1) || 'tool') : name;
        }
        var title = text(toolTitle);
        var titleSlash = title.lastIndexOf('/');
        return titleSlash >= 0 ? (title.slice(titleSlash + 1) || 'tool') : (title || 'tool');
    }

    function sourceFrom(value, bareToolName) {
        var candidate = text(value);
        var suffix = '/' + bareToolName;
        return candidate.length > suffix.length && candidate.slice(-suffix.length) === suffix
            ? candidate.slice(0, -suffix.length)
            : '';
    }

    function parseSource(toolName, toolTitle, bareToolName, explicitAgentName) {
        // 新协议优先从 title 取来源；兼容旧帧仅把 "source/tool" 放在 toolName 的输入。
        var source = sourceFrom(toolTitle, bareToolName) || sourceFrom(toolName, bareToolName);
        var agentName = text(explicitAgentName) || (source ? source.slice(source.lastIndexOf('/') + 1) : '');
        return { source: source, agentName: agentName };
    }

    /* action_start 的卡片选择是纯状态决策，供浏览器逻辑与 Node 回归测试共用。 */
    function resolveActionStartCardState(hasApprovedCard, actionId) {
        var reuseApprovedCard = hasApprovedCard === true;
        return {
            reuseApprovedCard: reuseApprovedCard,
            registerByActionId: reuseApprovedCard && !!text(actionId),
            usePendingPairing: reuseApprovedCard && !text(actionId)
        };
    }

    /* 普通工具标题接管 HITL 标题时必须移除的动态重译属性。 */
    function ordinaryToolNameCleanupAttributes() {
        return ['data-i18n-hitl', 'data-i18n-hitl-tool'];
    }

    /* 别名族（skilllist / list_mcp_tools / search_apis …）没有自己的 SVG，
       但和主名共用一个 i18n key。不回落就落到默认扳手，和「同一能力共用一个图标」分叉。 */
    function iconFor(bareToolName) {
        if (TOOL_ICON[bareToolName]) return TOOL_ICON[bareToolName];
        var key = TOOL_I18N_KEY[bareToolName];
        if (key) {
            var names = Object.keys(TOOL_I18N_KEY);
            for (var i = 0; i < names.length; i++) {
                if (TOOL_I18N_KEY[names[i]] === key && TOOL_ICON[names[i]]) return TOOL_ICON[names[i]];
            }
        }
        return DEFAULT_TOOL_ICON;
    }

    function resolveToolPresentation(toolName, toolTitle, options) {
        options = options || {};
        var bareToolName = bareName(toolName, toolTitle);
        var parsed = parseSource(toolName, toolTitle, bareToolName, options.agentName);
        var nested = options.nested === true || options.internal === true;
        var translate = typeof options.translate === 'function' ? options.translate : null;
        var key = TOOL_I18N_KEY[bareToolName];
        var localized = key && translate ? translate(key) : bareToolName;
        if (!localized || localized === key) localized = bareToolName;
        return {
            bareToolName: bareToolName,
            toolName: bareToolName,
            displayName: (!nested && parsed.source ? parsed.source + '/' : '') + localized,
            icon: iconFor(bareToolName),
            source: parsed.source,
            agentName: parsed.agentName,
            toolTitle: text(toolTitle),
            nested: nested,
            i18nKey: key || null
        };
    }

    return {
        TOOL_I18N_KEY: TOOL_I18N_KEY,
        TOOL_ICON: TOOL_ICON,
        DEFAULT_TOOL_ICON: DEFAULT_TOOL_ICON,
        resolveToolPresentation: resolveToolPresentation,
        resolveActionStartCardState: resolveActionStartCardState,
        ordinaryToolNameCleanupAttributes: ordinaryToolNameCleanupAttributes
    };
});
