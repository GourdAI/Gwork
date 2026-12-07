/**
 * 契约测试：对话气泡内「后台任务」面板 + 轮询等待态（2026-11 用户拍板，WorkBuddy 形态）。
 *
 * 用户原话：「这不是独立面板，而是把现有温馨提示行在等待期间切成『正在读取任务输出』，
 * 等完复原」「下方一个面板：N 个后台任务运行中 + 每行 图标/名称/已运行 Xm Ys/已完成，
 * 右上角 × 收起」「点 🗑 = 终止该任务」。
 *
 * 钉死的契约：
 *  A. app-streaming.js onWebChunk：bg_polling / bg_running / bg_done 与 agent_progress / tps_progress
 *     同级短路——分支内 return，且排在 removeThinking(sess) 与 sess.lastEventAt 刷新之前。
 *  B. 轮询类工具（await_tasks / bash_output）的 action_draft / action_start / action_end 不建卡。
 *  C. agent_start / agent_end 两个 case 把帧喂给 GourdBgTasks.onFrame；【action_end 不再喂】——
 *     bg_running 后紧跟的 action_end(bash) 是「工具调用返回」不是「命令跑完」（codereview P1-1）。
 *  D. app-message.js：setWaitTipPolling 存在；on 分支摘 .wait-done 挂 .wait-polling 并停表；
 *     off 分支恢复 .wait-done（流式期间）；appendAgentBadge 后台帧写 data-bg-key。
 *  E. 12 份语言包含全部新键；index.html 引入 app-bg-tasks.js（经 bootstrap）与 bg-tasks.css；
 *     GourdBgTasks.onFrame 对 bg_running / agent_start(background) 建行、回放态不建（vm 真跑）；
 *     bash 行【只】由 bg_done 按 bgKey 收口，action_end 对它无效。
 *  F. finishStream 不把后台行置 done（只调 onDone），空行清扫把 .bg-task-panel 算内容。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const stream = read(path.join(UI, 'js', 'app-streaming.js'));
const msgJs = read(path.join(UI, 'js', 'app-message.js'));
const bgJs = read(path.join(UI, 'js', 'app-bg-tasks.js'));
const indexHtml = read(path.join(UI, 'index.html'));
const bootstrap = read(path.join(UI, 'js', 'app-bootstrap.js'));

const NEW_KEYS = [
    'bg_task_bash', 'bg_task_running_count', 'bg_task_all_done', 'bg_task_elapsed_running',
    'bg_task_elapsed_done', 'bg_task_killed', 'bg_task_not_found', 'bg_task_kill_failed',
    'bg_task_kill', 'bg_task_close', 'wait_tip_polling',
];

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

/* ── 极简假 DOM + jQuery 桩（只在 send-wait-feedback 的桩上补 hasClass / html）── */
function makeNode(cls) {
    const node = {
        nodeType: 1, parentNode: null, children: [], _html: '',
        _classes: new Set((cls || '').split(/\s+/).filter(Boolean)),
        classList: {
            contains: c => node._classes.has(c),
            add: c => node._classes.add(c),
            remove: c => node._classes.delete(c)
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
            },
            first() { return w; }
        };
        return w;
    };
    return arg => {
        if (typeof arg === 'string' && arg.charAt(0) === '<') return wrap(makeNode(''));
        return wrap(arg && arg[0] !== undefined ? arg[0] : arg);
    };
}

/* ── A. onWebChunk 短路 ── */
test('★ A bg_polling / bg_running / bg_done 在 onWebChunk 入口短路：return 早于 lastEventAt 刷新与 removeThinking', () => {
    const fn = extractFn(stream, 'onWebChunk');
    const lastEvent = fn.indexOf('sess.lastEventAt = Date.now()');
    const hide = fn.indexOf('removeThinking(sess)');
    assert.ok(lastEvent > 0 && hide > lastEvent, '基准位缺失');
    for (const type of ['bg_polling', 'bg_running', 'bg_done']) {
        const at = fn.indexOf("chunk.type === '" + type + "'");
        assert.ok(at >= 0, '分支缺失: ' + type);
        assert.ok(at < lastEvent, type + ' 短路必须排在 lastEventAt 刷新之前');
        const seg = fn.slice(at, fn.indexOf('}', fn.indexOf('return;', at)));
        assert.match(seg, /return;/, type + ' 分支必须 return');
        assert.ok(seg.indexOf('removeInlineThinking') < 0 && seg.indexOf('scrollToBottom') < 0, type + ' 不得触碰内联指示器/置底');
    }
    /* bg_polling 只做 setWaitTipPolling；bg_running / bg_done 只喂面板 */
    const poll = fn.slice(fn.indexOf("chunk.type === 'bg_polling'"), fn.indexOf("chunk.type === 'bg_running'"));
    assert.match(poll, /setWaitTipPolling\(sess, !!\(chunk\.args && chunk\.args\.waiting\)\)/);
    const run = fn.slice(fn.indexOf("chunk.type === 'bg_running'"), lastEvent);
    assert.match(run, /GourdBgTasks\.onFrame\(sess, chunk\)/);
    const doneSeg = fn.slice(fn.indexOf("chunk.type === 'bg_done'"), lastEvent);
    assert.match(doneSeg, /GourdBgTasks\.onFrame\(sess, chunk\)/, 'bg_done 必须喂面板');
    /* 与既有三个被动帧同口径：不进入 switch，inferPhaseFromType 不会被喂到 bg_* */
    assert.ok(!/case 'bg_polling'|case 'bg_running'|case 'bg_done'/.test(fn), 'bg_* 不得出现在 switch 分支');
});

/* ── B / C. 工具卡与面板喂帧（只看 onWebChunk 的 switch 段，避开相位表与注释里的同名文本）── */
const SWITCH_SRC = (() => {
    const fn = extractFn(stream, 'onWebChunk');
    return fn.slice(fn.indexOf('switch (chunk.type)'));
})();

test('★ B 轮询类工具（await_tasks / bash_output）draft / start / end 不建卡；收敛动作照常', () => {
    assert.match(stream, /function isBgPollingTool\(toolName, toolTitle\)/);
    assert.match(extractFn(stream, 'isBgPollingTool'), /=== 'await_tasks' \|\| bare === 'bash_output'/);
    for (const [head, tail] of [
        ["case 'action_draft':", "case 'action_args':"],
        ["case 'action_start':", "case 'agent':"],
        ["case 'action_end':", "case 'action_draft':"],
    ]) {
        const a = SWITCH_SRC.indexOf(head), b = SWITCH_SRC.indexOf(tail);
        assert.ok(a >= 0 && b > a, head + ' 段定位失败');
        const seg = SWITCH_SRC.slice(a, b);
        const guard = seg.indexOf('isBgPollingTool(chunk.toolName, chunk.toolTitle)');
        assert.ok(guard > 0, head + ' 缺轮询工具判定');
        assert.ok(guard < seg.indexOf('appendAction'), head + ' 判定必须早于建卡');
        assert.match(seg, /finishThinkingBlock\(sess\)/, head + ' 收敛动作照常');
    }
});

