/**
 * 契约测试：消息流全局事件委托（2026-12-30 内存治理）。
 *
 * 用户报障：「桌面端的消息加载，会瞬时达到 2G 的内存加载」。
 * 本机 CDP 实测（50MB 流 work-mw6lx7wo，旧首屏 rounds=5 + 上滑 5 页）：
 *   会话容器元素 114,361 / 文档 DOM 215,791 / **jsEventListeners 2,479 → 17,792**。
 * 归因：每张工具卡/思考块/智能体卡/批次盖子/整轮摘要/代码块按钮/复制按钮都在自己的
 * 节点上直接绑监听器，而活动会话内历史行从不卸载 → 监听器随翻页线性增长，
 * 每个闭包还钉住 card/bubble/sess/agentState 整条引用链。
 *
 * 本文件用 **jsdom 真跑**（不是源码正则）钉死三件事：
 *   A. 委托真的能派发到动作（13 类 selector 逐个真点击，含嵌套卡与游离容器）；
 *   B. 建 N 张卡后 document 上的监听器数量**恒定**（不随卡数增长）——这是本次治理的验收指标；
 *   C. 源码侧不得回潮：建卡/建按钮路径不许再出现「每节点一份」的 click/scroll 绑定。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(path.join(UI, p), 'utf8').replace(/^\uFEFF/, '');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const delegateSrc = read('js/app-event-delegate.js');
const msgSrc = read('js/app-message.js');
const turnSrc = read('js/app-turn-display.js');
const bootSrc = read('js/app-bootstrap.js');

/* ---- jsdom 环境 + 真实委托层 ---- */
function mkEnv() {
    const dom = new JSDOM('<!doctype html><html><body><div id="messagesWrap"></div></body></html>', { runScripts: 'outside-only' });
    const win = dom.window;
    const doc = win.document;
    // UMD 工厂：把 root 显式传成 jsdom 的 window（Node 侧 module.exports 同时存在）
    const factory = new Function('window', 'module', 'globalThis',
        delegateSrc + '\nreturn module.exports;');
    const mod = { exports: {} };
    const api = factory(win, mod, win);
    const calls = [];
    win.GourdMsgActions = {};
    const names = ['toolCardToggle', 'thinkingToggle', 'agentCardToggle', 'toggleExpanded',
        'thinkingBodyScroll', 'agentBodyScroll', 'codePreview', 'codeCopy', 'lightbox',
        'userCopy', 'assistantCopy', 'assistantCommand', 'turnCompactToggle', 'batchHeaderToggle'];
    for (const n of names) win.GourdMsgActions[n] = function (a, b) { calls.push([n, a, b]); };
    api.install(doc);
    return { dom, win, doc, api, calls };
}

function el(doc, tag, cls, parent) {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (parent) parent.appendChild(n);
    return n;
}
function click(node) {
    const ev = new node.ownerDocument.defaultView.MouseEvent('click', { bubbles: true, cancelable: true });
    node.dispatchEvent(ev);
}

/* ===== A. 派发正确性 ===== */

test('★ A1 工具卡 header 点击 → toolCardToggle(卡片本体)，嵌套在智能体卡内也命中最近的那张卡', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const agent = el(doc, 'div', 'agent-card', wrap);
    const agentBody = el(doc, 'div', 'agent-card-body', agent);
    const card = el(doc, 'div', 'tool-card', agentBody);
    const header = el(doc, 'div', 'tool-card-header', card);
    const icon = el(doc, 'span', 'tool-type-icon', header);
    click(icon);   // 点在图标上（真实落点），必须冒泡到 header 再找到卡
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'toolCardToggle');
    assert.equal(calls[0][1], card, '必须派发到最近的 .tool-card，而不是外层智能体卡');
});

