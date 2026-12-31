/* 行为级测试：在 jsdom 里【真正执行】pruneOrphanMessageContainers / evictInactiveSessions，
   而不是只对源码做正则匹配。覆盖 2026-12-30 修复的每条安全边界。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const BASE = fs.readFileSync(path.join(__dirname, '../ui/js/app-base.js'), 'utf8');

function block(src, start, end) {
  const i = src.indexOf(start); if (i < 0) throw new Error('missing ' + start);
  const j = src.indexOf(end, i); if (j < 0) throw new Error('missing ' + end);
  return src.slice(i, j);
}

/* 只抽取被测的两个函数 + 最小 jQuery 替身，避开 app-base.js 顶层对 #chatView 等的依赖。 */
function makeEnv() {
  const dom = new JSDOM(`<!DOCTYPE html><body>
    <div id="chatView" class="active"></div>
    <div id="messagesWrap" class="messages-wrap"></div>
  </body>`);
  const w = dom.window;
  const $ = (el) => ({
    hide() { el.style.display = 'none'; return this; },
    show() { el.style.display = ''; return this; },
    remove() { if (el.parentNode) el.parentNode.removeChild(el); return this; }
  });
  w.$ = $; w.jQuery = $;
  const ctx = {
    window: w, document: w.document, $,
    messagesWrap: w.document.getElementById('messagesWrap'),
    sessionMap: {}, activeSessionId: null, KEEP_ALIVE_SESSIONS: 1,
    sessionDomIsActive: () => false, releaseSessionDom: () => true,
    inChatMode: true
  };
  ctx.releaseSessionDom = (sess) => { if (sess.container) { sess.container.innerHTML = ''; } return true; };
  w.sessionMap = ctx.sessionMap; w.activeSessionId = null;
  const src = block(BASE, 'function isVisuallyEmptyShell(el)', '/* ===== Per-Session Input Draft =====');
  const fn = new Function(...Object.keys(ctx), src + '\nreturn { evictInactiveSessions, pruneOrphanMessageContainers, isVisuallyEmptyShell };');
  return Object.assign(fn(...Object.values(ctx)), ctx);
}

function mkInner(env, id, content) {
  const el = env.document.createElement('div');
  el.className = 'messages-inner';
  if (id) el.id = id;
  if (content) { const r = env.document.createElement('div'); r.className = 'msg-row'; r.textContent = 'x'; el.appendChild(r); }
  env.messagesWrap.appendChild(el);
  return el;
}

test('孤儿空壳被摘，有内容的未登记容器保留（宁可不摘也不丢正文）', () => {
  const env = makeEnv();
  const orphan = mkInner(env, null, false);
  const orphanWithContent = mkInner(env, null, true);
  const n = env.pruneOrphanMessageContainers();
  assert.equal(n, 1);
  assert.equal(orphan.parentNode, null, '空壳必须被摘');
  assert.ok(orphanWithContent.parentNode, '有内容的未登记容器绝不摘');
});

test('scheduledRunView 与懒加载临时容器放行', () => {
  const env = makeEnv();
  const sched = mkInner(env, 'scheduledRunView', false);
  const lazy = mkInner(env, null, false);
  lazy.setAttribute('data-lazy-turn-temp', '1');
  env.pruneOrphanMessageContainers();
  assert.ok(sched.parentNode, '#scheduledRunView 不得摘');
  assert.ok(lazy.parentNode, 'data-lazy-turn-temp 容器不得摘');
});

test('已登记会话容器一律保留（即便为空）', () => {
  const env = makeEnv();
  const s = mkInner(env, null, false);
  env.sessionMap['work-a'] = { sessionId: 'work-a', container: s, lastActiveAt: 1 };
  assert.equal(env.pruneOrphanMessageContainers(), 0);
  assert.ok(s.parentNode);
});

