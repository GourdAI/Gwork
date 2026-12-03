'use strict';
/* ===== test/sidebar-title-not-overwritten.test.js =====
 * 「移动端发送消息会把任务标题更改掉」修复的行为层回归。
 *
 * 缺陷：app-streaming.js 的他端 user 帧分支（手机发来的消息，本机不是发送端）
 *      调用 ensureChatInHistory(sid, chunk.text, true)，而该函数对【已存在】的
 *      侧栏条目无条件 `exist.label = label` → 每从手机发一句，PC 侧栏标题就被
 *      改成那句话；用户手动改过的名字同样被冲掉（内核 label.txt 仍是对的，
 *      只是前端被覆盖）。PC 自己发消息会先命中 isOwnEcho 提前 return，
 *      所以只有移动端/他端发消息才触发。
 *
 * 修复：标题只在首次登记时由首条消息生成；已存在条目只刷新活跃时间。
 *
 * 本文件取 app-history.js 的真实 ensureChatInHistory 源码在沙箱里执行。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const HISTORY_SRC = fs.readFileSync(
    path.join(__dirname, '..', 'ui', 'js', 'app-history.js'), 'utf8');

/** 截出函数体（大括号配平），不依赖行号。 */
function extractFn(name) {
    const start = HISTORY_SRC.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name + ' must exist in app-history.js');
    let depth = 0;
    for (let i = HISTORY_SRC.indexOf('{', start); i < HISTORY_SRC.length; i++) {
        const c = HISTORY_SRC[i];
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return HISTORY_SRC.slice(start, i + 1); }
    }
    throw new Error('unbalanced braces: ' + name);
}

/** 聚合视图（appMode !== 'code'）沙箱：findSidebarEntry 直接按 sessionId 查扁平表。 */
function harness(initialEntries) {
    const entries = (initialEntries || []).map((e) => Object.assign({}, e));
    const project = { path: 'C:/p', sessions: [] };
    const sandbox = {
        console,
        window: null,
        appMode: 'chat',
        GourdI18n: { t: (k) => k },
        currentChatWorkspace: '',
        SESSION_ID: '',
        activeSessionId: null,
        currentChatIndex: -1,
        _sidebarData: { global: entries, globalByScope: {}, projects: [project] },
        /* 统一视图（最近 + 分组）：「最近」区按 globalByScope 分桶取数，ensureChatInHistory
           新建全局会话时同步 unshift 进本地桶，依赖 wsScopeKey 算本地桶键。 */
        wsScopeKey: (s) => s,
        findSidebarEntry: (sid) => entries.find((e) => e.sessionId === sid) || null,
        findSidebarProject: () => null,
        updateHistoryUI: () => {},
        effectiveHistoryScope: () => 'project',
        setHistoryScope: () => {},
        chatHistory: [],
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(extractFn('ensureChatInHistory'), sandbox);
    return { sandbox, entries, project };
}

test('an existing entry keeps its title when another client sends a follow-up (the reported bug)', () => {
    const { sandbox, entries } = harness([
        { sessionId: 'work-1', label: 'codereview 下，看看是否存在问题', projectRoot: '', time: 1 },
    ]);

    /* 手机端在同一会话里发第二句：app-streaming.js:2651 就是这样调用的 */
    sandbox.ensureChatInHistory('work-1', '继续，把剩下的也修了', true);

    assert.equal(entries[0].label, 'codereview 下，看看是否存在问题',
        'a follow-up message from the mobile app must NOT rename the sidebar entry');
    assert.ok(entries[0].time > 1, 'activity time is still refreshed');
});

test('a user-renamed title survives a mobile message (and a Loop registration)', () => {
    const { sandbox, entries } = harness([
        { sessionId: 'work-2', label: '我手动改的名字', projectRoot: '', time: 1 },
    ]);

    sandbox.ensureChatInHistory('work-2', '来自手机', true);
    sandbox.ensureChatInHistory('work-2', 'loop prompt', false, { root: 'C:/p', silent: true, loop: true });

    assert.equal(entries[0].label, '我手动改的名字', 'a manual rename must survive later messages');
    assert.equal(entries[0].loop, true, 'the loop flag is still applied to an existing entry');
});

test('a brand-new session is still registered with the first message as its title', () => {
    const { sandbox, entries } = harness([]);
    /* 「最近」区从 globalByScope[local] 取数：桶存在时新会话必须同步进桶，否则刷新前不可见 */
    sandbox._sidebarData.globalByScope.local = [];

    sandbox.ensureChatInHistory('work-3', '第一条消息就是标题', true);

    assert.equal(entries.length, 1);
    assert.equal(entries[0].label, '第一条消息就是标题', 'first registration derives the title from the first message');
    assert.equal(sandbox._sidebarData.globalByScope.local.length, 1, 'new global session is also pushed into the local scope bucket');
    assert.equal(sandbox._sidebarData.globalByScope.local[0].sessionId, 'work-3');
});

test('a long first message is truncated to 30 chars on first registration', () => {
    const { sandbox, entries } = harness([]);
    const long = '字'.repeat(45);

    sandbox.ensureChatInHistory('work-4', long, true);

    assert.equal(entries[0].label, '字'.repeat(30) + '...');
});

test('static guard: the exist branch must not assign label', () => {
    const src = extractFn('ensureChatInHistory');
    const existBranch = src.slice(src.indexOf('if (exist) {'), src.indexOf('} else {'));
    /* 先剥块注释：注释里允许引用 `exist.label = label` 这个旧缺陷形态来说明原因 */
    const code = existBranch.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/exist\.label\s*=[^=]/.test(code), false,
        'ensureChatInHistory must never overwrite an existing entry label (title follows the first message / manual rename)');
});
