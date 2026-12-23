'use strict';
/**
 * 【codereview 2026-12-17】本轮 review 修掉的几个缺陷的**行为**契约。
 *
 * 为什么单独一个文件：这些缺陷的共同点是「源码里有那个函数 / 类名，测试照样绿」——
 * 原有的断言全是**正则**（如 assert.match(src, /if (isTaskLevel(this)) return;/)），
 * 只证明「写了那句」，不证明「那句跑起来是对的」。本文件改为**真实执行**：
 *   ① 把 isTaskLevel 的函数体从源码里抽出来，在假 DOM 元素上真调用；
 *   ② 把公共骨架的真产出与 automation.css 逐类名比对；
 *   ③ 在 vm 里装载真实的 kit 源码，调用 renderSkillOptions。
 *
 * ── 缺陷 ① 的机制（实测）────────────────────────────────────────────
 * jQuery 委托回调里的 this 是**原生 DOM 元素**，Element.closest() 按规范返回
 * Element 或 null，两者都**没有** .length。旧写法
 * el.closest('#autoPlusWrap').length 两个方向同时坏：
 *   · 聊天页元素（closest → null）→ 读 null.length 抛 TypeError，委托当场中断：
 *     技能面板的搜索 / 键盘导航 / 点选挂 chip、连接器面板的搜索 / 键盘 / 点选落盘、
 *     电脑控制开关的点击（永远走不到 openConfirm）**全部静默失效**；
 *   · 任务页元素（closest → Element）→ element.length 是 undefined → 恒 false，
 *     这道跨页隔离闸形同虚设，聊天页会用会话状态重画任务面板。
 *
 * ── 缺陷 ② 的机制（实测）────────────────────────────────────────────
 * workspaceHtml() 拿 workspaceClass（= 'auto-ws-selector'）直接拼后缀，产出
 * auto-ws-selector-current 等 6 个类名，而 automation.css 定义的是短名
 * .auto-ws-current / .auto-ws-dropdown / .auto-ws-clear … —— 全仓零条规则命中：
 * 触发按钮退化成无布局裸文本块，下拉面板失去 position:absolute; display:none
 * 后**直接摊开常显在表单里**，已选工作空间的清除按钮永远不显形。
 *
 * ── 缺陷 ③ 的机制（实测）────────────────────────────────────────────
 * opts.emptyKey || (query ? … : …) 把 emptyKey 放最前，而两个调用方无条件传了
 * emptyKey —— 搜「不存在的技能名」时显示的是「暂无已启用的技能」（无技能态文案）。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

/* ── 工具：按括号配对抽出具名函数（比非贪婪正则稳，函数体里再嵌套也不怕）── */
function extractFunction(src, signature) {
    const start = src.indexOf(signature);
    assert.ok(start >= 0, '源码里找不到：' + signature);
    const open = src.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error('括号不配对：' + signature);
}

/* 断言「代码写了什么」之前必须先剥掉注释：函数体里的注释会提到旧写法
   （`el.closest('#autoPlusWrap').length`）与 openModalShell() 的调用顺序，
   不剥的话正则 / 位置比较会命中注释本身 —— 断言就变成了「注释里提到了」而非「代码这么写」。 */
const stripBlockComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');

/* 假 DOM 元素：closest 命中 / 落空两种（模拟 Element.closest 的规范返回值） */
const chatEl = () => ({ closest: () => null });
const taskEl = (id) => ({ closest: (sel) => (sel === '#' + id ? { id } : null) });

/* ───────────── ① isTaskLevel 必须真跑得通 ───────────── */

const GUARDS = [
    { file: 'app-skill-picker.js', anchor: 'autoPlusWrap', label: '技能面板' },
    { file: 'app-connector-picker.js', anchor: 'autoPlusWrap', label: '连接器面板' },
    { file: 'app-computer-use.js', anchor: 'autoComputerSelector', label: '电脑控制开关' },
    { file: 'app-access-mode.js', anchor: 'autoAccessSelector', label: '权限档位' }
];

