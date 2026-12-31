/**
 * 契约测试：批次成员限高滚动窗（app-turn-display.js · 2026-11 用户拍板
 * 「正在执行中限高 + 内部滚动 + 自动跟随；历史展开也限高」）。
 *
 * 与 turn-batch.test.js 的零布局假 DOM 不同，本文件给节点补【可测布局】
 * （getBoundingClientRect / ownerDocument.defaultView.getComputedStyle / style），
 * 让 refreshWindow 真跑，钉死以下不变量：
 *  1) 成员总高超过视窗（WINDOW_MAX_PX）才建窗；不足时不建、残留窗必须拆干净
 *  2) DOM 零插入：建窗前后容器 children 完全一致（邻接校验/兄弟区间不破）
 *  3) 批次总占位恒定：末成员 marginBottom = 基值 - overflow（带 !important，压过
 *     app.css 运行态/展开态的 margin !important），成员 translateY(-pos) +
 *     clip-path 裁剪 —— 总高恒等于视窗高、与 pos 无关
 *  4) running 首窗贴底（看最新）；closed 首窗从头（回顾过程）
 *  5) 贴底时新成员到达自动跟随；用户上滑离开底部后不跟；滑回底部恢复跟随
 *  6) 收起/一键回退（clearBatch）必须拆窗：transform/clip/margin 全还原
 *  7) wheel 在窗内滚动、到边界放行（不 preventDefault）
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const batch = require(path.join(__dirname, '..', 'ui', 'js', 'app-turn-display.js'));

/* ---- 可测布局的假 DOM：在 turn-batch.test.js 极简桩上补几何 ---- */
const VIEW = { getComputedStyle: () => ({ marginTop: '2px', marginBottom: '2px' }) };
const DOC = { defaultView: VIEW };

let el = function (tag, classes, height) {
    classes = classes || [];
    const node = {
        nodeType: 1, tagName: (tag || 'div').toUpperCase(),
        _classes: new Set(classes), _attrs: {}, children: [], parentNode: null,
        textContent: '', _h: height || 0,
        style: {
            /* 真 DOM 的 CSSStyleDeclaration 子集：!important 写入走 setProperty，
               removeProperty 清空。裸属性赋值（transform/clipPath）保持可直读。 */
            setProperty(p, v, prio) {
                const camel = p.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                node.style[camel] = v;
                (node._prios = node._prios || {})[p] = prio || '';
            },
            removeProperty(p) {
                const camel = p.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
                node.style[camel] = '';
                if (node._prios) delete node._prios[p];
            }
        },
        ownerDocument: DOC,
        /* 几何：parentNode 链上有 _layoutVer 时按【兄弟 margin 折叠】语义现算
           布局位（每次读 rect 都重算，写样式后无需手动 relayout）；rect.top =
           布局位 + translateY 视觉位移（与真 DOM 一致）。无 _layoutVer 的旧桩
           top 恒 0 → 实现回落加法模型（兼容既有零布局用例）。 */
        getBoundingClientRect() {
            let ty = 0;
            const m = /translateY\((-?[\d.]+)px\)/.exec(node.style.transform || '');
            if (m) ty = parseFloat(m[1]);
            let top = ty;
            let p = node.parentNode;
            while (p) { if (p._layoutVer) { top += layoutTopOf(p, node); break; } p = p.parentNode; }
            return { height: node._h, top, bottom: top + node._h };
        },
        contains(n) {
            if (n === node) return true;
            for (const c of node.children) if (c.contains && c.contains(n)) return true;
            return false;
        },
        classList: {
            contains: (c) => node._classes.has(c),
            add: (c) => node._classes.add(c),
            remove: (c) => node._classes.delete(c),
            toggle: (c) => {
                if (node._classes.has(c)) { node._classes.delete(c); return false; }
                node._classes.add(c); return true;
            }
        },
        get className() { return Array.from(node._classes).join(' '); },
        set className(v) { node._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
        set innerHTML(v) {
            node.children = [];
            const re = /<span class="([\w-]+)"[^>]*>([\s\S]*?)<\/span>/g;
            let m;
            while ((m = re.exec(String(v)))) {
                const c = el('span', m[1].split(/\s+/));
                c.textContent = m[2].replace(/<[^>]*>/g, '');
                c.parentNode = node;
                node.children.push(c);
            }
        },
        setAttribute(k, v) { node._attrs[k] = String(v); },
        getAttribute(k) { return node._attrs[k] === undefined ? null : node._attrs[k]; },
        removeAttribute(k) { delete node._attrs[k]; },
        matches(sel) {
            return sel.split(',').map(s => s.trim()).some(s => {
                if (s.startsWith('.')) return node._classes.has(s.slice(1).split(/\s|>|\./)[0]);
                return false;
            });
        },
        querySelector(sel) { return queryAll(node, sel)[0] || null; },
        querySelectorAll(sel) { return queryAll(node, sel); },
        appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
        insertBefore(c, ref) {
            const old = node.children.indexOf(c);
            if (old >= 0) node.children.splice(old, 1);
            c.parentNode = node;
            const i = ref ? node.children.indexOf(ref) : -1;
            if (i < 0) node.children.push(c); else node.children.splice(i, 0, c);
            return c;
        },
        removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
        /* 真 DOM 的 cloneNode(false) 浅克隆（通用桩能力；memberMetrics 已不再用它读 margin，见文末护栏） */
        cloneNode(deep) {
            const c = el(node.tagName.toLowerCase(), Array.from(node._classes), node._h);
            c._isClone = true;
            c._attrs = Object.assign({}, node._attrs);
            c.parentNode = null;
            if (deep) {
                for (const k of node.children) c.children.push(k);
            }
            return c;
        },
        addEventListener(ev, fn) { (node._listeners = node._listeners || {})[ev] = fn; },
        click() { if (node._listeners && node._listeners.click) node._listeners.click({ stopPropagation() {} }); },
        wheel(target, deltaY, deltaMode) {
            const fn = node._listeners && node._listeners.wheel;
            if (!fn) return null;
            const ev = { target, deltaY, deltaMode: deltaMode || 0, prevented: false, preventDefault() { this.prevented = true; } };
            fn(ev);
            return ev;
        }
    };
    function queryAll(root, sel) {
        const out = [];
        const parts = sel.split(',').map(s => s.trim());
        parts.forEach(p => {
            const classes = (p.match(/\.([\w-]+)/g) || []).map(s => s.slice(1));
            const attrM = p.match(/\[([\w-]+)(?:="([^"]*)")?\]/);
            function walk(n) {
                for (const c of n.children) {
                    let hit = classes.length > 0 && classes.every(cl => c._classes.has(cl));
                    if (attrM) {
                        const v = c._attrs[attrM[1]];
                        hit = attrM[2] !== undefined ? v === attrM[2] : v !== undefined;
                    }
                    if (hit) out.push(c);
                    walk(c);
                }
            }
            walk(root);
        });
        return out;
    }
    return node;
}
global.document = { createElement: (t) => el(t, []) };
/* 【2026-12-30 内存治理】盖子/摘要按钮的点击已由 app-event-delegate.js 在 document 上
   统一委托（不再每节点一份监听器）。桩必须补上事件派发链，否则 node.click() 打空 ——
   helper 只做 closest + 冒泡派发，动作仍走真实模块，不复制任何产品逻辑。 */
const __delegateStub = require('./helpers/delegate-stub.js').install({ el: el, batch: batch });
/* 测试自建的节点同样要能派发点击（模块内部建的由 createElement 包装覆盖）。 */
const __elRaw = el;
el = function (tag, classes, extra) { return __delegateStub.patch(__elRaw(tag, classes, extra)); };

const WIN = batch.WINDOW_MAX_PX;
const ROW = 29;   // 每行几何：h=25 + mt2 + mb2 = 29px 占位

function mkBubble() { return el('div', ['msg-bubble'], 0); }
function mkSess(bubble) {
    const md = el('div', ['md-content'], 0);
    bubble.appendChild(md);
    return { currentBubbleEl: md, _replaying: false };
}
function addRow(b, sess, h) {
    const card = el('div', ['tool-card'], h === undefined ? 25 : h);
    b.insertBefore(card, sess.currentBubbleEl);
    return { card, header: batch.noteProcessInsert(sess, card) };
}
/* 【2026-12-08 用户三次拍板：运行中不建窗】running 态批次完全平铺，
   成员按文档流自然堆叠（不量高度/不写负 margin/不打 clip/不挂 RO）。
   限高窗只在 closed（收口后 / 用户点开历史批次）形态生效。
   故所有「建窗几何」断言必须先把批次收口再点开 —— helper 把这条前置统一起来，
   避免逐个用例重复 closeBatch + click 造成遗漏。 */
function closedOpen(b, sess) {
    batch.closeBatch(sess);
    const h = b.querySelector('.turn-batch-header');
    h.click();
    return h;
}
function num(v) { return parseFloat(v) || 0; }

/* 按【真实 CSS 兄弟 margin 折叠】语义现算 container 内 target 的布局顶：
   相邻间距 = max(正部) + Σ(负部)（正 margin 折叠取大者；末成员负 mb 与
   后续正 mt 的折叠恰好加法语义）。inline 补偿带 !important 视为生效值；
   未写 inline 用基值 2px（盖子 margin 记 0，与主气泡运行态 margin:0 同形）。 */
function layoutTopOf(container, target) {
    const mval = (n, prop) => {
        const v = n.style[prop];
        return (v === '' || v === undefined) ? 2 : num(v);
    };
    const collapse = (a, c) => Math.max(a, 0) + Math.max(c, 0)
        - Math.min(Math.max(a, 0), Math.max(c, 0)) + Math.min(a, 0) + Math.min(c, 0);
    let y = 0, prevMb = null;
    for (const c of container.children) {
        if (c._classes.has('turn-batch-collapsed')) continue;
        /* 桩几何只模拟过程行：盖子/正文壳记 0 高 0 margin（真实盖子高未桩化，
           而实现的 rect 差分原点取首成员，与盖子几何无关，两边口径一致） */
        const isRow = c._classes.has('tool-card') || c._classes.has('thinking-block');
        /* 非过程行（盖子/正文壳）在真实 CSS 里是零高零 margin 的折叠穿透体：
           完全跳过，让过程行兄弟直接相邻折叠（mb_prev 与 mt_next 取 max）。
           旧桩把盖子当 0 margin 实体断链，末行负 mb 被「吞」掉不传播，
           与真实浏览器（负 margin 穿过空壳作用于下一实体兄弟）不符。 */
        if (!isRow) continue;
        const mt = mval(c, 'marginTop');
        y += prevMb === null ? mt : collapse(prevMb, mt);
        if (c === target) return y;
        y += c._h;
        prevMb = mval(c, 'marginBottom');
    }
    return 0;
}
/* 成员区真实布局总高（首成员布局顶 → 末成员底 + 末 mb），折叠语义。
   口径与实现 windowGeometry.total 一致：末行 mb 下缘（含负值）——
   负 mb 把后续内容上提，正是「吃掉溢出」的补偿语义，必须计入。 */
function layoutSpanOf(rows) {
    if (!rows.length) return 0;
    const b = rows[0].parentNode;
    const firstTop = layoutTopOf(b, rows[0]);
    const last = rows[rows.length - 1];
    const mbv = last.style.marginBottom;
    const mb = (mbv === '' || mbv === undefined) ? 2 : num(mbv);
    return layoutTopOf(b, last) + last._h + mb - firstTop;
}

test('★ 超过视窗才建窗：8 行以内平铺、第 9 行起 windowed', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 8; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    assert.ok(!h._classes.has('turn-batch-windowed'), '8×29=232 恰等于视窗，不建窗');
    const ninth = addRow(b, sess);
    assert.equal(ninth.header, h, '仍同一批次');
    assert.ok(h._classes.has('turn-batch-windowed'), '第 9 行超限：running 态同样建窗（用户拍板：运行中限高）');
    assert.equal(h._winOverflow, 9 * ROW - WIN);
    assert.equal(h._winPos, h._winOverflow, 'running 首窗贴底看最新');
    h = closedOpen(b, sess);
    assert.ok(h._classes.has('turn-batch-windowed'), '收口后点开：9 行超限必须建窗');
    assert.equal(h._winPos, 0, 'closed 点开从头看');
});

test('★ DOM 零插入：建窗前后容器 children 完全一致（邻接/兄弟区间不破）', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) h = addRow(b, sess).header;
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h._classes.has('turn-batch-windowed'));
    // 盖子 + 12 成员 + 正文指针壳 = 14，无任何垫片/包装
    assert.equal(b.children.length, 14, '不得插入垫片或包装节点');
    assert.equal(batch.membersOf(h).length, 12, '成员区间完整');
    // 建窗后新成员开【新】批次：closedOpen 已把旧批次收口，新过程行按边界规则开新盖子
    const next = addRow(b, sess);
    assert.notEqual(next.header, h, '已收口批次不得再收新成员');
    assert.ok(next.header, '新过程行必须开新盖子');
});

