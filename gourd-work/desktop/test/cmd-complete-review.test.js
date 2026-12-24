'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

const desktop = path.resolve(__dirname, '..');
const read = p => fs.readFileSync(path.join(desktop, p), 'utf8');
const history = read('ui/js/app-history.js');
const automation = read('ui/js/app-automation.js');
const chat = read('ui/chat.html');
/* 【2026-12-17 用户拍板「整个对话框抽成公共的，三处共用一个组件」】
   骨架已收进 app-composer-dom.js，chat.html 里换成占位节点。断言改读公共组件的真实产出。 */
const composerDom = require(path.join(desktop, 'ui/js/app-composer-dom.js'));
const welcomeHtml = composerDom.html(composerDom.CONFIGS.welcome);
const chatComposerHtml = composerDom.html(composerDom.CONFIGS.chat);
const autoComposerHtml = composerDom.html(composerDom.CONFIGS.auto);
const chatMarkup = welcomeHtml + chatComposerHtml;
const css = read('ui/css/app.css');

function sliceFunction(src, signature) {
    const start = src.indexOf(signature);
    assert.notEqual(start, -1, 'missing function: ' + signature);
    const open = src.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error('unbalanced function: ' + signature);
}

function makeElement(id, rect = { top: 400, bottom: 430 }) {
    const attrs = {};
    const classes = new Set();
    const el = {
        id, attrs, style: {}, value: '', selectionStart: 0, parentElement: null,
        clientTop: 0, clientHeight: 0,
        getBoundingClientRect: () => rect,
        setAttribute(name, value) { attrs[name] = String(value); },
        removeAttribute(name) { delete attrs[name]; },
        getAttribute(name) { return attrs[name] == null ? null : attrs[name]; },
        setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
        focus() {}, scrollIntoView() {}
    };
    el.classList = {
        add(name) { classes.add(name); }, remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
        toggle(name, force) { const on = force === undefined ? !classes.has(name) : !!force; on ? classes.add(name) : classes.delete(name); return on; }
    };
    return el;
}

