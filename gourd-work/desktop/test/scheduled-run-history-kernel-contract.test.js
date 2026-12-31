'use strict';
/**
 * 【内核侧契约锁】定时任务「运行记录」的数据源（history / run 两个端点 + 落盘/裁剪/运行态）。
 *
 * ── 为什么单独有这个文件 ──────────────────────────────────────────────────
 * 2026-12-21 定时任务独立页的右栏「运行记录」面板整块删除（点任务卡直接进执行对话），
 * 原先锁这件事的 test/automation-runs-panel.test.js 一并删除。**但那份测试里同时锁着
 * 内核侧的四件事**（索引/详情落盘、运行态 running 的三处一致性、RunningGuard 兜底、
 * lastResult 的 500 字口径）—— 它们与「面板长什么样」无关，是**运行记录这份数据本身**
 * 的不变式：现在读它的是 ① 对话页右栏的「定时任务执行记录」分区
 * （app-scheduled-runs-monitor.js，GET /web/chat/scheduled/history + /scheduled/run）② 移动端
 * app-scheduled-runs-sheet。把那份测试整份删掉 = 这些不变式裸奔，于是这里逐条捡回来。
 *
 * ⚠ 不要因为「定时任务页没有右栏了」再把这个文件删掉：它锁的全是内核与数据，
 *   删掉之后界面上再出现「点开记录是空白 / 跑完不刷新 / 状态永远运行中」就没有人能拦住。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CORE = path.join(__dirname, '..', '..', 'core', 'src');
const read = (p) => fs.readFileSync(path.join(CORE, p), 'utf8');

const scheduledApi = read('server/scheduled_api.rs');
const scheduledTask = read('scheduled_task.rs');
const scheduledRunner = read('server/scheduled_runner.rs');
const scheduledDriver = read('server/scheduled_driver.rs');
const serverMod = read('server/mod.rs');

/** record_run 函数体（裁剪/清 running 的顺序要在函数体内比）。 */
const recordRunBody = (() => {
    const start = scheduledTask.indexOf('pub async fn record_run');
    const end = scheduledTask.indexOf('pub async fn history');
    assert.ok(start >= 0 && end > start, '找不到 scheduled_task.rs 的 record_run 函数体');
    return scheduledTask.slice(start, end);
})();