test('清扫在 alive.length <= keep 提前返回之前执行', () => {
  const env = makeEnv();
  // 会话数未超过 KEEP_ALIVE_SESSIONS：不提前 return 的话孤儿也能被清
  mkInner(env, null, false);
  const s = mkInner(env, null, true);
  env.sessionMap['work-a'] = { sessionId: 'work-a', container: s, lastActiveAt: 1 };
  env.activeSessionId = 'work-a';
  env.evictInactiveSessions();
  assert.equal(env.messagesWrap.children.length, 1, '提前返回路径也必须先清孤儿');
});

test('被淘汰会话的空容器显式 hide（不依赖样式表热载）', () => {
  const env = makeEnv();
  const a = mkInner(env, null, true);
  const b = mkInner(env, null, true);
  env.sessionMap['work-a'] = { sessionId: 'work-a', container: a, lastActiveAt: 2 };
  env.sessionMap['work-b'] = { sessionId: 'work-b', container: b, lastActiveAt: 1 };
  env.activeSessionId = 'work-a';
  env.evictInactiveSessions();
  assert.equal(b.style.display, 'none', '淘汰后的空壳必须 hide');
  assert.notEqual(a.style.display, 'none', '活动会话不得被 hide');
});

test('chat 不可见时 keep=0，全部非活动会话释放且空壳 hide', () => {
  const env = makeEnv();
  env.document.getElementById('chatView').classList.remove('active');
  const a = mkInner(env, null, true);
  const b = mkInner(env, null, true);
  env.sessionMap['work-a'] = { sessionId: 'work-a', container: a, lastActiveAt: 2 };
  env.sessionMap['work-b'] = { sessionId: 'work-b', container: b, lastActiveAt: 1 };
  env.activeSessionId = 'work-a';
  env.evictInactiveSessions();
  // chatVisible=false 时 activeSessionId 那条也在 hidden 列表里被释放
  assert.equal(b.style.display, 'none');
  assert.equal(a.style.display, 'none', 'chat 不可见时活动会话同样释放');
});

/* 【codereview 2026-12-30 · P3】CSS `:empty` 对「只有空白文本节点」的容器不命中（真实浏览器实测：
   display:block、高 24px），JS 判空必须补上这个盲区，不能因为 childNodes.length > 0 就放过。 */
test('P3：只有空白文本节点的孤儿空壳也要被摘（CSS :empty 盲区）', () => {
  const env = makeEnv();
  const ws = mkInner(env, null, false);
  ws.appendChild(env.document.createTextNode('  \n   '));
  assert.ok(ws.childNodes.length > 0, '前置：它有子节点，旧判定会放过它');
  assert.equal(env.pruneOrphanMessageContainers(), 1, '空白文本空壳必须被摘');
  assert.equal(ws.parentNode, null);
});

test('P3：只有注释节点的孤儿空壳也要被摘（与 CSS :empty 口径一致）', () => {
  const env = makeEnv();
  const c = mkInner(env, null, false);
  c.appendChild(env.document.createComment('placeholder'));
  assert.equal(env.pruneOrphanMessageContainers(), 1);
  assert.equal(c.parentNode, null);
});

test('P3：有非空白文本的未登记容器绝不摘', () => {
  const env = makeEnv();
  const t = mkInner(env, null, false);
  t.appendChild(env.document.createTextNode('真正的文本'));
  assert.equal(env.pruneOrphanMessageContainers(), 0);
  assert.ok(t.parentNode, '有真实文本的容器不得摘');
});

test('P3：淘汰 hide 判定与 prune 同口径 —— 只有空白文本的已淘汰容器也 hide', () => {
  const env = makeEnv();
  const a = mkInner(env, null, true);
  const b = mkInner(env, null, false);
  b.appendChild(env.document.createTextNode('  '));
  env.sessionMap['work-a'] = { sessionId: 'work-a', container: a, lastActiveAt: 2 };
  env.sessionMap['work-b'] = { sessionId: 'work-b', container: b, lastActiveAt: 1 };
  env.activeSessionId = 'work-a';
  env.evictInactiveSessions();
  assert.equal(b.style.display, 'none', '空白文本空壳在淘汰时也必须 hide');
});
