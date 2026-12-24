'use strict';
/** 运行真实脚本与用户入口，手动控制 get / add / update 响应顺序；不依赖浏览器或第三方 DOM。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const source = fs.readFileSync(path.join(UI, 'js/app-automation.js'), 'utf8');
const shell = fs.readFileSync(path.join(UI, 'automation.html'), 'utf8');
const task = (id, extra) => ({ id, name: '任务' + id, prompt: '指令' + id, cron: '0 0 9 ? * *', enabled: true, ...extra });

function harness(multipart = true) {
    const requests = [], timers = new Map();
    let timerId = 0;
    const document = { children: [], handlers: [], addEventListener() {} };
    function node(tag, attrs = {}) {
        return {
            tag, attrs, children: [], parentNode: null, handlers: [], style: {}, scrollHeight: 40,
            value: attrs.value || '', disabled: false, text: '', html: '',
            classes: new Set((attrs.class || '').split(/\s+/).filter(Boolean)),
            focus() { document.activeElement = this; },
            getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 220, height: 40 }; },
            contains(other) { return other === this || descendants(this).includes(other); }
        };
    }
    function descendants(root) {
        return root.children.flatMap(child => [child, ...descendants(child)]);
    }
    function simpleMatch(el, selector) {
        const attrs = [...selector.matchAll(/\[([\w-]+)="([^"]*)"\]/g)];
        const base = selector.replace(/\[[^\]]*\]/g, '');
        const id = /#([\w-]+)/.exec(base);
        return (!id || el.attrs.id === id[1])
            && [...base.matchAll(/\.([\w-]+)/g)].every(m => el.classes.has(m[1]))
            && attrs.every(m => el.attrs[m[1]] === m[2]);
    }
    function matches(el, selector) {
        const parts = selector.trim().split(/\s+/);
        if (!simpleMatch(el, parts.pop())) return false;
        let ancestor = el.parentNode;
        while (parts.length) {
            const part = parts.pop();
            while (ancestor && !simpleMatch(ancestor, part)) ancestor = ancestor.parentNode;
            if (!ancestor) return false;
            ancestor = ancestor.parentNode;
        }
        return true;
    }
    function query(root, selector) {
        return descendants(root).filter(el => selector.split(',').some(s => matches(el, s)));
    }
    // html()/empty() 真正替换节点，保证旧 jQuery 引用不会被错误地映射成新按钮。
    function setHtml(root, html) {
        root.children = [];
        root.html = html;
        const stack = [root];
        const parsedHtml = html.replace(/<!--[\s\S]*?-->/g, '');
        const tags = /<(\/?)([\w-]+)\b([^>]*)>/g;
        let m;
        while ((m = tags.exec(parsedHtml))) {
            if (m[1]) { stack.pop(); continue; }
            const attrs = Object.fromEntries([...m[3].matchAll(/([\w-]+)="([^"]*)"/g)].map(a => [a[1], a[2]]));
            const el = node(m[2], attrs);
            el.text = /^[^<]*/.exec(parsedHtml.slice(tags.lastIndex))[0];
            el.parentNode = stack[stack.length - 1];
            el.parentNode.children.push(el);
            if (!/^(input|img|br|hr|meta|link)$/.test(m[2]) && !/\/$/.test(m[3])) stack.push(el);
        }
    }
    function wrap(elements) {
        const result = { length: elements.length, ...elements };
        const change = fn => { elements.forEach(fn); return result; };
        Object.assign(result, {
            each(fn) { return change((el, i) => fn.call(el, i, el)); },
            html(value) { return value === undefined ? elements[0]?.html : change(el => setHtml(el, value)); },
            empty() { return result.html(''); },
            text(value) { return value === undefined ? elements[0]?.text : change(el => { el.text = value; }); },
            val(value) { return value === undefined ? elements[0]?.value : change(el => { el.value = value; }); },
            prop(key, value) { return value === undefined ? elements[0]?.[key] : change(el => { el[key] = value; }); },
            attr(key, value) { return value === undefined ? elements[0]?.attrs[key] : change(el => { el.attrs[key] = value; }); },
            data(key) { return result.attr('data-' + key); },
            addClass(name) { return change(el => el.classes.add(name)); },
            removeClass(name) { return change(el => el.classes.delete(name)); },
            toggleClass(name, enabled) { return change(el => {
                const add = enabled === undefined ? !el.classes.has(name) : enabled;
                if (add) el.classes.add(name); else el.classes.delete(name);
            }); },
            hasClass(name) { return elements.some(el => el.classes.has(name)); },
            find(selector) { return wrap(elements.flatMap(el => query(el, selector))); },
            on(event, selector, fn) { return change(el => el.handlers.push({ event: event.split('.')[0], selector, fn })); },
            hide() { return change(el => { el.style.display = 'none'; }); },
            show() { return change(el => { el.style.display = ''; }); },
            is() { return false; },
            /* 【2026-12-17】定时任务页新增二级面板（技能 / 连接器 / 电脑控制）后本页用到的
               jQuery 方法；桩必须补齐，否则整页脚本一加载就抛，生命周期用例全部假红。
               每个方法都真改状态（不做空桩），定位与勾选行为才能被断言。 */
            css(key, value) {
                const style = typeof key === 'object' ? key : { [key]: value };
                return change(el => Object.assign(el.style, style));
            },
            first() { return wrap(elements.slice(0, 1)); },
            /* 【2026-12-17】连接器标签改按「触发器内的第一个 span」定位（与聊天页同口径，
               两页共用同一份骨架后不再各自留 id），故桩需要 children()。 */
            children(selector) {
                const kids = elements.flatMap(el => (el.children || []).filter(k => !selector || matches(k, selector)));
                return wrap(kids);
            },
            closest(selector) {
                const found = elements.map(el => {
                    let cur = el;
                    while (cur) { if (matches(cur, selector)) return cur; cur = cur.parentNode; }
                    return null;
                }).filter(Boolean);
                return wrap(found);
            },
            filter(fn) { return wrap(elements.filter((el, i) => fn.call(el, i, el))); },
            index(target) { return elements.indexOf(target); },
            trigger(event) {
                const name = event.split('.')[0];
                elements.forEach(el => {
                    el.handlers.filter(h => h.event === name).forEach(h => {
                        h.fn.call(el, { target: el, stopPropagation() {}, preventDefault() {} });
                    });
                });
                return result;
            },
            focus() { if (elements[0]) elements[0].focus(); return result; },
            outerWidth() { return elements[0]?.style?.width ? parseFloat(elements[0].style.width) : 220; },
            outerHeight() { return elements[0]?.style?.height ? parseFloat(elements[0].style.height) : 40; }
        });
        return result;
    }
    const body = node('body');
    document.children.push(body);
    document.body = body;
    document.activeElement = body;
    document.querySelectorAll = selector => query(body, selector);
    document.querySelector = selector => document.querySelectorAll(selector)[0] || null;
    document.getElementById = id => document.querySelector('#' + id);
    setHtml(body, shell);
    const $ = value => wrap(typeof value === 'string' ? query(body, value) : [value]);
    $.extend = Object.assign;
    $.get = (url, cb) => {
        cb({ data: url.endsWith('/models') ? { list: [], selected: '' } : [] });
        return { fail() { return this; } };
    };
    $.ajax = options => {
        const action = options.url.split('/').pop();
        const params = options.data.fields ? Object.fromEntries(options.data.fields) : { ...options.data };
        const request = { ...options, action, params, taken: false };
        requests.push(request);
        if (action === 'list') options.success({ code: 200, data: [task('A'), task('B')] });
    };
    const sandbox = {
        $, document, SESSION_ID: 'test-session', console: { log() {}, error() {} },
        GourdI18n: { t: key => key },
        GourdModelDropdown: { searchHtml: () => '' },
        GourdModelSelector: { create: () => ({ update() {}, destroy() {} }) },
        /* 公共层：与真实页面同构地提供二级面板渲染 / 电脑控制确认框（外部依赖，不参与被测逻辑）。
           openComputerConfirm 的回调**不会**被桩自动触发——它只在用户勾选并点「允许」后才跑，
           这里保持「不自动放行」以免把「静默开启」洗成绿灯。 */
        GourdComposerKit: {
            loadSkillHints() {},
            loadConnectorLists() {},
            renderSkillOptions() { return ''; },
            renderConnectorOptions() { return ''; },
            openComputerConfirm() {}
        },
        /* 【2026-12-17】对话框骨架唯一真源：app-automation.js 不再自己拼骨架，改调它。
           这里挂**真实实现**（require 同一份 app-composer-dom.js）而不是空桩 ——
           空桩会让表单里一个 composer 节点都没有，生命周期用例就全成了假红。 */
        GourdComposerDom: require(path.join(UI, 'js/app-composer-dom.js')),
        /* 【2026-12-23】调度纯函数层：与真实页面同构（app-bootstrap.js 里它装载在 app-automation.js 之前）。
           挂**真实实现**而不是空桩 —— 空桩会让 buildCron 永远返回空串，保存路径全成假红。 */
        GourdScheduledSchedule: require(path.join(UI, 'js/app-scheduled-schedule.js')),
        GourdCmdComplete: { navigate: () => false, hide() {}, show() {} },
        openSkills() {},
        switchSkillsView() {},
        sessionCwdHeaders: () => ({}),
        setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); }
    };
    if (multipart) sandbox.FormData = class {
        constructor() { this.fields = []; }
        append(key, value) { this.fields.push([key, value]); }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(source, sandbox, { filename: 'app-automation.js' });
    const get = id => document.getElementById(id);
    function click(selector) {
        const target = document.querySelector(selector);
        assert.ok(target, '点击目标必须存在：' + selector);
        const handler = get('automationView').handlers.find(h => h.event === 'click'
            && typeof h.selector === 'string' && matches(target, h.selector));
        assert.ok(handler, '必须走真实委托事件：' + selector);
        handler.fn.call(target, { target, stopPropagation() {} });
    }
    function next(action) {
        const request = requests.find(r => r.action === action && !r.taken);
        assert.ok(request, '必须真实发出 ' + action + ' 请求');
        request.taken = true;
        return request;
    }
    const edit = id => click('.auto-act[data-action="edit"][data-id="' + id + '"]');
    const respond = (request, response) => request.success(response);
    const load = (request, data = task(request.params.taskId)) => respond(request, { code: 200, data });
    sandbox.openAutomation();
    return {
        sandbox, get, click, next, edit, respond, load, requests,
        add: () => click('#autoAddBtn'), close: () => click('#autoModalClose'), save: () => click('#autoSaveBtn'),
        draft(name) { $('#autoName').val(name); $('#autoPrompt').val('指令：' + name); },
        isOpen: () => $('#autoModalOverlay').hasClass('show'),
        listCount: () => requests.filter(r => r.action === 'list').length,
        flushTimers() { const pending = [...timers.values()]; timers.clear(); pending.forEach(fn => fn()); },
        snapshot: () => ({
            open: $('#autoModalOverlay').hasClass('show'),
            values: ['autoName', 'autoPrompt', 'autoDailyTime', 'autoInterval', 'autoCron'].map(id => $('#' + id).val()),
            labels: ['autoWsName', 'autoAccessLabel', 'autoModalTitle', 'autoSaveBtn'].map(id => $('#' + id).text()),
            attachments: $('#autoAttachmentsWrap').html(), disabled: $('#autoSaveBtn').prop('disabled')
        })
    };
}

