/* 账号入口行为契约：在【无 __GOURD_IPC__】的真实 DOM 沙箱里执行 app-account.js，
   断言「点击登录入口一定弹框」。

   背景（用户 11-09 报障「点击登录没弹框，点击都没反应」）：
   旧版 app-account.js 第 13 行 `if (!ipc || typeof ipc.authStatus !== 'function') return;`
   在无 IPC 时整个模块提前退出，连 entry.onclick 都不绑定 —— 入口是纯摆设。
   只靠「源码字符串断言」防不住这类回归（改个写法就绕过），故用 vm 真实跑源码、
   真实派发 click，检查弹层是否 display 可见。

   注意：DOM 桩的 innerHTML 必须像浏览器一样把字符串解析成子节点，否则
   renderAuth() 之后的 renderForm()（靠 getElementById('accountForm')）会拿到 null。
   源码断言必须先剥注释——根因示例代码本身写在文件头注释里，不剥会误伤。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { reducedMotionBlocks, animationDeclarations, findDeadReducedMotion } = require('./css-motion');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'ui/js/app-account.js'), 'utf8');

/* 极简 DOM 桩：只实现 app-account.js 用到的接口。 */
function makeDom() {
  const byId = {};

  function mk(tag) {
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      className: '', id: '', textContent: '', _html: '',
      children: [], attrs: {}, style: { display: 'none' },
      parentNode: null,
      classList: {
        add(c) { const s = new Set((el.className || '').split(/\s+/).filter(Boolean)); s.add(c); el.className = [...s].join(' '); },
        remove(c) { el.className = (el.className || '').split(/\s+/).filter(x => x && x !== c).join(' '); },
        contains(c) { return (el.className || '').split(/\s+/).indexOf(c) >= 0; }
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      getAttribute(k) { return k in el.attrs ? el.attrs[k] : null; },
      removeAttribute(k) { delete el.attrs[k]; },
      appendChild(c) { el.children.push(c); c.parentNode = el; if (c.id) byId[c.id] = c; return c; },
      removeChild(c) { el.children = el.children.filter(x => x !== c); },
      addEventListener() {}, click() { if (typeof el.onclick === 'function') el.onclick({ target: el }); },
      focus() {},
      getBoundingClientRect() { return { left: 12, top: 600, bottom: 640, width: 240, height: 40 }; },
      querySelectorAll(sel) { return all(el).filter(x => matchSel(x, sel)); },
      querySelector(sel) { return all(el).find(x => matchSel(x, sel)) || null; },
      closest(sel) { let n = el; while (n) { if (matchClass(n, sel)) return n; n = n.parentNode; } return null; }
    };
    Object.defineProperty(el, 'offsetWidth', { get() { return 320; } });
    Object.defineProperty(el, 'offsetHeight', { get() { return 420; } });
    /* 像浏览器一样把 HTML 字符串解析成子节点：保留 id / class 及全部属性，
       注册进 byId，挂 parentNode。嵌套标签扁平化即可（本模块只按 id/class 取）。 */
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._html; },
      set(html) {
        el._html = String(html == null ? '' : html);
        el.children = [];
        const re = /<([a-zA-Z][\w-]*)([^>]*)>([^<]*)/g;
        let m;
        while ((m = re.exec(el._html)) !== null) {
          const attrStr = m[2] || '';
          const idm = /id="([^"]*)"/.exec(attrStr);
          const clm = /class="([^"]*)"/.exec(attrStr);
          if (!idm && !clm) continue;
          const child = mk(m[1]);
          child.id = idm ? idm[1] : '';
          child.className = clm ? clm[1] : '';
          /* 紧随开标签的文本内容（真实浏览器会塞进 textContent）。
             data-i18n 重译断言依赖它：没有文本，标签文案永远是空串。 */
          child.textContent = (m[3] || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
          const am = /([\w-]+)="([^"]*)"/g;
          let a;
          while ((a = am.exec(attrStr)) !== null) child.attrs[a[1]] = a[2];
          child.parentNode = el;
          el.children.push(child);
          if (child.id) byId[child.id] = child;
        }
      }
    });
    return el;
  }

  function matchClass(n, sel) {
    if (!n || !sel) return false;
    return sel.split(',').some(s => {
      s = s.trim();
      if (s.charAt(0) === '.') return n.classList.contains(s.slice(1));
      if (s.charAt(0) === '#') return n.id === s.slice(1);
      return n.tagName === s.toUpperCase();
    });
  }

  /* 属性选择器：tag[attr="value"]（app-account.js 用 label[for="accountEmail"]）。 */
  function matchSel(n, sel) {
    if (!n || !sel) return false;
    const am = /^([a-zA-Z][\w-]*)?\[([\w-]+)="([^"]*)"\]$/.exec(sel.trim());
    if (!am) return matchClass(n, sel);
    if (am[1] && n.tagName !== am[1].toUpperCase()) return false;
    return n.getAttribute(am[2]) === am[3];
  }

  function all(node) {
    const out = [], stack = (node.children || []).slice();
    while (stack.length) {
      const x = stack.shift();
      out.push(x);
      if (x.children) for (let i = x.children.length - 1; i >= 0; i--) stack.unshift(x.children[i]);
    }
    return out;
  }

  const body = mk('body');
  const docHandlers = {};
  const document = {
    readyState: 'complete', body,
    getElementById(id) { return byId[id] || null; },
    createElement: mk,
    addEventListener(type, fn) { (docHandlers[type] = docHandlers[type] || []).push(fn); },
    docHandlers
  };

  const entry = mk('button');
  entry.id = 'accountEntryBtn';
  entry.className = 'account-card';
  const name = mk('span'); name.id = 'accountEntryName'; name.setAttribute('data-i18n', 'account.entry');
  const avatar = mk('span'); avatar.id = 'accountCardAvatar';
  const sub = mk('span'); sub.id = 'accountCardSub';
  entry.appendChild(name); entry.appendChild(avatar); entry.appendChild(sub);
  body.appendChild(entry);
  return { entry, name, avatar, sub, body, document, byId, mk };
}