test('★ C agent_start / agent_end 两个 case 把帧喂给 GourdBgTasks.onFrame；action_end 不再喂（P1-1）', () => {
    const a = SWITCH_SRC.indexOf("case 'agent_start':"), b = SWITCH_SRC.indexOf("case 'error':");
    assert.match(SWITCH_SRC.slice(a, b), /GourdBgTasks\.onFrame\(sess, chunk\)/, 'agent_start/end');
    const c = SWITCH_SRC.indexOf("case 'action_end':"), d = SWITCH_SRC.indexOf("case 'action_draft':");
    assert.ok(!/GourdBgTasks\.onFrame/.test(SWITCH_SRC.slice(c, d)), 'action_end 不得再喂面板：它代表 bash 工具返回而非命令结束');
    assert.ok(!/runningBashByAction/.test(bgJs), '按 actionId 配对 bash 行的函数必须删除');
});

test('★ C2 finishStream：调 onDone（不直接扫尾后台行）、解除 polling 态、空行清扫认 .bg-task-panel', () => {
    const fn = extractFn(stream, 'finishStream');
    assert.match(fn, /GourdBgTasks\.onDone\(sess\)/, 'done 帧通知面板');
    assert.ok(!/bg-task-row|\.bg-running/.test(fn), 'finishStream 不得直接把后台行置 done（收口职责在面板模块 onDone）');
    assert.match(fn, /setWaitTipPolling\(sess, false\)/, '收口必须解除「正在读取任务输出」态');
    assert.ok(fn.indexOf('setWaitTipPolling(sess, false)') < fn.indexOf('purgeThinking(sess)'), '解除必须早于整行 purge');
    assert.match(fn, /\.msg-run-changes-card, \.bg-task-panel'\)/, '空行清扫把面板算内容');
});

/* ── D. app-message.js ── */
function buildWaitSandbox() {
    const container = makeNode('messages-inner');
    const timers = { intervals: [], cleared: [], timeouts: [] };
    const bubbleHolder = {};
    const sess = { sessionId: 'x', container, isStreaming: true };
    const ensureAssistantBubble = s => {
        if (bubbleHolder.md && bubbleHolder.md.parentNode) return bubbleHolder.md;
        const row = makeNode('msg-row assistant');
        const bubble = makeNode('msg-bubble');
        const md = makeNode('md-content');
        const meta = makeNode('msg-meta-row');
        bubble.appendChild(md); bubble.appendChild(meta);
        row.appendChild(bubble);
        container.appendChild(row);
        bubbleHolder.bubble = bubble; bubbleHolder.md = md;
        s.currentBubbleEl = md;
        return md;
    };
    const sandbox = {
        $: make$(), Math, WAIT_TIP_COUNT: 8, console,
        GourdI18n: { t: (k) => 'T<' + k + '>' },
        ensureAssistantBubble,
        isDetachedRenderTarget: () => false,
        activeSessionId: 'x',
        scrollToBottom: () => {},
        setInterval: (fn, ms) => { const id = { fn, ms }; timers.intervals.push(id); return id; },
        clearInterval: id => { timers.cleared.push(id); },
        setTimeout: (fn, ms) => { timers.timeouts.push({ fn, ms }); return 1; }
    };
    const src = '(function(){\n' + ['WAIT_CLOCK_SVG', 'pickWaitTipIndex', 'waitTipText', 'attachWaitTipRow', 'startWaitTipRotation',
        'setWaitTipPolling', 'showThinking', 'removeThinking', 'purgeThinking'].map(n => extractFn(msgJs, n)).join('\n')
        + '\nreturn { showThinking, removeThinking, purgeThinking, setWaitTipPolling };\n})()';
    vm.createContext(sandbox);
    const api = vm.runInContext(src, sandbox);
    return { sess, bubbleHolder, timers, api };
}

/* 【2026-12-01 用户拍板 · 常驻】提示行整轮常驻在本轮气泡底部，首帧不隐藏、done 才 purge。
   bg_polling 等待期切文案/时钟，等完换一条并恢复轮换——全程可见。 */
test('★ D setWaitTipPolling(on)：行常驻可见、挂 .wait-polling、文案固定、停轮换', () => {
    const t = buildWaitSandbox();
    t.api.showThinking(t.sess);
    const row = t.sess.thinkingEl;
    const label = row.children.find(c => c.classList.contains('wait-tip-label'));
    const clock = row.children.find(c => c.classList.contains('wait-tip-clock'));
    assert.ok(clock, '时钟节点随行预建');
    t.api.removeThinking(t.sess);                        // 首帧：常驻，不隐藏
    assert.ok(!row.classList.contains('wait-done'), '首帧不再隐藏（常驻改造）');
    assert.strictEqual(t.sess.thinkingEl, row, '行引用保留');
    t.api.setWaitTipPolling(t.sess, true);
    assert.ok(!row.classList.contains('wait-done'), '等待期间行必须可见');
    assert.ok(row.classList.contains('wait-polling'));
    assert.strictEqual(label.textContent, 'T<chat.wait_tip_polling>', '文案固定为「正在读取任务输出」');
    assert.strictEqual(label.getAttribute('data-i18n'), 'chat.wait_tip_polling');
    assert.strictEqual(t.sess.thinkingTimerId, null, '轮换停表');
    assert.ok(t.timers.intervals.every(i => t.timers.cleared.includes(i)), '旧表必须被清');
});

test('★ D2 setWaitTipPolling(off)：复原为轮换提示、行继续常驻可见（不再回到 wait-done）', () => {
    const t = buildWaitSandbox();
    t.api.showThinking(t.sess);
    t.api.removeThinking(t.sess);
    t.api.setWaitTipPolling(t.sess, true);
    t.api.setWaitTipPolling(t.sess, false);
    const row = t.sess.thinkingEl;
    assert.ok(!row.classList.contains('wait-polling'));
    assert.ok(!row.classList.contains('wait-done'), 'off 分支不得隐藏（常驻到 done）');
    assert.ok(row.parentNode, '行仍在气泡内');
    const label = row.children.find(c => c.classList.contains('wait-tip-label'));
    assert.match(label.textContent, /^T<chat\.wait_tip_[0-7]>$/, '文案回到轮换池');
    assert.ok(t.timers.intervals.length === 2 && t.timers.cleared.indexOf(t.timers.intervals[1]) < 0, '恢复轮换且新表未被清');
    /* 行已 purge → no-op，不抛 */
    t.api.purgeThinking(t.sess);
    t.api.setWaitTipPolling(t.sess, true);
    t.api.setWaitTipPolling(t.sess, false);
    assert.strictEqual(t.sess.thinkingEl, null);
});
test('★ D2b 非等待态 off 是 no-op；bg_polling 先于首帧到达时 off 恢复轮换定时器', () => {
    const t = buildWaitSandbox();
    t.api.showThinking(t.sess);
    const before = t.timers.intervals.length;
    t.api.setWaitTipPolling(t.sess, false);                 // 从未 on：no-op
    assert.equal(t.timers.intervals.length, before, 'no-op 不得另起表');
    t.sess.isStreaming = false;
    t.api.setWaitTipPolling(t.sess, true);                  // 未 removeThinking 就进入等待
    assert.equal(t.sess.thinkingTimerId, null);
    t.api.setWaitTipPolling(t.sess, false);                 // 既非 wait-done 也非流式 → 恢复轮换
    assert.ok(t.sess.thinkingTimerId, '应恢复轮换定时器');
    assert.ok(!t.sess.thinkingEl.classList.contains('wait-done'));
});

test('★ D3 appendAgentBadge：后台 agent_start 卡片写 data-bg-key=invocationId 并交给面板', () => {
    const fn = extractFn(msgJs, 'appendAgentBadge');
    assert.match(fn, /setAttribute\('data-bg-key', invocationId\)/);
    assert.match(fn, /GourdBgTasks\.bindCard\(sess, invocationId, card\)/);
    /* 【codereview 2026-12-02】内核把 background 写在帧顶层，判据必须两处都读（只读 args 的
       旧形状正是真实后台子代理永远建不出行的真因）。 */
    assert.match(fn, /if \(invocationId && \(chunk\.background === true \|\| \(chunk\.args && chunk\.args\.background === true\)\)\)/, '仅后台帧写 key（顶层/args 两处都读）');
});

/* ── E. i18n / 引入 / 面板行为 ── */
test('★ E 12 份语言包含全部新键，非空且含占位', () => {
    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 12);
    for (const f of files) {
        const j = JSON.parse(read(path.join(dir, f)));
        for (const k of NEW_KEYS) {
            const v = j.chat && j.chat[k];
            assert.ok(typeof v === 'string' && v.trim(), f + ' 缺 chat.' + k);
        }
        assert.match(j.chat.bg_task_running_count, /\{n\}/, f + ' running_count 须含 {n}');
        assert.match(j.chat.bg_task_elapsed_running, /\{dur\}/, f + ' elapsed_running 须含 {dur}');
        assert.ok(!/\{/.test(j.chat.bg_task_elapsed_done), f + ' elapsed_done 不带占位');
    }
    const zh = JSON.parse(read(path.join(dir, 'zh-CN.json'))).chat;
    assert.equal(zh.bg_task_bash, '后台命令');
    assert.equal(zh.bg_task_running_count, '{n} 个后台任务运行中');
    assert.equal(zh.bg_task_all_done, '后台任务已完成');
    assert.equal(zh.bg_task_elapsed_running, '已运行 {dur}');
    assert.equal(zh.bg_task_elapsed_done, '已完成');
    assert.equal(zh.bg_task_killed, '已终止');
    assert.equal(zh.bg_task_not_found, '任务已结束');
    assert.equal(zh.bg_task_kill_failed, '终止后台任务失败');
    assert.equal(zh.wait_tip_polling, '正在读取任务输出');
    assert.equal(zh.bg_task_close, '收起');
});

test('★ E2 index.html 引入 bg-tasks.css；bootstrap 引入 app-bg-tasks.js 且在 app-streaming.js 之后', () => {
    assert.match(indexHtml, /<link rel="stylesheet" href="\/css\/bg-tasks\.css"\/>/);
    assert.match(bootstrap, /'\/js\/app-bg-tasks\.js'/);
    assert.ok(bootstrap.indexOf("'/js/app-bg-tasks.js'") > bootstrap.indexOf("'/js/app-streaming.js'"), '须在 app-streaming 之后');
    const css = read(path.join(UI, 'css', 'bg-tasks.css'));
    for (const sel of ['.bg-task-panel', '.bg-task-head', '.bg-task-row', '.bg-task-kill', '.bg-task-close', '.bg-task-spinner']) {
        assert.ok(css.includes(sel), 'bg-tasks.css 缺 ' + sel);
    }
    const appCss = read(path.join(UI, 'css', 'app.css'));
    assert.match(appCss, /\.thinking-wait-row\.wait-polling\s*\{\s*display:\s*flex/, 'wait-polling 显示优先级高于 wait-done');
    assert.match(appCss, /\.thinking-wait-row\.wait-polling \.thinking-dots\s*\{\s*display:\s*none/, '等待期间隐藏轮换圆点');
});

/* ── 面板模块 vm 真跑：假 document（记录监听）验建行 / 回放早退 / 收口 / kill 载荷 / 语言切换 ── */
function buildBgSandbox(killStatus, timers) {
    const posts = [];
    function mkEl(tag) {
        const el = {
            tag, children: [], parentNode: null, _cls: new Set(), style: {}, attrs: {}, _text: '', _html: '',
            listeners: {},
            classList: {
                contains: c => el._cls.has(c), add: c => el._cls.add(c), remove: c => el._cls.delete(c),
                toggle: (c, on) => { if (on) el._cls.add(c); else el._cls.delete(c); }
            },
            get className() { return [...el._cls].join(' '); },
            set className(v) { el._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
            appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
            insertBefore(c, ref) {
                c.parentNode = el;
                const i = ref ? el.children.indexOf(ref) : -1;
                if (i >= 0) el.children.splice(i, 0, c); else el.children.push(c);
                return c;
            },
            removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); c.parentNode = null; },
            setAttribute(k, v) { el.attrs[k] = String(v); },
            getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
            addEventListener(ev, fn) { el.listeners[ev] = fn; },
            click() { if (el.listeners.click) el.listeners.click({ preventDefault() {}, stopPropagation() {} }); },
            querySelector(sel) {
                const cls = sel.replace(/^\./, '');
                const search = n => { for (const c of n.children) { if (c._cls.has(cls)) return c; const d = search(c); if (d) return d; } return null; };
                return search(el);
            },
            get textContent() { return el._text; },
            set textContent(v) { el._text = String(v); }
        };
        /* innerHTML 惰性解析：只认面板用到的两组 class，按需生成子节点 */
        Object.defineProperty(el, 'innerHTML', {
            get: () => el._html,
            set: (v) => {
                el._html = v; el.children = [];
                const want = [];
                if (/bg-task-head-text/.test(v)) want.push('bg-task-head', 'bg-task-head-icon', 'bg-task-head-text', 'bg-task-head-count', 'bg-task-close', 'bg-task-list');
                if (/bg-task-row-title/.test(v)) want.push('bg-task-row-icon', 'bg-task-row-main', 'bg-task-row-title', 'bg-task-row-desc', 'bg-task-row-elapsed', 'bg-task-kill');
                for (const cls of want) { const c = mkEl('span'); c._cls.add(cls); c.parentNode = el; el.children.push(c); }
            }
        });
        return el;
    }
    const doc = { _listeners: {}, createElement: mkEl, addEventListener(ev, fn) { doc._listeners[ev] = fn; } };
    const bubble = mkEl('div'); bubble._cls.add('msg-bubble');
    const md = mkEl('div'); md._cls.add('md-content');
    const footer = mkEl('div'); footer._cls.add('msg-meta-row');
    bubble.appendChild(md); bubble.appendChild(footer);
    const sess = { sessionId: 's1', currentBubbleEl: md, isStreaming: true };
    const sandbox = {
        document: doc, console, Math, Date, Object, Array, String, JSON,
        setInterval: () => 1, clearInterval: () => {}, setTimeout: (timers && timers.setTimeout) || (() => 1),
        GourdI18n: { t: (k, p) => 'T<' + k + (p ? ':' + JSON.stringify(p) : '') + '>' },
        resolveToolPresentation: (n) => ({ bareToolName: n }),
        isDetachedRenderTarget: () => false,
        ensureAssistantBubble: () => md,
        $: Object.assign(() => ({}), {
            post: (url, payload) => {
                const jq = {
                    _done: null, _fail: null,
                    done(f) { this._done = f; return this; },
                    fail(f) { this._fail = f; return this; },
                    always(f) { f(); return this; },
                    /* 测试侧手动触发应答，模拟「HTTP 未返回前帧先到」的真实时序 */
                    respond() { if (this._done) this._done({ code: 200, data: { status: killStatus } }); },
                    reject() { if (this._fail) this._fail(); }
                };
                posts.push({ url, payload, jq });
                return jq;
            }
        })
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(bgJs, sandbox);
    return { sandbox, sess, bubble, posts, doc, toasts: [] };
}

test('★ E3 GourdBgTasks.onFrame：bg_running / agent_start(bg) 建行、回放态不建、bash 行只认 bg_done、action_end 不收口', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', toolName: 'bash', text: 'npm test', actionId: 'a1', args: { bgKey: 'bg-1', command: 'npm test', status: 'running' } });
    const st = api._sessions.s1;
    assert.ok(st, '会话 store 已建');
    assert.equal(st.tasks.length, 1);
    assert.equal(st.tasks[0].key, 'bg-1');
    assert.equal(st.tasks[0].kind, 'bash');
    assert.equal(st.tasks[0].titleKey, 'chat.bg_task_bash');
    assert.equal(st.tasks[0].desc, 'npm test');
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', text: '扫目录', args: { background: true, invocationId: 'inv-9' } });
    assert.equal(st.tasks.length, 2);
    assert.equal(st.tasks[1].key, 'inv-9');
    assert.equal(st.tasks[1].kind, 'agent');
    assert.equal(st.tasks[1].title, 'explore');
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'x', args: { background: false, invocationId: 'fg' } });
    assert.equal(st.tasks.length, 2, '非后台 agent_start 不建');
    /* 面板落在气泡内、页脚之前；头部计数 = running 数 */
    const panel = t.bubble.children.find(c => c._cls.has('bg-task-panel'));
    assert.ok(panel, '面板已建');
    assert.ok(t.bubble.children.indexOf(panel) < t.bubble.children.indexOf(footerOf(t.bubble)), '面板在页脚之前');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_running_count:{"n":2}>');
    assert.equal(panel.querySelector('.bg-task-head-count').textContent, '2');
    /* bindCard 把卡片挂到任务 */
    api.bindCard(t.sess, 'inv-9', { tag: 'agent-card' });
    assert.equal(st.tasks[1].card.tag, 'agent-card');
    /* agent_end：failed */
    api.onFrame(t.sess, { type: 'agent_end', args: { background: true, invocationId: 'inv-9', success: false } });
    assert.equal(st.tasks[1].status, 'failed');
    /* 【P1-1 回归】真实时序：bg_running 之后 bash 工具立刻返回 → action_end(bash, 同 actionId)。
       这不是命令跑完——行必须仍是 running。 */
    api.onFrame(t.sess, { type: 'action_end', toolName: 'bash', actionId: 'a1', args: { run_in_background: true } });
    assert.equal(st.tasks[0].status, 'running', 'action_end(bash) 不得收口后台行');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_running_count:{"n":1}>', '头部计数仍含该 bash 行');
    /* onDone（主轮 done）：【2026-12-03 codereview 纠偏 · 用户拍板】running 行【不动】，头部切
       「后台任务仍在运行」，计时器继续走。内核 bg_gate 允许「如实交代后结束」/ 挂起 done 不杀
       任务，done 时命令完全可能还在跑——上一版把它标 ✓ 已完成，迟到的 bg_done(exit≠0) 被
       settleTerminal 忽略，失败被谎报成完成（探针实证）。 */
    api.onDone(t.sess);
    assert.equal(st.tasks[0].status, 'running', 'done 帧不得把 running 行置终态（真在跑的任务不能谎报完成）');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_still_running:{"n":1}>', 'done 后头部切「仍在运行」，与运行态区分');
    assert.ok(!panel._cls.has('bg-all-done'), '仍有 running → 不挂 bg-all-done（classifyChildren 据此不折叠）');
    assert.ok(st.tick, '仍有 running → 走表不停');
    /* 真实结束帧（可在 done 之后才到）：exitCode=0 → done，头部「已完成」 */
    api.onFrame(t.sess, { type: 'bg_done', toolName: 'bash', args: { bgKey: 'bg-1', exitCode: 0 } });
    assert.equal(st.tasks[0].status, 'done');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>');
    assert.ok(panel._cls.has('bg-all-done'), '全终态 → 挂 bg-all-done（允许随整轮折叠）');
    /* bg_done exitCode≠0 → failed（done 之后到也能如实标失败） */
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a2', args: { bgKey: 'bg-2', command: 'false', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-2', exitCode: 1 } });
    assert.equal(st.tasks[2].status, 'failed');
    /* bgKey 未知（旧内核 / 串会话）：忽略，不建行 */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-nope', exitCode: 0 } });
    assert.equal(st.tasks.length, 3, '未知 bgKey 的 bg_done 不得建行');
    /* 回放态不建 */
    api.onFrame({ sessionId: 's1', _replaying: true }, { type: 'bg_running', args: { bgKey: 'bg-2' } });
    assert.equal(st.tasks.length, 3, '回放不得建行');
    /* 语言切换重绘不抛 */
    t.doc._listeners['i18n:localeChanged']();
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>');
    /* × 只收起：挂 bg-panel-closed 类（不用 inline style——展开态 app.css 的
       display:block!important 会压过 inline），任务不动 */
    panel.querySelector('.bg-task-close').click();
    assert.ok(panel._cls.has('bg-panel-closed'), '× 挂 bg-panel-closed 类');
    assert.equal(st.closed, true);
    assert.equal(st.tasks.length, 3);
    /* 【P3】无 bgKey 的旧内核兜底 key 用计数器：同毫秒两条不撞 */
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { command: 'x', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { command: 'y', status: 'running' } });
    assert.equal(st.tasks.length, 5, '无 bgKey 时两条后台命令必须各建一行');
});
function footerOf(bubble) { return bubble.children.find(c => c._cls.has('msg-meta-row')); }

