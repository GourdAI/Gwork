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

test('★ C2 finishStream：调 onDone（不扫尾后台行）、解除 polling 态、空行清扫认 .bg-task-panel', () => {
    const fn = extractFn(stream, 'finishStream');
    assert.match(fn, /GourdBgTasks\.onDone\(sess\)/, 'done 帧通知面板');
    assert.ok(!/bg-task-row|\.bg-running/.test(fn), 'finishStream 不得直接把后台行置 done（done 后任务仍可能运行）');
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

test('★ D setWaitTipPolling(on)：摘 .wait-done 重新可见、挂 .wait-polling、文案固定、停轮换', () => {
    const t = buildWaitSandbox();
    t.api.showThinking(t.sess);
    const row = t.sess.thinkingEl;
    const label = row.children.find(c => c.classList.contains('wait-tip-label'));
    const clock = row.children.find(c => c.classList.contains('wait-tip-clock'));
    assert.ok(clock, '时钟节点随行预建');
    t.api.removeThinking(t.sess);                        // 首帧后：.wait-done 隐藏 + 停表
    assert.ok(row.classList.contains('wait-done'));
    t.api.setWaitTipPolling(t.sess, true);
    assert.ok(!row.classList.contains('wait-done'), '等待期间行必须重新可见');
    assert.ok(row.classList.contains('wait-polling'));
    assert.strictEqual(label.textContent, 'T<chat.wait_tip_polling>', '文案固定为「正在读取任务输出」');
    assert.strictEqual(label.getAttribute('data-i18n'), 'chat.wait_tip_polling');
    assert.strictEqual(t.sess.thinkingTimerId, null, '轮换停表');
    assert.ok(t.timers.intervals.every(i => t.timers.cleared.includes(i)), '旧表必须被清');
});

test('★ D2 setWaitTipPolling(off)：流式中复原为 .wait-done 隐藏（保持首帧后不再显示轮换提示）', () => {
    const t = buildWaitSandbox();
    t.api.showThinking(t.sess);
    t.api.removeThinking(t.sess);
    t.api.setWaitTipPolling(t.sess, true);
    t.api.setWaitTipPolling(t.sess, false);
    const row = t.sess.thinkingEl;
    assert.ok(!row.classList.contains('wait-polling'));
    assert.ok(row.classList.contains('wait-done'), 'off 分支必须恢复 wait-done');
    const label = row.children.find(c => c.classList.contains('wait-tip-label'));
    assert.match(label.textContent, /^T<chat\.wait_tip_[0-7]>$/, '文案回到轮换池');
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
    const m = fn.match(/if \(invocationId && chunk\.args && chunk\.args\.background === true\)/);
    assert.ok(m, '仅后台帧写 key');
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
function buildBgSandbox(killStatus) {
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
        setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1,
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
    /* onDone（主轮 done）同样不改后台行 */
    api.onDone(t.sess);
    assert.equal(st.tasks[0].status, 'running', 'done 帧不得把后台行置 done');
    /* bg_done 才是命令真正结束：exitCode=0 → done */
    api.onFrame(t.sess, { type: 'bg_done', toolName: 'bash', args: { bgKey: 'bg-1', exitCode: 0 } });
    assert.equal(st.tasks[0].status, 'done');
    assert.equal(panel.querySelector('.bg-task-head-text').textContent, 'T<chat.bg_task_all_done>');
    assert.ok(panel._cls.has('bg-all-done'));
    /* bg_done exitCode≠0 → failed */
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
    /* × 只收起：display:none，任务不动 */
    panel.querySelector('.bg-task-close').click();
    assert.equal(panel.style.display, 'none');
    assert.equal(st.tasks.length, 3);
    /* 【P3】无 bgKey 的旧内核兜底 key 用计数器：同毫秒两条不撞 */
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { command: 'x', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { command: 'y', status: 'running' } });
    assert.equal(st.tasks.length, 5, '无 bgKey 时两条后台命令必须各建一行');
});
function footerOf(bubble) { return bubble.children.find(c => c._cls.has('msg-meta-row')); }

test('★ E4 🗑 点击 = POST /web/chat/bg/kill（sessionId + taskKey）；本地立即 killed，后续帧不覆盖；not_found → done', () => {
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
    /* 点击即本地定格 killed（不等 HTTP），🗑 立即消失防连点 */
    assert.equal(st.tasks[0].status, 'killed');
    assert.equal(row.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_killed>');
    /* 【P2-3 时序】内核 cancel 后 bg_done(exitCode=-1) 先于 HTTP 应答到达：不得改成 failed */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: -1 } });
    assert.equal(st.tasks[0].status, 'killed', '被 kill 的行不得被 bg_done 覆盖为 failed');
    t.posts[0].jq.respond();
    assert.equal(st.tasks[0].status, 'killed');

    /* 子代理被 kill：agent_end(success:false) 不得把 killed 覆盖成 failed */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', args: { background: true, invocationId: 'inv-9', bgKey: 'task-9' } });
    assert.equal(st.tasks[1].killKey, 'task-9', '子代理 killKey 优先 args.bgKey');
    st.tasks[1].el.querySelector('.bg-task-kill').click();
    assert.equal(t.posts[1].payload.taskKey, 'task-9');
    assert.equal(st.tasks[1].status, 'killed');
    api.onFrame(t.sess, { type: 'agent_end', args: { background: true, invocationId: 'inv-9', success: false } });
    assert.equal(st.tasks[1].status, 'killed', '被 kill 的子代理不得显示为 failed');
    t.posts[1].jq.respond();

    /* HTTP 失败 → 回滚 running，用户可重试 */
    const f = buildBgSandbox('killed');
    f.sandbox.GourdBgTasks.onFrame(f.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const fst = f.sandbox.GourdBgTasks._sessions.s1;
    fst.tasks[0].el.querySelector('.bg-task-kill').click();
    assert.equal(fst.tasks[0].status, 'killed');
    f.posts[0].jq.reject();
    assert.equal(fst.tasks[0].status, 'running', '网络失败必须回滚为 running');
    assert.equal(fst.tasks[0].el.querySelector('.bg-task-kill').style.display, '', '回滚后 🗑 重新可点');

    const n = buildBgSandbox('not_found');
    n.sandbox.GourdBgTasks.onFrame(n.sess, { type: 'agent_start', toolName: 'explore', args: { background: true, invocationId: 'inv-9' } });
    const nst = n.sandbox.GourdBgTasks._sessions.s1;
    nst.tasks[0].el.querySelector('.bg-task-kill').click();
    assert.equal(n.posts[0].payload.taskKey, 'inv-9', '旧内核不回 bgKey 时退回 invocationId，不前端拼 token');
    assert.equal(nst.tasks[0].status, 'killed', 'HTTP 未返回前先本地 killed');
    n.posts[0].jq.respond();
    assert.equal(nst.tasks[0].status, 'done', 'not_found → 行置 done');
});