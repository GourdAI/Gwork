// 渲染进程闲置回收（ui/js/app-renderer-recycle.js）行为与接线契约。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const UI = path.join(__dirname, '..', 'ui');
const SRC = fs.readFileSync(path.join(UI, 'js', 'app-renderer-recycle.js'), 'utf8');

const INPUT_SELECTOR = 'input, textarea, [contenteditable="true"], [contenteditable=""]';

/* 测试桩元素：tagName/value/textContent/type/hidden/style/visible（visible=false → getClientRects 为空） */
function stubEl(props) {
  const el = Object.assign({ tagName: 'TEXTAREA', value: '', textContent: '', type: 'text' }, props || {});
  if (el.visible === undefined) el.visible = true;
  el.getClientRects = () => (el.visible === false ? [] : [{ width: 10, height: 10 }]);
  return el;
}

function load(opts = {}) {
  const store = new Map(Object.entries(opts.ls || {}));
  const listeners = [];
  const els = opts.els || {};
  const doc = {
    hidden: opts.hidden !== false ? true : false,
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => {
      if (sel === '#settingsOverlay') return opts.settingsEl || null;
      return (opts.present && opts.present.includes(sel)) ? { sel } : null;
    },
    querySelectorAll: (sel) => {
      if (sel === '.composer [contenteditable="true"]') return opts.editables || [];
      if (sel === 'audio,video') return opts.media || [];
      if (sel === INPUT_SELECTOR) return opts.inputs || [];
      return [];
    },
    addEventListener: (type, fn) => listeners.push({ type, fn }),
  };
  let reloads = 0;
  let intervals = 0;
  const win = {
    document: doc,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, v),
    },
    setInterval: (fn, ms) => { intervals++; return 1; },
    getComputedStyle: (el) => el.style || {},
    isStreaming: !!opts.streaming,
    pendingFiles: opts.pendingFiles || [],
    sessionMap: opts.sessionMap || {},
    welcomeDraftFiles: opts.welcomeDraftFiles || null,
    codeHasUnsavedFiles: opts.codeUnsaved === true,
    __GOURD_RENDERER_RECYCLE_RELOAD: () => { reloads++; },
    location: { reload: () => { reloads++; } },
  };
  if (opts.idleMsOverride) win.__GOURD_RENDERER_RECYCLE_IDLE_MS = opts.idleMsOverride;
  vm.runInNewContext(SRC, { window: win, console });
  const api = win.GourdRendererRecycle;
  if (opts.hiddenForMs != null) api._resetHiddenSince(Date.now() - opts.hiddenForMs);
  return { api, win, doc, getReloads: () => reloads, getIntervals: () => intervals, listeners };
}

const IDLE = 16 * 60 * 1000;   // 超过默认 15 分钟阈值

test('默认启用、默认闲置阈值 15 分钟，并挂了 60s 检查定时器', () => {
  const { api, getIntervals } = load({ hiddenForMs: 1000 });
  assert.equal(api.enabled(), true);
  assert.equal(api.idleMs(), 15 * 60 * 1000);
  assert.equal(getIntervals(), 1);
});

test('页面可见时绝不回收', () => {
  const { api, getReloads } = load({ hidden: false, hiddenForMs: 999999999 });
  assert.equal(api.canRecycle(), false);
  assert.ok(api.blockers().includes('visible'));
  assert.equal(api.tick(), false);
  assert.equal(getReloads(), 0);
});

test('隐藏但未到阈值不回收', () => {
  const { api, getReloads } = load({ hiddenForMs: 60 * 1000 });
  assert.equal(api.canRecycle(), false);
  assert.equal(getReloads(), 0);
});

test('隐藏够久且无阻塞 → tick 触发一次重载', () => {
  const { api, getReloads } = load({ hiddenForMs: IDLE });
  assert.deepEqual(api.blockers(), []);
  assert.equal(api.canRecycle(), true);
  assert.equal(api.tick(), true);
  assert.equal(getReloads(), 1);
});

test('流式输出中不回收', () => {
  const { api, getReloads } = load({ hiddenForMs: IDLE, streaming: true });
  assert.ok(api.blockers().includes('streaming'));
  assert.equal(api.tick(), false);
  assert.equal(getReloads(), 0);
});

/* 全局 isStreaming 只是「当前会话」的镜像（setActiveSession 里 isStreaming = sess.isStreaming），
   后台会话在跑时它可以是 false —— 只看全局就会把正在跑的会话连同它的流式帧一起重载掉。 */
test('★ 非活动会话流式中 → 阻塞（不能只看全局 isStreaming）', () => {
  const { api } = load({ hiddenForMs: IDLE, sessionMap: { 'work-a': { isStreaming: true } } });
  assert.ok(api.blockers().includes('streaming'));
  assert.equal(api.canRecycle(), false);
});

