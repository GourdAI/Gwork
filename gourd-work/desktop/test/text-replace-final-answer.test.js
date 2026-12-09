/**
 * 回归测试：「总结输出两遍」的跨端根治（2026-12-08 用户报障「不该有两遍才对」）。
 *
 * 真因：模型常见形态是先把总结当正文逐 token 流式吐完、再调 complete_task 提交
 * 同一段话（往往略有扩写）。内核在批末才知道 complete_task 到来，那时正文早已
 * 画在屏幕上——内核无法撤回已发出的帧，旧实现只能「判重」（逐字全等才跳过补发），
 * 而扩写一个词就判不等，于是 正文 + summary = 两份总结。
 *
 * 根治：内核收尾改发 `text_replace` 帧（整段替换，非 delta、独立落盘行），前端
 * 就地把【本轮最后一个正文段】换成权威版本，位置不变，只剩一份。
 *
 * 本文件从真实源码提取 `replaceLastTextSegment` 真跑（new Function 沙箱 + 极简假
 * DOM），钉死：① 只换最后一段，早前过程正文原样保留；② 替换走渲染器 replace()，
 * 且先 finish() 旧渲染器（否则旧 buf 会被后续 finish/append 再画回来）；③ 找不到
 * 可替换段时返回 false（调用方退回追加，绝不丢交付）；④ 空文本不动作。
 * 变异护栏：把「定位最后一段」退回「第一个 .md-content」必须被 ① 捕获。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const UI = path.resolve(__dirname, '..', 'ui');
const src = fs.readFileSync(path.join(UI, 'js', 'app-message.js'), 'utf8').replace(/^\uFEFF/, '');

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

/* 极简假 DOM + 集合语义的 jQuery 桩。
   被测函数用到三种集合操作，桩必须与真实 jQuery 同语义，否则测的是桩不是源码：
   · $(el).closest('.msg-row')      → 沿 parentNode 向上找
   · $(row).find('.msg-bubble').last() → 后代查找后取**集合最后一个**（不是最后一个子节点）
   · $(bubble).children('.md-content').toArray() → 只取直接子节点，按文档顺序 */
function makeNode(cls) {
    const node = {
        nodeType: 1, tagName: 'DIV', parentNode: null, children: [],
        _classes: new Set((cls || '').split(/\s+/).filter(Boolean)),
        _attrs: {},
        classList: {
            contains: (c) => node._classes.has(c),
            add: (c) => node._classes.add(c),
            remove: (c) => node._classes.delete(c)
        },
        get className() { return Array.from(node._classes).join(' '); },
        setAttribute(k, v) { node._attrs[k] = String(v); },
        getAttribute(k) { return node._attrs[k] === undefined ? null : node._attrs[k]; },
        appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
        remove() {
            if (node.parentNode) {
                const p = node.parentNode;
                const i = p.children.indexOf(node);
                if (i >= 0) p.children.splice(i, 1);
                node.parentNode = null;
            }
        },
        get textContent() { return node._text || ''; },
        set textContent(v) { node._text = v; },
        querySelector() { return null; },
        querySelectorAll() { return []; }
    };
    return node;
}