function makeJQuery() {
    function J(target) {
        const els = target && target.__jq ? target.els : (Array.isArray(target) ? target : target ? [target] : []);
        const w = {
            __jq: true, els, get length() { return els.length; },
            html(value) {
                const el = els[0];
                if (!el) return w;
                el.innerHTML = value;
                el.items = [];
                const re = /<div class="cmd-complete-item"([^>]*)>/g;
                let match;
                while ((match = re.exec(value))) {
                    const attrs = {};
                    for (const attr of match[1].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[attr[1]] = attr[2];
                    const item = makeElement(attrs.id);
                    Object.assign(item.attrs, attrs);
                    el.items.push(item);
                }
                return w;
            },
            attr(name, value) { if (value === undefined) return els[0] && els[0].attrs[name]; els.forEach(el => el.setAttribute(name, value)); return w; },
            addClass(names) { els.forEach(el => names.split(/\s+/).forEach(n => el.classList.add(n))); return w; },
            removeClass(names) { els.forEach(el => names.split(/\s+/).forEach(n => el.classList.remove(n))); return w; },
            hasClass(name) { return !!els[0] && els[0].classList.contains(name); },
            find(selector) { return selector === '.cmd-complete-item' ? J(els.flatMap(el => el.items || [])) : J([]); },
            eq(index) { return J(els[index] ? [els[index]] : []); },
            remove() { return w; }
        };
        els.forEach((el, i) => { w[i] = el; });
        return w;
    }
    return J;
}

function loadCmdApi() {
    const input = makeElement('chatInput');
    const panel = makeElement('chatCmdComplete', { top: 0, bottom: 0 });
    panel.items = [];
    const welcome = makeElement('welcomeInput');
    const jq = makeJQuery();
    const sandbox = {
        window: { innerHeight: 600 },
        document: { body: null, documentElement: { clientHeight: 600 } },
        getComputedStyle: () => ({ overflowY: 'visible' }),
        $: jq,
        closeAllToolbarPanels() {}, autoResize() {},
        escapeHtml: value => String(value), escapeAttr: value => String(value),
        commandsLoaded: true,
        commandList: [
            { name: 'alpha', displayName: 'Alpha', type: 'skill', description: 'first skill' },
            { name: 'beta', displayName: 'Beta', type: 'skill', description: 'second skill' },
            { name: 'general', type: 'subagent', description: 'general agent' },
            { name: 'compact', type: 'command', description: 'compact history' }
        ],
        GourdI18n: { t: key => ({ 'app.skills': 'Skills', 'app.subagent': 'Subagents', 'automation.instruction': 'Commands' }[key] || key) },
        cmdVisibleItems: [], cmdActiveIndex: -1, cmdActivePanel: null, cmdActiveInput: null, cmdTrigger: null,
        addSkillChip(inputEl, cmd) { inputEl.chips = (inputEl.chips || []).concat(cmd.name); },
        welcomeInput: welcome, chatInput: input,
        $welcomeCmdComplete: jq(makeElement('welcomeCmdComplete')),
        $chatCmdComplete: jq(panel), input, panel
    };
    vm.createContext(sandbox);
    const signatures = [
        'function layoutCmdCompletePanel(inputEl, panelEl) {',
        'function resetCmdCompleteHost(inputEl, panelEl) {',
        'function showCmdComplete(inputEl, completeEl, prefix) {',
        'function hideCmdComplete() {',
        'function hideCmdCompleteFor(el) {',
        'function replaceCmdToken(inputEl, token, replacement) {',
        'function replaceSubagentRoute(inputEl, token, name) {',
        'function applyCmdSelection(inputEl, completeEl) {',
        'function navigateCmdComplete(e, inputEl, completeEl) {',
        'function findCmdTriggerToken(inputEl) {',
        'function triggerCmdComplete(inputEl, completeEl, prefix) {'
    ];
    vm.runInContext(signatures.map(s => sliceFunction(history, s)).join('\n'), sandbox, { filename: 'app-history.js#cmd-complete-review' });
    return sandbox;
}

test('统一 / 面板显示分组、数量、单行描述，标题不进入 option 列表', () => {
    const api = loadCmdApi();
    api.showCmdComplete(api.input, api.panel, '/');
    assert.equal(api.panel.items.length, 4);
    assert.deepEqual(Array.from(api.panel.items, item => item.getAttribute('data-type')), ['skill', 'skill', 'subagent', 'command']);
    for (const group of ['skill', 'subagent', 'command']) assert.match(api.panel.innerHTML, new RegExp('cmd-complete-group-' + group));
    assert.equal((api.panel.innerHTML.match(/cmd-complete-group-title/g) || []).length, 3);
    assert.doesNotMatch(api.panel.innerHTML, /cmd-complete-group-title[^>]*role="option"/);
    assert.match(api.panel.innerHTML, /\(2\)/);
    assert.match(api.panel.innerHTML, /\/compact/);
    assert.doesNotMatch(api.panel.innerHTML, /\/\/compact/);
    assert.match(css, /\.cmd-complete-item \.cmd-desc[^}]*white-space:\s*nowrap/);
    /* 【2026-12-21 用户报障】名字必须完整展示：cmd-name 不得再 nowrap+ellipsis 截断，
       超长时换行兜底，空间让给 desc（desc 才允许截断）。 */
    assert.match(css, /\.cmd-complete-item \.cmd-name \{[^}]*white-space:\s*normal/,
        'cmd-name 必须允许换行，名字完整展示');
    assert.doesNotMatch(css, /\.cmd-complete-item \.cmd-name \{[^}]*text-overflow:\s*ellipsis/,
        'cmd-name 不得再 ellipsis 截断名字');
});

test('搜索按 name/displayName 任意包含匹配；@ 已不再唤醒子代理', () => {
    const api = loadCmdApi();
    api.showCmdComplete(api.input, api.panel, '/ner');
    assert.equal(api.panel.items.length, 1);
    assert.equal(api.panel.items[0].getAttribute('data-type'), 'subagent');
    api.commandList = [
        { name: 'same', displayName: '相同技能', type: 'skill' },
        { name: 'same', displayName: '相同代理', type: 'subagent' },
        { name: 'same', displayName: '相同指令', type: 'command' }
    ];
    api.showCmdComplete(api.input, api.panel, '/相同');
    assert.deepEqual(Array.from(api.panel.items, item => item.getAttribute('data-type')), ['skill', 'subagent', 'command']);
    // 【2026-12 用户拍板】@ 彻底移除：输入 @ 不再触发面板，也不再只列子代理。
    api.showCmdComplete(api.input, api.panel, '@');
    assert.deepEqual(Array.from(api.panel.items, item => item.getAttribute('data-type')), ['skill', 'subagent', 'command']);
    api.input.value = '@'; api.input.selectionStart = 1;
    assert.equal(api.findCmdTriggerToken(api.input), null, '@ 不再是触发符');
});

