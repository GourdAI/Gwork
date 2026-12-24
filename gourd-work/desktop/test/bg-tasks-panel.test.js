/**
 * 契约测试：右侧任务监控栏「后台任务」分区 + 轮询等待态。
 *
 * 【2026-12-08 用户拍板 · 形态迁移】原为钉在对话气泡里的面板（「一直在顶部这块展示，后续任务都
 * 往这里面插入」），现整体迁到右栏（技能调用下方、记忆行上方）。气泡内【不再】产生任何
 * 后台任务 DOM —— 下面所有断言据此重写，旧形态的锚点（ensurePanel / 气泡顺序 / × 收起 /
 * bg-all-done 折叠归类）一律钉为「不得复活」。
 *
 * 钉死的契约：
 *  A. app-streaming.js onWebChunk：bg_polling / bg_running / bg_done 与 agent_progress / tps_progress
 *     同级短路——分支内 return，且排在 removeThinking(sess) 与 sess.lastEventAt 刷新之前。
 *  B. 轮询类工具（await_tasks / bash_output）的 action_draft / action_start / action_end 不建卡。
 *  C. agent_start / agent_end 两个 case 把帧喂给 GourdBgTasks.onFrame；【action_end 不再喂】——
 *     bg_running 后紧跟的 action_end(bash) 是「工具调用返回」不是「命令跑完」（codereview P1-1）。
 *  D. app-message.js：setWaitTipPolling 存在；on 分支摘 .wait-done 挂 .wait-polling 并停表；
 *     off 分支恢复 .wait-done（流式期间）；appendAgentBadge 后台帧写 data-bg-key（仅供排查，
 *     【不再】bindCard——右栏分区自己按帧建行）。
 *  E. 12 份语言包含全部键；index.html 引入 bg-tasks.css 与右栏分区骨架；bootstrap 引入
 *     app-bg-tasks.js 且在 app-streaming.js 之后；GourdBgTasks.onFrame 建行 / 回放态不建 /
 *     bash 行【只】由 bg_done 按 bgKey 收口；右栏分区整会话累计 + 「清空已结束」。
 *  F. 气泡内【零】后台任务 DOM：尾部骨架、空行清扫、turn-display 折叠分类器、bg-tasks.css
 *     都不再认 .bg-task-panel。
 *  G. 🗑 终止语义（killing → killed 定格 / 帧先到也定格 / 失败回滚 / not_found → done）不变。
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
const display = read(path.join(UI, 'js', 'app-turn-display.js'));

const CHAT_KEYS = [
    'bg_task_bash', 'bg_task_running_count', 'bg_task_all_done', 'bg_task_elapsed_running',
    'bg_task_elapsed_done', 'bg_task_killed', 'bg_task_not_found', 'bg_task_kill_failed',
    'bg_task_kill', 'bg_task_close', 'bg_task_clear_done', 'wait_tip_polling',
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
    /* bg_polling 只做 setWaitTipPolling；bg_running / bg_done 只喂右栏分区 */
    const poll = fn.slice(fn.indexOf("chunk.type === 'bg_polling'"), fn.indexOf("chunk.type === 'bg_running'"));
    assert.match(poll, /setWaitTipPolling\(sess, !!\(chunk\.args && chunk\.args\.waiting\)\)/);
    const run = fn.slice(fn.indexOf("chunk.type === 'bg_running'"), lastEvent);
    assert.match(run, /GourdBgTasks\.onFrame\(sess, chunk\)/);
    const doneSeg = fn.slice(fn.indexOf("chunk.type === 'bg_done'"), lastEvent);
    assert.match(doneSeg, /GourdBgTasks\.onFrame\(sess, chunk\)/, 'bg_done 必须喂分区');
    assert.ok(!/case 'bg_polling'|case 'bg_running'|case 'bg_done'/.test(fn), 'bg_* 不得出现在 switch 分支');
});