/* 【2026-12-01 codereview P1 回归】提示行「恒在本轮气泡底部」（app-message.js 同日口径）之后，
   ensurePanel 旧逻辑「紧随提示行之后」会把提示行挤离底部，且后续工具卡以提示行为锚时落到
   面板上方。锁定新口径：面板插在提示行之前；无提示行时插在页脚之前。 */
test('★ E5 面板 + 提示行 + 后续卡 顺序锁：面板在提示行之前，提示行仍是气泡底部（页脚前最后一项）', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    const waitRow = t.doc.createElement('div'); waitRow._cls.add('thinking-wait-row');
    t.bubble.insertBefore(waitRow, footerOf(t.bubble));          // 发出即建：md > [提示行] > footer
    t.sess.thinkingEl = waitRow;
    api.onFrame(t.sess, { type: 'bg_running', toolName: 'bash', text: 'npm test', actionId: 'a1', args: { bgKey: 'bg-1', command: 'npm test', status: 'running' } });
    const panel = t.bubble.children.find(c => c._cls.has('bg-task-panel'));
    const order = t.bubble.children.map(c => [...c._cls][0]);
    assert.ok(panel, '面板已建');
    assert.ok(t.bubble.children.indexOf(panel) < t.bubble.children.indexOf(waitRow), '面板必须在提示行之前，不得挤到它下方');
    assert.strictEqual(t.bubble.children[t.bubble.children.length - 2], waitRow, '提示行仍是页脚前最后一项');
    assert.strictEqual(t.bubble.children[t.bubble.children.length - 1], footerOf(t.bubble), '页脚仍收尾');
    assert.deepStrictEqual(order, ['md-content', 'bg-task-panel', 'thinking-wait-row', 'msg-meta-row']);
    /* 模拟 insertBeforeActions（以提示行为锚）：后续工具卡落在面板之后、提示行之前 */
    const toolCard = t.doc.createElement('div'); toolCard._cls.add('tool-card');
    t.bubble.insertBefore(toolCard, waitRow);
    assert.deepStrictEqual(t.bubble.children.map(c => [...c._cls][0]),
        ['md-content', 'bg-task-panel', 'tool-card', 'thinking-wait-row', 'msg-meta-row'], '卡片落在面板之后、提示行仍在底部');
    /* 二次 render 复用同一面板，不重复建、不挪位 */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: 0 } });
    assert.strictEqual(t.bubble.children.filter(c => c._cls.has('bg-task-panel')).length, 1, '气泡内最多一块面板');
    assert.ok(t.bubble.children.indexOf(panel) < t.bubble.children.indexOf(waitRow), '复用后位置不变');
    /* 无提示行（已 purge / 老会话）：退回页脚之前 */
    const t2 = buildBgSandbox('killed');
    t2.sandbox.GourdBgTasks.onFrame(t2.sess, { type: 'bg_running', args: { bgKey: 'bg-9', status: 'running' } });
    const p2 = t2.bubble.children.find(c => c._cls.has('bg-task-panel'));
    assert.ok(t2.bubble.children.indexOf(p2) < t2.bubble.children.indexOf(footerOf(t2.bubble)), '无提示行时面板仍在页脚之前');
    /* 提示行挂在别的气泡（跨 run 残留引用）：不得当锚，仍落页脚之前 */
    const t3 = buildBgSandbox('killed');
    const stray = t3.doc.createElement('div'); stray._cls.add('thinking-wait-row');
    const otherBubble = t3.doc.createElement('div'); otherBubble.appendChild(stray);
    t3.sess.thinkingEl = stray;
    t3.sandbox.GourdBgTasks.onFrame(t3.sess, { type: 'bg_running', args: { bgKey: 'bg-8', status: 'running' } });
    const p3 = t3.bubble.children.find(c => c._cls.has('bg-task-panel'));
    assert.strictEqual(otherBubble.children.length, 1, '不得插进别的气泡');
    assert.ok(t3.bubble.children.indexOf(p3) < t3.bubble.children.indexOf(footerOf(t3.bubble)), '跨气泡残留引用不当锚，落页脚之前');
});