test('★ 批次总占位恒定 = 视窗高：末 margin -= overflow、translateY(-pos)，与 pos 无关', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    const overflow = h._winOverflow;
    const pos = h._winPos;
    const first = rows[0], last = rows[rows.length - 1];
    assert.equal(num(last.style.marginBottom), 2 - overflow, '末成员 marginBottom = 基值 - overflow');
    assert.equal(pos, 0, 'closed 点开首窗 pos=0');
    assert.equal(first.style.transform, '', 'pos=0 不写 translateY');
    // 注意 num('0px')=0 是 falsy：空串判断必须显式，不能用 || 回落
    const mval = (v) => (v === '' || v === undefined) ? 2 : num(v);
    const totalOf = () => rows.reduce((s, r) =>
        s + 25 + mval(r.style.marginTop) + mval(r.style.marginBottom), 0);
    assert.equal(totalOf(), WIN, '窗口态批次总占位必须恒等于视窗高');
    // 滚到中间：占位不随 pos 漂移
    b.wheel(h._winVisible[5], 100000);
    assert.notEqual(h._winPos, pos, 'closed 窗内可滚');
    assert.equal(totalOf(), WIN, '滚动中占位仍恒定（后续内容不漂移）');
});

test('★ running 态同样限高（用户 2026-12-13 拍板恢复）；closed 首窗从头回顾', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) h = addRow(b, sess).header;
    assert.equal(h.getAttribute('data-batch-state'), 'running');
    assert.ok(h._classes.has('turn-batch-windowed'), 'running 态超窗必须建窗（与移动端 232px 限高同口径）');
    assert.equal(h._winPos, h._winOverflow, 'running 首窗贴底看最新');
    h = closedOpen(b, sess);
    assert.equal(h.getAttribute('data-batch-state'), 'closed');
    assert.equal(h._winPos, 0, 'closed 批次点开后从头看');
});

test('★ 贴底自动跟随；上滑离开底部后暂停；滑回底部恢复', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) h = addRow(b, sess).header;
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    b.wheel(h._winVisible[5], 100000);
    assert.equal(h._winPos, h._winOverflow, '前置：滚到贴底');
    // 用户上滑（wheel 负向，量小于 overflow 保证不越界）
    const before = h._winPos;
    const delta = Math.min(60, before);
    const ev = b.wheel(h._winVisible[5], -delta);
    assert.ok(ev && ev.prevented, '窗内滚动必须吃掉 wheel');
    assert.equal(h._winPos, before - delta);
    // 离开底部后新成员到达 → 不跟
    const stay = h._winPos;
    addRow(b, sess);
    assert.equal(h._winPos, stay, '用户上滑查看时不得强行拉回底部');
    // 滑回底部 → 恢复跟随
    b.wheel(h._winVisible[5], 100000);
    assert.equal(h._winPos, h._winOverflow);
    addRow(b, sess);
    assert.equal(h._winPos, h._winOverflow, '回到底部后恢复自动跟随');
});

test('★ wheel 到边界放行：顶部继续上滑 / 底部继续下滑都不 preventDefault', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) h = addRow(b, sess).header;
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    // 先到顶
    b.wheel(h._winVisible[5], -100000);
    assert.equal(h._winPos, 0);
    const evTop = b.wheel(h._winVisible[5], -50);
    assert.ok(evTop && !evTop.prevented, '顶部边界必须放行给页面滚动');
    // 再到底
    b.wheel(h._winVisible[5], 100000);
    const evBottom = b.wheel(h._winVisible[5], 50);
    assert.ok(evBottom && !evBottom.prevented, '底部边界必须放行给页面滚动');
});

test('★ 收起拆窗：transform/clip/margin 全还原，再展开重建', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    h.click();   // 收起
    assert.ok(!h._classes.has('turn-batch-windowed'), '收起必须拆窗');
    for (const r of rows) {
        assert.equal(r.style.transform, '', 'transform 必须还原');
        assert.equal(r.style.clipPath, '', 'clip 必须还原');
        assert.equal(r.style.marginTop, '', 'margin 补偿必须还原');
        assert.equal(r.style.marginBottom, '', 'margin 补偿必须还原');
    }
    h.click();   // 再展开
    assert.ok(h._classes.has('turn-batch-windowed'), '再展开重建窗');
});

