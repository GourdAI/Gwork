/* ===== app-dom-park.js — 折叠态正文「停泊」（DOM park）=====
   【为什么需要】
   2026-12-25 实测（CDP Memory.getDOMCounters + 逐子树统计，1280×860 视口、35 条消息的会话）：
     · body 内总节点        160,197
     · 其中 display:none 的正文容器（.thinking-block-body / .tool-card-body）内 108,012 个
     · .thinking-block.turn-batch-collapsed 内 111,197 个、.tool-card.turn-batch-collapsed 内 18,466 个
     · 视口内仅 21,382 个节点（7/35 行），视口外 123,572 个
   也就是说 **约 2/3 的 DOM 是「折叠着、永远不显示、却完整驻留」的正文**。CSS 的
   `content-visibility:auto` 与 `display:none` 只省布局与绘制，节点、文本节点、事件监听、
   Blink 侧对象一个都不省 —— 渲染进程私有内存因此长期停在 245MB 量级。

   【做什么】
   正文容器处于「不可见」状态时，把它内部的 HTML 收成一个字符串（WeakMap 持有）并清空
   子节点；一旦要显示（批次展开 / 思考块展开 / 工具卡展开 / 回放重建），原样还原。
   行为完全等价：还原的是当初序列化出去的同一份 HTML，不重新解析 markdown、不重新高亮。

   【安全边界（不满足就整块跳过，宁可不省）】
     1. 流式中：块带 .streaming，或其 .md-content 上挂着 active 的增量渲染器 —— 停泊会丢
        正在写入的落点；
     2. 含 iframe/video/audio/input/select/textarea/details/[contenteditable]：srcdoc 预览
        iframe 一旦被序列化，document 直接销毁且无法原样还原；
     3. 含 mermaid 代码块：进程可能还在排队注入，挂起会被打断；
     4. 含 <a href>：链接上可能挂了直接监听器，innerHTML 往返会丢（统一不碰）；
     5. 含 .code-copy-btn / .code-preview-btn 以外的 button：同样可能是直接监听器；
     6. 含 <script>：停泊/还原是一次 innerHTML 往返，绝不允许脚本在还原时被重新求值
        （净化层理论上已剥掉，此处再挡一道）。
   还原时对代码块按钮做「摘掉旧按钮 → addCodeBlockButtons 重新挂监听」的重绑。

   【写方约定（2026-12-25 code review 补）】
   停泊记录是「正文容器 → 旧 HTML」的快照，因此：
     · 任何即将【清空 / 重写】正文容器的代码，必须先调 GourdDomPark.invalidate(容器)，
       否则记录里的旧 HTML 会在下次展开时被前置还原（表现为旧内容重复出现在新内容之上）；
     · 任何需要【按当前 DOM 结构】在正文容器里定位子节点（querySelector / find）的代码，
       必须先调 GourdDomPark.restore(容器)，否则停泊期间子节点已被清空、查询恒为 null；
     · 成员被整体移除时记录由观察者自动作废，无需手工清理。
     · 「搬动」成员必须在同一任务内完成（摘下后立刻插回）：跨任务 / 跨帧的搬动在摘下那一刻
       会被观察者按「移除」作废记录，正文就丢了；这类路径必须先 restore() 或 invalidate()。
       现存搬动（appendCardToBatch 用 DocumentFragment 收编）都在同一任务内。

   【与既有体系的关系】
   applyMembers / noteProcessInsert / 思考块与工具卡的 expanded 开关在改完 class 之后
   同步调用 syncMember()（保证随后 refreshWindow 量到的是还原后的真实高度）；其余路径
   （回放重建、整轮 Compact、任意第三方改 class）由 messages-wrap 上的 MutationObserver
   兜底 —— 观察者【只把「成员自身 class 变了」与「新插入的子树里的成员」标脏】，收敛时
   只处理脏成员，不再每 120ms 对整个会话做一次全量 querySelectorAll + 逐成员遍历
   （十万级节点下那是常驻的 CPU/GC 压力源）。停泊本身是幂等的，自身产生的 childList
   变更会被回调过滤掉，不会自激。 */
