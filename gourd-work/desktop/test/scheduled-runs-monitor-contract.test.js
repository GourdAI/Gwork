'use strict';
/**
 * 【2026-12-18 契约锁】对话页右栏的「定时任务执行记录」分区。
 *
 * 背景：用户报障「右侧我记得上次说了根据我上次发的展示定时任务执行记录，现在怎么还是
 * 对话任务的那种」。查证结论 —— 定时任务的运行记录右栏只在左侧「定时任务」独立页做过
 * （2026-12-16），**对话页右栏从未接入**，不是被覆盖。本测试锁死新增分区的接线，防止
 * 再次被当成「本来就没有」而随手删掉。
 *
 * 锁的四件事：
 *   1. 骨架存在且默认 hidden（非执行会话不占位）；
 *   2. 脚本已进 APP_SCRIPTS，且排在 app-task-monitor.js **之后**（它包装其
 *      openTaskMonitor / setActiveSession）；
 *   3. 判定用 `/web/chat/scheduled/list` 的 `runtimeSessionId` 反查，不是靠会话 id 前缀猜
 *      （前缀是内核生成的实现细节，改了就会静默失配）；
 *   4. 老格式记录（无 runId）必须**本地展开**而不是把空 runId 交给 /scheduled/run
 *      —— 空 runId 会回「最新一条」，用户点第 3 条却看到第 1 条。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const read = (p) => fs.readFileSync(path.join(UI, p), 'utf8');

test('★ 骨架：右栏必须含执行记录分区，且默认 hidden', () => {
    const html = read('index.html');
    assert.match(html, /id="tmSecScheduledRuns"/, '右栏必须有 #tmSecScheduledRuns 分区');
    assert.match(html, /id="tmScheduledRunsBody"/, '分区必须有内容容器');
    /* 默认 hidden：非执行会话不得占位。属性必须写在 <section> 自身上，
       而不是靠 CSS —— 否则右栏一开就多出一块空标题。 */
    const sec = /<section[^>]*id="tmSecScheduledRuns"[^>]*>/.exec(html);
    assert.ok(sec, '必须能取到 section 开标签');
    assert.match(sec[0], /\bhidden\b/, '#tmSecScheduledRuns 必须默认带 hidden 属性');
});

test('★ 装载：脚本已登记，且必须在 app-task-monitor.js 之后', () => {
    const boot = read('js/app-bootstrap.js');
    const taskMon = boot.indexOf("'/js/app-task-monitor.js'");
    const scheduledRuns = boot.indexOf("'/js/app-scheduled-runs-monitor.js'");
    assert.ok(taskMon > 0, 'app-task-monitor.js 必须在装载列表里');
    assert.ok(scheduledRuns > 0, 'app-scheduled-runs-monitor.js 必须已登记进 APP_SCRIPTS');
    assert.ok(scheduledRuns > taskMon,
        'app-scheduled-runs-monitor.js 必须排在 app-task-monitor.js 之后（它包装其 openTaskMonitor）');
});

