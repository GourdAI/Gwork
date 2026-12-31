/* ===== app-event-delegate.js =====
 * 消息流高频交互的【全局委托】层（2026-12-30 内存治理）。
 *
 * 【为什么要有这一层】用户报障「桌面端消息加载瞬时 2G 内存」。本机 CDP 实测
 * （50MB 流的 work-mw6lx7wo，首屏 rounds=5 + 上滑 5 页）：
 *   · 会话容器元素 114,361，文档 DOM 节点 215,791；
 *   · **Memory.getDOMCounters 的 jsEventListeners 从 2,479 涨到 17,792**。
 * 归因：每张工具卡/思考块/智能体卡/批次盖子/整轮摘要/代码块按钮/复制按钮都在
 * **自己的节点上**直接 addEventListener / $.on。节点不死监听器不解，而活动会话内
 * 历史行从不卸载（会话级 LRU 明确跳过 activeSessionId），于是监听器随翻页线性增长，
 * 每个闭包还钉住 card / bubble / sess / agentState 整条引用链。
 *
 * 【做法】把「每张卡一份」的绑定换成 document 上一份委托：
 *   · click 走冒泡委托（closest 命中 header/按钮 → 找到所属卡 → 执行原动作）；
 *   · scroll 不冒泡，改用 **捕获阶段**在 document 上收（addEventListener(..., true)），
 *     再按 ev.target 判定是思考体还是智能体卡体。
 * 动作实现仍留在 app-message.js / app-turn-display.js（本层只做「派发到谁」），
 * 通过 window.GourdMsgActions 这张动作表调用，避免把渲染细节搬进委托层。
 *
 * 【为什么绑 document 而不是 messagesWrap】回放期渲染落点是**游离**的 tempDiv
 * （app-history.js replaySession），此时建出的卡不在 messagesWrap 子树内；绑 document
 * 才能覆盖「游离渲染 → 整体移入真实容器」全过程，且天然覆盖智能体卡体内的嵌套卡。
 *
 * 【安全边界】
 *   · 只处理本层认识的 selector，其余落点零干预（不 preventDefault、不 stopPropagation）；
 *   · 找不到所属会话/动作表缺项时静默返回，绝不抛错打断其它监听器；
 *   · 幂等：install 重复调用只装一次（document 上挂标记）。
 *
 * UMD：浏览器自动 install；Node 侧 export 供契约测试用 jsdom 真跑派发。
 */