/* 【2026-12-02 用户拍板】🗑 = 真终止 + 行保留「已终止」。点击即进入 killing（行仍 running、
   文案「终止中…」、🗑 禁用防连点）；HTTP 回 killed → 定格 killed；内核 cancel 后的收口帧
   （bg_done(exitCode=-1) / agent_end(success:false)）先于 HTTP 到达时同样定格 killed（内核
   cancel 的事实就是「被终止」不是「失败」）；HTTP 失败 → 回滚 running 且 🗑 复位；not_found → done。 */
test('★ E4 🗑 点击 = POST /web/chat/bg/kill（sessionId + taskKey）；killing → killed 定格；帧先到也定格；失败回滚复位；not_found → done', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const st = api._sessions.s1;
    const row = st.tasks[0].el;
    assert.ok(row, '行 DOM 已建');
    assert.equal(row.querySelector('.bg-task-kill').style.display, '', 'running 行显示终止按钮');
    row.querySelector('.bg-task-kill').click();
    assert.equal(t.posts.length, 1);
    assert.equal(t.posts[0].url, '/web/chat/bg/kill');
    /* 载荷对象产自 vm 上下文（原型不同源），按字段比较 */
    assert.equal(Object.keys(t.posts[0].payload).sort().join(','), 'sessionId,taskKey');
    assert.equal(t.posts[0].payload.sessionId, 's1');
    assert.equal(t.posts[0].payload.taskKey, 'bg-1');
    /* 点击即「终止中」：行仍 running（计数不跳变），文案切换，🗑 禁用防连点 */
    assert.equal(st.tasks[0].status, 'running', 'HTTP 未回前保持 running');
    assert.equal(st.tasks[0].killing, true);
    assert.equal(row.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_killing>');
    assert.equal(row.querySelector('.bg-task-kill').disabled, true, 'killing 期间 🗑 禁用');
    /* 连点：killing 中再次点击不发第二个请求 */
    row.querySelector('.bg-task-kill').click();
    assert.equal(t.posts.length, 1, 'killing 期间不得重复 POST');
    /* 【时序 A】HTTP 先回 killed → 定格 killed；随后的 bg_done(exitCode=-1) 不改写 */
    t.posts[0].jq.respond();
    assert.equal(st.tasks[0].status, 'killed');
    assert.equal(st.tasks[0].killing, false);
    assert.equal(row.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_killed>');
    assert.equal(row.querySelector('.bg-task-kill').style.display, 'none', '终态行隐藏 🗑');
    assert.ok(row.parentNode, '【拍板】终态行保留，不淡出移除');
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: -1 } });
    assert.equal(st.tasks[0].status, 'killed', '被 kill 的行不得被 bg_done 覆盖为 failed');

    /* 【时序 B】子代理被 kill：agent_end(success:false) 先于 HTTP 到达 → 定格 killed 而非 failed */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', args: { background: true, invocationId: 'inv-9', bgKey: 'task-9' } });
    assert.equal(st.tasks[1].killKey, 'task-9', '子代理 killKey 优先 args.bgKey');
    st.tasks[1].el.querySelector('.bg-task-kill').click();
    assert.equal(t.posts[1].payload.taskKey, 'task-9');
    assert.equal(st.tasks[1].killing, true);
    api.onFrame(t.sess, { type: 'agent_end', args: { background: true, invocationId: 'inv-9', success: false } });
    assert.equal(st.tasks[1].status, 'killed', 'killing 中的行收到 agent_end(success:false) 定格为 killed');
    assert.equal(st.tasks[1].killing, false);
    t.posts[1].jq.respond();
    assert.equal(st.tasks[1].status, 'killed', 'HTTP 迟到不覆盖');

    /* HTTP 失败 → 回滚 running（killing=false），🗑 重新可点 */
    const f = buildBgSandbox('killed');
    f.sandbox.GourdBgTasks.onFrame(f.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const fst = f.sandbox.GourdBgTasks._sessions.s1;
    fst.tasks[0].el.querySelector('.bg-task-kill').click();
    assert.equal(fst.tasks[0].killing, true);
    f.posts[0].jq.reject();
    assert.equal(fst.tasks[0].status, 'running', '网络失败必须回滚为 running');
    assert.equal(fst.tasks[0].killing, false);
    assert.equal(fst.tasks[0].el.querySelector('.bg-task-kill').style.display, '', '回滚后 🗑 重新可点');
    assert.equal(fst.tasks[0].el.querySelector('.bg-task-kill').disabled, false, '回滚后 🗑 解禁');
    assert.match(fst.tasks[0].el.querySelector('.bg-task-row-elapsed').textContent, /elapsed_running/, '回滚后文案回到已运行');

    const n = buildBgSandbox('not_found');
    n.sandbox.GourdBgTasks.onFrame(n.sess, { type: 'agent_start', toolName: 'explore', args: { background: true, invocationId: 'inv-9' } });
    const nst = n.sandbox.GourdBgTasks._sessions.s1;
    nst.tasks[0].el.querySelector('.bg-task-kill').click();
    assert.equal(n.posts[0].payload.taskKey, 'inv-9', '旧内核不回 bgKey 时退回 invocationId，不前端拼 token');
    assert.equal(nst.tasks[0].killing, true, 'HTTP 未返回前先 killing');
    n.posts[0].jq.respond();
    assert.equal(nst.tasks[0].status, 'done', 'not_found → 行置 done');
    assert.equal(nst.tasks[0].killing, false);
});