test('★ 判定：按 scheduled/list 的 runtimeSessionId 反查，不得靠 id 前缀猜', () => {
    const src = read('js/app-scheduled-runs-monitor.js');
    assert.match(src, /\/web\/chat\/scheduled\/list/, '必须走 /web/chat/scheduled/list 反查任务');
    assert.match(src, /runtimeSessionId\s*===\s*sid/, '必须用 runtimeSessionId 与当前会话 id 全等比对');
    /* 反向锁：不得出现「以 work- 开头就当作执行会话」这类脆弱判据。 */
    assert.doesNotMatch(src, /indexOf\(\s*['"]work-['"]\s*\)|startsWith\(\s*['"]work-/,
        '不得用会话 id 前缀判断是否为执行会话（内核生成的实现细节，会静默失配）');
});

test('★ 老格式记录：无 runId 必须本地展开，不得把空 runId 交给 /scheduled/run', () => {
    const src = code();
    assert.match(src, /if\s*\(\s*!runId\s*\)/, '必须显式处理空 runId');
    /* 空 runId 交给 /scheduled/run 会回「最新一条」——点 A 显示 B。 */
    assert.match(src, /rows\[idx\]/, '无 runId 时必须从本地 runsCache 按下标取那条记录');
    assert.match(src, /#local/, '本地展开必须有人工标记，避免再次发请求');
    /* 反例锁：`idx` 必须用 `>= 0` 显式比较。写成 `if (idx)` 会把第 0 条（老格式首条）
       当成 falsy 丢掉 —— 老格式任务的第一条记录直接点不开。 */
    assert.match(src, /idx >= 0 && rows\[idx\]/, 'idx 必须用 >= 0 显式比较（第 0 条不是 falsy）');
});

test('★ 竞态：会话切换后晚到的响应必须被丢弃', () => {
    const src = code();
    assert.match(src, /taskLookupSeq/, '反查任务必须有序号防护');
    assert.match(src, /seq\s*!==\s*taskLookupSeq/, '晚到的反查响应必须丢弃（否则 A 会话显示 B 任务的记录）');
    assert.match(src, /seq\s*!==\s*reqSeq/, '运行记录请求必须有序号防护');
    /* 【codereview 2026-12-18 · P1】序号只挡「被更新查询取代」，挡不住「查询发出后用户
       又切了会话、而没有新的 sync 被触发」。必须连当前会话一起比对，否则会把 B 任务的
       执行记录挂到 A 会话的右栏上。 */
    assert.match(src, /if \(sid !== currentSession\(\)\) \{ hide\(\); return; \}/,
        '反查响应回来时必须校验会话仍是发起时的那个（否则 A 会话显示 B 任务的记录）');
    assert.match(src, /if \(sid !== currentSession\(\)\) return;\s*hide\(\);/,
        'fail 分支同样要校验会话（否则一次网络抖动会把别的会话的面板清掉）');
});

/**
 * 【codereview 2026-12-18 · P0】响应回来时必须自己再判「视图还在对话页」。
 *
 * `deactivateSession()`（app-base.js:591）只把 `activeSessionId` 置 null，**不调
 * setActiveSession** → 「新建对话 → 回欢迎页」既不触发包装器、也不推进 taskLookupSeq；
 * 而 `currentSession()` 在 activeSessionId 为空时会**退回 `window.SESSION_ID`**（旧值），
 * 于是 `sid !== currentSession()` 这一关照样放行 → A 任务的记录在欢迎页右栏被画出来。
 */
test('★ 竞态：响应回来时必须校验视图仍在对话页（deactivateSession 不走包装器）', () => {
    const src = code();
    assert.match(src, /function isChatView\(\)/, '必须有 isChatView 判据（与 app-task-monitor 的 isWelcomePage 同源）');
    assert.match(src, /getElementById\('chatView'\)/, 'isChatView 必须看 #chatView 的 .active');
    const fn = between(src, 'function syncWithSession()', 'function bind()');
    /* 请求发出前、响应回来后各判一次 —— 只判一头挡不住「发出后在途期间回了欢迎页」。 */
    assert.match(fn, /if \(!isChatView\(\)\) \{ hide\(\); return; \}/,
        '发起反查前必须判视图（欢迎页不该发 loop 请求）');
    assert.match(fn, /if \(!isDrawerOpen\(\) \|\| !isChatView\(\)\) \{ hide\(\); return; \}/,
        '反查响应回来时必须再判一次视图与右栏（否则欢迎页会画出上一个任务的执行记录）');
});

/**
 * 【codereview 2026-12-18 · P1】转义不得退化成只转 `& < >` 的弱分支。
 *
 * 本模块有多处把内核下发的值拼进 `attr="..."`（data-run / title / aria-label）。
 * 弱分支漏了双引号 —— `runId` 或 `summary` 里一个 `"` 就能截断属性、注入 `onerror=`。
 * app-base.js 的 `escapeHtml` 是**顶层 function 声明**（不是 window 属性赋值），
 * 只读 `window.escapeHtml` 在部分装载形态下会取不到，故必须有全局标识符兜底 +
 * 含引号的手写兜底。
 */
test('★ 转义：esc() 不得漏掉双引号/单引号（值会进 attr="..."）', () => {
    const src = read('js/app-scheduled-runs-monitor.js');
    const esc = src.slice(src.indexOf('function esc(s)'), src.indexOf('function apiUrl('));
    assert.ok(esc.length > 0, '找不到 esc()');
    assert.match(esc, /typeof window\.escapeHtml === 'function'/, '优先走全局 escapeHtml');
    assert.match(esc, /typeof escapeHtml === 'function'/, '必须有全局标识符兜底（app-base 是顶层 function）');
    assert.match(esc, /&quot;/, '手写兜底必须转双引号（值会进 attr="..."）');
    assert.match(esc, /&#39;/, '手写兜底必须转单引号');
    // 反例锁：不得只转三个字符就返回
    assert.ok(!/\.replace\(\/&\/g, '&amp;'\)\.replace\(\/<\/g, '&lt;'\)\.replace\(\/>\/g, '&gt;'\);\s*\}/.test(esc),
        '不得只转 & < > 就收尾（漏引号 = 属性注入）');
});

/**
 * 【codereview 2026-12-18 · P1】折叠事件不得重复绑定。
 *
 * `app-task-monitor.js` 的 `initSections()` 已对 `drawer.querySelectorAll('.tm-sec-head')`
 * 逐个 `addEventListener`。本分区就在 #taskMonitorDrawer 里，已被它扫到。
 * 若本模块再自绑一次，一次点击触发两个 handler，toggle 两次互相抵消 → 用户点分区标题
 * 永远折不起来，且 localStorage 里的值在两个 handler 之间来回翻转。
 */
test('★ 折叠：标题是静态行（用户 2026-12-19 拍板「不需要折叠」），且不得自绑 .tm-sec-head', () => {
    const src = read('js/app-scheduled-runs-monitor.js');
    assert.ok(!/\$sec\.find\(['"]\.tm-sec-head['"]\)\.on\(/.test(src),
        '不得用 jQuery 自绑 .tm-sec-head（会与 initSections 的 handler 互相抵消）');
    assert.ok(!/addEventListener\(['"]click['"][\s\S]{0,120}?tm-sec-head/.test(src),
        '不得用 addEventListener 再绑一次分区头');
    // 骨架：**不得**带 data-tm-sec / .tm-sec-head —— 否则 initSections 会把它变成可折叠
    const html = read('index.html');
    const at = html.indexOf('id="tmSecScheduledRuns"');
    assert.ok(at > 0, '找不到 #tmSecScheduledRuns');
    const sec = html.slice(at, html.indexOf('</section>', at));
    assert.doesNotMatch(sec, /data-tm-sec="loopruns"/,
        '运行记录分区头不得再带 data-tm-sec（用户要求不可折叠）');
    assert.doesNotMatch(sec, /class="tm-sec-head"/,
        '运行记录分区头不得是 .tm-sec-head（initSections 会给它绑折叠）');
    assert.match(sec, /class="tm-scheduled-sec-head"/, '必须有静态标题行 tm-scheduled-sec-head');
});

/** 【2026-12-19 用户拍板】执行会话右栏只展示运行记录：环境/产出/来源/技能/后台任务/记忆行整块隐藏。 */
test('★ 右栏：执行会话只展示运行记录（scheduled-only 隐藏其它分区）', () => {
    const src = code();
    assert.match(src, /function setScheduledOnly\(on\)/, '必须有 scheduled-only 开关');
    const sync = between(src, 'function syncWithSession()', 'function bind()');
    assert.match(sync, /setScheduledOnly\(true\);/, '命中执行会话时必须挂 scheduled-only');
    const hide = between(src, 'function hide()', 'function statusOf(x)');
    assert.match(hide, /setScheduledOnly\(false\);/, '非执行会话必须摘掉 scheduled-only（否则别的会话也只剩记录）');
    const css = read('css/task-monitor.css');
    assert.match(css, /\.task-monitor-drawer\.scheduled-only \.tm-section:not\(#tmSecScheduledRuns\)/,
        'scheduled-only 下其它分区必须整块隐藏');
    assert.match(css, /\.task-monitor-drawer\.scheduled-only \.tm-memory-row/, 'scheduled-only 下记忆行必须隐藏');
});

/**
 * 【2026-12-19 用户拍板 · 二次纠偏】点击某次执行 → 该次记录在**内容区**按【对话形态】展示。
 *
 * 用户原话：「内容区按照对话任务的形式展示当轮的就好了，不要又造个展现形态」。
 * 上一版自造了一整套 `.scheduled-run-view` 详情页（返回钮 / 元信息 / 任务指令块 / 执行结果块 /
 * 工具步骤列表 + 一整套 .tm-scheduled-md 排版），正是用户要打回的那种「又造一个展现形态」。
 * 本锁死新的口径：**内容区不得有任何自造排版**，全部节点由现有对话渲染管线产出。
 */
test('★ 详情：必须用对话渲染管线按对话形态渲染当轮，不得自造展现形态', () => {
    const src = code();
    const detail = between(src, 'function renderDetail(', 'function stopPoll()');
    assert.ok(detail.length > 0, '找不到 renderDetail');

    /* ① 四类内容必须走对话渲染管线的既有入口（而不是手写 HTML 块）。 */
    assert.match(detail, /appendUserMessage\(sess,/, '任务指令必须走 appendUserMessage（用户气泡）');
    assert.match(detail, /appendActionStartChunk\(sess,/, '工具步骤必须走 appendActionStartChunk（工具卡）');
    assert.match(detail, /appendActionEndChunk\(sess,/, '工具步骤必须走 appendActionEndChunk（工具卡收口）');
    assert.match(detail, /ensureAssistantBubble\(sess\)/, '答复必须走 ensureAssistantBubble（助手气泡）');
    assert.match(detail, /appendErrorChunk\(sess,/, '失败原因必须走 appendErrorChunk（错误块，折叠也藏不住）');
    assert.match(detail, /appendSystemNotice\(sess,/, '顶部元信息必须走 appendSystemNotice（既有系统提示行）');

    /* ② 反例锁：不得再拼自造详情页的 HTML 块。 */
    assert.doesNotMatch(detail, /tm-scheduled-detail/, '不得再自造 .tm-scheduled-detail 详情容器');
    assert.doesNotMatch(detail, /tm-scheduled-sec-title/, '不得再自造分区小标题');
    assert.doesNotMatch(detail, /tm-scheduled-prompt|tm-scheduled-answer/, '不得再自造指令/结果块');
    assert.doesNotMatch(detail, /tm-scheduled-steps|tm-scheduled-step/, '不得再自造工具步骤列表');
    assert.doesNotMatch(detail, /tm-scheduled-md/, '不得再自造 Markdown 排版容器');

    /* ③ 宿主必须与真实会话同构（.messages-inner），且用 CSS 挂类让位，不得 JS hide/show。 */
    assert.match(src, /function openTurn\(\)/, '必须有内容区宿主构造');
    assert.match(src, /function closeTurn\(\)/, '必须有内容区宿主收口');
    const open = between(src, 'function openTurn()', 'function closeTurn()');
    assert.match(open, /getElementById\('messagesWrap'\)/, '宿主必须挂在 #messagesWrap 下（同一套滚动与样式）');
    assert.match(open, /classList\.add\('scheduled-run-turn-open'\)/, '让位必须靠 CSS 挂类');
    const close = between(src, 'function closeTurn()', 'function i18nTranslate(');
    assert.match(close, /classList\.remove\('scheduled-run-turn-open'\)/, '收口必须摘掉挂类');
    /* ⚠ 反例锁：不得用 JS hide/show 真实会话容器 —— 会话切走时会同时显示两个会话容器。 */
    assert.doesNotMatch(src, /hiddenSessEl|hiddenRailEl|hiddenExtras/,
        '不得用 JS 隐藏/还原真实会话容器（还原时会把已切走的会话重新显示出来）');

    /* ④ 右栏只留列表：详情不得再写进右栏 body。 */
    assert.doesNotMatch(detail, /\$body\.html\(/, '详情不得写进右栏 body（右栏只留列表）');
    const back = between(src, 'function backToList()', 'function bind()');
    assert.match(back, /closeTurn\(\);/, '返回必须收起内容区宿主');

    /* ⑤ 伪会话不得登记进 sessionMap（会被当成真实会话被淘汰/被激活）。 */
    const mk = between(src, 'function makeTurnSession()', 'function openTurn()');
    assert.doesNotMatch(mk, /sessionMap\[/, '伪会话不得登记进 sessionMap');

    /* ⑥ CSS：不得再有任何 .scheduled-run-view 自造样式；只允许让位规则与「返回」按钮。
       ⚠ 断言前必须先剥注释 —— 删除说明里逐个点名了那些类名（否则这条锁会被自己的注释顶红）。 */
    const css = read('css/task-monitor.css').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /\.scheduled-run-view/, '不得再有自造的内容区排版样式');
    assert.doesNotMatch(css, /\.tm-scheduled-md|\.tm-scheduled-detail|\.tm-scheduled-steps|\.tm-scheduled-sec-title|\.tm-scheduled-prompt|\.tm-scheduled-answer/,
        '不得再有自造详情样式');
    assert.match(css, /\.messages-wrap\.scheduled-run-turn-open > :not\(#scheduledRunView\) \{ display: none !important; \}/,
        '真实会话容器 / 加载更多按钮必须靠 CSS 让位');
    /* ⚠ 反例锁：让位不得用 JS hide/show（见 ③），故 CSS 里也**不得**出现按「已隐藏」类
       还原显示的规则 —— 只有「挂类即隐藏、摘类即复原」这一条路。 */
    assert.doesNotMatch(css, /scheduled-run-turn-open[\s\S]{0,80}?display:\s*(block|flex)/,
        '不得写「挂类时把别的元素显示出来」的反向规则');
});

/** 【2026-12-19 用户拍板】执行会话底部 composer 按定时任务设置展示（每会话只套一次，用户可自己改）。 */
test('★ composer：进入执行会话按任务设置套用，且每会话只套一次', () => {
    const src = code();
    assert.match(src, /function applyTaskSettings\(hit, sid\)/, '必须有任务设置套用入口');
    const fn = between(src, 'function applyTaskSettings(hit, sid)', 'function hide()');
    /* 【codereview 2026-12-19 · P1】必须**按会话**记忆，不能是一个单槽字符串：
       执行会话 A → 执行会话 B → 切回 A 时单槽里已是 B，`=== sid` 不成立 → 把用户在 A 里
       手改的模型/权限/连接器又按任务设置覆盖回去（违背「用户想自己改就自己改」）。 */
    assert.match(fn, /if \(!hit \|\| !sid\) return;/, '必须有 hit/sid 守卫');
    assert.match(fn, /var sig = settingsSignature\(hit\);/, '必须计算任务设置指纹');
    assert.match(fn, /if \(appliedSettingsSids\[sid\] === sig\) return;/,
        '必须按会话 + 同指纹记忆已套用的（用户自己改后不得被覆盖）');
    assert.match(fn, /appliedSettingsSids\[sid\] = sig;/, '套用后必须记下该会话的指纹');
    assert.doesNotMatch(fn, /appliedSettingsSid === sid/,
        '不得再用单槽字符串记忆（切到另一个执行会话再切回来会覆盖用户的改动）');
    assert.match(fn, /selectModel\(hit\.modelName\)/, '模型必须按任务设置');
    assert.match(fn, /selectThinking\(normTaskThinking\(hit\.thinkingDepth\)\)/, '思考档位必须按任务设置');
    assert.match(fn, /selectContext\(hit\.contextLength\)/, '上下文窗口必须按任务设置');
    assert.match(fn, /GourdAccessMode[\s\S]{0,80}?setMode/, '权限必须按任务设置');
    assert.match(fn, /GourdComputerUse[\s\S]{0,80}?setEnabled/, '电脑控制必须按任务设置');
    assert.match(fn, /applyTaskSelection/, '连接器必须按任务设置');
    assert.match(src, /function applyTaskSkills\(prompt\)/, '技能必须按任务设置挂 chip');
    /* ★ 指纹必须覆盖任务的全部可设置项：任务被改过（换模型/改权限/增删技能…）后同一执行会话
       要能重新套用，否则底部 composer 永远停在旧设置上。 */
    assert.match(src, /function settingsSignature\(hit\)/, '必须有任务设置指纹函数');
    const sigFn = between(src, 'function settingsSignature(hit)', 'function applyTaskSettings(hit, sid)');
    for (const k of ['modelName', 'thinkingDepth', 'contextLength', 'accessMode', 'computerUse', 'mcpServers', 'prompt']) {
        assert.match(sigFn, new RegExp('hit\\.' + k), '指纹必须覆盖 ' + k + '（改任一项都要触发重新套用）');
    }
    assert.match(sigFn, /return JSON\.stringify\(\[/,
        '指纹必须对字段做无歧义的结构化编码，不能靠分隔符拼接');
    assert.match(sigFn, /Array\.isArray\(hit\.mcpServers\) \? hit\.mcpServers : \[\]/,
        '缺省与空连接器选集在 fail-closed 语义下必须编码一致');
    assert.doesNotMatch(sigFn, /mcpServers\)\.join\(/,
        "连接器选集不能用 join 拼接：['x,y'] 与 ['x','y'] 会碰撞");
    const sync = between(src, 'function syncWithSession()', 'function bind()');
    assert.match(sync, /applyTaskSettings\(hit, sid\)/, '命中执行会话时必须套用任务设置');
    const picker = read('js/app-connector-picker.js');
    assert.match(picker, /function applyTaskSelection\(sessionId, picked\)/, '连接器选择器必须提供任务套用入口');
    assert.match(picker, /applyTaskSelection: applyTaskSelection/, 'applyTaskSelection 必须导出');
});

test('★ 任务设置指纹：不同连接器选集不得因逗号拼接而碰撞', () => {
    const src = code();
    const sigFn = between(src, 'function settingsSignature(hit)', 'function applyTaskSettings(hit, sid)');
    const context = vm.createContext({});
    vm.runInContext(sigFn, context);
    const signature = vm.runInContext('settingsSignature', context);

    const singleCommaName = signature({ mcpServers: ['x,y'] });
    const twoNames = signature({ mcpServers: ['x', 'y'] });
    assert.notEqual(singleCommaName, twoNames,
        "['x,y'] 与 ['x','y'] 是不同连接器选集，不能被误判成同一设置");
    assert.equal(signature({ mcpServers: null }), signature({ mcpServers: [] }),
        'fail-closed 下未设置与显式空集等价，指纹也应一致');
});

test('★ 样式：分区样式必须收窄到右栏宽度（不是直接复用独立页的大卡片）', () => {
    const css = read('css/task-monitor.css');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run\s*\{/, '列表项样式必须存在');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-badge\.completed/, '三档状态色必须存在');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-badge\.interrupted/, '中断态色必须存在');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-badge\.error/, '失败态色必须存在');
});

/* ======================================================================
 * 以下是 2026-12-18 **无头浏览器实测**发现并修掉的一批缺陷的回归锁。
 * 每一条都对应一次实测截图/数值（见 app-scheduled-runs-monitor.js 各函数处的 ⚠ 注释）。
 * ====================================================================== */

/** 剥离注释：断言 JS 契约时必须先剥 —— 注释里大量引用被禁的旧写法原文。 */
function code() {
    return read('js/app-scheduled-runs-monitor.js')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
}

/**
 * 取两个标记之间的代码片段。
 * ⚠ 两个端点标记都必须**在剥离注释后的代码里真实存在**，不能拿注释当标记 ——
 * code() 已经把注释剥掉了，拿注释当终点会让 `indexOf` 返回 -1，
 * 而 `slice(start, -1)` 会**悄悄扩成「到文件末尾」**：断言于是对着整份文件判，
 * 看着全绿其实一条都没锁住（本文件第一版就踩了这个坑，是变异验证抓出来的）。
 */
function between(src, startMark, endMark) {
    const a = src.indexOf(startMark);
    assert.ok(a >= 0, '起点标记在代码里不存在（勿拿注释当标记）：' + startMark);
    const b = src.indexOf(endMark, a + startMark.length);
    assert.ok(b > a, '终点标记在代码里不存在（勿拿注释当标记）：' + endMark);
    return src.slice(a, b);
}

test('★ 老格式记录：无 status 字段时必须按 completed 还原，不得判成「执行失败」', () => {
    const src = code();
    const fn = between(src, 'function statusOf(x)', 'function statusLabel(');
    assert.ok(fn.length > 0, '找不到 statusOf');
    /* 旧实现最后一行是 `return 'error'` —— 一条 `completed: true` 的老记录被渲染成红色
       「执行失败」（实测：老格式列表两条全红）。 */
    assert.match(fn, /return x\.completed \? 'completed' : 'interrupted';/,
        '没有 status 字段时必须按 completed 布尔还原（与 app-automation.js 的 runStatusOf 同口径）');
    assert.doesNotMatch(fn, /^\s*return 'error';\s*$/m,
        'statusOf 不得以「缺省即 error」收尾（老格式记录会被误判为失败）');
});

test('★ i18n：带参键必须把 params 透传给 GourdI18n.t（否则界面出现裸 {0}）', () => {
    const src = code();
    const tFn = between(src, 'function t(key', 'function tt(');
    assert.ok(tFn.length > 0, '找不到 t()');
    assert.match(tFn, /function t\(key, params\)/, 't() 必须接收 params 形参');
    assert.match(tFn, /GourdI18n\.t\(key, params\)/, 't() 必须把 params 传给 GourdI18n.t');
    /* 反例锁：仍留在界面上的两个带参键调用点必须真的传数组，否则格式化不生效。
       （`automation.runs.steps` 已随自造工具步骤列表一并删除——工具卡由对话管线渲染，
        计数走折叠盖子的既有文案，不再由本模块拼 i18n 串。） */
    assert.match(src, /t\('automation\.runs\.iteration', \[x\.iteration\]\)/, 'iteration 必须传参');
    assert.match(src, /t\('automation\.runs\.duration', \[formatDuration\(x\.durationMs\)\]\)/, 'duration 必须传参');
    assert.doesNotMatch(src, /t\('automation\.runs\.steps'/, '自造工具步骤列表已删，不得再拼该键');
});

test('★ 详情正文：必须 answer || result 双读（老格式正文在 result）', () => {
    const src = code();
    /* 旧实现只读 `x.answer`，老记录点开显示「本次执行未产出结果」而列表里明明有摘要。 */
    assert.match(src, /var answer = x\.answer \|\| x\.result \|\| '';/,
        '详情正文必须双读 answer / result（内核 scheduled_task.rs 至今保留 result 键给老记录）');
    /* 没有正文时必须把内核给的错误原因顶上来（走 appendErrorChunk），而不是一律「未产出结果」。 */
    const detail = between(src, 'function renderDetail(', 'function stopPoll()');
    assert.match(detail, /if \(x\.error\) \{[\s\S]{0,160}?appendErrorChunk\(sess, String\(x\.error\)\)/,
        '无正文时必须把内核给的 error 渲染成错误块（折叠白名单，永远可见）');
});

test('★ 工具步骤：老格式记录不得谎报「没有工具调用」；步骤必须带 summary 与失败态', () => {
    const src = code();
    const detail = between(src, 'function renderDetail(', 'function stopPoll()');
    /* 老格式索引条目根本没有 steps 字段 —— 无条件渲染「工具调用（0）」是不实陈述。
       新口径：老记录既不建工具卡、也不渲染任何「没有工具调用」的断言。 */
    assert.match(detail, /var steps = x\.runId \? \(x\.steps \|\| \[\]\) : \[\];/,
        '工具步骤必须由 runId 门控（老格式记录没有 steps 字段）');
    assert.doesNotMatch(src, /automation\.runs\.steps_empty/,
        '不得对老记录谎报「本次执行没有工具调用」（不实陈述）');
    /* ⚠ 只断言模板里的失败字面量是不够的（变异验证抓到过）：把 ok 恒置 true
       时模板原样还在、失败态却永远不出现。故必须连 ok 的**来源**一起锁。 */
    assert.match(detail, /s\.ok === false/, '失败态必须真的由 s.ok 派生（不得恒为成功/恒为失败）');
    assert.match(detail, /appendActionEndChunk\(sess, toolName, String\(s\.summary \|\| ''\)/,
        '步骤必须把 summary（内核 build_tool_trace 落的结果摘要）交给工具卡');
});

test('★ 详情与列表必须用独立序号（共用会让内容永久停在「加载中」）', () => {
    const src = code();
    assert.match(src, /var detailSeq = 0;/, '必须有一个独立的详情序号');
    const open = between(src, 'function openDetail(', 'function syncWithSession()');
    assert.ok(open.length > 0, '找不到 openDetail');
    assert.match(open, /var dseq = \+\+detailSeq;/, '详情请求必须用 detailSeq');
    assert.match(open, /if \(dseq !== detailSeq \|\| taskId !== currentTaskId\) return;/, '详情响应必须按 detailSeq 校验');
    /* 反例锁：详情不得再用列表的 reqSeq —— 一次列表刷新就会把在途详情作废，
       而 body 已被写成「加载中」、列表又因 detailRunId 非空不再重绘 → 永久卡住。 */
    assert.doesNotMatch(open, /\+\+reqSeq/, '详情请求不得递增列表的 reqSeq');
    assert.doesNotMatch(open, /seq !== reqSeq/, '详情响应不得按列表的 reqSeq 校验');
    /* 列表侧仍必须用自己的序号。 */
    const load = between(src, 'function loadRuns()', 'function openDetail(');
    assert.match(load, /var seq = \+\+reqSeq;/, '列表请求必须用 reqSeq');
    assert.match(load, /if \(seq !== reqSeq \|\| taskId !== currentTaskId\) return;/, '列表响应必须按 reqSeq 校验');
});

test('★ hide() 必须清标题/计数，并作废在途请求', () => {
    const src = code();
    const fn = between(src, 'function hide()', 'function statusOf(x)');
    assert.ok(fn.length > 0, '找不到 hide()');
    assert.match(fn, /\$title\)\s*\$title\.text\(/, 'hide 必须重置标题（否则切走后仍留着上一个任务名）');
    assert.match(fn, /\$count\)\s*\$count\.text\(''\)/, 'hide 必须清空计数');
    assert.match(fn, /reqSeq\+\+;/, 'hide 必须作废在途列表响应（否则会「切走了又闪回来」）');
    assert.match(fn, /detailSeq\+\+;/, 'hide 必须作废在途详情响应');
    assert.match(fn, /shownSid = '';/, 'hide 必须清 shownSid');
});

test('★ 右栏关闭时不得发请求，但必须收起分区（防「A 会话显示 B 任务」）', () => {
    const src = code();
    const fn = between(src, 'function syncWithSession()', 'function bind()');
    assert.ok(fn.length > 0, '找不到 syncWithSession');
    /* 门禁本身：与 app-task-monitor 的 isOpen() 同一判据。 */
    assert.match(fn, /if \(!isDrawerOpen\(\)\) \{ hide\(\); return; \}/,
        '右栏关闭时必须收起分区并返回（只 return 不 hide 会让自动打开后显示上一个会话的记录）');
    /* 反例锁：不得写成「关着就直接 return」—— 那正是实测复现的缺陷。 */
    assert.doesNotMatch(fn, /if \(!isDrawerOpen\(\)\) return;/,
        '关闭门禁不得只 return（实测：自动打开路径绕过包装器 → B 会话显示 A 任务记录）');
    /* 打开的那一刻必须重新拉：三个入口缺一不可。 */
    assert.match(src, /var origOpen = window\.openTaskMonitor;/, '必须包装 openTaskMonitor');
    assert.match(src, /var origToggle = window\.toggleTaskMonitor;/,
        '必须包装 toggleTaskMonitor（标题栏按钮走内部 openMonitor，不过 openTaskMonitor 包装器）');
    /* ⚠ 只断言「取了原始函数」不够（变异验证抓到过同款）：把包装体里的 syncWithSession()
       删掉，断言照样绿，而 ⑧⑨ 的缺陷原样回归。故必须连**包装体真的调了 sync** 一起锁。 */
    assert.match(src, /window\.setActiveSession = function \(sid\) \{[\s\S]{0,260}?syncWithSession\(\);/,
        'setActiveSession 包装体必须真的补一次 sync');
    assert.match(src, /window\.openTaskMonitor = function \(\) \{[\s\S]{0,260}?syncWithSession\(\);/,
        'openTaskMonitor 包装体必须真的补一次 sync');
    assert.match(src, /window\.toggleTaskMonitor = function \(\) \{[\s\S]{0,260}?syncWithSession\(\);/,
        'toggleTaskMonitor 包装体必须真的补一次 sync');
    /* ⚠ 光断言「有 new MutationObserver」不够（变异验证抓到过）：把注册条件换成
       `if (false)` 后 observer 整个不注册，模板原样还在、断言照样绿。故必须连
       **注册条件**与**观察目标/属性**一起锁死。 */
    const bindFn = between(src, 'function bind()', 'window.GourdScheduledRunsMonitor');
    assert.match(bindFn, /if \(document\.body && window\.MutationObserver\) \{/,
        '自动打开的 observer 注册条件不得被改成永假（否则自动打开后不刷新）');
    /* 【codereview 2026-12-18 · P1】observer 必须只在「开合状态真变了」时才动手：
       body 上还有 terminal-open / chat-review-* / viewer-open / is-busy 等无关类，其中
       chat-review-resizing 在拖拽分隔条期间**每个 mousemove 帧**都会增删 —— 旧实现只看
       isDrawerOpen()，右栏开着拖 git diff 分隔条时每帧打一次 /scheduled/list 并推进
       taskLookupSeq（在途反查被丢 → 右栏闪烁）。 */
    assert.match(bindFn, /var wasOpen = isDrawerOpen\(\);/, 'observer 必须记住上一次的开关状态');
    assert.match(bindFn, /if \(nowOpen === wasOpen\) return;/,
        '无关 class 变动必须直接返回（否则拖拽分隔条时每帧一次 /scheduled/list）');
    assert.match(bindFn, /wasOpen = nowOpen;/, '必须更新记住的状态');
    assert.match(bindFn, /\.observe\(document\.body, \{ attributes: true, attributeFilter: \['class'\] \}\);/,
        'observer 必须盯 document.body 的 class（task-monitor-open 就挂在那里）');
    /* ⚠ 反例锁：observer 回调**不得**只判 isDrawerOpen() 就 sync —— 那正是被修掉的写法。 */
    assert.doesNotMatch(bindFn, /new MutationObserver\(function \(\) \{\s*if \(!isDrawerOpen\(\)\) return;/,
        'observer 回调不得只判 isDrawerOpen（无关 class 变动也会触发一次反查）');
});

test('★ 会话变化时必须先收起分区（防陈旧闪现）', () => {
    const src = code();
    const fn = between(src, 'function syncWithSession()', 'function bind()');
    assert.match(fn, /if \(sid !== shownSid\) hide\(\);/,
        '反查在途期间不得继续显示上一个会话的任务记录');
    assert.match(fn, /shownSid = sid;/, '命中后必须记录 shownSid');
});

test('★ 时间格式必须与独立页一致（参照稿形态：星期 + 月日 + 时分）', () => {
    const src = code();
    assert.match(src, /function formatHeadTime\(/, '必须用 formatHeadTime');
    assert.match(src, /settings\.loop\.weekday_' \+ wd/, '必须带星期文案（复用既有语言包键）');
    assert.doesNotMatch(src, /function formatTime\(/, '旧的 formatTime（MM-DD HH:mm）不得保留');
    /* 列表与详情必须都用新格式 */
    assert.match(src, /formatHeadTime\(x\.time \|\| x\.finishedAt \|\| x\.startedAt \|\| ''\)/,
        '列表与详情都必须用 formatHeadTime');
});

test('★ 列表项必须带状态色点与键盘可达属性', () => {
    const src = code();
    assert.match(src, /class="tm-scheduled-run-dot ' \+ esc\(status\) \+ '"/, '列表项必须渲染状态色点');
    assert.match(src, /role="button" tabindex="0"/, '列表项必须键盘可达');
    const css = read('css/task-monitor.css');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-dot\.completed/, '色点四档色必须存在（完成）');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-dot\.interrupted/, '色点四档色必须存在（中断）');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-dot\.error/, '色点四档色必须存在（出错）');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-dot\.running/, '色点四档色必须存在（运行中）');
    /* 【codereview 2026-12-18 · P2】div[role=button] 的可访问名只由 DOM 文本拼成，色点的
       title 不算；且摘要被 line-clamp 截到 3 行需要 title 给全文。 */
    assert.match(src, /aria-label="' \+ esc\(aria\) \+ '"/, '列表项必须带 aria-label（状态得进可访问名）');
    assert.match(src, /title="' \+ esc\(summary\) \+ '"/, '列表项必须带 title（摘要被截断时给出全文）');
    /* head 是 flex 且不换行：时间/迭代缺 shrink 保护会被压成多行。 */
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-time \{[^}]*white-space: nowrap/,
        '时间必须 nowrap（否则四项同排时会被压成多行）');
    assert.match(css, /#tmSecScheduledRuns \.tm-scheduled-run-iter \{[^}]*flex: 0 0 auto/,
        '迭代文案必须不参与收缩');
    /* 【codereview 2026-12-18 · P2】键盘焦点不能只靠换边框色：深色主题下 --accent 与
       --border-color 对比度不足，几乎看不出来。必须有内描边。 */
    const focus = /#tmSecScheduledRuns \.tm-scheduled-run:focus-visible \{([^}]*)\}/.exec(css);
    assert.ok(focus, '必须有 :focus-visible 规则');
    assert.match(focus[1], /box-shadow: 0 0 0 2px var\(--accent-light\)/,
        '焦点必须用内描边（只换边框色在深色主题下对比度不足）');
});

test('★ 列表摘要为空时必须优先显示内核给的错误原因', () => {
    const src = code();
    const fn = between(src, 'function runItemHtml(', 'function renderList(');
    assert.ok(fn.length > 0, '找不到 runItemHtml');
    assert.match(fn, /summary = \(x && x\.error\) \|\| tt\('automation\.runs\.no_result'/,
        '摘要为空时必须优先用 error（否则「执行失败」那条只显示一句笼统兜底）');
});

/* ======================================================================
 * 以下是 2026-12-18 **独立 code review** 发现并修掉的一批缺陷的回归锁。
 * ====================================================================== */

/**
 * 【codereview 2026-12-18 · P0】运行中必须有续拉机制。
 *
 * 界面上写着「任务正在执行，完成后会自动刷新」，而模块原先**一个定时器都没有、也不订阅
 * 任何完成事件**（grep 确认 setInterval / setTimeout / task_finished 全部零命中），四个数据
 * 入口全是用户交互触发 —— 用户恰恰是在执行会话里盯着看它跑完，结果右栏永远停在「运行中」。
 */
test('★ 运行中必须续拉（否则「完成后会自动刷新」是空头承诺）', () => {
    const src = code();
    assert.match(src, /function schedulePoll\(\)/, '必须有轮询续挂函数');
    assert.match(src, /function stopPoll\(\)/, '必须有停轮询函数');
    assert.match(src, /setTimeout\(/, '必须真的用定时器续拉');
    /* ⚠ 只断言「有 setTimeout」不够：必须连「什么时候续挂」一起锁 —— 少了 running 判定
       就等于永远轮询（或永远不轮询），都是错的。 */
    const load = between(src, 'function loadRuns()', 'function openDetail(');
    assert.match(load, /if \(runsCache\.running\) schedulePoll\(\); else stopPoll\(\);/,
        '列表拉到后必须按 running 决定续挂还是停（跑完就停，不空转打接口）');
    /* 续挂前必须判三个「不续挂」条件，缺一不可。 */
    const poll = between(src, 'function schedulePoll()', 'function loadRuns()');
    assert.match(poll, /if \(!isDrawerOpen\(\) \|\| !currentTaskId \|\| !shownSid\) return;/,
        '右栏关了 / 任务没了 / 会话没了 → 不得续挂（否则隐藏后仍每 4s 打接口）');
    assert.match(poll, /if \(shownSid !== currentSession\(\) \|\| !isChatView\(\)\) \{ hide\(\); return; \}/,
        '会话切走或回了欢迎页 → 必须收起并停止');
    assert.match(poll, /if \(detailRunId\) return;/, '正在读详情时不得轮询（不打断用户）');
    /* hide 是所有收口点：漏了 stopPoll 就等于隐藏后继续轮询。 */
    const hide = between(src, 'function hide()', 'function statusOf(x)');
    assert.match(hide, /stopPoll\(\);/, 'hide 必须停轮询');
});

/**
 * 【codereview 2026-12-18 · P0】详情态按 Esc 必须是「返回列表」，不是关掉整个右栏。
 *
 * app-task-monitor.js 有个全局 `keydown → isOpen() && closeMonitor()`（冒泡阶段挂在
 * document 上）。本模块原先不拦截：详情态按 Esc 直接把右栏关掉，用户正在读的那条记录
 * 随之消失，且「返回」语义丢失。
 */
test('★ 详情态按 Esc 必须返回列表，不得关掉整个右栏', () => {
    const src = code();
    /* ⚠ 断言必须用 `between` 圈定在**这一个**监听器里（变异验证抓到过）：本模块有两个
       `document.addEventListener`（DOMContentLoaded 那个在文件末尾）、两处 `stopPropagation`
       （#tmScheduledBack 那个在 bind 开头）。用裸 src.match 会命中别处，把 Esc 监听整个删掉也照样绿。 */
    const esc = between(src, "document.addEventListener('keydown'", "}, true);");
    assert.match(esc, /if \(e\.key !== 'Escape'\) return;/, '必须只拦 Esc');
    assert.match(esc, /if \(!isDrawerOpen\(\) \|\| !detailRunId\) return;/,
        '列表态/右栏关着时不得拦截（交回 app-task-monitor 正常关栏）');
    assert.match(esc, /if \(!\(t && t\.closest && \(t\.closest\('#scheduledRunView'\) \|\| t\.closest\('#tmSecScheduledRuns'\)\)\)\) return;/,
        '只拦截焦点在内容区详情宿主或本分区内的 Esc（用户在聊天输入框按 Esc 仍按既有行为关右栏）');
    assert.match(esc, /e\.stopPropagation\(\);/, '必须阻断冒泡，否则 app-task-monitor 照样关右栏');
    assert.match(esc, /e\.preventDefault\(\);/, '必须 preventDefault');
    assert.match(esc, /backToList\(\);/, '必须走回列表（不是关右栏）');
    /* 捕获阶段：`, true)` 必须在监听器结尾。少了它就抢不过 app-task-monitor 的冒泡监听。 */
    assert.match(src, /\}, true\);/, '必须用捕获阶段（否则 app-task-monitor 的冒泡监听先跑，右栏照样被关）');
    /* Esc 与「返回」按钮必须走同一套收口（含 detailSeq++ 作废在途详情）。 */
    assert.match(src, /function backToList\(\)/, '返回必须抽成函数（按钮与 Esc 共用）');
    const back = between(src, 'function backToList()', 'function bind()');
    assert.match(back, /detailSeq\+\+;/, '返回必须作废在途详情（否则它回来会把列表顶成详情）');
    assert.match(back, /if \(!currentTaskId\) \{ hide\(\); return; \}/,
        '已被 hide 过时不得在空 body 上画列表（loadRuns 会直接 return，body 永久空白）');
    assert.match(back, /if \(runsCache\.running\) schedulePoll\(\); else stopPoll\(\);/,
        '回列表后必须按 running 重新挂上轮询（详情态下轮询已自然停掉）');
});

/**
 * 【codereview 2026-12-18 · P2】renderList 不得无条件清 detailRunId。
 *
 * 它唯一的两个调用点都已各自负责（loadRuns 的 `if (!detailRunId)` 守卫、backToList 的显式
 * 清空）。在这里无条件清空等于埋雷：将来新增一个「强制回列表」的调用点，会顺手把详情标志
 * 抹掉却**不推进 detailSeq**，在途详情响应回来时被放行并顶掉刚画好的列表。
 */
test('★ renderList 不得无条件清 detailRunId（调用方各自负责）', () => {
    const src = code();
    const list = between(src, 'function renderList()', 'function renderDetail(');
    assert.ok(list.length > 0, '找不到 renderList');
    assert.doesNotMatch(list, /detailRunId = '';/,
        'renderList 不得清 detailRunId（否则新增调用点会误放行在途详情，顶掉刚画好的列表）');
});

/**
 * 【codereview 2026-12-18 · 整理】键盘与点击必须走同一入口。
 *
 * 📌 修正一次误判：这条锁原本的理由是「trigger('click') 会双发一次 /scheduled/run」。
 * **无头浏览器实测证伪** —— 键盘 Enter 前后 /scheduled/run 计数 delta 恒为 1，把 keydown 改回
 * trigger('click') 复测仍是 1（jQuery 用 jQuery.event.triggered 标记把那次原生 click 在
 * 委托 handler 入口 return 掉了）。所以这里锁的是**防口径漂移**（取参逻辑只写一份），
 * 不是「防双发」。断言本身仍然有效：keydown 走 openFromEl 即可。
 */
test('★ 键盘/点击共用入口（取参逻辑只写一份，防口径漂移）', () => {
    const src = code();
    assert.match(src, /function openFromEl\(el\)/, '必须抽出统一入口');
    const fn = between(src, 'function openFromEl(el)', 'function backToList()');
    assert.match(fn, /parseInt\(\$el\.attr\('data-idx'\) \|\| '-1', 10\)/,
        "data-idx 必须用 || '-1' 兜底（'0' 是 truthy，不会被吃掉）");
    assert.match(fn, /if \(idx < 0\) return;/, '运行中占位卡不可点开');
    const bindFn = between(src, 'function bind()', 'window.GourdScheduledRunsMonitor');
    assert.match(bindFn, /on\('click', '#tmScheduledRunsBody \.tm-scheduled-run', function \(\) \{ openFromEl\(this\); \}\);/,
        'click 必须走 openFromEl');
    assert.match(bindFn, /on\('keydown', '#tmScheduledRunsBody \.tm-scheduled-run'[\s\S]{0,160}?openFromEl\(this\)/,
        'keydown 必须直接调 openFromEl');
    assert.doesNotMatch(bindFn, /trigger\('click'\)/,
        '不得用 trigger("click") 绕一圈（取参逻辑会散成两份）');
});

/** 【codereview 2026-12-18 · P1/P2】正文走 Markdown；耗时格式与独立页同构。 */
test('★ 详情正文必须走 renderMd（与独立页同口径），耗时格式必须与独立页同构', () => {
    const src = code();
    /* ⚠ 终点标记必须在 renderDetail **之后**（focusIfLost 定义在它前面，用它当终点会
       取不到 —— between 的前置校验会直接报错，这正是它存在的意义）。 */
    const detail = between(src, 'function renderDetail(', 'function stopPoll()');
    assert.match(detail, /typeof renderMd === 'function' \? renderMd\(answer\) : esc\(answer\)/,
        '正文必须走 renderMd（代码块/表格/列表才可读），取不到才退回纯文本');
    /* ⚠ 拿到 renderMd 后不得再套 esc —— 双重转义会把 < 变成字面量 &lt;。 */
    assert.doesNotMatch(detail, /renderMd\(answer\)\)[\s\S]{0,40}?esc\(/, 'renderMd 结果不得再转义');
    /* 【2026-12-19 二次纠偏】内容区按对话形态展示后，Markdown 排版**不再由本模块提供**：
       答复写在助手气泡的 .md-content 里，样式全部继承 app.css（与真实会话同一套）。
       故这里反过来锁「本模块不得再自带一套 md 排版样式」——那正是「又造一个展现形态」。 */
    const css = read('css/task-monitor.css').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /\.tm-scheduled-md/, '不得再自带 Markdown 排版样式（继承 app.css 的 .md-content）');
    assert.doesNotMatch(css, /overscroll-behavior: contain/,
        '内容区不再有独立滚动块（整块随 #messagesWrap 滚），不得残留防穿透样式');
    /* 耗时：独立页是 <10s 带一位小数 / <60s 整秒 / <60m 省零秒 / 之后进位到小时。 */
    const dur = between(src, 'function formatDuration(ms)', 'function runItemHtml(');
    assert.match(dur, /if \(secs < 10\)/, '必须保留 <10s 的小数档');
    assert.match(dur, /if \(m < 60\) return s \? \(m \+ 'm' \+ s \+ 's'\) : \(m \+ 'm'\);/, '必须省略零秒');
    assert.match(dur, /var h = Math\.floor\(m \/ 60\);/, '必须进位到小时（否则 1 小时显示成 60m）');
    /* ⚠ 反例锁：不得退回「不省零秒、不进位小时」的两档旧写法。 */
    assert.doesNotMatch(dur, /Math\.floor\(s \/ 60\) \+ 'm' \+ \(s % 60\) \+ 's';/,
        '不得退回旧的两档写法（3 分钟整会显示成 3m0s、1 小时显示成 63m0s）');
});

/* ======================================================================
 * 以下是 2026-12-19 code review 发现并修掉的两个 P1 的回归锁。
 * 两条都会让用户报障「底部对话框展示的不是定时任务设置选中的那套」原样复现。
 * ====================================================================== */

/**
 * 【codereview 2026-12-19 · P1】底部 composer 的任务设置不得受右栏开合影响。
 *
 * applyTaskSettings 原先只在 syncWithSession 里调，而那个函数第一行是
 * `if (!isDrawerOpen()) { hide(); return; }` —— 用户把右栏关掉再进执行会话，
 * 底部的模型/权限/电脑控制/连接器/技能一个都不会套，报障原样复现。
 */
test('★ composer：右栏关着也必须按任务设置套用（不得被右栏门禁挡掉）', () => {
    const src = code();
    assert.match(src, /function ensureTaskSettings\(\)/, '必须有与右栏无关的反查入口');
    const ensure = between(src, 'function ensureTaskSettings()', 'function syncWithSession()');
    assert.match(ensure, /if \(isDrawerOpen\(\)\) return;/,
        '右栏开着时不重复发请求（syncWithSession 那次反查会顺带套用）');
    assert.match(ensure, /if \(!isChatView\(\)\) return;/, '欢迎页不得发请求');
    /* ⚠ 这里**不能**用 appliedSettingsSids 挡请求：那会让「任务设置被改过 → 同一执行会话
       重新套用」永远走不到（指纹判断在 applyTaskSettings 里）。只让否定标记短路。 */
    assert.match(ensure, /if \(checkedNoTaskSids\[sid\]\) return;/,
        '已确认非执行会话不再重查（避免每次切会话都打 /scheduled/list）');
    assert.doesNotMatch(ensure, /appliedSettingsSids\[sid\]\)/,
        '不得用「已套用过」挡掉反查（任务设置被改后要能重新套用）');
    assert.match(ensure, /applyTaskSettings\(hit, sid\)/, '命中后必须套用任务设置');
    const sync = between(src, 'function syncWithSession()', 'function bind()');
    /* ⚠ 只断言「有 ensureTaskSettings」不够（变异验证抓到过）：把调用删掉照样绿。
       必须锁住它确实在 sync 里被调用，且在右栏门禁之前。 */
    assert.match(sync, /try \{ ensureTaskSettings\(\); \}/, 'syncWithSession 必须真的调用它');
    const callAt = sync.indexOf('ensureTaskSettings();');
    const gateAt = sync.indexOf('if (!isDrawerOpen()) { hide(); return; }');
    assert.ok(callAt >= 0 && gateAt > callAt, '必须在右栏门禁之前调用（否则关着右栏时永远走不到）');
});

/**
 * 【codereview 2026-12-19 · P1】`/web/chat/models` 的晚到回显不得把任务设置改回会话旧值。
 *
 * 切进执行会话时 `setActiveSession` 会同时发起 GET /web/chat/models（会话存档值）与本模块的
 * GET /scheduled/list（任务设置），谁后到谁生效。任务参数是 transient 不写会话存档，于是晚到的
 * 回显会把 composer 改回会话旧值 —— 用户看到的是「偶发，一会儿是任务那套、一会儿不是」。
 */
test('★ composer：/web/chat/models 回显必须让位已套用的任务设置（并发竞态）', () => {
    const src = code();
    assert.match(src, /taskOverridesFor: function \(sid\)/, '必须导出「已套用的任务设置」查询口');
    const set = between(src, 'function applyTaskSettings(hit, sid)', 'function hide()');
    assert.match(set, /appliedOverrides\[sid\] = \{/, '套用时必须记下「任务给了哪些值」');
    const hist = fs.readFileSync(path.join(UI, 'js', 'app-history.js'), 'utf8');
    assert.match(hist, /GourdScheduledRunsMonitor[\s\S]{0,200}?taskOverridesFor/,
        'refreshSessionModel 必须查已套用的任务设置');
    assert.match(hist, /if \(taskOv\.modelName\) sessionModelMap\[sessionId\] = taskOv\.modelName;/,
        '模型回显必须让位任务设置');
    assert.match(hist, /if \(taskOv\.thinkingDepth\) sessionThinkingMap\[sessionId\] = taskOv\.thinkingDepth;/,
        '思考档位回显必须让位任务设置');
    assert.match(hist, /if \(taskOv\.contextLength\) sessionContextMap\[sessionId\] = normalizeContextLength\(taskOv\.contextLength\);/,
        '上下文窗口回显必须让位任务设置');
    /* ⚠ 必须发生在 renderModelUI() 之前，否则界面画完又被改，白闪一次。 */
    const ovAt = hist.indexOf('taskOverridesFor');
    const renderAt = hist.indexOf('restoreScheduledRunBanner(sessionId);');
    assert.ok(ovAt > 0 && renderAt > ovAt, '让位逻辑必须在 renderModelUI() 之前');
});

/* ======================================================================
 * 以下是 2026-12-19 第二轮 code review 发现并修掉的缺陷的回归锁。
 * 每一条都对应一个能让用户「看到错东西」的复现路径，不是风格问题。
 * ====================================================================== */

/**
 * 【codereview 2026-12-19 · P1】本地展开老记录必须作废在途详情。
 *
 * 复现：先点一条新格式记录（/scheduled/run 在途）→ 紧接着点一条老格式记录（无 runId，走本地展开、
 * 不发请求）→ 在途响应回来时 `dseq` 仍匹配 → 把用户正在看的老记录顶成那条新格式记录的内容。
 * 旧实现只在有 runId 的分支里 `++detailSeq`，本地分支没有。
 */
test('★ 本地展开老记录必须推进 detailSeq（否则在途详情会把内容顶掉）', () => {
    const src = code();
    const open = between(src, 'function openDetail(', 'function ensureTaskSettings()');
    /* 必须锁住「本地分支里真的推进了序号」：只断言有 detailSeq++ 会被网络分支满足。 */
    const localBranch = between(open, 'if (!runId) {', 'var taskId = currentTaskId;');
    assert.match(localBranch, /detailSeq\+\+;/,
        '本地展开分支必须作废在途详情（否则先点新记录再点老记录，老记录会被顶掉）');
    assert.match(localBranch, /detailRunId = '#local';/, '本地展开必须打人工标记');
});

/**
 * 【codereview 2026-12-19 · P1】任务设置的异步回调必须校验「还是不是那一次套用 / 那个会话」。
 *
 * 复现：进入执行会话 A → 任务设置套用触发 loadSkillHints / loadConnectorLists（网络在途）
 * → 用户切到普通会话 B → 回调回来，A 的回调里 `clearSkillChips()` 会把 **B 会话**输入框上
 * 用户自己挂的技能 chip 清掉；连接器那条更严重 —— applyTaskSelection 会**落盘**，把上一个
 * 任务的选集写进当前会话。两者都直接违背「用户想自己改就自己改」。
 */
test('★ 任务设置的异步回调必须作废（跨会话清 chip / 落盘写错会话）', () => {
    const src = code();
    /* ① 技能：回调体第一行必须先做序号 + 会话双校验，再动 chip。 */
    const skills = between(src, 'function applyTaskSkills(prompt)', 'function settingsSignature(hit)');
    const attach = between(skills, 'var attach = function (skills) {', 'var kit = window.GourdComposerKit;');
    const guardAt = attach.indexOf('if (seq !== settingsApplySeq || sid !== currentSession()) return;');
    const clearAt = attach.indexOf('clearSkillChips');
    assert.ok(guardAt >= 0, '技能回调必须校验「还是那一次套用 + 还是那个会话」');
    assert.ok(clearAt > guardAt, '校验必须在 clearSkillChips 之前（否则先清了别人的 chip 才发现不对）');
    assert.match(skills, /var seq = settingsApplySeq;/, '必须取发起时的套用序号');
    assert.match(skills, /var sid = applyingSid;/, '必须取发起时的会话');
    /* ② 连接器：**必须同步套用，且未设置一律按「一个都不给」**（2026-12-23 用户报障
       「创建定时任务时一个都没选，执行时却把所有已启用连接器全选中」）。
       旧实现在 mcpServers 不是数组时异步拉清单 → 把全部已启用连接器写进执行会话
       （applyTaskSelection 会落盘），既让界面显示成全选、也与内核门控脱节。
       现在没有异步回调可作废，因此判据反过来钉「不得再有那条异步分支」。 */
    const set = between(src, 'function applyTaskSettings(hit, sid)', 'function hide()');
    assert.doesNotMatch(set, /loadConnectorLists/,
        '连接器套用不得再异步拉清单（全开语义已废止，见 applyTaskSettings 注释）');
    assert.match(set, /cp\.applyTaskSelection\(sid, Array\.isArray\(hit\.mcpServers\) \? hit\.mcpServers : \[\]\);/,
        '未设置 / null 必须按空选集套用（fail-closed），不得退化成「全部已启用连接器」');
    /* ③ 序号必须在真正套用时推进（指纹相同提前 return 的那条路不得推进）。 */
    assert.match(set, /var applySeq = \+\+settingsApplySeq;/, '必须推进套用序号');
    assert.match(set, /applyingSid = sid;/, '必须记下正在套用的会话');
});

/**
 * 【codereview 2026-12-19 · P1】`taskOverridesFor` 的覆盖必须带有效期。
 *
 * 这份覆盖只用来挡「同一次进入会话时并发在途的那个 /web/chat/models 响应」。若那个响应
 * 先于套用到达（cached 时压根不发请求），覆盖会一直滞留 —— 此后任何一次回显都会把用户在
 * 会话里手改的模型/档位又改回任务设置，直接违背「用户想自己改就自己改」。
 */
test('★ composer：任务设置覆盖必须带有效期（不得长期钉住用户手改的值）', () => {
    const src = code();
    const ov = between(src, 'taskOverridesFor: function (sid)', '\n        }');
    assert.match(ov, /if \(!ov\.at \|\| \(Date\.now\(\) - ov\.at\) > 15000\) return null;/,
        '过期的覆盖必须返回 null（否则用户手改的值会被任务设置改回去）');
    const set = between(src, 'function applyTaskSettings(hit, sid)', 'function hide()');
    assert.match(set, /at: Date\.now\(\)/, '套用时必须记下时间戳');
    /* 反例锁：不得退回「无条件返回覆盖」的写法（`return ov;` 之前必须先判有效期）。 */
    const retAt = ov.indexOf('return ov;');
    const expireAt = ov.indexOf('(Date.now() - ov.at) > 15000');
    assert.ok(retAt >= 0 && expireAt >= 0 && expireAt < retAt,
        '返回覆盖之前必须先判有效期（否则用户手改的值会被任务设置长期钉住）');
});

/**
 * 【codereview 2026-12-19 · P1】内容区详情的视口锚定锁必须具名持有。
 *
 * 那把锁是全局单例且无主，历史向上翻页（loadMoreMessages）也在用。旧实现在 closeTurn 里
 * 无条件 releaseScrollAnchor() —— 用户正在读记录时点了「返回」，会把翻页仍在生效的锁提前
 * 放掉，表现为「往上翻历史时视口突然被流式拽回底部」。
 */
test('★ 内容区详情的视口锚定锁必须具名持有（不得误放历史翻页的锁）', () => {
    const src = code();
    const open = between(src, 'function openTurn()', 'function closeTurn()');
    const close = between(src, 'function closeTurn()', 'function i18nTranslate(');
    assert.match(open, /holdScrollAnchorAs\('scheduled-runs', 120000\)/, '加锁必须走具名 API');
    assert.match(close, /releaseScrollAnchorAs\('scheduled-runs'\)/, '解锁必须走具名 API');
    /* 反例锁：不得在收口处无条件释放全局锁。 */
    assert.doesNotMatch(close, /^\s*if \(typeof releaseScrollAnchor === 'function'\) \{ try \{ releaseScrollAnchor\(\);/m,
        '不得无条件释放全局锁（会连带放掉历史翻页仍在生效的锁）');
    /* app-base 必须真的提供具名 API，且语义是「不是自己加的锁绝不放」。 */
    const base = read('js/app-base.js');
    assert.match(base, /function holdScrollAnchorAs\(owner, maxMs\)/, 'app-base 必须提供具名加锁');
    assert.match(base, /function releaseScrollAnchorAs\(owner\)/, 'app-base 必须提供具名解锁');
    assert.match(base, /if \(!rec\) return;\s*\/\/ 不是自己加的锁：绝不放/,
        '不是自己加的锁必须直接返回（不得释放）');
    assert.match(base, /if \(rec\.preHeld\) return;/, '加锁前已被别人持有时，收口只放手不释放');
});

/**
 * 【codereview 2026-12-19 · P1】关闭内容区详情时不得把别的会话的滚动位置写回去。
 *
 * 打开期间用户可能已切到别的会话（wrap 里已是另一个会话的 DOM），把 prevScrollTop 写回去
 * 等于把 B 会话跳到一个与它无关的位置。
 */
test('★ 关闭内容区详情只在同一会话内还原滚动位置', () => {
    const src = code();
    const open = between(src, 'function openTurn()', 'function closeTurn()');
    const close = between(src, 'function closeTurn()', 'function i18nTranslate(');
    assert.match(open, /openedSid = currentSession\(\);/, '打开时必须记下当时的会话');
    assert.match(close, /if \(openedSid && openedSid === currentSession\(\)\) \{/,
        '还原滚动位置前必须确认还是同一个会话');
    const guardAt = close.indexOf('if (openedSid && openedSid === currentSession()) {');
    const restoreAt = close.indexOf('wrap.scrollTop = prevScrollTop;');
    assert.ok(guardAt >= 0 && restoreAt > guardAt, '还原必须落在会话校验之内');
    assert.match(close, /openedSid = '';/, '收口后必须清空记录');
});

/**
 * 【codereview 2026-12-19 · P2】答复必须走 ensureAssistantBubble，不得短路。
 *
 * `sess.currentBubbleEl || ensureAssistantBubble(sess)` 在指针非空时短路，会跳过
 * ensureAssistantBubble 自带的「孤儿指针自愈」——指针非空但已脱离文档时正文会被写进
 * 游离节点，用户看到「这一轮没有答复」。
 */
test('★ 答复必须走 ensureAssistantBubble（不得短路掉孤儿指针自愈）', () => {
    const src = code();
    const detail = between(src, 'function renderDetail(', 'function stopPoll()');
    assert.doesNotMatch(detail, /sess\.currentBubbleEl \|\| ensureAssistantBubble\(sess\)/,
        '不得用指针短路（会跳过孤儿指针自愈，正文可能写进游离节点）');
    assert.match(detail, /var el = ensureAssistantBubble\(sess\);/, '答复必须走 ensureAssistantBubble');
});