test('① history / run 两个端点必须是 GET，且 history 要回 running（右栏靠它插「运行中」占位卡）', () => {
    assert.match(serverMod, /\.route\("\/web\/chat\/scheduled\/history",\s*get\(scheduled_api::history\)\)/,
        '/web/chat/scheduled/history 必须注册为 GET（POST 打进去 405）');
    assert.match(serverMod, /\.route\("\/web\/chat\/scheduled\/run",\s*get\(scheduled_api::run\)\)/,
        '/web/chat/scheduled/run 必须注册为 GET');
    assert.match(scheduledApi, /pub async fn history\(/, 'history 处理函数不得丢');
    assert.match(scheduledApi, /pub async fn run\(/, 'run 处理函数不得丢');
    assert.match(scheduledApi, /"running": task\.running/,
        'history 响应必须带 running（否则右栏的「运行中」占位卡永远不出现）');
    // 两个入口都必须先校验 taskId，且任务不存在时回 404（不是 200 + 空列表）
    const historyFn = scheduledApi.slice(scheduledApi.indexOf('pub async fn history'), scheduledApi.indexOf('pub async fn run'));
    const runFn = scheduledApi.slice(scheduledApi.indexOf('pub async fn run'));
    for (const [name, src] of [['history', historyFn], ['run', runFn]]) {
        assert.match(src, /if q\.task_id\.is_empty\(\) \{/, name + ' 必须校验 taskId');
        assert.match(src, /"code": 404/, name + ' 任务不存在必须回 404（界面据此收起分区）');
    }
});

test('② 索引只搬摘要、正文只在详情：record_run 两份落盘 + 详情跟着索引裁', () => {
    assert.match(scheduledTask, /result: String::new\(\),/, '新记录不得把答复全文塞回索引（正文只在 runs/<runId>.json）');
    assert.match(scheduledTask, /runs_dir\.join\(format!\("\{\}\.json", sanitize_run_id\(&run\.run_id\)\)\)/,
        '单次执行的完整产物必须落 runs/<runId>.json');
    assert.match(scheduledTask, /fn prune_run_details\(/, '被挤出索引的详情文件必须同步删除');
    assert.match(recordRunBody, /prune_run_details\(&dir, &history\)/, 'record_run 必须调用裁剪');
    assert.match(scheduledTask, /let drop_n = history\.len\(\) - MAX_RUN_HISTORY;/,
        '索引必须有上限（否则 history.json 无限增长，右栏/移动端一次拉全量）');
    assert.match(scheduledTask, /fn write_json_atomic\(/, 'history.json 必须原子写（截断 = 全部记录丢失）');
    /* rustfmt 会把这条调用按宽度拆成多行（`write_json_atomic(` / `&history_path,` / …），
       锁单行形状会假红。判据改用跨行匹配，语义不变：索引必须走原子写。 */
    assert.match(recordRunBody, /write_json_atomic\(\s*&history_path,/, 'record_run 写索引必须走 write_json_atomic');
    // 路径穿越：runId 直接当文件名，必须净化
    assert.match(scheduledTask, /fn sanitize_run_id\(/, 'runId 必须净化（它会被拼成文件名）');
    assert.match(scheduledTask, /sanitize_run_id\(&run\.run_id\)/);
});

test('③ running 的状态必须在三处都是真的（list JSON / 落盘后再清 / 触发即占位）', () => {
    // a. to_json 显式补 running，且 running 仍是瞬态字段（不落盘）
    assert.match(scheduledTask, /map\.insert\("running"\.into\(\)/,
        'to_json 必须显式 insert running（否则前端等不到这个键）');
    assert.match(scheduledTask, /#\[serde\(default, skip_serializing\)\]\s*pub running: bool,/,
        'running 仍必须是 skip_serializing（瞬态字段不进 global-scheduled-tasks.json）');

    // b. 先落盘、后清 running
    const pruneAt = recordRunBody.indexOf('prune_run_details(&dir, &history)');
    const clearAt = recordRunBody.indexOf('t.running = false');
    assert.ok(pruneAt >= 0 && clearAt >= 0, 'record_run 里应同时有裁剪与清 running');
    assert.ok(pruneAt < clearAt,
        'running 必须在记录落盘（prune 之后）才清：界面见 false 就停轮询，早清 = 刚跑完那次再也刷不出来');
    // 任务已被删除时不得复活状态目录
    assert.match(recordRunBody, /if !tasks\.iter\(\)\.any\(\|t\| t\.id == task_id\) \{\s*return;/,
        '任务已被删除时 record_run 必须直接收手，否则 create_dir_all 会把目录复活');

    // c. 触发即占位：先 try_start（同步 claimed）再 spawn
    const trig = scheduledApi.slice(scheduledApi.indexOf('pub async fn trigger'));
    const tryAt = trig.indexOf('try_start(&form.task_id)');
    const spawnAt = trig.indexOf('execute_scheduled_task(');
    assert.ok(tryAt >= 0 && spawnAt >= 0, 'trigger 必须先 try_start 再 spawn');
    assert.ok(tryAt < spawnAt, 'try_start 必须在 spawn 之前（同步占位，200 返回即 running=true）');
    assert.match(trig, /execute_scheduled_task\(state_clone, task_id, task, true\)/, 'trigger 走 claimed=true');
    const runnerSig = scheduledRunner.match(/pub async fn execute_scheduled_task\([^)]*\)/);
    assert.ok(runnerSig && /claimed: bool/.test(runnerSig[0]), 'execute_scheduled_task 必须有 claimed 参数');
    assert.match(scheduledRunner, /if !claimed && !state\.scheduled_scheduler\.try_start\(&task_id\)\.await/,
        'claimed=true 时不得重复占位（否则触发的那次永远不会真跑）');
    // 调度器那条路仍然是自己占位
    // 【2026-12-30 codereview】允许 rustfmt 把实参折成多行：契约要锁的是「传 false」这个
    // 语义，不是源码排版。旧正则按单行字面量匹配，cargo fmt 一折行就误报成回归。
    assert.match(scheduledDriver, /execute_scheduled_task\(\s*state_clone,\s*task_id,\s*task_clone,\s*false,?\s*\)/,
        '调度器 tick 仍走 claimed=false（自己 try_start）');
});

test('④ 运行态标记 running 必须有兜底复位（否则任务永久卡「运行中」且再也不跑）', () => {
    assert.match(scheduledTask, /pub async fn clear_running\(/, '调度器要提供幂等复位入口');
    assert.match(scheduledRunner, /struct RunningGuard/, 'scheduled_runner 必须有 Drop 守卫兜 panic / 提前 return');
    const disarm = scheduledRunner.split('running_guard.disarm()').length - 1;
    assert.equal(disarm, 2, '两条 record_run 出口都要解除守卫（未配模型 + 正常结束），实测 ' + disarm);
    assert.match(scheduledRunner, /impl Drop for RunningGuard/, '守卫必须靠 Drop 生效，不能靠后续语句');
});

test('⑤ lastResult 保持答复正文前 500 字（旧口径），不得换成摘要', () => {
    // 两个界面直接吃这个字段：移动端「结果」页签整段渲染它；桌面端任务卡靠
    // lastResult.indexOf('[GOAL_ACHIEVED]') 上色（标记在 160 字之后会漏判）。
    assert.match(recordRunBody, /let last_result_text = if run\.answer\.trim\(\)\.is_empty\(\)/,
        '答复为空（中断/出错）时退回 summary：错误原因只写在 summary 里');
    assert.match(recordRunBody, /run\.answer\.clone\(\)[\s\S]{0,120}?task\.last_result = Some\(last_result_text\.chars\(\)\.take\(500\)\.collect\(\)\)/,
        'lastResult 必须是答复正文前 500 字，不能是 summary（160 字）');
    assert.ok(!/task\.last_result = Some\(run\.summary\.chars\(\)\.take\(500\)\.collect\(\)\)/.test(recordRunBody),
        '反例锁：lastResult 不得直接取 summary');
});