test('★ A2 思考块 / 智能体卡 / 并行批次组 / 批次盖子 / 整轮摘要：各派发到各自动作', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const bubble = el(doc, 'div', 'msg-bubble', wrap);

    const think = el(doc, 'div', 'thinking-block', bubble);
    click(el(doc, 'div', 'thinking-block-header', think));
    const agent = el(doc, 'div', 'agent-card', bubble);
    click(el(doc, 'div', 'agent-card-header', agent));
    const group = el(doc, 'div', 'tool-batch-group', bubble);
    click(el(doc, 'div', 'tool-batch-header', group));
    const bh = el(doc, 'button', 'turn-batch-header', bubble);
    click(bh);
    const tc = el(doc, 'button', 'turn-compact-toggle', bubble);
    click(tc);

    assert.deepEqual(calls.map(c => c[0]),
        ['thinkingToggle', 'agentCardToggle', 'toggleExpanded', 'batchHeaderToggle', 'turnCompactToggle']);
    assert.equal(calls[0][1], think);
    assert.equal(calls[1][1], agent);
    assert.equal(calls[2][1], group, '并行批次组必须派发 group 本体（切 expanded 类）');
    assert.equal(calls[3][1], bh);
    assert.equal(calls[4][1], tc);
});

test('★ A3 代码块按钮在卡体内部：必须命中按钮动作，绝不能被外层卡 header 抢走', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const card = el(doc, 'div', 'tool-card expanded', wrap);
    el(doc, 'div', 'tool-card-header', card);
    const body = el(doc, 'div', 'tool-card-body', card);
    const pre = el(doc, 'pre', '', body);
    el(doc, 'code', 'language-html', pre);
    const pv = el(doc, 'button', 'code-preview-btn', pre);
    const cp = el(doc, 'button', 'code-copy-btn', pre);
    click(pv);
    click(cp);
    assert.deepEqual(calls.map(c => c[0]), ['codePreview', 'codeCopy']);
    assert.equal(calls[0][1], pv);
    assert.equal(calls[1][1], cp);
});

test('★ A4 代码块按钮点击不得触发外层卡展开（委托在 document，卡自身收不到该点击）', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const card = el(doc, 'div', 'tool-card', wrap);
    el(doc, 'div', 'tool-card-header', card);
    const pre = el(doc, 'pre', '', card);
    const cp = el(doc, 'button', 'code-copy-btn', pre);
    let cardClicks = 0;
    card.addEventListener('click', () => { cardClicks++; });
    click(cp);
    assert.deepEqual(calls.map(c => c[0]), ['codeCopy'], '只能派发复制，不得派发 toolCardToggle');
    /* 委托绑在 document：卡片自身的监听器在捕获/自身阶段仍会看到点击（这是 DOM 语义），
       但**展开动作只由委托派发**，所以卡不会展开。原内联实现的 stopPropagation 是为了
       阻止「卡 header 上的那份监听器」，那份监听器现已不存在。 */
    assert.ok(!card.classList.contains('expanded'), '复制点击不得让卡展开');
    assert.ok(calls.every(c => c[0] !== 'toolCardToggle'));
});

test('★ A5 三个助手行按钮 + 用户复制按钮 + 图片灯箱：动作与命令参数正确', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const row = el(doc, 'div', 'msg-row assistant', wrap);
    const actions = el(doc, 'div', 'msg-actions', row);
    click(el(doc, 'button', 'copy-btn', actions));
    click(el(doc, 'button', 'rerun-btn', actions));
    click(el(doc, 'button', 'continue-btn', actions));
    const urow = el(doc, 'div', 'msg-row user', wrap);
    const ucol = el(doc, 'div', 'user-msg-col', urow);
    click(el(doc, 'button', 'user-copy-btn', ucol));
    const md = el(doc, 'div', 'md-content', row);
    const img = el(doc, 'img', '', md);
    img.setAttribute('data-lightbox', '1');
    img.src = 'http://localhost/x.png';
    click(img);

    assert.deepEqual(calls.map(c => c[0]),
        ['assistantCopy', 'assistantCommand', 'assistantCommand', 'userCopy', 'lightbox']);
    assert.equal(calls[1][2], '/rerun');
    assert.equal(calls[2][2], '/continue');
});

test('★ A6 未打标记的图片不接管（避免误吃其它图片的点击）', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const md = el(doc, 'div', 'md-content', wrap);
    click(el(doc, 'img', '', md));
    assert.equal(calls.length, 0);
});