function run(opts) {
  opts = opts || {};
  const dom = makeDom();
  const zh = {
    'account.entry': '登录', 'account.sign_in': '登录', 'account.sign_up': '注册',
    'account.sign_up_submit': '注册并登录', 'account.close': '关闭',
    'account.username': '用户名', 'account.email': '邮箱（可选）', 'account.password': '密码',
    'account.signed_in': '已登录', 'account.balance': '余额',
    'settings.title': '设置', 'settings.tabs.appearance': '外观',
    'settings.appearance.mode.system': '系统',
    'settings.appearance.mode.light': '浅色', 'settings.appearance.mode.dark': '深色',
    'settings.about.check_update': '检查更新', 'account.sign_out': '退出登录',
    'account.working': '请稍候…', 'account.required': '请填写用户名和密码',
    'account.password_policy': '密码长度需为 8–128 个字符',
    'account.unavailable': '登录服务暂不可用', 'account.failed': '操作失败',
    'account.password_confirm': '确认密码', 'account.email': '邮箱（可选）', 'account.email_required': '电子邮件（验证必需）'
  };
  const en = {
    'account.entry': 'Sign in', 'account.sign_in': 'Sign in', 'account.sign_up': 'Sign up',
    'account.sign_up_submit': 'Sign up & sign in', 'account.close': 'Close',
    'account.username': 'Username', 'account.email': 'Email (optional)', 'account.password': 'Password',
    'account.signed_in': 'Signed in', 'account.balance': 'Balance',
    'settings.title': 'Settings', 'settings.tabs.appearance': 'Appearance',
    'settings.appearance.mode.system': 'System',
    'settings.appearance.mode.light': 'Light', 'settings.appearance.mode.dark': 'Dark',
    'settings.about.check_update': 'Check for updates', 'account.sign_out': 'Sign out',
    'account.working': 'Please wait…', 'account.required': 'Username and password required',
    'account.password_policy': 'Password must be 8–128 characters',
    'account.unavailable': 'Sign-in service unavailable', 'account.failed': 'Operation failed',
    'account.password_confirm': 'Confirm password', 'account.email_required': 'Email (verification required)'
  };
  /* 可切换语言表：i18nStub.set('en') 之后 t() 返回英文，模拟真实
     GourdI18n.setLocale 后 translateDOM 重译 + 派发 localeChanged 的两步。
     测试里 dispatch 手动驱动「先重译 [data-i18n]，再派发事件」，与
     app-i18n.js translateDOM 的真实顺序一致。 */
  let table = zh;
  const i18nStub = {
    t(k) { return table[k] || k; },
    set(locale) {
      table = locale === 'en' ? en : zh;
      /* 模拟 i18n 引擎的 document 级重译：把所有 [data-i18n] 的文本换成新译文 */
      walk(dom.body, (n) => {
        const key = n.attrs && n.attrs['data-i18n'];
        if (key) n.textContent = table[key] || key;
        /* 与 app-i18n.js translateDOM 同口径：data-i18n-title → aria-label */
        const tkey = n.attrs && n.attrs['data-i18n-title'];
        if (tkey) n.setAttribute('aria-label', table[tkey] || tkey);
      });
      (dom.document.docHandlers['i18n:localeChanged'] || []).forEach((fn) => fn());
    }
  };
  function walk(node, fn) {
    for (const c of node.children || []) { fn(c); walk(c, fn); }
  }
  const sandbox = {
    document: dom.document,
    window: {
      innerWidth: 1280, innerHeight: 800,
      GourdI18n: i18nStub,
      addEventListener() {},
      __themeApi: { getThemeMode() { return 'light'; }, applyThemeMode() {} },
      openSettings() {}, openMemoryView() {}
    },
    setInterval() { return 1; }, clearInterval() {},
    console
  };
  if (opts.ipc) sandbox.window.__GOURD_IPC__ = opts.ipc;
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'app-account.js' });
  return { dom, sandbox, i18n: i18nStub };
}

/* ===== 2026-11 用户报障：切语言后弹层文案不回来 ===== */

/* 护栏 A：弹层菜单/外观行的静态文案必须挂 data-i18n，交给 i18n 引擎统一重译。
   旧实现把译文在渲染那一刻烧进 innerHTML，document 级重译扫不到它，
   localeChanged 回调又只是把弹层关掉 —— 再打开 view 未变不重绘，英文一直留着。 */
test('popover labels carry data-i18n so a locale change re-translates them in place', () => {
  const { dom } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  for (const key of ['account.entry', 'settings.title', 'settings.tabs.appearance',
    'settings.appearance.mode.system', 'settings.appearance.mode.light', 'settings.appearance.mode.dark',
    'settings.about.check_update']) {
    assert.ok(pop.innerHTML.indexOf('data-i18n="' + key + '"') >= 0,
      'popover must tag ' + key + ' with data-i18n');
  }
  /* 已登录 profile 视图同样覆盖（sign_out 只在该视图出现） */
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/menuItem\('logout',\s*'account\.sign_out'/.test(code), 'sign-out row must go through menuItem (data-i18n)');
  /* 源码级：localeChanged 回调不得再 hide() 弹层（旧写法 view=null 后重开才重绘） */
  const handler = code.slice(code.indexOf("document.addEventListener('i18n:localeChanged'"));
  const body = handler.slice(0, handler.indexOf('});') + 3);
  assert.ok(!/\bhide\(\);/.test(body) && !/view\s*=\s*null/.test(body),
    'locale change must keep the popover open and refresh in place, not hide it');
});