/* ── B / C. 工具卡与分区喂帧（只看 onWebChunk 的 switch 段，避开相位表与注释里的同名文本）── */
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
    assert.ok(!/GourdBgTasks\.onFrame/.test(SWITCH_SRC.slice(c, d)), 'action_end 不得再喂分区：它代表 bash 工具返回而非命令结束');
    assert.ok(!/runningBashByAction/.test(bgJs), '按 actionId 配对 bash 行的函数必须删除');
});

test('★ C2 finishStream：调 onDone（不直接扫尾后台行）、解除 polling 态、空行清扫【不再】认后台面板', () => {
    const fn = extractFn(stream, 'finishStream');
    assert.match(fn, /GourdBgTasks\.onDone\(sess\)/, 'done 帧通知分区');
    assert.ok(!/bg-task-row|\.bg-running/.test(fn), 'finishStream 不得直接把后台行置 done（收口职责在分区模块 onDone）');
    assert.match(fn, /setWaitTipPolling\(sess, false\)/, '收口必须解除「正在读取任务输出」态');
    assert.ok(fn.indexOf('setWaitTipPolling(sess, false)') < fn.indexOf('purgeThinking(sess)'), '解除必须早于整行 purge');
    const sweep = fn.slice(fn.indexOf('var hasRealContent = liveFoldRow.querySelector('), fn.indexOf('if (!hasRealContent)'));
    assert.ok(!/bg-task-panel/.test(sweep), '面板已迁右栏：气泡空行清扫不得再认 .bg-task-panel');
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

test('★ D3 appendAgentBadge：后台 agent_start 卡片写 data-bg-key（仅供排查），【不再】bindCard', () => {
    const fn = extractFn(msgJs, 'appendAgentBadge');
    assert.match(fn, /setAttribute\('data-bg-key', invocationId\)/);
    /* 【2026-12-08 迁右栏】分区自己按帧建行，气泡里没有任何面板要认领卡片 */
    assert.ok(!/GourdBgTasks\.bindCard/.test(fn), 'bindCard 已随面板迁右栏而删除，不得复活');
    assert.ok(!/bindCard/.test(bgJs), '分区模块不得再导出 bindCard');
    /* 【codereview 2026-12-02】内核把 background 写在帧顶层，判据必须两处都读（只读 args 的
       旧形状正是真实后台子代理永远建不出行的真因）。 */
    assert.match(fn, /if \(invocationId && \(chunk\.background === true \|\| \(chunk\.args && chunk\.args\.background === true\)\)\)/, '仅后台帧写 key（顶层/args 两处都读）');
});

/* ── E. i18n / 引入 / 右栏骨架 ── */
test('★ E 12 份语言包含全部键，非空且含占位', () => {
    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 12);
    for (const f of files) {
        const j = JSON.parse(read(path.join(dir, f)));
        for (const k of CHAT_KEYS) {
            const v = j.chat && j.chat[k];
            assert.ok(typeof v === 'string' && v.trim(), f + ' 缺 chat.' + k);
        }
        assert.ok(typeof j.monitor.bg_tasks === 'string' && j.monitor.bg_tasks.trim(), f + ' 缺 monitor.bg_tasks');
        assert.match(j.chat.bg_task_running_count, /\{n\}/, f + ' running_count 须含 {n}');
        assert.match(j.chat.bg_task_elapsed_running, /\{dur\}/, f + ' elapsed_running 须含 {dur}');
        assert.ok(!/\{/.test(j.chat.bg_task_elapsed_done), f + ' elapsed_done 不带占位');
        assert.ok(!/\{/.test(j.chat.bg_task_clear_done), f + ' clear_done 不带占位');
    }
    const zh = JSON.parse(read(path.join(dir, 'zh-CN.json')));
    assert.equal(zh.chat.bg_task_bash, '后台命令');
    assert.equal(zh.chat.bg_task_running_count, '{n} 个后台任务运行中');
    assert.equal(zh.chat.bg_task_all_done, '后台任务已完成');
    assert.equal(zh.chat.bg_task_elapsed_running, '已运行 {dur}');
    assert.equal(zh.chat.bg_task_elapsed_done, '已完成');
    assert.equal(zh.chat.bg_task_killed, '已终止');
    assert.equal(zh.chat.bg_task_not_found, '任务已结束');
    assert.equal(zh.chat.bg_task_kill_failed, '终止后台任务失败');
    assert.equal(zh.chat.wait_tip_polling, '正在读取任务输出');
    assert.equal(zh.chat.bg_task_close, '收起');
    assert.equal(zh.chat.bg_task_clear_done, '清空已结束');
    assert.equal(zh.monitor.bg_tasks, '后台任务');
});

test('★ E2 index.html：引入 bg-tasks.css + 右栏分区骨架（技能调用之后、记忆行之前）；bootstrap 引入 app-bg-tasks.js 且在 app-streaming.js 之后', () => {
    assert.match(indexHtml, /<link rel="stylesheet" href="\/css\/bg-tasks\.css"\/>/);
    assert.match(bootstrap, /'\/js\/app-bg-tasks\.js'/);
    assert.ok(bootstrap.indexOf("'/js/app-bg-tasks.js'") > bootstrap.indexOf("'/js/app-streaming.js'"), '须在 app-streaming 之后');
    /* 分区骨架：与其它 tm-section 同构（折叠由 app-task-monitor 的 initSections 统一接管） */
    const a = indexHtml.indexOf('id="tmSecSkills"');
    const b = indexHtml.indexOf('id="tmSecBgTasks"');
    const c = indexHtml.indexOf('id="tmMemoryRow"');
    assert.ok(a > 0 && b > a && c > b, '分区必须落在「技能调用」之后、「记忆行」之前');
    assert.match(indexHtml, /<section class="tm-section" id="tmSecBgTasks" hidden>/, '默认 hidden（空分区不占位）');
    assert.match(indexHtml, /data-tm-sec="bgtasks"/, '折叠键');
    assert.match(indexHtml, /id="tmBgTasksBody"/, '行宿主');
    assert.match(indexHtml, /id="tmBgTasksCount"/, '运行中计数');
    assert.match(indexHtml, /id="tmBgTasksClear"[^>]*data-i18n="chat\.bg_task_clear_done"[^>]*hidden/, '清空按钮默认隐藏');
    const css = read(path.join(UI, 'css', 'bg-tasks.css'));
    for (const sel of ['.bg-task-row', '.bg-task-kill', '.bg-task-spinner', '.tm-sec-count', '.tm-sec-clear']) {
        assert.ok(css.includes(sel), 'bg-tasks.css 缺 ' + sel);
    }
    const appCss = read(path.join(UI, 'css', 'app.css'));
    assert.match(appCss, /\.thinking-wait-row\.wait-polling\s*\{\s*display:\s*flex/, 'wait-polling 显示优先级高于 wait-done');
    assert.match(appCss, /\.thinking-wait-row\.wait-polling \.thinking-dots\s*\{\s*display:\s*none/, '等待期间隐藏轮换圆点');
});

/* ── 分区模块 vm 真跑：假 document（记录监听）验建行 / 回放早退 / 收口 / kill 载荷 / 语言切换 ── */
function buildBgSandbox(killStatus, timers) {
    const posts = [];
    const registry = Object.create(null);
    function mkEl(tag) {
        const el = {
            tag, children: [], parentNode: null, _cls: new Set(), style: {}, attrs: {}, _text: '', _html: '',
            listeners: {}, hidden: false, id: '',
            classList: {
                contains: c => el._cls.has(c), add: c => el._cls.add(c), remove: c => el._cls.delete(c),
                toggle: (c, on) => { if (on === undefined) { if (el._cls.has(c)) { el._cls.delete(c); return false; } el._cls.add(c); return true; } if (on) el._cls.add(c); else el._cls.delete(c); return !!on; }
            },
            get className() { return [...el._cls].join(' '); },
            set className(v) { el._cls = new Set(String(v).split(/\s+/).filter(Boolean)); },
            appendChild(c) {
                if (c.parentNode) { const i = c.parentNode.children.indexOf(c); if (i >= 0) c.parentNode.children.splice(i, 1); }
                c.parentNode = el; el.children.push(c); return c;
            },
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
        /* innerHTML 惰性解析：只认行用到的 class，按需生成子节点 */
        Object.defineProperty(el, 'innerHTML', {
            get: () => el._html,
            set: (v) => {
                el._html = v; el.children = [];
                const want = [];
                if (/bg-task-row-title/.test(v)) want.push('bg-task-row-icon', 'bg-task-row-main', 'bg-task-row-title', 'bg-task-row-desc', 'bg-task-row-elapsed', 'bg-task-kill');
                for (const cls of want) { const c = mkEl('span'); c._cls.add(cls); c.parentNode = el; el.children.push(c); }
            }
        });
        return el;
    }
    const doc = {
        _listeners: {},
        createElement: mkEl,
        addEventListener(ev, fn) { doc._listeners[ev] = fn; },
        getElementById(id) { return registry[id] || null; }
    };
    /* 右栏分区骨架（与 index.html 同构） */
    const sec = mkEl('section'); sec._cls.add('tm-section'); sec.id = 'tmSecBgTasks'; sec.hidden = true;
    const head = mkEl('button'); head._cls.add('tm-sec-head'); head.setAttribute('data-tm-sec', 'bgtasks');
    const cnt = mkEl('span'); cnt._cls.add('tm-sec-count'); cnt.id = 'tmBgTasksCount';
    const host = mkEl('div'); host._cls.add('tm-sec-body'); host.id = 'tmBgTasksBody';
    const clearBtn = mkEl('button'); clearBtn._cls.add('tm-sec-clear'); clearBtn.id = 'tmBgTasksClear'; clearBtn.hidden = true;
    head.appendChild(cnt); sec.appendChild(head); sec.appendChild(host); sec.appendChild(clearBtn);
    registry.tmSecBgTasks = sec; registry.tmBgTasksBody = host; registry.tmBgTasksCount = cnt; registry.tmBgTasksClear = clearBtn;

    const bubble = mkEl('div'); bubble._cls.add('msg-bubble');
    const md = mkEl('div'); md._cls.add('md-content');
    const footer = mkEl('div'); footer._cls.add('msg-meta-row');
    bubble.appendChild(md); bubble.appendChild(footer);
    const sess = { sessionId: 's1', currentBubbleEl: md, isStreaming: true };
    const sandbox = {
        document: doc, console, Math, Date, Object, Array, String, JSON,
        activeSessionId: 's1',
        setInterval: (timers && timers.setInterval) || (() => 1), clearInterval: (timers && timers.clearInterval) || (() => {}),
        setTimeout: (timers && timers.setTimeout) || (() => 1),
        GourdI18n: { t: (k, p) => 'T<' + k + (p ? ':' + JSON.stringify(p) : '') + '>' },
        isDetachedRenderTarget: () => false,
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
    return { sandbox, sess, bubble, posts, doc, sec, host, cnt, clearBtn, registry, mkEl };
}

test('★ E3 GourdBgTasks.onFrame：bg_running / agent_start(bg) 建行、回放态不建、bash 行只认 bg_done、action_end 不收口；气泡内零后台 DOM', () => {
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
    /* 行落在右栏宿主里；计数 = running 数；空分区不再 hidden */
    assert.equal(t.sec.hidden, false, '有任务 → 分区显示');
    assert.equal(t.host.children.length, 2, '两行挂在右栏宿主');
    assert.equal(t.cnt.textContent, '2', '运行中计数');
    assert.equal(t.clearBtn.hidden, true, '无终态行 → 清空按钮隐藏');
    assert.ok(!t.bubble.children.some(c => c._cls.has('bg-task-panel')), '气泡内不得出现后台面板');
    assert.deepStrictEqual(t.bubble.children.map(c => [...c._cls][0]), ['md-content', 'msg-meta-row'], '气泡只留正文与页脚');
    /* agent_end：failed */
    api.onFrame(t.sess, { type: 'agent_end', args: { background: true, invocationId: 'inv-9', success: false } });
    assert.equal(st.tasks[1].status, 'failed');
    assert.equal(t.clearBtn.hidden, false, '有终态行 → 清空按钮显示');
    /* 【P1-1 回归】真实时序：bg_running 之后 bash 工具立刻返回 → action_end(bash, 同 actionId)。
       这不是命令跑完——行必须仍是 running。 */
    api.onFrame(t.sess, { type: 'action_end', toolName: 'bash', actionId: 'a1', args: { run_in_background: true } });
    assert.equal(st.tasks[0].status, 'running', 'action_end(bash) 不得收口后台行');
    assert.equal(t.cnt.textContent, '1', '计数仍含该 bash 行');
    /* onDone（主轮 done）：【2026-12-03 codereview 纠偏 · 用户拍板】running 行【不动】。
       内核 bg_gate 允许「如实交代后结束」/ 挂起 done 不杀任务，done 时命令完全可能还在跑。 */
    api.onDone(t.sess);
    assert.equal(st.tasks[0].status, 'running', 'done 帧不得把 running 行置终态（真在跑的任务不能谎报完成）');
    assert.equal(t.cnt.textContent, '1', 'done 后计数不变');
    /* 真实结束帧（可在 done 之后才到）：exitCode=0 → done */
    api.onFrame(t.sess, { type: 'bg_done', toolName: 'bash', args: { bgKey: 'bg-1', exitCode: 0 } });
    assert.equal(st.tasks[0].status, 'done');
    assert.equal(t.cnt.textContent, '', '无 running → 计数清空');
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
    assert.equal(t.host.children.length, 3);
    /* 【P3】无 bgKey 的旧内核兜底 key 用计数器：同毫秒两条不撞 */
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { command: 'x', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { command: 'y', status: 'running' } });
    assert.equal(st.tasks.length, 5, '无 bgKey 时两条后台命令必须各建一行');
    assert.ok(!t.bubble.children.some(c => c._cls.has('bg-task-panel')), '全程气泡内零后台面板');
});

/* 【2026-12-08 用户拍板】整会话累计：跨轮不清空，running 置顶、终态按结束时间倒序；
   「清空已结束」只清终态行，running 行不动；清到零行整块分区隐藏。 */
test('★ E4 整会话累计 + 清空已结束：跨轮不清空；running 置顶；清空只动终态行；零行整块隐藏', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: 0 } });
    /* 新一轮（runId 变化）又来一条 running：任务表不清空 */
    t.sess.currentRunId = 'run-2';
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a2', args: { bgKey: 'bg-2', command: 'y', status: 'running' } });
    const st = api._sessions.s1;
    assert.equal(st.tasks.length, 2, '跨轮累计，不因 runId 变化清空');
    /* 顺序：running 置顶 */
    assert.deepStrictEqual(t.host.children.map(c => c.getAttribute('data-bg-key')), ['bg-2', 'bg-1']);
    assert.equal(t.cnt.textContent, '1');
    /* 清空已结束：只清 bg-1 */
    t.clearBtn.click();
    assert.equal(st.tasks.length, 1, '终态行被清，running 行保留');
    assert.equal(st.tasks[0].key, 'bg-2');
    assert.equal(t.host.children.length, 1);
    assert.equal(t.host.children[0].getAttribute('data-bg-key'), 'bg-2');
    assert.equal(t.clearBtn.hidden, true, '无终态行 → 清空按钮隐藏');
    assert.equal(t.sec.hidden, false);
    /* running 行收口后再清空 → 零行整块隐藏 */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-2', exitCode: 0 } });
    t.clearBtn.click();
    assert.equal(st.tasks.length, 0);
    assert.equal(t.sec.hidden, true, '零行 → 分区隐藏（空分区是纯噪音）');
    assert.equal(t.host.children.length, 0);
});

/* 【2026-12-08 用户拍板】右栏归属活动会话：切会话只画该会话的任务表；
   切回来时旧行不得残留在宿主里。 */
test('★ E5b DOM 淘汰只保留 running 任务状态：终态释放、行可重建且 kill 仍带 sessionId', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', args: { bgKey: 'keep-running', command: 'long task' } });
    api.onFrame(t.sess, { type: 'bg_running', args: { bgKey: 'drop-done', command: 'finished' } });
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'drop-done', exitCode: 0 } });
    const st = api._sessions.s1;
    assert.equal(st.sessionId, 's1');
    assert.ok(!Object.prototype.hasOwnProperty.call(st, 'sess'), '任务 store 不持有 SessionState');
    const beforeRow = st.tasks[0].el;
    t.sandbox.activeSessionId = 'another-session'; // eviction only applies to inactive sessions
    api.evictSessionDom('s1');
    assert.equal(st.tasks.length, 1, '终态任务数据释放');
    assert.equal(st.tasks[0].status, 'running', 'running 状态保留');
    assert.equal(st.tasks[0].el, null, 'detached 行引用清空');
    assert.equal(beforeRow.parentNode, null, '旧行从宿主移除');
    t.sandbox.activeSessionId = 's1'; // 模拟切回会话
    api.refresh();
    assert.ok(st.tasks[0].el && st.tasks[0].el !== beforeRow, '切回时重建行');
    st.tasks[0].el.querySelector('.bg-task-kill').click();
    assert.equal(t.posts[0].payload.sessionId, 's1', '淘汰后 kill 仍有准确 sessionId');
    assert.equal(t.posts[0].payload.taskKey, 'keep-running');
});

