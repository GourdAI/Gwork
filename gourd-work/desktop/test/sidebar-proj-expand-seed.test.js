'use strict';
/* ===== test/sidebar-proj-expand-seed.test.js =====
 * 用户报障：重新打开客户端，工作空间下的对话全会展开，找项目还要一个个点缩起来。
 *
 * 根因：项目展开态 _projExpanded 只活在内存里，每次启动都是空表；
 *      finalizeSidebar 对「还没见过的项目」按 sessions.length > 0 一律展开。
 *
 * 口径：重开客户端（展开表为空）时只展开当前对话所在的那一个工作空间，其余收起。
 *      当前对话 = localStorage 的 gourdai-active-session（rememberActiveSession 写入）。
 *      【不能看内存里的活动会话】真实启动时序是：app-base 解析期生成全新 SESSION_ID，
 *      app-streaming.js 末尾 setActiveSession(SESSION_ID) 把它写成 activeSessionId，
 *      侧栏数据后到才播种，restoreActiveSession 更后才把上次的对话恢复回来。
 *      播种那一刻内存里的活动会话是一个列表里不存在的新 id，认它就一个都对不上、
 *      全部收起——这正是「重开后对话回来了、工作空间却没展开」的根因。
 *      全局会话 / 没有记住的会话 → 一个都不展开。
 *      同一次运行里用户手动开合过（展开表非空）→ 后续列表刷新不得重播种、不得冲掉手动态。
 *
 * 本文件取 app-history.js 的真实函数在沙箱里执行，不靠源码字符串比对。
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

function projects() {
    return [
        { path: 'D:/work/alpha', sessions: [{ sessionId: 'work-a1' }, { sessionId: 'work-a2' }] },
        { path: 'D:/work/beta', sessions: [{ sessionId: 'work-b1' }] },
        { path: 'D:/work/gamma', sessions: [{ sessionId: 'work-g1' }] },
        { path: 'D:/work/empty', sessions: [] }
    ];
}

/** 只装这几个函数真正读到的宿主：展开表、活动会话、localStorage、路径归一。
 *  remembered = 上次记住的会话（gourdai-active-session）。播种只认它，
 *  不认内存里的 activeSessionId——启动期那个值是全新生成的会话 id。 */