/* 护栏 B（行为级）：中 → 英 → 中，弹层全程保持打开且每个标签都回到中文。 */
test('switching zh → en → zh keeps the popover open and restores every label', () => {
  const status = { signed_in: true, username: 'u', display_name: 'U' };
  const { dom, i18n } = run({
    ipc: {
      authStatus() { return Promise.resolve(status); },
      authSelf() { return Promise.resolve({ group: 'default', quota: 1 }); },
      authLogin() { return Promise.resolve(status); },
      authRegister() { return Promise.resolve(status); },
      authLogout() { return Promise.resolve({ signed_in: false }); }
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });
    const pop = dom.byId['accountPopover'];
    const labels = () => pop.querySelectorAll('.account-pop-item-label, .account-theme-btn')
      .map((n) => n.textContent);
    assert.deepEqual(labels().slice(1), ['设置', '外观', '系统', '浅色', '深色', '检查更新', '退出登录']);
    i18n.set('en');
    assert.equal(pop.style.display, 'block', 'popover must stay open across a locale change');
    assert.deepEqual(labels().slice(1), ['Settings', 'Appearance', 'System', 'Light', 'Dark', 'Check for updates', 'Sign out']);
    i18n.set('zh-CN');
    assert.equal(pop.style.display, 'block', 'popover must still be open after switching back');
    assert.deepEqual(labels().slice(1), ['设置', '外观', '系统', '浅色', '深色', '检查更新', '退出登录'],
      'every label must return to Chinese after switching back (regression)');
  });
});

/* ===== code review 补漏（2026-11）=====
   弹层/弹框切语言改为「保持打开、就地重译」后，所有静态文案都必须能被引擎扫到。
   审查发现四处仍是渲染时烧死的字符串：profile 视图「余额」标签、登录弹框关闭按钮
   aria-label、登录/注册 tab、表单 label。本组测试锁死它们随语言来回切换。 */

test('profile view: the balance label follows the locale too (zh → en → zh)', () => {
  const status = { signed_in: true, username: 'u', display_name: 'U' };
  const { dom, i18n } = run({
    ipc: {
      authStatus() { return Promise.resolve(status); },
      authSelf() { return Promise.resolve({ group: 'default', quota: 1 }); },
      authLogout() { return Promise.resolve({ signed_in: false }); }
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });
    const pop = dom.byId['accountPopover'];
    const bal = () => pop.querySelector('.account-pop-balance-label');
    assert.equal(bal().getAttribute('data-i18n'), 'account.balance', 'balance label must carry data-i18n');
    assert.equal(bal().textContent, '余额');
    i18n.set('en');
    assert.equal(bal().textContent, 'Balance', 'balance label must switch to English');
    i18n.set('zh-CN');
    assert.equal(bal().textContent, '余额', 'balance label must switch back to Chinese');
  });
});

test('auth modal: close aria-label, tabs and field labels follow the locale while open', () => {
  const { dom, i18n } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  pop.onclick({ target: pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0] });
  const modal = dom.byId['accountModal'];
  assert.equal(modal.style.display, 'block', 'modal must be open');

  const close = () => modal.querySelector('.account-close');
  const tabs = () => modal.querySelectorAll('.account-tab').map(n => n.textContent);
  const labelOf = (id) => { const l = modal.querySelector('label[for="' + id + '"]'); return l && l.textContent; };

  assert.equal(close().getAttribute('data-i18n-title'), 'account.close', 'close button must carry data-i18n-title');
  assert.equal(close().getAttribute('aria-label'), '关闭');
  assert.deepEqual(tabs(), ['登录', '注册']);
  assert.equal(labelOf('accountUsername'), '用户名');
  assert.equal(labelOf('accountPassword'), '密码');

  i18n.set('en');
  assert.equal(modal.style.display, 'block', 'modal must stay open across a locale change');
  assert.equal(close().getAttribute('aria-label'), 'Close', 'close aria-label must be re-translated');
  assert.deepEqual(tabs(), ['Sign in', 'Sign up'], 'tabs must be re-translated');
  assert.equal(labelOf('accountUsername'), 'Username');
  assert.equal(labelOf('accountPassword'), 'Password');

  i18n.set('zh-CN');
  assert.equal(close().getAttribute('aria-label'), '关闭', 'close aria-label must switch back');
  assert.deepEqual(tabs(), ['登录', '注册']);
  assert.equal(labelOf('accountPassword'), '密码');
});

test('email label keeps its data-i18n key in sync with the email-required probe', () => {
  let config = { email_verification: false };
  const { dom, i18n } = run({
    ipc: {
      /* 无登录态：authStatus 返回未登录 */
      authStatus() { return Promise.resolve({ signed_in: false }); },
      authConfig() { return Promise.resolve(config); }
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });
    const pop = dom.byId['accountPopover'];
    pop.onclick({ target: pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0] });
    const modal = dom.byId['accountModal'];
    modal.onclick({ target: modal.querySelectorAll('.account-tab')[1] });   // 注册页
    return Promise.resolve().then(() => {
      const lbl = () => modal.querySelector('label[for="accountEmail"]');
      /* 探测前默认「验证必需」；探测返回 email_verification:false 后切成「可选」 */
      assert.equal(lbl().getAttribute('data-i18n'), 'account.email', 'key must follow the probe result');
      assert.equal(lbl().textContent, '邮箱（可选）');
      /* 切语言后必须按新 key 重译，而不是被引擎按旧 key 翻回「验证必需」 */
      i18n.set('en');
      assert.equal(lbl().textContent, 'Email (optional)', 'email label must be re-translated with the probed key');
    });
  });
});

