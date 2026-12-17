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
});

test('搜索按 name/displayName 任意包含匹配，@ 别名只路由到子代理', () => {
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
    api.showCmdComplete(api.input, api.panel, '@');
    assert.deepEqual(Array.from(api.panel.items, item => item.getAttribute('data-type')), ['subagent']);
});

test('真实选择逻辑：命令不双 /，代理行首回填并替换已有 @ 路由', () => {
    const api = loadCmdApi();
    api.commandList = [{ name: 'compact', type: 'command' }];
    api.input.value = '/co'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/co'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.equal(api.input.value, '/compact ');

    api.commandList = [{ name: 'agent', type: 'subagent' }];
    api.input.value = 'later /ag'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/ag'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.equal(api.input.value, '@agent later ');

    api.input.value = '@old body /ag'; api.input.selectionStart = api.input.value.length;
    api.showCmdComplete(api.input, api.panel, '/ag'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(api.input, api.panel);
    assert.equal(api.input.value, '@agent body ');
});

test('自动化宿主与聊天一致映射代理，技能回填 /id；聊天技能仍创建 chip', () => {
    const api = loadCmdApi();
    const auto = makeElement('autoPrompt');
    api.commandList = [{ name: 'agent', type: 'subagent' }];
    auto.value = 'question /ag'; auto.selectionStart = auto.value.length;
    api.showCmdComplete(auto, api.panel, '/ag'); api.cmdActiveIndex = 0;
    api.applyCmdSelection(auto, api.panel);
    assert.equal(auto.value, '@agent question ');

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

test('技能与代理入口统一唤起 / 补全；automation 行为保持一致', () => {
    for (const id of ['welcomeSkillBtn', 'chatSkillBtn', 'welcomeAgentBtn', 'chatAgentBtn']) {
        const tag = chat.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
        assert.ok(tag, 'missing #' + id);
        assert.doesNotMatch(tag[0], /plus-submenu-trigger|data-submenu=/);
    }
    for (const id of ['welcomeSkillPanel', 'chatSkillPanel', 'welcomeSkillSearch', 'chatSkillSearch']) {
        assert.doesNotMatch(chat, new RegExp('id="' + id + '"'));
    }
    assert.ok(history.includes("$('#welcomeSkillBtn, #welcomeAgentBtn').on('click'"));
    assert.ok(history.includes("$('#chatSkillBtn, #chatAgentBtn').on('click'"));
    assert.match(history, /triggerCmdComplete\(welcomeInput, \$welcomeCmdComplete\[0\], '\/'\)/);
    assert.match(history, /triggerCmdComplete\(chatInput, \$chatCmdComplete\[0\], '\/'\)/);
    assert.match(history, /function handleInputForCommands[\s\S]*?showCmdComplete\(inputEl, completeEl, inputEl\.value\.substring\(token\.start, token\.end\)\)/,
        '键入 / 仍从当前 token 调用同一补全逻辑');
    assert.match(history, /prefix\.charAt\(0\) === '@' \? '@' : '\/'/);
    assert.match(automation, /'#autoSkillBtn, #autoAgentBtn',[\s\S]*?triggerAutoCmd\('\/'\)/);

    /* 外部点击收起器必须放过全部四个入口：按钮 handler 先开面板，同一次 click 随后冒泡到
       document，漏排除任何一个都会「刚打开就被这次点击关掉」（点了没反应）。
       技能项曾被从这份排除名单里删掉（只留了代理项），正是这个缺陷。 */
    const guard = history.match(/\$\(document\)\.on\('click', function\(e\) \{[\s\S]*?hideCmdComplete\(\);[\s\S]*?\}\);/);
    assert.ok(guard, '外部点击收起器缺失');
    for (const id of ['welcomeSkillBtn', 'chatSkillBtn', 'welcomeAgentBtn', 'chatAgentBtn']) {
        assert.ok(guard[0].includes("'#" + id + "'"), '外部点击收起器未排除 #' + id + '，面板会被同一次点击关掉');
    }
    assert.doesNotMatch(history, /renderSkillSubmenus|plus-submenu-skills|plus-skill-option/,
        '旧的技能二级面板渲染已随统一 / 入口删除，不应残留死代码');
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
