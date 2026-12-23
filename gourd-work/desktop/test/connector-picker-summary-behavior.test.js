'use strict';
/**
 * 验证真实连接器选择器脚本的摘要渲染与恢复；DOM/jQuery 仅保留该脚本触及的最小接口，
 * 不依赖浏览器或外部 DOM 包。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const pickerSource = fs.readFileSync(path.join(UI, 'js', 'app-connector-picker.js'), 'utf8');
/* 【2026-12-17 公共封装】picker 的清单拉取 / 图标 / 选项渲染 / 存活集合已收敛到
   app-composer-kit.js（定时任务页复用同一份），picker 不再自带这套实现。
   这里装载**真实的 kit 源码**而不是 stub：stub 会让「两页共用一份实现」这件事在
   测试里失去约束（kit 改了行为，测试照样绿）。kit 只用 $ / window / console，
   harness 的最小 jQuery 足以驱动它。 */
const kitSource = fs.readFileSync(path.join(UI, 'js', 'app-composer-kit.js'), 'utf8');
const chatHtml = fs.readFileSync(path.join(UI, 'chat.html'), 'utf8');

function harness(sessionId = 'session-a') {
    const document = { addEventListener() {} };
    const events = [];
    const requests = [];
    const posts = [];
    const makeNode = (tag, attrs = {}) => ({
        tag, attrs: { ...attrs }, children: [], classes: new Set(),
        text: '', html: '', value: '', hidden: false, triggered: 0,
        getAttribute(name) { return this.attrs[name] == null ? null : this.attrs[name]; }
    });
    const triggers = [
        makeNode('button', { 'data-submenu': 'welcomeConnectorPanel' }),
        makeNode('button', { 'data-submenu': 'chatConnectorPanel' })
    ];
    triggers.forEach(node => {
        const label = makeNode('span');
        node.children.push(label);
    });
    const summaries = [
        makeNode('button', { 'data-panel': 'welcomeConnectorPanel' }),
        makeNode('button', { 'data-panel': 'chatConnectorPanel' })
    ];
    const inputs = [makeNode('input'), makeNode('input')];
    const panels = inputs.map(input => ({ input }));
    const lists = panels.map((panel, i) => Object.assign(makeNode('div'), {
        panel, inSubmenu: true, id: i === 0 ? 'welcomeConnectorList' : 'chatConnectorList'
    }));

    function select(selector) {
        if (selector === document) return [document];
        if (selector === window) return [window];
        if (typeof selector !== 'string') return selector ? [selector] : [];
        if (selector === '.plus-submenu-trigger[data-submenu$="ConnectorPanel"]') return triggers;
        if (selector === '.conn-picked-summary') return summaries;
        if (selector === '.conn-selector') return [];
        if (selector === '#welcomeConnectorList, #chatConnectorList') return lists;
        const trigger = /^\.plus-submenu-trigger\[data-submenu="([^"]+)"\]$/.exec(selector);
        if (trigger) return triggers.filter(node => node.attrs['data-submenu'] === trigger[1]);
        return [];
    }
    function wrap(nodes) {
        const collection = { length: nodes.length };
        nodes.forEach((node, index) => { collection[index] = node; });
        collection.each = fn => { nodes.forEach((node, i) => fn.call(node, i, node)); return collection; };
        collection.children = selector => wrap(nodes.flatMap(node => node.children.filter(child => selector !== 'span' || child.tag === 'span')));
        collection.first = () => wrap(nodes.slice(0, 1));
        collection.toggleClass = (name, enabled) => {
            nodes.forEach(node => enabled ? node.classes.add(name) : node.classes.delete(name));
            return collection;
        };
        collection.removeClass = name => { nodes.forEach(node => node.classes.delete(name)); return collection; };
        collection.hasClass = name => nodes.some(node => node.classes.has(name));
        collection.text = value => {
            if (value === undefined) return nodes[0] && nodes[0].text;
            nodes.forEach(node => { node.text = String(value); });
            return collection;
        };
        collection.html = value => {
            if (value === undefined) return nodes[0] && nodes[0].html;
            nodes.forEach(node => { node.html = String(value); });
            return collection;
        };
        collection.prop = (key, value) => {
            if (value === undefined) return nodes[0] && nodes[0][key];
            nodes.forEach(node => { node[key] = value; });
            return collection;
        };
        collection.attr = (key, value) => {
            if (value === undefined) return nodes[0] && nodes[0].attrs[key];
            nodes.forEach(node => { node.attrs[key] = String(value); });
            return collection;
        };
        collection.removeAttr = key => { nodes.forEach(node => { delete node.attrs[key]; }); return collection; };
        collection.val = () => nodes[0] && nodes[0].value;
        collection.closest = selector => {
            if (selector === '.plus-submenu') return wrap(nodes.map(node => node.panel).filter(Boolean));
            if (selector === '.plus-submenu-connectors') return wrap(nodes.some(node => node.inSubmenu) ? [nodes[0]] : []);
            return wrap([]);
        };
        collection.find = selector => selector === '.plus-submenu-search-input'
            ? wrap(nodes.map(node => node.input).filter(Boolean)) : wrap([]);
        collection.on = (event, selector, handler) => {
            events.push({ event: event.split('.')[0], selector: typeof selector === 'string' ? selector : null,
                handler: typeof selector === 'function' ? selector : handler });
            return collection;
        };
        collection.trigger = event => {
            const isTriggerClick = event === 'click' && nodes.some(node => triggers.includes(node));
            nodes.forEach(node => { if (event === 'click' && !isTriggerClick) node.triggered++; });
            if (isTriggerClick) {
                const node = nodes.find(item => triggers.includes(item));
                node.triggered++;
                const handler = events.find(item => item.event === 'click' && item.selector === '.plus-submenu-trigger');
                if (handler) handler.handler.call(node, { preventDefault() {}, stopPropagation() {} });
            }
            return collection;
        };
        collection.filter = fn => wrap(nodes.filter((node, index) => fn.call(node, index, node)));
        collection.index = node => nodes.indexOf(node);
        collection.eq = index => wrap(nodes.slice(index, index + 1));
        collection.focus = () => collection;
        return collection;
    }
    const $ = selector => wrap(select(selector));
    $.get = (url, callback) => {
        const request = { url, callback, done: false, failed: false, alwaysHandlers: [], failHandlers: [] };
        request.always = fn => { if (request.done) fn(); else request.alwaysHandlers.push(fn); return request; };
        request.fail = fn => { if (request.failed) fn(); else request.failHandlers.push(fn); return request; };
        request.resolve = data => {
            if (request.done) return;
            request.done = true;
            if (request.callback) request.callback(data);
            request.alwaysHandlers.splice(0).forEach(fn => fn());
        };
        request.reject = () => {
            if (request.done) return;
            request.done = true;
            request.failed = true;
            request.failHandlers.splice(0).forEach(fn => fn());
            request.alwaysHandlers.splice(0).forEach(fn => fn());
        };
        requests.push(request);
        return request;
    };
    $.ajax = options => {
        const xhr = { options, settled: null, response: null, error: null,
            doneHandlers: [], failHandlers: [], alwaysHandlers: [] };
        xhr.done = fn => { if (xhr.settled === 'done') fn(xhr.response); else xhr.doneHandlers.push(fn); return xhr; };
        xhr.fail = fn => { if (xhr.settled === 'fail') fn(xhr.error); else xhr.failHandlers.push(fn); return xhr; };
        xhr.always = fn => { if (xhr.settled) fn(); else xhr.alwaysHandlers.push(fn); return xhr; };
        xhr.resolve = resp => {
            if (xhr.settled) return;
            xhr.settled = 'done';
            xhr.response = resp;
            xhr.doneHandlers.splice(0).forEach(fn => fn(resp));
            xhr.alwaysHandlers.splice(0).forEach(fn => fn());
        };
        xhr.reject = err => {
            if (xhr.settled) return;
            xhr.settled = 'fail';
            xhr.error = err || { status: 500 };
            xhr.failHandlers.splice(0).forEach(fn => fn(xhr.error));
            xhr.alwaysHandlers.splice(0).forEach(fn => fn());
        };
        posts.push(xhr);
        return xhr;
    };

    const window = {
        SESSION_ID: sessionId,
        GourdI18n: { t: key => key === 'app.conn_pick_label' ? '连接器' : key },
        __whenBackendReady: fn => fn(),
        __gworkApiUrl: url => url,
        escapeHtml: value => String(value == null ? '' : value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
        console
    };
    window.window = window;
    window.closePlusMenus = () => triggers.forEach(node => { node.attrs['aria-expanded'] = 'false'; });
    // 模拟 app-ui 所有的原始 + 子菜单状态机：摘要必须走这个 trigger，且展开态可被关闭/切换。
    events.push({ event: 'click', selector: '.plus-submenu-trigger', handler: function () {
        if (this.attrs['aria-expanded'] === 'true') {
            this.attrs['aria-expanded'] = 'false';
        } else {
            window.closePlusMenus();
            this.attrs['aria-expanded'] = 'true';
        }
    } });
    const sandbox = { window, document, $, console, setTimeout, clearTimeout };
    // 装载顺序与 app-bootstrap.js 的 APP_SCRIPTS 一致：kit 必须先于 picker 就位。
    vm.runInNewContext(kitSource, sandbox, { filename: 'app-composer-kit.js' });
    vm.runInNewContext(pickerSource, sandbox, { filename: 'app-connector-picker.js' });

    function pendingRequest(urlPart, index = 0) {
        const matches = requests.filter(item => item.url.includes(urlPart) && !item.done);
        const request = matches[index];
        assert.ok(request, '找不到待响应请求：' + urlPart);
        return request;
    }
    function respond(urlPart, response, index = 0) {
        pendingRequest(urlPart, index).resolve(response);
    }
    function reject(urlPart) {
        const request = requests.find(item => item.url.includes(urlPart) && !item.done);
        assert.ok(request, '找不到待失败请求：' + urlPart);
        request.reject();
    }
    function session(id) {
        window.SESSION_ID = id;
        window.GourdConnPicker.onSessionSwitch(id);
    }
    function openPanel(panelId) {
        const handler = events.find(item => item.event === 'plus:submenu-open' && !item.selector);
        assert.ok(handler, '必须监听原连接器子面板的打开事件');
        handler.handler({ type: 'plus:submenu-open' }, panelId);
    }
    function clickSummary(index = 0) {
        assert.ok(!events.some(item => item.event === 'mousedown' && item.selector === '.conn-picked-summary'),
            '摘要不得在 mousedown 里先关 + 菜单：会把「已打开」抹成「未打开」，导致永远收不起来');
        const handler = events.find(item => item.event === 'click' && item.selector === '.conn-picked-summary');
        assert.ok(handler, '必须绑定摘要点击事件');
        handler.handler.call(summaries[index], { target: summaries[index], preventDefault() {}, stopPropagation() {} });
    }
    function clickTrigger(index) {
        $(triggers[index]).trigger('click');
    }
    function clickOption(name, fromSubmenu = true) {
        const handler = events.find(item => item.event === 'click' && item.selector === '.conn-pick-option');
        assert.ok(handler, '必须绑定共用连接器选项点击事件');
        const option = makeNode('button', { 'data-name': name });
        option.inSubmenu = fromSubmenu;
        handler.handler.call(option, { target: option, stopPropagation() {} });
    }
    return { window, triggers, summaries, lists, events, requests, posts, respond, reject, pendingRequest, session, openPanel, clickSummary, clickTrigger, toggleOption: clickOption };
}