test('no __GOURD_IPC__: clicking the entry still opens the popover (regression for silent click)', () => {
  const { dom } = run({ ipc: null });
  assert.equal(typeof dom.entry.onclick, 'function', 'entry must have a click handler even without IPC');
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  assert.ok(pop, 'popover element must be created');
  /* 【P0 真根因护栏】必须是显式 'block'，不能只断言 !== 'none'：
     旧版 show() 用 style.display='' 清空内联，在真实浏览器里回落到 CSS 类的
     display:none（弹层永不可见），但 '' !== 'none' 会让弱断言误判为通过。
     这里用严格相等锁死「显式内联值」，任何退回清空内联的改动都会红灯。 */
  assert.equal(pop.style.display, 'block', 'show() must set an explicit display:block, never clear the inline style');
  const backdrop = pop.parentNode && pop.parentNode.children
    ? pop.parentNode.children.filter(c => c.className === 'account-backdrop')[0] : null;
  assert.ok(backdrop, 'account backdrop must be created');
  assert.equal(backdrop.style.display, 'block', 'backdrop must also be explicitly shown');
  assert.equal(dom.entry.getAttribute('aria-expanded'), 'true');
  /* 未登录弹层 = 设置 + 用户相关菜单；登录表单【不在】弹层里（用户明确否决）。 */
  assert.ok(pop.innerHTML.indexOf('id="accountForm"') < 0,
    'login form must NOT be embedded in the popover (separate modal only)');
  assert.ok(pop.innerHTML.indexOf('data-act="login"') >= 0, 'popover must offer a login entry row');
  assert.ok(pop.innerHTML.indexOf('data-act="settings"') >= 0, 'popover must offer the settings entry');
  assert.equal(dom.name.textContent, '登录', 'unsigned-in card shows sign-in label without "register"');
  assert.ok(dom.name.textContent.indexOf('注册') < 0, 'entry label must not mention registration');
  /* 外观分段控件必须是【系统/浅色/深色】三档，与设置页外观 tab 同源；
     只有浅/深两档会让「跟随系统」在弹层里无处可点。 */
  const switchHtml = pop.innerHTML;
  for (const mode of ['system', 'light', 'dark']) {
    assert.ok(switchHtml.indexOf('data-mode="' + mode + '"') >= 0,
      'theme switch must offer the ' + mode + ' mode');
  }
  /* 弹层宽度与用户卡片等宽（夹 240–300），不得再比卡片宽出一截：
     卡片桩宽 240 → 弹层应取 clamp 下界 240。 */
  assert.equal(pop.style.width, '240px', 'popover width must track the entry card width (clamped 240–300)');
});

/* 用户 11-09 二次确认：登录是【单独弹框】，不在账号弹层里。 */
test('login form is a separate centered modal opened from the popover login row', () => {
  const { dom } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  const loginRow = pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0];
  assert.ok(loginRow, 'login row missing in popover');
  pop.onclick({ target: loginRow });
  const modal = dom.byId['accountModal'];
  assert.ok(modal, 'login modal must be created');
  assert.equal(modal.style.display, 'block', 'modal must be explicitly shown (never cleared inline)');
  const mb = modal.parentNode.children.filter(c => c.className === 'account-modal-backdrop')[0];
  assert.ok(mb, 'modal backdrop must be created');
  assert.equal(mb.style.display, 'block', 'modal backdrop must be explicitly shown');
  assert.equal(pop.style.display, 'none', 'popover must close when the login modal opens');
  assert.ok(dom.byId['accountUsername'], 'username input must be parsed into the modal DOM');
  assert.ok(dom.byId['accountPassword'], 'password input must be parsed into the modal DOM');
});

test('no IPC: clicking submit shows an explicit hint instead of failing silently', () => {
  const { dom } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  const loginRow = pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0];
  pop.onclick({ target: loginRow });
  const modal = dom.byId['accountModal'];
  const submit = dom.byId['accountSubmit'];
  assert.ok(submit, 'submit button must exist');
  // 走真实的事件委托（modal.onclick），不是直接调内部函数
  modal.onclick({ target: submit });
  /* 【P2 护栏】提示必须落在【登录弹框自己的】hint 节点上且该节点在可见容器里：
     旧实现两个容器共用 id="accountHint"，同 id 双节点时 getElementById 会命中
     被隐藏的那一个，提示对用户不可见（同族「点了没反应」）。 */
  const hint = dom.byId['accountModalHint'];
  assert.ok(hint, 'login modal must carry its own uniquely-ided hint node');
  assert.equal(hint.parentNode, modal, 'modal hint must live inside the visible modal');
  assert.ok(hint.textContent.length > 0, 'an explicit error hint must be shown');
  assert.ok(hint.textContent.indexOf('暂不可用') >= 0, 'hint must explain the service is unavailable');
});

test('signed-in state: popover renders profile with nickname, balance and sign-out', () => {
  const status = { signed_in: true, username: 'luzhengwang', display_name: '陆正望' };
  const { dom } = run({
    ipc: {
      authStatus() { return Promise.resolve(status); },
      /* 后台下发服务端格式化余额串：弹层必须原样展示它，而不是原始 quota 整数。 */
      authSelf() { return Promise.resolve({ data: { group: '旗舰版', quota: 5039778957, quota_display: '$10,079.56' } }); },
      authLogin() { return Promise.resolve(status); },
      authRegister() { return Promise.resolve(status); },
      authLogout() { return Promise.resolve({ signed_in: false }); }
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });
    const pop = dom.byId['accountPopover'];
    /* 与 P0 护栏同一纪律：严格断言显式 'block'，notEqual('none') 会被
      「清空内联 = ''」这类旧写法骗过。 */
    assert.equal(pop.style.display, 'block');
    assert.ok(pop.innerHTML.indexOf('account-pop-profile') >= 0, 'profile header');
    /* 【11-xx 二轮布局护栏】余额并入用户行（account-pop-balance chip），
       独立余额卡 account-pop-stats 必须消失。 */
    assert.ok(pop.innerHTML.indexOf('account-pop-balance') >= 0, 'balance chip in header row');
    assert.ok(pop.innerHTML.indexOf('account-pop-stats') < 0, 'standalone balance card must be removed');
    assert.ok(pop.innerHTML.indexOf('data-act="logout"') >= 0, 'sign out entry');
  assert.ok(pop.innerHTML.indexOf('account-theme-switch') >= 0, 'system/light/dark switch');
    assert.ok(dom.entry.className.indexOf('is-signed-in') >= 0, 'card signed-in class');
    assert.equal(dom.name.textContent, '陆正望', 'card shows nickname');
    assert.equal(dom.byId['accountPopName'].textContent, '陆正望', 'popover shows nickname');
    /* 【余额展示纪律护栏】余额值 = 服务端格式化串，绝不回落到原始 quota 整数
      （用户报障的「5039778957」事故）。 */
    return new Promise(r => setTimeout(r, 0));
  }).then(() => {
    const bal = dom.byId['accountPopBalance'];
    assert.ok(bal, 'balance value node must exist');
    assert.equal(bal.textContent, '$10,079.56', 'balance must render the server-formatted string');
    /* 【二轮布局护栏】余额节点必须落在用户行块内：DOM 桩把 HTML 扁平化
       （无嵌套树），故用源码顺序断言——余额 chip 出现在 profile 行开始之后、
       菜单块开始之前（header 与 menu 之间已无独立卡片块）。 */
    const html = dom.byId['accountPopover'].innerHTML;
    const iProfile = html.indexOf('account-pop-profile');
    const iBalance = html.indexOf('account-pop-balance-value');
    const iMenu = html.indexOf('account-pop-menu');
    assert.ok(iProfile >= 0 && iBalance > iProfile && iBalance < iMenu,
      'balance chip must sit inside the profile header row, before the menu block');
    const pop = dom.byId['accountPopover'];
    assert.ok(pop.innerHTML.indexOf('5039778957') < 0,
      'raw quota integer must never reach the screen');
    /* 精简护栏：套餐列与「记忆与进化 / 意见反馈」两行必须消失。 */
    assert.ok(!dom.byId['accountPopPlan'], 'plan column must be removed');
    assert.ok(pop.innerHTML.indexOf('data-act="memory"') < 0, 'memory row must be removed');
    assert.ok(pop.innerHTML.indexOf('data-act="feedback"') < 0, 'feedback row must be removed');
  });
});