const lateResults = [
    ['成功', (h, r) => h.load(r, task('A', { workspace: 'C:/old', modelName: 'old-model', accessMode: 'full', attachmentPaths: ['old.txt'] }))],
    ['业务失败', (h, r) => h.respond(r, { code: 404, description: 'Task not found' })],
    ['网络失败', (h, r) => r.error()]
];
for (const [label, finish] of lateResults) {
    test('旧 get ' + label + '不污染或关闭后来新建的表单', () => {
        const h = harness();
        h.edit('A');
        const old = h.next('get');
        h.close(); h.add(); h.draft('新任务B');
        const before = h.snapshot(), lists = h.listCount();
        finish(h, old);
        assert.deepEqual(h.snapshot(), before);
        assert.equal(h.listCount(), lists, '旧详情失败不得触发列表刷新');
        h.save();
        const saved = h.next('add');
        assert.equal(saved.params.name, '新任务B');
        assert.equal(saved.params.prompt, '指令：新任务B');
        assert.equal(saved.params.taskWorkspace, '');
        assert.equal(saved.params.modelName, '');
        assert.equal(saved.params.accessMode, '');
    });
    test('关闭后的旧 get ' + label + '不得重建已清空的表单', () => {
        const h = harness();
        h.edit('A');
        const old = h.next('get');
        h.close();
        const lists = h.listCount();
        finish(h, old);
        assert.equal(h.isOpen(), false);
        assert.equal(h.get('autoName'), null);
        assert.equal(h.get('autoFormBody').html, '');
        assert.equal(h.listCount(), lists);
    });
}