function summaryCount(summary) {
    const matches = [...summary.html.matchAll(/class="conn-pick-icon"/g)];
    return matches.length;
}
function visibleCount(summary) {
    const match = /class="conn-picked-count"[^>]*>([^<]+)</.exec(summary.html);
    return match && match[1];
}

const mcp = [
    { name: 'mcp-one', displayName: 'Alpha MCP', iconUrl: 'img/connectors/mcp-one.svg', enabled: true },
    { name: 'mcp-two', displayName: 'Beta MCP', iconUrl: 'https://icons.example/mcp-two.svg', enabled: true },
    { name: 'mcp-three', displayName: 'Gamma MCP', enabled: true },
    { name: 'mcp-four', displayName: 'Delta MCP', enabled: true },
    { name: 'mcp-five', displayName: 'Epsilon MCP', enabled: true },
    { name: 'mcp-six', displayName: 'Zeta MCP', enabled: true },
    { name: 'mcp-seven', displayName: 'Eta MCP', enabled: true },
    { name: 'mcp-eight', displayName: 'Theta MCP', enabled: true },
    { name: 'mcp-nine', displayName: 'Iota MCP', enabled: true },
    { name: 'mcp-ten', displayName: 'Kappa MCP', enabled: true }
];
const cli = [{ authorized: true, enabled: true, pick_key: 'cli:wecom', chinese_name: '企微', logo_url: 'img/connectors/wecom.svg' }];
function loadMetadata(h) {
    h.respond('/web/settings/mcp/servers', { code: 200, data: mcp });
    h.respond('/web/settings/mcp/cli/list', { code: 200, data: { connectors: cli } });
}