/* 【2026-12-02 真因】内核 Frame::agent_end 把 background:true 写在【帧顶层】（chunk.background），
   args 里没有。旧实现只读 args.background → 后台子代理永远收不了口：行永远 running、🗑 永远在、
   头部计数永不归零。锁定：顶层 / args 两处任一为真即后台帧。 */
test('★ E6 agent_end 的 background 在帧顶层（内核真实写法）：行收口 done / failed；killed 不被覆盖；非后台 end 不建行', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    /* 内核真实帧形状：args 无 background，顶层 background:true */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', text: '扫目录', args: { background: true, invocationId: 'inv-top', bgKey: 'task-top' } });
    const st = api._sessions.s1;
    assert.equal(st.tasks[0].status, 'running');
    api.onFrame(t.sess, { type: 'agent_end', toolName: 'explore', background: true, args: { agentName: 'explore', description: '扫目录', success: true, resultSummary: 'ok', invocationId: 'inv-top' } });
    assert.equal(st.tasks[0].status, 'done', '顶层 background:true 的 agent_end 必须收口为 done');
    assert.equal(st.tasks[0].el.querySelector('.bg-task-kill').style.display, 'none');
    assert.equal(st.panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>', '头部计数归零');
    /* success:false → failed（非 killing） */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', args: { background: true, invocationId: 'inv-fail', bgKey: 'task-fail' } });
    api.onFrame(t.sess, { type: 'agent_end', background: true, args: { success: false, invocationId: 'inv-fail' } });
    assert.equal(st.tasks[1].status, 'failed');
    assert.equal(st.tasks[1].el.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_failed>', '失败行文案「失败」而非「已完成」');
    /* 已 killed 的行不被顶层 end 覆盖 */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', args: { background: true, invocationId: 'inv-k', bgKey: 'task-k' } });
    st.tasks[2].el.querySelector('.bg-task-kill').click();
    api.onFrame(t.sess, { type: 'agent_end', background: true, args: { success: false, invocationId: 'inv-k' } });
    assert.equal(st.tasks[2].status, 'killed');
    /* 两处都没有 background 的 end：非后台，不建行不动表 */
    const before = st.tasks.length;
    api.onFrame(t.sess, { type: 'agent_end', args: { success: true, invocationId: 'inv-fg' } });
    assert.equal(st.tasks.length, before, '非后台 agent_end 不得建行');
});

/* 【2026-12-03 codereview 纠偏 · 用户拍板】终态行保留不淡出；onDone（本轮收口）【不动】running 行，
   只把头部切「仍在运行」；killing 中的行保持「终止中」等 bg_done/HTTP 收口（done 不替用户判死活）；
   零可见行 → 整块移除面板。上一版「done 即收口」把真在跑的命令标 ✓ 已完成（内核 bg_gate 允许
   「如实交代后结束」/ 挂起 done 不杀任务），且吞掉迟到的 bg_done(exit≠0) —— 探针实证后废弃。 */
test('★ E7 终态行不淡出（无 setTimeout 淡出调度）；onDone：running 行保持 running + 头部「仍在运行」、killing 不变、零行整块移除', () => {
    const timeouts = [];
    const t = buildBgSandbox('killed', { setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; } });
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const st = api._sessions.s1;
    const panel = st.panel;
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: 0 } });
    assert.ok(st.tasks[0].el.parentNode, 'done 行保留在列表里');
    assert.ok(!timeouts.some(x => x.ms === 3000 || x.ms === 400), '不得再调度 3s 淡出 / 400ms 移除');
    assert.equal(st.panel, panel, '仍有行 → 面板保留');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>');
    assert.ok(panel._cls.has('bg-all-done'));
    /* 再来一条 running + 一条 killing 中的行，然后 done 帧（主轮结束）：二者都【不】被 done 收口 */
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a2', args: { bgKey: 'bg-2', command: 'y', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { bgKey: 'bg-3', command: 'z', status: 'running' } });
    st.tasks[2].el.querySelector('.bg-task-kill').click();           // killing（HTTP 未回）
    assert.ok(panel.querySelector('.bg-task-head-text').textContent.indexOf('running_count') >= 0, 'done 前仍是运行中');
    api.onDone(t.sess);
    assert.equal(st.turnDone, true, 'done 帧记 turnDone');
    assert.equal(st.tasks[1].status, 'running', 'done 帧不得把 running 行置终态（真在跑的任务不能谎报完成）');
    assert.equal(st.tasks[2].status, 'running', 'killing 中的行保持 running（等 bg_done / HTTP 收口）');
    assert.equal(st.tasks[2].killing, true, 'killing 标记不被 done 清掉');
    assert.ok(panel.parentNode, '有行 → 面板保留');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_still_running:{"n":2}>', 'done 后头部「仍在运行」+ 计数（与运行态 running_count 区分）');
    assert.ok(!panel._cls.has('bg-all-done'), '仍有 running → 不挂 bg-all-done（classifyChildren 据此常驻不折叠）');
    assert.ok(st.tick, '仍有 running → 走表继续');
    assert.equal(st.tasks[1].el.className.indexOf('bg-running') >= 0, true, '行仍是 running 形态（🗑 可点）');
    /* 真实收口帧到达：running → done；killing 中的 → killed（settleTerminal 口径不变） */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-2', exitCode: 0 } });
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-3', exitCode: null } });
    assert.equal(st.tasks[1].status, 'done');
    assert.equal(st.tasks[2].status, 'killed', 'killing 中的行收到收口帧 → killed（用户已点终止）');
    assert.equal(st.tasks[2].killing, false);
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>', '全终态 → 头部「已完成」');
    assert.ok(panel._cls.has('bg-all-done'));
    assert.equal(st.tick, null, '无 running 行时走表必须停');
    assert.equal(st.tasks[1].el.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_elapsed_done>', '行文案「已完成」');
    assert.equal(st.tasks[2].el.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_killed>', 'killed 行文案「已终止」');
    /* 零可见行（任务表为空但面板残留）→ 整块移除 */
    st.tasks.forEach(tk => { if (tk.el && tk.el.parentNode) tk.el.parentNode.removeChild(tk.el); tk.el = null; });
    st.tasks = [];
    api.onDone(t.sess);
    assert.equal(panel.parentNode, null, '零行面板不得留在历史气泡里');
    assert.equal(st.panel, null);
});