(function (global) {
    'use strict';

    if (typeof WeakMap !== 'function' || typeof document === 'undefined') {
        global.GourdDomPark = {
            supported: false,
            syncMember: function () { return { parked: 0, restored: 0 }; },
            syncAll: function () { return { parked: 0, restored: 0 }; },
            restoreAll: function () { return 0; },
            restore: function () { return 0; },
            invalidate: function () { return 0; },
            installObserver: function () {},
            setEnabled: function () { return 0; },
            stats: function () { return { enabled: false, parkedBodies: 0, parkedNodes: 0, parkedChars: 0 }; }
        };
        return;
    }

    var BODY_SELECTOR = '.thinking-block-body, .tool-card-body';
    var MEMBER_SELECTOR = '.thinking-block, .tool-card';
    /* 整块跳过：命中任一即不碰 */
    var UNSAFE_SELECTOR = 'iframe, video, audio, input, textarea, select, details, [contenteditable],'
        + ' .language-mermaid, a[href], script,'
        + ' button:not(.code-copy-btn):not(.code-preview-btn)';
    var CODE_BTN_SELECTOR = '.code-copy-btn, .code-preview-btn';

    var parked = new WeakMap();          // bodyEl -> { html, scrollTop, nodes }
    var parkedBodies = 0;
    var parkedNodes = 0;
    var parkedChars = 0;
    var enabled = true;
    var WALK_OK = typeof NodeFilter === 'function' && typeof document.createTreeWalker === 'function';

    /* 总开关：localStorage['gourd.domPark'] === '0' 或 setEnabled(false) 时整体停用并全量还原，
       供排查「展开后内容异常」类报障时一键回退（等价于没上这个优化）。 */
    try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem('gourd.domPark') === '0') enabled = false;
    } catch (e) { /* 隐私模式下 localStorage 不可用：按默认启用处理 */ }

    function countNodes(el) {
        if (!el || !el.firstChild) return 0;
        /* 统计口径缺失时按 0 计：只影响 stats 展示，不影响停泊本身。 */
        if (!WALK_OK) return 0;
        var n = 0;
        var w = document.createTreeWalker(el, NodeFilter.SHOW_ALL);
        while (w.nextNode()) n++;
        return n;
    }

    function isStreaming(body) {
        if (!body) return false;
        var host = body.closest ? body.closest('.streaming') : null;
        if (host) return true;
        var mds = body.querySelectorAll('.md-content');
        for (var i = 0; i < mds.length; i++) {
            var r = mds[i]._streamMd;
            if (r && r.active) return true;
        }
        return false;
    }

    function isUnsafe(body) {
        try { return !!body.querySelector(UNSAFE_SELECTOR); } catch (e) { return true; }
    }

    /* 作废一条记录（不还原）。计数器必须与 WeakMap 同增减，否则 stats 永久漂移。 */
    function dropBody(body) {
        if (!body) return false;
        var rec = parked.get(body);
        if (!rec) return false;
        parked.delete(body);
        parkedBodies--;
        parkedNodes -= (rec.nodes || 0);
        parkedChars -= rec.html.length;
        return true;
    }

    function parkBody(body) {
        if (!body || parked.has(body)) return false;
        if (!body.firstChild) return false;
        if (isStreaming(body) || isUnsafe(body)) return false;
        var nodes = countNodes(body);
        var html = body.innerHTML;
        if (!html) { body.textContent = ''; return false; }
        parked.set(body, { html: html, scrollTop: body.scrollTop || 0, nodes: nodes });
        parkedBodies++;
        parkedNodes += nodes;
        parkedChars += html.length;
        body.textContent = '';
        return true;
    }

    function restoreBody(body) {
        if (!body) return false;
        var rec = parked.get(body);
        if (!rec) return false;
        /* 停泊期间若有新内容写进来（如迟到帧），保留在后面：旧内容前置还原。 */
        body.insertAdjacentHTML('afterbegin', rec.html);
        dropBody(body);
        /* 代码块按钮上的直接监听器随 innerHTML 往返丢失：摘掉僵尸按钮后重新挂一遍。 */
        try {
            var stale = body.querySelectorAll(CODE_BTN_SELECTOR);
            for (var i = 0; i < stale.length; i++) {
                if (stale[i].parentNode) stale[i].parentNode.removeChild(stale[i]);
            }
            if (typeof global.addCodeBlockButtons === 'function') global.addCodeBlockButtons(body);
            /* 【2026-12-25 code review 修正】图片灯箱是直接绑在 <img> 上的 click 监听
               （app-message.js 的 addImageLightbox），innerHTML 往返同样会丢。该函数
               自带 data('lightbox') 幂等守卫，重复调用安全。 */
            if (typeof global.addImageLightbox === 'function') global.addImageLightbox(body);
        } catch (e) { /* 重绑失败只影响复制/预览按钮，不阻断还原 */ }
        if (rec.scrollTop) { try { body.scrollTop = rec.scrollTop; } catch (e2) { /* ignore */ } }
        return true;
    }

    function bodiesOf(member) {
        if (!member || !member.querySelectorAll) return [];
        var out = [];
        var list = member.querySelectorAll(BODY_SELECTOR);
        for (var i = 0; i < list.length; i++) out.push(list[i]);
        return out;
    }

    /* 该成员此刻的正文是否「应当可见」。批次折叠与块自身折叠是两条独立的隐藏来源，
       任一成立即隐藏。 */
    function memberHidden(member) {
        if (!member || !member.classList) return false;
        if (member.classList.contains('turn-batch-collapsed')) return true;
        if (member.classList.contains('thinking-block') && !member.classList.contains('expanded')) return true;
        if (member.classList.contains('tool-card') && !member.classList.contains('expanded')) return true;
        return false;
    }

    /* 单个成员（思考块 / 工具卡）：隐藏则停泊、可见则还原。返回 { parked, restored }。 */
    function syncMember(member) {
        var res = { parked: 0, restored: 0 };
        if (!member || !enabled) return res;
        /* 已摘出文档的成员不再收敛：它的停泊记录已随移除作废（dropRecordsIn），对游离子树
           再停泊一次只会让 stats 计数永久漂移 —— 没有第二次「移除」来配对递减。
           严格判 === false：老环境 / 测试桩没有 isConnected 时按「在文档里」处理。 */
        if (member.isConnected === false) return res;
        var bodies = bodiesOf(member);
        var hide = memberHidden(member);
        for (var i = 0; i < bodies.length; i++) {
            if (hide) { if (parkBody(bodies[i])) res.parked++; }
            else if (restoreBody(bodies[i])) res.restored++;
        }
        return res;
    }

    /* 扫一个容器下的全部成员（一次性全量收敛：仅供 setEnabled(true) 与外部显式调用）。 */
    function syncAll(root) {
        var res = { parked: 0, restored: 0 };
        if (!root || !root.querySelectorAll || !enabled) return res;
        var members = root.querySelectorAll(MEMBER_SELECTOR);
        for (var i = 0; i < members.length; i++) {
            var r = syncMember(members[i]);
            res.parked += r.parked;
            res.restored += r.restored;
        }
        return res;
    }

    /* 兜底还原（导出/打印/未知路径前的保险）。 */
    function restoreAll(root) {
        if (!root || !root.querySelectorAll) return 0;
        var n = 0;
        var bodies = root.querySelectorAll(BODY_SELECTOR);
        for (var i = 0; i < bodies.length; i++) { if (restoreBody(bodies[i])) n++; }
        return n;
    }

    /* 写方还原：target 可以是正文容器本身、成员、或任意子树根。返回还原的容器数。 */
    function restore(target) {
        if (!target) return 0;
        var n = 0;
        try {
            if (target.matches && target.matches(BODY_SELECTOR) && restoreBody(target)) n++;
            if (target.querySelectorAll) {
                var list = target.querySelectorAll(BODY_SELECTOR);
                for (var i = 0; i < list.length; i++) { if (restoreBody(list[i])) n++; }
            }
        } catch (e) { /* 还原失败不得阻断调用方的渲染路径 */ }
        return n;
    }

    /* 写方作废：调用方即将清空/重写 target 内的正文容器。返回作废的记录数。 */
    function invalidate(target) {
        if (!target) return 0;
        var n = 0;
        try {
            if (target.matches && target.matches(BODY_SELECTOR) && dropBody(target)) n++;
            if (target.querySelectorAll) {
                var list = target.querySelectorAll(BODY_SELECTOR);
                for (var i = 0; i < list.length; i++) { if (dropBody(list[i])) n++; }
            }
        } catch (e) { /* 同上 */ }
        return n;
    }

    /* ===== 兜底观察者：只收敛「脏成员」，不再全量扫会话 ===== */
    var dirty = [];
    var dirtySet = typeof Set === 'function' ? new Set() : null;
    var sweepTimer = null;

    function markMember(el) {
        if (!el || el.nodeType !== 1) return;
        if (dirtySet) dirtySet.add(el); else dirty.push(el);
    }
    function markMembersIn(node) {
        if (!node || node.nodeType !== 1) return;
        if (node.matches && node.matches(MEMBER_SELECTOR)) markMember(node);
        if (node.querySelectorAll) {
            var list = node.querySelectorAll(MEMBER_SELECTOR);
            for (var i = 0; i < list.length; i++) markMember(list[i]);
        }
        /* 正文容器被直接插进已有成员（如懒构建的卡体）：宿主成员同样要收敛一次。 */
        var host = node.closest ? node.closest(MEMBER_SELECTOR) : null;
        if (host) markMember(host);
    }
    /* 成员被整体移除：WeakMap 记录随之失去可达性，但计数器必须同步减掉。 */
    function dropRecordsIn(node) {
        if (!node || node.nodeType !== 1) return;
        if (node.matches && node.matches(BODY_SELECTOR)) dropBody(node);
        if (node.querySelectorAll) {
            var list = node.querySelectorAll(BODY_SELECTOR);
            for (var i = 0; i < list.length; i++) dropBody(list[i]);
        }
    }
    function markAll() {
        var list = document.querySelectorAll(MEMBER_SELECTOR);
        for (var i = 0; i < list.length; i++) markMember(list[i]);
    }
    function takeDirty() {
        if (!dirtySet) { var out = dirty; dirty = []; return out; }
        var list = Array.from(dirtySet);
        dirtySet.clear();
        return list;
    }
    function scheduleSweep() {
        if (!enabled || sweepTimer) return;
        sweepTimer = setTimeout(function () {
            sweepTimer = null;
            var list = takeDirty();
            for (var i = 0; i < list.length; i++) syncMember(list[i]);
        }, 120);
    }

    function installObserver() {
        if (installObserver.done || typeof MutationObserver !== 'function') return;
        installObserver.done = true;
        var mo = new MutationObserver(function (records) {
            if (!enabled) return;
            var touched = false;
            for (var i = 0; i < records.length; i++) {
                var rec = records[i];
                if (rec.type === 'attributes') {
                    /* 只有成员自身的 class 决定可见性（见 memberHidden）；正文容器与其后代
                       的 class 变化（is-edit / is-bash / hljs 之类）与可见性无关，不标脏。 */
                    if (rec.attributeName === 'class' && rec.target && rec.target.matches
                            && rec.target.matches(MEMBER_SELECTOR)) { markMember(rec.target); touched = true; }
                    continue;
                }
                if (rec.type !== 'childList') continue;
                var t = rec.target;
                /* 停泊/还原/迟到帧只动正文容器自身的子节点：忽略，避免自激。 */
                if (t && t.matches && t.matches(BODY_SELECTOR)) continue;
                /* 【2026-12-25 code review 修正】成员被**搬动**（同一任务里先从旧父节点
                   摘下、再插到新父节点，如 appendCardToBatch 把卡片收编进批次容器）时，
                   记录会被这里当「移除」作废，随后 sweep 又因为正文已空而无法重新停泊 ——
                   用户点开看到的是一张空卡，而且永远还原不回来。回调是微任务：此刻节点若
                   仍在文档里，说明它是被搬走而不是被删掉，记录必须留着。 */
                for (var r = 0; r < rec.removedNodes.length; r++) {
                    if (rec.removedNodes[r].isConnected) continue;
                    dropRecordsIn(rec.removedNodes[r]);
                }
                for (var a = 0; a < rec.addedNodes.length; a++) markMembersIn(rec.addedNodes[a]);
                if (rec.addedNodes.length || rec.removedNodes.length) touched = true;
            }
            if (touched) scheduleSweep();
        });
        var root = document.querySelector('.messages-wrap') || document.body;
        mo.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
    }

    function stats() {
        return { enabled: enabled, parkedBodies: parkedBodies, parkedNodes: parkedNodes, parkedChars: parkedChars };
    }

    /* 总开关：false 时全量还原并停止收敛；true 时立刻重新收敛一次。
       排查「展开后内容异常」类报障时可在控制台执行 GourdDomPark.setEnabled(false) 一键回退。 */
    function setEnabled(on) {
        enabled = !!on;
        if (!enabled) {
            if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
            takeDirty();
            return restoreAll(document.body);
        }
        markAll();
        scheduleSweep();
        return 0;
    }

    global.GourdDomPark = {
        supported: true,
        syncMember: syncMember,
        syncAll: syncAll,
        restoreAll: restoreAll,
        restore: restore,
        invalidate: invalidate,
        installObserver: installObserver,
        setEnabled: setEnabled,
        stats: stats
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', function () { installObserver(); markAll(); scheduleSweep(); });
    } else {
        installObserver();
        markAll();
        scheduleSweep();
    }
})(typeof window !== 'undefined' ? window : this);