test('★ E5 分区归属活动会话：切会话只画该会话任务表，宿主不残留上一个会话的行', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const other = { sessionId: 's2', currentBubbleEl: t.bubble.children[0], isStreaming: true };
    api.onFrame(other, { type: 'bg_running', actionId: 'b1', args: { bgKey: 'bg-9', command: 'z', status: 'running' } });
    /* 两个会话都有任务，但右栏只画活动会话 s1 */
    assert.equal(t.host.children.length, 1);
    assert.equal(t.host.children[0].getAttribute('data-bg-key'), 'bg-1');
    /* 切到 s2：重绘后只剩 s2 的行 */
    t.sandbox.activeSessionId = 's2';
    api.refresh();
    assert.equal(t.host.children.length, 1, '不得残留上一个会话的行');
    assert.equal(t.host.children[0].getAttribute('data-bg-key'), 'bg-9');
    /* 切到一个没有任何后台任务的会话：整块隐藏 */
    t.sandbox.activeSessionId = 's3';
    api.refresh();
    assert.equal(t.sec.hidden, true);
    assert.equal(t.host.children.length, 0);
});

/* 【2026-12-02 用户拍板】🗑 = 真终止 + 行保留「已终止」。点击即进入 killing（行仍 running、
   文案「终止中…」、🗑 禁用防连点）；HTTP 回 killed → 定格 killed；内核 cancel 后的收口帧
   （bg_done(exitCode=-1) / agent_end(success:false)）先于 HTTP 到达时同样定格 killed（内核
   cancel 的事实就是「被终止」不是「失败」）；HTTP 失败 → 回滚 running 且 🗑 复位；not_found → done。 */