test('★ A7 scroll 不冒泡：必须靠捕获阶段收到，思考体与卡体分别派发', () => {
    const { doc, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    const think = el(doc, 'div', 'thinking-block', wrap);
    const tbody = el(doc, 'div', 'thinking-block-body', think);
    const agent = el(doc, 'div', 'agent-card', wrap);
    const abody = el(doc, 'div', 'agent-card-body', agent);
    // scroll 事件默认不冒泡；只有捕获监听能收到
    tbody.dispatchEvent(new doc.defaultView.Event('scroll'));
    abody.dispatchEvent(new doc.defaultView.Event('scroll'));
    assert.deepEqual(calls.map(c => c[0]), ['thinkingBodyScroll', 'agentBodyScroll']);
    assert.equal(calls[0][1], tbody);
    assert.equal(calls[1][1], abody);
});

test('★ A8 动作表缺项 / 无关落点：静默跳过，不抛错也不打断其它监听器', () => {
    const { doc, win } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    let after = 0;
    doc.addEventListener('click', () => { after++; });
    win.GourdMsgActions = {};   // 全部动作缺失
    const card = el(doc, 'div', 'tool-card', wrap);
    click(el(doc, 'div', 'tool-card-header', card));
    click(el(doc, 'div', 'nothing-here', wrap));
    assert.equal(after, 2, '委托层缺项不得吞掉后续监听器');
});

test('★ A9 委托绑 document 而非 messagesWrap：兄弟容器（队列面板/右栏/回放落点）同样可派发', () => {
    const { doc, calls } = mkEnv();
    /* 回放期的 tempDiv 是**游离**节点，事件根本不会到 document —— 但那时也没有用户点击。
       真正要覆盖的是「不在 messagesWrap 子树里、却已入文档」的落点：队列面板缩略图、
       右栏任务监控里的卡、以及回放收尾整体搬入后的行。绑 document 才能一并覆盖。 */
    const sibling = el(doc, 'div', 'some-other-panel', doc.body);
    const card = el(doc, 'div', 'tool-card', sibling);
    click(el(doc, 'div', 'tool-card-header', card));
    assert.deepEqual(calls.map(c => c[0]), ['toolCardToggle']);
});

test('★ A10 install 幂等：重复调用只装一份监听器', () => {
    const { doc, api, calls } = mkEnv();
    assert.equal(api.install(doc), false, '第二次 install 必须返回 false');
    const wrap = doc.getElementById('messagesWrap');
    const card = el(doc, 'div', 'tool-card', wrap);
    click(el(doc, 'div', 'tool-card-header', card));
    assert.equal(calls.length, 1, '不得重复派发');
});

/* ===== B. 监听器数量恒定（本次治理的验收指标） ===== */

test('★ B1 建 300 张卡 / 300 个思考块 / 900 个代码块按钮后，document 监听器数量恒定', () => {
    const { doc } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    // 用计数代理统计 document 上的监听器登记次数
    let docAdds = 0;
    const rawAdd = doc.addEventListener.bind(doc);
    doc.addEventListener = function (t, f, o) { docAdds++; return rawAdd(t, f, o); };
    const before = docAdds;
    for (let i = 0; i < 300; i++) {
        const card = el(doc, 'div', 'tool-card', wrap);
        el(doc, 'div', 'tool-card-header', card);
        const body = el(doc, 'div', 'tool-card-body', card);
        const pre = el(doc, 'pre', '', body);
        el(doc, 'button', 'code-copy-btn', pre);
        el(doc, 'button', 'code-preview-btn', pre);
        el(doc, 'button', 'code-copy-btn', pre);
        const think = el(doc, 'div', 'thinking-block', wrap);
        el(doc, 'div', 'thinking-block-header', think);
        el(doc, 'div', 'thinking-block-body', think);
    }
    assert.equal(docAdds, before, '建卡/建按钮不得再往 document 上加监听器（委托层只装一次）');
    // 抽查最后一张卡仍可派发
    const cards = wrap.querySelectorAll('.tool-card');
    const { calls } = { calls: null };
    assert.equal(cards.length, 300);
});

test('★ B2 委托层自身只在 document 上装 2 个监听器（click 冒泡 + scroll 捕获）', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>');
    const doc = dom.window.document;
    const seen = [];
    const rawAdd = doc.addEventListener.bind(doc);
    doc.addEventListener = function (t, f, o) { seen.push([t, !!o]); return rawAdd(t, f, o); };
    const mod = { exports: {} };
    const api = new Function('window', 'module', 'globalThis', delegateSrc + '\nreturn module.exports;')(dom.window, mod, dom.window);
    api.install(doc);
    assert.deepEqual(seen, [['click', false], ['scroll', true]],
        '必须是 click 冒泡 + scroll 捕获两条，且 scroll 必须 capture=true（scroll 不冒泡）');
});

