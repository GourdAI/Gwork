/* model-dropdown-ui.js — 模型下拉框公共能力：关键词搜索 + 服务商分组折叠 + 打开定位
 *
 * 供三处选择器复用（聊天页 app-history.js / 定时任务 app-automation.js / ACP 设置 app-settings-acp.js）：
 *   - searchHtml()      : 吸顶搜索框骨架（带 data-i18n-placeholder，语言切换自动跟随）
 *   - render()          : 统一渲染分组 + 折叠 wrapper + 条目 + 空态，返回命中信息
 *   - toSegments()      : 把 ModelListOrder.buildEntries 的扁平 entries 折成分段（按分组键归并，同渠道不相邻也只出一个标题）
 *   - 折叠态            : localStorage 持久化，按 provider 记录「用户显式操作」；未操作过的组走默认策略
 *   - scrollToActive()  : 打开下拉时把滚动定位到当前选中模型（居中；项不可见时安全降级）
 *
 * 设计约定：
 *   1. 分组语义不在本模块决定 —— 调用方传入 segments，保序（聊天/定时任务）或 map 聚合（ACP）都支持。
 *   2. 搜索期间忽略折叠态，命中组一律展开，避免「搜到了但看不见」。
 *   3. provider 命中关键词时整组视为命中，方便「按服务商筛选」。
 *   4. 打开定位由调用方在展开（open class 生效）之后调用——几何量取依赖容器已参与布局。
 */
