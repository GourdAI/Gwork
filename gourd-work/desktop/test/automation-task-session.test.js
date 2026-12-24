/**
 * 定时任务页「点任务 → 进执行对话」契约回归（2026-12-21）。
 *
 * ── 用户报障原话 ──────────────────────────────────────────────────────────
 * 「这定时任务任务页面有问题抓紧进行修复，这个点击后进入的是对应的执行对话页面去，
 *  现在怎么右侧弹出个执行列表，这个都是不需要的，抓紧优化，不需要的内容都给删除，
 *  不要留死代码，造成屎山代码」
 *
 * ── 本锁钉什么 ────────────────────────────────────────────────────────────
 *  ① 右侧「运行记录」面板（2026-12-16 那版）DOM / CSS / JS 三层全部删干净：
 *     必须是「真删」，不是加个 display:none 留一堆死代码。
 *  ② 点任务卡 / 点「查看执行对话」= 进聊天页打开该任务的 runtime 会话：
 *     `runtimeSessionId` → 卡片 `data-sid` → `window.openSessionById(sessId, name, root)`。
 *  ③ 从未执行过的任务（`runtimeSessionId` 为空）**没有**执行会话：不渲染按钮、
 *     点卡片也不动作（别拿空 id 去开会话）。
 *  ④ 单一入口：按钮与卡片点击都走 openTaskSession()，整个文件只有一处 openSessionById。
 *  ⑤ 前端 api() 不再留 history / run 两个死分支（GET 分流只剩 list / get）；
 *     内核的两个端点**不动**——聊天页右抽屉（app-scheduled-runs-monitor.js）与移动端还在用。
 *  ⑥ i18n：只有旧面板用过的 automation.runs.* 死键已从 12 份语言包删除；
 *     聊天页右抽屉仍在用的键必须还在，按钮文案 settings.loop.view_session 12 份齐全。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.join(__dirname, '..', 'ui');
const CORE = path.join(__dirname, '..', '..', 'core', 'src');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

const html = read(path.join(UI, 'automation.html'));
const js = read(path.join(UI, 'js', 'app-automation.js'));
const css = read(path.join(UI, 'css', 'automation.css'));
const monitor = read(path.join(UI, 'js', 'app-scheduled-runs-monitor.js'));
const serverMod = read(path.join(CORE, 'server', 'mod.rs'));

const LOCALES_DIR = path.join(UI, 'locales');
const locales = fs.readdirSync(LOCALES_DIR)
    .filter(f => f.endsWith('.json'))
    .map(f => ({ name: f, data: JSON.parse(read(path.join(LOCALES_DIR, f))) }));

/** 旧右栏每个函数 / 状态变量的名字。任何一个再出现在 app-automation.js 里 = 死代码残留。 */
const DEAD_TOKENS = [
    'autoRunsPanel', 'autoRunsTitle', 'autoRunsBody', 'autoRunsClose', 'autoRunsBack',
    'runsTaskId', 'runsTaskName', 'runsTaskRoot', 'runsDetailRunId', 'runsLegacyRow',
    'runsCache', 'runsSeq', 'runsPollTimer', 'runsLastRunning',
    'openRunsPanel', 'closeRunsPanel', 'selectTaskForRuns', 'loadRuns', 'renderRunsList',
    'renderRunDetail', 'openRunDetail', 'openLegacyRunDetail', 'exitRunDetail',
    'markSelectedTaskCard', 'markActiveRunItem', 'scheduleRunsPoll', 'stopRunsPoll',
    'formatRunDuration', 'runStatusLabel', 'runStatusOf', 'formatRunHeadTime', 'runItemHtml',
    'LEGACY_RUN_MARK', 'detailEpoch', '$detailHost', '$runsBody',
    'autoRunBack', 'autoRunOpenChat', 'auto-run-item', 'auto-run-back', 'auto-runs-panel'
];