test('真实选择逻辑：命令不双 /，代理行首回填 /name 并替换已有路由', () => {
    const api = loadCmdApi();
    api.commandList = [{ name: 'compact', type: 'command' }];
    api.input.value = '/co'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/co'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.equal(api.input.value, '/compact ');

    /* 旧路由必须是**已注册子代理**才会被剥掉。`/old` 不在花名册里 → 它是用户手打的
       普通文本（可能是命令/技能/路径），绝不能吃。 */
    api.commandList = [{ name: 'agent', type: 'subagent' }, { name: 'old', type: 'subagent' }];
    api.input.value = '/old body /ag'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/ag'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.equal(api.input.value, '/agent body ', '旧 /name 路由必须被剥掉，不能留下两个路由');

    api.commandList = [{ name: 'agent', type: 'subagent' }];
    api.input.value = 'later /ag'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/ag'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.equal(api.input.value, '/agent later ', '子代理路由必须是 /name，与后端 DirectSubagent::split 同源');
});

/* 【codereview 2026-12-19 · P1】只剥「我们自己回填过的」旧路由，绝不剥用户手打的斜杠段。
   旧实现是 `^\s*[@/]\S+`（无条件吃行首任意斜杠 token）。那是 `@` 时代的写法；唤醒符改成
   `/` 之后同一个正则会吞掉 `/clear 帮我看看`、`/design/lanhu 帮我看看`、`/usr/bin/env python`
   的行首段 —— 用户选一个子代理，自己手打的命令/技能/路径就凭空消失。 */
test('子代理回填不得吞掉用户手打的命令 / 技能 / 路径行首段', () => {
    const api = loadCmdApi();
    api.commandList = [{ name: 'agent', type: 'subagent' }];
    const pick = (value) => {
        api.input.value = value; api.input.selectionStart = value.length;
        api.showCmdComplete(api.input, api.panel, '/ag'); api.cmdActiveIndex = 0;
        api.applyCmdSelection(api.input, api.panel);
        return api.input.value;
    };
    assert.equal(pick('/clear 帮我看看 /ag'), '/agent /clear 帮我看看 ',
        '用户手打的 /clear 必须原样保留（它是内建命令，被吃掉等于命令凭空消失）');
    assert.equal(pick('/design/lanhu 帮我看看 /ag'), '/agent /design/lanhu 帮我看看 ',
        '两级技能名必须原样保留');
    assert.equal(pick('/usr/bin/env python /ag'), '/agent /usr/bin/env python ',
        '路径不得被当成旧路由剥掉');
    // 反向：确实是我们回填过的子代理路由，仍然必须被剥掉（否则留下两个路由）
    api.commandList = [{ name: 'agent', type: 'subagent' }, { name: 'explore', type: 'subagent' }];
    assert.equal(pick('/explore 正文 /ag'), '/agent 正文 ',
        '已注册的旧子代理路由必须被剥掉');
});