for (const reverse of [false, true]) {
    test('编辑 A / B ' + (reverse ? '反序' : '顺序') + '响应只允许 B 回填与解锁', () => {
        const h = harness();
        h.edit('A'); const a = h.next('get');
        h.edit('B'); const b = h.next('get');
        if (reverse) { h.load(b); h.draft('B的草稿'); }
        const before = h.snapshot();
        h.load(a);
        assert.deepEqual(h.snapshot(), before);
        if (!reverse) { assert.equal(h.get('autoSaveBtn').disabled, true); h.load(b); }
        assert.equal(h.get('autoSaveBtn').disabled, false);
        h.save();
        assert.equal(h.next('update').params.taskId, 'B');
    });
}
for (const closeBetween of [false, true]) {
    for (const [label, finish] of lateResults) {
        test('相同 task 重开（' + (closeBetween ? '关闭再开' : '直接重绘') + '）忽略旧 get ' + label, () => {
            const h = harness();
            h.edit('A'); const old = h.next('get');
            if (closeBetween) h.close();
            h.edit('A'); h.load(h.next('get'));
            h.draft('A的新草稿');
            const before = h.snapshot();
            finish(h, old);
            assert.deepEqual(h.snapshot(), before);
        });
    }
}

test('当前 get 失败仍关闭空白编辑表单并刷新列表', () => {
    const h = harness();
    h.edit('A');
    assert.equal(h.get('autoSaveBtn').disabled, true);
    const lists = h.listCount();
    h.respond(h.next('get'), { code: 404 });
    assert.equal(h.isOpen(), false);
    assert.equal(h.listCount(), lists + 1);
});

