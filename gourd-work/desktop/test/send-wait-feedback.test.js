/**
 * 契约测试：发送即时反馈（2026-11-27 用户拍板，WorkBuddy / Qoder 式）。
 *
 * 用户原话：「发送消息后会有一段空白时间，首字响应慢会等更久才展示助手头像、AI 消息…
 * 用户只要消息发送出去了，立马就会把助手的头像、名字展示出来…提示文案不是固定的，
 * 会有多个等待的温馨提示…有消息了就隐藏掉…多生成几个，随机轮放」。
 *
 * 钉死的契约（真跑 node:vm，非纯静态）：
 *  A. showThinking 发送即建：助手气泡（ensureAssistantBubble → 身份头）+ .thinking-wait-row
 *     同帧落 DOM；提示文字来自 chat.wait_tip_0~7，随机且不与上一条重复。
 *  B. 首帧到达 removeThinking：只挂 .wait-done 隐藏 + 停轮换定时器，不整行移除、不重建。
 *  C. 收尾 purgeThinking：整行移除 + 停表 + 清引用（幂等）。
 *  D. 回放（_replaying）/ 游离渲染容器一律不建。
 *  E. 轮换只换文字（textContent），定时器内不 scrollToBottom；4s 间隔。
 *  F. 12 份语言包 wait_tip_0~7 齐全非空；CSS .thinking-wait-row / .wait-done / .tip-fading 在位。
 *  G. 重置路径接线：resetStreamState / finishStream / 回放 endTurn / appendSteerNote
 *     都必须调 purgeThinking（removeThinking 只隐藏，不接线 purge 会残留隐藏行）。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const msgJs = read(path.join(UI, 'js', 'app-message.js'));
const css = read(path.join(UI, 'css', 'app.css'));

/* 取函数体（剥 /* *\/ 注释后花括号配平；与 qoder-indent-nojump 同口径） */
function extractFn(src, name) {
    const clean = src.replace(/\/\*[\s\S]*?\*\//g, '');
    const i = clean.indexOf('function ' + name + '(');
    assert.ok(i >= 0, '函数缺失: ' + name);
    const open = clean.indexOf('{', i);
    let d = 1, j = open + 1;
    while (j < clean.length && d > 0) {
        if (clean[j] === '{') d++;
        else if (clean[j] === '}') d--;
        j++;
    }
    return clean.slice(i, j);
}

/* ── 极简假 DOM + jQuery 桩（只实现被测函数用到的 API）── */
function makeNode(cls) {
    const node = {
        nodeType: 1, parentNode: null, children: [],
        _classes: new Set((cls || '').split(/\s+/).filter(Boolean)),
        classList: {
            contains: c => node._classes.has(c),
            add: c => node._classes.add(c),
            remove: c => node._classes.delete(c)
        },
        get nextSibling() {
            if (!node.parentNode) return null;
            const k = node.parentNode.children;
            const i = k.indexOf(node);
            return i >= 0 && i + 1 < k.length ? k[i + 1] : null;
        },
        appendChild(c) { c.parentNode = node; node.children.push(c); return c; },
        insertBefore(c, ref) {
            c.parentNode = node;
            const i = ref ? node.children.indexOf(ref) : -1;
            if (i >= 0) node.children.splice(i, 0, c); else node.children.push(c);
            return c;
        },
        remove() {
            if (node.parentNode) {
                const p = node.parentNode;
                const i = p.children.indexOf(node);
                if (i >= 0) p.children.splice(i, 1);
                node.parentNode = null;
            }
        },
        get textContent() { return node._text || ''; },
        set textContent(v) { node._text = String(v); },
        /* setAttribute / html：attachWaitTipRow 现给 label 落 data-i18n（语言切换重译）并预建时钟节点 */
        setAttribute(k, v) { node['@' + k] = String(v); },
        getAttribute(k) { return ('@' + k) in node ? node['@' + k] : null; }
    };
    return node;
}
function make$() {
    const wrap = el => {
        const w = {
            0: el, length: el ? 1 : 0,
            remove() { if (el && el.remove) el.remove(); return w; },
            addClass(c) { if (el && el.classList) c.split(/\s+/).forEach(x => x && el.classList.add(x)); return w; },
            removeClass(c) { if (el && el.classList) c.split(/\s+/).forEach(x => x && el.classList.remove(x)); return w; },
            hasClass(c) { return !!(el && el.classList && el.classList.contains(c)); },
            html(h) { if (el) el._html = h; return w; },
            append(c) { if (el && el.appendChild) el.appendChild(c && c[0] !== undefined ? c[0] : c); return w; },
            first() { return w; },
            find(sel) {
                if (!el) return wrap(null);
                const cls = String(sel).replace(/^\./, '').split(/\s|>/)[0];
                const search = n => {
                    for (const c of (n.children || [])) {
                        if (c.classList && c.classList.contains(cls)) return c;
                        const deep = search(c);
                        if (deep) return deep;
                    }
                    return null;
                };
                return wrap(search(el));
            }
        };
        return w;
    };
    return arg => {
        if (typeof arg === 'string' && arg.charAt(0) === '<') return wrap(makeNode(''));
        return wrap(arg && arg[0] !== undefined ? arg[0] : arg);
    };
}

/* 沙箱：真跑 showThinking / attachWaitTipRow / removeThinking / purgeThinking /
   pickWaitTipIndex / waitTipText。ensureAssistantBubble 用桩（建 msg-row + 气泡骨架），
   身份头链路由 assistant-identity.test.js 独立钉住。 */
function buildSandbox(opts) {
    opts = opts || {};
    const container = makeNode('messages-inner');
    const timers = { intervals: [], cleared: [], timeouts: [] };
    const scrolls = [];
    const bubbleHolder = {};
    const sess = {
        sessionId: 'x',
        _replaying: !!opts.replaying,
        renderTarget: opts.detachedTarget || null,
        container
    };
    const ensureAssistantBubble = s => {
        if (bubbleHolder.md && bubbleHolder.md.parentNode) return bubbleHolder.md;
        const row = makeNode('msg-row assistant agent-live');
        const bubble = makeNode('msg-bubble');
        const md = makeNode('md-content');
        const meta = makeNode('msg-meta-row');
        const actions = makeNode('msg-actions');
        bubble.appendChild(md); bubble.appendChild(meta); bubble.appendChild(actions);
        row.appendChild(bubble);
        (s.renderTarget || s.container).appendChild(row);
        bubbleHolder.row = row; bubbleHolder.bubble = bubble; bubbleHolder.md = md;
        s.currentBubbleEl = md;
        return md;
    };
    const sandbox = {
        $: make$(),
        Math,
        WAIT_TIP_COUNT: 8,
        GourdI18n: { t: k => 'TIP<' + k + '>' },
        ensureAssistantBubble,
        isDetachedRenderTarget: s => !!(s && s.renderTarget && s.renderTarget !== s.container),
        activeSessionId: 'x',
        scrollToBottom: () => scrolls.push(1),
        setInterval: (fn, ms) => { const id = { fn, ms }; timers.intervals.push(id); return id; },
        clearInterval: id => { timers.cleared.push(id); },
        setTimeout: (fn, ms) => { timers.timeouts.push({ fn, ms }); return 1; }
    };
    const src = '(function(){\n' + ['WAIT_CLOCK_SVG', 'pickWaitTipIndex', 'waitTipText', 'attachWaitTipRow', 'startWaitTipRotation', 'showThinking', 'removeThinking', 'purgeThinking']
        .map(n => extractFn(msgJs, n)).join('\n')
        + '\nreturn { showThinking, removeThinking, purgeThinking, pickWaitTipIndex, attachWaitTipRow };\n})()';
    /* attachWaitTipRow 依赖 startWaitTipRotation / WAIT_CLOCK_SVG（读取后台输出等待态改造抽出），
       沙箱需一并装载；轮换语义断言不变。 */
    vm.createContext(sandbox);
    const api = vm.runInContext(src, sandbox);
    return { sess, container, bubbleHolder, timers, scrolls, api, sandbox };
}

test('★ A 发送即建：气泡 + 提示行同帧落 DOM，文字来自 wait_tip 池', () => {
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    assert.ok(t.bubbleHolder.row, '助手行必须随发送立即出现（不等首字）');
    assert.ok(t.sess.thinkingEl, '提示行必须登记到 sess.thinkingEl');
    assert.ok(t.sess.thinkingEl.classList.contains('thinking-wait-row'));
    assert.strictEqual(t.sess.thinkingEl.parentNode, t.bubbleHolder.bubble, '提示行必须落在气泡内');
    const label = t.sess.thinkingEl.children.find(c => c.classList.contains('wait-tip-label'));
    assert.ok(label, '必须有文字标签');
    assert.match(label.textContent, /^TIP<chat\.wait_tip_[0-7]>$/, '文字必须来自文案池');
    assert.equal(t.timers.intervals.length, 1, '必须启动轮换定时器');
    assert.equal(t.timers.intervals[0].ms, 4000, '轮换间隔 4s');
    assert.equal(t.scrolls.length, 1, '建行时置底一次');
});

test('★ A2 随机不重复：pickWaitTipIndex 撞到上一条必换', () => {
    const t = buildSandbox();
    for (let last = 0; last < 8; last++) {
        for (let i = 0; i < 50; i++) {
            const idx = t.api.pickWaitTipIndex(last);
            assert.ok(idx >= 0 && idx < 8, '索引越界');
            assert.notEqual(idx, last, '不得与上一条重复');
        }
    }
});

test('★ B 首帧到达：removeThinking 不隐藏不停表——提示行整轮常驻，轮换继续（2026-12-01 用户拍板 WorkBuddy 式）', () => {
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    const row = t.sess.thinkingEl;
    const timer = t.timers.intervals[0];
    t.api.removeThinking(t.sess);   // 首帧（每个非被动帧都会调）
    assert.ok(!row.classList.contains('wait-done'), '首帧不得隐藏：行常驻到任务结束');
    assert.ok(row.parentNode, '不得整行移除（收尾统一 purge）');
    assert.strictEqual(t.sess.thinkingEl, row, '行引用保留');
    assert.strictEqual(t.sess.thinkingTimerId, timer, '轮换不得停（整轮持续换文案）');
    assert.ok(!t.timers.cleared.includes(timer));
    t.api.removeThinking(t.sess);   // 幂等
    assert.strictEqual(t.sess.thinkingTimerId, timer);
    /* 历史残留（旧版本写脏的 .wait-done）必须被摘掉 */
    row.classList.add('wait-done');
    t.api.removeThinking(t.sess);
    assert.ok(!row.classList.contains('wait-done'), '残留 wait-done 必须清理');
});

test('★ C 收尾：purgeThinking 整行移除 + 停表 + 清引用（幂等）', () => {
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    const row = t.sess.thinkingEl;
    t.api.purgeThinking(t.sess);
    assert.strictEqual(row.parentNode, null, '整行移除');
    assert.strictEqual(t.sess.thinkingEl, null, '引用清空');
    assert.strictEqual(t.sess.thinkingTimerId, null);
    t.api.purgeThinking(t.sess);   // 幂等不抛
});

test('★ D 回放 / 游离渲染容器一律不建', () => {
    const r = buildSandbox({ replaying: true });
    r.api.showThinking(r.sess);
    assert.ok(!r.sess.thinkingEl, '回放态不建');
    assert.equal(r.timers.intervals.length, 0, '回放态不启表');
    const d = buildSandbox({ detachedTarget: makeNode('temp') });
    d.api.showThinking(d.sess);
    assert.ok(!d.sess.thinkingEl, '游离容器不建');
});

test('★ E 轮换只换文字：tick 改 textContent、不置底、不重建行', () => {
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    const row = t.sess.thinkingEl;
    const label = row.children.find(c => c.classList.contains('wait-tip-label'));
    const before = label.textContent;
    const scrollsBefore = t.scrolls.length;
    t.timers.intervals[0].fn();                     // 触发一次轮换
    assert.ok(label.classList.contains('tip-fading'), '淡出过渡');
    const to = t.timers.timeouts[t.timers.timeouts.length - 1];
    to.fn();                                        // 淡出结束换字
    assert.notEqual(label.textContent, before, '必须换一条');
    assert.ok(!label.classList.contains('tip-fading'), '淡入恢复');
    assert.strictEqual(t.sess.thinkingEl, row, '不得重建行');
    assert.equal(t.scrolls.length, scrollsBefore, '轮换不得置底（跳动源）');
    /* 行被 purge 后 tick 自杀停表（P3：清自己的 id，且不误清 sess 上他人的表）；
       常驻改造后「隐藏」不再是退出条件，退出只看行是否还在文档里 */
    t.api.purgeThinking(t.sess);
    t.timers.intervals[0].fn();
    assert.ok(t.timers.cleared.length >= 2, '行移除后 tick 必须自行停表');
});

test('★ E2 跨行竞态：旧行被 purge、新行已建表后，旧 tick 不得清掉新行的定时器', () => {
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    const oldTimer = t.timers.intervals[0];
    t.api.purgeThinking(t.sess);                    // 旧行整行移除（旧表被 purge 清）
    t.api.showThinking(t.sess);                     // 新行建自己的表
    const newTimer = t.timers.intervals[1];
    assert.notStrictEqual(newTimer, oldTimer);
    oldTimer.fn();                                  // 旧 tick 迟到触发
    assert.strictEqual(t.sess.thinkingTimerId, newTimer, '新行的表必须完好');
    assert.ok(!t.timers.cleared.includes(newTimer), '新行的表不得被旧 tick 清掉');
    assert.strictEqual(t.sess.thinkingEl.parentNode, t.bubbleHolder.bubble, '新行仍在');
    /* 新行淡出回调不得把已移除旧行的 label 写活 */
    t.timers.intervals[1].fn();
    const lbl = t.sess.thinkingEl.children.find(c => c.classList.contains('wait-tip-label'));
    lbl.classList.add('tip-fading');
    const fade = t.timers.timeouts[t.timers.timeouts.length - 1];
    t.api.purgeThinking(t.sess);
    fade.fn();
    assert.strictEqual(lbl.parentNode.parentNode, null, '被移除的行不被复活');
});

test('★ F 文案与样式：12 份语言包 8 条齐全非空；CSS 三规则在位', () => {
    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 12);
    for (const f of files) {
        const j = JSON.parse(read(path.join(dir, f)));
        for (let i = 0; i < 8; i++) {
            const v = j.chat && j.chat['wait_tip_' + i];
            assert.ok(typeof v === 'string' && v.trim(), f + ' 缺 chat.wait_tip_' + i);
        }
        /* 池内不得重复（随机轮放的意义所在） */
        const pool = Array.from({ length: 8 }, (_, i) => j.chat['wait_tip_' + i]);
        assert.equal(new Set(pool).size, 8, f + ' 文案池有重复');
    }
    assert.match(css, /\.thinking-wait-row\s*\{[^}]*display:\s*flex/, '提示行基础规则');
    assert.match(css, /\.thinking-wait-row\.wait-done\s*\{\s*display:\s*none/, '首帧隐藏规则');
    assert.match(css, /\.wait-tip-label\.tip-fading\s*\{\s*opacity:\s*0/, '轮换淡出规则');
    assert.match(css, /\.wait-tip-label\s*\{[^}]*white-space:\s*nowrap/, '单行省略（防轮换改高度）');
});

test('★ G 重置路径接线：reset / finishStream / 回放 endTurn / 插话都必须 purgeThinking', () => {
    const base = read(path.join(UI, 'js', 'app-base.js'));
    const stream = read(path.join(UI, 'js', 'app-streaming.js'));
    const hist = read(path.join(UI, 'js', 'app-history.js'));
    assert.match(extractFn(base, 'resetStreamState'), /purgeThinking\(sess\)/, 'resetStreamState');
    assert.match(extractFn(stream, 'finishStream'), /purgeThinking\(sess\)/, 'finishStream');
    assert.match(extractFn(hist, 'replaySession'), /purgeThinking\(sess\)/, '回放收尾 endTurn');
    assert.match(extractFn(msgJs, 'appendSteerNote'), /purgeThinking\(sess\)/, '插话轮界');
});

test('★ H 首帧统一隐藏：onWebChunk 对任意非被动帧都调 removeThinking（text 直出 / error / hitl 不再漏）', () => {
    const stream = read(path.join(UI, 'js', 'app-streaming.js'));
    const fn = extractFn(stream, 'onWebChunk');
    /* 三个纯被动帧的短路 return 必须排在 removeThinking 之前（不能被它们误触发隐藏） */
    const passive = ['file_changes', 'agent_progress', 'tps_progress'];
    let lastPassive = -1;
    for (const p of passive) {
        const i = fn.indexOf("chunk.type === '" + p + "'");
        assert.ok(i >= 0, '被动帧分支缺失: ' + p);
        lastPassive = Math.max(lastPassive, i);
    }
    const hide = fn.indexOf('removeThinking(sess)');
    assert.ok(hide > lastPassive, 'removeThinking 必须在三个被动帧短路之后（否则被动帧会误隐藏）');
    /* 且必须在 switch 分发之前：首帧是什么类型都先隐藏，不再依赖各 case 的收尾函数 */
    assert.ok(hide < fn.indexOf('switch (chunk.type)'), 'removeThinking 必须在 switch 之前统一隐藏');
    /* 首帧直出正文的 case 不得依赖任何其它路径：text 分支自身不调 removeThinking 也成立 */
    const textCase = fn.slice(fn.indexOf("case 'text':"), fn.indexOf("case 'action_end':"));
    assert.ok(!/removeThinking/.test(textCase), 'text 分支不应各自为政（已由入口统一处理）');
});

test('★ I 空助手气泡：finishStream 收尾时本轮行无任何内容即整行移除（busy 排队 / 纯命令轮）', () => {
    const stream = read(path.join(UI, 'js', 'app-streaming.js'));
    const fn = extractFn(stream, 'finishStream');
    const purge = fn.indexOf('purgeEmptyMdBlocks(renderRoot(sess))');
    assert.ok(purge >= 0, '空正文清扫在位');
    const sweep = fn.slice(purge, purge + 2200);
    assert.match(sweep, /liveFoldRow\.querySelector/, '必须按本轮行快照判空，不扫全容器');
    assert.match(sweep, /\.chunk-error/, '错误块算内容（不得删有错误的行）');
    assert.match(sweep, /\.msg-trace/, '徽标算内容（纯工具轮不删）');
    assert.match(sweep, /!keepBatchIndex/, '挂起 done 不得删行（恢复段要认领）');
    assert.match(sweep, /!sess\._replaying/, '回放不得删行（回放有自己的清扫口径）');
    assert.match(sweep, /\$\(liveFoldRow\)\.remove\(\)/, '无内容整行移除');
    /* 必须在 resetStreamState 之前拍快照：liveFoldRow 由 currentBubbleEl 快照而来 */
    assert.ok(fn.indexOf('liveFoldRow = doneRow') < fn.indexOf('resetStreamState(sess)'), '快照必须先于指针清空');
    assert.ok(purge > fn.indexOf('resetStreamState(sess)'), '清扫必须在指针清空之后（空壳此时才被清）');
});

test('★ J 单一路径唯一建行：sendMessage / sendCommandSilent 不得自带 resetStreamState+showThinking（由 sendWithFormDataGrouped 统一承担）', () => {
    const stream = read(path.join(UI, 'js', 'app-streaming.js'));
    /* 真机缺陷：sendMessage 建行①（带头像）→ sendWithFormDataGrouped 再 reset+建行②。
       行①成孤儿永久残留；行②被 assistantRowShouldShowHead 判为「同轮续段」→ no-identity-head，
       没头像没名字。用户看到「头像一行、提示/正文另一行」。 */
    for (const name of ['sendMessage', 'sendCommandSilent']) {
        const fn = extractFn(stream, name);
        assert.match(fn, /sendWithFormData(Grouped)?\(sess,/, name + ' 必须经过统一发送入口');
        assert.ok(!/showThinking\(sess\)/.test(fn), name + ' 不得直调 showThinking（统一入口内已建，重复即孤儿行）');
        assert.ok(!/resetStreamState\(sess\)/.test(fn), name + ' 不得直调 resetStreamState（同上）');
    }
    const grouped = extractFn(stream, 'sendWithFormDataGrouped');
    assert.match(grouped, /resetStreamState\(sess\);\s*showThinking\(sess\);/, '统一入口必须恰好建一次（reset 紧邻 showThinking）');
    assert.equal((grouped.match(/showThinking\(sess\)/g) || []).length, 1, '统一入口只能调一次 showThinking');
});
test('★ K 常驻到收尾：首帧后行仍在、轮换继续；finishStream 路径 purgeThinking 才整行移除', () => {
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    const row = t.sess.thinkingEl;
    /* 模拟整轮多个非被动帧（reason / action / text …）反复调 removeThinking */
    for (let i = 0; i < 20; i++) t.api.removeThinking(t.sess);
    assert.ok(row.parentNode && !row.classList.contains('wait-done'), '整轮常驻可见');
    assert.ok(t.sess.thinkingTimerId, '轮换表仍在');
    /* 收尾：finishStream / resetStreamState 调 purgeThinking → 整行移除、停表 */
    t.api.purgeThinking(t.sess);
    assert.strictEqual(row.parentNode, null, '任务结束整行移除');
    assert.strictEqual(t.sess.thinkingEl, null);
    assert.strictEqual(t.sess.thinkingTimerId, null);
});

test('★ K2 收尾接线：finishStream / resetStreamState 必须在流结束后 purgeThinking（否则行永久残留）', () => {
    const stream = read(path.join(UI, 'js', 'app-streaming.js'));
    const fin = extractFn(stream, 'finishStream');
    assert.match(fin, /purgeThinking\(sess\)/, 'finishStream purge');
    assert.match(extractFn(read(path.join(UI, 'js', 'app-base.js')), 'resetStreamState'), /purgeThinking\(sess\)/, 'resetStreamState purge');
    /* 源码锁：removeThinking 不得再挂 .wait-done / 清轮换表（否则又变回秒隐） */
    const rm = extractFn(msgJs, 'removeThinking');
    assert.ok(!/addClass\('wait-done'\)/.test(rm), 'removeThinking 不得隐藏');
    assert.ok(!/thinkingTimerId\s*=\s*null/.test(rm), 'removeThinking 不得停轮换');
});

test('★ L 提示行垫底 + insertBeforeActions 以它为锚：新内容落在其上方，不切断批次邻接', () => {
    /* 用户报障截图：一轮中间没正文，却被拆成「思考 1 次」+「执行工具 N 次」两组。
       真因：提示行夹在成员之间 → noteProcessInsert 邻接校验把批次切断开新盖子。
       契约：① attachWaitTipRow 恒插在页脚之前；② insertBeforeActions 以本气泡内的提示行为锚。 */
    const t = buildSandbox();
    t.api.showThinking(t.sess);
    const kids = t.bubbleHolder.bubble.children;
    const iRow = kids.indexOf(t.sess.thinkingEl);
    const iMeta = kids.indexOf(t.bubbleHolder.bubble.children.find(c => c.classList.contains('msg-meta-row')));
    assert.ok(iRow >= 0 && iMeta >= 0 && iRow < iMeta, '提示行在页脚之前');
    const at = extractFn(msgJs, 'attachWaitTipRow');
    assert.match(at, /insertBefore\(row,\s*footer\)/, '锚点 = 页脚之前');
    assert.ok(!/md\.nextSibling/.test(at), '不得再以 md0 为锚');
    const ins = extractFn(msgJs, 'insertBeforeActions');
    assert.match(ins, /waitRow\.parentNode === bubble\)\s*refNode = waitRow/, '内容以提示行为锚（落在其上方）');
});
