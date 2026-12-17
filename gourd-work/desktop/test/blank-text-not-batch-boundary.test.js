/**
 * 回归测试：「用 responses 接口，一轮被拆成一串碎折叠组」的跨端根治
 * （2026-12-16 用户报障：「执行工具 6 次 · 思考 1 次 / 5 次 · 思考 1 次 /
 *   2 次 · 思考 1 次 / 4 次 · 思考 1 次 / 思考 1 次 / 6 次 · 思考 3 次 …」
 *   —— 一轮里没有任何可见正文，却不是「一个折叠」）。
 *
 * 真因（真实落盘帧实证，非推测）：Responses 网关在每个推理回合开头会下发内容恰为
 * 空白字符的 output_text.delta（`text` 帧 text=" "，成对出现）。桌面端
 * appendBodyContentCore 把【任何】text 帧都当正文边界调 closeBatch，于是每个空白帧
 * 都把运行中批次收口、其后的工具/思考另开新盖子。用报障会话 run-b9ce135c 的帧按
 * 旧口径复算，分组序列与用户截图逐组一致（6·1 / 5·1 / 2·1 / 4·1 / 0·1 / 6·3 / 1·1）。
 *
 * 修复口径：只有【当前 text 帧】去掉首尾空白后非空才是批次边界；纯空白帧不收口。
 * 正文逐 token 流式到达时，首帧可能恰好是空白；后续真正文帧仍按原契约收口。
 * 这里判当前帧而非累计正文，避免旧正文残留在缓冲区时误收口后续新批次。
 *
 * 本文件从真实源码提取 appendBodyContentCore 真跑（new Function 沙箱），并用
 * 真实模块 app-turn-display.js 走完整批次生命周期，钉死：
 *   ① 纯空白 text 帧绝不收口批次（后续过程行仍归入同一个 running 盖子）；
 *   ② 空白帧之后补上真正文 → 正常收口并开新组（真正文边界契约不变）；
 *   ③ 「空白帧 + 工具」重复 N 次全程只有一个批次（= 用户要的一个折叠）；
 *   ④ 变异护栏：退回「任何 text 帧都收口」必须被 ①③ 抓住。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.resolve(__dirname, '..', 'ui');
const src = fs.readFileSync(path.join(UI, 'js', 'app-message.js'), 'utf8').replace(/^\uFEFF/, '');
const batch = require(path.join(UI, 'js', 'app-turn-display.js'));

function extractFn(name) {
    const idx = src.indexOf('function ' + name + '(');
    assert.ok(idx >= 0, '源码必须含 ' + name);
    const start = src.indexOf('{', idx);
    let depth = 0;
    for (let i = start; i < src.length; i++) {
        const ch = src[i];
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) return src.slice(idx, i + 1); }
    }
    throw new Error('函数 ' + name + ' 大括号不配平');
}

/* ── 极简假 DOM（与 turn-batch.test.js 同口径） ── */
function el(tag, classes) {
    classes = classes || [];
    const node = {
        nodeType: 1, tagName: (tag || 'div').toUpperCase(),
        _classes: new Set(classes), _attrs: {}, children: [], parentNode: null,
        textContent: '',
        classList: {
            contains: (c) => node._classes.has(c),
            add: (c) => node._classes.add(c),
            remove: (c) => node._classes.delete(c),
            toggle: (c) => {
                if (node._classes.has(c)) { node._classes.delete(c); return true; }
                node._classes.add(c); return false;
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
        addEventListener(ev, fn) { (node._listeners = node._listeners || {})[ev] = fn; },
        click() { if (node._listeners && node._listeners.click) node._listeners.click({ stopPropagation() {} }); }
    };
    function queryAll(root, sel) {
        const out = [];
        const parts = sel.split(',').map(s => s.trim());
        const want = new Set();
        const wantAttr = new Set();
        parts.forEach(p => {
            const m = p.match(/\.([\w-]+)/);
            if (m) want.add(m[1]);
            const a = p.match(/\[([\w-]+)(?:=|\])/);
            if (a) wantAttr.add(a[1]);
        });
        function walk(n, direct) {
            for (const c of n.children) {
                let hit = false;
                for (const w of want) if (c._classes.has(w)) hit = true;
                for (const w of wantAttr) if (c._attrs[w] !== undefined) hit = true;
                if (hit) out.push(c);
                if (!direct) walk(c, false);
            }
        }
        const direct = sel.indexOf(':scope >') >= 0;
        walk(root, direct);
        return out;
    }
    return node;
}
global.document = { createElement: (t) => el(t, []) };

/* ── 被测函数沙箱：真实 appendBodyContentCore + 真实批次模块 ── */
function makeHarness() {
    const bubble = el('div', ['msg-bubble']);
    const md = el('div', ['md-content']);
    bubble.appendChild(md);

    const sess = {
        currentBubbleEl: md,
        _replaying: false,
        sessionId: 'work-1',
        _skipScroll: true,
        reasonBuffer: ''
    };

    /* 批次收口计数：每个 closeBatch 调用都会让真实模块把 running 盖子定格。
       计数用来断言「空白帧绝不收口」，也用来驱动后续过程行的归属。 */
    const calls = { closeBatch: 0, append: [], replace: [] };

    const deps = {
        window: {
            GourdTurnBatch: {
                closeBatch: (s, nowMs, st) => {
                    calls.closeBatch++;
                    return batch.closeBatch(s, nowMs, st);
                }
            }
        },
        clearThinkTags: (t) => String(t == null ? '' : t).replace(/<\s*\/?think\s*>/gi, ''),
        getStreamMd: (target) => {
            const r = {
                active: true,
                append(t) { calls.append.push(t); target.textContent = (target.textContent || '') + t; },
                replace(t) { calls.replace.push(t); target.textContent = t; }
            };
            target._streamMd = r;
            return r;
        },
        addCodeBlockButtons: () => {},
        followHolderBody: () => {},
        scrollToBottom: () => {},
        activeSessionId: 'work-1'
    };
    const names = Object.keys(deps);
    const body = extractFn('appendBodyContentCore')
        + '\nreturn { appendBodyContentCore: appendBodyContentCore };';
    const sandbox = new Function(...names, body)(...names.map((n) => deps[n]));

    /* 正文帧（等价 onWebChunk 的 case 'text' → appendContentChunk(sess, text, true)） */
    const text = (t) => sandbox.appendBodyContentCore(sess, sess, t, true, () => sess.currentBubbleEl);
    /* 过程行（等价 insertBeforeActions → noteBatchInsert → noteProcessInsert） */
    const tool = () => {
        const card = el('div', ['tool-card']);
        bubble.insertBefore(card, sess.currentBubbleEl);
        return batch.noteProcessInsert(sess, card);
    };
    const think = () => {
        const blk = el('div', ['thinking-block']);
        bubble.insertBefore(blk, sess.currentBubbleEl);
        return batch.noteProcessInsert(sess, blk);
    };
    const headers = () => bubble.children.filter((c) => c.classList.contains('turn-batch-header'));
    return { sess, bubble, md, calls, text, tool, think, headers };
}

test('① 纯空白 text 帧绝不收口批次：后续过程行仍归入同一个 running 盖子', () => {
    const h = makeHarness();
    const head1 = h.tool();
    assert.ok(head1, '前置：首个工具行建盖子');
    assert.equal(head1.getAttribute('data-batch-state'), 'running');

    /* Responses 网关的空白 output_text.delta（成对出现，真实帧 text=" "） */
    h.text(' ');
    h.text(' ');
    assert.equal(h.calls.closeBatch, 0, '空白正文不是批次边界：绝不能调 closeBatch');
    assert.equal(head1.getAttribute('data-batch-state'), 'running', '批次必须仍在运行态');
    assert.equal(h.headers().length, 1, '不得另开新盖子');

    const head2 = h.tool();
    assert.equal(head2, head1, '空白帧之后的过程行必须复用同一个运行盖子');
    assert.equal(h.headers().length, 1, '全程只有一个批次');
    assert.equal(batch.membersOf(head1).length, 2, '两个工具都在同一批次里');
});

test('② 空白帧之后补上真正文 → 正常收口并开新组（真正文边界契约不变）', () => {
    const h = makeHarness();
    const head1 = h.tool();
    h.text(' ');            // 首帧恰好是空白（逐 token 流式的真实形态）
    assert.equal(h.calls.closeBatch, 0, '累计仍是空白：不收口');
    h.text('这是过程正文');    // 后续 token 补上真正文
    assert.equal(h.calls.closeBatch, 1, '累计正文非空 → 必须收口（边界契约不变）');
    assert.equal(head1.getAttribute('data-batch-state'), 'closed', '旧批次收口');

    const head2 = h.tool();
    assert.notEqual(head2, head1, '真正文之后的过程行开新组');
    assert.equal(h.headers().length, 2);
    assert.equal(h.md.textContent, ' 这是过程正文', '正文内容不丢（含前导空白 token）');
});

test('③ 「空白帧 + 工具」重复 N 次全程只有一个批次（= 用户要的一个折叠）', () => {
    const h = makeHarness();
    const first = h.tool();
    for (let i = 0; i < 6; i++) {
        h.think();
        h.text(' ');
        h.text(' ');
        h.tool();
    }
    assert.equal(h.calls.closeBatch, 0, '全程无可见正文 → 一次都不能收口');
    assert.equal(h.headers().length, 1, '一轮只有一个折叠组');
    assert.equal(first.getAttribute('data-batch-state'), 'running');
    assert.equal(batch.membersOf(first).length, 13, '7 个工具 + 6 个思考全在同一批次');
});

test('④ 变异护栏：退回「任何 text 帧都收口」必须被抓住（报障形态复现）', () => {
    /* 对照实现 = 修复前的源码口径：text 帧无条件 closeBatch。 */
    const bubble = el('div', ['msg-bubble']);
    const md = el('div', ['md-content']);
    bubble.appendChild(md);
    const sess = { currentBubbleEl: md, _replaying: false, sessionId: 'work-1' };
    const groups = [];
    let cur = null;
    const close = (why) => {
        if (cur && (cur.tools || cur.think)) groups.push(Object.assign({ why }, cur));
        cur = null;
    };
    const tool = () => {
        const card = el('div', ['tool-card']);
        bubble.insertBefore(card, sess.currentBubbleEl);
        batch.noteProcessInsert(sess, card);
        cur = cur || { tools: 0, think: 0 };
        cur.tools++;
    };
    const think = () => {
        const blk = el('div', ['thinking-block']);
        bubble.insertBefore(blk, sess.currentBubbleEl);
        batch.noteProcessInsert(sess, blk);
        cur = cur || { tools: 0, think: 0 };
        cur.think++;
    };
    const blankText = () => { batch.closeBatch(sess); close('blank text'); };

    tool();
    for (let i = 0; i < 6; i++) { think(); blankText(); blankText(); tool(); }

    assert.ok(groups.length >= 6,
        '退化实现会把一轮切成 N 个折叠组 —— 正是用户截图形态，本文件的 ①③ 守住这条边界');
    /* 修复后的实现同输入只产生 1 个组（见 ③）；两者差异即本缺陷的完整定义。 */
    assert.ok(bubble.querySelectorAll('.turn-batch-header').length >= 6,
        '对照实现下 DOM 里就是 N 个盖子 —— 用户截图的一串碎折叠组');
});

test('⑤ 本帧判定：真正文收口后，空白帧不得把后续新开的批次再次收口', () => {
    const h = makeHarness();
    h.tool();
    h.text('答案');
    assert.equal(h.calls.closeBatch, 1, '真正文收口一次');
    /* 真正文之后工具开新批；此刻 reasonBuffer 里仍留着上一段真文本（action_start 不清它）——
       若按「累计」判定，接下来的空白帧会误收口这个新批次。 */
    const head2 = h.tool();
    assert.equal(head2.getAttribute('data-batch-state'), 'running', '前置：真正文之后开了新批次');
    h.text(' ');
    h.text(String.fromCharCode(10));
    assert.equal(h.calls.closeBatch, 1, '空白 token 不得因残留的旧正文而误收口新批次');
    assert.equal(head2.getAttribute('data-batch-state'), 'running', '新批次必须仍在运行态');
    assert.equal(h.headers().length, 2, '两个批次：真正文前一个、真正文后一个');
});