/* 【2026-12-03 codereview · P2-1 回归】done 把全终态面板折进过程区（data-turn-process → display:none）
   之后，内核 post_run_tx 保活又推来后台子代理帧（或挂起恢复段带同一 runId 的新任务）：行进了
   隐藏面板 = 「还在跑却被藏起来」，用户失去终止入口。render 在有 running 行且面板带折叠标记时
   必须经 GourdTurnCompact.refreshInteractiveBoundary 重算（classifyChildren 按 :not(.bg-all-done)
   归 keep → 标记被清）。无折叠标记 / 无 API 时零调用。 */
test('★ E7b 折叠联动：面板被整轮折叠后又来 running 建行帧 → 调 refreshInteractiveBoundary 放出来', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    const calls = [];
    t.sandbox.GourdTurnCompact = { refreshInteractiveBoundary(node, opts) { calls.push({ node, opts }); } };
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const st = api._sessions.s1;
    assert.equal(calls.length, 0, '面板未带折叠标记 → 不调重算（未折过的气泡不得凭空长出摘要）');
    api.onDone(t.sess);
    assert.equal(calls.length, 0, 'running 行但未折叠 → 不调');
    /* 模拟 finishStream 的 compactBubble(ended:true)：全终态时才会折；此处直接给面板打标记模拟
       「上一条全终态面板被折后，post-run 帧又建行」——先全终态 + 打标，再来新 running 行 */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: 0 } });
    st.panel.setAttribute('data-turn-process', 'other');
    assert.equal(calls.length, 0, '全终态面板渲染不调重算');
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', text: '扫目录', args: { background: true, invocationId: 'inv-9', bgKey: 'task-9' } });
    assert.equal(calls.length, 1, '隐藏面板里进了 running 行 → 必须重算折叠');
    assert.equal(calls[0].node, st.panel, '重算入口是面板节点');
    assert.equal(calls[0].opts && calls[0].opts.ended, true, '按 ended 口径重算');
    /* 重算异常不得影响主链路 */
    t.sandbox.GourdTurnCompact = { refreshInteractiveBoundary() { throw new Error('boom'); } };
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a2', args: { bgKey: 'bg-2', command: 'y', status: 'running' } });
    assert.equal(st.tasks.length, 3, '重算抛错不阻断建行');
    /* 无 API（模块缺失）→ 静默 */
    delete t.sandbox.GourdTurnCompact;
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { bgKey: 'bg-3', command: 'z', status: 'running' } });
    assert.equal(st.tasks.length, 4);
});