test('★ clearBatch 一键回退：拆窗 + 摘盖子，成员回到裸平铺', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    const rows = [];
    for (let i = 0; i < 12; i++) rows.push(addRow(b, sess).card);
    batch.clearBatch(b);
    assert.equal(b.querySelectorAll('.turn-batch-header').length, 0);
    for (const r of rows) {
        assert.equal(r.style.transform, '');
        assert.equal(r.style.clipPath, '');
        assert.equal(r.style.marginTop, '');
        assert.equal(r.style.marginBottom, '');
        assert.equal(r.getAttribute('data-turn-batch'), null);
    }
});

test('★ 内容长高后 refreshWindow 重量：overflow 变大且贴底跟随', () => {
    const b = mkBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    const before = h._winOverflow;
    rows[rows.length - 1]._h += 100;   // 末行结果体长高（流式追加）
    batch.refreshWindow(h, true);
    assert.equal(h._winOverflow, before + 100, '长高必须计入 overflow');
    assert.equal(h._winPos, 0, 'closed 窗长高不强制贴底');
});

test('★ 历史批次（rebuildBatches）点开后同样限高', () => {
    const b = el('div', ['msg-bubble'], 0);
    for (let i = 0; i < 12; i++) b.appendChild(el('div', ['tool-card'], 25));
    batch.rebuildBatches(b);
    const h = b.querySelector('.turn-batch-header');
    assert.ok(h, '历史批次应建盖子');
    h.click();   // 点开
    assert.ok(h._classes.has('turn-batch-windowed'), '历史展开同样限高（用户拍板：全部限高）');
    assert.equal(h._winPos, 0, '历史从头看');
});

/* ═══ code review 修复回归（2026-11）：真实折叠几何 / !important / HITL 接管 / deltaMode ═══ */

function mkLayoutBubble() {
    const b = mkBubble();
    b._layoutVer = 1;   // 开启「兄弟 margin 折叠」真实几何桩
    return b;
}

test('★ 折叠几何：margin 按 max 折叠（非加法）时 overflow/占位仍精确', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h._classes.has('turn-batch-windowed'));
    // 真实折叠布局：12×25 + 11×max(2,2)=22 + 首mt2 + 末mb2 = 326（加法模型会算 348）
    const natural = 12 * 25 + 11 * 2 + 2 + 2;
    assert.equal(h._winOverflow, natural - WIN, 'overflow 必须按折叠后真实高度算（不得多算 margin）');
    // 补偿后成员区真实布局总高恒 = WIN（用折叠语义独立复算，不与实现共享公式）
    assert.equal(layoutSpanOf(rows), WIN, '折叠几何下批次占位仍恒等于视窗高');
    // 滚动中占位不漂移
    b.wheel(h._winVisible[5], -60);
    assert.equal(layoutSpanOf(rows), WIN, '滚动中折叠占位仍恒定');
    // clip 行位置抽查：第 6 行 rect 差分位置 = 2 + 5×27 = 137，clipTop = pos - 137
    const pos = h._winPos;
    const row5Top = 2 + 5 * 27;
    const expectClip = Math.max(0, pos - row5Top);
    const cp = rows[5].style.clipPath || '';
    if (expectClip > 0) assert.ok(cp.indexOf('inset(' + expectClip) === 0, 'clip 必须按折叠实测行位裁（加法模型此处会偏 10px）');
});

test('★ margin 补偿必须带 !important：压过样式表运行态/展开态 margin !important', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    const last = rows[rows.length - 1];
    assert.equal(last._prios && last._prios['margin-bottom'], 'important',
        '末成员 margin-bottom 补偿必须 setProperty(..., important)，否则被 app.css margin:0 !important 压死');
    // 拆窗后 !important 一并清除（removeProperty）
    h.click();
    assert.equal(last.style.marginBottom, '', '拆窗必须清补偿');
    assert.ok(!last._prios || !last._prios['margin-bottom'], '拆窗必须清 !important 优先级');
});

test('★ HITL 接管入批骨架卡：摘成员标记，收口不得隐藏审批卡', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    // 第 6 张骨架卡被 hitl 帧原地接管（同节点加 hitl-pending）
    const taken = rows[5];
    taken._classes.add('hitl-pending');
    batch.noteProcessInsert(sess, taken);   // 走 isInteractiveCard 边界分支
    assert.equal(taken.getAttribute('data-turn-batch'), null, '接管后必须摘成员标记');
    assert.ok(!taken._classes.has('turn-batch-collapsed'), '接管即收口，审批卡不得被折叠');
    assert.equal(taken.style.transform, '', '接管卡的窗绘制必须清除');
    assert.equal(batch.membersOf(h).indexOf(taken), -1, '审批卡不再是批次成员');
    // 再次收口/折叠也不得吞掉它（applyMembers 防御豁免）
    h.click();   // 收起剩余成员
    assert.ok(!taken._classes.has('turn-batch-collapsed'), '收起批次不得隐藏待审批卡');
    h.click();   // 再展开
    assert.ok(batch.membersOf(h).indexOf(taken) < 0);
});

test('★ wheel deltaMode 归一化：行模式×29、页模式×窗高', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) h = addRow(b, sess).header;
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    b.wheel(h._winVisible[5], -100000);   // 到顶
    assert.equal(h._winPos, 0);
    b.wheel(h._winVisible[5], 3, 1);      // Firefox 行模式 3 行
    assert.equal(h._winPos, 3 * 29, '行模式必须换算成像素（旧实现只滚 3px）');
    const before = h._winPos;
    b.wheel(h._winVisible[5], 1, 2);      // 页模式 1 页
    assert.equal(h._winPos, Math.min(h._winOverflow, before + WIN), '页模式按视窗高换算');
});

test('★ closed 窗内成员长高（点开卡体）：refreshWindow(false) 重测几何且不强制贴底', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.equal(h._winPos, 0);
    const before = h._winOverflow;
    rows[2]._h += 320;   // 用户点开第 3 张卡的结果体
    batch.refreshWindow(h, false);
    assert.equal(h._winOverflow, before + 320, 'closed 窗必须能量到成员长高');
    assert.equal(h._winPos, 0, '历史回顾不强制贴底');
    assert.equal(layoutSpanOf(rows), WIN, '长高后占位仍恒定');
});

/* ★ 滚动容器坐标回归（2026-11-24 用户报障「页面错乱」真因）：
   offsetParent 恰是滚动容器（.messages-wrap）时，offsetTop 是内容坐标、
   rect.top 是视口坐标，换算必须减 op.scrollTop。旧实现漏减 → 滚过 N px 后
   量出的成员 top 全体虚高 N：滚动条轨道被画到盖子下方数千 px（截图「右侧
   空白沟」）、overflow/补偿被污染 → 正文叠压。本用例给桩补 offsetTop /
   offsetParent / scrollTop 三件套，钉死「滚动到任何位置量测结果不变」。 */
test('★ offsetParent 是滚动容器：量测必须扣除 scrollTop（滚动位置无关性）', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    const overflowAt0 = h._winOverflow;
    const spanAt0 = layoutSpanOf(rows);

    /* 把气泡挂进一个「滚动容器」桩：offsetParent = 容器，offsetTop = 内容坐标
       （layoutTopOf + 固定内容偏移），容器 rect.top 固定（视口位），scrollTop 可变。
       成员 rect.top 必须 = offsetTop - scrollTop + 容器视口顶（真实浏览器语义）。 */
    const SCROLL_VIEW_TOP = 100;   // 容器在视口里的顶
    const CONTENT_BASE = 500;      // 成员区在内容里的基准偏移
    const scroller = el('div', ['messages-wrap'], 0);
    scroller.scrollTop = 0;
    scroller.getBoundingClientRect = () => ({ top: SCROLL_VIEW_TOP, height: 700, bottom: SCROLL_VIEW_TOP + 700 });
    b.parentNode = scroller;
    for (const r of rows) {
        r.offsetParent = scroller;
        Object.defineProperty(r, 'offsetTop', {
            get: () => CONTENT_BASE + layoutTopOf(b, r)
        });
        /* 覆盖 rect：内容坐标 - scrollTop + 容器视口顶（+ 自身 translateY） */
        r.getBoundingClientRect = () => {
            let ty = 0;
            const m = /translateY\((-?[\d.]+)px\)/.exec(r.style.transform || '');
            if (m) ty = parseFloat(m[1]);
            const top = CONTENT_BASE + layoutTopOf(b, r) - scroller.scrollTop + SCROLL_VIEW_TOP + ty;
            return { height: r._h, top, bottom: top + r._h };
        };
    }
    /* 盖子的 rect 也用视口坐标（成员区顶上方 34px，与真实盖子高+间隙一致） */
    h.getBoundingClientRect = () => {
        const firstTop = CONTENT_BASE + layoutTopOf(b, rows[0]) - scroller.scrollTop + SCROLL_VIEW_TOP;
        return { height: 32, top: firstTop - 34, bottom: firstTop - 2 };
    };

    /* 滚到 670px（真机报障时的 scrollTop）再量：overflow / 占位 / 滚动条轨道
       必须与 scrollTop=0 完全一致 —— 坐标换算漏减 scrollTop 时这里全崩。 */
    scroller.scrollTop = 670;
    batch.refreshWindow(h, false);
    assert.equal(h._winOverflow, overflowAt0,
        '滚动后 overflow 不得漂移（漏减 scrollTop 会虚高 670）');
    assert.equal(layoutSpanOf(rows), spanAt0, '滚动后批次占位必须不变');
    const sbTop = parseFloat(h.style.getPropertyValue ? h.style.getPropertyValue('--win-sb-top') : h.style['--win-sb-top']) || 0;
    assert.ok(sbTop >= 0 && sbTop < 100,
        '滚动条轨道必须紧贴盖子（实测漏减时 sbTop=8358px，画到几千 px 外）');
    /* 再滚一段，结论不变（任意滚动位置稳定） */
    scroller.scrollTop = 2400;
    batch.refreshWindow(h, false);
    assert.equal(h._winOverflow, overflowAt0, '任意滚动位置量测结果必须一致');
});