test('★ 会话挂起等作答/审批（_runSuspended，此时 isStreaming 已置 false）→ 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, sessionMap: { 'work-a': { isStreaming: false, _runSuspended: true } } });
  assert.ok(api.blockers().includes('streaming'));
  assert.equal(api.canRecycle(), false);
});

test('★ 会话网关缓冲中（_gateBuffering）→ 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, sessionMap: { 'work-a': { _gateBuffering: true } } });
  assert.ok(api.blockers().includes('streaming'));
});

test('会话对象为空/脏字段不炸', () => {
  const { api } = load({ hiddenForMs: IDLE, sessionMap: { a: null, b: { draft: null, draftFiles: null } } });
  assert.deepEqual(api.blockers(), []);
});

test('输入框有草稿不回收', () => {
  const { api } = load({ hiddenForMs: IDLE, els: { chatInput: stubEl({ value: '  还没发出去  ' }) } });
  assert.ok(api.blockers().includes('draft'));
  assert.equal(api.canRecycle(), false);
});

test('富文本草稿也算草稿', () => {
  const { api } = load({ hiddenForMs: IDLE, editables: [stubEl({ tagName: 'DIV', textContent: 'x' })] });
  assert.ok(api.blockers().includes('draft'));
});

/* 切会话时 saveSessionDraft 把输入框内容存进 sess.draft / sess.draftFiles：只在内存里，
   重载即丢（草稿既不落 localStorage 也不落服务端）。 */
test('★ 隐藏会话的草稿文本 → 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, sessionMap: { 'work-a': { draft: '写到一半' } } });
  assert.ok(api.blockers().includes('draft'));
  assert.equal(api.canRecycle(), false);
});

test('★ 隐藏会话的草稿附件 → 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, sessionMap: { 'work-a': { draft: '', draftFiles: [{ name: 'a.png' }] } } });
  assert.ok(api.blockers().includes('draft'));
});

test('★ 欢迎页暂存槽 welcomeDraftFiles → 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, welcomeDraftFiles: [{ name: 'a.png' }] });
  assert.ok(api.blockers().includes('draft'));
});

test('任务页与 git 提交框的草稿也算草稿', () => {
  const auto = load({ hiddenForMs: IDLE, els: { autoPrompt: stubEl({ value: '每天 9 点跑' }) } });
  assert.ok(auto.api.blockers().includes('draft'));
  const git = load({ hiddenForMs: IDLE, els: { gitCommitMsg: stubEl({ value: '修一下' }) } });
  assert.ok(git.api.blockers().includes('draft'));
});

test('待发送附件不回收', () => {
  const { api } = load({ hiddenForMs: IDLE, pendingFiles: [{ type: 'image' }] });
  assert.ok(api.blockers().includes('pending-files'));
  assert.equal(api.canRecycle(), false);
});

/* Monaco model 只在内存里：code 模式有 dirty 文件时重载 = 丢用户的未保存改动。 */
test('★ code 模式有未保存文件 → 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, codeUnsaved: true });
  assert.ok(api.blockers().includes('unsaved-code'));
  assert.equal(api.canRecycle(), false);
});

test('★ app-code.js 导出只读判定 window.codeHasUnsavedFiles', () => {
  const code = fs.readFileSync(path.join(UI, 'js', 'app-code.js'), 'utf8');
  assert.match(code, /function hasUnsavedFiles\(\)/);
  assert.match(code, /window\.codeHasUnsavedFiles\s*=\s*hasUnsavedFiles/);
});

/* 设置浮层是常驻 DOM（display:none ⇄ flex），且规约明确「点外部不关闭」就是为了防丢填写内容。 */
test('★ 设置浮层开着 → 阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, settingsEl: stubEl({ tagName: 'DIV', style: { display: 'flex' } }) });
  assert.ok(api.blockers().includes('settings'));
  assert.equal(api.canRecycle(), false);
});

test('设置浮层已关闭（display:none）→ 不阻塞', () => {
  const { api } = load({ hiddenForMs: IDLE, settingsEl: stubEl({ tagName: 'DIV', style: { display: 'none' } }) });
  assert.ok(!api.blockers().includes('settings'));
});

test('★ 设置浮层是 position:fixed（offsetParent 恒为 null）也必须判为可见', () => {
  const el = stubEl({ tagName: 'DIV', style: { display: 'flex' } });
  el.offsetParent = null;          // 回归护栏：实现不得用 offsetParent 判可见性
  const { api } = load({ hiddenForMs: IDLE, settingsEl: el });
  assert.ok(api.blockers().includes('settings'));
});