for (const g of GUARDS) {
    const src = read(path.join(UI, 'js', g.file));

    test('① ' + g.file + '：isTaskLevel 在聊天页元素上必须返回 false 且不得抛异常', () => {
        const fn = new Function('return (' + extractFunction(src, 'function isTaskLevel(el)') + ')')();
        // 旧写法在这里抛 TypeError: Cannot read properties of null (reading 'length')
        let result;
        assert.doesNotThrow(() => { result = fn(chatEl()); },
            g.label + '：聊天页元素必须安全返回 false（throw 会让整个委托 handler 中断）');
        assert.equal(result, false, g.label + '：聊天页元素不属于任务级');
        // 元素为 null / 无 closest 时也不得抛
        assert.doesNotThrow(() => fn(null));
        assert.doesNotThrow(() => fn({}));
        assert.equal(fn(null), false);
    });

    test('① ' + g.file + '：isTaskLevel 在任务页元素上必须返回 true（跨页隔离闸不能是摆设）', () => {
        const fn = new Function('return (' + extractFunction(src, 'function isTaskLevel(el)') + ')')();
        assert.equal(fn(taskEl(g.anchor)), true,
            g.label + '：任务页元素必须被识别为任务级 —— 否则聊天页会用会话状态覆盖它');
    });

    test('① ' + g.file + '：判定必须锚在 #' + g.anchor + ' 上，且不得再对 closest 结果取 .length', () => {
        const body = stripBlockComments(extractFunction(src, 'function isTaskLevel(el)'));
        assert.match(body, new RegExp("closest\\('#" + g.anchor + "'\\)"), '判据锚点不得变更');
        // 旧写法的特征：closest(...) 后面紧跟 .length。closest 含自身，任务页元素自己
        // 就是锚点，所以必须取布尔值而不是数组成员数。
        assert.doesNotMatch(body, /closest\([^)]*\)\.length/,
            'Element.closest() 返回 Element|null，都没有 .length —— 取 .length 会让聊天页元素抛异常');
    });
}

/* ───────────── ② 任务页工作空间类名必须真的有样式 ───────────── */

test('② 公共骨架为任务页产出的每个 auto-ws-* 类名都必须在 automation.css 有规则', () => {
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    const auto = composerDom.html(composerDom.CONFIGS.auto);
    const css = read(path.join(UI, 'css', 'automation.css'));

    const classes = new Set();
    for (const m of auto.matchAll(/class="([^"]*)"/g)) {
        for (const c of m[1].split(/\s+/)) if (c.indexOf('auto-ws') === 0) classes.add(c);
    }
    assert.ok(classes.size >= 6,
        '任务页必须产出工作空间选择器的整套类名，实际 ' + [...classes].join(','));

    const missing = [...classes].filter(c => {
        // 类名必须作为**选择器**出现（.auto-ws-dropdown），不是只在注释里被提到
        const rx = new RegExp('\\.' + c.replace(/-/g, '\\-') + '(?![\\w-])');
        return !rx.test(css);
    });
    assert.deepStrictEqual(missing, [],
        '这些类名在 automation.css 里零条规则命中（控件会失去布局、下拉会常显）：' + missing.join(', '));

    /* 关键节点逐个钉：下拉必须是绝对定位且默认隐藏，否则项目列表 + 「打开文件夹」
       会直接摊开在表单里；清除按钮必须靠 .ws-has-selection 显形。 */
    assert.match(css, /\.auto-ws-dropdown\s*\{[^}]*position:\s*absolute/,
        '下拉面板必须绝对定位');
    assert.match(css, /\.auto-ws-dropdown\s*\{[^}]*display:\s*none/,
        '下拉面板默认必须隐藏（靠 .open 显示）');
    assert.match(css, /\.auto-ws-selector\.open\s+\.auto-ws-dropdown\s*\{\s*display:\s*block/,
        '打开态必须真的显示下拉');
    assert.match(css, /\.auto-ws-selector\.ws-has-selection\s+\.auto-ws-current:hover\s+\.auto-ws-clear/,
        '已选工作空间的清除按钮必须有显形规则');
});