function startSave(h, action, name = '待保存任务') {
    if (action === 'update') { h.edit('A'); h.load(h.next('get')); } else h.add();
    h.draft(name); h.save();
    const request = h.next(action);
    assert.equal(request.method, 'POST');
    assert.equal(request.params.name, name);
    assert.equal(request.params.taskId, action === 'update' ? 'A' : undefined);
    assert.equal(h.get('autoSaveBtn').disabled, true);
    return request;
}
for (const action of ['add', 'update']) {
    for (const nextAction of ['add', 'update']) {
        test('旧 ' + action + ' 保存成功不关闭后来 ' + nextAction + ' 弹层，当前保存正常收尾', () => {
            const h = harness();
            const old = startSave(h, action);
            h.close();
            const current = startSave(h, nextAction, '后来打开的任务');
            const before = h.snapshot(), lists = h.listCount();
            h.respond(old, { code: 200 });
            assert.deepEqual(h.snapshot(), before, '不得关闭或恢复新表单的按钮');
            assert.equal(h.listCount(), lists + 1, '已发生的服务端保存仍刷新独立列表');
            h.respond(current, { code: 200 });
            assert.equal(h.isOpen(), false);
            assert.equal(h.get('autoFormBody').html, '');
            assert.equal(h.get('autoFormFoot').html, '');
            assert.equal(h.listCount(), lists + 2);
        });
    }
    test('旧 ' + action + ' 保存失败不能恢复后来正在保存的按钮', () => {
        const h = harness();
        const old = startSave(h, action);
        h.close();
        const current = startSave(h, action, '新任务');
        const before = h.snapshot(), lists = h.listCount();
        h.respond(old, { code: 500 });
        assert.deepEqual(h.snapshot(), before);
        assert.equal(h.listCount(), lists);
        h.respond(current, { code: 200 });
        assert.equal(h.isOpen(), false);
    });
    test('离开视图后旧 ' + action + ' 成功不刷新隐藏列表，也不撤销请求', () => {
        const h = harness();
        const old = startSave(h, action);
        h.sandbox.closeAutomation();
        const lists = h.listCount();
        h.respond(old, { code: 200 });
        assert.equal(h.listCount(), lists);
        assert.equal(h.isOpen(), false);
        assert.equal(h.sandbox.isAutomationOpen(), false);
    });
    for (const multipart of [true, false]) {
        for (const network of [true, false]) {
            test('当前 ' + action + ' ' + (multipart ? 'multipart' : '普通表单') + (network ? '网络' : '业务') + '失败恢复后可重试保存', () => {
                const h = harness(multipart);
                const first = startSave(h, action);
                const before = h.snapshot(), count = h.requests.length;
                h.save();
                assert.equal(h.requests.length, count, '保存中不能重复提交');
                if (network) first.error(); else h.respond(first, { code: 500, description: '保存失败' });
                assert.equal(h.isOpen(), true);
                assert.deepEqual(h.snapshot().values, before.values, '失败保留草稿');
                assert.equal(h.get('autoSaveBtn').disabled, false);
                assert.equal(h.get('autoSaveBtn').text, 'settings.loop.save');
                h.save();
                const retry = h.next(action);
                assert.deepEqual(retry.params, first.params);
                h.respond(retry, { code: 200 });
                assert.equal(h.isOpen(), false);
            });
        }
    }
}