test('★ 可见的已填输入框 → 阻塞；隐藏的已填输入框不阻塞', () => {
  const visible = load({ hiddenForMs: IDLE, inputs: [stubEl({ tagName: 'INPUT', type: 'text', value: '半句话' })] });
  assert.ok(visible.api.blockers().includes('filled-input'));
  assert.equal(visible.api.canRecycle(), false);

  const hidden = load({ hiddenForMs: IDLE, inputs: [stubEl({ tagName: 'INPUT', type: 'text', value: '半句话', visible: false })] });
  assert.ok(!hidden.api.blockers().includes('filled-input'));
});

test('勾选框/文件选择框不算「填了内容」', () => {
  const { api } = load({
    hiddenForMs: IDLE,
    inputs: [
      stubEl({ tagName: 'INPUT', type: 'checkbox', value: 'on' }),
      stubEl({ tagName: 'INPUT', type: 'file', value: 'C:\\fake\\a.png' }),
    ],
  });
  assert.deepEqual(api.blockers(), []);
});

test('开着终端标签不回收', () => {
  const { api } = load({ hiddenForMs: IDLE, present: ['.code-terminal-tab'] });
  assert.ok(api.blockers().includes('terminal'));
  assert.equal(api.canRecycle(), false);
});

test('有打开的弹层不回收', () => {
  const { api } = load({ hiddenForMs: IDLE, present: ['.layui-layer'] });
  assert.ok(api.blockers().includes('modal'));
});

test('★ 无 layer 时的兜底确认框（.kd-fallback-overlay）也算弹层', () => {
  const { api } = load({ hiddenForMs: IDLE, present: ['.kd-fallback-overlay'] });
  assert.ok(api.blockers().includes('modal'));
});

test('有音视频在播放不回收', () => {
  const { api } = load({ hiddenForMs: IDLE, media: [{ paused: false }] });
  assert.ok(api.blockers().includes('media-playing'));
});

test("localStorage '0' 关闭；数字（秒）覆盖阈值且不小于 60 秒", () => {
  const off = load({ hiddenForMs: IDLE, ls: { 'gourd.rendererRecycle': '0' } });
  assert.equal(off.api.enabled(), false);
  assert.equal(off.api.canRecycle(), false);

  const fast = load({ hiddenForMs: 5 * 60 * 1000, ls: { 'gourd.rendererRecycle': '120' } });
  assert.equal(fast.api.idleMs(), 120 * 1000);
  assert.equal(fast.api.canRecycle(), true);

  const clamped = load({ ls: { 'gourd.rendererRecycle': '5' } });
  assert.equal(clamped.api.idleMs(), 60 * 1000);
});

test('全局开关 __GOURD_RENDERER_RECYCLE=false 关闭', () => {
  const { api, win } = load({ hiddenForMs: IDLE });
  win.__GOURD_RENDERER_RECYCLE = false;
  assert.equal(api.enabled(), false);
});

test('index.html 接入了回收脚本', () => {
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
  assert.match(html, /<script src="\/js\/app-renderer-recycle\.js"><\/script>/);
});

test('侧栏与账号卡片用 128px 图标，不再用 820px 原图当 <img>', () => {
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
  const account = fs.readFileSync(path.join(UI, 'js', 'app-account.js'), 'utf8');
  assert.match(html, /<img src="\/img\/favicon-128\.png"[^>]*class="sidebar-logo-img"/);
  assert.match(account, /class="account-brand-logo" src="\/img\/favicon-128\.png"/);
  assert.doesNotMatch(html, /<img src="\/img\/favicon\.png"/);
  assert.ok(fs.existsSync(path.join(UI, 'img', 'favicon-128.png')), 'favicon-128.png 应存在');
  const small = fs.statSync(path.join(UI, 'img', 'favicon-128.png')).size;
  assert.ok(small < 20000, '128px 图标应远小于 820px 原图，实际 ' + small);
});

test('附件图片统一 decoding=async', () => {
  const msg = fs.readFileSync(path.join(UI, 'js', 'app-message.js'), 'utf8');
  const ui = fs.readFileSync(path.join(UI, 'js', 'app-ui.js'), 'utf8');
  const tm = fs.readFileSync(path.join(UI, 'js', 'app-task-monitor.js'), 'utf8');
  assert.match(msg, /\$\('<img>'\)\.attr\('src', meta\.dataUrl\)\s*\n\s*\.attr\('decoding', 'async'\)/);
  assert.match(ui, /<img src="' \+ item\.dataUrl \+ '" decoding="async"/);
  assert.match(ui, /img\.className = 'queue-attach-img';\s*\n\s*img\.decoding = 'async';/);
  assert.match(tm, /img\.className = 'tm-src-thumb';\s*\n\s*img\.decoding = 'async';/);
});