/* ★★ 隐藏会话不量测（2026-11-25 用户报障「切到别的任务再切回来，没有限高，
   过一会儿才恢复」真因钉死）：
   切走的会话容器 display:none（setActiveSession 只 hide 不卸 DOM），ticker 每秒
   仍会对全部 windowed 盖子调 refreshWindow。隐藏态量几何全是 0 → 旧实现据此
   overflow=0 → teardownWindow 拆掉限高窗；切回后无重建入口，直到下一个工具事件
   才重建 —— 即用户看到的「过一会儿才恢复」。
   守卫行为（code review 后精化）：隐藏链下 refreshWindow 跳过【量测】——
   不清补偿、不拆窗、不动 _winVisible/_winPos/_winOverflow；
   但「DOM 状态驱动的拆窗」（!open / 成员清空）不受守卫影响，照常执行。 */
test('★ 隐藏会话（display:none）下 refreshWindow 不得拆窗：跳过量测', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    const overflowBefore = h._winOverflow;
    const posBefore = h._winPos;
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：12 行已建限高窗');

    /* 祖先（会话容器）display:none：切走的会话形态。
       桩无 offsetParent 字段 → hiddenFromRoot 只靠 inline display:none 命中
       （该链判定先于 offsetParent 探测，桩与真浏览器一致走通）。 */
    const hidden = el('div', [], 0);
    hidden.style.display = 'none';
    const oldParent = b.parentNode;
    hidden.appendChild(b);

    batch.refreshWindow(h, true);   // ticker 在隐藏态的每秒重量
    assert.ok(h._classes.has('turn-batch-windowed'), '隐藏态不得拆窗');
    assert.equal(h._winOverflow, overflowBefore, '隐藏态不得把 overflow 归零');
    assert.equal(h._winPos, posBefore, '隐藏态不得动滚动游标');
    assert.equal(h._winVisible && h._winVisible.length, 12, '隐藏态不得清窗缓存');

    /* 恢复可见：重建必须拿到与隐藏前一致的几何 */
    b.parentNode = oldParent;
    hidden.style.display = '';
    batch.refreshWindow(h, true);
    assert.equal(h._winOverflow, overflowBefore, '恢复可见后重量与隐藏前一致');
    assert.ok(layoutSpanOf(rows) <= WIN + 1, '恢复可见后批次占位仍受视窗约束');
});

/* ★★ offsetParent 探测分支（真浏览器 display:none 的语义：自身及全链 offsetParent
   === null）：inline display:none 链之外的兜底判定。桩节点无 offsetParent 字段
   （undefined → 不判隐藏），本用例在【盖子自身】补 offsetParent=null ——
   hiddenFromRoot 读的正是 header.offsetParent，必须定义在 h 上才探得到。 */
test('★ offsetParent===null（无 inline display:none）也判隐藏：量测跳过', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) h = addRow(b, sess).header;
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    const overflowBefore = h._winOverflow;
    assert.ok(h._classes.has('turn-batch-windowed'));

    /* 只补 offsetParent=null，不设 inline display:none —— 纯 offsetParent 探测路径 */
    h.offsetParent = null;
    batch.refreshWindow(h, true);
    assert.ok(h._classes.has('turn-batch-windowed'), 'offsetParent=null 不得拆窗');
    assert.equal(h._winOverflow, overflowBefore, 'offsetParent=null 不得归零 overflow');

    /* 还原可见（offsetParent 字段存在且非 null → 不隐藏），量测恢复 */
    h.offsetParent = { nodeType: 1 };
    batch.refreshWindow(h, true);
    assert.equal(h._winOverflow, overflowBefore, '还原可见后重量恢复');
});

/* ★★ 【code review 回归 · 隐藏态收口必须照常拆窗】后台会话跑完收口
   （closeBatchFor → applyMembers(false) → refreshWindow 的 !open 分支）
   在 display:none 期间发生时：拆窗是纯 DOM 状态动作（不量布局），守卫不得拦。
   旧守卫在函数顶端 ⇒ teardownWindow 被跳过，.turn-batch-windowed 类与
   --win-sb-* / --batch-guide-h 变量残留 —— 切回后折叠盖子下方漂着
   「幽灵滚动条」，要等 ticker 下一秒才拆（视觉毛刺）。
   注：桩 style 的 setProperty 把 --win-sb-top 驼化为 --winSbTop 落键，
   removeProperty 同路清空 —— 断言直读驼化键，与桩写入路径一致。 */
/* ★★ 【code review 回归 · 隐藏态收口必须照常收口且不留窗口残留】
   后台会话跑完收口（closeBatchFor → applyMembers(false)）在 display:none 期间发生时
   必须照常执行（纯 DOM 状态动作，不量布局），且不得留下任何窗口残留
   （.turn-batch-windowed 类 / --win-sb-* / --batch-guide-h 变量 / 成员 inline 补偿）。
   旧守卫在函数顶端 ⇒ teardownWindow 被跳过，残留漂着「幽灵滚动条」，要等 ticker
   下一秒才拆（视觉毛刺）。
   【2026-12-13 语义更新】running 态恢复限高后，「running 态已建窗」这一前置重新成立：
   本用例锁定的更强不变量不变 —— 收口后【零窗口残留】，无论此前是否建过窗。
   注：桩 style 的 setProperty 把 --win-sb-top 驼化为 --winSbTop 落键，
   removeProperty 同路清空 —— 断言直读驼化键，与桩写入路径一致。 */
test('★ 隐藏态收口（closeBatchFor）必须照常收口且清尽窗口残留', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：running 态 12 行已建窗');

    const hidden = el('div', [], 0);
    hidden.style.display = 'none';
    hidden.appendChild(b);

    /* 后台收口：走模块真实入口（与运行时同一调用链，盖子仍是 running 态） */
    const closed = batch.closeBatchFor(b);
    assert.ok(closed, '收口必须返回 true');
    assert.equal(h.getAttribute('data-batch-state'), 'closed', '盖子必须转 closed');
    assert.equal(h.getAttribute('data-batch-open'), 'false', '盖子必须转收起');

    assert.ok(!h._classes.has('turn-batch-windowed'), '隐藏态收口后必须摘除窗口类');
    assert.equal(h._winOverflow, undefined, '收口拆窗必须清空 overflow 游标');
    assert.equal(h._winVisible, undefined, '收口拆窗必须清空窗缓存');
    assert.equal(h.style['-WinSbTop'], '', '收口拆窗必须清 --win-sb-top');
    assert.equal(h.style['-WinSbH'], '', '收口拆窗必须清 --win-sb-h');
    assert.equal(h.style['-WinSbThumbY'], '', '收口拆窗必须清 --win-sb-thumb-y');
    /* --batch-guide-h：running 态从未建窗 ⇒ 该变量可能压根没落键（undefined），
       两种形态都算「无残留」 */
    assert.ok(h.style['-BatchGuideH'] === '' || h.style['-BatchGuideH'] === undefined,
        '收口拆窗必须清 --batch-guide-h（未落键亦可）');
    /* 成员 inline 补偿必须被 clearWindowPaint 还原 */
    for (const r of rows) {
        assert.equal(r.style.transform, '', '收口后成员 transform 必须还原');
        assert.equal(r.style.marginBottom, '', '收口后成员补偿 margin 必须还原');
    }
});

/* ★★ 切回会话重建限高窗（app-base.js setActiveSession 的 refreshWindowsIn 钩子）：
   即便盖子因历史原因（其他零几何路径）已拆窗、成员 inline 残留补偿也被清掉，
   只要 data-batch-open=true 且成员超限，refreshWindowsIn 必须重建窗口态。
   桩 DOM 直接调模块 API（与 setActiveSession 钩子同入口，行为级断言）。 */