test('① 右侧「运行记录」面板在 HTML / CSS / JS 三层都已删干净（不是隐藏，是真删）', () => {
    // HTML：面板骨架（aside + 标题 + 关闭 + 内容区）连同 id 一起没了
    for (const token of ['autoRunsPanel', 'autoRunsTitle', 'autoRunsBody', 'autoRunsClose', 'auto-runs-panel']) {
        assert.equal(html.includes(token), false, 'automation.html 不应再出现 ' + token);
    }
    // CSS：面板 / 列表项 / 详情 / 选中态 / 右栏媒体查询全没了
    for (const sel of ['.auto-runs-panel', '.auto-runs-head', '.auto-runs-body',
        '.auto-run-item', '.auto-run-detail', '.auto-run-back', '.auto-run-open-chat',
        '.auto-task-item.selected']) {
        assert.equal(css.includes(sel), false, 'automation.css 不应再出现 ' + sel);
    }
    assert.equal(/@media[^{]*1100px[\s\S]*auto-runs/.test(css), false, '右栏的窄窗媒体查询应一并删除');
    // JS：状态变量 / 函数 / 选择器逐个点名，任何一个还在就是死代码没清
    const leftovers = DEAD_TOKENS.filter(t => js.includes(t));
    assert.deepEqual(leftovers, [], 'app-automation.js 仍有旧右栏残留: ' + leftovers.join(', '));
});

test('② 单栏布局还原：.automation-view 主轴回到 column，右栏删了不留空列', () => {
    assert.match(css, /\.automation-view\s*\{[^}]*flex-direction:\s*column/, '视图容器回到单栏');
    assert.equal(css.includes('flex-direction: row'), false, '不应再有「左列表 + 右记录」两栏的 row 主轴');
    assert.match(css, /\.automation-scroll\s*\{[^}]*overflow-y:\s*auto/, '内容区自身滚动不能丢');
    // 右栏 .show 之类的面板显隐开关也必须一起消失
    assert.equal(css.includes('.auto-runs-panel.show'), false);
});

test('③ 点任务卡 = 进该任务的执行对话（data-sid → openSessionById）', () => {
    // 卡片带执行会话 id：data-sid 取自 scheduled/list 的 runtimeSessionId（内核首次执行时生成）
    assert.match(js, /var sessId = x\.runtimeSessionId \|\| '';/, '卡片必须读 runtimeSessionId');
    assert.match(js, /data-sid="' \+ escapeHtml\(sessId\)/, 'data-sid 必须落到卡片上并转义');

    // 卡片点击委托：只认卡片本体（图标按钮走各自的 auto-act，不算）
    const clickBlock = js.match(/\$view\.on\('click', '\.auto-task-item', function \(e\) \{([\s\S]*?)\n        \}\);/);
    assert.ok(clickBlock, '必须绑 .auto-task-item 的点击委托');
    assert.match(clickBlock[1], /closest\('\.auto-task-btn'\)/, '点卡片上的图标按钮不得当卡片点击');
    assert.match(clickBlock[1], /getSelection[\s\S]*return;/, '拖选文字（复制 prompt）不得被当成点击跳走');
    assert.match(clickBlock[1], /openTaskSession\(\$\(this\)\);/, '卡片点击要进 openTaskSession');

    // 「查看执行对话」按钮：恢复为 data-action="session"，文案用回 settings.loop.view_session
    assert.match(js, /data-action="session"/, '必须恢复 data-action="session" 的「查看执行对话」按钮');
    assert.equal(js.includes('data-action="runs"'), false, '「运行记录」按钮已删');
    assert.match(js, /t\('settings\.loop\.view_session'\)/, '按钮文案走 settings.loop.view_session');
    assert.match(js, /action === 'session'/, '事件分发必须处理 session 动作');

    // 唯一入口：读 data-sid → 守卫 → window.openSessionById(sessId, 名称, 根, 标记)
    const fn = js.match(/function openTaskSession\(\$card\) \{([\s\S]*?)\n    \}/);
    assert.ok(fn, '必须有 openTaskSession 这个唯一入口');
    assert.match(fn[1], /var sessId = \$card\.attr\('data-sid'\) \|\| '';/, '从卡片上取 data-sid');
    assert.match(fn[1], /if \(!sessId[\s\S]*\) return;/, '空会话 id 不得去开会话');
    assert.match(fn[1], /window\.openSessionById\(sessId, \$card\.find\('\.auto-task-name'\)\.text\(\), \$card\.attr\('data-root'\) \|\| ''/,
        '跳转口径：会话 id + 任务名 + 归属工作空间');
    /* 【2026-12-24 用户报障 · P0】第四个参数必须声明「这是定时任务自己的执行会话」，
       主区据此只加载最近一次执行（原来是把该任务所有轮次全铺在主区）。
       标记名必须是 scheduledRuntime 而不是 loop：`loop` 还覆盖「被任务绑定的普通对话」
       （内核 session_item 的两个信号），用它会把普通对话也截成只剩最后一轮。 */
    assert.match(fn[1], /\{ scheduledRuntime: true \}\)/,
        '必须带 scheduledRuntime 标记（定时执行会话主区只看最近一次）');
    assert.doesNotMatch(fn[1], /\{ loop: true \}/,
        '不得用 loop 当标记（它对被绑定的普通对话也为真）');

    // 全文件只有一处 openSessionById（别留第二条跳会话的野路子）
    assert.equal(js.split('window.openSessionById(').length - 1, 1,
        '执行对话入口必须唯一（只有 openTaskSession 里这一处）');
});

test('④ 从未执行过的任务没有会话可进：不渲染按钮、点卡片不动作、光标也不变化', () => {
    // 按钮只在有会话时渲染
    assert.match(js, /\/\/ 「查看执行对话」[\s\S]*?if \(sessId\) \{[\s\S]*?data-action="session"[\s\S]*?\n        \}/,
        '「查看执行对话」按钮必须包在 if (sessId) 里');
    // 可点光标只给有会话的卡片（.has-session 由 sessId 决定）
    assert.match(js, /\(sessId \? ' has-session' : ''\)/, 'has-session 类必须随 sessId 出现');
    assert.match(css, /\.auto-task-item\.has-session\s*\{\s*cursor:\s*pointer;\s*\}/,
        '无会话的卡片不该显示 pointer 光标（点了没反应等于骗人）');
    // openTaskSession 的空值守卫已在上一条钉死；这里补一句「不 throw」：缺 openSessionById 也得安静返回
    const fn = js.match(/function openTaskSession\(\$card\) \{([\s\S]*?)\n    \}/);
    assert.match(fn[1], /typeof window\.openSessionById !== 'function'\) return;/, '缺宿主函数时安静退出');
});

test('⑤ 前端不再留 history / run 死分支，内核端点仍为聊天页右抽屉保留', () => {
    assert.match(js, /var isGet = \(action === 'list' \|\| action === 'get'\);/, 'api() 的 GET 分流只剩 list / get');
    for (const dead of ["action === 'history'", "action === 'run'", "api('history'", "api('run'",
        'scheduled/history', 'scheduled/run']) {
        assert.equal(js.includes(dead), false, 'app-automation.js 不应再出现 ' + dead);
    }
    // 内核：history / run 两个端点必须还在（桌面聊天页右抽屉 + 移动端在用）
    assert.match(serverMod, /\/web\/chat\/scheduled\/history/, '内核 /scheduled/history 路由不得删');
    assert.match(serverMod, /\/web\/chat\/scheduled\/run/, '内核 /scheduled/run 路由不得删');
    assert.match(monitor, /\/web\/chat\/scheduled\/history/, '聊天页右抽屉仍在读 history');
    assert.match(monitor, /\/web\/chat\/scheduled\/run/, '聊天页右抽屉仍在读 run');
});

test('⑥ i18n：旧面板专用死键已删干净，仍在用的键与按钮文案 12 份语言包齐全', () => {
    assert.ok(locales.length >= 12, '应至少 12 份语言包，实际 ' + locales.length);
    const DEAD_KEYS = ['view', 'close', 'detail_failed', 'open', 'prompt', 'result', 'steps', 'steps_empty', 'open_chat'];
    const LIVE_KEYS = ['title', 'empty', 'load_failed', 'just_now', 'running_hint', 'status_completed',
        'status_interrupted', 'status_error', 'status_running', 'iteration', 'duration', 'goal_achieved', 'no_result'];
    for (const { name, data } of locales) {
        const runs = data.automation && data.automation.runs;
        assert.ok(runs, name + ' 缺 automation.runs 段');
        for (const k of DEAD_KEYS) {
            assert.equal(k in runs, false, name + ' 仍留着旧面板死键 automation.runs.' + k);
        }
        for (const k of LIVE_KEYS) {
            assert.ok(typeof runs[k] === 'string' && runs[k].trim().length > 0,
                name + ' 缺仍在使用的键 automation.runs.' + k);
        }
        const vs = data.settings && data.settings.loop && data.settings.loop.view_session;
        assert.ok(typeof vs === 'string' && vs.trim().length > 0,
            name + ' 缺「查看执行对话」按钮文案 settings.loop.view_session');
    }
});