test('balance falls back to a dash when the backend sends no quota_display', () => {
  const status = { signed_in: true, username: 'u', display_name: 'U' };
  const { dom } = run({
    ipc: {
      authStatus() { return Promise.resolve(status); },
      /* 旧后台只有原始 quota：宁可显示「—」也不把整数当余额上屏。 */
      authSelf() { return Promise.resolve({ group: 'default', quota: 100 }); }
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });
    return new Promise(r => setTimeout(r, 0));
  }).then(() => {
    const bal = dom.byId['accountPopBalance'];
    assert.ok(bal, 'balance value node must exist');
    assert.equal(bal.textContent, '—', 'missing quota_display must degrade to a dash, never the raw integer');
  });
});

test('source binds the click handler unconditionally (comment stripped)', () => {
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/if\s*\(!ipc\s*\|\|\s*typeof\s+ipc\.authStatus\s*!==\s*'function'\)\s*return\s*;/.test(code),
    'app-account.js must not bail out before binding the click handler');
  assert.ok(/entry\.onclick\s*=/.test(code), 'entry.onclick must be assigned regardless of IPC');
});

/* P0 根因的结构性护栏：旧版 .account-overlay 自带 display:none，show() 清空
   内联后弹层永远不可见。行为桩不加载 CSS，靠这一条把「类默认值锁死」。 */
test('CSS must not hide the popover/backdrop/modal by default; show() must set display:block explicitly', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  for (const sel of ['.account-popover', '.account-backdrop', '.account-modal', '.account-modal-backdrop']) {
    const m = css.match(new RegExp('\\' + sel + '\\s*\\{([^}]*)\\}'));
    assert.ok(m, sel + ' rule missing');
    assert.ok(!/display\s*:\s*none/.test(m[1]),
      sel + ' must not default to display:none (old .account-overlay bug)');
  }
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/popover\.style\.display\s*=\s*'block'/.test(code),
    'show() must assign an explicit display:block to the popover');
  assert.ok(/backdrop\.style\.display\s*=\s*'block'/.test(code),
    'show() must assign an explicit display:block to the backdrop');
  assert.ok(/modal\.style\.display\s*=\s*'block'/.test(code),
    'showAuthModal() must assign an explicit display:block to the modal');
  assert.ok(/modalBackdrop\.style\.display\s*=\s*'block'/.test(code),
    'showAuthModal() must assign an explicit display:block to the modal backdrop');
  assert.ok(!/popover\.style\.display\s*=\s*''/.test(code),
    "show() must never clear the popover's inline display");
  assert.ok(!/modal\.style\.display\s*=\s*''/.test(code),
    "showAuthModal() must never clear the modal's inline display");
  /* 【二轮布局护栏】余额 chip 的三个类必须有真实 CSS 规则（否则上屏即裸文本），
     且旧独立卡 .account-pop-stats 规则必须已删除（防「JS 改了 CSS 没改」）。 */
  for (const sel of ['.account-pop-balance', '.account-pop-balance-label', '.account-pop-balance-value']) {
    assert.ok(css.match(new RegExp('\\' + sel + '\\s*\\{')), sel + ' rule missing in app.css');
  }
  assert.ok(!/\.account-pop-stats\s*\{/.test(css),
    'standalone .account-pop-stats rule must be removed from app.css');
});

/* 2026-12 用户报障：点登录先闪一下，随后整层透明，正文透出来；账户菜单首次
   打开也是透的。真因是入场关键帧 from { opacity: 0 } 再配 fill-mode: both。
   WebView2 把这一帧合成卡住时，fill 会把弹层停在全透明，计算样式仍是实底。
   可见性不得交给动画：关键帧不得写 opacity，声明不得带 both/forwards。
   登录框的 transform 同时承担居中，也不能进关键帧：theme.css 的
   reduced-motion 把动画压到 0.01ms 且只播一次，WebView2 会停在 0% 帧，
   卡片因此停在视口中心偏下。账户菜单静止 transform 为 none，位移入场可留。 */
test('account popup entrance must not ride visibility on an opacity keyframe', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  const pop = css.match(/@keyframes\s+account-pop-in\s*\{([\s\S]*?)\n\}/);
  assert.ok(pop, 'account-pop-in keyframes missing');
  assert.ok(!/opacity\s*:/.test(pop[1]),
    'account-pop-in must not animate opacity (a stalled WebView2 frame stays invisible)');
  assert.ok(!/@keyframes\s+account-modal-in\b/.test(css),
    'login modal must not have an entrance keyframe (reduced-motion holds the 0% transform)');
  for (const sel of ['.account-popover', '.account-modal', '.account-modal-backdrop']) {
    const rule = css.match(new RegExp('\\' + sel + '\\s*\\{([^}]*)\\}'));
    assert.ok(rule, sel + ' rule missing');
    assert.ok(!/\banimation\s*:[^;]*\b(?:both|forwards)\b/.test(rule[1]),
      sel + ' must not use fill-mode both/forwards (it holds the from frame)');
  }
  const modal = css.match(/\.account-modal\s*\{([^}]*)\}/);
  assert.ok(!/\banimation\s*:/.test(modal[1]),
    'login modal centering transform must stay static; no entrance animation');
  assert.ok(/transform:\s*translate\(-50%,\s*-50%\)/.test(modal[1]),
    'login modal must stay centered by its static transform');
  assert.ok(!/\.account-modal-backdrop[^{]*\{[^}]*animation\s*:/.test(css),
    'modal backdrop must be opaque immediately; no entrance animation');
});