test('②b 聊天页与任务页的工作空间类名必须互斥', () => {
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    const welcome = composerDom.html(composerDom.CONFIGS.welcome);
    const chat = composerDom.html(composerDom.CONFIGS.chat);
    assert.doesNotMatch(welcome + chat, /auto-ws/,
        '聊天页一旦带上 .auto-ws-*，任务页的 CSS 就会串到聊天页');
    // 反向：任务页不得带 .workspace-selector（app-workspace.js 的 document 委托按它接管）
    const auto = composerDom.html(composerDom.CONFIGS.auto);
    assert.doesNotMatch(auto, /class="[^"]*\bworkspace-selector\b/,
        '任务页带 .workspace-selector 会被聊天页全局委托改成聊天工作空间并跳欢迎页');
});

/* ───────────── ③ 技能空态三档优先级（真实 kit 源码）───────────── */

function loadKit() {
    const src = read(path.join(UI, 'js', 'app-composer-kit.js'));
    const i18n = {};
    const sandbox = {
        window: {
            GourdI18n: { t: (k) => (Object.prototype.hasOwnProperty.call(i18n, k) ? i18n[k] : k) },
            escapeHtml: (s) => String(s)
        },
        $: { get: () => ({ fail: () => {} }) },
        console
    };
    sandbox.window.window = sandbox.window;
    vm.createContext(sandbox);
    vm.runInContext(src, sandbox);
    return { kit: sandbox.window.GourdComposerKit, i18n };
}

test('③ 技能空态：加载中 > 搜索无结果 > 完全没有技能（三档必须显式分开）', () => {
    const { kit, i18n } = loadKit();
    assert.ok(kit && typeof kit.renderSkillOptions === 'function', 'kit 必须装载成功');
    i18n['app.skill_pick_empty'] = '暂无已启用的技能';
    i18n['app.skill_pick_no_match'] = '未找到技能';
    i18n['settings.skills.loading'] = '加载中…';

    // 1) 加载中：有搜索词也必须显示「加载中」（清单还没回来，显示「未找到」是错的）
    assert.match(kit.renderSkillOptions({ skills: [], query: 'abc', loading: true }),
        /加载中…/, 'loading 必须压过 query');

    // 2) 搜索无结果：必须是「未找到技能」，不得是「暂无已启用的技能」
    //    （旧实现因 emptyKey 优先级最高，这里显示的是无技能态文案）
    const noMatch = kit.renderSkillOptions({
        skills: [{ name: 'audit', displayName: '审计' }], query: 'zzz', emptyKey: 'app.skill_pick_empty'
    });
    assert.match(noMatch, /未找到技能/, '搜索无结果必须用「未找到」文案');
    assert.doesNotMatch(noMatch, /暂无已启用的技能/, '搜索无结果不得显示无技能态文案');

    // 3) 完全没有技能（无搜索词）：emptyKey 生效
    assert.match(kit.renderSkillOptions({ skills: [], query: '', emptyKey: 'app.skill_pick_empty' }),
        /暂无已启用的技能/);

    // 4) 有匹配时正常渲染，且搜索按 id 与展示名任一命中
    assert.match(kit.renderSkillOptions({ skills: [{ name: 'audit', displayName: '代码审计' }], query: '审计' }),
        /data-skill-id="audit"/);
});

test('③b 两个调用方必须显式传 loading，不得再把 loading 文案塞进 emptyKey', () => {
    for (const f of ['app-skill-picker.js', 'app-automation.js']) {
        const src = read(path.join(UI, 'js', f));
        const call = src.slice(src.indexOf('renderSkillOptions({'));
        assert.ok(call.length > 0, f + ' 必须调用 renderSkillOptions');
        const block = call.slice(0, call.indexOf('}));'));
        assert.match(block, /loading:/, f + ' 必须传 loading（否则加载中会被当成「未找到」）');
        assert.doesNotMatch(block, /emptyKey:[^\n]*settings\.skills\.loading/,
            f + ' 不得再把 loading 文案塞进 emptyKey（它会压过搜索态）');
    }
});