test('欢迎页和聊天页均有独立隐藏摘要宿主；原 + 菜单连接器入口仍是唯一面板', () => {
    /* 【2026-12-17 公共封装】chat.html 里的 composer 已换成占位节点，真实骨架由
       app-composer-dom.js 统一产出（欢迎页 / 对话页 / 定时任务页共用同一份）。
       故这里断言**公共组件的真实产出**，而不是在 chat.html 里找静态标签 ——
       钉的是「这两个宿主各有一个隐藏摘要按钮」这个行为，与它写在哪无关。 */
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    for (const [panel, id] of [['welcomeConnectorPanel', 'welcome'], ['chatConnectorPanel', 'chat']]) {
        const html = composerDom.html(composerDom.CONFIGS[id]);
        const tag = html.match(new RegExp('<button[^>]*class="conn-picked-summary"[^>]*data-panel="' + panel + '"[^>]*>'));
        assert.ok(tag, panel + ' 摘要按钮缺失');
        assert.match(tag[0], /\bhidden\b/, '空态必须隐藏而不占位');
        // 摘要不得自带面板：它只复用原 + 菜单入口（data-panel 指向原 trigger 的面板）
        assert.match(html, new RegExp('id="' + id + 'ConnectorBtn"[^>]*data-submenu="' + panel + '"'));
    }
    /* 任务页**也**产摘要（2026-12-23 用户报障「选了连接器，对话框下没显示对应连接器图标」）：
       但内容由 app-automation.js 按**任务级选集**自己画（聊天页 picker 的 renderPickedSummary
       显式跳过 #automationView，见 composer-task-level-guards ⑧），点击也由任务页自绑。 */
    const autoHtml = composerDom.html(composerDom.CONFIGS.auto);
    const autoTag = autoHtml.match(/<button[^>]*class="conn-picked-summary"[^>]*data-panel="autoConnectorPanel"[^>]*>/);
    assert.ok(autoTag, '定时任务页必须产出连接器摘要按钮（否则弹层里永远看不到已选连接器图标）');
    assert.match(autoTag[0], /\bhidden\b/, '任务页空态也必须隐藏而不占位');
    const autoJs = fs.readFileSync(path.join(UI, 'js', 'app-automation.js'), 'utf8');
    assert.match(autoJs, /function renderAutoConnectorSummary\(\)/, '任务页必须自己画摘要（聊天页 picker 不写任务视图）');
    assert.match(autoJs, /renderAutoConnectorSummary\(\);/, '摘要必须真的被调用');
    assert.doesNotMatch(chatHtml, /class="conn-selector/, '不能新增第二个选择器/面板');
});

test('0/1/3/4/10 个选择：最多三个图标，数量始终是完整总数', () => {
    const h = harness();
    assert.ok(h.summaries.every(item => item.hidden), '空选择摘要必须隐藏');
    loadMetadata(h);
    const picker = h.window.GourdConnPicker;
    const counts = [0, 1, 3, 4, 10];
    for (const count of counts) {
        const sessionId = 'session-' + count;
        h.session(sessionId);
        picker.applyServerSelection(sessionId, mcp.slice(0, count).map(item => item.name));
        for (const item of h.summaries) {
            assert.equal(item.hidden, count === 0, count + ' 项摘要显隐错误');
            assert.equal(summaryCount(item), Math.min(count, 3), count + ' 项图标数错误');
            if (count) assert.equal(visibleCount(item), String(count), count + ' 项摘要必须显示总数');
        }
    }
    assert.equal(visibleCount(h.summaries[0]), '10', '选择 10 项必须显示 10，不能显示 +7');
});

test('摘要图标复用 MCP/CLI 元信息、内置图片地址与字母底 onerror 降级', () => {
    const h = harness();
    loadMetadata(h);
    const picker = h.window.GourdConnPicker;
    picker.applyServerSelection('session-a', ['mcp-one', 'mcp-two', 'cli:wecom']);
    const html = h.summaries[0].html;
    assert.match(html, /src="img\/connectors\/mcp-one\.svg"/, 'MCP 内置图标直连');
    assert.match(html, /src="img\/connectors\/wecom\.svg"/, 'CLI 内置图标直连');
    assert.match(html, /onerror="this\.remove\(\)"/, '图片失败必须移除图片并露出字母底');
    assert.match(html, />AL</, 'MCP 图标使用显示名字母底');
    assert.match(html, /web\/settings\/skills\/icon\?url=https%3A%2F%2Ficons\.example%2Fmcp-two\.svg/, '远程 MCP 图标继续走内核代理');
    assert.match(html, />企/, 'CLI 图标使用连接器显示名');
    assert.equal(summaryCount(h.summaries[0]), 3);
});

test('会话切换恢复各自选择；刷新后先回填选择、再加载清单补齐摘要图标', () => {
    const h = harness();
    const picker = h.window.GourdConnPicker;
    picker.applyServerSelection('session-a', ['mcp-one', 'cli:wecom']);
    assert.equal(summaryCount(h.summaries[0]), 2);
    h.session('session-b');
    assert.ok(h.summaries.every(item => item.hidden), '切到无缓存会话应回到空态');
    picker.applyServerSelection('session-b', ['mcp-two']);
    assert.equal(visibleCount(h.summaries[0]), '1');
    h.session('session-a');
    assert.equal(visibleCount(h.summaries[0]), '2', '切回会话需恢复其选择');
    assert.equal(h.requests.length, 2, 'render/会话切换不能重复请求元信息');
    assert.equal(h.posts.length, 0, '切换和回填不应修改服务端持久化');

    const refreshed = harness();
    const restored = refreshed.window.GourdConnPicker;
    restored.applyServerSelection('session-a', ['mcp-one', 'cli:wecom']);
    assert.match(refreshed.summaries[0].html, />MC</, '加载元信息前用选择键生成字母底');
    loadMetadata(refreshed);
    assert.match(refreshed.summaries[0].html, /img\/connectors\/mcp-one\.svg/);
    assert.match(refreshed.summaries[0].html, /img\/connectors\/wecom\.svg/);
    assert.equal(visibleCount(refreshed.summaries[0]), '2');
});

test('首屏清单请求不修剪选择；会话切换时旧请求结果不影响新会话，且开面板刷新被排队', () => {
    const h = harness();
    const picker = h.window.GourdConnPicker;
    picker.applyServerSelection('session-a', ['mcp-one']);
    // 首屏元信息加载中打开面板必须排出一次权威刷新。
    h.openPanel('chatConnectorPanel');
    h.respond('/web/settings/mcp/servers', { code: 200, data: [{ name: 'mcp-two', displayName: 'Beta', enabled: true }] });
    h.respond('/web/settings/mcp/cli/list', { code: 200, data: { connectors: cli } });
    assert.equal(visibleCount(h.summaries[0]), '1', '首屏元信息不能修剪已有选择');
    assert.equal(h.requests.filter(item => !item.done).length, 2, '首屏请求完成后，面板要求的权威双路刷新应被启动');
    h.respond('/web/settings/mcp/servers', { code: 200, data: mcp });
    h.respond('/web/settings/mcp/cli/list', { code: 200, data: { connectors: cli } });

    // 让首屏清单先完成，再启动明确的面板刷新；切换到另一会话后，旧请求不得修剪其选择。
    const second = harness();
    const secondPicker = second.window.GourdConnPicker;
    secondPicker.applyServerSelection('session-a', ['mcp-one']);
    loadMetadata(second);
    second.openPanel('welcomeConnectorPanel');
    second.session('session-b');
    secondPicker.applyServerSelection('session-b', ['mcp-one']);
    second.respond('/web/settings/mcp/servers', { code: 200, data: [{ name: 'mcp-two', displayName: 'Beta', enabled: true }] });
    second.respond('/web/settings/mcp/cli/list', { code: 200, data: { connectors: cli } });
    assert.equal(visibleCount(second.summaries[0]), '1', '迟到清单结果不能清空新会话选择');
});

test('MCP 或 CLI 元信息请求失败时不清空选择，摘要图标退化到字母底', () => {
    const h = harness();
    h.window.GourdConnPicker.applyServerSelection('session-a', ['mcp-one', 'cli:wecom']);
    h.reject('/web/settings/mcp/servers');
    h.reject('/web/settings/mcp/cli/list');
    assert.equal(visibleCount(h.summaries[0]), '2');
    assert.equal(summaryCount(h.summaries[0]), 2);
    assert.match(h.summaries[0].html, />MC</);
    assert.match(h.summaries[0].html, />CL</);
});

test('清空选择隐藏两个摘要；摘要点击复用原 trigger，且已打开时再点必须收起', () => {
    const h = harness();

    const picker = h.window.GourdConnPicker;
    picker.applyServerSelection('session-a', ['mcp-one']);
    h.toggleOption('mcp-one');
    assert.ok(h.summaries.every(item => item.hidden));
    h.clickTrigger(0); // 模拟用户已通过 + 菜单打开欢迎页面板
    h.clickSummary(1);
    assert.equal(h.triggers[0].triggered, 1, '打开聊天摘要时通过 + 菜单状态机关闭欢迎页面板');
    assert.equal(h.triggers[1].triggered, 1, '聊天摘要应触发原 chatConnectorBtn 子面板入口');
    assert.equal(h.triggers[1].attrs['aria-expanded'], 'true', '聊天面板应处于展开态');
    h.clickSummary(1);
    assert.equal(h.triggers[1].triggered, 1, '面板已开时再点摘要不得重新触发 trigger（否则永远收不起来）');
    assert.equal(h.triggers[1].attrs['aria-expanded'], 'false', '第二次点击必须收起面板');
    h.clickSummary(0);
    assert.equal(h.triggers[0].triggered, 2, '欢迎摘要应触发原 welcomeConnectorBtn 子面板入口');
});

test('回填到达前先勾选：以服务端基线重放增量并补写，不覆盖会话原有选择', () => {
    const h = harness('session-a');
    loadMetadata(h);
    const picker = h.window.GourdConnPicker;
    // 会话选择还没从 /web/chat/models 回填，用户已经先点了一个。
    h.toggleOption('mcp-two');
    assert.equal(visibleCount(h.summaries[0]), '1');
    picker.applyServerSelection('session-a', ['mcp-one', 'mcp-three']);
    assert.equal(visibleCount(h.summaries[0]), '3', '回填后必须是「服务端基线 + 用户增量」');
    assert.deepEqual(Array.from(picker.pickedForSession('session-a')), ['mcp-one', 'mcp-three', 'mcp-two']);
    // 先发的增量快照不含基线，必须在它落地后补写合并结果。
    assert.equal(h.posts.length, 1, '在途期间不得并发提交');
    h.posts[0].resolve({ code: 200 });
    assert.equal(h.posts.length, 2, '合并结果必须补写回服务端');
    assert.deepEqual(JSON.parse(h.posts[1].options.data.servers), ['mcp-one', 'mcp-three', 'mcp-two']);
});

test('连续点击串行提交：同一会话同时最多一个在途 POST，中间快照被最新快照取代', () => {
    const h = harness('session-a');
    loadMetadata(h);
    h.window.GourdConnPicker.applyServerSelection('session-a', []);
    h.toggleOption('mcp-one');
    h.toggleOption('mcp-two');
    h.toggleOption('mcp-one');
    assert.equal(h.posts.length, 1, '在途期间不得并发提交（后端 last-write-wins，乱序会写回旧快照）');
    h.posts[0].resolve({ code: 200 });
    assert.equal(h.posts.length, 2);
    assert.deepEqual(JSON.parse(h.posts[1].options.data.servers), ['mcp-two'], '只发最新快照');
    h.posts[1].resolve({ code: 200 });
    assert.equal(h.posts.length, 2, '没有新快照就不再提交');
});

test('提交失败回滚到服务端确认值；HTTP 200 但业务 code!=200 同样按失败处理', () => {
    const h = harness('session-a');
    loadMetadata(h);
    const picker = h.window.GourdConnPicker;
    picker.applyServerSelection('session-a', ['mcp-one']);
    h.toggleOption('mcp-two');
    assert.equal(visibleCount(h.summaries[0]), '2');
    h.posts[0].reject({ status: 500 });
    assert.deepEqual(Array.from(picker.pickedForSession('session-a')), ['mcp-one'], '网络失败后必须回滚到服务端确认值');
    assert.equal(visibleCount(h.summaries[0]), '1');

    h.toggleOption('mcp-three');
    h.posts[1].resolve({ code: 400, description: 'servers must be a JSON array of names' });
    assert.deepEqual(Array.from(picker.pickedForSession('session-a')), ['mcp-one'], '业务失败同样回滚');
});

test('基线未知且首次写入失败：丢弃增量并向内核重拉权威值', () => {
    const h = harness('session-a');
    loadMetadata(h);
    h.toggleOption('mcp-one');
    h.posts[0].reject({ status: 500 });
    const resync = h.posts.find(item => item.options.type === 'GET');
    assert.ok(resync, '服务端状态未知时必须发起权威重同步');
    assert.match(resync.options.url, /\/web\/chat\/models\?sessionId=session-a/);
    resync.resolve({ code: 200, data: { mcpServers: ['mcp-two'] } });
    assert.deepEqual(Array.from(h.window.GourdConnPicker.pickedForSession('session-a')), ['mcp-two']);
});

test('CLI 清单刷新失败保留上一份缓存，且失败的一路不参与修剪', () => {
    const h = harness('session-a');
    loadMetadata(h);
    h.window.GourdConnPicker.applyServerSelection('session-a', ['cli:wecom']);
    assert.match(h.summaries[0].html, /img\/connectors\/wecom\.svg/);
    h.openPanel('chatConnectorPanel');
    h.respond('/web/settings/mcp/servers', { code: 200, data: mcp });
    h.reject('/web/settings/mcp/cli/list');
    assert.match(h.summaries[0].html, /img\/connectors\/wecom\.svg/, 'CLI 请求失败不得清空已有缓存');
    assert.equal(visibleCount(h.summaries[0]), '1', '失败的一路不得参与修剪');
});

test('清单修剪必须落盘；两路清单都为空时同样修剪', () => {
    const h = harness('session-a');
    loadMetadata(h);
    h.window.GourdConnPicker.applyServerSelection('session-a', ['mcp-one', 'mcp-two']);
    h.openPanel('chatConnectorPanel');
    h.respond('/web/settings/mcp/servers', { code: 200, data: [] });
    h.respond('/web/settings/mcp/cli/list', { code: 200, data: { connectors: [] } });
    assert.ok(h.summaries.every(item => item.hidden), '两路都空说明所有选择都已失效');
    assert.equal(h.posts.length, 1, '修剪必须提交落盘，否则连接器重新启用后会自己复活');
    assert.deepEqual(JSON.parse(h.posts[0].options.data.servers), []);
});