/* 【2026-12-03 codereview · P2-2 回归】× 收起从 inline display:none 改为 .bg-panel-closed 类：
   展开态 app.css `.turn-compact-open > [data-turn-process]{display:block!important}` 会压过
   inline（!important 规则 > 非 important 内联），用户点 × 面板收不起。CSS 侧 bg-panel-closed 以
   0,4,0 + !important 反压；JS 侧不得再写 panel.style.display。 */
test('★ E12 × 收起用 .bg-panel-closed 类（非 inline display），CSS 反压规则存在且特异性更高', () => {
    const bgJs = read(path.join(UI, 'js', 'app-bg-tasks.js'));
    assert.ok(!/panel\.style\.display\s*=/.test(bgJs), '面板显隐不得再用 inline style（会被 display:block!important 压过）');
    const css = read(path.join(UI, 'css', 'bg-tasks.css'));
    assert.match(css, /\.msg-bubble > \.bg-task-panel\.bg-panel-closed\[data-bg-panel\]\s*\{\s*display:\s*none !important/, 'bg-panel-closed 反压规则');
    const appCss = read(path.join(UI, 'css', 'app.css'));
    assert.match(appCss, /\.msg-bubble\.turn-compact-open > \[data-turn-process\]\s*\{\s*display:\s*block !important/, '前提：展开态确有 display:block!important（0,3,0）——反压规则必须 0,4,0');
});

/* 【2026-12-03 用户报障 · 第二问】「现在任务卡片也随正文展示，和产物卡片一样了，这个不对吧」：
   面板此前在 app-turn-display.js 的 KEEP_VISIBLE 白名单 → 永远钉在最终正文下方。它是过程证据，
   轮结束必须随整轮 Compact 折叠（展开才见），不在白名单；且 needsSettleAfterCard 的脏检查
   不得再把它当「已收编」跳过（否则迟到面板逃逸折叠）。 */
test('★ E11 后台任务面板按状态归类：不在常驻白名单；全终态归 process、running（:not(.bg-all-done)）归 keep', () => {
    const display = read(path.join(UI, 'js', 'app-turn-display.js'));
    const m = display.match(/var KEEP_VISIBLE_SELECTOR = ([\s\S]*?);/);
    assert.ok(m, 'KEEP_VISIBLE_SELECTOR 缺失');
    assert.ok(!/bg-task-panel/.test(m[1]), '面板不得在常驻白名单（否则永远随正文展示，与产物卡同级）');
    /* 【codereview 纠偏】全终态面板才是过程证据；仍有 running 行的面板（:not(.bg-all-done)）
       必须常驻（内核允许 done 时任务还在跑，折叠 = 失去终止入口）。按【状态】归类，不进白名单。 */
    assert.match(display, /var BG_PANEL_LIVE_SELECTOR = '\.bg-task-panel:not\(\.bg-all-done\)';/, '按状态归类的选择器');
    const cls = extractFn(display.replace(/\/\*[\s\S]*?\*\//g, ''), 'classifyChildren');
    assert.match(cls, /if \(isLiveBgPanel\(el\)\) return true;/, 'isAlwaysVisible：running 面板归 keep');
    assert.match(cls, /classList\.contains\('bg-task-panel'\)\) \{ process\.push\(el\); continue; \}/, '全终态面板显式归 process（否则落未知块兜底常驻）');
    const ns = extractFn(display.replace(/\/\*[\s\S]*?\*\//g, ''), 'needsSettleAfterCard');
    assert.match(ns, /if \(isLiveBgPanel\(n\)\) continue/, '脏检查：running 面板是常驻块，不算「未收编」');
    /* 产物卡仍在白名单（本次只动面板，不误伤变更卡） */
    assert.match(m[1], /\.msg-run-changes-card/);
    assert.match(m[1], /\.fch-host/);
    /* 展开态保住面板自身边框/底色（通用扁平化规则会抹掉） */
    const css = read(path.join(UI, 'css', 'bg-tasks.css'));
    assert.match(css, /\.msg-bubble\.turn-compact-open > \[data-turn-process\]\.bg-task-panel\s*\{[^}]*border:\s*1px solid var\(--border-color\) !important/);
});

/* 行为级（面板进 process 被折叠）在 turn-compact.test.js「★ 后台任务面板随整轮 Compact 折叠」用例中钉死。 */

/* 【2026-12-02】面板按 run 归属：新一轮（currentRunId 变化）的 bg 帧落到本轮气泡的新面板，
   不复用上一轮气泡里的旧面板（旧实现按会话缓存 panel → 新一轮看不到任务）。 */
test('★ E8 runId 变化 → 新建本轮面板；旧面板仍有 running 时留在旧气泡，全部终态时就地收口', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    t.sess.currentRunId = 'run-1';
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const st = api._sessions.s1;
    const p1 = st.panel;
    assert.equal(p1.getAttribute('data-run-id'), 'run-1');
    /* 新一轮：主代理换气泡（模拟新助手气泡），旧面板仍在 DOM */
    const md2 = t.doc.createElement('div'); md2._cls.add('md-content');
    const bubble2 = t.doc.createElement('div'); bubble2._cls.add('msg-bubble');
    const footer2 = t.doc.createElement('div'); footer2._cls.add('msg-meta-row');
    bubble2.appendChild(md2); bubble2.appendChild(footer2);
    t.sess.currentBubbleEl = md2;
    t.sess.currentRunId = 'run-2';
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a2', args: { bgKey: 'bg-2', command: 'y', status: 'running' } });
    const p2 = bubble2.children.find(c => c._cls.has('bg-task-panel'));
    assert.ok(p2, '本轮气泡内新建面板');
    assert.notStrictEqual(p2, p1, '不得复用上一轮面板');
    assert.equal(p2.getAttribute('data-run-id'), 'run-2');
    assert.ok(p1.parentNode, '旧面板仍在旧气泡（其任务表已让位）');
    assert.equal(st.tasks.length, 1, '本轮任务表只含本轮任务');
    assert.equal(st.tasks[0].key, 'bg-2');
    assert.equal(p2.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_running_count:{"n":1}>', '计数不含上一轮任务');
    /* 上一轮面板全部终态 → 保留在上一轮气泡（终态行保留供回看，面板随气泡归属），本轮另建新面板 */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-2', exitCode: 0 } });
    const md3 = t.doc.createElement('div'); md3._cls.add('md-content');
    const bubble3 = t.doc.createElement('div'); bubble3._cls.add('msg-bubble');
    const footer3 = t.doc.createElement('div'); footer3._cls.add('msg-meta-row');
    bubble3.appendChild(md3); bubble3.appendChild(footer3);
    t.sess.currentBubbleEl = md3;
    t.sess.currentRunId = 'run-3';
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { bgKey: 'bg-3', command: 'z', status: 'running' } });
    assert.strictEqual(p2.parentNode, bubble2, '上一轮面板留在上一轮气泡（终态行保留）');
    assert.equal(p2.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>');
    assert.ok(bubble3.children.some(c => c._cls.has('bg-task-panel')), '本轮气泡新建面板');
    assert.equal(st.tasks.length, 1, '本轮任务表只含本轮任务');
    assert.equal(st.tasks[0].key, 'bg-3');
});

/* 【codereview 2026-12-02 · 真因】内核 Frame::agent_start_with_key 把 `background:true` 写在【帧顶层】
   （protocol/mod.rs:409 `f.extra("background", true)`，#[serde(flatten)] 提升到顶层），args 里【没有】
   background。上一轮只修了 agent_end 的读取，agent_start 两处仍只读 args.background → 真实后台
   子代理【根本建不出行】（面板里只有 bash 行），E3/E6 之所以绿是因为它们喂的是臆造的
   args.background 形状。锁定：agent_start 顶层 / args 任一为真即后台、建行 + killKey 取 bgKey。 */
test('★ E9 agent_start 的 background 在帧顶层（内核真实写法）：必须建行，killKey 取 args.bgKey', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    /* 内核真实帧形状：顶层 background:true，args 只有 agentName/description/invocationId/bgKey */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', text: '扫目录', background: true, args: { agentName: 'explore', description: '扫目录', invocationId: 'inv-wire', bgKey: 'task-wire' } });
    const st = api._sessions.s1;
    assert.equal(st.tasks.length, 1, '顶层 background:true 的 agent_start 必须建行');
    assert.equal(st.tasks[0].key, 'inv-wire');
    assert.equal(st.tasks[0].kind, 'agent');
    assert.equal(st.tasks[0].killKey, 'task-wire', 'killKey 取 bg_gate 注册键');
    assert.equal(st.tasks[0].title, 'explore');
    assert.equal(st.tasks[0].desc, '扫目录');
    /* 两处都没有 background：前台子代理，不建行 */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'x', args: { invocationId: 'inv-fg' } });
    assert.equal(st.tasks.length, 1, '非后台 agent_start 不建行');
    /* 真实收口帧（顶层）能命中 */
    api.onFrame(t.sess, { type: 'agent_end', toolName: 'explore', background: true, args: { success: true, invocationId: 'inv-wire' } });
    assert.equal(st.tasks[0].status, 'done');
    /* 旧内核兼容：args.background 形状照样建行 */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'y', args: { background: true, invocationId: 'inv-old' } });
    assert.equal(st.tasks.length, 2);
    assert.equal(st.tasks[1].key, 'inv-old');
});

