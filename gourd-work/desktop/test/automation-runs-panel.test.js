/**
 * 定时任务「右侧栏运行记录」契约回归（2026-12-16）。
 *
 * ── 用户需求原话 ──────────────────────────────────────────────────────────
 * 「现在定时任务的右侧栏展示的还是任务对话那种，并且所有会话展示在一个会话内容区，
 *  我想让你改成 workbuddy 这种，右侧展示执行记录，然后点击可以展示对应的执行记录
 *  内容，而且 workbuddy 每次定时任务执行后好像能携带上次执行的结果」
 *
 * ── 本锁钉什么 ────────────────────────────────────────────────────────────
 *  ① DOM：右栏四件套（面板 / 标题 / 返回 / 内容区）在 automation.html 里静态存在且 id 唯一。
 *  ② **返回按钮必须有可见内容**：codereview 时它是个空 `<button hidden></button>` ——
 *     26×26 的透明空方块，用户根本看不出那里能点（详情态出不来 = 记录点进去就回不了列表）。
 *  ③ 数据源口径：`/web/chat/loop/history`（索引）与 `/web/chat/loop/run`（单次详情）
 *     在前端必须走 GET，在内核必须注册为 get 路由（POST 打进去 405）。
 *  ④ 列表只搬索引：索引记录不得再塞答复全文（`result` 恒为空串），正文只在详情里。
 *  ⑤ 注入面：运行记录的每个字段进 DOM 前必须过 escapeHtml / renderMd，
 *     不得把 `x.summary` / `x.answer` 直接拼进 HTML（模型输出是不可信输入）。
 *  ⑥ 内核侧：一次执行必须同时落「索引 + 详情」两份，且索引有上限、详情跟着裁
 *     （否则 runs/ 无上限增长）；running 标记漏复位的兜底（RunningGuard）不得被删掉。
 *  ⑦ i18n：本页用到的 automation.runs.* 键在 12 份语言包里都存在且非空
 *     （缺键时 getMessage 会把裸键名盖到界面上）。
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
const loopApi = read(path.join(CORE, 'server', 'loop_api.rs'));
const loopTask = read(path.join(CORE, 'loop_task.rs'));
const loopRunner = read(path.join(CORE, 'server', 'loop_runner.rs'));
const serverMod = read(path.join(CORE, 'server', 'mod.rs'));

test('① 右栏四件套在 automation.html 里静态存在且 id 唯一', () => {
    for (const id of ['autoRunsPanel', 'autoRunsBack', 'autoRunsTitle', 'autoRunsBody', 'autoRunsClose']) {
        assert.equal(html.split('id="' + id + '"').length - 1, 1, '#' + id + ' 必须恰好出现一次');
    }
    assert.match(html, /<aside class="auto-runs-panel" id="autoRunsPanel">/, '右栏是 aside.auto-runs-panel');
    // 无选中任务时整栏隐藏（主区回退单栏），不能常驻占位
    assert.match(css, /\.auto-runs-panel\s*\{[^}]*display:\s*none/, '默认隐藏');
    assert.match(css, /\.auto-runs-panel\.show\s*\{\s*display:\s*flex/, '.show 才显示');
});

test('② 返回按钮不得是空按钮（codereview 修复：空方块 = 详情态回不去列表）', () => {
    const m = html.match(/<button class="auto-runs-back"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(m, '必须存在 #autoRunsBack');
    const inner = m[1].trim();
    assert.ok(inner.length > 0, '返回按钮内部必须有可见内容（图标或文案），否则就是 26×26 的空白块');
    assert.match(inner, /<svg[\s\S]*<\/svg>/, '返回按钮要有箭头图标');
    assert.match(m[0], /data-i18n-title="settings\.common\.back"/, '返回按钮要有本地化可读名（aria-label）');
});

test('③ history / run 两个端点在前后端都必须是 GET', () => {
    // 前端：api() 把 list/get/history/run 归到 GET（POST 打 @Get 映射会 405）
    const isGet = js.match(/var isGet = ([^;]+);/);
    assert.ok(isGet, 'api() 必须有 GET/POST 分流');
    for (const action of ['list', 'get', 'history', 'run']) {
        assert.ok(isGet[1].includes("'" + action + "'"), action + " 必须走 GET");
    }
    // 内核路由
    assert.match(serverMod, /\.route\("\/web\/chat\/loop\/history",\s*get\(loop_api::history\)\)/);
    assert.match(serverMod, /\.route\("\/web\/chat\/loop\/run",\s*get\(loop_api::run\)\)/);
    // 处理函数存在且都要求 taskId
    assert.match(loopApi, /pub async fn history\(/);
    assert.match(loopApi, /pub async fn run\(/);
    assert.match(loopApi, /"running": task\.running/, 'history 必须回 running，右栏才能插「运行中」占位卡');
});

test('④ 索引只搬摘要、正文只在详情：record_run 两份落盘 + 详情跟着索引裁', () => {
    assert.match(loopTask, /result: String::new\(\)/, '新记录不得把答复全文塞回索引');
    assert.match(loopTask, /runs_dir\.join\(format!\("\{\}\.json", sanitize_run_id\(&run\.run_id\)\)\)/, '详情落 runs/<runId>.json');
    assert.match(loopTask, /fn prune_run_details\(/, '被挤出索引的详情文件必须同步删除');
    assert.match(loopTask, /prune_run_details\(&dir, &history\)/, 'record_run 必须调用裁剪');
    assert.match(loopTask, /let drop_n = history\.len\(\) - MAX_RUN_HISTORY;/, '索引必须有上限');
    assert.match(loopTask, /fn write_json_atomic\(/, 'history.json 必须原子写（截断=全部记录丢失）');
    // 路径穿越：runId 直接当文件名，必须净化
    assert.match(loopTask, /fn sanitize_run_id\(/);
    assert.match(loopTask, /sanitize_run_id\(run_id\)|sanitize_run_id\(&run_id\)|sanitize_run_id\(&run\.run_id\)/);
});

test('⑤ 运行态标记 running 必须有兜底复位（否则任务永久卡「运行中」且再也不跑）', () => {
    assert.match(loopTask, /pub async fn clear_running\(/, '调度器要提供幂等复位入口');
    assert.match(loopRunner, /struct RunningGuard/, 'loop_runner 必须有 Drop 守卫兜 panic / 提前 return');
    const disarm = loopRunner.split('running_guard.disarm()').length - 1;
    assert.equal(disarm, 2, '两条 record_run 出口都要解除守卫（未配模型 + 正常结束），实测 ' + disarm);
    assert.match(loopRunner, /impl Drop for RunningGuard/, '守卫必须靠 Drop 生效，不能靠后续语句');
});

test('⑥ 运行记录进 DOM 前必须过转义：模型输出是不可信输入', () => {
    // 列表项：时间 / 迭代 / 状态 / 摘要 / 耗时 全部 escapeHtml
    for (const field of ['formatRunTime(', 'runStatusLabel(status)', 'summary', 'formatRunDuration(']) {
        const re = new RegExp('escapeHtml\\([^)]*' + field.replace(/[()]/g, '\\$&'));
        assert.match(js, re, field + ' 必须过 escapeHtml');
    }
    // 详情：答复正文走 renderMd（内部 gourdSanitizeHtml），其余字段 escapeHtml
    assert.match(js, /renderMd\(answer\)/, '详情答复按聊天页同一套 Markdown 渲染');
    assert.match(js, /escapeHtml\(x\.error \|\| t\('automation\.runs\.no_result'\)\)/);
    assert.match(js, /escapeHtml\(prompt\)/, '任务指令要转义（它是纯文本不是 Markdown）');
    // 反例锁：不得出现裸拼 summary / answer 的旧写法
    assert.ok(!/\+ summary \+/.test(js), '不得把摘要裸拼进 HTML');
    assert.ok(!/\+ answer \+/.test(js), '不得把答复正文裸拼进 HTML');
});

test('⑦ 点击任务卡看运行记录 = 开右栏，不再跳聊天页（详情里的「在对话中查看」才跳）', () => {
    assert.match(js, /action === 'runs'[\s\S]{0,200}selectTaskForRuns\(/, '「运行记录」按钮必须开右栏');
    assert.match(js, /\$view\.on\('click', '\.auto-task-item'/, '点任务卡本体也开右栏');
    // 唯一允许的 openSessionById 调用点在详情里的「在对话中查看」按钮
    const opens = js.split('window.openSessionById(').length - 1;
    assert.equal(opens, 1, 'openSessionById 只允许出现在详情里那一处，实测 ' + opens);
    assert.match(js, /#autoRunOpenChat[\s\S]{0,600}window\.openSessionById\(/, '它必须挂在 #autoRunOpenChat 上');
    // 详情里还要能返回列表
    assert.match(js, /\$view\.on\('click', '#autoRunsBack'/, '返回按钮必须有处理器');
    // 轮询：任务运行中才轮询，离开视图必须停（否则去了聊天页还每 4s 打一次 loop/history）
    assert.match(js, /function stopRunsPoll\(/);
    assert.match(js, /closeAutomation\(\)[\s\S]{0,400}stopRunsPoll\(\)/, '离开定时任务视图必须停轮询');
});

/**
 * ⑨ codereview 2026-12-17：三条「界面看到的状态必须是真的」不变式。
 *
 *  a. `running` 必须进 loop/list 的 JSON。derive 上它是 `skip_serializing`（瞬态字段不落盘），
 *     serde 那条路把它整个丢掉 → 前端 `x.running` 恒为 undefined → 任务卡的「运行中」状态
 *     与 `.auto-task-dot.running` / `.auto-task-status.running` 两条 CSS 全是死分支：右栏正
 *     显示「运行中」占位卡，旁边那张卡却写着「就绪」。所以 to_json 必须显式补回（落盘不变）。
 *  b. `record_run` 必须**先落盘、后清 running**。界面见 running=false 就把这轮列表当最终态并
 *     停掉轮询 —— 若那一刻记录还没落盘，刚跑完的这次执行就再也刷不出来。
 *  c. 手动触发必须在 HTTP 处理器里同步 try_start（claimed=true），不能等 spawn 出去的执行体：
 *     200 一返回界面就立刻拉 /loop/history，晚那一步拿到 running=false → 占位卡不出现 +
 *     轮询被停 → 用户点了「手动触发」右栏一动不动。
 */