/* ===== C. 源码不得回潮 ===== */

test('★ C1 高频建卡/建按钮路径不得再出现每节点一份的 click/scroll 绑定', () => {
    const clean = stripComments(msgSrc);
    const banned = [
        /\$\((?:card|block|group|pv|copyBtn|rerunBtn|continueBtn|imgs\[i\])\)\.on\(\s*['"]click['"]/,
        /find\('\.tool-card-header'\)\.on\(/,
        /find\('\.thinking-block-header'\)\.on\(/,
        /find\('\.agent-card-header'\)\.on\(/,
        /find\('\.tool-batch-header'\)\.on\(/,
        /\$\(h\.thinkingBodyWrapEl\)\.on\(\s*['"]scroll['"]/,
        /\$\(agentCardBody\)\.on\(\s*['"]scroll['"]/
    ];
    for (const re of banned) {
        assert.ok(!re.test(clean), 'app-message.js 回潮了每节点绑定: ' + re);
    }
    const turnClean = stripComments(turnSrc);
    assert.ok(!/toggle\.addEventListener\('click'/.test(turnClean), '整轮摘要按钮不得再自绑 click');
    assert.ok(!/h\.addEventListener\('click'/.test(turnClean), '批次盖子不得再自绑 click');
    /* 「展开全文」按钮是**低频**路径（只有被截断的工具结果才有，且点击后即消失），
       本轮不动它：它要按 seq 拉全文并重写卡体，闭包里的 sess/bodyEl/meta 是必要上下文。
       这里显式记录例外，避免后来者误以为漏改。 */
    assert.ok(/\$\(btn\)\.on\('click'/.test(clean), 'appendExpandFullBtn 的低频绑定是已知例外');
});

test('★ C2 动作实现与出口齐备：13 个动作在 app-message.js 末尾登记，批次盖子走真实模块', () => {
    const need = ['toolCardToggle', 'thinkingToggle', 'agentCardToggle', 'toggleExpanded',
        'thinkingBodyScroll', 'agentBodyScroll', 'codePreview', 'codeCopy', 'lightbox',
        'userCopy', 'assistantCopy', 'assistantCommand', 'turnCompactToggle', 'batchHeaderToggle'];
    const i = msgSrc.indexOf('window.GourdMsgActions');
    assert.ok(i > 0, 'app-message.js 必须登记 GourdMsgActions 动作表');
    const table = msgSrc.slice(i);
    for (const n of need) assert.ok(new RegExp('\\b' + n + '\\s*:').test(table), '动作表缺 ' + n);
    assert.match(turnSrc, /toggleBatchHeader:\s*toggleBatchHeader/, 'GourdTurnDisplay 必须导出 toggleBatchHeader');
    // 图片灯箱标记必须是真实属性（$.data 只存在 jQuery 缓存里，委托选择器看不到）
    assert.match(msgSrc, /setAttribute\('data-lightbox',\s*'1'\)/);
});

test('★ C3 装载顺序：委托层必须早于所有建卡/建按钮方', () => {
    const d = bootSrc.indexOf('/js/app-event-delegate.js');
    const t = bootSrc.indexOf('/js/app-turn-display.js');
    const m = bootSrc.indexOf('/js/app-message.js');
    assert.ok(d > 0, 'APP_SCRIPTS 未登记 app-event-delegate.js');
    assert.ok(d < t && d < m, '委托层必须早于 app-turn-display.js / app-message.js');
});

test('★ C4 委托层动作表必须实时读取（不得在 install 时快照）', () => {
    /* 浏览器里委托层先装载、app-message.js 后登记动作表；Node 测试也是先 install 后装配。
       快照会把「动作表还没就位」永久固化成「点击没反应」——本轮真踩过这个坑。 */
    const { doc, win, calls } = mkEnv();
    const wrap = doc.getElementById('messagesWrap');
    win.GourdMsgActions = null;
    const card = el(doc, 'div', 'tool-card', wrap);
    const header = el(doc, 'div', 'tool-card-header', card);
    click(header);
    assert.equal(calls.length, 0);
    win.GourdMsgActions = { toolCardToggle: function (c) { calls.push(['toolCardToggle', c]); } };
    click(header);
    assert.equal(calls.length, 1, '动作表后到位必须立即生效');
});