test('★ refreshWindowsIn：盖子 open 且成员超限 → 无窗也重建限高', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    /* 模拟「历史上被零几何路径拆过窗」：teardown + 清类，保留 open 态与成员标记 */
    batch.clearBatch;   // 不调用（会连盖子一起删），只拆窗：
    h._classes.delete('turn-batch-windowed');
    h._winPos = undefined;
    h._winOverflow = undefined;
    h._winVisible = undefined;
    for (const r of rows) { r.style.transform = ''; r.style.marginBottom = ''; }

    batch.refreshWindowsIn(b);
    assert.ok(h._classes.has('turn-batch-windowed'), '切回钩子必须重建限高窗');
    assert.ok(h._winOverflow > 0, '重建后 overflow 恢复正值');
    assert.ok(layoutSpanOf(rows) <= WIN + 1, '重建后批次占位受视窗约束');
});

/* ═══ 滚动几何新鲜度（2026-11-25 用户报「内层没滚到顶/底外部就联动滚动 +
   上滑时元素闪现超出折叠框」）═══
   真因：wheel/拖动快速路径只消费 refreshWindow 秒级缓存的 _winOverflow/
   _winMetrics/_winGeom，流式内容增长后缓存陈旧：
     ① overflow 陈旧 → 提前判底放行（真机实锤：末卡体增长后内部还有 295px
        余量，wheel 仍按旧 overflow 放行，外部页面开始联动滚动）；
     ② metrics 陈旧 → paintWindow 按旧行位画 clip（真机实锤：clip 只裁 118px，
        增长的末成员底超出视窗底 415px，闪现到批次外直到 ticker 自愈）。
   修复：windowExtentLive 末成员底差分实测（单探针对消 translateY），
   |d|>0.5px 先全量重算再消费；wheel 一律 follow=false（贴底追赶交 ticker）。
   桩环境：_layoutVer 折叠几何桩让 getBoundingClientRect 现算布局位，
   改末成员 _h 即可模拟「缓存陈旧」——差分探针必须感知并触发重算。 */
test('★ 陈旧缓存消费：内容增长后 wheel 必须先重算再滚，不得提前判底放行', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：已建窗');
    b.wheel(h._winVisible[5], 100000);
    assert.equal(h._winPos, h._winOverflow, '前置：滚到贴底');

    /* 模拟流式增长：末成员卡体长高 100px，但【不】走 refreshWindow（缓存陈旧态） */
    rows[rows.length - 1]._h += 100;
    const staleOverflow = h._winOverflow;

    /* 贴底态下滑（用户继续往下滚新内容）：真实内部还有 ~100px 余量，
       修复前 wheel 按陈旧 overflow 判到底、放行外部（联动滚动铁证）；
       修复后差分感知增长 → 全量重算 → 内部消费、preventDefault。 */
    const ev = b.wheel(rows[5], 60);
    assert.ok(ev && ev.prevented, '内部还有余量时 wheel 必须接管，不得放行外部');
    assert.ok(h._winOverflow > staleOverflow, '消费前必须重算：overflow 计入增长');
    assert.equal(h._winPos, staleOverflow + 60, '按重算后的 overflow 继续内部滚动');

    /* 真正滚到重算后的底部：下一次 wheel 才放行（边界语义不变） */
    const evBottom = b.wheel(rows[5], 100000);
    assert.equal(h._winPos, h._winOverflow, '滚到真实底部');
    const evPass = b.wheel(rows[5], 50);
    assert.ok(evPass && !evPass.prevented, '真到边界必须放行给外部（不回退）');
});

test('★ 陈旧缓存消费：上滑时 clip 必须按重算后行位裁剪，内容不得溢出视窗', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */

    /* 末成员长高 100px 且缓存陈旧 → 上滑（负 delta）触发差分重算。
       断言核心：重算后的 metrics/geom 已吸收增长，paintWindow 按新行位
       画 clip —— 末成员底（视觉位 rect.bottom，含 translateY）不得超出
       视窗底（首成员布局顶 + WIN）。修复前 clip 按旧行位只裁旧高度，
       增长内容闪现到折叠框外（真机实锤 415px）。 */
    rows[rows.length - 1]._h += 100;
    b.wheel(rows[5], 100000);   /* closed 首窗 pos=0：先滚到底才有内部余量 */
    const ev = b.wheel(rows[5], -60);
    assert.ok(ev && ev.prevented, '上滑在内部余量内必须接管');

    /* 精确断言（与实现/真机探针同口径）：clip 下裁量必须等于
       【重算后】末行底超出视窗底的部分 —— rowBottom(新) - (pos + WIN)。
       修复前按陈旧行位只裁旧高度，增长内容闪现到折叠框外。 */
    const lastRow = rows[rows.length - 1];
    const idx = h._winVisible.indexOf(lastRow);
    const lastM = h._winMetrics[idx];
    const rowBottom = h._winGeom.rows[idx] + lastM.h;
    const expectClip = Math.max(0, rowBottom - (h._winPos + WIN));
    const cp = lastRow.style.clipPath || '';
    const m = /inset\(([\d.]+)px 0 ([\d.]+)px 0\)/.exec(cp);
    assert.ok(m, '末成员必须有 clip（增长后按新行位裁）: ' + cp);
    assert.ok(Math.abs(parseFloat(m[2]) - expectClip) < 1,
        'clip 下裁量必须按重算后行位：got ' + m[2] + ' expect ' + expectClip);

    /* 重算吸收：metrics 缓存的末行高度必须已含增长量 */
    assert.equal(lastM.h, 125, 'metrics 必须重算（含增长后的末行高）');
});

/* ═══ code review 回归（2026-11-25）：差分探针必须与缓存 metrics【同纲】═══
   真机实锤：缓存 lastM.top 是 offsetTop 换算的纯布局位（内容坐标，不随外层
   滚动变）；旧探针直接拿 rect.top（视口坐标）差分 —— 外层滚过 N px 后 d 恒
   偏 N（纯外层 scrollTop=40、零增长，wheel 仍触发全量重算 remeasured=true）。
   后果：ticker「静态批零成本跳过」失效每秒盲刷复活；外层滚动中每个 wheel/
   拖动 move 都强制同步布局（清补偿→flush→重量），高频滚动卡顿。
   修复：探针复用 memberMetrics 同一换算式（offsetTop + offsetParent.rect.top
   + inset - scrollTop），两侧同纲、外层滚动恒对消。
   本桩把气泡挂进【真实滚动容器模型】：offsetParent.rect.top 随 scrollTop 变、
   offsetTop 是内容坐标 —— 与真浏览器 .messages-wrap 行为一致。 */
test('★ 差分探针同纲：纯外层滚动（零增长）不得触发 wheel 全量重算', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：已建窗');

    /* 滚动容器模型（与真浏览器 .messages-wrap 行为一致）：
       wrap 是【固定视口框】（rect.top 恒 0，滚动只动内容不动框），
       scrollTop 表示内容上移量；成员 offsetTop = 内容坐标（折叠布局现算，
       不随 scrollTop 变）；成员视口 rect = 内容布局位 - scrollTop + translateY。
       实现换算式 offsetTop + op.rect.top + inset - op.scrollTop 恰好把
       rect 侧的 -scrollTop 加回来 → 缓存与探针两侧恒同纲（真机 d_new=0 实证）。 */
    const wrap = el('div', ['messages-wrap'], 0);
    wrap.scrollTop = 0;
    wrap.getBoundingClientRect = () => ({ top: 0, height: 600, bottom: 600 });
    b.parentNode = wrap;   /* 只挂父链供 offsetParent 换算，children 结构不动 */
    const attach = () => {
        for (const r of rows) {
            r.offsetParent = wrap;
            Object.defineProperty(r, 'offsetTop', { get: () => layoutTopOf(b, r), configurable: true });
            /* 视口 rect：内容布局位 - 外层滚动量 + 自身 translateY（与真 DOM 同构） */
            r.getBoundingClientRect = () => {
                let ty = 0;
                const m = /translateY\((-?[\d.]+)px\)/.exec(r.style.transform || '');
                if (m) ty = parseFloat(m[1]);
                const top = layoutTopOf(b, r) - wrap.scrollTop + ty;
                return { top, height: r._h, bottom: top + r._h };
            };
        }
    };
    attach();
    batch.refreshWindow(h, true);   /* 让缓存 metrics 走 offsetTop 换算纲（内容坐标） */
    assert.ok(h._winMetrics[0].top >= 0, '前置：缓存已是内容坐标纲');

    /* 纯外层滚动 40px、零内容增长 → wheel 上滑：
       修复前 d=-40 → 误判漂移 → 全量重算（metrics 引用更换）；
       修复后 d≈0 → 零重算快速路径，pos 精确 -60。 */
    wrap.scrollTop = 40;
    const metricsRef = h._winMetrics;
    const posBefore = h._winPos;
    const ovBefore = h._winOverflow;
    b.wheel(rows[5], 100000);   /* closed 首窗 pos=0：先滚到底才有内部余量 */
    const posAtBottom = h._winPos;
    const ev = b.wheel(rows[5], -60);
    assert.ok(ev && ev.prevented, '内部余量内 wheel 必须接管');
    assert.equal(h._winMetrics, metricsRef, '纯外层滚动不得触发全量重算（探针必须同纲对消）');
    assert.equal(h._winPos, posAtBottom - 60, 'pos 按快速路径精确位移');
    assert.equal(h._winOverflow, ovBefore, 'overflow 不变（零增长）');

    /* 对照：同纲探针不得变瞎 —— 外层滚动 + 真实增长 100px 仍必须感知重算 */
    rows[rows.length - 1]._h += 100;
    const ev2 = b.wheel(rows[5], -60);
    assert.ok(ev2 && ev2.prevented);
    assert.notEqual(h._winMetrics, metricsRef, '真实增长必须触发重算（探针不得因同纲修复变瞎）');
    assert.equal(h._winOverflow, ovBefore + 100, '重算吸收增长量');
});

