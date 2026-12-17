'use strict';
/** 运行真实记忆页脚本，以轻量 jQuery/请求桩验证保存回滚、作用域刷新和管理入口。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'ui', 'js', 'app-memory.js'), 'utf8');
const CWD = 'C:/memory-project';
const flush = () => new Promise(resolve => setImmediate(resolve));
const response = data => ({ ok: true, status: 200, json: () => Promise.resolve({ code: 200, data }) });
const listData = (title, aliased = false) => ({
    items: [{ key: 'memory-key', title, content: title, importance: 5 }], total: 1, aliased
});

function harness(initialSettings = {}) {
    const settings = { memoryEnabled: true, memoryIsolation: true, ...initialSettings };
    const nodes = new Map();
    const lists = [], saves = [], reads = [], calls = [], alerts = [], confirms = [];
    const document = { addEventListener() {} };
    function node(selector) {
        if (!nodes.has(selector)) nodes.set(selector, {
            attrs: {}, classes: new Set(), handlers: [], hidden: false, html: '', text: ''
        });
        return nodes.get(selector);
    }
    function $(selector) {
        const el = typeof selector === 'string' || selector === document ? node(selector) : selector;
        const api = { 0: el, length: 1 };
        const write = fn => { fn(); return api; };
        Object.assign(api, {
            on(event, delegated, fn) {
                el.handlers.push({ event, selector: typeof delegated === 'string' ? delegated : null, fn: fn || delegated });
                return api;
            },
            prop(key, value) { return value === undefined ? el[key] : write(() => { el[key] = value; }); },
            attr(key, value) { return value === undefined ? el.attrs[key] : write(() => { el.attrs[key] = value; }); },
            text(value) { return value === undefined ? el.text : write(() => { el.text = value; }); },
            html(value) { return value === undefined ? el.html : write(() => { el.html = value; }); },
            addClass(names) { return write(() => names.split(/\s+/).forEach(name => el.classes.add(name))); },
            removeClass(names) { return write(() => names.split(/\s+/).forEach(name => el.classes.delete(name))); },
            toggleClass(name, enabled) {
                return write(() => {
                    if (enabled === undefined ? !el.classes.has(name) : enabled) el.classes.add(name);
                    else el.classes.delete(name);
                });
            },
            hasClass(name) { return el.classes.has(name); },
            find(selector) { return $(selector); },
            hide() { return write(() => { el.hidden = true; }); },
            show() { return write(() => { el.hidden = false; }); },
            is() { return false; }
        });
        return api;
    }
    $.get = url => {
        reads.push(url);
        return { done(fn) { fn({ code: 200, data: { ...settings } }); return this; } };
    };
    $.ajax = options => {
        const req = {
            options,
            done(fn) { req.success = fn; return req; },
            fail(fn) { req.failure = fn; return req; },
            resolve(res) {
                if (res && res.code === 200) Object.assign(settings, JSON.parse(options.data));
                if (req.success) req.success(res);
            },
            reject() { if (req.failure) req.failure(); }
        };
        saves.push(req);
        return req;
    };
    const sandbox = {
        $, document, getSessionCwd: () => CWD, encodeSessionCwdHeader: encodeURIComponent,
        fetch(url, options = {}) {
            const req = { url, options };
            calls.push(req);
            if (url === '/web/chat/projects') return Promise.resolve(response([{ name: '记忆项目', path: CWD }]));
            if (url.startsWith('/web/chat/memory/list?scope=')) {
                lists.push(req);
                return new Promise(resolve => { req.reply = data => resolve(response(data)); });
            }
            assert.ok(['/web/chat/memory/delete', '/web/chat/memory/clear'].includes(url), '意外请求：' + url);
            if (url === '/web/chat/memory/delete' && JSON.parse(options.body || '{}').key === 'legacy:key') {
                return Promise.resolve(response({ deleted: false }));
            }
            const data = url === '/web/chat/memory/delete' ? { deleted: true } : { removed: 1 };
            return Promise.resolve(response(data));
        },
        layAlert(message) { alerts.push(message); },
        layConfirm(message, confirm) { confirms.push(message); confirm(); }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(SRC, sandbox, { filename: 'app-memory.js' });
    function fire(selector, event, delegated = null, target = node(selector)) {
        const handler = node(selector).handlers.find(h => h.event === event && h.selector === delegated);
        assert.ok(handler, '必须走真实事件绑定：' + selector + ' / ' + event);
        handler.fn.call(target, { target, stopPropagation() {} });
    }
    function change(field, checked) {
        const selector = '#' + field + 'Switch';
        node(selector).checked = checked;
        fire(selector, 'change');
        return saves.at(-1);
    }
    return {
        node, lists, saves, reads, calls, alerts, confirms, fire, change,
        async reply(index, data) { lists[index].reply(data); await flush(); },
        async open(aliased = false) {
            sandbox.openMemoryView();
            await flush();
            assert.equal(lists.length, 1, '登记项目加载后必须请求工作空间记忆');
            lists[0].reply(listData('旧列表', aliased));
            await flush();
        }
    };
}

const failures = [
    ['HTTP 200 + code 500', req => req.resolve({ code: 500, description: '保存失败' })],
    ['HTTP/网络失败', req => req.reject()],
    ['缺失 code', req => req.resolve({})],
    ['空响应', req => req.resolve(null)]
];
for (const field of ['memoryEnabled', 'memoryIsolation']) {
    for (const [label, finish] of failures) {
        test(field + ' 遇到 ' + label + ' 重新读取设置回滚，且不误刷新列表', async () => {
            const h = harness();
            await h.open();
            const req = h.change(field, false);
            assert.deepEqual(JSON.parse(req.options.data), { [field]: false }, '仅提交变化字段');
            assert.equal(req.options.url, '/web/settings/general/save');
            assert.equal(req.options.method, 'POST');
            finish(req);
            assert.equal(h.reads.length, 2, '失败必须从服务端重载开关');
            assert.equal(h.node('#' + field + 'Switch').checked, true);
            assert.equal(h.lists.length, 1, '失败不能按隔离已变更处理');
            assert.match(h.node('#memoryViewList').html, /旧列表/);

        });
    }
}

for (const enabled of [false, true]) {
    test((enabled ? '开启' : '关闭') + '隔离保存成功后更新列表及 aliased 清空保护', async () => {
        const h = harness({ memoryIsolation: !enabled });
        await h.open(enabled);
        const req = h.change('memoryIsolation', enabled);
        assert.equal(h.lists.length, 1, '保存确认成功前不刷新');
        req.resolve({ code: 200 });
        assert.equal(h.lists.length, 2);
        assert.equal(h.lists[1].url, '/web/chat/memory/list?scope=workspace');
        assert.equal(h.lists[1].options.headers['X-Session-Cwd'], encodeURIComponent(CWD));
        assert.doesNotMatch(h.node('#memoryViewList').html, /旧列表/);
        await h.reply(1, listData('刷新后的记忆', !enabled));
        assert.match(h.node('#memoryViewList').html, /刷新后的记忆/);
        h.fire('#memoryViewClearBtn', 'click');
        assert.equal(h.confirms.length, enabled ? 1 : 0);
        assert.equal(h.alerts.length, enabled ? 0 : 1);
        const clears = h.calls.filter(req => req.url === '/web/chat/memory/clear');
        assert.equal(clears.length, enabled ? 1 : 0, '必须使用列表返回的新 aliased 状态');
        if (enabled) assert.deepEqual(JSON.parse(clears[0].options.body), { scope: 'workspace' });
        else assert.match(h.alerts[0], /记忆隔离已关闭/);
        await flush();
    });
}

test('隔离保存期间切换到全局域，成功后刷新当前全局列表而非提交时的工作空间', async () => {
    const h = harness();
    await h.open();
    const req = h.change('memoryIsolation', false);
    const tab = h.node('global-tab');
    tab.attrs['data-scope'] = 'global';
    h.fire('#memoryView', 'click', '.memory-view-tab', tab);
    await h.reply(1, listData('全局旧列表'));
    req.resolve({ code: 200 });
    assert.equal(h.lists.length, 3);
    assert.equal(h.lists[2].url, '/web/chat/memory/list?scope=global');
    assert.deepEqual({ ...h.lists[2].options.headers }, {}, '全局域不得携带项目归属头');
    await h.reply(2, listData('全局新列表'));
    assert.match(h.node('#memoryViewList').html, /全局新列表/);
    assert.doesNotMatch(h.node('#memoryViewList').html, /全局旧列表/);
});

test('隔离变更前发出的列表迟到响应不能覆盖新列表或 aliased 状态', async () => {
    const h = harness();
    await h.open();
    h.fire('#memoryViewRefreshBtn', 'click');
    await flush();
    assert.equal(h.lists.length, 2);
    h.change('memoryIsolation', false).resolve({ code: 200 });
    assert.equal(h.lists.length, 3);
    await h.reply(2, listData('最新共享记忆', true));
    await h.reply(1, listData('迟到的独立记忆', false));
    assert.match(h.node('#memoryViewList').html, /最新共享记忆/);
    assert.doesNotMatch(h.node('#memoryViewList').html, /迟到的独立记忆/);
    h.fire('#memoryViewClearBtn', 'click');
    assert.equal(h.alerts.length, 1);
    assert.equal(h.confirms.length, 0);
});

test('删除接口报告 deleted=false 时展示错误且不谎称刷新成功', async () => {
    const h = harness();
    await h.open();
    const button = h.node('delete-button');
    button.attrs['data-key'] = 'legacy:key';
    h.fire('#memoryViewList', 'click', '.memory-item-delete', button);
    assert.equal(h.confirms.length, 1);
    await flush();
    assert.equal(h.alerts.length, 1);
    assert.match(h.alerts[0], /该记忆已不存在或路径不匹配/);
    assert.equal(h.lists.length, 1, 'deleted=false 不能当作成功后刷新');
});

test('关闭 memoryEnabled 后管理页仍可浏览、刷新和删除，不额外重载列表', async () => {
    const h = harness();
    await h.open();
    h.change('memoryEnabled', false).resolve({ code: 200 });
    assert.equal(h.node('#memoryEnabledSwitch').checked, false);
    assert.equal(h.node('#memoryView').classes.has('active'), true);
    assert.equal(h.node('#memoryView').hidden, false);
    assert.match(h.node('#memoryViewList').html, /旧列表/);
    assert.equal(h.lists.length, 1);
    h.fire('#memoryViewRefreshBtn', 'click');
    await flush();
    await h.reply(1, listData('关闭后仍可浏览'));
    assert.match(h.node('#memoryViewList').html, /关闭后仍可浏览/);
    const button = h.node('delete-button');
    button.attrs['data-key'] = 'memory-key';
    h.fire('#memoryViewList', 'click', '.memory-item-delete', button);
    assert.equal(h.confirms.length, 1);
    const deletion = h.calls.find(req => req.url === '/web/chat/memory/delete');
    assert.ok(deletion, '关闭记忆不应阻止手动删除');
    assert.deepEqual(JSON.parse(deletion.options.body), { scope: 'workspace', key: 'memory-key' });
    await flush();
    assert.equal(h.lists.length, 3, '删除成功后仍正常刷新管理列表');
});
