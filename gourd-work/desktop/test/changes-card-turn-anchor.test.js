/**
 * 契约测试：产物卡片必须落在【当轮对话】气泡内，不得浮在消息流底部。
 *
 * 用户原话（2026-11-28）：「现在发送消息后，先展示个头像，和已完成，然后这个产物卡片
 * 怎么一直展示在底部，这不对啊，正常不是展示在当轮对话下面嘛」。
 *
 * 真因（发送即时反馈改造 2026-11-27 的回归）：助手行现在在【发送时】由 showThinking →
 * ensureAssistantBubble 建出，那一刻新 run 还没有任何帧，sess.currentRunId 仍是【上一轮】
 * 的 runId（sendMessage / resetStreamState 都不清它）→ 本轮助手行顶着上一轮的 run-id。
 * 首帧到达后 onWebChunk 把 currentRunId 换成新值，但行上 data-run-id 【不会】跟着改。
 * 于是 app-file-changes.js 的 runBubbleOf 按 `.msg-row.assistant[data-run-id="新run"]`
 * 反查恒为空 → 快路径 currentBubbleEl 也因 run-id 不等落空 → bubble=null →
 * runHostOf 把宿主 append 到 renderRoot（消息容器【根】）—— 卡片浮在整个消息流底部，
 * 与「头像 + 已完成」那一气泡分家（用户截图形态）。
 *
 * 修复三层：
 *  ① app-message.js showThinking：建行期间暂置空 currentRunId，行不带陈旧 run-id；
 *  ② app-streaming.js noteRowRunId：首帧给当前指针所在行回填新 run-id（唯一能把
 *     新 runId 与当前行对上的地方）；
 *  ③ app-file-changes.js runBubbleOf：快路径放行「行尚未带 run-id」（file_changes 先于
 *     首帧到达时仍能命中当前气泡），已带【别的】run-id 不抢。
 *
 * 本文件真跑 app-file-changes.js 的 IIFE（真模块 + 假 DOM），回放截图帧序。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const fchJs = read(path.join(UI, 'js', 'app-file-changes.js'));
const msgJs = read(path.join(UI, 'js', 'app-message.js'));
const stmJs = read(path.join(UI, 'js', 'app-streaming.js'));

/* ── 极简假 DOM（与 changes-card-settle 同口径） ── */
function el(tag, classes, opts) {
    classes = classes || [];
    const node = {
        nodeType: 1, tagName: (tag || 'div').toUpperCase(), isConnected: true,
        _classes: new Set(classes), _attrs: {}, children: [], parentNode: null,
        _text: (opts && opts.text) || '', style: {},
        classList: {
            contains: c => node._classes.has(c),
            add: c => node._classes.add(c),
            remove: c => node._classes.delete(c),
            toggle: c => { if (node._classes.has(c)) { node._classes.delete(c); return false; } node._classes.add(c); return true; }
        },
        get className() { return Array.from(node._classes).join(' '); },
        set className(v) { node._classes = new Set(String(v || '').split(/\s+/).filter(Boolean)); },
        setAttribute(k, v) { node._attrs[k] = String(v); },
        getAttribute(k) { return node._attrs[k] === undefined ? null : node._attrs[k]; },
        removeAttribute(k) { delete node._attrs[k]; },
        get textContent() { return node._text; },
        set textContent(v) { node._text = String(v); node.children = []; },
        closest(sel) {
            const cls = String(sel).replace(/^\./, '');
            let p = node;
            while (p) { if (p._classes && p._classes.has(cls)) return p; p = p.parentNode; }
            return null;
        },
        querySelector(sel) { return queryAll(node, sel)[0] || null; },
        querySelectorAll(sel) { return queryAll(node, sel); },
        get childNodes() { return node.children; },
        get firstChild() { return node.children[0] || null; },
        get lastChild() { return node.children[node.children.length - 1] || null; },
        get nextSibling() {
            if (!node.parentNode) return null;
            const s = node.parentNode.children;
            return s[s.indexOf(node) + 1] || null;
        },
        appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = node; node.children.push(c); return c; },
        insertBefore(c, ref) {
            if (c.parentNode) c.parentNode.removeChild(c);
            c.parentNode = node;
            const i = ref ? node.children.indexOf(ref) : -1;
            if (i < 0) node.children.push(c); else node.children.splice(i, 0, c);
            return c;
        },
        removeChild(c) { const i = node.children.indexOf(c); if (i >= 0) node.children.splice(i, 1); c.parentNode = null; return c; },
        addEventListener() {}
    };
    function queryAll(root, sel) {
        /* CSS 语义：同一复合选择器内的类名/属性全部满足（AND）；逗号分隔为 OR。 */
        const out = [];
        const parts = sel.split(',').map(s => s.trim()).map(p => {
            const classes = [], attrs = [];
            const re = /\.([\w-]+)|\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]/g;
            let m;
            while ((m = re.exec(p))) {
                if (m[1]) classes.push(m[1]);
                else attrs.push([m[2], m[3] === undefined ? '' : m[3]]);
            }
            return { classes, attrs };
        });
        const matches = c => parts.some(part => {
            if (!part.classes.every(k => c._classes.has(k))) return false;
            return part.attrs.every(([k, v]) => c._attrs[k] !== undefined && (v === '' || c._attrs[k] === v));
        });
        (function walk(n) {
            for (const c of n.children) {
                if (matches(c)) out.push(c);
                walk(c);
            }
        })(root);
        return out;
    }
    return node;
}