/* ───────────── ④ 登记接口空响应体必须 fail-closed ───────────── */

test('④ 工作空间登记：空响应体（resp 为 null/undefined）必须按失败处理', () => {
    const src = read(path.join(UI, 'js', 'app-workspace.js'));
    // 旧写法 resp && resp.code !== 200：resp 为空时条件为 false → 继续当成功往下走，
    // 把一个后端并不存在的目录交给调用方（定时任务页会写进 formState.workspace）。
    assert.doesNotMatch(src, /if \(resp && resp\.code !== 200\)/,
        '必须连 resp 本身一起判（!resp || resp.code !== 200）');
    const hits = src.match(/if \(!resp \|\| resp\.code !== 200\)/g) || [];
    assert.ok(hits.length >= 2,
        '两处登记链路（registerWorkspacePath / pickAndRegisterLocalWorkspace）都必须 fail-closed，实际 ' + hits.length);
});

/* ───────────── ⑤ 公共骨架缺席时不得留下空白弹层 ───────────── */

test('⑤ showForm 必须在开弹层之前判定公共骨架可用性', () => {
    const src = read(path.join(UI, 'js', 'app-automation.js'));
    const showForm = stripBlockComments(extractFunction(src, 'function showForm(tplKey)'));
    const guardAt = showForm.indexOf('if (!window.GourdComposerDom)');
    const openAt = showForm.indexOf('openModalShell()');
    assert.ok(guardAt >= 0, 'showForm 必须判定公共骨架可用性');
    assert.ok(openAt > guardAt,
        '判定必须在 openModalShell 之前 —— 否则弹层已 .show 而表单没写，用户看到一个连「取消」都没有的空白弹层');
    // 弹层已开之后的早退不得复活
    assert.doesNotMatch(showForm.slice(openAt), /if \(!window\.GourdComposerDom\)[\s\S]{0,80}?return;/,
        'openModalShell 之后不得再有「骨架缺席就 return」的早退');
});

/* ───────────── ⑥ 后端脏数据：缺 name 的连接器不得渲染成点不动的死行 ───────────── */

test('⑥ 公共层：缺 name 的连接器条目必须被过滤掉（不得渲染成 data-name="" 的死行）', () => {
    const { kit } = loadKit();
    assert.deepStrictEqual(kit.usableServers([{ name: 'memory' }, { enabled: true }, null, { name: '' }]),
        [{ name: 'memory' }],
        'usableServers 必须同时要求有 name（与 usableClis 要求 pick_key 同口径）');

    const html = kit.renderConnectorOptions({
        servers: [{ name: 'memory', displayName: '记忆' }, { enabled: true, displayName: '无名' }],
        clis: [], picked: [], query: ''
    });
    assert.match(html, /data-name="memory"/);
    assert.doesNotMatch(html, /data-name=""/,
        '无名条目会渲染成一行点了没反应的死行（toggle 的 if (!name) return 会挡掉）');
    assert.doesNotMatch(html, /无名/, '无名条目不得出现在面板里');
});

/* ───────────── ⑦ 任务页清单拉取：in-flight 去重 + 代际守卫 ───────────── */

/* 在 vm 上下文里跑从源码抽出的函数体：函数引用的模块级变量（autoConnLoading /
   autoListGeneration / 缓存）作为**上下文全局**注入，于是赋值与回读都真实生效。 */
function runInVm(body, globals) {
    const ctx = vm.createContext(Object.assign({ console }, globals));
    vm.runInContext(body, ctx);
    return ctx;
}

function loaderHarness(fnName, kitFn) {
    const src = read(path.join(UI, 'js', 'app-automation.js'));
    const body = extractFunction(src, 'function ' + fnName + '()');
    const state = { calls: 0, renders: 0, summaryRenders: 0, cbs: [] };
    const ctx = runInVm(body, {
        kit: () => kitFn(state),
        autoListGeneration: 0,
        autoConnLoading: false,
        autoSkillLoading: false,
        autoConnServers: null,
        autoConnClis: [],
        autoSkills: null,
        renderAutoConnectorList: () => { state.renders++; },
        // 清单到达后任务页还要原位重画工具条摘要（图标元信息到了），与面板重画分开计数
        renderAutoConnectorSummary: () => { state.summaryRenders++; },
        renderAutoSkillList: () => { state.renders++; }
    });
    const call = () => vm.runInContext(fnName + '()', ctx);
    return { ctx, state, call };
}

