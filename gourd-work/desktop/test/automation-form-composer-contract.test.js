'use strict';
/** 定时任务表单 composer / 可选 PATCH 字段契约。 */
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const desktop = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const js = read(path.join(desktop, 'ui/js/app-automation.js'));
const css = read(path.join(desktop, 'ui/css/automation.css'));
const chat = read(path.join(desktop, 'ui/chat.html'));
const appCss = read(path.join(desktop, 'ui/css/app.css'));
const scheduledApi = read(path.join(desktop, '..', 'core/src/server/scheduled_api.rs'));
/* 【2026-12-17 用户拍板「整个对话框抽成公共的，三处共用一个组件」】
   骨架已从三份收敛成一份（app-composer-dom.js）。断言随之改为读**公共组件的真实产出**，
   而不是断言「骨架字符串写在哪个文件里」—— 后者只钉住文件位置，前者才钉住行为：
   任务页调 GourdComposerDom.html(CONFIGS.auto) 必须真的产出这些节点。 */
const composerDom = require(path.join(desktop, 'ui/js/app-composer-dom.js'));
const autoHtml = composerDom.html(composerDom.CONFIGS.auto);
const welcomeHtml = composerDom.html(composerDom.CONFIGS.welcome);
const chatHtml = composerDom.html(composerDom.CONFIGS.chat);