/* jQuery 桩：$(x).find(sel)[0] / $(x).find(sel).first()[0] / before / append / remove */
function make$() {
    const wrap = node => ({
        0: node, length: node ? 1 : 0,
        find(sel) {
            const cls = String(sel).replace(/^\./, '').split(/\s|>/)[0];
            const hit = node && node.querySelector ? node.querySelector('.' + cls) : null;
            return wrap(hit);
        },
        first() { return wrap(node); },
        before(x) { const p = node.parentNode; if (p) p.insertBefore(x && x[0] !== undefined ? x[0] : x, node); return this; },
        append(x) { if (node) node.appendChild(x && x[0] !== undefined ? x[0] : x); return this; },
        remove() { if (node && node.parentNode) node.parentNode.removeChild(node); return this; },
        attr() { return this; }, addClass() { return this; }
    });
    return arg => wrap(arg && arg[0] !== undefined ? arg[0] : arg);
}

/* 真 run app-file-changes.js 的 IIFE */
function loadFch(sess, root) {
    const document = { createElement: tag => el(tag, []), addEventListener() {} };
    const sandbox = {
        window: {}, document, $: make$(),
        renderRoot: () => root,
        escapeHtml: s => String(s == null ? '' : s),
        GourdI18n: { t: (k, p) => (p && p.count != null ? k + ':' + p.count : k) },
        fetch: () => new Promise(() => {}), AbortController: undefined,
        layConfirm: () => {}, console
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fchJs, sandbox);
    return sandbox.window;
}

/* 助手行：与 ensureAssistantBubble 真实骨架同构（row > bubble > md / meta / actions） */
function makeRow(runId) {
    const row = el('div', ['msg-row', 'assistant', 'agent-live']);
    if (runId) row.setAttribute('data-run-id', runId);
    const bubble = el('div', ['msg-bubble']);
    const md = el('div', ['md-content']);
    const meta = el('div', ['msg-meta-row']);
    const actions = el('div', ['msg-actions']);
    bubble.appendChild(md); bubble.appendChild(meta); bubble.appendChild(actions);
    row.appendChild(bubble);
    return { row, bubble, md, meta, actions };
}

const FILES = [{ path: 'a.js', changeType: 'MODIFIED', state: 'APPLIED', additions: 54, deletions: 11 }];

test('★ C1 修复前形态（锁真因）：行带上一轮 run-id 时，按新 run 反查落空 → 宿主掉到容器根', () => {
    const root = el('div', ['messages-inner']);
    /* 上一轮的 run-id 被发送时建出的行顶着（修复前 ensureAssistantBubble 的行为） */
    const r = makeRow('RUN-OLD');
    root.appendChild(r.row);
    const sess = { sessionId: 's', currentRunId: 'RUN-OLD', activeRunId: 'RUN-OLD', isStreaming: false,
        currentBubbleEl: r.md, _fileChangesByRun: {} };
    const w = loadFch(sess, root);
    /* 迟到的 file_changes（runSettled 为真 → 直接 renderCard） */
    w.onFileChangesChunk(sess, { runId: 'RUN-NEW', args: { files: FILES, fileCount: 1 } });
    const host = root.querySelector('.fch-host');
    assert.ok(host, '宿主必须已建');
    assert.equal(host.parentNode, root, '修复前：宿主被 append 到消息容器根（= 截图里卡片浮在底部）');
    assert.equal(r.bubble.querySelector('.fch-host'), null, '修复前：本轮气泡里没有卡片');
});