/* ★★ 空白+外部滚动条回归锁（2026-11-28 用户报「批次下面一片空白 + 外部滚动条」）
   三条独立真因，真机 fixture 探针逐一实锤后修复，本组钉死不回潮：
   A) margin 缓存陈旧：paintWindow 给全部成员写显式 inline margin（!important），
      压死兄弟折叠（max(2,2)=2 → 2+2=4）；_winMt/_winMb 若还缓存首轮折叠口径值，
      量测模型与真实布局脱节，补偿恒欠 ~N×1.75px ⇒ 批次下方常驻空白。
      修复：refreshWindow 清 inline margin 时同步失效缓存，当轮重新量取。
   B) 幻影滚动区：clip-path 只裁绘制不裁可滚动溢出，pos<overflow 时被裁成员
      布局盒仍撑大外层 scrollHeight。修复：建窗宿主（气泡/卡体）打
      .turn-win-host（CSS overflow:clip），拆窗摘类。
   C) 补偿陈旧空洞：成员流式长高/并行组内加卡不走 noteProcessInsert，旧实现
      只能等秒级 ticker。修复：ResizeObserver 盯可见成员，rAF 前沿重算。 */
test('★ 空白回归A：清补偿必须同步失效 margin 缓存（每轮重量，防折叠口径漂移）', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：已建窗');
    /* 首轮建窗后成员已带显式 inline margin；人为把缓存污染成错误值，
       下一轮 refreshWindow 必须丢弃缓存重量（修复前缓存永续 ⇒ 模型脱节） */
    for (const r of rows) { r._winMt = 99; r._winMb = 99; }
    batch.refreshWindow(h, true);
    for (const r of rows) {
        assert.notEqual(r._winMt, 99, '清补偿后 _winMt 必须重量（不得沿用陈旧缓存）');
        assert.notEqual(r._winMb, 99, '清补偿后 _winMb 必须重量');
    }
    /* 占位恒等式仍成立：末行补偿后成员区总占位 = WIN */
    const span = layoutSpanOf(rows);
    assert.ok(Math.abs(span - WIN) <= 1.5, '补偿后占位恒 = 视窗高，实测 ' + span);
});

test('★ 空白回归B：建窗宿主必须打 turn-win-host（剪幻影滚动区），拆窗摘类', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    for (let i = 0; i < 12; i++) { h = addRow(b, sess).header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：已建窗');
    assert.ok(b._classes.has('turn-win-host'), '建窗宿主（气泡）必须带 turn-win-host（overflow:clip 剪可滚溢出）');
    /* 收起拆窗：宿主类必须摘掉（overflow:clip 不得残留影响平铺态绘制） */
    h.click();
    assert.ok(!h._classes.has('turn-batch-windowed'), '前置：收起已拆窗');
    assert.ok(!b._classes.has('turn-win-host'), '拆窗后宿主类必须摘除');
    /* 再展开重建：类回挂 */
    h.click();
    assert.ok(b._classes.has('turn-win-host'), '重建窗宿主类必须回挂');
});

test('★ 空白回归B2：CSS 必须有 .msg-bubble.turn-win-host{overflow:clip}，且【禁止】卡体 clip 规则', () => {
    const fs = require('node:fs');
    const css = fs.readFileSync(path.join(__dirname, '..', 'ui', 'css', 'app.css'), 'utf8');
    assert.match(css, /\.msg-bubble\.turn-win-host\s*\{\s*overflow:\s*clip/,
        '气泡宿主 overflow:clip 规则缺失（幻影滚动区会复活）');
    /* 【code review 回归锁 2026-11-28】卡体自身是限高滚动容器（max-height+
       overflow-y:auto），clip 会把它降级成非滚动容器：真机对照探针实锤
       scrollHeight 1622→290、scrollTop 恒 0，流式置底（followAgentCardBody）
       全部失效。CSS 不得再给 .agent-card-body 挂 turn-win-host clip 规则。 */
    assert.doesNotMatch(css, /\.agent-card-body\.turn-win-host\s*\{[^}]*overflow:\s*clip/,
        '卡体宿主禁止 overflow:clip（会封死卡体原生滚动与流式置底）');
});

test('★ 空白回归B3：卡体宿主（滚动容器）建窗不得打 turn-win-host；气泡宿主照打', () => {
    /* 子代理卡体内批次（方案A 同构）：宿主 .agent-card-body 是滚动容器，
       溢出被自身视口吞掉、不向外层贡献 scrollHeight —— 不需要也不允许 clip。 */
    const body = el('div', ['agent-card-body'], 0);
    const sess = { currentBubbleEl: null, _replaying: false };
    const md = el('div', ['md-content'], 0);
    body.appendChild(md);
    sess.currentBubbleEl = md;
    let h = null;
    for (let i = 0; i < 12; i++) { h = addRow(body, sess).header; }
    h = closedOpen(body, sess);   /* running 不建窗：收口后点开才限高 */
    assert.ok(h && h._classes.has('turn-batch-windowed'), '前置：卡体内已建窗');
    assert.ok(!body._classes.has('turn-win-host'),
        '卡体宿主不得打 turn-win-host（overflow:clip 会封死原生滚动/流式置底）');
    /* 对照：同规模批次在气泡宿主必须打类（幻影滚动区剪除不回退） */
    const b = mkBubble();
    const s2 = mkSess(b);
    for (let i = 0; i < 12; i++) addRow(b, s2);
    closedOpen(b, s2);
    assert.ok(b._classes.has('turn-win-host'), '气泡宿主必须打 turn-win-host');
});

test('★ 空白回归C：环境有 ResizeObserver 时建窗必须挂成员监听，拆窗必须断开', () => {
    const observed = [];
    let disconnected = 0;
    class FakeRO {
        constructor(cb) { this.cb = cb; }
        observe(n) { observed.push(n); }
        disconnect() { disconnected++; }
    }
    const oldRO = VIEW.ResizeObserver;
    const oldRaf = VIEW.requestAnimationFrame;
    VIEW.ResizeObserver = FakeRO;
    VIEW.requestAnimationFrame = (f) => { f(); return 1; };
    try {
        const b = mkLayoutBubble();
        const sess = mkSess(b);
        let h = null;
        const rows = [];
        for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    h = closedOpen(b, sess);   /* running 不建窗：收口后点开才限高 */
        assert.ok(h._winRo, '建窗必须创建 ResizeObserver（流式增长同帧重算，不等秒级 ticker）');
        assert.ok(observed.length >= rows.length, '每个可见成员都必须被 observe');
        /* 回调触发 → rAF 内 refreshWindow（幂等重算，占位恒等式保持） */
        h._winRo.cb([]);
        const span = layoutSpanOf(rows);
        assert.ok(Math.abs(span - WIN) <= 1.5, 'RO 重算后占位仍恒 = 视窗高');
        /* 拆窗必须 disconnect（防泄漏 + 防已拆窗盖子被幽灵回调重建） */
        h.click();
        assert.ok(disconnected > 0, '拆窗必须 disconnect observer');
        assert.ok(!h._winRo, '拆窗后 observer 引用必须清空');
    } finally {
        if (oldRO === undefined) delete VIEW.ResizeObserver; else VIEW.ResizeObserver = oldRO;
        if (oldRaf === undefined) delete VIEW.requestAnimationFrame; else VIEW.requestAnimationFrame = oldRaf;
    }
});

/* ★★★ 平铺态限高评估回归锁（2026-12-08 用户报「切到别的会话再切回来，有机率限高不生效，
    等一会儿又好了」）
    【已撤销的误判 ①】把根因写成「摘掉 inline 补偿后自身 getComputedStyle 仍返回陈旧负值」，
    并据此让 memberMetrics 读游离克隆。真机 Chromium 复测：自身 computed 摘补偿后即为正确
    基值；游离克隆不在文档内，getComputedStyle 返回【空串】⇒ mt/mb 恒 0（真机实锤 mt0=0，
    正确应为 2）。该修复无效且有害，已回滚（见下方「margin 基值」护栏）。
    【已撤销的机制 ② · _winTornAt 自愈】曾用「拆窗时刻 + 30s 窗口」让 ticker 重评估被拆的
    盖子。code review 结论：冗余且有害 —— 平铺态探针分支已无条件覆盖 open 未建窗的盖子，
    自愈零增量；而它残留的 `!fs[k]._winTornAt` 负向守卫会让「运行中建过窗 → 收口 → 点开
    且当时不超窗」的批次（= 全部实时批次）永久失去限高评估。机制已整体删除。
    本组护栏钉死三件事：
      1) 源码中不得再出现 _winTornAt（机制彻底移除，不留半截）；
      2) 历史批次经历「建窗 → 收口 → 点开不超窗 → 异步长高」后必须仍能被评估并建窗；
      3) 平铺态探针的高度取值必须与 memberMetrics 同纲（rect.height），不得用整数
         offsetHeight（否则 232.5±0.5 窄带内探针与 refreshWindow 判定打架 ⇒ 每秒抖动）。 */
test('★ 平铺态限高1：源码中不得残留 _winTornAt（自愈机制已整体删除，留半截会误导维护）', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-turn-display.js'), 'utf8');
    assert.doesNotMatch(src, /_winTornAt/,
        '_winTornAt 机制已整体删除：拆窗留痕 / 建窗清空 / 30s 自愈分支 / closed 负向守卫四处必须一并消失');
    assert.doesNotMatch(src, /_winEverWindowed/, '死状态 _winEverWindowed 不得回潮');
});

