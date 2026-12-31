'use strict';
/**
 * 【codereview 2026-12-17】技能二级面板 + 定时任务页二级面板的**跨页隔离**契约。
 *
 * ── 缺陷机制（本次 review 实测发现的 P0）──────────────────────────────
 * 定时任务页（app-automation.js）的二级面板为了复用聊天页同一套样式与渲染，带了
 * **完全相同**的类名（`.plus-submenu-skills` / `.skill-pick-option` /
 * `.plus-submenu-connectors` / `.conn-pick-option` / `.computer-selector` …），
 * 而两页处在**同一个文档**里（app-bootstrap.js 把 chat.html 与 automation.html
 * 都注进 index.html）。聊天页的 picker 全部用 `$(document).on(类名, …)` 委托，
 * 于是任务表单里的搜索框一打字、选项一点，聊天页的处理器就被触发：
 *   · 用**聊天会话的**选集 / 技能缓存重画任务面板；
 *   · 把技能 chip 挂到**聊天输入框**上（用户点的是定时任务）；
 *   · 任务级电脑控制开关的点击会连带把当前**聊天会话**的 computerUse 置为 true
 *     —— 用户只想给某个定时任务开电脑控制，结果当前对话也交出了键鼠。
 *
 * ── 钉死的契约 ────────────────────────────────────────────────────────
 *  1) 聊天页三个 picker 的每个 document 级委托都必须先过任务级闸（isTaskLevel）。
 *  2) 聊天页 render / renderLabel 必须排除任务级 DOM（不得用聊天状态覆盖任务标签）。
 *  3) 定时任务页：触发器不得命中「父菜单自动收起」（否则面板瞬灭），
 *     连接器「未设置 = 全部可用」必须看得见且有出口回到全开。
 *  4) 内核：taskId 先校验再落盘（路径穿越）、contextLength 可用且 scheduler 真接。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const UI = path.join(ROOT, 'gourd-work', 'desktop', 'ui');
const CORE = path.join(ROOT, 'gourd-work', 'core', 'src');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

const skillJs = read(path.join(UI, 'js', 'app-skill-picker.js'));
const connJs = read(path.join(UI, 'js', 'app-connector-picker.js'));
const computerJs = read(path.join(UI, 'js', 'app-computer-use.js'));
const automationJs = read(path.join(UI, 'js', 'app-automation.js'));
const chatHtml = read(path.join(UI, 'chat.html'));
const automationHtml = read(path.join(UI, 'automation.html'));
const bootstrap = read(path.join(UI, 'js', 'app-bootstrap.js'));
const scheduledApi = read(path.join(CORE, 'server', 'scheduled_api.rs'));
const scheduledTask = read(path.join(CORE, 'scheduled_task.rs'));

/* ───────────── 前提：两页确实同处一个文档 ───────────── */

test('前提：chat.html 与 automation.html 由同一份 bootstrap 注入同一外壳', () => {
    assert.match(bootstrap, /'\/chat\.html'/);
    assert.match(bootstrap, /'\/automation\.html'/);
    /* 【2026-12-17 用户拍板「整个对话框抽成公共的，三处共用一个组件」】
       骨架已收进 app-composer-dom.js，三处宿主各调一次。断言改读公共组件的真实产出：
       「聊天页有 + 菜单 / 任务页也有 + 菜单」这个前提不变，只是节点来源换了。 */
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    const welcome = composerDom.html(composerDom.CONFIGS.welcome);
    const chat = composerDom.html(composerDom.CONFIGS.chat);
    const auto = composerDom.html(composerDom.CONFIGS.auto);
    assert.match(welcome + chat, /class="plus-menu-wrap"/, '聊天页有 + 菜单');
    assert.match(auto, /class="plus-menu-wrap" id="autoPlusWrap"/, '定时任务页也有 + 菜单');
    // 任务级面板与聊天页**同一套类名**（现在由公共骨架保证）—— 类名相同正是污染能发生的原因
    assert.match(auto, /class="plus-submenu plus-submenu-skills" id="autoSkillPanel"/);
    assert.match(auto, /class="plus-submenu plus-submenu-connectors" id="autoConnectorPanel"/);
    // 骨架由 bootstrap 在加载应用脚本之前渲染（解析期抓 DOM 的模块等不起）
    assert.match(bootstrap, /GourdComposerDom\.mountAll\(\)/,
        'bootstrap 必须在 loadAppScripts 之前渲染 composer 骨架');
    assert.match(chatHtml, /data-composer="welcome"/);
    assert.match(chatHtml, /data-composer="chat"/);
});

