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
const loopApi = read(path.join(desktop, '..', 'core/src/server/loop_api.rs'));

test('定时任务表单不渲染高级设置或轮次上限，并从更新请求省略可选 maxIterations patch', () => {
    assert.doesNotMatch(js, /autoMaxIter|autoAdvanced(?:Toggle)?|auto-advanced-toggle/);
    assert.doesNotMatch(js, /maxIterations/);
    assert.doesNotMatch(css, /auto-advanced-toggle|高级设置/);

    const updateForm = loopApi.slice(loopApi.indexOf('pub struct LoopUpdateForm'), loopApi.indexOf('/// POST /web/chat/loop/update'));
    assert.match(updateForm, /pub max_iterations: Option<u32>/,
        '后端轮次限制仍是 optional patch 字段');
    assert.match(loopApi, /if let Some\(v\) = form\.max_iterations \{ patch\.insert\("maxIterations"/,
        '确认缺少字段会保留旧值，而非清零');
});

test('自动化指令区采用欢迎态 composer 视觉但保留本页事件和底部表单操作', () => {
    assert.match(js, /id="autoComposer"/);
    assert.match(js, /id="autoPrompt" class="auto-composer-textarea" rows="1"/);
    assert.match(js, /id="autoCmdComplete"/);
    for (const id of ['autoAttachmentsWrap', 'autoAttachInput', 'autoImageInput', 'autoSkillBtn', 'autoAgentBtn',
        'autoModelSelector', 'autoWsSelector', 'autoAccessSelector', 'autoSaveBtn', 'autoTriggerBtn']) {
        assert.ok(js.includes('id="' + id + '"'), '缺少任务表单功能 #' + id);
    }
    assert.match(js, /window\.GourdCmdComplete\.navigate\(e, autoPromptEl\(\), autoCmdEl\(\)\)/,
        '命令补全仍须针对 autoPrompt');
    assert.match(js, /id="autoSaveBtn"/);
    assert.match(js, /id="autoTriggerBtn"/);
    assert.doesNotMatch(js, /welcomeSendBtn|welcome-send-btn|class="send-btn/,
        '不接入聊天发送按钮');
    assert.doesNotMatch(js, /id="auto(?:Conn|Computer)/,
        '不提供 Loop API 无法持久化的连接器 / 电脑控制');
    assert.doesNotMatch(js, /class="(?:input-box|welcome-input-box)/,
        '不复用会触发首页全局事件的容器类');

    assert.match(chat, /class="welcome-input-box"/);
    assert.match(chat, /<div class="welcome-toolbar">/);
    assert.match(appCss, /\.welcome-input-box \{[^}]*box-shadow: var\(--shadow-lg\), 0 0 0 3px rgba\(var\(--accent-rgb\),\.07\)/);
    assert.match(appCss, /\.welcome-toolbar \{[^}]*padding: 6px 10px/);
    assert.match(css, /\.auto-composer \{[^}]*box-shadow: var\(--shadow-lg\), 0 0 0 3px rgba\(var\(--accent-rgb\), \.07\)/);
    assert.match(css, /\.auto-composer-toolbar\s*\{[^}]*padding: 6px 10px/);
});