/* 面板归属轮换（rotateStoreForRun）也只认 args.background：顶层形状的 agent_start 是本轮第一条
   建行帧时，必须触发轮换，否则行会被追加进上一轮气泡的旧面板（用户报障「看不到在跑的任务」）。 */
test('★ E10 顶层 background 的 agent_start 作为本轮首帧也触发按 run 轮换面板', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    t.sess.currentRunId = 'run-1';
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const st = api._sessions.s1;
    const p1 = st.panel;
    const md2 = t.doc.createElement('div'); md2._cls.add('md-content');
    const bubble2 = t.doc.createElement('div'); bubble2._cls.add('msg-bubble');
    const footer2 = t.doc.createElement('div'); footer2._cls.add('msg-meta-row');
    bubble2.appendChild(md2); bubble2.appendChild(footer2);
    t.sess.currentBubbleEl = md2;
    t.sess.currentRunId = 'run-2';
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', background: true, args: { invocationId: 'inv-r2', bgKey: 'task-r2' } });
    assert.equal(st.panelRunId, 'run-2', '面板归属已轮换到本轮');
    assert.notStrictEqual(st.panel, p1, '不得复用上一轮面板');
    assert.ok(bubble2.children.includes(st.panel), '新面板落在本轮气泡');
    assert.equal(st.tasks.length, 1, '本轮表只含本轮任务');
    assert.equal(st.tasks[0].key, 'inv-r2');
});