/* ★ 平铺态限高1b（行为锁）：历史批次「运行中建过窗 → 收口 → 点开且当时不超窗 → 异步长高」
   必须仍被评估并建窗。
   复现的正是被删掉的 `!fs[k]._winTornAt` 守卫的缺陷：收口时 teardown(had=true) 写时间戳，
   用户点开时量测不超窗走 teardown(had=false) 不清它，此后 closed 平铺态分支恒被跳过。 */
test('★ 平铺态限高1b：收口后点开不超窗的历史批次，异步长高后必须仍能建窗（不得被历史标记跳过）', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：running 态 12 行已建窗');
    /* 桩 DOM 无 offsetTop/offsetParent：给成员补上（内容坐标现算），让平铺态探针可量 */
    rows.forEach((r) => {
        r.offsetParent = null;
        Object.defineProperty(r, 'offsetTop', { get: () => layoutTopOf(b, r), configurable: true });
    });
    batch.closeBatch(sess);
    assert.ok(!h._classes.has('turn-batch-windowed'), '前置：收口即拆窗');
    /* 用户点开，但成员此刻被压矮到不超窗 —— 旧实现 teardown(had=false) 不清留痕 */
    rows.forEach((r) => { r._h = 5; });
    h.click();
    assert.ok(!h._classes.has('turn-batch-windowed'), '前置：点开时 12×5px 不超窗，保持平铺');
    /* 异步长高（图片撑高 / 代码高亮 / 字体替换）：ticker 的 closed 平铺态分支必须评估到它 */
    rows.forEach((r) => { r._h = 25; });
    assert.equal(batch.windowFitsLive(h), false, '探针必须判超窗（此路径旧实现被「无拆窗时刻」守卫永久跳过）');
    batch.refreshWindow(h, false);   /* ticker 分支体：!windowFitsLive → refreshWindow */
    assert.ok(h._classes.has('turn-batch-windowed'), '历史批次异步长高后必须建窗（否则永不限高）');
    assert.ok(h._winOverflow > 0, 'overflow 必须为正，实际 ' + h._winOverflow);
});

test('★ 平铺态限高2：ticker 必须对 open 且未建窗的盖子无条件评估（running / closed 一视同仁）', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-turn-display.js'), 'utf8');
    const start = src.indexOf('function startTicker()');
    assert.ok(start > 0, 'startTicker 未找到（结构变了？请同步本护栏）');
    const body = src.slice(start, start + 6000);
    const flat = body.replace(/\s+/g, ' ');
    /* 【2026-12-13 用户拍板：running 态恢复限高】护栏语义再反转：
       running 与 closed 一视同仁 —— 平铺态走零样式写入探针 windowFitsLive
       （超窗才建窗），已建窗走 windowExtentLive 差分维护（漂移超 0.5px 才重算）。
       未超窗时对 DOM 零改动，不复活「每秒盲刷 reflow」。
       取样范围：从 running 选择器到 running 循环的右花括号。 */
    const hsIdx = body.indexOf("data-batch-state=\"running\"");
    assert.ok(hsIdx > 0, 'running 选择器未找到');
    const hsEnd = body.indexOf('\n            }', hsIdx);
    assert.ok(hsEnd > hsIdx, 'running 循环右花括号未找到（结构变了？请同步本护栏）');
    const hsBody = body.slice(hsIdx, hsEnd).replace(/\s+/g, ' ');
    assert.ok(hsBody.includes('setLabel(hs[i], windowTranslate())'),
        'running 分支必须刷文案（秒级计时）');
    /* 禁令只锁【代码】：先剥掉注释。 */
    const hsCode = hsBody.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    assert.match(hsCode, /!windowFitsLive\(hs\[i\]\)/,
        'running 平铺态必须过探针（超窗才建窗 —— 这是运行中限高的唯一周期入口）');
    assert.match(hsCode, /windowExtentLive\(hs\[i\]\)/,
        'running 已建窗必须走差分维护（流式增长/并行组加卡不经过 noteProcessInsert）');
    assert.match(hsCode, /Math\.abs\(d\) > 0\.5/,
        '已建窗维护必须差分驱动（漂移超 0.5px 才重算，静态批零成本跳过）');
    /* closed 分支：同口径兜底，且【不得带任何历史标记守卫】 */
    assert.match(body, /\.turn-batch-header:not\(\.turn-batch-windowed\)\[data-batch-open="true"\]\[data-batch-state="closed"\]/,
        'closed 平铺态也必须纳入评估（选择器锁定 open + 未建窗 + closed）');
    const fsIdx = body.indexOf('var fs = scope.querySelectorAll');
    assert.ok(fsIdx > 0, 'closed 平铺态分支未找到（查询根已收窄为 scope，见 activeScope；请同步本护栏）');
    const fsBody = body.slice(fsIdx, fsIdx + 400).replace(/\s+/g, ' ');
    assert.ok(fsBody.includes('if (!windowFitsLive(fs[k])) refreshWindow(fs[k], false);'),
        'closed 平铺态评估必须无条件（曾建窗与否一律平等），实际：' + fsBody);
});

test('★ 拆窗诊断：teardownWindow 必须带原因打 debug 日志（下次复现可直接定位误拆分支）', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-turn-display.js'), 'utf8');
    const start = src.indexOf('function teardownWindow(header, why, measuredTotal) {');
    assert.ok(start > 0, 'teardownWindow 签名必须接收拆窗原因与量测总高');
    const body = src.slice(start, src.indexOf('\n    function ', start + 10) > 0 ? src.indexOf('\n    function ', start + 10) : start + 2000);
    assert.match(body, /console\.debug\('\[turn-window\] teardown'/, '建窗→拆窗转变必须打 [turn-window] teardown 日志');
    assert.match(body, /hiddenFromRoot\(header\)/, '日志必须带隐藏态（切会话场景的关键上下文）');
    const rw = src.indexOf('function refreshWindow(header, follow) {');
    const rwBody = src.slice(rw, rw + 6000);
    assert.match(rwBody, /teardownWindow\(header, 'fits', geom\.total\)/, '量测不超窗拆窗必须标 fits 并带量测总高');
    assert.match(rwBody, /teardownWindow\(header, open \? 'no-visible' : 'closed'\)/, 'DOM 状态拆窗必须标 no-visible / closed');
});