/* P1：profile 视图里点「退出登录」若失败/能力缺失，必须有可见文案，
   否则又是一次「点了没反应」。 */
test('profile view carries a hint node so logout failures are never silent', () => {
  const status = { signed_in: true, username: 'u', display_name: 'U' };
  const { dom } = run({
    ipc: {
      authStatus() { return Promise.resolve(status); },
      authSelf() { return Promise.resolve({ group: 'default', quota: 100 }); },
      authLogin() { return Promise.resolve(status); },
      authRegister() { return Promise.resolve(status); }
      // 故意不提供 authLogout：走 unavailable() 分支
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });
    const pop = dom.byId['accountPopover'];
    assert.ok(dom.byId['accountPopHint'], 'profile view must contain its own hint node (#accountPopHint)');
    const logout = pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'logout')[0];
    assert.ok(logout, 'logout menu item missing');
    pop.onclick({ target: logout });
    /* 【P2 护栏】登出失败的提示必须落在【弹层自己的】hint 节点上且在可见的弹层里，
       绝不能写进登录弹框那个（可能未打开/被隐藏）的同名节点。 */
    const hint = dom.byId['accountPopHint'];
    assert.equal(hint.parentNode, pop, 'popover hint must live inside the visible popover');
    assert.ok(hint.textContent.length > 0, 'logout failure must show a visible hint');
    assert.ok(hint.textContent.indexOf('暂不可用') >= 0, 'hint must explain unavailable');
  });
});

/* ===== 登录弹框视觉契约（用户 11-xx 报障「X 被挤占、整体丑」）===== */

/* 护栏①：关闭按钮不得再挤占内容流。旧版 .account-tabs 用 margin-right 给
   右上角的 × 让位，分段控件因此被挤偏。现在关闭按钮靠 absolute 定位脱离
   文档流；tabs 铺满表单列（Qoder 式左右分栏后 tabs 不再靠 auto margin 居中，
   「居中」不再是契约，「不为关闭按钮预留空间」才是）。 */
test('close button floats over the modal without crowding the segmented tabs', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  const rule = (sel) => {
    const m = css.match(new RegExp('\\' + sel + '\\s*\\{([^}]*)\\}'));
    assert.ok(m, sel + ' rule missing');
    return m[1];
  };
  const close = rule('.account-close');
  assert.ok(/position:\s*absolute/.test(close), 'close button must be absolutely positioned (out of flow)');
  assert.ok(/z-index/.test(close), 'close button must sit above the content');
  const tabs = rule('.account-tabs');
  assert.ok(!/margin-right/.test(tabs) && !/margin:\s*[^;]*\d+px\s+\d+px/.test(tabs),
    'tabs must not reserve space for the close button (the old crowding bug)');
  /* 关闭按钮必须有足量命中区，不能只是一个 20px 的裸字符 */
  assert.ok(/width:\s*30px/.test(close) && /height:\s*30px/.test(close),
    'close button needs a real 30x30 hit area');
});

/* 护栏①b：Qoder 式左右分栏契约——弹框为 grid 双列（左视觉区 + 右表单区），
   窄屏回落单列且视觉区隐藏（功能不依赖视觉区）。防止有人把分栏拍回单列丑版。 */
test('login modal keeps the Qoder-style split layout with a narrow-screen fallback', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  const auth = css.match(/\.account-auth\s*\{([^}]*)\}/);
  assert.ok(auth, '.account-auth rule missing');
  assert.ok(/display:\s*grid/.test(auth[1]), 'auth view must be a grid (split layout)');
  assert.ok(/grid-template-columns:\s*\S+\s+\S+/.test(auth[1]),
    'auth view must declare two columns (visual + form)');
  assert.ok(/\.account-auth-visual/.test(css), 'visual (brand art) column missing');
  assert.ok(/\.account-auth-main/.test(css), 'form column missing');
  const fallback = css.match(/@media\s*\(max-width:\s*679px\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(fallback && /\.account-auth-visual\s*\{\s*display:\s*none/.test(fallback[1]),
    'narrow screens must hide the visual column and fall back to a single column');
});

/* 护栏②：分段滑块必须由 data-mode 驱动，switchTab 必须同步该属性。
   只改 .active class 无法驱动 ::after 滑块，切到「注册」时高亮块会停在左半。 */
test('switching tab moves the segmented slider via data-mode', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  assert.ok(/\.account-tabs\[data-mode="register"\]::after/.test(css),
    'slider must be driven by the tabs data-mode attribute');
  const { dom } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  const loginRow = pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0];
  pop.onclick({ target: loginRow });
  const modal = dom.byId['accountModal'];
  const bar = modal.querySelectorAll('.account-tabs')[0];
  assert.ok(bar, 'segmented tabs container missing');
  assert.equal(bar.getAttribute('data-mode'), 'login', 'initial mode must be login');
  const registerTab = modal.querySelectorAll('.account-tab')[1];
  modal.onclick({ target: registerTab });
  assert.equal(bar.getAttribute('data-mode'), 'register',
    'switchTab must sync data-mode so the CSS slider follows');
  assert.equal(dom.byId['accountForm'].innerHTML.indexOf('accountEmail') >= 0, true,
    'register mode must add the email field');
});

/* 护栏③：登录/注册不再渲染「登录 GWork / 创建账号」副标题。
   品牌标（图标 + GWork）+ 分段控件已完整表意，副标题与之重复，故 DOM 中不得
   再出现标题节点 / 样式类 / i18n 键；切换模式时也不得凭空写入标题文本。 */