test('⑨ running 的状态必须在三处都是真的（list JSON / 落盘后再清 / 触发即占位）', () => {
    // a. to_json 显式补 running，且不得因此把 running 写进磁盘
    assert.match(loopTask, /map\.insert\("running"\.into\(\)/,
        'to_json 必须显式 insert running（否则前端等不到这个键）');
    assert.match(loopTask, /#\[serde\(default, skip_serializing\)\]\s*pub running: bool,/,
        'running 仍必须是 skip_serializing（瞬态字段不进 global-loop-tasks.json）');

    // b. 先落盘、后清 running（在 record_run 函数体内比顺序）
    const rec = loopTask.slice(loopTask.indexOf('pub async fn record_run'), loopTask.indexOf('pub async fn history'));
    assert.ok(rec.length > 0, '找不到 record_run');
    const pruneAt = rec.indexOf('prune_run_details(&dir, &history)');
    const clearAt = rec.indexOf('t.running = false');
    assert.ok(pruneAt >= 0 && clearAt >= 0, 'record_run 里应同时有裁剪与清 running');
    assert.ok(pruneAt < clearAt, 'running 必须在记录落盘（prune 之后）才清：界面见 false 就停轮询');
    // 任务已被删除时不得复活状态目录
    assert.match(rec, /if !tasks\.iter\(\)\.any\(\|t\| t\.id == task_id\) \{\s*return;/,
        '任务已被删除时 record_run 必须直接收手，否则 create_dir_all 会把目录复活');

    // c. 触发即占位
    const trig = loopApi.slice(loopApi.indexOf('pub async fn trigger'));
    const tryAt = trig.indexOf('try_start(&form.task_id)');
    const spawnAt = trig.indexOf('execute_loop_task(');
    assert.ok(tryAt >= 0 && spawnAt >= 0, 'trigger 必须先 try_start 再 spawn');
    assert.ok(tryAt < spawnAt, 'try_start 必须在 spawn 之前（同步占位，200 返回即 running=true）');
    assert.match(trig, /execute_loop_task\(state_clone, task_id, task, true\)/, 'trigger 走 claimed=true');
    const runnerSig = loopRunner.match(/pub async fn execute_loop_task\([^)]*\)/);
    assert.ok(runnerSig && /claimed: bool/.test(runnerSig[0]), 'execute_loop_task 必须有 claimed 参数');
    assert.match(loopRunner, /if !claimed && !state\.loop_scheduler\.try_start\(&task_id\)\.await/,
        'claimed=true 时不得重复占位（否则触发的那次永远不会真跑）');
    // 调度器那条路仍然是自己占位
    const driver = read(path.join(CORE, 'server', 'loop_driver.rs'));
    assert.match(driver, /execute_loop_task\(state_clone, task_id, task_clone, false\)/,
        '调度器 tick 仍走 claimed=false（自己 try_start）');

    // d. 前端：running 翻转时把左侧任务卡刷一遍（否则卡片会停在「运行中」/「就绪」不动）
    assert.match(js, /runsLastRunning/, '需要记录上一次 running 才能识别翻转');
    assert.match(js, /runningNow[\s\S]{0,200}showList\(\)/, 'running 翻转必须刷新任务卡');
});

test('⑧ automation.runs.* 的键在 12 份语言包里都存在且非空', () => {
    const used = new Set();
    const rx = /automation\.runs\.[a-z_]+/g;
    for (const src of [js, html]) {
        for (const m of src.match(rx) || []) used.add(m);
    }
    assert.ok(used.size >= 15, '至少要有列表/详情/状态三类键，实测 ' + used.size);

    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 12, '语言包必须是 12 份');
    for (const f of files) {
        const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const runs = (data.automation || {}).runs;
        assert.ok(runs, f + ' 缺 automation.runs 整块');
        for (const key of used) {
            const leaf = key.split('.').pop();
            const val = runs[leaf];
            assert.equal(typeof val, 'string', f + ' 缺键 ' + key);
            assert.ok(val.trim().length > 0, f + ' 的 ' + key + ' 是空串（界面上会显示空白）');
        }
    }
});

