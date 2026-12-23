/* ===== app-composer-dom.js =====
   对话框（composer）**骨架**唯一真源 —— 欢迎页 / 对话页 / 定时任务页三处共用同一份。

   【为什么抽整个对话框，而不只是抽面板（2026-12-17 用户拍板）】
   用户原话：「连接器的展示和外面的对话任务的怎么不一样，我不是说要保持一模一样嘛，
   你这咋改的，抓紧修复，直接抽公共的，然后共用一个组件」「你整个对话框抽成公共的不就行了嘛」。
   此前只把「连接器选项渲染」抽进了 app-composer-kit.js，但**骨架**仍是三份：
     · chat.html 里欢迎页、对话页各一份静态 HTML（约 140 + 133 行）；
     · app-automation.js 里再用字符串拼一份（约 119 行）。
   三份骨架必然漂移 —— 事实也已经漂移：定时任务页的连接器面板多了状态说明行和
   「全部可用」按钮、托盘少了图标、类名换了一套（.auto-ws-*）…… 于是两页长得不一样。
   抽渲染函数治不了这个病，**骨架必须只有一份**。

   【为什么是「产 HTML 字符串」而不是「create 组件实例」】
   聊天页有 6 个模块在**解析期**按 id 抓 composer 内部元素（app-base.js:8-11 就是
   `var welcomeInput = document.getElementById('welcomeInput')`）。它们在 app-*.js
   加载时同步取节点，所以骨架必须在 app 脚本执行**之前**就位，且 id/类名必须与今天
   **逐字一致**。本模块因此只做一件事：按宿主 id 前缀产出与现状逐字节等价的 HTML。
   行为（开合/搜索/键盘/点选/落盘）仍归各自的 picker 模块，它们本来就按 id 取元素，
   骨架不变就不会断。

   【三处宿主的差异只有 id 前缀】
   欢迎页 `welcome`、对话页 `chat`、定时任务页 `auto`。除前缀外，产出完全一致 ——
   这正是「保持一模一样」的实现方式：定时任务页不再有自己那套类名与结构。

   【定时任务页刻意保留的两处差异（语义不同，不能强行一致）】
     1) 不产出发送按钮 / 语音按钮 / 上下文用量环：任务表单的提交是页脚「保存」，
        发消息不是它的职责（契约测试断言本页不得出现 welcomeSendBtn / send-btn）。
     2) 托盘三件套（工作空间 / 权限 / 电脑控制）与对话页同构同序，id 前缀为 auto，
        由 app-automation.js 自己持有状态（不写聊天会话）。

   装载：必须在 app-bootstrap.js 注入片段之后、loadAppScripts() 之前调用
   `GourdComposerDom.mountAll()`（见 app-bootstrap.js），否则解析期抓 DOM 的模块拿不到节点。 */