test('★ C2 首帧回填 run-id 后（noteRowRunId 语义）：宿主必须落在本轮气泡、页脚之前', () => {
    const root = el('div', ['messages-inner']);
    const r = makeRow(null);           /* 发送时建行：不带 run-id（修复 ①） */
    root.appendChild(r.row);
    const sess = { sessionId: 's', currentRunId: 'RUN-NEW', activeRunId: 'RUN-NEW', isStreaming: false,
        currentBubbleEl: r.md, _fileChangesByRun: {} };
    /* 修复 ②：首帧回填行 run-id（onWebChunk → noteRowRunId） */
    r.row.setAttribute('data-run-id', 'RUN-NEW');
    const w = loadFch(sess, root);
    w.onFileChangesChunk(sess, { runId: 'RUN-NEW', args: { files: FILES, fileCount: 1 } });
    const host = root.querySelector('.fch-host');
    assert.ok(host, '宿主必须已建');
    assert.equal(host.parentNode, r.bubble, '宿主必须落在本轮助手气泡内（当轮对话下面）');
    assert.equal(host.nextSibling, r.meta, '宿主紧贴页脚之前：正文 → 变更卡 → 页脚');
    assert.equal(root.children.filter(c => c._classes.has('fch-host')).length, 0, '容器根不得残留宿主');
    const card = host.querySelector('.msg-run-changes-card');
    assert.ok(card, '卡片挂在宿主下');
    assert.equal(card.getAttribute('data-run-id'), 'RUN-NEW');
});

test('★ C3 防御层：file_changes 先于首帧到达（行尚无 run-id）也必须命中当前气泡', () => {
    const root = el('div', ['messages-inner']);
    const r = makeRow(null);
    root.appendChild(r.row);
    const sess = { sessionId: 's', currentRunId: 'RUN-NEW', activeRunId: 'RUN-NEW', isStreaming: false,
        currentBubbleEl: r.md, _fileChangesByRun: {} };
    const w = loadFch(sess, root);
    w.onFileChangesChunk(sess, { runId: 'RUN-NEW', args: { files: FILES, fileCount: 1 } });
    const host = root.querySelector('.fch-host');
    assert.ok(host, '宿主必须已建');
    assert.equal(host.parentNode, r.bubble, '行无 run-id 时快路径放行：宿主仍落在本轮气泡内');
});

test('★ C4 防御层不抢：指针停在【别的 run】的行上（挂起恢复/插话续段）仍走慢路径反查', () => {
    const root = el('div', ['messages-inner']);
    const prev = makeRow('RUN-OLD');
    const cur = makeRow('RUN-NEW');
    root.appendChild(prev.row); root.appendChild(cur.row);
    /* 指针却停在上一轮行上（不应发生但需防御）：卡片必须属于 RUN-NEW 的那一行 */
    const sess = { sessionId: 's', currentRunId: 'RUN-NEW', activeRunId: 'RUN-NEW', isStreaming: false,
        currentBubbleEl: prev.md, _fileChangesByRun: {} };
    const w = loadFch(sess, root);
    w.onFileChangesChunk(sess, { runId: 'RUN-NEW', args: { files: FILES, fileCount: 1 } });
    const host = root.querySelector('.fch-host');
    assert.ok(host, '宿主必须已建');
    assert.equal(host.parentNode, cur.bubble, '慢路径按 data-run-id 反查命中正确气泡，不被陈旧指针带偏');
    assert.equal(prev.bubble.querySelector('.fch-host'), null, '别的 run 的气泡不得被塞入卡片');
});