test('⑦ 连接器清单：连点两下触发器只发一次请求（in-flight 去重）', () => {
    const h = loaderHarness('loadAutoConnectors', (st) => ({
        loadConnectorLists(cb) { st.calls++; st.cbs.push(cb); }
    }));
    h.call();
    h.call();
    h.call();
    assert.equal(h.state.calls, 1,
        '并发请求的响应顺序不定：「成功先到、失败后到」会把真列表覆盖成空列表，用户以为连接器被卸载了');
});

test('⑦ 连接器清单：表单已关 / 已换任务后，迟到的响应不得写缓存、不得重画、不得动新请求的 in-flight 标志', () => {
    const h = loaderHarness('loadAutoConnectors', (st) => ({
        loadConnectorLists(cb) { st.calls++; st.cbs.push(cb); }
    }));
    h.call();                                   // 任务 A 展开面板 → 请求 #1 在途
    assert.equal(h.state.calls, 1);

    /* 模拟 resetAutoListCache()（closeModal / showForm 都调它）：代际递增、缓存与两个
       in-flight 标志全部复位。这里必须**如实**连 loading 一起复位 —— 否则断言的基线
       就不对，测出来的是模拟的疏漏而不是实现的缺陷。 */
    h.ctx.autoListGeneration = 1;
    h.ctx.autoConnLoading = false;
    h.ctx.autoSkillLoading = false;
    h.ctx.autoConnServers = null;
    h.ctx.autoConnClis = [];

    h.call();                                   // 任务 B 展开面板 → 请求 #2 在途
    assert.equal(h.state.calls, 2, '作废后新表单必须能重新拉清单');
    assert.equal(h.ctx.autoConnLoading, true, '新请求的 in-flight 标志必须为真');

    // 任务 A 的响应迟到
    h.state.cbs[0]([{ name: 'stale' }], []);

    assert.equal(h.ctx.autoConnServers, null,
        '上一个任务的迟到响应不得把过期清单写进新表单（期间用户可能已在设置里启停了连接器）');
    assert.equal(h.state.renders, 0, '迟到的响应不得重画新表单的面板');
    assert.equal(h.state.summaryRenders, 0, '迟到的响应也不得重画新表单的工具条摘要');
    assert.equal(h.ctx.autoConnLoading, true,
        '迟到的响应不得清掉**新请求**的 in-flight 标志 —— 清掉会让并发去重失效，第三次展开会重复发请求');

    // 新请求的响应正常落地
    h.state.cbs[1]([{ name: 'memory' }], []);
    assert.deepStrictEqual(h.ctx.autoConnServers, [{ name: 'memory' }]);
    assert.equal(h.state.renders, 1);
    assert.equal(h.state.summaryRenders, 1, '清单到达后必须原位重画摘要（否则图标一直是字母底）');
    assert.equal(h.ctx.autoConnLoading, false);
});

test('⑦ 连接器清单：代际未变时响应必须真的写入并重画', () => {
    const h = loaderHarness('loadAutoConnectors', (st) => ({
        loadConnectorLists(cb) { st.calls++; st.cbs.push(cb); }
    }));
    h.call();
    h.state.cbs[0]([{ name: 'memory' }], [{ pick_key: 'cli:wecom' }]);
    assert.deepStrictEqual(h.ctx.autoConnServers, [{ name: 'memory' }]);
    assert.deepStrictEqual(h.ctx.autoConnClis, [{ pick_key: 'cli:wecom' }]);
    assert.equal(h.state.renders, 1, '正常响应必须重画面板');
    assert.equal(h.state.summaryRenders, 1, '正常响应必须重画工具条摘要（图标元信息同源）');
    assert.equal(h.ctx.autoConnLoading, false, '响应后必须清掉 in-flight 标志（否则下次展开永远不拉）');

    // in-flight 标志已清 → 再展开必须重新拉
    h.call();
    assert.equal(h.state.calls, 2, 'in-flight 标志没清会导致后续展开永远不再拉清单');
});