(function (root, factory) {
    var api = factory(root);
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) {
        root.GourdEventDelegate = api;
        if (root.document && typeof root.document.addEventListener === 'function') api.install(root.document);
    }
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
    'use strict';

    var INSTALLED_ATTR = '__gourdEventDelegateInstalled';

    /* 动作表：由 app-message.js / app-turn-display.js 注册实现。
       取不到就静默跳过——委托层不认识渲染细节，也不该在缺项时抛错。
       **每次派发实时读 root**，不在 install 时快照：Node 契约测试会先 install
       再装配 GourdMsgActions（浏览器里则是先装委托层、后装 app-message.js），
       快照会把「动作表还没就位」永久固化成「点击无反应」。 */
    function actions() {
        if (root && root.GourdMsgActions) return root.GourdMsgActions;
        if (typeof globalThis !== 'undefined' && globalThis.GourdMsgActions) return globalThis.GourdMsgActions;
        if (typeof window !== 'undefined' && window.GourdMsgActions) return window.GourdMsgActions;
        return null;
    }

    function call(name, a, b, c) {
        var api = actions();
        if (!api || typeof api[name] !== 'function') return false;
        api[name](a, b, c);
        return true;
    }

    function closest(el, sel) {
        if (!el || typeof el.closest !== 'function') return null;
        try { return el.closest(sel); } catch (e) { return null; }
    }

    /* 点击派发：顺序即优先级。命中即返回，绝不继续往下匹配
       （代码块按钮在卡体内部，若先匹配卡 header 会把「复制」当成「展开」）。
       【stop 标记的语义 · 2026-12-30 实测订正】本层绑在 document 冒泡阶段，stop:true
       的 ev.stopPropagation() 只能阻止「继续向上冒泡到 window/document 之上」，
       **不会**阻断 document 上其它已注册的监听（jsdom 实测：先装本层、后装另一条
       document click，两者都触发；stopPropagation 不是 stopImmediatePropagation）。
       因此原内联实现「在按钮自身 stopPropagation 挡住外层卡 header 监听」的效果，
       在本层由「命中即 return、只派发一次动作」承担 —— 外层卡不再自绑监听，
       点击也不会被误判成展开。写在这里以免后来者以为加 stop 能挡住别的委托。 */
    var CLICK_RULES = [
        /* 代码块「预览」/「复制」：原实现各自 e.stopPropagation()，这里等价照做。 */
        { sel: '.code-preview-btn', stop: true, run: function (btn) { return call('codePreview', btn); } },
        { sel: '.code-copy-btn', stop: true, run: function (btn) { return call('codeCopy', btn); } },
        /* 正文图片灯箱（只认渲染期打过标记的图，避免误接管其它图片）。 */
        { sel: 'img[data-lightbox="1"]', stop: true, run: function (img) { return call('lightbox', img); } },
        /* 整轮 Compact 摘要开关（button，气泡直接子级）。 */
        { sel: '.turn-compact-toggle', stop: true, run: function (btn) { return call('turnCompactToggle', btn); } },
        /* 轮内批次盖子（button.turn-batch-header）。 */
        { sel: '.turn-batch-header', stop: true, run: function (h) { return call('batchHeaderToggle', h); } },
        /* 并行批次组标题（div.tool-batch-header，app-message.js 建）。 */
        { sel: '.tool-batch-header', run: function (h) { var g = closest(h, '.tool-batch-group'); return g ? call('toggleExpanded', g) : false; } },
        /* 工具卡：展开/收起 + DOM 停泊同步 + 懒构建卡体 + 批次窗重测。 */
        { sel: '.tool-card-header', run: function (h) { var c = closest(h, '.tool-card'); return c ? call('toolCardToggle', c) : false; } },
        /* 思考块：展开/收起 + DOM 停泊同步 + 批次窗重测。 */
        { sel: '.thinking-block-header', run: function (h) { var b = closest(h, '.thinking-block'); return b ? call('thinkingToggle', b) : false; } },
        /* 智能体卡：展开/收起 + 批次窗重测。 */
        { sel: '.agent-card-header', run: function (h) { var c = closest(h, '.agent-card'); return c ? call('agentCardToggle', c) : false; } },
        /* 助手行「重新运行 / 继续运行 / 复制最终答案」。 */
        { sel: '.rerun-btn', run: function (btn) { return call('assistantCommand', btn, '/rerun'); } },
        { sel: '.continue-btn', run: function (btn) { return call('assistantCommand', btn, '/continue'); } },
        { sel: '.copy-btn', run: function (btn) { return call('assistantCopy', btn); } },
        /* 用户行 / steer 行的复制按钮。 */
        { sel: '.user-copy-btn', run: function (btn) { return call('userCopy', btn); } }
    ];

    function onClick(ev) {
        var target = ev && ev.target;
        if (!target) return;
        for (var i = 0; i < CLICK_RULES.length; i++) {
            var rule = CLICK_RULES[i];
            var el = closest(target, rule.sel);
            if (!el) continue;
            if (rule.stop && ev.stopPropagation) ev.stopPropagation();
            rule.run(el, ev);
            return;
        }
    }

    /* scroll 不冒泡 → 捕获阶段收。思考体与智能体卡体的「用户是否主动上翻」判定
       口径不同（前者按距底距离，后者按滚动方向），实现仍在 app-message.js。 */
    function onScrollCapture(ev) {
        var el = ev && ev.target;
        if (!el || !el.classList) return;
        if (el.classList.contains('thinking-block-body')) { call('thinkingBodyScroll', el); return; }
        if (el.classList.contains('agent-card-body')) { call('agentBodyScroll', el); return; }
    }

    function install(doc) {
        var d = doc || (root && root.document);
        if (!d || typeof d.addEventListener !== 'function') return false;
        if (d[INSTALLED_ATTR]) return false;
        d[INSTALLED_ATTR] = true;
        d.addEventListener('click', onClick, false);
        d.addEventListener('scroll', onScrollCapture, true);
        return true;
    }

    return {
        install: install,
        /* 契约测试用：直接派发一次事件（不依赖真实浏览器命中测试）。 */
        handleClick: onClick,
        handleScroll: onScrollCapture,
        CLICK_SELECTORS: CLICK_RULES.map(function (r) { return r.sel; })
    };
});