test('★ margin 基值：从元素自身 getComputedStyle 读，禁止游离克隆（克隆 computed 为空串 ⇒ 基值恒 0）', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-turn-display.js'), 'utf8');
    const start = src.indexOf('function memberMetrics(el) {');
    const rest = src.slice(start);
    const end = rest.indexOf('\n    function ');
    const body = end > 0 ? rest.slice(0, end) : rest.slice(0, 2000);
    assert.doesNotMatch(body, /cloneNode\(/,
        'memberMetrics 不得用游离克隆读 margin：真机 Chromium 对不在文档内的克隆 getComputedStyle 返回空串，基值恒 0');
    assert.match(body, /getComputedStyle\(el\)/, 'margin 基值必须从元素自身读');
    /* 行为锁：桩 getComputedStyle 对克隆体返回空串（复刻真机），基值必须仍取到元素自身的 2px */
    const oldGCS = VIEW.getComputedStyle;
    VIEW.getComputedStyle = (node) => (node && node._isClone)
        ? { marginTop: '', marginBottom: '' }
        : { marginTop: '2px', marginBottom: '2px', borderTopWidth: '0px', paddingTop: '0px' };
    try {
        const b = mkLayoutBubble();
        const sess = mkSess(b);
        let r = null;
        for (let i = 0; i < 12; i++) r = addRow(b, sess);
        const hh = closedOpen(b, sess);
        assert.ok(hh._classes.has('turn-batch-windowed'), '前置：已建窗');
        assert.equal(r.card._winMt, 2, '首成员 mt 基值必须是真实 2px（克隆读法会把它兜成 0）');
        assert.equal(r.card._winMb, 2, '首成员 mb 基值必须是真实 2px');
    } finally {
        if (oldGCS === undefined) delete VIEW.getComputedStyle; else VIEW.getComputedStyle = oldGCS;
    }
});
test('★ 平铺态限高：notifyBatchWindowResize 不得以 turn-batch-windowed 为前置（平铺态点开卡体必须触发评估）', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-message.js'), 'utf8');
    const start = src.indexOf('function notifyBatchWindowResize(el)');
    assert.ok(start > 0, 'notifyBatchWindowResize 未找到（结构变了？请同步本护栏）');
    const body = src.slice(start, start + 900);
    assert.doesNotMatch(body, /contains\('turn-batch-windowed'\)/,
        '旧实现只对已建窗盖子重算 ⇒ 平铺态 running 批次点开卡体后永不限高（真机：点开 392px 批次 5s 内 windowed 恒 false）');
    assert.match(body, /data-batch-open'\) === 'true'/, '必须只评估 open 的盖子（收起态不建窗）');
    assert.match(body, /refreshWindow\(k, false\)/, '评估必须走 refreshWindow（幂等：不超窗不改样式）');
});

test('★ 平铺态限高：ticker 的 closed 分支必须做超窗评估（历史批次异步长高不经过 noteProcessInsert）', () => {
    const fs = require('node:fs');
    const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-turn-display.js'), 'utf8');
    const start = src.indexOf('function startTicker()');
    assert.ok(start > 0, 'startTicker 未找到');
    const body = src.slice(start, start + 6000);
    /* closed 分支：open + 未建窗 + closed → 探针超窗即建窗（running 态已整档退出，
       见上一条护栏；历史批次点开后异步长高仍必须被评估） */
    assert.match(body, /\.turn-batch-header:not\(\.turn-batch-windowed\)\[data-batch-open="true"\]\[data-batch-state="closed"\]/,
        'closed 平铺态必须纳入评估（选择器锁定 open + 未建窗 + closed）');
});
test('★ windowFitsLive：零样式写入探针 —— 短批次 true、超窗 false、隐藏 true，且高度取值与 memberMetrics 同纲', () => {
    assert.equal(typeof batch.windowFitsLive, 'function', 'windowFitsLive 必须导出供契约测试');
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let r = null;
    const rows = [];
    for (let i = 0; i < 3; i++) { r = addRow(b, sess, 40); rows.push(r.card); }
    const h = r.header;
    assert.ok(!h._classes.has('turn-batch-windowed'), '前置：3×40+margin 未超窗，平铺态');
    /* 手工挂真实布局属性（桩 DOM 无 offsetTop）：3 行 40px + 折叠 margin 2px/缝 + 首尾基值 */
    rows.forEach((c, i) => { c.offsetTop = 10 + i * 42; c.offsetHeight = 40; c.offsetParent = null; });
    rows.forEach((c) => { c._winMt = undefined; c._winMb = undefined; });
    const snapshot = () => rows.map((c) => Object.assign({}, c.style));
    const before = snapshot();
    assert.equal(batch.windowFitsLive(h), true, '3×40=126px 装得下 232px → true');
    assert.deepEqual(snapshot(), before, '未超窗探针必须零样式写入（不得复活每秒盲刷）');
    /* 流式长高：末成员撑到 300px → 超窗（改 _h 而非 offsetHeight：探针必须读 rect.height，
       与 memberMetrics 同源同纲；只改 offsetHeight 探针应【看不到】变化） */
    rows[2].offsetHeight = 300;
    assert.equal(batch.windowFitsLive(h), true,
        '探针不得读整数 offsetHeight（与 refreshWindow 的 rect.height + 0.5 阈值不同纲 ⇒ 232.5±0.5 窄带内每秒抖动）');
    rows[2]._h = 300;
    assert.equal(batch.windowFitsLive(h), false, 'rect.height 长到 300px 后总高超窗 → false（ticker 据此建窗）');
    assert.deepEqual(snapshot(), before, '超窗判定本身也只读不写（建窗由 refreshWindow 负责）');
    /* 隐藏会话：不评估 */
    b.style.display = 'none';
    assert.equal(batch.windowFitsLive(h), true, '隐藏态必须返回 true（不建窗，交给切回钩子）');
    b.style.display = '';
    /* 无可见成员：不评估 */
    rows.forEach((c) => c._classes.add('turn-batch-collapsed'));
    assert.equal(batch.windowFitsLive(h), true, '无可见成员 → true');
});

/* ═══ 2026-12-13 恢复 running 限高时一并修掉的两个真机缺陷 ═══
   这两条是当年把 running 限高判成「负优化」的真因，与限高窗本身无关：
   ① 非末成员写显式 margin-bottom（!important）压死兄弟 margin 折叠 ⇒
      量测态（清补偿后自然折叠）与绘制态（显式不折叠）是两套布局，
      成员必然「超出高度」（真机实测成员高度和 545.5 而 ov+232=674.1）。
   ② 补偿缓存污染：_winMt/_winMb 里留着上一轮自己写的负补偿被当基值
      ⇒ 补偿翻倍（真机实测写成 -860.18px，应为 -426.09px），成员整体溢出窗外。 */
test('★ 缺陷①回归：非末成员绝不得写 inline margin（压死兄弟折叠 ⇒ 量测与绘制脱节）', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：running 12 行已建窗');
    for (let i = 0; i < rows.length - 1; i++) {
        assert.equal(rows[i].style.marginBottom, '',
            '第 ' + (i + 1) + ' 行（非末成员）不得写 inline margin-bottom，margin 交还样式表');
        assert.equal(rows[i].style.marginTop, '', '非末成员不得写 inline margin-top');
    }
    /* 末成员必须写补偿（!important），且占位恒等式成立 */
    const last = rows[rows.length - 1];
    assert.ok(last.style.marginBottom !== '', '末成员必须写 margin-bottom 补偿');
    assert.equal(last._prios && last._prios['margin-bottom'], 'important');
    assert.ok(Math.abs(layoutSpanOf(rows) - WIN) <= 1.5,
        '折叠几何下批次占位恒 = 视窗高，实测 ' + layoutSpanOf(rows));
});

test('★ 缺陷②回归：margin 缓存被负补偿污染时必须重读（不得把上一轮补偿当基值）', () => {
    const b = mkLayoutBubble();
    const sess = mkSess(b);
    let h = null;
    const rows = [];
    for (let i = 0; i < 12; i++) { const r = addRow(b, sess); rows.push(r.card); h = r.header; }
    assert.ok(h._classes.has('turn-batch-windowed'), '前置：已建窗');
    const last = rows[rows.length - 1];
    /* 人为污染：把上一轮自己写的负补偿塞进基值缓存（真机上就是这么发生的） */
    last._winMb = -426.09;
    rows[0]._winMt = -99;
    batch.refreshWindow(h, true);
    assert.equal(last._winMb, 2, '末成员 _winMb 必须重读回样式表基值 2px（污染值 -426.09 不得当基值）');
    assert.equal(rows[0]._winMt, 2, '首成员 _winMt 必须重读回基值（负值必为污染）');
    assert.ok(Math.abs(layoutSpanOf(rows) - WIN) <= 1.5,
        '污染清除后占位恒等式必须恢复，实测 ' + layoutSpanOf(rows));
    /* 多轮往复不得漂移（当年补偿翻倍就是逐轮累加出来的） */
    for (let round = 0; round < 6; round++) batch.refreshWindow(h, true);
    assert.equal(last._winMb, 2, '6 轮往复后基值仍为 2px（不得把补偿累加进基值）');
    assert.ok(Math.abs(layoutSpanOf(rows) - WIN) <= 1.5, '6 轮往复后占位仍恒定');
});