test('⑦ 技能清单：同样必须 in-flight 去重 + 代际守卫', () => {
    const h = loaderHarness('loadAutoSkills', (st) => ({
        loadSkillHints(cb) { st.calls++; st.cbs.push(cb); }
    }));
    h.call();
    h.call();
    assert.equal(h.state.calls, 1, '技能清单同样不得并发两次');

    // 模拟 resetAutoListCache()：代际递增 + 缓存与 in-flight 标志复位（见连接器那条的说明）
    h.ctx.autoListGeneration = 1;
    h.ctx.autoSkillLoading = false;
    h.ctx.autoSkills = null;

    h.call();                                   // 新表单展开 → 请求 #2 在途
    assert.equal(h.state.calls, 2);
    h.state.cbs[0]([{ name: 'audit' }]);        // 任务 A 的响应迟到
    assert.equal(h.ctx.autoSkills, null, '迟到的技能响应不得写进新表单');
    assert.equal(h.state.renders, 0, '迟到的响应不得重画新表单');
    assert.equal(h.ctx.autoSkillLoading, true, '迟到的响应不得清掉新请求的 in-flight 标志');

    h.state.cbs[1]([{ name: 'audit' }]);        // 新请求的响应落地
    assert.deepStrictEqual(h.ctx.autoSkills, [{ name: 'audit' }]);
    assert.equal(h.state.renders, 1);
    assert.equal(h.ctx.autoSkillLoading, false);
});

test('⑦b 缓存与在途请求必须随表单一起作废（closeModal / showForm 都调 reset）', () => {
    const src = read(path.join(UI, 'js', 'app-automation.js'));
    const reset = stripBlockComments(extractFunction(src, 'function resetAutoListCache()'));
    // 代际必须递增，且两个 in-flight 标志与三份缓存都要复位
    assert.match(reset, /autoListGeneration\+\+/, '必须递增代际（否则迟到的响应分辨不出表单已换）');
    assert.match(reset, /autoConnLoading = false/);
    assert.match(reset, /autoSkillLoading = false/);
    assert.match(reset, /autoConnServers = null/);
    assert.match(reset, /autoSkills = null/);

    const closeModal = stripBlockComments(extractFunction(src, 'function closeModal()'));
    assert.match(closeModal, /resetAutoListCache\(\)/, '关弹层必须作废清单与在途请求');
    const showForm = stripBlockComments(extractFunction(src, 'function showForm(tplKey)'));
    assert.match(showForm, /resetAutoListCache\(\)/, '不关弹层直接换任务也必须作废');
    // 旧的「只清缓存、不动作废在途」写法不得复活
    assert.doesNotMatch(closeModal, /autoConnServers = null/, 'closeModal 必须走 reset（单清缓存挡不住在途回调）');
});

/* ───────────── ⑧ 聊天页连接器摘要：任务级摘要不得被会话选集覆盖 ───────────── */

test('⑧ renderPickedSummary：任务视图内的摘要按钮必须被跳过（不得用会话选集重画）', () => {
    const src = read(path.join(UI, 'js', 'app-connector-picker.js'));
    const body = extractFunction(src, 'function renderPickedSummary()');
    const writes = [];
    const elements = [
        { id: 'chat', closest: () => null },
        { id: 'task', closest: (sel) => (sel === '#automationView' ? { id: 'automationView' } : null) }
    ];
    const wrap = (el) => ({
        prop(k, v) { writes.push([el.id, 'prop']); return this; },
        html(v) { writes.push([el.id, 'html']); return this; },
        attr(k, v) { writes.push([el.id, 'attr']); return this; }
    });
    const ctx = runInVm(body, {
        $: (sel) => (sel === '.conn-picked-summary'
            ? { each(fn) { elements.forEach(el => fn.call(el)); } }
            : wrap(sel)),
        currentPicked: ['memory', 'deepwiki'],
        t: (k) => k,
        pickedIconItem: (n) => ({ name: n, displayName: n }),
        iconHtml: (it) => '<i>' + it.name + '</i>'
    });
    vm.runInContext('renderPickedSummary()', ctx);

    assert.ok(writes.some(w => w[0] === 'chat'), '聊天页摘要必须被重画');
    assert.deepStrictEqual(writes.filter(w => w[0] === 'task'), [],
        '任务视图内的摘要按钮不得被聊天会话的选集重画（两个数字语义完全不同）');
});