(function (root) {
    'use strict';

    /* ── 图标（与 chat.html 现状逐字一致，勿改路径数据） ── */
    var ICON = {
        plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
        attach: '<svg viewBox="0 0 24 24"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
        image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>',
        skill: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><text x="4" y="18" font-size="18" font-weight="bold" font-family="monospace" fill="currentColor" stroke="none">/</text></svg>',
        connector: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 2v6"/><path d="M15 2v6"/><path d="M6 8h12v4a6 6 0 0 1-12 0z"/><path d="M12 18v4"/></svg>',
        chevron: '<svg class="plus-menu-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>',
        drop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
        folder: '<svg class="workspace-folder-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
        clear: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
        wsArrow: '<svg class="workspace-selector-arrow" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>',
        shield: '<svg class="access-icon access-icon-shield" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
        alert: '<svg class="access-icon access-icon-alert" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
        arrow: '<svg class="model-arrow" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
        computer: '<svg class="computer-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
        model: '<svg class="model-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v2M15 2v2M9 20v2M15 20v2M2 9h2M2 15h2M20 9h2M20 15h2"/></svg>',
        modelSearch: '<svg class="model-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
        voice: '<svg viewBox="0 0 24 24"><path d="M12 14c1.66 0 3-1.34 3-3V5c0-1.66-1.34-3-3-3S9 3.34 9 5v6c0 1.66 1.34 3 3 3zm-1-9c0-.55.45-1 1-1s1 .45 1 1v6c0 .55-.45 1-1 1s-1-.45-1-1z"/><path d="M19 11h-1c0 3.53-2.61 6.43-6 6.92V21h-2v-3.08c-3.39-.49-6-3.53-6-6.92H5c0 4.42 3.58 8 8 8s8-3.58 8-8z"/></svg>',
        send: '<svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>',
        meter: '<svg class="context-meter-ring" viewBox="0 0 20 20" aria-hidden="true"><circle class="context-meter-track" cx="10" cy="10" r="8"/><circle class="context-meter-fill" cx="10" cy="10" r="8" transform="rotate(-90 10 10)" stroke-dashoffset="50.27"/></svg>'
    };

    function id(prefix, name) { return prefix + name; }

    /* 个别宿主需要非默认 id（历史遗留的 id 被别处引用，不能改）：
         · 任务页的输入框是 `autoPrompt`（不是 autoInput），页内一整套函数按这个名字取；
         · 任务页的权限标签是 `autoAccessLabel`（渲染函数按 id 写文案）。
       用 overrides 表达差异，而不是让宿主再拼一份骨架。 */
    function idOf(p, name, opts) {
        var ov = opts && opts.idOverrides;
        if (ov && ov[name]) return ov[name];
        return p + name;
    }

    /* ── + 聚合菜单（含技能 / 连接器二级面板） ──
       面板骨架与聊天页现状逐字一致：heading / search / list / footer(管理入口)。
       定时任务页曾额外渲染一行状态说明 + 「全部可用」按钮，2026-12-17 按用户要求
       「统一按照对话的那个」移除，两页面板从此同一份。 */
    function plusMenuHtml(p) {
        return ''
            + '<div class="plus-menu-wrap" id="' + id(p, 'PlusWrap') + '">'
            + '<button type="button" class="plus-btn" id="' + id(p, 'PlusBtn') + '" aria-haspopup="menu" aria-expanded="false" data-i18n-title="app.plus_more">'
            + ICON.plus + '</button>'
            + '<div class="plus-menu" role="menu">'
            + '<button type="button" class="plus-menu-item" id="' + id(p, 'AttachBtn') + '" role="menuitem">'
            + ICON.attach + '<span data-i18n="app.attach_file">附加文件</span></button>'
            + '<button type="button" class="plus-menu-item" id="' + id(p, 'ImageBtn') + '" role="menuitem">'
            + ICON.image + '<span data-i18n="app.attach_image">附加图片</span></button>'
            + '<div class="plus-menu-sep"></div>'
            + '<button type="button" class="plus-menu-item plus-submenu-trigger" id="' + id(p, 'SkillBtn') + '" role="menuitem" aria-haspopup="true" aria-expanded="false" data-submenu="' + id(p, 'SkillPanel') + '">'
            + ICON.skill + '<span data-i18n="app.skills">技能</span>' + ICON.chevron + '</button>'
            + '<button type="button" class="plus-menu-item plus-submenu-trigger" id="' + id(p, 'ConnectorBtn') + '" role="menuitem" aria-haspopup="true" aria-expanded="false" data-submenu="' + id(p, 'ConnectorPanel') + '">'
            + ICON.connector + '<span data-i18n="app.conn_pick_label">连接器</span>' + ICON.chevron + '</button>'
            + '<div class="plus-menu-sep"></div>'
            + '<button type="button" class="plus-menu-item" id="' + id(p, 'AgentBtn') + '" role="menuitem">'
            + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/><line x1="19" y1="2" x2="19" y2="6"/><line x1="17" y1="4" x2="17" y2="6"/></svg>'
            + '<span data-i18n="app.subagent">子代理</span></button>'
            + '</div>'
            /* 技能二级面板：点选挂 chip（聊天）/ 写进指令（任务），`/` 快捷触发仍保留 */
            + '<section class="plus-submenu plus-submenu-skills" id="' + id(p, 'SkillPanel') + '" data-i18n-title="app.skills" role="region" aria-label="技能" aria-hidden="true">'
            + '<div class="plus-submenu-heading" data-i18n="app.skills">技能</div>'
            + '<div class="plus-submenu-search">'
            + '<input type="search" class="plus-submenu-search-input" id="' + id(p, 'SkillSearch') + '" data-i18n-placeholder="settings.skills.search_placeholder" data-i18n-title="settings.skills.search_placeholder" autocomplete="off" spellcheck="false" aria-label="搜索技能" aria-controls="' + id(p, 'SkillList') + '">'
            + '</div>'
            + '<div class="plus-submenu-list skill-submenu-list" id="' + id(p, 'SkillList') + '" role="listbox" aria-label="技能列表"></div>'
            + '<div class="plus-submenu-footer">'
            + '<button type="button" class="plus-submenu-manage" data-skills-view="installed" data-i18n="app.skill_pick_manage">管理技能</button>'
            + '</div></section>'
            + '<section class="plus-submenu plus-submenu-connectors" id="' + id(p, 'ConnectorPanel') + '" data-i18n-title="app.conn_pick_label" role="region" aria-label="连接器" aria-hidden="true">'
            + '<div class="plus-submenu-heading" data-i18n="app.conn_pick_label">连接器</div>'
            + '<div class="plus-submenu-search">'
            + '<input type="search" class="plus-submenu-search-input" id="' + id(p, 'ConnectorSearch') + '" data-i18n-placeholder="settings.mcp.market.search_placeholder" data-i18n-title="settings.mcp.market.search_placeholder" autocomplete="off" spellcheck="false" aria-label="搜索连接器" aria-controls="' + id(p, 'ConnectorList') + '">'
            + '</div>'
            + '<div class="plus-submenu-list conn-submenu-list" id="' + id(p, 'ConnectorList') + '" role="listbox" aria-label="连接器列表"></div>'
            + '<div class="plus-submenu-footer">'
            + '<button type="button" class="plus-submenu-manage" data-skills-view="connectors" data-i18n="app.conn_pick_manage">管理连接器</button>'
            + '</div></section>'
            + '</div>';
    }

    /* ── 模型选择器骨架（内容由 app-history.js / GourdModelSelector 驱动） ── */
    function modelSelectorHtml(p, opts) {
        var extra = opts.modelExtraClass ? (' ' + opts.modelExtraClass) : '';
        return ''
            + '<div class="model-selector' + extra + '" id="' + id(p, 'ModelSelector') + '">'
            + '<div class="model-selector-current" id="' + id(p, 'ModelCurrent') + '" data-i18n-title="app.switch_model">'
            + ICON.model
            + '<span class="model-name" id="' + id(p, 'ModelName') + '">加载中...</span>'
            + '<span class="model-thinking-tag" id="' + id(p, 'ModelThinkingTag') + '" style="display:none"></span>'
            + '<span class="model-context-tag" id="' + id(p, 'ModelContextTag') + '" style="display:none"></span>'
            + ICON.arrow + '</div>'
            + '<div class="model-dropdown has-search" id="' + id(p, 'ModelDropdown') + '">'
            + '<div class="model-dropdown-search">'
            + ICON.modelSearch
            + '<input type="text" class="model-search-input" id="' + id(p, 'ModelSearch') + '" autocomplete="off" spellcheck="false" data-i18n-placeholder="history.model_search_placeholder" />'
            + '<span class="model-search-clear" style="display:none">&#10005;</span>'
            + '</div>'
            + '<div class="model-dropdown-list" id="' + id(p, 'ModelList') + '"></div>'
            + '</div></div>';
    }

    /* ── 权限档位 + 电脑控制（两页位置不同，见 trayHtml 说明） ──
       withTrayItem=false 时不挂 `.composer-tray-item`（对话页的权限档位现状如此），
       电脑控制在对话页则**仍带**该类 —— 逐字照现状产出，不做「统一美化」。 */
    function accessHtml(p, opts) {
        var withTrayItem = opts && opts.tray === false ? false : true;
        return ''
            + '<div class="access-selector' + (withTrayItem === false ? '' : ' composer-tray-item') + '" id="' + idOf(p, 'AccessSelector', opts) + '">'
            + '<div class="access-selector-current" id="' + idOf(p, 'AccessCurrent', opts) + '" data-i18n-title="app.access_title">'
            + ICON.shield + ICON.alert
            + '<span class="access-label"' + (opts && opts.accessLabelId ? ' id="' + opts.accessLabelId + '"' : '') + ' data-i18n="app.access_default">默认权限</span>'
            + ICON.arrow + '</div>'
            + '<div class="access-dropdown" id="' + idOf(p, 'AccessDropdown', opts) + '"></div>'
            + '</div>';
    }

    function computerHtml(p, opts) {
        return ''
            + '<div class="computer-selector composer-tray-item" id="' + id(p, 'ComputerSelector') + '">'
            + '<button type="button" class="computer-selector-current" id="' + id(p, 'ComputerCurrent') + '" aria-pressed="false" data-i18n-title="app.computer_title">'
            + ICON.computer
            + '<span class="computer-label" data-i18n="app.computer_off">电脑控制</span>'
            + '</button></div>';
    }

    /* ── 已选连接器摘要（上游 2026-12-17 新增；与上游 chat.html 逐字一致）──
       `data-panel` 指向**原 + 菜单**的连接器面板 id：点击委托按它找到原 trigger 并复用
       同一套开合状态机（app-connector-picker.js 的 `.conn-picked-summary` click），
       因此这里**不产出第二个面板**，只多一个入口。
       内容（图标 / 数量 / hidden）由 picker 的 renderPickedSummary() 每次 render 重画，
       骨架只提供空壳。 */
    function connSummaryHtml(p) {
        return '<button type="button" class="conn-picked-summary" data-panel="' + id(p, 'ConnectorPanel') + '"'
            + ' aria-controls="' + id(p, 'ConnectorPanel') + '" aria-label="连接器" title="连接器"'
            + ' data-i18n-title="app.conn_pick_label" hidden></button>';
    }

    /* ── 工作空间选择器 ──
       ⚠ 聊天页的必须**不带 id**、且用 `.workspace-selector*` 类名：app-workspace.js 的
       document 级委托按这套类名接管它（聊天页只有欢迎页一个实例，靠类名找）。
       定时任务页的选择器必须完全避开这套类名 —— 否则点一下就被全局委托改成聊天
       工作空间并跳欢迎页（见 app-automation.js 文件头原则 2）。故按 opts.workspaceClass
       产出两套类名：聊天页传空（默认 .workspace-selector*），任务页传 .auto-ws-selector
       并由本页自绑事件。

       【codereview 2026-12-17 · P0】任务页的**子部件**类名必须走 `opts.workspaceParts`
       （`.auto-ws-*`），不能拿 `workspaceClass` 直接拼后缀：automation.css 里定义的是
       `.auto-ws-current` / `.auto-ws-name` / `.auto-ws-arrow` / `.auto-ws-dropdown` /
       `.auto-ws-clear` / `.auto-ws-folder-icon`（外层才是 `.auto-ws-selector`）。
       旧写法拼出 `auto-ws-selector-current` 等 6 个类名，全仓**零条 CSS 规则**命中 ——
       触发按钮退化成无布局的裸文本块，下拉面板失去 `position:absolute; display:none`
       后直接摊开常显在表单里，「已选工作空间」的清除按钮也永远不显形。
       故这里把「外层类」与「子部件前缀」拆成两个入参，如实对齐 CSS。 */
    function workspaceHtml(p, opts) {
        var wsClass = opts.workspaceClass || '';
        var wsBase = wsClass ? (opts.workspaceParts || wsClass) : '';
        var curClass = wsClass ? (wsBase + '-current') : 'project-selector-current workspace-selector-current';
        var nameClass = wsClass ? (wsBase + '-name') : 'project-selector-name workspace-selector-name';
        var arrowClass = wsClass ? (wsBase + '-arrow') : 'workspace-selector-arrow';
        var ddClass = wsClass ? (wsBase + '-dropdown') : 'project-dropdown workspace-dropdown';
        var clearClass = wsClass ? (wsBase + '-clear') : 'workspace-selector-clear';
        var arrow = wsClass
            ? '<svg class="' + arrowClass + '" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>'
            : ICON.wsArrow;
        /* 文件夹图标类名同样分两套：任务页的清除按钮靠 `.auto-ws-folder-icon` 与
           `.auto-ws-clear` 互斥显示（automation.css），聊天页用 `.workspace-folder-icon`。 */
        var folder = wsClass
            ? ICON.folder.replace('class="workspace-folder-icon"', 'class="' + wsBase + '-folder-icon"')
            : ICON.folder;
        var wrapClass = wsClass ? (wsClass + ' composer-tray-item') : 'project-selector workspace-selector composer-tray-item';
        var idAttr = function (n) { return wsClass ? (' id="' + idOf(p, n, opts) + '"') : ''; };
        return ''
            + '<div class="' + wrapClass + '"' + idAttr('WsSelector') + '>'
            + '<div class="' + curClass + '"' + idAttr('WsCurrent') + ' data-i18n-title="app.chat_workspace.switch">'
            + folder
            + '<button type="button" class="' + clearClass + '"' + idAttr('WsClear') + '>' + ICON.clear + '</button>'
            + '<span class="' + nameClass + '"' + idAttr('WsName') + '></span>'
            + arrow
            + '</div>'
            + '<div class="' + ddClass + '"' + idAttr('WsDropdown') + '></div>'
            + '</div>';
    }

    /* ── 托盘 ──
       ⚠ 现状两页不同，**如实保留**（不是漂移，是设计）：
         · 欢迎页 / 定时任务页：独立 `.composer-tray`，内含「工作空间 + 权限 + 电脑控制」；
         · 对话页：进入对话后不再展示工作空间选择器（切换工作空间 = 回欢迎页开新会话，
           见 app-workspace.js 文件头），故**没有托盘**，权限与电脑控制放在 toolbar-left。
       改掉其中一边都会破坏聊天页既有布局与委托，故用 opts.tray 表达两种形态。 */
    function trayHtml(p, opts) {
        if (opts.tray === false) return '';
        return '<div class="composer-tray">'
            + workspaceHtml(p, opts)
            + accessHtml(p, opts)
            + computerHtml(p, opts)
            + '</div>';
    }

    /* ── 整个输入框骨架 ──
       opts.prefix        必填：id 前缀（welcome / chat / auto）
       opts.boxClass      外层容器类（welcome-input-box / input-box / auto-composer）
       opts.boxId         外层容器 id（welcomeDropZone / chatDropZone / autoComposer）
       opts.toolbarClass  工具条类（welcome-toolbar / input-toolbar / auto-composer-toolbar）
       opts.textareaClass textarea 额外类（任务页用 auto-composer-textarea）
       opts.placeholderKey  占位符 i18n 键
       opts.autofocus     是否 autofocus（欢迎页有，对话页/任务页无）
       opts.workspaceClass 任务页传 'auto-ws-selector'，避开聊天页全局委托
       opts.showSend      是否产出语音 + 发送按钮（任务页 false：提交走页脚「保存」）
       opts.showContextMeter 是否产出上下文用量环（仅对话页）
       opts.showSkillChips   是否产出技能 chip 行（任务页无 chip 行） */
    function html(opts) {
        opts = opts || {};
        var p = opts.prefix;
        if (!p) throw new Error('[composer-dom] opts.prefix 必填');
        var boxClass = opts.boxClass || 'input-box';
        var boxIdAttr = opts.boxId ? (' id="' + opts.boxId + '"') : '';
        var toolbarClass = opts.toolbarClass || 'input-toolbar';
        var taClass = opts.textareaClass ? (' class="' + opts.textareaClass + '"') : '';
        var phKey = opts.placeholderKey || 'app.placeholder_chat';
        var autofocus = opts.autofocus ? ' autofocus' : '';

        var out = '';
        out += '<div class="' + boxClass + '"' + boxIdAttr + '>';
        /* 拖放遮罩：只有**绑了拖放受理**的宿主才产出。
           app-ui.js 只给 #welcomeDropZone / #chatDropZone 绑了 bindDropZone，
           任务页没有 —— 产出一个没人绑的遮罩 = 一个永远不显形却占位的死节点。 */
        if (opts.showDropZone !== false) {
            out += '<div class="drop-overlay" id="' + id(p, 'DropOverlay') + '">'
                + '<div class="drop-overlay-content">' + ICON.drop
                + '<span data-i18n="app.drop_attach">松开以添加附件</span></div></div>';
        }
        out += '<div class="attachments-wrap" id="' + id(p, 'AttachmentsWrap') + '"></div>';
        if (opts.showSkillChips !== false) {
            out += '<div class="skill-chips" id="' + id(p, 'SkillChips') + '"></div>';
        }
        /* 拖拽高度手柄：只有**绑了 initInputResizeHandle** 的宿主才产出。
           app-ui.js 在解析期对 `.welcome-input-box .input-resize-handle` 与
           `.input-box .input-resize-handle` 各绑一次；任务页的高度由 app-automation.js 的
           autoGrowPrompt 自适应（且 textarea 是 resize:none），给它一个没人绑的手柄
           = 一个看得见却拖不动、还带 title 提示的死控件。 */
        if (opts.showResizeHandle !== false) {
            out += '<div class="input-resize-handle" data-i18n-title="app.resize_input"></div>';
        }
        out += '<div style="position:relative">'
            + '<div class="cmd-complete" id="' + id(p, 'CmdComplete') + '"></div>'
            + '<textarea id="' + idOf(p, 'Input', opts) + '"' + taClass
            + ' role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-controls="' + id(p, 'CmdComplete') + '" aria-expanded="false"'
            + ' data-i18n-placeholder="' + phKey + '" rows="1"' + autofocus + ' style="width:100%"></textarea>'
            + '</div>';
        out += '<div class="' + toolbarClass + '">';
        out += '<div class="toolbar-left">';
        out += plusMenuHtml(p);
        /* 对话页没有托盘：权限与电脑控制在 toolbar-left 内（现状如此，见 trayHtml 注释） */
        if (opts.tray === false) {
            out += accessHtml(p, opts);
        }
        /* 已选连接器摘要（上游 2026-12-17 新增）：工具条上的一个小按钮，把当前会话
           勾了哪些连接器用「前三个图标 + 总数」直接画出来，点它等价于点 + 菜单里的
           连接器入口（共用同一个面板与 aria-expanded 状态机，见 app-connector-picker.js
           的 `.conn-picked-summary` click 委托）。
           位置与上游 chat.html 逐字一致：欢迎页在 + 菜单之后、文件输入框之前；
           对话页在权限档位之后、电脑控制之前。
           ⚠ 任务页（auto）**同样产出**（2026-12-23 用户报障「选了连接器，对话框下没显示
             对应连接器图标」）：内容由 app-automation.js 自己按**任务级选集**画
             （聊天页 picker 的 renderPickedSummary 显式跳过 #automationView，两套数字
             语义不同，绝不能互相覆盖），点击委托也由任务页自绑。
           ⚠ `hidden` 属性必须带：空选择时摘要不占位（样式 `.conn-picked-summary[hidden]`）。 */
        if (opts.showConnSummary) {
            out += connSummaryHtml(p);
        }
        if (opts.tray === false) {
            out += computerHtml(p, opts);
        }
        out += '<input type="file" class="attach-input" id="' + id(p, 'AttachInput') + '" multiple accept="*/*"/>';
        out += '<input type="file" class="attach-input" id="' + id(p, 'ImageInput') + '" multiple accept="image/*"/>';
        out += '</div>';
        out += '<div class="toolbar-right">';
        if (opts.showContextMeter) {
            out += '<div class="context-meter" id="' + id(p, 'ContextMeter') + '" style="display:none">'
                + '<button type="button" class="context-meter-btn" id="' + id(p, 'ContextMeterBtn') + '" data-i18n-title="context.meter_title">'
                + ICON.meter + '<span class="context-meter-pct" id="' + id(p, 'ContextMeterPct') + '"></span></button>'
                + '<div class="context-meter-pop" id="' + id(p, 'ContextMeterPop') + '">'
                + '<div class="context-meter-pop-title" data-i18n="context.meter_title">上下文用量</div>'
                + '<div class="context-meter-pop-body" id="' + id(p, 'ContextMeterRows') + '"></div>'
                + '</div></div>';
        }
        out += modelSelectorHtml(p, opts);
        if (opts.showSend) {
            out += '<button class="voice-btn hidden" id="' + id(p, 'VoiceBtn') + '" data-i18n-title="app.voice_input">' + ICON.voice + '</button>';
            out += '<button class="' + (opts.sendBtnClass || 'send-btn') + '" id="' + id(p, 'SendBtn') + '" data-i18n-title="app.send">' + ICON.send + '</button>';
        }
        out += '</div>';   // toolbar-right
        out += '</div>';   // toolbar
        out += trayHtml(p, opts);
        out += '</div>';   // box
        return out;
    }

    /* 把骨架写进一个占位节点（<div data-composer="welcome">…</div>）。
       占位由 app-bootstrap.js 在注入片段后扫描；找不到就跳过（宿主没声明要 composer）。 */
    function mount(placeholder) {
        if (!placeholder) return false;
        var p = placeholder.getAttribute('data-composer');
        if (!p) return false;
        var cfg = CONFIGS[p];
        if (!cfg) { console.error('[composer-dom] 未知宿主前缀：' + p); return false; }
        placeholder.outerHTML = html(cfg);
        return true;
    }

    function mountAll(scope) {
        var root = scope || document;
        var nodes = root.querySelectorAll('[data-composer]');
        for (var i = 0; i < nodes.length; i++) mount(nodes[i]);
        return nodes.length;
    }

    /* 三处宿主的配置。差异只在 id 前缀与「任务页不该有发送按钮 / chip 行」这两点，
       其余骨架完全同一份 —— 这就是「保持一模一样」的落点。 */
    var CONFIGS = {
        welcome: {
            prefix: 'welcome',
            boxClass: 'welcome-input-box',
            boxId: 'welcomeDropZone',
            toolbarClass: 'welcome-toolbar',
            placeholderKey: 'app.placeholder_welcome',
            autofocus: true,
            showSend: true,
            sendBtnClass: 'welcome-send-btn',
            /* 上游 2026-12-17 新增的「已选连接器摘要」入口（位置：+ 菜单之后、文件框之前） */
            showConnSummary: true
        },
        chat: {
            prefix: 'chat',
            boxClass: 'input-box',
            boxId: 'chatDropZone',
            toolbarClass: 'input-toolbar',
            placeholderKey: 'app.placeholder_chat',
            showSend: true,
            showContextMeter: true,
            /* 进入对话后不再展示工作空间选择器（切换工作空间 = 回欢迎页开新会话），
               故无托盘；权限与电脑控制在 toolbar-left 内（现状如此）。 */
            tray: false,
            /* 同上；对话页的位置在权限档位之后、电脑控制之前（与上游 chat.html 逐字一致） */
            showConnSummary: true
        },
        auto: {
            prefix: 'auto',
            boxClass: 'auto-composer',
            boxId: 'autoComposer',
            toolbarClass: 'auto-composer-toolbar',
            textareaClass: 'auto-composer-textarea',
            modelExtraClass: 'auto-model-selector',
            placeholderKey: 'settings.loop.task_prompt_placeholder',
            /* 历史 id：本页一整套函数（autoPromptEl / autoCmdCompleteOnInput / autoGrowPrompt…）
               按 `autoPrompt` 取输入框，按 `autoAccessLabel` 写权限文案。改 id 等于改一整片
               调用点，故用 overrides 如实保留，而不是让宿主再拼一份骨架。 */
            idOverrides: { Input: 'autoPrompt' },
            accessLabelId: 'autoAccessLabel',
            /* 任务页的工作空间选择器必须避开 .workspace-selector*（聊天页全局委托）。
               子部件前缀单独给（.auto-ws-*）：automation.css 就是按这套短名写的，
               拿外层类拼后缀会产出零条规则命中的类名（见 workspaceHtml 注释）。 */
            workspaceClass: 'auto-ws-selector',
            workspaceParts: 'auto-ws',
            /* 任务表单提交走页脚「保存」：不发消息，故无语音 / 发送按钮 */
            showSend: false,
            /* 与聊天页同款「已选连接器摘要」入口：任务级选集由 app-automation.js 自己画
               （前三个图标 + 总数），点它复用同一个连接器二级面板。 */
            showConnSummary: true,
            /* 任务页没有 chip 行：技能以 `/id ` 文本形态留在指令里 */
            showSkillChips: false,
            /* 任务页没有拖放受理（app-ui.js 只绑欢迎/对话两个落区），
               也没有拖拽高度手柄（高度由 autoGrowPrompt 自适应）——
               不产出这两个没人绑的死控件。 */
            showDropZone: false,
            showResizeHandle: false
        }
    };

    var api = { html: html, mount: mount, mountAll: mountAll, CONFIGS: CONFIGS };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.GourdComposerDom = api;
})(typeof window !== 'undefined' ? window : this);