/* ── 源码级接线锁（防止未来重构把三处修复拆散） ── */
test('★ C5 接线锁：showThinking 建行不得携带陈旧 run-id；首帧必须回填；快路径放行无 run-id 行', () => {
    /* ① showThinking：建行期间 currentRunId 置空并 finally 还原 */
    const fn = extract(msgJs, 'showThinking');
    assert.match(fn, /sess\.currentRunId = null;/, '建行前必须暂置空 currentRunId');
    assert.match(fn, /finally \{ sess\.currentRunId = prevRunId; \}/, '建行后必须还原 currentRunId');
    assert.ok(fn.indexOf('sess.currentRunId = null;') < fn.indexOf('ensureAssistantBubble(sess)'),
        '置空必须在 ensureAssistantBubble 之前');
    /* ② onWebChunk：拿到 chunk.runId 后必须给当前行回填 */
    /* 接线锁对注释免疫：先剥块注释再匹配（注释里会引用函数名说明背景）。 */
    const stmClean = stmJs.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(stmClean, /sess\.currentRunId = chunk\.runId;[\s\S]{0,400}if \(sess\.currentBubbleEl\) noteRowRunId\(sess, chunk\.runId\);/,
        '首帧拿到新 runId 后必须回填当前指针所在行');
    const note = extract(stmJs, 'noteRowRunId');
    assert.match(note, /data-run-id/, 'noteRowRunId 必须写 data-run-id');
    /* 【codereview 修复 · 只认领不改写】行上已有 run-id（无论是否等于本次）一律不动：
     * 旧写法「相同才 return、不同就改写」会被上一轮的迟到子代理帧（携带父 runId，
     * done 后经 handleIdleAgentChunk → onWebChunk）把本轮行改盖成上一轮的 run-id。 */
    assert.doesNotMatch(note, /=== String\(runId\)\) return;/, '不得是「相同才跳过、不同就改写」');
    assert.match(note, /getAttribute\('data-run-id'\)\) return;/, '行已有 run-id 必须直接 return');
    /* ③ runBubbleOf：快路径放行「行尚无 run-id」 */
    const rb = extract(fchJs, 'runBubbleOf');
    assert.match(rb, /if \(row && rowRun === runKey\) return bubble;/, '行已带本 run 的 run-id：快路径直接命中');
    assert.match(rb, /if \(rows\.length\) return \$\(rows\[rows\.length - 1\]\)/, '慢路径反查必须先于无主行放行（C9：历史轮迟到帧不得塞进本轮气泡）');
    assert.match(rb, /if \(row && !rowRun\) return bubble;/, '反查落空后必须放行尚未带 run-id 的当前行');
    assert.ok(rb.indexOf('if (rows.length) return') < rb.indexOf('if (row && !rowRun) return bubble;'), '顺序：慢路径在前，无主行兜底在后');
});

/* ── 行为测试：真跑 noteRowRunId（从源码抽函数体），锁「只认领、不改写」 ── */
function runNoteRowRunId(rowRunIdOnRow, incomingRunId) {
    const mk = (cls, parent) => {
        const n = { nodeType: 1, _classes: new Set(cls.split(' ')), _attrs: {}, parentNode: parent || null,
            classList: null, setAttribute(k, v) { n._attrs[k] = String(v); },
            getAttribute(k) { return n._attrs[k] === undefined ? null : n._attrs[k]; } };
        n.classList = { contains: c => n._classes.has(c) };
        return n;
    };
    const row = mk('msg-row assistant');
    if (rowRunIdOnRow) row.setAttribute('data-run-id', rowRunIdOnRow);
    const md = mk('md-content', row);
    const sandbox = { console };
    vm.createContext(sandbox);
    /* extract 已剥块注释且返回完整函数声明，原样求值即可 */
    vm.runInContext(extract(stmJs, 'noteRowRunId'), sandbox);
    sandbox.noteRowRunId({ currentBubbleEl: md }, incomingRunId);
    return row.getAttribute('data-run-id');
}

test('★ C6 行为：发送时建的无主行，首帧到达即认领新 run-id', () => {
    assert.equal(runNoteRowRunId(null, 'RUN-NEW'), 'RUN-NEW');
});

test('★ C7 行为：迟到的上一轮子代理帧不得把本轮行改盖成旧 run-id（修复前探针实测会改写）', () => {
    assert.equal(runNoteRowRunId('RUN-NEW', 'RUN-OLD'), 'RUN-NEW', '已带本轮 run-id 的行保持原归属');
    assert.equal(runNoteRowRunId('RUN-OTHER', 'RUN-NEW'), 'RUN-OTHER', '指针停在别的 run 行上时不抢');
});