test('⑧b 摘要闸的锚点必须是任务视图根（摘要按钮不在 #autoPlusWrap 内）', () => {
    const src = read(path.join(UI, 'js', 'app-connector-picker.js'));
    const body = stripBlockComments(extractFunction(src, 'function renderPickedSummary()'));
    const guardAt = body.indexOf("closest('#automationView')");
    const writeAt = body.indexOf('.prop(');
    assert.ok(guardAt >= 0, '必须有任务级闸，且锚在 #automationView');
    assert.ok(guardAt < writeAt, '闸必须写在任何 DOM 写入之前');
    // 聊天页两处宿主都不得在 #automationView 内（否则这道闸会把聊天页也一起挡掉）
    const automationHtml = read(path.join(UI, 'automation.html'));
    assert.match(automationHtml, /id="automationView"/);
    assert.doesNotMatch(read(path.join(UI, 'chat.html')), /id="automationView"/);
});

/* ───────────── ⑨ 技能面板：未知宿主不得默认落到聊天输入框 ───────────── */

test('⑨ inputFor：只认两个已知面板，未知 id 必须返回 null（不得默认挂到 chatInput）', () => {
    const src = read(path.join(UI, 'js', 'app-skill-picker.js'));
    const body = extractFunction(src, 'function inputFor($panel)');
    const ctx = runInVm(body, {
        welcomeInput: { id: 'welcomeInput' },
        chatInput: { id: 'chatInput' },
        document: { getElementById: (id) => ({ id }) }
    });
    const inputFor = vm.runInContext('inputFor', ctx);
    const panel = (id) => ({ attr: (k) => (k === 'id' ? id : null) });

    assert.equal(inputFor(panel('welcomeSkillPanel')).id, 'welcomeInput');
    assert.equal(inputFor(panel('chatSkillPanel')).id, 'chatInput');
    assert.equal(inputFor(panel('autoSkillPanel')), null,
        '未知面板默认落到 chatInput 会把 chip 静默挂到聊天输入框上');
    assert.equal(inputFor(panel('futureSkillPanel')), null);
});

/* ───────────── ⑩ 公共层缺席时任务页面板必须画可见错误，不得留空白死面板 ───────────── */

test('⑩ kit 缺席：任务页两个二级面板必须画一行可见错误（不得静默 return）', () => {
    const src = read(path.join(UI, 'js', 'app-automation.js'));
    for (const fnName of ['renderAutoConnectorList', 'renderAutoSkillList']) {
        const body = extractFunction(src, 'function ' + fnName + '()');
        let captured = null;
        const ctx = runInVm(body, {
            $: () => ({ length: 1, html(v) { captured = v; } }),
            kit: () => undefined,
            escapeHtml: (s) => String(s),
            t: (k) => k,
            autoConnServers: null,
            autoConnClis: [],
            autoSkills: null,
            formState: {},
            autoConnectorQuery: () => '',
            autoSkillQuery: () => '',
            autoAttachedSkillIds: () => []
        });
        vm.runInContext(fnName + '()', ctx);
        assert.ok(captured && captured.length > 0,
            fnName + '：kit 缺席时面板照样能展开，静默 return 会留下一个空白死面板');
        assert.match(captured, /conn-pick-empty/, fnName + '：必须用与空态同一套样式画出来');
        assert.match(captured, /code\.dir_load_failed/, fnName + '：必须用已存在的 i18n 键，不得硬编码文案');
    }
});