function harness(opts) {
    const store = Object.assign({}, (opts && opts.store) || {});
    if (opts && opts.remembered) store['gourdai-active-session'] = opts.remembered;
    const sandbox = {
        _projExpanded: Object.assign({}, (opts && opts.expanded) || {}),
        activeSessionId: opts && Object.prototype.hasOwnProperty.call(opts, 'active') ? opts.active : null,
        localStorage: {
            getItem: function (k) { return Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null; }
        },
        /* 与 app-base.js pathScopeKey 同口径：仅 Windows 盘符路径降大小写、分隔符归一。 */
        pathScopeKey: function (p) {
            var t = String(p == null ? '' : p).replace(/[\\/]+$/, '');
            var win = /^[a-zA-Z]:[\\/]/.test(t) || /^[\\/]{2}[^\\/]/.test(t);
            return win ? t.replace(/\//g, '\\').toLowerCase() : t;
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(
        "var ACTIVE_SESSION_KEY = 'gourdai-active-session';\n"
        + extractFn('projectsSamePath') + '\n' + extractFn('revealWorkspaceOfSession') + '\n'
        + extractFn('activeSessionWorkspacePath') + '\n' + extractFn('seedProjExpanded'),
        sandbox, { filename: 'app-history.js#proj-expand-seed' });
    return sandbox;
}

function expandedPaths(sandbox) {
    return Object.keys(sandbox._projExpanded).filter(function (p) { return sandbox._projExpanded[p]; });
}

test('重开客户端：只展开当前对话所在的工作空间，其余有会话的项目全部收起', () => {
    const sb = harness({ remembered: 'work-b1' });
    sb.seedProjExpanded(projects());
    assert.deepStrictEqual(expandedPaths(sb), ['D:/work/beta']);
    assert.equal(sb._projExpanded['D:/work/alpha'], false);
    assert.equal(sb._projExpanded['D:/work/gamma'], false);
    assert.equal(sb._projExpanded['D:/work/empty'], false, '空项目同样收起，不得因为「没有会话」被特殊处理成展开');
});

test('活动会话还没恢复时按 localStorage 的上次会话播种', () => {
    const sb = harness({ active: null, store: { 'gourdai-active-session': 'work-g1' } });
    sb.seedProjExpanded(projects());
    assert.deepStrictEqual(expandedPaths(sb), ['D:/work/gamma']);
});

test('启动期内存里的活动会话是全新 id：不得盖过 localStorage 里上次的对话', () => {
    /* 真实时序：setActiveSession(全新 SESSION_ID) 先于侧栏数据落地。
       这个新 id 不在任何项目里，若拿它优先比对，keep 为 null → 一个都不展开。 */
    const sb = harness({ active: 'work-fresh-boot', store: { 'gourdai-active-session': 'work-b1' } });
    sb.seedProjExpanded(projects());
    assert.deepStrictEqual(expandedPaths(sb), ['D:/work/beta'],
        '播种必须认上次记住的会话，而不是启动时生成的新会话 id');
});

test('当前对话是全局会话 / 没有活动会话：一个工作空间都不展开', () => {
    const none = harness({ active: null });
    none.seedProjExpanded(projects());
    assert.deepStrictEqual(expandedPaths(none), []);

    const global = harness({ active: 'work-global-9' });
    global.seedProjExpanded(projects());
    assert.deepStrictEqual(expandedPaths(global), [], '归属不在任何项目里时不得猜一个展开');
});

test('同一次运行里手动开合过：后续列表刷新不得重播种，也不得把没见过的新项目自动展开', () => {
    const sb = harness({ remembered: 'work-b1', expanded: { 'D:/work/alpha': true, 'D:/work/beta': false } });
    sb.seedProjExpanded(projects());
    assert.equal(sb._projExpanded['D:/work/alpha'], true, '手动展开的必须保留');
    assert.equal(sb._projExpanded['D:/work/beta'], false, '手动收起的不得被「当前对话在这里」顶回展开');
    assert.equal(sb._projExpanded['D:/work/gamma'], undefined, '刷新带来的新项目不得自动展开（undefined = 渲染为收起）');
});

test('项目列表先失败再重试：空跑不得锁死播种，重试后仍只展开当前对话所在的工作空间', () => {
    const sb = harness({ remembered: 'work-b1' });
    sb.seedProjExpanded([]);
    assert.deepStrictEqual(expandedPaths(sb), [], '失败降级的空列表不得写入任何展开态');
    sb.seedProjExpanded(projects());
    assert.deepStrictEqual(expandedPaths(sb), ['D:/work/beta'], '重试拉回真列表后必须按当前对话重新播种，不得因为空跑过就全部收起');
});

test('Windows 路径大小写 / 分隔符不同仍是同一个工作空间：只展开登记表里的那条原始 path', () => {
    const sb = harness({ remembered: 'work-b1' });
    const mixed = [
        { path: 'D:/Work/Alpha', sessions: [{ sessionId: 'work-a1' }] },
        { path: 'd:\\work\\beta\\', sessions: [{ sessionId: 'work-b1' }] },
        { path: 'D:/work/gamma', sessions: [{ sessionId: 'work-g1' }] }
    ];
    sb.seedProjExpanded(mixed);
    assert.deepStrictEqual(expandedPaths(sb), ['d:\\work\\beta\\']);
    assert.equal(sb._projExpanded['D:/Work/Alpha'], false);
});

test('会话恢复 / 切入时补展开所属工作空间，但不得顶回用户手动收起的', () => {
    const sb = harness({ active: null, store: { 'gourdai-active-session': 'work-b1' } });
    sb._sidebarData = { projects: projects() };

    sb.revealWorkspaceOfSession('work-g1');
    assert.equal(sb._projExpanded['D:/work/gamma'], true, '还没见过的工作空间，切入其会话时必须展开');

    sb._projExpanded['D:/work/beta'] = false;
    sb.revealWorkspaceOfSession('work-b1');
    assert.equal(sb._projExpanded['D:/work/beta'], false, '用户本轮手动收起的，恢复会话不得顶回展开');

    const mixed = [
        { path: 'd:\\work\\beta\\', sessions: [{ sessionId: 'work-b1' }] }
    ];
    const win = harness({ active: null });
    win._sidebarData = { projects: mixed };
    win.revealWorkspaceOfSession('work-b1');
    assert.equal(win._projExpanded['d:\\work\\beta\\'], true,
        '登记表 path 与会话归属 path 只是大小写/分隔符不同，仍须按登记表原始 path 展开');
    win.revealWorkspaceOfSession('work-not-in-any-project');
    assert.equal(Object.keys(win._projExpanded).length, 1, '对不上任何项目时不得凭空多写一条');
});

test('旧口径必须已删除：不得再按「有会话就展开」播种', () => {
    assert.equal(
        HISTORY_SRC.indexOf('_projExpanded[p] = projects[j].sessions.length > 0'),
        -1,
        'finalizeSidebar 不得再对有会话的项目一律展开');
    assert.ok(
        /function finalizeSidebar\(myToken, projects, globalSessions, extra\) \{\s*if \(myToken !== _sidebarReqToken\) return;\s*seedProjExpanded\(projects\);/.test(HISTORY_SRC),
        'finalizeSidebar 必须在写 _sidebarData / 渲染之前调用 seedProjExpanded');
});