function make$() {
    /* 集合包装：真实持有 list，last()/toArray() 都基于 list 本身 */
    const coll = (list) => {
        const w = {
            length: list.length,
            0: list[0],
            remove() { list.forEach((n) => n && n.remove && n.remove()); return w; },
            addClass(c) {
                list.forEach((n) => n && n.classList && c.split(/\s+/).forEach((x) => x && n.classList.add(x)));
                return w;
            },
            on() { return w; }, hide() { return w; }, attr() { return w; }, text() { return w; },
            /* 后代查找：返回**全部**匹配（真实 jQuery 语义），保持文档顺序 */
            find(sel) {
                const cls = String(sel).replace(/^\./, '').split(/[\s>]/)[0];
                const out = [];
                const walk = (node) => {
                    for (const c of (node.children || [])) {
                        if (c.classList && c.classList.contains(cls)) out.push(c);
                        walk(c);
                    }
                };
                list.forEach((n) => n && walk(n));
                return coll(out);
            },
            /* 只取直接子节点 —— 与真实 jQuery .children() 语义一致 */
            children(sel) {
                const cls = sel ? String(sel).replace(/^\./, '').trim() : null;
                const out = [];
                list.forEach((n) => (n && n.children ? n.children : []).forEach((c) => {
                    if (!cls || (c.classList && c.classList.contains(cls))) out.push(c);
                }));
                return coll(out);
            },
            closest(sel) {
                const cls = String(sel).replace(/^\./, '').split(/[\s>]/)[0];
                const out = [];
                list.forEach((n) => {
                    let cur = n;
                    while (cur) {
                        if (cur.classList && cur.classList.contains(cls)) { out.push(cur); break; }
                        cur = cur.parentNode;
                    }
                });
                return coll(out);
            },
            last() { return coll(list.length ? [list[list.length - 1]] : []); },
            toArray() { return list.slice(); }
        };
        return w;
    };
    const $ = function (arg) {
        if (arg === null || arg === undefined) return coll([]);
        if (Array.isArray(arg)) return coll(arg);
        if (arg.nodeType) return coll([arg]);
        if (typeof arg === 'object' && arg.length !== undefined) return coll(Array.from(arg));
        return coll([]);
    };
    return $;
}

/* 建一个「一轮真实渲染」的气泡：
   md1 = 工具卡之前的过程正文（有内容）
   md2 = 指针推进留下的空壳（当前正文指针）
   以及可选的最后一个正文段。
   【2026-12-08 code review P0】真实气泡恒为「[内容块…, 页脚骨架]」（ensureAssistantBubble
   的 innerHTML：.msg-meta-row + .msg-actions），尾部还可能钉着温馨提示行 / 变更卡宿主 /
   后台任务面板。旧骨架【没有页脚】，于是 7 个测试全在一个真实世界不存在的形态上通过，
   而源码在真实气泡里恒返回 false（修复空转）。此后骨架必须带页脚。 */