test('auth modal has no duplicate login/register subtitle', () => {
  const { dom } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  pop.onclick({ target: pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0] });
  const modal = dom.byId['accountModal'];
  assert.ok(modal, 'auth modal must be rendered');
  assert.equal(dom.byId['accountAuthTitle'], undefined, 'subtitle node must be removed');
  assert.equal(modal.querySelectorAll('.account-auth-title').length, 0,
    'no element may carry the removed subtitle class');
  const html = modal.innerHTML;
  assert.ok(!/登录 GWork|创建账号/.test(html),
    'login/register mode must not duplicate the brand/product name as a subtitle');
  /* 切到注册：分段滑块与邮箱字段仍须工作，但不得产生任何标题节点 */
  modal.onclick({ target: modal.querySelectorAll('.account-tab')[1] });
  assert.equal(dom.byId['accountAuthTitle'], undefined,
    'register mode must not re-create a subtitle node');
  assert.ok(!/登录 GWork|创建账号|Sign in to GWork|Create an account/.test(modal.innerHTML),
    'register mode must not add a duplicate subtitle text');
  /* 源码级护栏：i18n 键与标题赋值逻辑一并清理，杜绝后续以翻译值复活 */
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/auth_title_(login|register)/.test(code), 'removed i18n keys must not be referenced');
  assert.ok(!/accountAuthTitle/.test(code), 'removed subtitle id must not be referenced');
});

/* 护栏④：账号区块 CSS 必须走主题令牌，不得出现颜色字面量。
   旧版 .account-submit 写死 color:#fff，暗色 accent 是近白 #e4e4e7，
   白字压近白底对比度仅 1.16:1（按钮文字几乎不可见），且违反 theme.css
   色彩治理约定第 1/4 条。 */
test('account CSS uses theme tokens instead of hard-coded colours', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  const start = css.indexOf('/* ===== 账号用户卡片');
  assert.ok(start > 0, 'account section anchor missing');
  const section = css.slice(start);
  /* 只校验本轮重写的登录弹框子区块（品牌区起 → 下一个 ===== 区块止），
     避开早期遗留的头像渐变，也【绝不】扫到本区块之后的既有代码
     （切片不封顶会误伤 .sidebar-drag-handle 等无关规则，制造假红灯）。 */
  const authStart = section.indexOf('/* ===== 登录表单视图');
  assert.ok(authStart > 0, 'auth sub-section anchor missing');
  const authEnd = section.indexOf('/* ===== ', authStart + 10);
  assert.ok(authEnd > authStart, 'auth sub-section must be followed by another section marker');
  const auth = section.slice(authStart, authEnd);
  assert.ok(auth.indexOf('.account-submit') >= 0, 'slice must cover the submit rule');
  assert.ok(auth.indexOf('sidebar-drag-handle') < 0, 'slice must not leak into later sections');
  const submit = auth.match(/\.account-submit\s*\{([^}]*)\}/);
  assert.ok(submit, '.account-submit rule missing');
  assert.ok(/var\(--accent-contrast\)/.test(submit[1]),
    'submit foreground must use --accent-contrast (never hard-coded #fff)');
  assert.ok(/var\(--accent\)/.test(submit[1]), 'submit background must use the accent token');
  /* 声明值里的颜色字面量：裸十六进制 / rgb() / rgba(数字…)。
     「令牌 + 透明度」的 rgba(var(--accent-rgb), .14) 是合规写法，须放行。 */
  const valueLiterals = [];
  const declRx = /:\s*([^;{}]*)/g;
  let d;
  while ((d = declRx.exec(auth)) !== null) {
    const v = d[1];
    const hex = v.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
    valueLiterals.push(...hex);
    const fn = v.match(/rgba?\([^)]*\)/g) || [];
    for (const f of fn) if (!/^rgba\(\s*var\(--/.test(f)) valueLiterals.push(f);
  }
  assert.deepStrictEqual(valueLiterals, [],
    'hard-coded colours in the login modal CSS: ' + valueLiterals.join(', '));
});

/* 护栏⑤：品牌区必须存在（Qoder 式登录弹框的视觉锚点），
   且品牌名与侧栏 logo 同源，产品名不做 i18n。 */
test('login modal carries the brand block', () => {
  const { dom } = run({ ipc: null });
  dom.entry.onclick({ target: dom.entry });
  const pop = dom.byId['accountPopover'];
  pop.onclick({ target: pop.children.filter(c => c.attrs && c.attrs['data-act'] === 'login')[0] });
  const modal = dom.byId['accountModal'];
  assert.ok(modal.innerHTML.indexOf('account-brand-logo') >= 0, 'brand logo missing');
  assert.ok(modal.innerHTML.indexOf('account-brand-name') >= 0, 'brand name missing');
  assert.ok(modal.innerHTML.indexOf('>GWork<') >= 0, 'product name must read GWork (same as the sidebar)');
});

/* P2 结构护栏：弹层与登录弹框【同时】存在于 DOM 时，hint 节点 id 必须互不相同。
   同 id 双节点是 HTML 非法状态：getElementById 只返回先插入者，后渲染容器的
   提示会写进被隐藏的节点 —— 用户视角就是「点了没反应」。
   共存场景取「已登录弹层（profile 带 hint）+ 公开 API showAuth() 打开登录弹框」：
   未登录 menu 视图没有失败路径、本就不带 hint 节点，不构成同 id 风险。 */
test('popover and modal hint ids are unique across both containers', () => {
  const status = { signed_in: true, username: 'u', display_name: 'U' };
  const { dom, sandbox } = run({
    ipc: {
      authStatus() { return Promise.resolve(status); },
      authSelf() { return Promise.resolve({ group: 'default', quota: 1 }); },
      authLogin() { return Promise.resolve(status); },
      authRegister() { return Promise.resolve(status); },
      authLogout() { return Promise.resolve({ signed_in: false }); }
    }
  });
  return Promise.resolve().then(() => {
    dom.entry.onclick({ target: dom.entry });            // 开弹层（profile 视图，带 popHint）
    const pop = dom.byId['accountPopover'];
    assert.ok(pop, 'popover must exist');
    sandbox.window.GourdAccount.showAuth();              // 再开登录弹框（后挂载）
    const modal = dom.byId['accountModal'];
    assert.ok(pop && modal, 'both containers must coexist in DOM for this check');
    const popHint = dom.byId['accountPopHint'];
    const modalHint = dom.byId['accountModalHint'];
    assert.ok(popHint && modalHint, 'each container must carry its own hint node');
    assert.notEqual(popHint, modalHint, 'hint nodes must not collapse into one id');
    assert.equal(popHint.parentNode, pop, 'popover hint inside popover');
    assert.equal(modalHint.parentNode, modal, 'modal hint inside modal');
    /* 源码层面：不得再出现共享的 id="accountHint" */
    const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/id="accountHint"/.test(code), 'shared id="accountHint" must not come back');
  });
});