test('★ E6 🗑 点击 = POST /web/chat/bg/kill（sessionId + taskKey）；killing → killed 定格；帧先到也定格；失败回滚复位；not_found → done', () => {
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
   计数永不归零。锁定：顶层 / args 两处任一为真即后台帧。 */
test('★ E7 agent_end 的 background 在帧顶层（内核真实写法）：行收口 done / failed；killed 不被覆盖；非后台 end 不建行', () => {
    const t = buildBgSandbox('killed');
    const api = t.sandbox.GourdBgTasks;
    /* 内核真实帧形状：args 无 background，顶层 background:true */
    api.onFrame(t.sess, { type: 'agent_start', toolName: 'explore', text: '扫目录', args: { background: true, invocationId: 'inv-top', bgKey: 'task-top' } });
    const st = api._sessions.s1;
    assert.equal(st.tasks[0].status, 'running');
    api.onFrame(t.sess, { type: 'agent_end', toolName: 'explore', background: true, args: { agentName: 'explore', description: '扫目录', success: true, resultSummary: 'ok', invocationId: 'inv-top' } });
    assert.equal(st.tasks[0].status, 'done', '顶层 background:true 的 agent_end 必须收口为 done');
    assert.equal(st.tasks[0].el.querySelector('.bg-task-kill').style.display, 'none');
    assert.equal(t.cnt.textContent, '', '计数归零');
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

/* 【2026-12-03 codereview 纠偏 · 用户拍板】终态行保留不淡出；onDone（本轮收口）【不动】running 行；
   killing 中的行保持「终止中」等 bg_done/HTTP 收口（done 不替用户判死活）；
   无 running 行时走表必须停。 */
test('★ E8 终态行不淡出（无 setTimeout 淡出调度）；onDone 不动 running / killing 行；无 running 时停表', () => {
    const timeouts = [];
    const intervals = [];
    const cleared = [];
    const t = buildBgSandbox('killed', {
        setTimeout: (fn, ms) => { timeouts.push({ fn, ms }); return timeouts.length; },
        setInterval: (fn, ms) => { const id = { fn, ms }; intervals.push(id); return id; },
        clearInterval: id => { cleared.push(id); }
    });
    const api = t.sandbox.GourdBgTasks;
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a1', args: { bgKey: 'bg-1', command: 'x', status: 'running' } });
    const st = api._sessions.s1;
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-1', exitCode: 0 } });
    assert.ok(st.tasks[0].el.parentNode, 'done 行保留在列表里');
    assert.ok(!timeouts.some(x => x.ms === 3000 || x.ms === 400), '不得再调度 3s 淡出 / 400ms 移除');
    assert.equal(t.sec.hidden, false, '仍有行 → 分区保留');
    assert.equal(t.cnt.textContent, '');
    /* 再来两条 running，其一 killing，然后 done 帧（主轮结束）：二者都【不】被 done 收口 */
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a2', args: { bgKey: 'bg-2', command: 'y', status: 'running' } });
    api.onFrame(t.sess, { type: 'bg_running', actionId: 'a3', args: { bgKey: 'bg-3', command: 'z', status: 'running' } });
    st.tasks[2].el.querySelector('.bg-task-kill').click();           // killing（HTTP 未回）
    assert.equal(t.cnt.textContent, '2', 'done 前两条 running');
    api.onDone(t.sess);
    assert.equal(st.tasks[1].status, 'running', 'done 帧不得把 running 行置终态（真在跑的任务不能谎报完成）');
    assert.equal(st.tasks[2].status, 'running', 'killing 中的行保持 running（等 bg_done / HTTP 收口）');
    assert.equal(st.tasks[2].killing, true, 'killing 标记不被 done 清掉');
    assert.equal(t.sec.hidden, false, '有行 → 分区保留');
    assert.equal(t.cnt.textContent, '2', 'done 后计数不变');
    assert.equal(st.tasks[2].el.className.indexOf('bg-running') >= 0, true, '行仍是 running 形态（🗑 可点）');
    /* 真实收口帧到达：running → done；killing 中的 → killed（settleTerminal 口径不变） */
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-2', exitCode: 0 } });
    api.onFrame(t.sess, { type: 'bg_done', args: { bgKey: 'bg-3', exitCode: null } });
    assert.equal(st.tasks[1].status, 'done');
    assert.equal(st.tasks[2].status, 'killed', 'killing 中的行收到收口帧 → killed（用户已点终止）');
    assert.equal(st.tasks[2].killing, false);
    assert.equal(t.cnt.textContent, '', '全终态 → 计数清空');
    assert.ok(cleared.length >= 1, '无 running 行时走表必须停');
    assert.equal(st.tasks[1].el.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_elapsed_done>', '行文案「已完成」');
    assert.equal(st.tasks[2].el.querySelector('.bg-task-row-elapsed').textContent, 'T<chat.bg_task_killed>', 'killed 行文案「已终止」');
});

/* 【codereview 2026-12-02 · 真因】内核 Frame::agent_start_with_key 把 `background:true` 写在【帧顶层】
   （protocol/mod.rs `f.extra("background", true)`，#[serde(flatten)] 提升到顶层），args 里【没有】
   background。上一轮只修了 agent_end 的读取，agent_start 两处仍只读 args.background → 真实后台
   子代理【根本建不出行】。锁定：agent_start 顶层 / args 任一为真即后台、建行 + killKey 取 bgKey。 */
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

/* ── F. 气泡内零后台任务 DOM：旧形态的每一个入口都必须钉死 ── */
test('★ F1 气泡尾部骨架 / turn-display 分类器 / CSS 都不再认 .bg-task-panel（旧形态不得复活）', () => {
    const noBlockComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/bg-task-panel/.test(noBlockComments(msgJs)), 'app-message.js 源码不得再出现 bg-task-panel');
    const clean = noBlockComments(display);
    assert.ok(!/bg-task-panel|BG_PANEL_LIVE_SELECTOR|isLiveBgPanel/.test(clean),
        'app-turn-display.js 不得再有后台面板的分类/常驻分支');
    const css = noBlockComments(read(path.join(UI, 'css', 'bg-tasks.css')));
    assert.ok(!/bg-task-panel|bg-panel-closed|bg-all-done|msg-bubble/.test(css),
        'bg-tasks.css 不得再有气泡内面板 / 折叠反压规则');
    /* 分区模块自身不得再往气泡里插东西 */
    assert.ok(!/ensurePanel|ensureAssistantBubble|currentBubbleEl|insertBefore/.test(noBlockComments(bgJs)),
        '分区模块不得再触碰气泡 DOM');
    assert.ok(!/panel\.style\.display\s*=/.test(noBlockComments(bgJs)), '显隐一律走 sec.hidden，不得用 inline style');
});

test('★ F2 分区骨架与右栏同构：折叠交给 app-task-monitor.initSections（不自造折叠逻辑）', () => {
    assert.ok(!/tm-sec-collapsed/.test(bgJs), '折叠持久化只归 app-task-monitor，分区模块不得另起一份');
    const mon = read(path.join(UI, 'js', 'app-task-monitor.js'));
    assert.match(mon, /var heads = drawer\.querySelectorAll\('\.tm-sec-head'\);/, 'initSections 遍历全部 .tm-sec-head（含本分区）');
    /* 打开右栏 / 切会话都要重绘分区 */
    assert.match(mon, /window\.GourdBgTasks && typeof window\.GourdBgTasks\.refresh === 'function'/, 'openMonitor 必须重绘分区');
    const base = read(path.join(UI, 'js', 'app-base.js'));
    assert.match(base, /window\.GourdBgTasks && typeof window\.GourdBgTasks\.refresh === 'function'/, 'setActiveSession 必须重绘分区');
    /* 用户拍板：不自动弹开右栏、不加角标 */
    assert.ok(!/task-monitor-open/.test(bgJs), '分区模块不得自己开右栏（用户：隐藏了就看不见呗，再打开能看见）');
});