/**
 * ⑩ codereview 2026-12-17（第二轮）：老格式记录的「死点击」与不实陈述。
 *
 *  a. 老格式索引条目（本版本之前落的 history.json：只有 `result`，没有 runId）在列表里
 *     `data-run=""` → 旧点击处理器直接 `return`，用户点了没反应。而把它交给 /loop/run
 *     也不对：内核 `run_detail` 对空 runId 的退化路径取「最新一条」，点第 3 条却显示第 1 条。
 *     正确做法是本地展开（整段答复就在索引的 result 里），并给条目带上 data-idx 以便
 *     点击时从 runsCache 里取回那一条。
 *  b. 工具步骤只在新格式记录（runs/<runId>.json）里落过：老记录渲染成「本次执行没有
 *     工具调用」是不实陈述，整段要藏掉（移动端同口径）。
 */
test('⑩ 老格式记录（无 runId）不得是死点击，且不得谎称「没有工具调用」', () => {
    // a. 列表条目带 data-idx；点击处理器在没有 runId 时回取该条并本地展开
    assert.match(js, /data-idx="' \+ \(idx \|\| 0\)/, '运行记录条目必须带 data-idx（老记录靠它回取原条目）');
    assert.match(js, /for \(var i = 0; i < runs\.length; i\+\+\) html \+= runItemHtml\(runs\[i\], i\);/,
        '列表必须把下标传给 runItemHtml，否则 data-idx 恒为 0');
    assert.match(js, /function openLegacyRunDetail\(row\)/, '必须存在老记录的本地展开入口');
    assert.match(js, /var rid = \$\(this\)\.attr\('data-run'\) \|\| '';[\s\S]{0,500}?isNaN\(idx\)[\s\S]{0,120}?openLegacyRunDetail\(rows\[idx\]\)/,
        '点击无 runId 的条目（非运行中占位卡）必须走本地展开，而不是静默 return');
    assert.match(js, /if \(runId === LEGACY_RUN_MARK\) return;/, '人工标记不得被当成真 runId 发请求');
    assert.match(js, /var LEGACY_RUN_MARK = '#local';/);

    // b. 工具步骤段只在有 runId 时渲染
    assert.match(js, /if \(x\.runId\) \{[\s\S]{0,200}?automation\.runs\.steps/,
        '工具步骤段必须挂在 x.runId 判定下（老记录没有 steps，写「没有工具调用」是不实陈述）');
});

/**
 * ⑪ codereview 2026-12-17（第三轮）：「离开本视图就停轮询」必须真的成立。
 *
 * closeAutomation() 只 stopRunsPoll() 一次 —— 停的是**当时已存在**的那个定时器。
 * 在途的 /loop/history 响应回来后仍会走 loadRuns 回调末尾的 scheduleRunsPoll() 重新挂上，
 * 而面板的 .show 在离开视图时并不会被清掉（openAutomation 还要靠它恢复右栏），
 * 于是用户已经在聊天页了，每 4 秒还在打一次 loop/history、并往隐藏的右栏写 DOM。
 * 锁：续轮询与重绘左侧列表都必须先判视图是否仍在前台。
 */
test('⑪ 离开定时任务视图后不得被在途响应重新挂上轮询', () => {
    const poll = js.slice(js.indexOf('function scheduleRunsPoll()'), js.indexOf('function markSelectedTaskCard()'));
    assert.ok(poll.length > 0, '找不到 scheduleRunsPoll');
    assert.match(poll, /\$\('#automationView'\)\.hasClass\('active'\)/,
        '轮询回调必须判视图是否仍在前台（面板 .show 离开视图时不清除，不能只判它）');

    const load = js.slice(js.indexOf('function loadRuns()'), js.indexOf('function runItemHtml('));
    assert.ok(load.length > 0, '找不到 loadRuns');
    assert.match(load, /var viewActive = \$\('#automationView'\)\.hasClass\('active'\);/,
        'loadRuns 回调必须先算出视图是否在前台');
    assert.match(load, /if \(viewActive && runsLastRunning !== null[\s\S]{0,80}?showList\(\)/,
        '视图已切走时不得重绘左侧任务列表');
    assert.match(load, /if \(runsCache\.running && viewActive\) scheduleRunsPoll\(\);/,
        '视图已切走时不得续上轮询（在途响应回来也不许重新挂定时器）');
});

/**
 * ⑫ codereview 2026-12-17（第四轮）：三种「失败」必须各自有正确收尾，不能一律盖一张
 * 永远重试不出来的错误页。
 *
 *  a. 404 任务已不存在：内核在「目标达成 / 跑满轮次」时会自动 remove 任务，连同
 *     `.gwork/loops/<taskId>/` 一起删掉 → `/loop/history` 回 404。这时右栏显示
 *     「运行记录加载失败」是误导（任务其实成功收尾了），必须收起右栏并按服务端刷新列表。
 *  b. 404 这一次执行已不存在：任务又跑了一次把最老一条挤出索引，`prune_run_details`
 *     随即删掉它的详情文件 → 点开那一条 `/loop/run` 回 404。必须退回列表重拉。
 *  c. 普通失败（网络抖动）且已经有列表：不得把列表整页换成错误页 —— 轮询此时已经停了，
 *     换掉就等于清空右栏，用户得手动再点一次任务卡。
 */
test('⑫ 两种 404 各自收尾、普通失败不清空已有列表', () => {
    const load = js.slice(js.indexOf('function loadRuns()'), js.indexOf('function runItemHtml('));
    assert.ok(load.length > 0, '找不到 loadRuns');
    assert.match(load, /if \(r && r\.code === 404\) \{[\s\S]{0,200}?closeRunsPanel\(\)[\s\S]{0,160}?showList\(\)/,
        'history 404（任务已不存在）必须收起右栏并按服务端刷新列表，而不是显示「加载失败」');
    assert.match(load, /var hasList = !!\(runsCache && runsCache\.runs && runsCache\.runs\.length\);/,
        '必须判断是否已经有列表');
    assert.match(load, /if \(!runsDetailRunId && !hasList\) \{/,
        '普通失败时已有列表不得被整页换成错误页（轮询已停，换掉等于清空右栏）');

    const detail = js.slice(js.indexOf('function openRunDetail(runId)'), js.indexOf('function renderRunDetail('));
    assert.ok(detail.length > 0, '找不到 openRunDetail');
    assert.match(detail, /r\.description \|\| ''\) === 'Task not found'/,
        '必须按内核 description 区分两种 404（Task not found / Run not found）');
    assert.match(detail, /var goneTask = [\s\S]{0,320}?closeRunsPanel\(\)[\s\S]{0,160}?showList\(\)/,
        '任务已不存在 → 收起右栏并刷新列表');
    assert.match(detail, /\} else \{[\s\S]{0,160}?runsDetailRunId = '';[\s\S]{0,160}?loadRuns\(\);/,
        '这一次执行已不存在 → 退回列表重拉一次（不是停在重试不出来的错误页）');
});

/**
 * ⑬ 内核 `lastResult` 必须保持旧口径（答复正文前 500 字），不得换成 160 字的摘要。
 *
 * 改用 `summary` 会同时打坏两处界面：移动端「结果」页签整段渲染它（500 字 → 160 字），
 * 桌面端任务卡靠 `lastResult.indexOf('[GOAL_ACHIEVED]')` 上色（标记在 160 字之后会漏判）。
 */
test('⑬ lastResult 保持答复正文前 500 字（旧口径），不得换成摘要', () => {
    const rec = loopTask.slice(loopTask.indexOf('pub async fn record_run'), loopTask.indexOf('pub async fn history'));
    assert.ok(rec.length > 0, '找不到 record_run');
    assert.match(rec, /let last_result_text = if run\.answer\.trim\(\)\.is_empty\(\)/,
        '答复为空（中断/出错）时退回 summary：错误原因只写在 summary 里');
    assert.match(rec, /run\.answer\.clone\(\)[\s\S]{0,120}?task\.last_result = Some\(last_result_text\.chars\(\)\.take\(500\)\.collect\(\)\)/,
        'lastResult 必须是答复正文前 500 字，不能是 summary（160 字）');
    assert.ok(!/task\.last_result = Some\(run\.summary\.chars\(\)\.take\(500\)\.collect\(\)\)/.test(rec),
        '反例锁：lastResult 不得直接取 summary');
});