test('定时任务表单不渲染高级设置或轮次上限，并从更新请求省略可选 maxIterations patch', () => {
    assert.doesNotMatch(js, /autoMaxIter|autoAdvanced(?:Toggle)?|auto-advanced-toggle/);
    assert.doesNotMatch(js, /maxIterations/);
    assert.doesNotMatch(css, /auto-advanced-toggle|高级设置/);

    const updateForm = scheduledApi.slice(scheduledApi.indexOf('pub struct ScheduledUpdateForm'), scheduledApi.indexOf('/// POST /web/chat/scheduled/update'));
    assert.match(updateForm, /pub max_iterations: Option<u32>/,
        '后端轮次限制仍是 optional patch 字段');
    /* rustfmt 会把这条语句按宽度拆成三行（`if let Some(v) = form.max_iterations {` /
       `patch.insert(...)` / `}`），锁单行形状会假红。判据改用跨行匹配，语义不变：
       缺少 maxIterations 字段时**不**进 patch（保留旧值），而不是清零。 */
    assert.match(scheduledApi, /if let Some\(v\) = form\.max_iterations \{\s*patch\.insert\("maxIterations"/,
        '确认缺少字段会保留旧值，而非清零');
});

test('自动化指令区采用欢迎态 composer 视觉但保留本页事件和底部表单操作', () => {
    /* 骨架来自公共组件（真实产出），本页只负责调用 —— 判据钉在产出上 */
    assert.match(js, /window\.GourdComposerDom\.html\(window\.GourdComposerDom\.CONFIGS\.auto\)/,
        '任务页必须调公共组件产骨架，不得自己再拼一份');
    assert.ok(autoHtml.includes('id="autoComposer"'), '公共骨架必须产出 #autoComposer');
    assert.ok(autoHtml.includes('id="autoPrompt"'), '公共骨架必须产出 #autoPrompt（任务页历史 id）');
    assert.ok(autoHtml.includes('class="auto-composer-textarea"'), '输入框必须带任务页自适应高度类');
    assert.ok(autoHtml.includes('id="autoCmdComplete"'), '公共骨架必须产出命令补全宿主');
    for (const id of ['autoAttachmentsWrap', 'autoAttachInput', 'autoImageInput', 'autoSkillBtn', 'autoAgentBtn',
        'autoModelSelector', 'autoWsSelector', 'autoAccessSelector']) {
        assert.ok(autoHtml.includes('id="' + id + '"'), '缺少任务表单功能 #' + id);
    }
    // 页脚操作仍由本页自己产（保存 / 试跑不是 composer 的职责）
    assert.match(js, /id="autoSaveBtn"/);
    assert.match(js, /id="autoTriggerBtn"/);
    assert.match(js, /window\.GourdCmdComplete\.navigate\(e, autoPromptEl\(\), autoCmdEl\(\)\)/,
        '命令补全仍须针对 autoPrompt');
    /* 任务页不发消息：公共骨架按 showSend=false 不得产出语音 / 发送按钮 */
    assert.doesNotMatch(autoHtml, /welcomeSendBtn|welcome-send-btn|class="send-btn/,
        '任务页不接入聊天发送按钮');
    /* 【2026-12-17 反转】连接器 / 电脑控制原先因「Scheduled API 无法持久化」被排除；
       内核已补齐（ScheduledAddForm / ScheduledUpdateForm 收 mcpServers + computerUse，
       scheduled_task 落盘并在 runner 里门控），本页必须提供入口，且与聊天页同一套公共层。 */
    for (const id of ['autoConnectorBtn', 'autoComputerSelector', 'autoSkillPanel', 'autoConnectorPanel']) {
        assert.ok(autoHtml.includes('id="' + id + '"'), '缺少任务表单功能 #' + id);
    }
    assert.match(js, /GourdComposerKit\.openComputerConfirm/, '电脑控制必须复用公共层风险确认门');
    assert.match(js, /kit\(\)\.renderConnectorOptions\(/, '连接器列表必须用公共层渲染');
    assert.match(js, /kit\(\)\.renderSkillOptions\(/, '技能列表必须用公共层渲染');
    /* 技能点选必须真的落到指令里：内核斜杠技能协议只认 `/id ` 文本，
       定时任务页没有 chip 行（prompt 存在表单里、不经 sendMessage 注入），
       所以走文本回填 —— 与 `/` 补全对非聊天宿主的行为一致。判据钉在结果上：
       点选后指令含 `/id `、同一技能不重复插、面板能看出哪些已在指令里。 */
    assert.match(js, /var token = '\/\{id\} '\.replace\('\{id\}', id\);/, '点选必须生成 /id 段');
    assert.match(js, /if \(value\.indexOf\(token\) >= 0\) return;/, '同一技能不得重复插入');
    assert.match(js, /el\.value = value \+ sep \+ token;/, '点选必须写进指令（否则内核收不到技能）');
    assert.match(js, /function autoAttachedSkillIds\(/, '面板必须能看出哪些技能已在指令里');
    /* 落盘口径（2026-12-23 收敛为两态）：永远发显式 JSON 数组 —— 没勾就是 "[]"
       （一个连接器都不给）。旧写法 `Array.isArray(...) ? JSON.stringify(...) : null`
       在「没碰连接器面板」时发 null → 内核当成未设置 → 执行时放行全部已启用连接器，
       正是用户报障「创建时没选、执行时全选」的根因。 */
    assert.match(js, /mcpServers: JSON\.stringify\(Array\.isArray\(formState\.mcpServers\) \? formState\.mcpServers : \[\]\)/);
    assert.doesNotMatch(js, /mcpServers: Array\.isArray\(formState\.mcpServers\) \? JSON\.stringify\(formState\.mcpServers\) : null/,
        '不得再把「未设置」发成 null（全开旧口径已废止）');
    assert.match(js, /formState\.mcpServers = Array\.isArray\(x\.mcpServers\) \? x\.mcpServers\.slice\(\) : \[\];/,
        '编辑历史任务时 null 必须归一成空选集（与内核 fail-closed 同口径）');
    assert.match(js, /computerUse: formState\.computerUse === true \? 'true' : 'false'/);
    assert.match(scheduledApi, /#\[serde\(rename = "mcpServers", default\)\]/, '内核必须真的收 mcpServers');
    assert.match(scheduledApi, /#\[serde\(rename = "computerUse", default\)\]/, '内核必须真的收 computerUse');
    /* 任务页容器类不得是会触发首页全局事件的 input-box / welcome-input-box（会被
       app-streaming.js 抢焦点）。判据读公共骨架的**真实产出**。 */
    assert.doesNotMatch(autoHtml, /class="(?:input-box|welcome-input-box)/,
        '不复用会触发首页全局事件的容器类');

    /* 三处宿主共用同一份骨架：欢迎页/对话页的类名与节点必须仍在（chat.html 里已换成
       占位节点，由 app-bootstrap.js 在加载应用脚本前用 GourdComposerDom.mountAll() 渲染）。 */
    assert.match(welcomeHtml, /class="welcome-input-box"/);
    assert.match(welcomeHtml, /<div class="welcome-toolbar">/);
    assert.match(chatHtml, /class="input-box"/);
    assert.match(chat, /data-composer="welcome"/, 'chat.html 必须留欢迎页占位节点');
    assert.match(chat, /data-composer="chat"/, 'chat.html 必须留对话页占位节点');
    assert.match(appCss, /\.welcome-input-box \{[^}]*box-shadow: var\(--shadow-lg\), 0 0 0 3px rgba\(var\(--accent-rgb\),\.07\)/);
    assert.match(appCss, /\.welcome-toolbar \{[^}]*padding: 6px 10px/);
    assert.match(css, /\.auto-composer \{[^}]*box-shadow: var\(--shadow-lg\), 0 0 0 3px rgba\(var\(--accent-rgb\), \.07\)/);
    assert.match(css, /\.auto-composer-toolbar\s*\{[^}]*padding: 6px 10px/);
});