test('旧新建表单的 focus 定时器不抢后来编辑焦点，当前新建仍自动聚焦', () => {
    const h = harness();
    h.add(); h.close(); h.edit('A'); h.load(h.next('get'));
    h.get('autoPrompt').focus();
    h.flushTimers();
    assert.equal(h.sandbox.document.activeElement, h.get('autoPrompt'));
    h.close(); h.add(); h.flushTimers();
    assert.equal(h.sandbox.document.activeElement, h.get('autoName'));
});

const localeNames = {
    de: 'Geplante Aufgaben', el: 'Προγραμματισμένες εργασίες', en: 'Scheduled Tasks',
    es: 'Tareas programadas', fr: 'Tâches planifiées', ja: '定期実行タスク',
    pt: 'Tarefas agendadas', ro: 'Sarcini programate', ru: 'Задачи по расписанию',
    vi: 'Tác vụ định kỳ', 'zh-CN': '定时任务', 'zh-TW': '定時任務'
};
test('定时任务命名契约覆盖全部 12 种桌面 locale', () => {
    const files = fs.readdirSync(path.join(UI, 'locales')).filter(f => f.endsWith('.json')).sort();
    assert.deepEqual(files, Object.keys(localeNames).map(locale => locale + '.json').sort());
});
for (const [locale, name] of Object.entries(localeNames)) {
    test(locale + ' 的 sidebar / title 保持准确的新定时任务名称', () => {
        const data = JSON.parse(fs.readFileSync(path.join(UI, 'locales', locale + '.json'), 'utf8'));
        assert.equal(data.app.sidebar.automation, name);
        assert.equal(data.automation.title, name);
    });
}