/* 护栏③：左栏插画的漂浮动画必须在「减少动态效果」下【真的】停住。

   这条护栏的存在本身就是一次事故复盘：2026-11-10 登录页改版时，停动画的
   `.account-art-float { animation: none; }` 被写在了 app.css 靠前的 chl 区块里，
   而动画声明在靠后的账号区块 —— 同特异性、顺序后者胜，于是那行 none 是【死代码】，
   插画照样 5.2s 无限循环。更糟的是当时还把「并入尾块是为迁就 history-loading
   契约」写成了注释，把失效包装成了权衡。

   实测取证方式（不是读代码推断）：把 theme.css 的全局
   `*{animation-duration:.01ms!important}` 兜底摘掉，仅留 app.css，在
   prefers-reduced-motion 下取 computed style —— 修复前 animationName 仍是
   account-art-float / infinite，修复后为 none / 1 次。

   因此这里断言的是【层叠生效性】而非「文本里有没有 none」：判定交给
   test/css-motion.js（与 history-loading.test.js 共用同一实现，避免两处各写
   一份正则、各自失真）。 */
test('floating brand art actually stops under prefers-reduced-motion (not dead CSS)', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');

  /* 取样自检：解析器若静默失配，下面「最后一条声明是 none」会恒真通过，
     护栏就成了摆设。 */
  assert.ok(animationDeclarations(css).length > 0,
    'animation 声明一条都没解析到（解析器失效，护栏形同虚设）');
  assert.ok(reducedMotionBlocks(css).length > 0,
    'app.css 里没有 prefers-reduced-motion 块');

  /* 核心判定：`.account-art-float` 在源码中【最后一条】animation 声明必须是 none。
     若动画声明排在 none 之后，none 就被反超 → 死代码 → 报出具体违规内容。 */
  const offender = findDeadReducedMotion(css, '.account-art-float');
  assert.equal(offender, null, '插画动效未在 reduced-motion 下真正停住：' + offender);

  /* 补一道顺序护栏：停动画的那个 reduced-motion 块，必须排在动画声明之后。
     上一道断言已能抓住反超，这里再显式钉住「顺序」这一根因，便于失败时定位。 */
  const stopBlock = reducedMotionBlocks(css).find(b => /animation:\s*none/.test(b.body) && b.body.includes('.account-art-float'));
  assert.ok(stopBlock, '缺少停掉 .account-art-float 的 reduced-motion 块');
  const animDecl = animationDeclarations(css)
    .filter(d => d.selectors.includes('.account-art-float') && !/animation:\s*none/.test(d.body))
    .pop();
  assert.ok(animDecl, '未找到 .account-art-float 的动画声明（护栏取样失效）');
  assert.ok(stopBlock.at > animDecl.at,
    '停动画的 reduced-motion 块必须排在动画声明【之后】，否则同特异性下会被反超成死代码');
});

/* ===== 2026-11 用户报障：外观分段控件换行后「怪怪的」 =====
   旧行为：窄弹层 + 长文案语言下分段控件被 flex-wrap 换到第二行，但仍带
   margin-left:auto 孤悬右端，左侧一大片空白。现在 app-account.js 测量后打
   data-wrapped="1"，CSS 让它整行铺满、按钮等分。锁死这条链路的两端。 */
test('wrapped theme switch stretches to the full row instead of floating right', () => {
  const css = fs.readFileSync(path.join(ROOT, 'ui/css/app.css'), 'utf8');
  /* 用 indexOf 取规则体：选择器含 [ ] " 等字符，拼进 RegExp 需转义，容易失配。 */
  const rule = (sel) => {
    const at = css.indexOf(sel + ' {');
    assert.ok(at >= 0, sel + ' rule missing');
    return css.slice(at + sel.length + 2, css.indexOf('}', at));
  };
  const wrapped = rule('.account-theme-switch[data-wrapped="1"]');
  assert.ok(/flex:\s*1 1 100%/.test(wrapped), 'wrapped switch must own the whole row');
  assert.ok(/margin-left:\s*0/.test(wrapped), 'wrapped switch must not float to the right edge');
  const base = rule('.account-theme-switch');
  assert.ok(/min-width:\s*0/.test(base), 'switch must be allowed to shrink so wrapping can happen');
  const btn = rule('.account-theme-btn');
  assert.ok(/flex:\s*1 1 0/.test(btn) && /min-width:\s*0/.test(btn), 'buttons must share the row width equally');
  assert.ok(/white-space:\s*nowrap/.test(btn), 'button text must never wrap inside the button');
  /* JS 侧：必须存在测量函数，且在 show()/resize/localeChanged 三处都被调用 */
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(/function syncThemeWrap\(\)/.test(code), 'syncThemeWrap() must exist');
  assert.ok(/data-wrapped/.test(code), 'syncThemeWrap must tag the switch with data-wrapped');
  const showBody = code.slice(code.indexOf('function show()'), code.indexOf('function hide()'));
  assert.ok(/syncThemeWrap\(\)/.test(showBody), 'show() must measure wrap state after positioning');
  const resizeH = code.slice(code.indexOf("window.addEventListener('resize'"));
  assert.ok(/syncThemeWrap\(\)/.test(resizeH.slice(0, resizeH.indexOf('});') + 3)), 'resize must re-measure wrap state');
  const localeH = code.slice(code.indexOf("document.addEventListener('i18n:localeChanged'"));
  assert.ok(/syncThemeWrap\(\)/.test(localeH.slice(0, localeH.indexOf('});') + 3)), 'locale change must re-measure wrap state');
});