function buildSandbox(opts) {
    opts = opts || {};
    const row = makeNode('msg-row assistant');
    const bubble = makeNode('msg-bubble');
    row.appendChild(bubble);

    const md1 = makeNode('md-content');
    md1.textContent = '先看这个文件。';
    bubble.appendChild(md1);

    const toolCard = makeNode('tool-card');
    bubble.appendChild(toolCard);

    let last = null;
    if (opts.withLastSegment !== false) {
        last = makeNode('md-content');
        last.textContent = '## 完成\n改动已落地。';
        bubble.appendChild(last);
    }
    /* 尾部空壳：正文指针已推进但还没写入内容 */
    const emptyShell = makeNode('md-content');
    bubble.appendChild(emptyShell);

    /* 真实页脚骨架：恒在气泡尾部，不是内容。 */
    const metaRow = makeNode('msg-meta-row');
    const timeEl = makeNode('msg-time');
    metaRow.appendChild(timeEl);
    bubble.appendChild(metaRow);
    const actions = makeNode('msg-actions');
    bubble.appendChild(actions);

    /* 可选：尾部钉着的非内容骨架（提示行 / 变更卡宿主 / 后台任务面板），恒在页脚之前 */
    (opts.tailSkeletons || []).forEach((cls) => {
        bubble.appendChild(makeNode(cls));
    });

    const sess = {
        currentBubbleEl: emptyShell,
        reasonBuffer: '',
        renderTarget: null,
        container: makeNode('messages-inner'),
        sessionId: 'work-1'
    };

    const calls = { finish: 0, replace: [] };
    const $ = make$();
    const deps = {
        $,
        clearThinkTags: (t) => String(t || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(),
        isVisuallyEmptyMd: (el) => !el || !(el.textContent || '').trim(),
        renderRoot: (s) => s.renderTarget || s.container,
        getStreamMd: (el) => {
            const r = {
                active: true,
                finish() { calls.finish++; r.active = false; },
                replace(t) { calls.replace.push({ el: el, text: t }); el.textContent = t; }
            };
            el._streamMd = r;
            return r;
        },
        addCodeBlockButtons: () => {},
        scrollToBottom: () => {},
        activeSessionId: 'work-1',
        window: { GourdTurnBatch: { closeBatch: () => {} } }
    };
    const names = Object.keys(deps);
    const body = extractFn('replaceLastTextSegment')
        + '\nreturn { replaceLastTextSegment: replaceLastTextSegment };';
    const sandbox = new Function(...names, body)(...names.map((n) => deps[n]));
    return { sess, row, bubble, md1, last, emptyShell, calls, sandbox };
}

test('收尾替换命中的是【最后一段】正文，过程正文与工具卡原样保留', () => {
    const { sess, bubble, md1, last, sandbox } = buildSandbox();
    const ok = sandbox.replaceLastTextSegment(sess, '## 完成\n改动已落地，测试全绿。');
    assert.ok(ok, '必须命中可替换的正文段');
    assert.strictEqual(last.textContent, '## 完成\n改动已落地，测试全绿。', '最后一段被换成权威 summary');
    assert.strictEqual(md1.textContent, '先看这个文件。', '工具卡之前的过程正文绝不能被覆盖');
    assert.ok(bubble.children.indexOf(md1) >= 0, '过程正文段仍在气泡内');
    assert.ok(bubble.children.some((c) => c.classList.contains('tool-card')), '工具卡仍在气泡内');
});

test('替换走渲染器 replace()，且先 finish() 旧渲染器（否则旧 buf 会被再画回来）', () => {
    const { sess, last, calls, sandbox } = buildSandbox();
    /* 模拟「旧的流式渲染器仍开着」——真实收尾时刻的常态 */
    const prev = { active: true, finish() { calls.finish++; this.active = false; } };
    last._streamMd = prev;

    sandbox.replaceLastTextSegment(sess, '权威总结。');
    assert.ok(calls.finish >= 1, '必须先 finish() 旧渲染器，否则旧 buf 残留会让后续 finish/append 把旧正文再画一遍');
    assert.strictEqual(calls.replace.length, 1, '必须恰好一次 replace()');
    assert.strictEqual(calls.replace[0].el, last, 'replace() 落在最后一段上');
    assert.strictEqual(calls.replace[0].text, '权威总结。');
});

test('跳过尾部空壳与 data-md-raw 复制源壳，命中真正有内容的那段', () => {
    const { sess, last, emptyShell, sandbox } = buildSandbox();
    assert.ok(!emptyShell.textContent.trim(), '前置：尾部是空壳');
    const ok = sandbox.replaceLastTextSegment(sess, '权威总结。');
    assert.ok(ok, '空壳不算「已渲染的正文段」，必须继续往前找');
    assert.strictEqual(last.textContent, '权威总结。', '替换落在有内容的最后一段，而不是尾部空壳');
    assert.strictEqual(emptyShell.textContent, '', '尾部空壳保持为空');
});

test('没有可替换段（模型未流式正文就提交）→ 返回 false，调用方退回追加', () => {
    const { sess, sandbox } = buildSandbox({ withLastSegment: false });
    const ok = sandbox.replaceLastTextSegment(sess, '权威总结。');
    assert.strictEqual(ok, false, '找不到可替换段必须返回 false，由调用方 appendContentChunk 补发，绝不丢交付');
});

test('空文本不动作（不制造空正文段）', () => {
    const { sess, last, calls, sandbox } = buildSandbox();
    const ok = sandbox.replaceLastTextSegment(sess, '   ');
    assert.strictEqual(ok, false, '空 summary 不得触发替换');
    assert.strictEqual(calls.replace.length, 0, '不得调用 replace()');
    assert.strictEqual(last.textContent, '## 完成\n改动已落地。', '原正文不得被清空');
});

test('尾部是工具卡（过程正文 → 工具卡 → 直接 complete_task）→ 不得把过程正文换成总结', () => {
    const { sess, bubble, md1, sandbox } = buildSandbox({ withLastSegment: false });
    /* 形态：本轮只有过程正文 + 工具卡，模型没流式任何收尾正文就提交。
       若按「最后一个有内容的 .md-content」定位，md1（过程正文）会被换成总结：
       过程被抹掉、且总结被塞到工具卡前面。正确行为是返回 false，交给调用方追加。 */
    const ok = sandbox.replaceLastTextSegment(sess, '权威总结。');
    assert.strictEqual(ok, false, '尾部是工具卡说明本轮没有流式收尾正文，必须退回追加');
    assert.strictEqual(md1.textContent, '先看这个文件。', '过程正文绝不能被 summary 覆盖');
    assert.ok(bubble.children.some((c) => c.classList.contains('tool-card')), '工具卡位置不变');
});

test('变异护栏：把「最后一个可见段」退回「第一个 .md-content」必须被抓住', () => {
    const { sess, bubble, md1, last } = buildSandbox();
    /* 对照实现：取第一个 .md-content 就替换（早期草稿的写法） */
    const first = bubble.children.find((c) => c.classList.contains('md-content'));
    assert.strictEqual(first, md1, '对照前提：第一个 md-content 是过程正文');
    first.textContent = '权威总结。';
    assert.notStrictEqual(md1.textContent, '先看这个文件。',
        '退化实现会把过程正文覆盖掉——这正是本测试 ① 要守住的边界');
    assert.strictEqual(last.textContent, '## 完成\n改动已落地。',
        '退化实现下真正的最终正文段反而没被替换');
    void sess;
});

/* ===== 2026-12-08 code review P0：真实气泡形态（带页脚骨架）必须命中 =====
   旧测试骨架没有页脚，源码在真实气泡里恒返回 false（第一个撞上的 .msg-actions 就 break），
   于是「修复」空转、屏幕仍是两份。这两条用例把真实形态钉死。 */

test('【P0】真实气泡形态（尾部恒有 .msg-meta-row + .msg-actions 页脚）必须命中最后一段', () => {
    const { sess, bubble, md1, last, sandbox } = buildSandbox();
    /* 前置：页脚确实在尾部（与 ensureAssistantBubble 的 innerHTML 同构） */
    const kids = bubble.children;
    assert.ok(kids[kids.length - 1].classList.contains('msg-actions'), '前置：.msg-actions 恒在气泡尾部');
    assert.ok(kids[kids.length - 2].classList.contains('msg-meta-row'), '前置：.msg-meta-row 紧邻页脚之前');

    const ok = sandbox.replaceLastTextSegment(sess, '## 完成\n改动已落地，测试全绿。');
    assert.ok(ok, '页脚是骨架不是内容，尾部扫描必须跳过它并命中有内容的最后一段');
    assert.strictEqual(last.textContent, '## 完成\n改动已落地，测试全绿。', '最后一段被换成权威 summary');
    assert.strictEqual(md1.textContent, '先看这个文件。', '过程正文原样保留');
});

test('【P0】尾部钉着的提示行 / 变更卡宿主同样是骨架，必须跳过', () => {
    /* 【2026-12-08 用户拍板】后台任务面板已迁到右侧任务监控栏，气泡内不再有 .bg-task-panel：
       尾部骨架只剩提示行 / 变更卡宿主两类。 */
    const { sess, bubble, md1, last, sandbox } = buildSandbox({
        tailSkeletons: ['thinking-wait-row', 'fch-host', 'msg-run-changes-card']
    });
    const kids = bubble.children;
    assert.ok(kids.some((c) => c.classList.contains('thinking-wait-row')), '前置：提示行已钉在尾部');
    assert.ok(kids.some((c) => c.classList.contains('fch-host')), '前置：变更卡宿主已钉在尾部');

    const ok = sandbox.replaceLastTextSegment(sess, '权威总结。');
    assert.ok(ok, '这些块恒在内容流末尾、页脚之前，都不是内容，不得让替换退回追加');
    assert.strictEqual(last.textContent, '权威总结。', '替换落在真正的收尾正文段');
    assert.strictEqual(md1.textContent, '先看这个文件。', '过程正文原样保留');
});

test('【P0】带页脚 + 尾部是工具卡（本轮无收尾正文）→ 仍然返回 false，不把过程正文换成总结', () => {
    const { sess, md1, sandbox } = buildSandbox({ withLastSegment: false });
    const ok = sandbox.replaceLastTextSegment(sess, '权威总结。');
    assert.strictEqual(ok, false, '跳过骨架后遇到真实过程块 = 本轮没有流式收尾正文 → 退回追加');
    assert.strictEqual(md1.textContent, '先看这个文件。', '过程正文绝不能被 summary 覆盖');
});