/* ───────────── ① 聊天页技能面板：每个委托都必须过任务级闸 ───────────── */

test('① 技能面板：document 级委托全部先过 isTaskLevel（任务面板不得触发聊天页逻辑）', () => {
    assert.match(skillJs, /function isTaskLevel\(el\)/, '必须存在任务级判定');
    assert.match(skillJs, /closest\('#autoPlusWrap'\)/, '判定必须锚在任务页的 + 菜单容器上');

    // 三处委托（input / keydown×2 / click）都必须先 return
    const delegates = [
        /\$\(document\)\.on\('input', '\.plus-submenu-skills[\s\S]{0,120}?if \(isTaskLevel\(this\)\) return;/,
        /\$\(document\)\.on\('keydown', '\.plus-submenu-skills \.plus-submenu-search-input'[\s\S]{0,160}?if \(isTaskLevel\(this\)\) return;/,
        /\$\(document\)\.on\('keydown', '\.plus-submenu-skills \.skill-pick-option'[\s\S]{0,160}?if \(isTaskLevel\(this\)\) return;/,
        /\$\(document\)\.on\('click', '\.plus-submenu-skills \.skill-pick-option'[\s\S]{0,160}?if \(isTaskLevel\(this\)\) return;/,
    ];
    for (const rx of delegates) {
        assert.match(skillJs, rx, '漏掉任一处，任务表单里的搜索/点击都会串到聊天页：' + rx);
    }

    // plus:submenu-open 事件按 panelId 白名单，天然不碰任务面板（钉住别被改成宽泛匹配）
    assert.match(skillJs, /panelId !== 'welcomeSkillPanel' && panelId !== 'chatSkillPanel'/);
});

/* ───────────── ② 聊天页连接器面板 ───────────── */

test('② 连接器面板：委托过任务级闸，且 label 不得被聊天会话的选集覆盖', () => {
    assert.match(connJs, /function isTaskLevel\(el\)/);
    assert.match(connJs, /closest\('#autoPlusWrap'\)/);

    const delegates = [
        /\$\(document\)\.on\('input', '\.plus-submenu-connectors[\s\S]{0,120}?if \(isTaskLevel\(this\)\) return;/,
        /\$\(document\)\.on\('keydown', '\.plus-submenu-connectors \.plus-submenu-search-input'[\s\S]{0,160}?if \(isTaskLevel\(this\)\) return;/,
        /\$\(document\)\.on\('keydown', '\.plus-submenu-connectors \.conn-pick-option'[\s\S]{0,160}?if \(isTaskLevel\(this\)\) return;/,
        /\$\(document\)\.on\('click', '\.conn-pick-option'[\s\S]{0,160}?if \(isTaskLevel\(this\)\) return;/,
    ];
    for (const rx of delegates) {
        assert.match(connJs, rx, '漏掉任一处，任务级连接器选择会写进聊天会话：' + rx);
    }

    // 【P0】`[data-submenu$="ConnectorPanel"]` 会命中 #autoConnectorBtn（同样以
    // ConnectorPanel 结尾），聊天页每次 render() 都会用会话选集数覆盖任务级标签。
    // 判据必须与上面四处委托**同一个** isTaskLevel 守卫 —— 单写一个
    // `.not('#autoConnectorBtn')` 等于多一份判据：任务页换 id 时它会静默失效。
    const renderLabel = connJs.slice(
        connJs.indexOf('function renderLabel()'),
        connJs.indexOf('function render()'));
    assert.ok(renderLabel.length > 0, 'renderLabel 必须存在');
    assert.match(renderLabel, /\$\('\.plus-submenu-trigger\[data-submenu\$="ConnectorPanel"\]'\)\.each\(/,
        'renderLabel 仍按面板后缀找触发器');
    const guardAt = renderLabel.indexOf('if (isTaskLevel(this)) return;');
    const writeAt = renderLabel.indexOf('toggleClass');
    assert.ok(guardAt > 0 && guardAt < writeAt,
        'label 写入前必须先过任务级闸，否则两个语义不同的数字互相覆盖');
});

/* ───────────── ③ 聊天页电脑控制开关（风险最高） ───────────── */

test('③ 电脑控制：任务级开关绝不能改写聊天会话（render 与点击都要排除）', () => {
    assert.match(computerJs, /function isTaskLevel\(el\)/);
    assert.match(computerJs, /closest\('#autoComputerSelector'\)/);

    // render：用聊天会话状态覆盖任务级开关显示
    assert.match(computerJs,
        /\$\('\.computer-selector'\)\.each\(function \(\) \{\s*if \(isTaskLevel\(this\)\) return;/,
        'render 必须跳过任务级开关，否则聊天会话状态会覆盖任务级显示');

    // click：点任务级开关会连带 apply(true) → 把当前聊天会话的 computerUse 落盘
    const clickDelegate = computerJs.slice(computerJs.indexOf("$(document).on('click', '.computer-selector-current'"));
    assert.ok(clickDelegate.length > 0, '点击委托必须存在');
    const guardAt = clickDelegate.indexOf('if (isTaskLevel(this)) return;');
    const stopAt = clickDelegate.indexOf('e.stopPropagation()');
    assert.ok(guardAt > 0 && guardAt < stopAt,
        '点击委托必须先排除任务级开关 —— 否则给定时任务开电脑控制会顺带把当前对话也交出键鼠');

    // 公共层缺席时仍然 fail-closed（不得因为加了任务级分支而放宽）
    assert.match(computerJs, /拒绝静默开启电脑控制/);
});

/* ───────────── ④ 定时任务页：触发器不得被父菜单自动收起 ───────────── */

test('④ 定时任务页：触发器点击不得命中父菜单自动收起（否则二级面板瞬灭）', () => {
    // 两个委托都挂在 #automationView 上且选择器重叠（.plus-menu-item 同时匹配触发器），
    // 不排除的话面板刚展开，下一帧父菜单就被摘掉 open。
    assert.match(automationJs,
        /\$view\.on\('click', '#autoPlusWrap \.plus-menu-item:not\(\.plus-submenu-trigger\)'/,
        '父菜单自动收起必须排除 .plus-submenu-trigger');
    // 对照：app-ui.js 的聊天页本来就是这么写的（两页必须同口径）
    const appUi = read(path.join(UI, 'js', 'app-ui.js'));
    assert.match(appUi, /\.plus-menu-item:not\(\.plus-submenu-trigger\)/);
});

/* ───────────── ⑤ 定时任务页：连接器面板与聊天页一致，选集口径 fail-closed ───────────── */

test('⑤ 定时任务连接器：面板与聊天页完全一致，未选一律「一个都不给」', () => {
    /* 【2026-12-17 用户拍板「两页完全一致，统一按照对话的那个，定时任务的太丑了」】
       任务页连接器面板原先比聊天页多两样：顶部状态说明行 + footer 的「全部可用」按钮。
       骨架收进公共组件后两页同一份，这两样一并移除 —— 面板形态与聊天页逐字相同。
       ⚠【2026-12-23 用户报障】语义同时收敛为**两态**：「未设置」不再等于「内核放行全部
       已启用连接器」（那正是「创建时一个都没选、执行时全部已启用连接器全被选中」的根因），
       null 与 [] 都是「一个连接器都不给」，前端永远发显式数组，内核 scheduled_runner 同口径
       fail-closed。 */
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    const auto = composerDom.html(composerDom.CONFIGS.auto);
    const welcome = composerDom.html(composerDom.CONFIGS.welcome);
    // 面板骨架与聊天页同构：heading / search / list / footer(管理入口)，无多余节点
    assert.ok(auto.includes('id="autoConnectorPanel"'), '任务页必须有连接器面板');
    assert.doesNotMatch(auto, /id="autoConnectorHint"/, '说明行已按用户要求移除');
    assert.doesNotMatch(auto, /id="autoConnectorAllBtn"/, '「全部可用」按钮已按用户要求移除');
    // 面板内部结构必须与聊天页逐字一致（同一份骨架函数产出，只是 id 前缀不同）
    const strip = h => h.replace(/auto|welcome/g, 'X');
    const panelOf = h => /<section class="plus-submenu plus-submenu-connectors"[\s\S]*?<\/section>/.exec(h)[0];
    assert.equal(strip(panelOf(auto)), strip(panelOf(welcome)),
        '任务页连接器面板骨架必须与聊天页逐字一致（仅 id 前缀不同）');
    // 死代码不得残留（节点没了，渲染函数与点击委托也必须一并删掉）
    assert.doesNotMatch(automationJs, /renderAutoConnectorHint|autoConnectorHint/, '说明行渲染函数必须已删除');
    assert.doesNotMatch(automationJs, /autoConnectorAllBtn/, '「全部可用」委托必须已删除');
    // label 仍须随选集刷新（与聊天页同口径：按触发器内第一个 span 定位）
    assert.match(automationJs, /var \$btn = \$\('#autoConnectorBtn'\);/);
    assert.match(automationJs, /var \$label = \$btn\.children\('span'\)\.first\(\);/,
        '任务页 label 必须按触发器内 span 定位（公共骨架不为此单独留 id）');
    // 管理入口委托仍须收窄到带 data-skills-view 的按钮
    assert.match(automationJs, /'#autoPlusWrap \.plus-submenu-manage\[data-skills-view\]'/);

    // 两态落盘口径：永远发显式数组，不得再把「未设置」发成 null（全开旧口径已废止）
    assert.match(automationJs, /mcpServers: JSON\.stringify\(Array\.isArray\(formState\.mcpServers\) \? formState\.mcpServers : \[\]\)/);
    assert.doesNotMatch(automationJs, /mcpServers: Array\.isArray\(formState\.mcpServers\) \? JSON\.stringify\(formState\.mcpServers\) : null/,
        '不得再把「未设置」发成 null（那会让执行会话放行全部已启用连接器）');
    assert.match(automationJs, /formState\.mcpServers = Array\.isArray\(x\.mcpServers\) \? x\.mcpServers\.slice\(\) : \[\];/,
        '编辑回填必须把历史任务的 null 归一成空选集（与内核 fail-closed 同口径）');
});

/* ───────────── ⑥ 内核：taskId 形态闸（路径穿越） ───────────── */

test('⑥ scheduled/update：taskId 必须先过形态闸与存在性校验，再落盘附件', () => {
    assert.match(scheduledApi, /fn valid_task_id\(id: &str\)/, '必须有 taskId 形态闸');
    assert.match(scheduledApi, /!id\.contains\("\.\."\)/);
    assert.match(scheduledApi, /!id\.contains\('\/'\)/);
    assert.match(scheduledApi, /!id\.contains\('\\\\'\)/);
    assert.match(scheduledApi, /!id\.contains\(':'\)/, 'Windows 盘符冒号同样要挡');

    // update 里：校验必须在真实落盘调用之前（注释里提到函数名不算）
    const updateBody = scheduledApi.slice(
        scheduledApi.indexOf('pub async fn update('),
        scheduledApi.indexOf('/// 表单提交体：文本字段走 `FlexBody`'));
    const guardAt = updateBody.indexOf('if !valid_task_id(&form.task_id)');
    const existsAt = updateBody.indexOf('scheduled_scheduler.get(&form.task_id).await.is_none()');
    const saveAt = updateBody.indexOf('save_task_attachments(&state, &form.task_id, &files)');
    assert.ok(guardAt > 0, 'update 必须校验 taskId 形态');
    assert.ok(existsAt > guardAt, '存在性校验必须在形态闸之后');
    assert.ok(saveAt > 0, 'update 必须真的调用附件落盘');
    assert.ok(saveAt > existsAt, '附件落盘必须发生在两项校验之后（否则 404 时字节已写进孤儿目录）');
});

/* ───────────── ⑦ 内核：contextLength 必须真的可用 ───────────── */

test('⑦ contextLength：不能声明成 Option<i64>（空串会让整包 400），且 scheduler 必须真接', () => {
    // 【P0】serde_urlencoded 对 Option<T> 一律 visit_some，「未设置」发的空串 parse::<i64> 必失败
    assert.doesNotMatch(scheduledApi, /pub context_length: Option<i64>/,
        'Option<i64> 会让「未设置上下文长度」这个默认态直接 400');
    assert.match(scheduledApi, /pub context_length: Option<String>/);
    assert.match(scheduledApi, /fn parse_context_length_field\(/);
    assert.match(scheduledApi, /v\.parse::<i64>\(\)\.map\(Some\)/);

    // scheduler.update 此前根本没有这个分支 —— patch 被静默丢弃
    const updateFn = scheduledTask.slice(
        scheduledTask.indexOf('pub async fn update('),
        scheduledTask.indexOf('/// Remove (cancel) a task'));
    assert.match(updateFn, /contextLength/, 'scheduler.update 必须真的处理 contextLength');
    assert.match(updateFn, /next_context_length/);
});

/* ───────────── ⑧ 内核：非法字段不得让任务停在「改了一半」的状态 ───────────── */

test('⑧ scheduler.update：非法字段的校验必须前置（失败时任务一个字节都不变）', () => {
    const updateFn = scheduledTask.slice(
        scheduledTask.indexOf('pub async fn update('),
        scheduledTask.indexOf('/// Remove (cancel) a task'));
    const lockAt = updateFn.indexOf('let mut tasks = self.tasks.lock().await');
    const mcpAt = updateFn.indexOf('let next_mcp_servers');
    const ctxAt = updateFn.indexOf('let next_context_length');
    assert.ok(mcpAt > 0 && ctxAt > 0, '两个字段都必须先解析出目标值');
    assert.ok(mcpAt < lockAt && ctxAt < lockAt,
        '校验必须发生在拿锁改任务之前 —— 边改边校验会让内存里的任务停在半应用状态');

    // 旧写法（校验散在赋值之后）不得复活
    assert.doesNotMatch(updateFn, /Some\(v\) => match serde_json::from_value::<Option<Vec<String>>>\(v\.clone\(\)\) \{\s*Ok\(names\) => task\.mcp_servers = names,\s*Err\(_\) => return false,/);
});

test('⑧b 新附件同名覆盖旧字节后，不得被 keep 清单清理误删（数据丢失）', () => {
    const updateFn = scheduledTask.slice(
        scheduledTask.indexOf('pub async fn update('),
        scheduledTask.indexOf('/// Remove (cancel) a task'));
    assert.match(updateFn, /let incoming_paths: Vec<String>/, '必须先取出本次新传路径');
    /* 同名判定必须按**文件系统等价口径**（`same_path`），不能按字节串相等：
       NTFS 大小写不敏感（Report.txt 与 report.txt 是同一个文件），Windows 还会丢掉
       尾随点与空格。旧写法 `n == &p` 在这些情况下判不等 → 旧记录被 remove_file 删掉，
       而新传的同名文件在磁盘上正是同一个 —— 清单留着一条指向已删除文件的记录。
       这里钉的是「跳过本次新传的同名路径」这个行为，不是某一种比较写法。 */
    assert.match(updateFn, /let same_path = \|a: &str, b: &str\| -> bool/,
        '同名判定必须抽成 same_path（按文件系统等价口径，而非字节串相等）');
    /* 花括号体必须容忍 rustfmt 折行：真实代码是
       `if incoming_paths.iter().any(...) {\n    continue;\n}`，
       写死单行 `{ continue; }` 会在 rustfmt 折行后假红。 */
    assert.match(updateFn, /if incoming_paths\.iter\(\)\.any\(\|n\| same_path\(n, &p\)\) \{\s*continue;/,
        '删除旧附件前必须跳过本次新传的同名路径');
    assert.match(updateFn, /if kept\.iter\(\)\.any\(\|k\| same_path\(k, &p\)\) \{\s*continue;/,
        '保留清单也必须用同一口径判同名，否则大小写不同的保留项会被误删');
});