/* ── 2026-11-29 用户报障「产物卡片从上面掉下来，劈开正在执行中的批次组」 ──
 * 真因：file_changes 走 dispatchGateChunk 短路分支，【不推进】sess.currentRunId；
 * 多轮对话里它到达时 currentRunId 仍是【上一轮】的陈旧值。runSettled 旧判据
 * 「current !== runKey → 历史轮已收口 → 放行 renderCard」，于是运行中（isStreaming=true、
 * 批次组还挂着 running 盖子、骨架卡还在生成参数）卡片就被钉到页脚前，插进批次组中间。
 * 修法：流式进行中，仅当该 runKey 的助手行【已带自身 run-id】才承认它是历史轮。 */
test('★ C8 流式中 currentRunId 陈旧（=上一轮）：本轮 run 的 file_changes 不得被当历史轮放行渲染', () => {
    const root = el('div', ['messages-inner']);
    const prev = makeRow('RUN-OLD');
    const cur = makeRow(null);            /* 发送时建行，本轮首个非被动帧尚未到达：无 run-id */
    root.appendChild(prev.row); root.appendChild(cur.row);
    const sess = { sessionId: 's', currentRunId: 'RUN-OLD', activeRunId: 'RUN-OLD', isStreaming: true,
        currentBubbleEl: cur.md, _fileChangesByRun: {} };
    const w = loadFch(sess, root);
    w.onFileChangesChunk(sess, { runId: 'RUN-NEW', args: { files: FILES, fileCount: 1 } });
    assert.equal(root.querySelector('.msg-run-changes-card'), null, '运行中不得渲染卡片（修复前：直接 renderCard 劈开批次组）');
    assert.equal(sess._fchRenderPending && sess._fchRenderPending['RUN-NEW'], true, '必须登记 pending，等收口后再渲染');
    assert.ok(sess._fileChangesByRun['RUN-NEW'], '快照已入缓存，收口时 flushPendingRenders 可补渲染');
});

test('★ C9 流式中 currentRunId 陈旧，但该 run 的行【已带自身 run-id】（被认领过的真历史轮）：仍按历史轮放行', () => {
    const root = el('div', ['messages-inner']);
    const prev = makeRow('RUN-HIST');     /* 早已认领过的历史轮 */
    const cur = makeRow(null);
    root.appendChild(prev.row); root.appendChild(cur.row);
    const sess = { sessionId: 's', currentRunId: 'RUN-OLD', activeRunId: 'RUN-OLD', isStreaming: true,
        currentBubbleEl: cur.md, _fileChangesByRun: {} };
    const w = loadFch(sess, root);
    w.onFileChangesChunk(sess, { runId: 'RUN-HIST', args: { files: FILES, fileCount: 1 } });
    const host = root.querySelector('.fch-host');
    assert.ok(host, '真历史轮迟到帧：卡片照常渲染');
    /* 沙箱节点互相引用（parentNode/children 成环）：不得把节点直接交给 assert.equal，
     * 失败时 node:assert 展开对象图会耗尽内存（全量跑里表现为 Array buffer allocation failed）。 */
    assert.ok(host.parentNode === prev.bubble, '且落在它自己那一轮的气泡里（修复前：被塞进无 run-id 的当前行气泡）');
    assert.ok(cur.bubble.querySelector('.fch-host') === null, '不得污染当前轮气泡');
});

test('★ C10 接线锁：runSettled 必须对流式中的陈旧 currentRunId 做 DOM 存在性二次判定', () => {
    const rs = extract(fchJs, 'runSettled');
    assert.match(rs, /sess\.isStreaming && !runRowExists\(sess, runKey\)\) isActiveRun = true;/,
        '流式中 runKey 无对应行时必须视为当前轮，不得当历史轮放行');
    const rr = extract(fchJs, 'runRowExists');
    assert.match(rr, /\.msg-row\.assistant\[data-run-id=/, 'runRowExists 必须按 data-run-id 反查');
});

function extract(src, name) {
    const clean = src.replace(/\/\*[\s\S]*?\*\//g, '');
    const i = clean.indexOf('function ' + name + '(');
    assert.ok(i >= 0, '函数缺失: ' + name);
    const open = clean.indexOf('{', i);
    let d = 1, j = open + 1;
    while (j < clean.length && d > 0) {
        if (clean[j] === '{') d++; else if (clean[j] === '}') d--;
        j++;
    }
    return clean.slice(i, j);
}