test('自动化宿主与聊天一致映射代理，技能回填 /id；聊天技能仍创建 chip', () => {
    const api = loadCmdApi();
    const auto = makeElement('autoPrompt');
    api.commandList = [{ name: 'agent', type: 'subagent' }];
    auto.value = 'question /ag'; auto.selectionStart = auto.value.length;
    api.showCmdComplete(auto, api.panel, '/ag'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(auto, api.panel);
    assert.equal(auto.value, '/agent question ');

    api.commandList = [{ name: 'skill-id', displayName: 'Readable skill', type: 'skill' }];
    auto.value = '/skill'; auto.selectionStart = auto.value.length;
    api.showCmdComplete(auto, api.panel, '/skill'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(auto, api.panel);
    assert.equal(auto.value, '/skill-id ');

    api.input.value = '/skill'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/skill'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.deepEqual(Array.from(api.input.chips), ['skill-id']);
    assert.equal(api.input.value, '');
});

test('技能走二级面板（与连接器同构）、子代理仍直开 / 补全；automation 行为保持一致', () => {
    /* 【2026-12-17 用户拍板】技能选择改成二级页面（和连接器一样），同时保留 `/` 快捷触发。
       因此：技能按钮必须是 plus-submenu-trigger 且带 data-submenu；子代理仍是普通菜单项
       （它只有 @ 路由一种形态，没有二级列表可画）。 */
    for (const id of ['welcomeSkillBtn', 'chatSkillBtn']) {
        const tag = chatMarkup.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
        assert.ok(tag, 'missing #' + id);
        assert.match(tag[0], /plus-submenu-trigger/, id + ' 必须打开技能二级面板');
        assert.match(tag[0], new RegExp('data-submenu="' + id.replace('Btn', 'Panel') + '"'));
    }
    for (const id of ['welcomeAgentBtn', 'chatAgentBtn']) {
        const tag = chatMarkup.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
        assert.ok(tag, 'missing #' + id);
        assert.doesNotMatch(tag[0], /plus-submenu-trigger|data-submenu=/);
    }
    // 技能面板：两套宿主各一份，id 不重复
    for (const id of ['welcomeSkillPanel', 'chatSkillPanel', 'welcomeSkillSearch', 'chatSkillSearch',
        'welcomeSkillList', 'chatSkillList']) {
        assert.equal(chatMarkup.split('id="' + id + '"').length - 1, 1, id + ' 必须恰好出现一次');
    }
    // 技能按钮不再直开 / 补全（否则会与二级面板打架：面板刚开就被补全抢焦点/收起）
    assert.ok(!history.includes("$('#welcomeSkillBtn, #welcomeAgentBtn').on('click'"),
        '技能按钮不得再绑直开 / 补全（已改为二级面板）');
    assert.ok(history.includes("$('#welcomeAgentBtn').on('click'"), '子代理按钮仍直开 / 补全');
    assert.ok(history.includes("$('#chatAgentBtn').on('click'"), '子代理按钮仍直开 / 补全');
    assert.match(history, /triggerCmdComplete\(welcomeInput, \$welcomeCmdComplete\[0\], '\/'\)/);
    assert.match(history, /triggerCmdComplete\(chatInput, \$chatCmdComplete\[0\], '\/'\)/);
    assert.match(history, /function handleInputForCommands[\s\S]*?showCmdComplete\(inputEl, completeEl, inputEl\.value\.substring\(token\.start, token\.end\)\)/,
        '键入 / 仍从当前 token 调用同一补全逻辑（快捷触发保留）');
    assert.match(history, /prefix\.replace\(\/\^\[\/@\]\/, ''\)\.toLowerCase\(\)/);
    // `/` 快捷触发不得被这次改造弄丢：输入框仍接同一套触发段判定
    assert.match(history, /\$\(welcomeInput\)\.on\('input', handleInputForCommands\)/);
    assert.match(history, /\$\(chatInput\)\.on\('input', handleInputForCommands\)/);

    /* 外部点击收起器只需放过仍会开 / 面板的入口（子代理）。
       技能项已不再开 / 面板，留在名单里会掩盖「面板其实不该由它打开」这个事实。 */
    const guard = history.match(/\$\(document\)\.on\('click', function\(e\) \{[\s\S]*?hideCmdComplete\(\);[\s\S]*?\}\);/);
    assert.ok(guard, '外部点击收起器缺失');
    for (const id of ['welcomeAgentBtn', 'chatAgentBtn']) {
        assert.ok(guard[0].includes("'#" + id + "'"), '外部点击收起器未排除 #' + id + '，面板会被同一次点击关掉');
    }
    /* 旧的技能二级面板渲染（v1：自带一套 renderSkillSubmenus + plus-skill-option 类名）
       已随统一 / 入口删除；新的实现走公共层 kit + `.skill-pick-option`，不得复活旧类名。 */
    assert.doesNotMatch(history, /renderSkillSubmenus|plus-skill-option/,
        '旧的技能二级面板渲染不应残留死代码');
});

test('技能二级面板：挂卡走 app-history 的 addSkillChip（单一实现），清单与 / 补全同源', () => {
    const picker = read('ui/js/app-skill-picker.js');
    const kit = read('ui/js/app-composer-kit.js');
    const bootstrap = read('ui/js/app-bootstrap.js');
    const css = read('ui/css/app.css');

    // 面板点选必须调 app-history 导出的同一个挂卡函数（重复挂卡被拒 / chip 显隐同步都只有一份）
    assert.match(history, /window\.addSkillChip = addSkillChip;/, 'app-history 必须导出 addSkillChip');
    assert.match(picker, /window\.addSkillChip\(/, '面板点选必须走 addSkillChip');
    assert.match(picker, /data-skill-id/, '行上必须带真实 id（展示名不参与路由）');
    // 清单同源：内核 /web/chat/hints 的 type === 'skill'
    assert.match(kit, /HINTS_URL = '\/web\/chat\/hints'/);
    assert.match(kit, /it\.type === 'skill' && it\.name/, '只认 skill 行，且必须有路由键');
    assert.match(picker, /kit\(\)\.renderSkillOptions\(/, '渲染必须走公共层（定时任务页复用同一份）');
    // 装载顺序：picker 在 app-history（addSkillChip）与 kit 之后
    const at = bootstrap.indexOf("'/js/app-skill-picker.js'");
    assert.ok(at > 0, 'APP_SCRIPTS 必须装载 skill picker');
    assert.ok(at > bootstrap.indexOf("'/js/app-history.js'"), '必须在 app-history 之后');
    assert.ok(at > bootstrap.indexOf("'/js/app-composer-kit.js'"), '必须在公共层之后');
    // 样式存在（否则面板行是裸文本）
    assert.match(css, /\.skill-pick-option \{/);
    assert.match(css, /\.skill-pick-option\.picked \{/);
});

test('定时任务页与聊天页共用同一套输入框能力（连接器 / 电脑控制 / 技能）', () => {
    const kit = read('ui/js/app-composer-kit.js');
    const picker = read('ui/js/app-connector-picker.js');
    const computer = read('ui/js/app-computer-use.js');
    const bootstrap = read('ui/js/app-bootstrap.js');
    const scheduledApi = fs.readFileSync(path.join(desktop, '..', 'core/src/server/scheduled_api.rs'), 'utf8');
    const scheduledTask = fs.readFileSync(path.join(desktop, '..', 'core/src/scheduled_task.rs'), 'utf8');
    const scheduledRunner = fs.readFileSync(path.join(desktop, '..', 'core/src/server/scheduled_runner.rs'), 'utf8');

    // ① 公共层必须先于两个消费方装载
    const kitAt = bootstrap.indexOf("'/js/app-composer-kit.js'");
    assert.ok(kitAt > 0, 'APP_SCRIPTS 必须装载公共层');
    assert.ok(kitAt < bootstrap.indexOf("'/js/app-connector-picker.js'"), '公共层须在连接器选择器之前');
    assert.ok(kitAt < bootstrap.indexOf("'/js/app-computer-use.js'"), '公共层须在电脑控制之前');
    assert.ok(kitAt < bootstrap.indexOf("'/js/app-automation.js'"), '公共层须在定时任务页之前');

    // ② 聊天页两个消费方不得再各自实现清单拉取 / 渲染 / 确认框
    assert.doesNotMatch(picker, /CLI_LIST_URL|SERVERS_URL/, '连接器选择器不得再自己拉清单（已收敛到公共层）');
    assert.match(picker, /kit\(\)\.renderConnectorOptions\(/);
    assert.match(picker, /kit\(\)\.aliveSet\(/, '修剪存活集合必须用公共层（两路并集）');
    assert.doesNotMatch(computer, /RISK_ICONS|BADGE_ICON/, '电脑控制不得再自带一套确认弹窗图标');
    assert.match(computer, /GourdComposerKit\.openComputerConfirm/, '必须复用公共层的风险确认');

    // ③ 定时任务页复用同一份
    assert.match(automation, /GourdComposerKit\.openComputerConfirm/, '定时任务电脑控制必须走同一个确认框');
    assert.match(automation, /kit\(\)\.renderConnectorOptions\(/);
    assert.match(automation, /kit\(\)\.renderSkillOptions\(/);
    assert.ok(autoComposerHtml.includes('id="autoConnectorBtn"'), '定时任务 + 菜单必须有连接器入口');
    assert.ok(autoComposerHtml.includes('id="autoComputerCurrent"'), '定时任务托盘必须有电脑控制开关');
    assert.match(autoComposerHtml, /id="autoSkillBtn"[^>]*data-submenu="autoSkillPanel"/, '定时任务技能也走二级面板');

    /* ④ 两态语义（2026-12-23 用户报障「创建定时任务时一个都没选，执行时全部已启用连接器
       全被选中」）：未设置不再等于「内核放行全部已启用连接器」—— null 与 [] 都是「一个
       都不给」，前端永远发显式数组，内核 scheduled_runner 同口径 fail-closed。 */
    assert.match(automation, /mcpServers: \[\]/, 'formState 初值必须是空选集（新建任务默认不给任何连接器）');
    assert.match(automation, /mcpServers: JSON\.stringify\(Array\.isArray\(formState\.mcpServers\) \? formState\.mcpServers : \[\]\)/,
        '保存时永远发显式数组（没勾就是 "[]" = 一个都不给）');
    assert.doesNotMatch(automation, /Array\.isArray\(formState\.mcpServers\) \? JSON\.stringify\(formState\.mcpServers\) : null/,
        '不得再把「未设置」发成 null（那会让执行会话放行全部已启用连接器）');
    assert.match(automation, /Array\.isArray\(x\.mcpServers\) \? x\.mcpServers\.slice\(\) : \[\]/,
        '编辑回填必须把历史任务的 null 归一成空选集');
    assert.match(automation, /computerUse: formState\.computerUse === true \? 'true' : 'false'/);

    // ⑤ 内核：提交通道必须收 multipart（此前 Form 提取器 → 415，附件/连接器/电脑控制全丢）
    assert.match(scheduledApi, /struct ScheduledPayload<T>/, 'add/update 必须用自带的 multipart 提取器');
    assert.doesNotMatch(scheduledApi, /Form\(form\): Form<Scheduled(?:Add|Update)Form>/, '不得再用只认 urlencoded 的 Form');
    assert.match(scheduledApi, /attachmentKeepPaths/, '编辑态保留清单必须自己收（同名键多次 append）');
    assert.match(scheduledApi, /parse_computer_use_field/, '电脑控制判定必须 fail-closed');
    assert.match(scheduledApi, /"true" \| "1" \| "on" \| "yes"/);
    // ⑥ 内核：update 必须真的能改连接器 / 电脑控制（此前 patch 被静默丢弃）
    assert.match(scheduledTask, /pub computer_use: Option<bool>/);
    assert.match(scheduledTask, /rename = "computerUse"/);
    assert.match(scheduledTask, /patch\.get\("mcpServers"\)/, 'update 必须接连接器选集');
    assert.match(scheduledTask, /patch\.get\("computerUse"\)/, 'update 必须接电脑控制');
    // ⑦ 内核：运行时必须真的按这两条轴门控，并在结束时释放按住的键
    assert.match(scheduledRunner, /\.with_computer\(computer_allowed\)/);
    assert.match(scheduledRunner, /task\.computer_use\.unwrap_or\(false\)/, '缺省必须关闭');
    assert.match(scheduledRunner, /crate::computer::imp::release_all\(\)/, '收尾必须释放键鼠');
    /* ⑦b 连接器门控必须 fail-closed（2026-12-23 用户报障「创建定时任务时一个都没选，
       执行时所有已启用连接器全被选中」）：未设置一律按空集处理，gate 始终存在。 */
    assert.match(scheduledRunner, /\.with_mcp_servers\(Some\(connector_axis\.clone\(\)\)\)/,
        '工具门必须始终按连接器轴收窄');
    assert.doesNotMatch(scheduledRunner, /None => None/,
        '不得再有「没选集就不建 gate（= 放行全部已启用连接器）」的分支');
});

test('键盘导航只遍历 option，IME 期间不截获选择', () => {
    const api = loadCmdApi();
    api.showCmdComplete(api.input, api.panel, '/');
    const key = name => ({ key: name, preventDefault() { this.defaultPrevented = true; } });
    const composing = key('ArrowDown'); composing.isComposing = true;
    assert.equal(api.navigateCmdComplete(composing, api.input, api.panel), false);
    api.navigateCmdComplete(key('ArrowDown'), api.input, api.panel);
    assert.equal(api.input.getAttribute('aria-activedescendant'), 'chatCmdComplete-option-0');
    assert.equal(api.panel.items[0].getAttribute('aria-selected'), 'true');
});