(function (root, factory) {
    var api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.GourdModelDropdown = api;
})(typeof window !== 'undefined' ? window : this, function () {
    'use strict';

    var STORE_KEY = 'gourd-model-group-collapsed';
    // 服务商数量达到该阈值时，未被用户显式操作过的组默认折叠（只留当前模型所在组展开）
    var AUTO_COLLAPSE_THRESHOLD = 3;

    function escapeHtml(str) {
        return String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /* ===================== 折叠态持久化 ===================== */

    // 仅记录用户显式折叠/展开过的 provider：{ "<provider>": true|false }
    // 未出现在表中的组交给默认策略，从而「服务商变多时自动收起」与「用户手动指定」互不打架。
    function readStore() {
        try {
            var raw = localStorage.getItem(STORE_KEY);
            if (!raw) return {};
            var obj = JSON.parse(raw);
            return (obj && typeof obj === 'object') ? obj : {};
        } catch (e) { return {}; }
    }

    function writeStore(store) {
        try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) { /* 存储不可用时忽略 */ }
    }

    function groupKey(provider) {
        return provider || '__other__';
    }

    /**
     * 该组当前是否折叠。
     * @param provider 服务商名（空串表示「其他」组）
     * @param ctx      { groupCount, currentProvider } 用于默认策略
     */
    function isCollapsed(provider, ctx) {
        ctx = ctx || {};
        var store = readStore();
        var key = groupKey(provider);
        if (typeof store[key] === 'boolean') return store[key];
        // 默认策略：服务商较多时只展开当前模型所在组；较少时全展开（贴近改造前行为）
        if ((ctx.groupCount || 0) < AUTO_COLLAPSE_THRESHOLD) return false;
        return (provider || '') !== (ctx.currentProvider || '');
    }

    function setCollapsed(provider, collapsed) {
        var store = readStore();
        store[groupKey(provider)] = !!collapsed;
        writeStore(store);
    }

    /** 切换并返回切换后的折叠状态 */
    function toggleCollapsed(provider, ctx) {
        var next = !isCollapsed(provider, ctx);
        setCollapsed(provider, next);
        return next;
    }

    /* ===================== 关键词匹配 ===================== */

    // 空格分词后按 AND 匹配：「aws son」可同时约束服务商与模型名
    function parseQuery(query) {
        var text = String(query == null ? '' : query).toLowerCase().trim();
        if (!text) return [];
        return text.split(/\s+/);
    }

    function haystackOf(model, provider) {
        var parts = [
            model && model.name,
            model && model.model,
            model && model.desc,
            model && model.description,
            (model && model.provider) || provider
        ];
        var s = '';
        for (var i = 0; i < parts.length; i++) {
            if (parts[i]) s += String(parts[i]).toLowerCase() + ' ';
        }
        return s;
    }

    function matchTerms(haystack, terms) {
        for (var i = 0; i < terms.length; i++) {
            if (haystack.indexOf(terms[i]) === -1) return false;
        }
        return true;
    }

    /** 单个模型是否命中关键词（provider 作为可搜索字段之一） */
    function matchModel(model, query, provider) {
        var terms = parseQuery(query);
        if (!terms.length) return true;
        return matchTerms(haystackOf(model, provider), terms);
    }

    /* ===================== 数据整形 ===================== */

    /**
     * 把 ModelListOrder.buildEntries() 的扁平结果折成分段。
     * 按「分组键」归并：同一渠道的模型即使被其它渠道隔开，也归入同一个标题下
     * （组的位置 = 该渠道首次出现处，组内保持接口顺序）。
     *
     * 【为什么不再要求相邻】改前严格按相邻分段，设计前提是「同一 provider 不会
     * 交错出现」。但内核 settings.models 是 IndexMap，顺序 = settings.json 物理
     * 顺序；「同步模型」对已存在的条目原地更新、不挪位，后来添加的渠道模型会
     * 追加在尾部。于是先加渠道 A、再加 B、最后给 A 同步新模型时，列表就变成
     * A…B…A…，下拉里渲染出两个同名标题（用户看到「Aionly 209 / Aionly 10」）。
     * 11-10 曾想用 providerId 主键解决，但 Rust 内核 ModelConfig 没有该字段、
     * /web/chat/models 也不下发，分组键实际恒为 provider 名称——问题从未消失。
     *
     * 归并后的 groupCount 以渠道数计（影响默认折叠策略），计数 = 该渠道全部可见
     * 模型数，不再是「这一段」的数量。
     *
     * @param entries [{type:'provider',provider,key} | {type:'model',model}]
     * @return [{provider, key, models}]  按渠道首次出现顺序
     */
    function toSegments(entries) {
        var segments = [];
        var byKey = {};
        for (var i = 0; i < (entries || []).length; i++) {
            var entry = entries[i];
            if (!entry) continue;
            var ekey;
            if (entry.type === 'provider') {
                ekey = entry.key != null ? String(entry.key) : (entry.provider || '');
                // 已有同键组：只合并、不新建标题（位置与展示名沿用首次出现处）
                if (byKey[ekey] !== undefined) continue;
                byKey[ekey] = segments.length;
                segments.push({ provider: entry.provider || '', key: ekey, models: [] });
                continue;
            }
            if (entry.type === 'model') {
                var m = entry.model;
                // 与 ModelListOrder.groupKeyOf 同口径：模型 key 优先 providerId，缺失退回 provider 名。
                // 归属以模型自身的 key 为准，而不是「最近一个标题」——标题缺失/错位时
                // 条目不会被塞进上一个渠道的组里。
                var mid = m && m.providerId;
                ekey = (mid !== null && mid !== undefined && String(mid) !== '') ? String(mid) : String((m && m.provider) || '');
                if (byKey[ekey] === undefined) {
                    // 没有标题前导的孤立模型：以其 provider 命名新组
                    byKey[ekey] = segments.length;
                    segments.push({ provider: (m && m.provider) || '', key: ekey, models: [] });
                }
                segments[byKey[ekey]].models.push(m);
            }
        }
        return segments;
    }

    /** 去掉「服务商-」前缀的展示短名（分组标题已展示服务商，条目内不重复） */
    function shortName(name, provider) {
        var p = provider || '';
        if (p && name && String(name).indexOf(p + '-') === 0) {
            var rest = String(name).substring(p.length + 1);
            if (rest) return rest;
        }
        return name;
    }

    /* ===================== 渲染 ===================== */

    function searchHtml(placeholder, i18nKey) {
        return '<div class="model-dropdown-search">'
            + '<svg class="model-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
            + '<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>'
            + '<input type="text" class="model-search-input" autocomplete="off" spellcheck="false"'
            + ' data-i18n-placeholder="' + escapeHtml(i18nKey || 'history.model_search_placeholder') + '"'
            + ' placeholder="' + escapeHtml(placeholder || '') + '" />'
            + '<span class="model-search-clear" style="display:none">&#10005;</span>'
            + '</div>';
    }

    /**
     * 渲染分组列表。
     * @param opts {
     *   segments        : [{provider, models:[...]}]
     *   query           : 搜索关键词
     *   currentModel    : 当前选中模型名（用于 active 态与默认展开组）
     *   currentProvider : 当前选中模型的服务商
     *   otherLabel      : 空 provider 组的标题文案
     *   emptyText       : 无命中时的空态文案
     *   toggleTitle     : 组头 title 提示
     *   itemHtml        : function(model, active, provider) -> string  条目内部 HTML（由各页决定）
     * }
     * @return { html, matched, firstModel }
     */
    function render(opts) {
        opts = opts || {};
        var segments = opts.segments || [];
        var terms = parseQuery(opts.query);
        var searching = terms.length > 0;
        var currentModel = opts.currentModel;
        var html = '';
        var matched = 0;
        var firstModel = null;

        var ctx = { groupCount: segments.length, currentProvider: opts.currentProvider || '' };

        for (var gi = 0; gi < segments.length; gi++) {
            var seg = segments[gi] || {};
            var provider = seg.provider || '';
            var models = seg.models || [];

            // 服务商名命中时整组保留，便于「按服务商筛选」
            var providerHit = searching && matchTerms(provider.toLowerCase(), terms);
            var visible = [];
            for (var mi = 0; mi < models.length; mi++) {
                var m = models[mi];
                if (!searching || providerHit || matchTerms(haystackOf(m, provider), terms)) visible.push(m);
            }
            if (!visible.length) continue;

            // 搜索期间忽略折叠态：命中组一律展开
            var collapsed = searching ? false : isCollapsed(provider, ctx);
            var label = provider || opts.otherLabel || '';

            html += '<div class="model-dropdown-group-wrap' + (collapsed ? ' collapsed' : '') + '"'
                + ' data-provider="' + escapeHtml(provider) + '">'
                + '<div class="model-dropdown-group" data-provider="' + escapeHtml(provider) + '"'
                + (opts.toggleTitle ? ' title="' + escapeHtml(opts.toggleTitle) + '"' : '') + '>'
                + '<svg class="model-group-arrow" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
                + '<polyline points="6 4 10 8 6 12"/></svg>'
                + '<span class="model-group-name">' + escapeHtml(label) + '</span>'
                + '<span class="model-group-count">' + visible.length + '</span>'
                + '</div>'
                + '<div class="model-dropdown-group-items">';

            for (var vi = 0; vi < visible.length; vi++) {
                var model = visible[vi];
                var active = model && model.name === currentModel;
                if (firstModel === null && model) firstModel = model.name;
                matched++;
                html += opts.itemHtml ? opts.itemHtml(model, !!active, provider) : '';
            }

            html += '</div></div>';
        }

        if (!matched) {
            html += '<div class="model-dropdown-empty">' + escapeHtml(opts.emptyText || '') + '</div>';
        }

        return { html: html, matched: matched, firstModel: firstModel };
    }

    /* ===================== 打开定位 ===================== */

    /**
     * 把列表滚动位置定位到当前选中模型（.model-dropdown-item.active）。
     * 打开下拉时调用：选中项完整可见时视觉居中；项高于可视区时对齐顶部（模型名与关联 chips 优先露出）；
     * 找不到选中项、或选中项不可见（所在组被折叠 / 容器未展开）时不做任何事并返回 false，
     * 由调用方决定降级（三处调用点均退回置顶，保证每次打开姿态确定）。
     * @param listEl .model-dropdown-list 滚动容器
     * @return boolean 是否执行了定位
     */
    function scrollToActive(listEl) {
        if (!listEl || typeof listEl.querySelector !== 'function') return false;
        var active = listEl.querySelector('.model-dropdown-item.active');
        // offsetHeight 为 0 表示项不在可视布局中（组被折叠 display:none，或下拉尚未展开）
        if (!active || !active.offsetHeight) return false;
        var listTop = listEl.getBoundingClientRect().top;
        var itemRect = active.getBoundingClientRect();
        var visibleH = listEl.clientHeight;
        var delta = itemRect.top - listTop;
        // 居中：目标 = 当前滚动 + 相对偏移 - 上下剩余空隙的一半；项高于可视区时退化为顶部对齐
        var target = (itemRect.height > visibleH)
            ? listEl.scrollTop + delta
            : listEl.scrollTop + delta - (visibleH - itemRect.height) / 2;
        var maxScroll = Math.max(0, listEl.scrollHeight - visibleH);
        if (target < 0) target = 0;
        if (target > maxScroll) target = maxScroll;
        listEl.scrollTop = target;
        return true;
    }

    return {
        STORE_KEY: STORE_KEY,
        AUTO_COLLAPSE_THRESHOLD: AUTO_COLLAPSE_THRESHOLD,
        escapeHtml: escapeHtml,
        isCollapsed: isCollapsed,
        setCollapsed: setCollapsed,
        toggleCollapsed: toggleCollapsed,
        parseQuery: parseQuery,
        matchModel: matchModel,
        toSegments: toSegments,
        shortName: shortName,
        searchHtml: searchHtml,
        render: render,
        scrollToActive: scrollToActive
    };
});
