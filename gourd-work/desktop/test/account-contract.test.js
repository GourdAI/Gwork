/* 账号链路接线契约：CI 只跑 test:js（desktop crate 的 Rust 单测在 Linux 上
   因缺 WebKitGTK 被排除），所以跨文件登记必须在这里锁死。
   覆盖：lib.rs handler / build.rs COMMANDS / capabilities / ipc_bridge /
   bootstrap 脚本顺序 / index.html 入口 / 12 份 locale 的 account 键。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ── Rust 注释剥离 ─────────────────────────────────────────────────────────
   【codereview 修复：M1 护栏缺口】变异测试实测：把真实请求路径
   `/api/verification?email=` 改成 `/api/verify?email=`，契约测试依然全绿 ——
   因为该字符串同时出现在模块文档（`//!`）与函数文档（`///`）里，
   `src.includes(...)` 被注释喂饱了，等于没有护栏。
   所有针对 Rust 侧「代码里必须真的写了 X」的断言，一律先剥离注释再匹配。

   状态机覆盖双引号字符串、单引号字符字面量、行注释与块注释四种上下文。
   注意：URL 里的 `//`（如 "https://..."）必须留在字符串态里，不能被当成
   行注释 —— 这正是不能简单用 split('//') 的原因。 */
function stripRustComments(src) {
  let out = '';
  let i = 0;
  let inStr = false;
  let inChar = false;
  let inLine = false;
  let inBlock = false;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (inLine) {
      if (c === '\n') { inLine = false; out += c; }
      i++; continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') { inBlock = false; i += 2; } else { i++; }
      continue;
    }
    if (inStr) {
      out += c;
      if (c === '\\') { if (n !== undefined) { out += n; i += 2; } else { i++; } continue; }
      if (c === '"') inStr = false;
      i++; continue;
    }
    if (inChar) {
      out += c;
      if (c === '\\') { if (n !== undefined) { out += n; i += 2; } else { i++; } continue; }
      if (c === "'") inChar = false;
      i++; continue;
    }
    if (c === '/' && n === '/') { inLine = true; i += 2; continue; }
    if (c === '/' && n === '*') { inBlock = true; i += 2; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    // 生命周期标注（'static / '_）不是字符字面量：只在形如 'x' 时进字符态。
    if (c === "'" && n !== undefined && src[i + 2] === "'") { inChar = true; out += c; i++; continue; }
    out += c; i++;
  }
  return out;
}

/* ── JS 注释剥离 ───────────────────────────────────────────────────────────
   【第二轮 codereview 补】原有护栏一律用 `ui.includes(...)` 直接扫全文，而 app-account.js
   的注释密度极高、且注释里天然会出现被禁字面量（说明「为什么不能这么写」就必须写出
   那个写法）。变异测试实测：把 renderCaptcha 的缺失面板分支改回 `resolve('')`、把 Esc
   分支删掉，两条新护栏都因命中注释里的字面量而【假绿】—— 这正是 M1 护栏缺口（Rust 侧
   已修）在 JS 侧的同一个坑。

   只处理 JS：块注释 + 行注释，且正确跳过字符串/模板/正则字面量里的 // 与 /*。
   不处理 HTML 注释（ui/css 之外不涉及）。 */
function stripJsComments(src) {
  let out = '';
  let i = 0;
  let inLine = false;
  let inBlock = false;
  let quote = null;       // "'" | '"' | '`'
  let inRegex = false;
  let lastSig = '';       // 上一个有效字符，用来判定 / 是除号还是正则起点
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (inLine) {
      if (c === '\n') { inLine = false; out += c; }
      i++; continue;
    }
    if (inBlock) {
      if (c === '*' && n === '/') { inBlock = false; i += 2; } else { i++; }
      continue;
    }
    if (quote !== null) {
      out += c;
      if (c === '\\' && n !== undefined) { out += n; i += 2; continue; }
      if (c === quote) quote = null;
      i++; continue;
    }
    if (inRegex) {
      out += c;
      if (c === '\\' && n !== undefined) { out += n; i += 2; continue; }
      if (c === '/') inRegex = false;
      i++; continue;
    }
    if (c === '/' && n === '/') { inLine = true; i += 2; continue; }
    if (c === '/' && n === '*') { inBlock = true; i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; out += c; lastSig = c; i++; continue; }
    // 正则字面量：前一个有效字符是操作数/收括号时 / 是除号，否则是正则起点。
    if (c === '/' && lastSig !== '' && !/[)\]}\w$]/.test(lastSig)) { inRegex = true; out += c; i++; continue; }
    if (!/\s/.test(c)) lastSig = c;
    out += c;
    i++;
  }
  return out;
}

test('stripJsComments keeps real code, drops comments that quote forbidden literals', () => {
  // 自校验：剥离函数若坏了（过度剥离/剥离不尽），下游断言会假绿或误报。
  const sample = [
    "/* 说明里故意写着 resolve('') 与 hideModal()，绝不能被当成代码 */",
    "var a = resolve('');   // 行尾注释里也可能写 hideModal()",
    "var u = 'https://example.com/x';   // 字符串里的 // 不能当注释",
    "var t = `a // b ${ resolve('') }`;",
    "var re = /\\/api\\/x/.test(u);",
    "var d = 10 / 2;   // 这是除号不是正则",
  ].join('\n');
  const s = stripJsComments(sample);
  // 注释里的字面量必须被剥掉，代码里的必须留下。
  assert.ok(!s.includes("说明里故意写着"), 'block comments must be stripped');
  assert.ok(!s.includes('行尾注释里也可能写'), 'trailing line comments must be stripped');
  assert.ok(s.includes("var a = resolve('');"), 'real code must survive');
  assert.ok(s.includes("'https://example.com/x'"), 'a // inside a string must not start a comment');
  assert.ok(s.includes('10 / 2'), 'a division slash must not be treated as a regex start');
  // 关键：样本里代码与注释各出现一次 resolve('')，剥离后只应剩代码那一次。
  assert.equal((s.match(/resolve\(''\)/g) || []).length, 2,
    'exactly the two code occurrences (plain + template) must remain after stripping');
});

/* 取某个函数/impl 方法体的代码切片（已剥离注释）。找不到时返回 ''。 */
function rustBody(stripped, startMarker, endMarker) {
  const s = stripped.indexOf(startMarker);
  if (s < 0) return '';
  const e = endMarker ? stripped.indexOf(endMarker, s) : -1;
  return stripped.slice(s, e > s ? e : undefined);
}

test('stripRustComments keeps real code and URLs, drops doc comments', () => {
  // 自校验：剥离函数本身若坏了（过度剥离），下游所有断言都会变成假绿。
  // 用一段同时含文档注释、字符串内 URL、行尾注释的样本锁住它的行为。
  const sample = [
    '//! doc line with https://example.com/api/x',
    '/// another doc',
    'let url = format!("{}/api/verification?email={}", base, e); // trailing',
    '/* block',
    '   still block */ let ok = true;',
    "let c = 'a';",
    "let life: &'static str = \"z\";",
  ].join('\n');
  const s = stripRustComments(sample);
  assert.ok(s.includes('let url = format!("{}/api/verification?email={}"'),
    'real code with a URL must survive comment stripping');
  assert.ok(!s.includes('doc line'), 'doc comments must be stripped');
  assert.ok(!s.includes('another doc'), '/// comments must be stripped');
  assert.ok(!s.includes('trailing'), 'trailing line comments must be stripped');
  assert.ok(!s.includes('still block'), 'block comments must be stripped');
  assert.ok(s.includes("let c = 'a';"), 'char literals must survive');
  assert.ok(s.includes("&'static str"), 'lifetime annotations must survive');
});

const COMMANDS = [
  'auth_status', 'auth_login', 'auth_register',
  'auth_send_code', 'auth_config',
  'auth_logout', 'auth_refresh', 'auth_self'
];

test('lib.rs registers every auth command in generate_handler!', () => {
  const src = read('src-tauri/src/lib.rs');
  assert.ok(src.includes('mod auth;'), 'auth module must be declared');
  assert.ok(src.includes('auth::install(&handle);'), 'setup must install AuthState and restore the session');
  const handler = src.slice(src.indexOf('.invoke_handler('), src.indexOf('.build(tauri::generate_context!())'));
  for (const c of COMMANDS) {
    assert.ok(handler.includes('auth::' + c + ','), 'missing handler registration: ' + c);
  }
});

test('build.rs COMMANDS and capabilities/default.json cover every auth command (ACL)', () => {
  const build = read('src-tauri/build.rs');
  for (const c of COMMANDS) {
    assert.ok(build.includes('"' + c + '",'), 'missing build.rs COMMANDS entry: ' + c);
  }
  const caps = JSON.parse(read('src-tauri/capabilities/default.json'));
  const perms = caps.permissions;
  for (const c of COMMANDS) {
    const allow = 'allow-' + c.replace(/_/g, '-');
    assert.ok(perms.includes(allow), 'missing capability: ' + allow);
  }
});

test('ipc_bridge exposes all auth methods through window.__GOURD_IPC__', () => {
  const src = read('src-tauri/src/ipc_bridge.rs');
  const METHODS = ['authStatus', 'authLogin', 'authRegister', 'authSendCode', 'authConfig', 'authLogout', 'authRefresh', 'authSelf'];
  for (const m of METHODS) {
    assert.ok(src.includes(m + ': function'), 'missing bridge method: ' + m);
  }
  // 每个方法必须 invoke 到对应 snake_case command，避免只摆了个空壳。
  for (const c of COMMANDS) {
    assert.ok(src.includes("invoke('" + c + "'"), 'bridge never invokes ' + c);
  }
});

test('app-account.js is loaded by bootstrap and entry exists in index.html', () => {
  const boot = read('ui/js/app-bootstrap.js');
  assert.ok(boot.includes("'/js/app-account.js',"), 'app-account.js must be in APP_SCRIPTS');
  const html = read('ui/index.html');
  assert.ok(html.includes('id="accountEntryBtn"'), 'account entry button missing');
  assert.ok(html.includes('data-i18n="account.entry"'), 'entry i18n key missing');
  /* 【布局纪律】用户卡片取代原设置按钮，成为 sidebar-footer 的【首子项】，
     更新按钮是末子项：底栏 space-between 下首子项恒贴左端、末子项恒贴右端，
     卡片位置不随「有无更新」跳变（与原设置按钮同一纪律）。 */
  const footer = html.slice(html.indexOf('class="sidebar-footer"'));
  assert.ok(footer.indexOf('id="accountEntryBtn"') >= 0,
    'account card must live INSIDE sidebar-footer (it replaced the settings button)');
  assert.ok(footer.indexOf('id="accountEntryBtn"') < footer.indexOf('id="sidebarUpdateBtn"'),
    'account card must be the first footer child, update button the last');
  assert.ok(!html.includes('id="settingsBtn"'),
    'standalone settings button must be removed; settings entry lives in the account popover');
  assert.ok(html.includes('class="account-card"'), 'account card class missing');
  assert.ok(!html.includes('account-entry-btn'), 'old top-header entry must be removed');
});

test('12 locales all carry the same account key set', () => {
  const dir = path.join(ROOT, 'ui', 'locales');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  assert.strictEqual(files.length, 12, 'expected 12 locale files');
  const expected = [
    'close', 'entry', 'sign_in', 'sign_up', 'sign_up_submit', 'sign_out',
    'username', 'email', 'password', 'working', 'signed_in', 'required',
    'password_policy', 'failed',
    // 用户卡片 / 信息弹层（参考设计稿）新增键
    // 11-xx 精简：plan/points/memory/feedback 四键随套餐列与两行菜单移除，
    // 余额单列卡改用 balance 键（值取服务端格式化串 quota_display）。
    'balance', 'unavailable',
    // 副标题（登录 GWork / 创建账号）已移除：与品牌标重复，故无 auth_title_* 键
    // 左栏手写体标语（Qoder 式艺术字，随语言切换）
    'auth_slogan',
    // 注册缺参修复：确认密码 / 邮箱验证必需标签 / 验证码行（admin Register
    // 开启邮箱验证时强制 email + verification_code）
    'password_confirm', 'email_required', 'code', 'code_placeholder',
    'send_code', 'code_retry', 'code_sent', 'code_required',
    'email_first', 'password_mismatch',
    // 人机校验（拼图滑块，后台 captcha_provider=slider）：面板标题/换一张/取消/
    // 验证失败；unavailable 为 IPC 桥缺方法时的兜底提示。
    'captcha_title', 'captcha_refresh', 'captcha_cancel', 'captcha_failed',
    // 订阅套餐弹层（app-subscription.js）：查看在售套餐、余额支付、在线收银台。
    'subscription', 'sub_current', 'sub_none', 'sub_refresh', 'sub_empty',
    'sub_validity', 'sub_unit_year', 'sub_unit_month', 'sub_unit_day',
    'sub_unit_hour', 'sub_unit_custom', 'sub_reset_never', 'sub_reset_daily',
    'sub_reset_weekly', 'sub_reset_monthly', 'sub_reset_custom', 'sub_limit',
    'sub_pay_balance', 'sub_insufficient', 'sub_pay', 'sub_online_note',
    'sub_load_failed', 'sub_paid', 'sub_pay_failed', 'sub_opened',
    'sub_active', 'sub_expired', 'sub_quota', 'sub_quota_unlimited',
    // 服务端鉴权错误码 → 文案（app-account.js AUTH_ERROR_KEYS）。这些键经变量
    // 传给 t()，静态扫不到调用点，必须在此显式登记：否则「12 份语言包同时缺该
    // 键」不会被抓到，登录失败就会退回显示裸键名——正是本轮要消灭的现象。
    'err_session_limit', 'err_issuance_limit', 'err_session_mismatch',
    'err_refresh_race', 'err_token_expired', 'err_session_revoked',
    'err_unauthorized', 'err_internal'
  ].sort();
  for (const f of files) {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    assert.ok(obj.account, f + ' missing account section');
    assert.deepStrictEqual(Object.keys(obj.account).sort(), expected, f + ' account key set mismatch');
    for (const k of expected) {
      assert.strictEqual(typeof obj.account[k], 'string', f + ':' + k + ' must be a string');
      assert.ok(obj.account[k].length > 0, f + ':' + k + ' must not be empty');
    }
  }
});

test('every t(\'account.*\') literal key in app-account.js exists in all locales', () => {
  const src = read('ui/js/app-account.js');
  const keys = new Set();
  const rx = /\bt\(\s*'([^']+)'/g;
  let m;
  while ((m = rx.exec(src)) !== null) keys.add(m[1]);
  const dir = path.join(ROOT, 'ui', 'locales');
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    const obj = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    for (const k of keys) {
      if (k.indexOf('account.') !== 0) continue;
      const leaf = k.slice('account.'.length);
      assert.ok(obj.account && typeof obj.account[leaf] === 'string',
        f + ' missing key used by app-account.js: ' + k);
    }
  }
});

test('Rust auth module keeps the long-lived session contract', () => {
  const src = read('src-tauri/src/auth.rs');
  // 唯一官方站点：host 只由 core/official.rs 的编译期常量提供，桌面壳不自己
  // 维护 host 字面量；2026-12 起国内站 gourd-ai.cn 下线，双站竞速探测已移除。
  assert.ok(src.includes('pub const AUTH_BASE_URL: &str = gourd_work_core::official::OFFICIAL_HOST;'),
    'auth host must come from the core official constant');
  assert.ok(!src.includes('select_best_host'),
    'the dual-site startup race must be gone');
  assert.ok(!src.includes('https://www.gourd-ai.cn'),
    'the retired CN site must not be reachable from the desktop shell');
  assert.ok(src.includes('pub async fn ensure_host(&self) -> String'),
    'all network entry points must await the idempotent host gate');
  // 健康检查失败时**不得**缓存结果：桌面往往比网络就绪更快启动，一次
  // 「站点连不上」若被 get_or_init 钉住，整个进程生命周期都不再探测。
  assert.ok(src.includes('get_or_try_init'),
    'failed host probe must stay uncached so it re-runs on the next call');
  assert.ok(src.includes('.ok_or("official host unreachable; will retry on next call")'),
    'host probe failure must not be cached by the idempotent gate');
  // 账号 /api/... 与模型 /v1/... 必须共用同一个运行时 host（仅后缀不同）。
  assert.ok(src.includes('format!("{}/api/') && src.includes('format!("{}/v1/models"'),
    'account and model API must share the locked host');
  // refresh/logout 必须带 Origin，否则 SESSION_COOKIE_SECURE=true 时
  // SessionCookieOriginGuard 会 403。
  assert.ok(src.includes('.header("Origin", request_origin(&self.host()))'));
  // 轮换后的 refresh cookie 必须回写 keyring，否则重启会触发服务端 replay 撤销。
  assert.ok(src.includes('keyring_store(&session).await;'));
  // 启动时从 keyring 恢复并刷新一次（进程重启也算「使用」）。
  assert.ok(src.includes('pub async fn restore(&self) -> AuthStatus'));
  assert.ok(src.includes('if let Some(s) = keyring_load().await'));
  // 保活任务按 access token 到期时间提前刷新。
  assert.ok(src.includes('REFRESH_LEAD_SECS'));
  assert.ok(src.includes('pub fn start_keeper(&self)'));
  // 显式退出才撤销并清凭据。
  assert.ok(src.includes('pub async fn logout(&self)'));
  assert.ok(src.includes('keyring_clear().await;'));

  // Code review 回归：并发 refresh 必须串行化，否则两个请求都带旧 secret，
  // 错开服务端 30s grace window 会被判 replay 并撤销整个会话（掉线）。
  assert.ok(src.includes('session_lock: tokio::sync::Mutex<()>'));
  assert.ok(src.includes('let _guard = self.session_lock.lock().await;'));
  // refresh 失败后必须退避，否则 access_expires_at 仍过期 → 每秒打一次
  // refresh，撞上服务端 CriticalRateLimit。
  assert.ok(src.includes('tokio::time::sleep(RETRY_INTERVAL).await;'));
  // 只有服务端精确 code 才算「会话已死」，绝不能用宽泛的 "invalid" 子串
  // 判断（网络/TLS 抖动时会误清用户凭据）。
  assert.ok(src.includes('AUTH_SESSION_REVOKED'));
  assert.ok(src.includes('AUTH_ORIGIN_FORBIDDEN'));
  // 会话错误码要透传给客户端，否则无法区分撤销与限流。
  assert.ok(src.includes('.get("code")'));
});

/* 【2026-11 登录/注册全坏修复】此前 login() 在 resp.text() 之前就要求
   Set-Cookie，静态站 404 HTML、密码错误（HTTP 200 + success:false）、限流、
   2FA challenge 全被伪装成「后台未返回登录会话（Set-Cookie 缺失）」。
   CI 只跑 test:js，这里锁死判定顺序与注册 fail-closed，Rust 单测另见
   auth.rs 的 parse_login_response / parse_register_response 用例。 */
test('login/register must parse the response before requiring a session cookie', () => {
  const src = stripRustComments(read('src-tauri/src/auth.rs'));
  // 注意：传入的是**已剥离注释**的源码，结束标记只能用代码，不能用 /// 文档注释。
  const login = rustBody(src, 'pub async fn login(', '\n    pub async fn register(');
  /* 【rustfmt 折行兼容】`resp.text().await...` 会被 rustfmt 折成多行
     （`resp\n.text()\n.await`），字面量 indexOf 直接找不到（-1）而误报失败。
     三个位置改用容忍空白/换行的正则定位 —— 相对顺序的断言一字未改，
     护栏强度不变，只是不再被纯格式化误伤。 */
  const posOf = (re) => { const m = re.exec(login); return m ? m.index : -1; };
  const iText = posOf(/resp\s*\.\s*text\s*\(\s*\)/);
  const iParse = posOf(/parse_login_response\s*\(/);
  const iCookie = posOf(/let\s+refresh\s*=\s*refresh/);
  assert.ok(iText > 0 && iParse > iText,
    'login() must read and parse the response body before judging it');
  assert.ok(iCookie > iParse,
    'the Set-Cookie presence check must come after parse_login_response');
  assert.ok(!login.includes('parse_api_response'),
    'login() must use parse_login_response, not the generic parser that hides 2FA challenges');
  assert.ok(src.includes('fn parse_login_response('),
    'login response parser must be an explicit, unit-testable pure function');
  assert.ok(src.includes('fn parse_register_response('),
    'register response parser must be an explicit, unit-testable pure function');
  const reg = rustBody(src, 'fn parse_register_response(', '\n#[derive');
  assert.ok(reg.includes('!= Some(true)'),
    'register success must require an explicit success:true, never fail-open on a missing field');
  const regCall = rustBody(src, 'pub async fn register(', '\n    pub async fn refresh(');
  assert.ok(regCall.includes('parse_register_response(status, &body)?'),
    'register() must use the fail-closed response parser');
  // UI：能力探测失败不得把邮箱+验证码降级成可选。
  const ui = read('ui/js/app-account.js');
  assert.ok(/var emailRequired = true;/.test(ui),
    'registration form must default to email+code required');
  assert.ok(ui.includes('c.email_verification === false'),
    'only an explicit email_verification:false may relax the email requirement');
});

/* 【codereview 修复 A/B】CI 只跑 test:js（Rust lib test 在 Windows GNU 工具链
   上 DLL 入口点异常、Linux 缺 WebKitGTK），所以这两处 fail-open 必须有 JS
   侧语义护栏，否则 Rust 单测再全也不会在 CI 上挡住回归：
   A) /api/status 探测用 #[serde(default)] + 只看 HTTP 200，会把异常 JSON
      静默解析成 email_verification:false —— 正好触发上面的「显式 false 才
      放开」，把前端刚收紧的必填又降级掉；
   B) 通用 parse_api_response / send_verification_code 用 == Some(false)
      判失败，缺 success 字段的 200 响应会被当成成功。 */
test('all success judgments require an explicit success:true (no fail-open)', () => {
  const src = stripRustComments(read('src-tauri/src/auth.rs'));
  // 结束标记一律用剥离注释后仍存在的代码锚点；用 /// 文档注释会 indexOf=-1，
  // rustBody 会一路切到文件末尾，断言就变成「全文件包含」的假绿。
  // 通用解析器：登录 / refresh / self 三条链路共用，必须与注册同口径。
  const generic = rustBody(src, 'fn parse_api_response<T:', '\nfn parse_login_response(');
  assert.ok(generic.includes('!= Some(true)'),
    'parse_api_response must require explicit success:true');
  assert.ok(!generic.includes('== Some(false)'),
    '== Some(false) would accept a 200 response with no success field');
  const loginParser = rustBody(src, 'fn parse_login_response(', '\nfn parse_register_response(');
  assert.ok(loginParser.includes('== Some(true)'),
    'parse_login_response business_ok must also require explicit success:true');
  // 能力探测：必须是可单测的纯函数，且显式校验 success + bool 字段。
  assert.ok(src.includes('fn parse_status_config('),
    '/api/status parsing must be an explicit pure function, not a silent serde default');
  const probe = rustBody(src, 'fn parse_status_config(', '\n#[derive(Debug, Clone, Default, Deserialize, PartialEq)]');
  assert.ok(probe.includes('!= Some(true)'), 'status probe must require success:true');
  assert.ok(probe.includes('data.get("email_verification")?.as_bool()?'),
    'email_verification must be an explicit bool; a missing field must fail the probe');
  assert.ok(!src.includes('struct StatusWire'),
    'StatusWire with #[serde(default)] would silently turn a missing flag into false');
  const cfg = rustBody(src, 'pub async fn auth_config(', '\n    pub async fn login_encryption(');
  assert.ok(cfg.includes('parse_status_config(status, &body)?'),
    'auth_config() must use the fail-closed status parser');
  // 验证码发送：缺 success 不得报“已发送”。
  const send = rustBody(src, 'pub async fn send_verification_code(', '\nfn urlenc(');
  assert.ok(send.includes('!= Some(true)'),
    'send_verification_code must require explicit success:true');
  assert.ok(!send.includes('== Some(false)'),
    'a 200 JSON without success must not be reported as a sent code');
});

test('register/login payloads match the admin parameter contract', () => {
  const raw = read('src-tauri/src/auth.rs');
  /* 全部走剥离注释后的代码，注释里写多少遍端点都不算数（见 stripRustComments）。 */
  const src = stripRustComments(raw);
  // 注册：后台开启邮箱验证时 email + verification_code 均为必填
  // （admin controller/user.go::Register 解码 model.User 的 verification_code）。
  assert.ok(src.includes('payload["verification_code"]'),
    'register must send verification_code when provided');
  assert.ok(src.includes('pub async fn send_verification_code'),
    'auth.rs must expose the verification-code sender (GET /api/verification)');
  assert.ok(src.includes('"{}/api/verification?email={}"'),
    'verification code endpoint path must match admin router (code, not comment)');
  // 登录：后台开启密码加密传输时只接受 password_encrypted + encryption_key_id。
  assert.ok(src.includes('"password_encrypted": encrypted'), 'login must send the encrypted payload field');
  assert.ok(src.includes('"encryption_key_id": key.kid'), 'login must carry the encryption key id');
  assert.ok(src.includes('"{}/api/user/login/encryption-key"'),
    'encryption key endpoint path must appear in code, not just comments');
  // v2 信封的标签与 AAD 必须与 admin password_crypto.go 逐字一致。
  assert.ok(src.includes('Oaep::new_with_label::<sha2::Sha256, _>("password-v2")'),
    'RSA-OAEP must hash label AND MGF1 with SHA-256 (matches Go rsa.DecryptOAEP(sha256.New(),...))');
  assert.ok(src.includes('format!("password-v2:{}", kid)'),
    'AES-GCM AAD must bind the key id');
  // UI：注册表单必须有验证码行与确认密码字段，且发送按钮带 data-act。
  const ui = read('ui/js/app-account.js');
  assert.ok(ui.includes('accountCode'), 'register form must render the code input');
  assert.ok(ui.includes('accountPassword2'), 'register form must render the confirm-password input');
  assert.ok(ui.includes("data-act=\"send-code\""), 'send-code button must carry the delegate action');
  // 人机校验：登录/注册/发码都必须先经滑块拿 ticket 再提交（后台 captcha_provider=slider）。
  // 【2026-12 用途绑定】runCaptcha 必须带 purpose：票据在后台签发时写入用途、
  // 消费时精确比对。无参调用等于退回「通用票」，正是被堵掉的跨接口挪用漏洞。
  assert.ok(ui.includes("runCaptcha('email')"),
    'send-code must go through the slider captcha gate with the email purpose');
  assert.ok(ui.includes("runCaptcha(authMode === 'register' ? 'register' : 'login')"),
    'submit must go through the slider captcha gate with the purpose matching the mode');
  assert.ok(!/runCaptcha\(\)/.test(ui),
    'runCaptcha must never be called without a purpose (unrestricted tickets are rejected by the backend)');
  assert.ok(ui.includes('round.purpose, st.trailT, st.trailX'),
    'captcha verify must submit the purpose and the drag trail');
  assert.ok(ui.includes('i.authRegister(username, password, email, code, ticket)'),
    'submit must pass email + verification code + captcha ticket through the bridge');
  assert.ok(ui.includes('i.authLogin(username, password, ticket)'),
    'login must pass the captcha ticket through the bridge');
  assert.ok(ui.includes('i.authSendCode(email, ticket)'),
    'send-code must pass the captcha ticket through the bridge');
  assert.ok(src.includes('&captcha_ticket={}'), 'verification code GET must carry captcha_ticket as query');
  assert.ok(src.includes('fn with_captcha_ticket('), 'login/register must append captcha_ticket as query');
  // UI 不得静默吞掉取消：runCaptcha 返回 null 时必须回到空闲态而不是继续提交
  assert.ok(ui.includes('if (ticket === null)'), 'cancelled slider must abort the submission');
});

/* 【滑块居中护栏】用户报障「开启滑块验证码后，滑块没在空白处居中，下面两个按钮也是」。
   根因：renderCaptcha 写内联 `display = 'block'`，内联样式压过 .account-captcha
   的 `display:flex`，flex-direction/align-items/justify-content 全失效，标题、
   拼图、两个按钮一起塌成「左对齐 + 顶部堆叠」的普通流。
   护栏锁两条不变量：
   1) 显示面板只能写 'flex'（或清空内联），绝不允许 'block'；
   2) CSS 侧 .account-captcha 必须同时具备 display:flex + column + 居中对齐。 */
test('slider captcha panel must stay a centered flex column', () => {
  const ui = read('ui/js/app-account.js');
  const css = read('ui/css/app.css');

  // 显示面板的那一次赋值必须落在 renderCaptcha 里，且值不能是 block。
  const render = ui.slice(ui.indexOf('function renderCaptcha('), ui.indexOf('function positionTile('));
  assert.ok(render.length > 0, 'renderCaptcha must exist');
  const shown = /panel\.style\.display\s*=\s*'([^']*)'/.exec(render);
  assert.ok(shown, 'renderCaptcha must explicitly set the panel display');
  assert.notEqual(shown[1], 'block',
    "showing the captcha panel must not write display:'block' — it overrides display:flex and breaks centering");
  assert.equal(shown[1], 'flex', "the captcha panel must be shown with display:'flex'");

  // 关闭仍然必须写 none（否则面板永远盖在表单上）。
  const close = ui.slice(ui.indexOf('function closeCaptcha('), ui.indexOf('function closeCaptcha(') + 400);
  assert.ok(/panel\.style\.display\s*=\s*'none'/.test(close), 'closeCaptcha must hide the panel with display:none');

  // CSS 侧必须真的提供居中所需的全部声明。
  const rule = /\.account-captcha\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, '.account-captcha rule must exist');
  const decl = rule[1];
  for (const need of ['display: flex', 'flex-direction: column', 'align-items: center', 'justify-content: center']) {
    assert.ok(decl.includes(need), '.account-captcha must keep `' + need + '` for centering, missing in: ' + decl.trim());
  }
});

/* 【P0 护栏】滑块面板渲染出的每一个 data-act 都必须在 onAction 里有分支。
   缺陷形状：renderCaptcha 渲染了 data-act="captcha-refresh" / "captcha-cancel"，
   但 onAction 的分发表里没有任何 captcha 分支 —— 点击后 delegate → onAction 走完
   所有 if 都不命中、静默返回，两个按钮都是死的。后果不只是「点了没反应」：
   注册页点「发送验证码」会置 codeSending=true，滑块弹出后用户既取消不掉也换不了图
   （onCaptchaRefresh 零调用点），发送按钮永久禁用，只能按 Esc 关掉整个弹框、
   已填的注册表单全部丢失 —— 注册流程没有无损退出路径。
   782 个测试全绿却完全没抓到，正是因为旧护栏只锁 display 值、不覆盖「按钮可达」。
   本护栏做【双向】检查：renderCaptcha 里出现的每个 data-act，onAction 必须有分支；
   同时 onCaptchaRefresh / onCaptchaCancel 必须真的被 onAction 调用到（否则仍是死代码）。 */
test('every data-act rendered by the captcha panel is wired in onAction', () => {
  const ui = read('ui/js/app-account.js');

  const render = ui.slice(ui.indexOf('function renderCaptcha('), ui.indexOf('function positionTile('));
  assert.ok(render.length > 0, 'renderCaptcha must exist');

  const action = ui.slice(ui.indexOf('function onAction('), ui.indexOf('function onAction(') + 2500);
  assert.ok(action.length > 0, 'onAction must exist');

  const rendered = new Set();
  const rx = /data-act="([^"]+)"/g;
  let m;
  while ((m = rx.exec(render)) !== null) rendered.add(m[1]);
  assert.ok(rendered.size > 0, 'renderCaptcha must render at least one data-act button');

  for (const act of rendered) {
    assert.ok(action.includes("act === '" + act + "'"),
      'onAction has no branch for captcha button data-act="' + act + '" — the button is dead, ' +
      'clicking it silently does nothing and can deadlock the register flow (codeSending never resets)');
  }

  // 光有分支不够：分支必须真的转发到实现，否则仍是死代码。
  assert.ok(action.includes('onCaptchaRefresh()'),
    'onAction must call onCaptchaRefresh() — 「换一张」此前零调用点，功能从未实现');
  assert.ok(action.includes('onCaptchaCancel()'),
    'onAction must call onCaptchaCancel() — 这是注册流程唯一的无损退出通路');
});

/* 【P0 护栏】滑块面板必须盖不住关闭按钮。
   .account-auth 是 position:relative 但 z-index:auto（不创建层叠上下文），关闭按钮与
   .account-captcha（inset:0 铺满 main 的绝对定位块）因此处在同一层叠上下文里；
   关闭按钮 z-index 低于面板时，滑块弹出期间用户点不到右上角 X。 */
test('the account close button must stack above the captcha panel', () => {
  const css = read('ui/css/app.css');
  const zOf = (selector) => {
    const m = new RegExp('\\' + selector + '\\s*\\{([^}]*)\\}').exec(css);
    assert.ok(m, selector + ' rule must exist');
    const z = /z-index:\s*(-?\d+)/.exec(m[1]);
    assert.ok(z, selector + ' must declare an explicit z-index');
    return Number(z[1]);
  };
  const close = zOf('.account-close');
  const panel = zOf('.account-captcha');
  assert.ok(close > panel,
    '.account-close z-index (' + close + ') must be greater than .account-captcha (' + panel +
    ') — otherwise the panel covers the X and the user is trapped while the slider is up');
  // 面板必须确实是覆盖在表单之上的绝对定位块（否则上面这条比较失去意义）。
  assert.ok(/position:\s*absolute/.test(/.account-captcha\s*\{([^}]*)\}/.exec(css)[1]),
    '.account-captcha must stay position:absolute so the z-index comparison is meaningful');
});

/* 【P1 护栏】滑块失败提示必须画在面板内部。
   .account-captcha 是 inset:0 + z-index:3 盖住整个 .account-auth-main，而 modal 的
   .account-hint 节点在 DOM 里位于面板之后 —— 写进 modal hint 的失败提示会被面板
   自己盖住，用户完全看不到「验证失败」，只能看到图片悄悄换了一张。 */
test('captcha failure hint must be written inside the panel, not the covered modal hint', () => {
  const ui = read('ui/js/app-account.js');
  const finish = ui.slice(ui.indexOf('function finishCaptcha('), ui.indexOf('function closeCaptcha('));
  assert.ok(finish.length > 0, 'finishCaptcha must exist');
  // 失败分支必须走面板内提示，且不得再写被遮住的 modal hint。
  assert.ok(finish.includes('setCaptchaHint('),
    'verify failure must surface through the in-panel hint (setCaptchaHint), not the covered modal hint');
  assert.ok(!/setHint\(\s*'modal'/.test(finish),
    "finishCaptcha must not write setHint('modal', ...) — .account-captcha covers that node, the user never sees it");
  // 面板内部必须真的存在那个 hint 节点，且 CSS 有对应样式。
  assert.ok(ui.includes('id="accountCaptchaHint"'), 'the panel must render its own hint node');
  assert.ok(read('ui/css/app.css').includes('.account-captcha-hint'),
    '.account-captcha-hint must be styled');
});

/* 【P1 护栏·第二轮 codereview 补】异步回调必须先校验「这一轮还活着」再动面板/resolve。
   缺陷形状：finishCaptcha 的失败分支【无条件】loadCaptcha(i, resolve)。用户在 verify
   在途期间点「取消」→ onCaptchaCancel 置空 pending、closeCaptcha、resolve(null)，调用方
   复位 busy/codeSending；随后在途 verify 失败 → 面板重新弹出，而 resolve 落在一个早已
   settle 的 Promise 上被静默丢弃 —— 用户看到「拖对了却毫无反应，登录永远不推进」。
   护栏锁：challenge/verify 两个回调与提交前都必须比对 captchaPending === round。 */
test('captcha async callbacks must verify the round is still current', () => {
  const ui = read('ui/js/app-account.js');

  // loadCaptcha 必须开一个带轮次令牌的 round，并在两个回调入口都做比对。
  const load = ui.slice(ui.indexOf('function loadCaptcha('), ui.indexOf('function renderCaptcha('));
  assert.ok(load.length > 0, 'loadCaptcha must exist');
  assert.ok(/var round = \{[^}]*verifying/.test(load),
    'loadCaptcha must mint a round token carrying a verifying flag');
  const guards = (load.match(/if \(captchaPending !== round\) return;/g) || []).length;
  assert.ok(guards >= 2,
    'both the challenge success and failure callbacks must bail when captchaPending !== round (saw ' + guards + ')');

  // finishCaptcha 的提交前与两个回调分支都必须守卫，且失败分支不得再无条件重取。
  const finish = ui.slice(ui.indexOf('function finishCaptcha('), ui.indexOf('function closeCaptcha('));
  assert.ok(finish.length > 0, 'finishCaptcha must exist');
  const finishGuards = (finish.match(/if \(captchaPending !== round\) return;/g) || []).length;
  assert.ok(finishGuards >= 3,
    'finishCaptcha must guard before submitting and in both verify callbacks (saw ' + finishGuards + ')');
  assert.ok(finish.includes('round.resolve(ticket'),
    'the success branch must resolve through the round token, never a captured resolve');

  // 校验在途时「换一张」必须被拒（并发挑战会互相覆盖 pending）；「取消」必须始终可用。
  const refresh = ui.slice(ui.indexOf('function onCaptchaRefresh('), ui.indexOf('function onCaptchaCancel('));
  assert.ok(/if \(p\.verifying\) return;/.test(refresh),
    'onCaptchaRefresh must refuse while a verify is in flight — two concurrent challenges clobber captchaPending');
  const busy = ui.slice(ui.indexOf('function setCaptchaBusy('), ui.indexOf('function loadCaptcha('));
  assert.ok(busy.includes('accountCaptchaRefresh'),
    'setCaptchaBusy must only disable 「换一张」 — disabling 「取消」 would trap the user during a verify round-trip');
  assert.ok(!/querySelectorAll\('\.account-captcha-btn'\)/.test(busy),
    'setCaptchaBusy must not disable every panel button: 「取消」 is the register flow\'s only lossless exit');
});

/* 【P2 护栏】面板缺失时绝不能 resolve('')。空 ticket 在调用方语义是「本轮不需要滑块」，
   会带着它去打后端；同时必须清掉 pending，否则下一轮失败回调会拿已 settle 的 round 继续跑。 */
test('a missing captcha panel must abort, never resolve an empty ticket', () => {
  // 必须剥注释：renderCaptcha 的说明注释里就写着 resolve('')，直接扫全文会假绿。
  const ui = stripJsComments(read('ui/js/app-account.js'));
  const render = ui.slice(ui.indexOf('function renderCaptcha('), ui.indexOf('function positionTile('));
  assert.ok(render.length > 0, 'renderCaptcha must exist');
  const missing = /if \(!panel\) \{([\s\S]*?)\n        \}/.exec(render);
  assert.ok(missing, 'renderCaptcha must handle a missing panel node');
  assert.ok(missing[1].includes('round.resolve(null)'),
    'a missing panel must resolve(null) to abort — resolve(\'\') means "no captcha needed" and would hit the backend with an empty ticket');
  assert.ok(!/resolve\(''\)/.test(missing[1]),
    'renderCaptcha must never resolve an empty ticket on the missing-panel path');
  assert.ok(missing[1].includes('captchaPending = null'),
    'the missing-panel path must clear captchaPending, or a later failure callback runs on an already-settled round');
});

/* 【2026-12-31 codereview 护栏·轨迹必须以「提交位移」收尾 + 提交前本地预检】
   缺陷形状（与移动端同源）：旧 sampleTrail 每个 pointermove 都采、且「点数到上限 /
   同一毫秒」就 return，于是 finishCaptcha 的收尾采样被静默丢弃 —— 真人来回微调
   1.5~2 秒就采满上限，之后 offset 继续变而轨迹永远停在最后一个点。后台行为校验要求
   「轨迹终点 == 提交坐标」（容差 3px），于是判 `trail ends at Xpx but submitted offset
   is Ypx`，用户看到「明明拖对齐了却一直验证失败」，换图也救不回来（每轮都复现）。
   另：行为校验失败的每次提交都计入惩罚窗口（8 次/20 分钟）与提交限流（15 次/20 分钟），
   「点数 < 5」「耗时 < 200ms」是客户端能自己判定的确定性失败，照发只会把用户锁 20 分钟。

   【锁的是语义，不是字面量】
     ① 途中采样按时间分桶（CAPTCHA_MIN_SAMPLE_GAP_MS），点数只与拖动时长成正比；
     ② 收尾采样 final=true 不受分桶/上限限制，末点必须对齐提交位移；
     ③ 收尾后必须 finalizeTrail：跨度 > 后台 MaxTrailStepPX(60) 时向前插值补点，
        插值补不出严格递增时间戳时回删 —— 只「覆盖末点」会一步跨出上限（行为级仿真
        实测仍报 `step of 100px`）；
     ④ 低于后台硬下限的拖动本地拦下，不提交、不消耗挑战。 */
test('the closing trail sample must land on the submitted coordinate, and sub-floor drags must not be submitted', () => {
  const ui = stripJsComments(read('ui/js/app-account.js'));
  const render = ui.slice(ui.indexOf('function renderCaptcha('), ui.indexOf('function positionTile('));
  const sample = /state\.sampleTrail = function \(final\) \{([\s\S]*?)\n        \};/.exec(render);
  assert.ok(sample, 'sampleTrail must accept a `final` flag');
  assert.ok(/if \(!final\) \{[\s\S]{0,200}now - last < CAPTCHA_MIN_SAMPLE_GAP_MS[\s\S]{0,160}return;/.test(sample[1]),
    'in-flight samples must be time-bucketed — per-event sampling fills the cap in ~2s and freezes the trail short of the final offset');
  assert.ok(/var at = now > last \? now : last \+ 1;/.test(sample[1])
    && /state\.trailT\[state\.trailT\.length - 1\] = at;[\s\S]{0,120}state\.trailX\[state\.trailX\.length - 1\] = x;/.test(sample[1]),
    'the closing sample must land on the submitted offset: overwrite the last point (or append when only the start point exists) with a strictly increasing timestamp');
  const fin = /state\.finalizeTrail = function \(submittedX\) \{([\s\S]*?)\n        \};/.exec(render);
  assert.ok(fin, 'finalizeTrail must exist — overwriting the last point alone can leave a >60px hop the backend rejects');
  assert.ok(/gap > CAPTCHA_MAX_TRAIL_STEP_PX/.test(fin[1]) && /splice\.apply\(state\.trailT/.test(fin[1]),
    'finalizeTrail must interpolate points between any pair whose hop exceeds MaxTrailStepPX');
  assert.ok(/while \(state\.trailT\.length > CAPTCHA_MIN_TRAIL_POINTS[\s\S]{0,260}CAPTCHA_MAX_TRAIL_STEP_PX/.test(fin[1]),
    'when interpolation cannot fit strictly increasing timestamps, finalizeTrail must walk back deleting points until the hop is legal (never below the backend minimum point count)');
  assert.ok(/var CAPTCHA_MIN_SAMPLE_GAP_MS = 20;/.test(ui) && /var CAPTCHA_MAX_TRAIL_STEP_PX = 60;/.test(ui),
    'the trail constants must mirror the backend (MaxTrailStepPX=60) and use a 20ms in-flight bucket');

  const finish = ui.slice(ui.indexOf('function finishCaptcha('), ui.indexOf('function closeCaptcha('));
  assert.ok(/st\.sampleTrail\(true\)/.test(finish),
    'finishCaptcha must take the closing sample with final=true — a plain sampleTrail() is dropped by the time bucket');
  assert.ok(/st\.sampleTrail\(true\)[\s\S]{0,200}st\.finalizeTrail\(/.test(finish),
    'finishCaptcha must finalize the trail right after the closing sample and before submitting');
  assert.ok(/var CAPTCHA_MIN_TRAIL_POINTS = 5;/.test(ui) && /var CAPTCHA_MIN_TRAIL_MS = 200;/.test(ui),
    'the local pre-check thresholds must mirror the backend (MinTrailPoints=5 / MinTrailDurationMS=200)');
  assert.ok(/st\.trailT\.length < CAPTCHA_MIN_TRAIL_POINTS[\s\S]{0,220}CAPTCHA_MIN_TRAIL_MS/.test(finish),
    'a trail below the backend hard floor must be refused locally');
  assert.ok(/CAPTCHA_MIN_TRAIL_MS\) \{[\s\S]{0,320}return;/.test(finish),
    'the local refusal must return before submitting (it must not burn the failure-penalty quota or the challenge)');
  assert.ok(finish.indexOf('CAPTCHA_MIN_TRAIL_POINTS') < finish.indexOf('authCaptchaVerify'),
    'the pre-check must run before authCaptchaVerify, otherwise the quota is already spent');
});

/* 【P2 护栏】轨道是 width:100% + max-width:300px，窗口缩放会改它的实际宽度。
   旧实现只在渲染那一刻量一次 scale → 提交时按旧比值换算（与移动端已修的 stale scale
   同源缺陷）。必须重测，且换图重渲染时摘掉上一轮的回调（否则每换一张图泄漏一个握着
   DOM 的闭包）。
   【实现约束】面板必须复用文件末尾那个既有的全局 resize 监听（弹层定位 +
   syncThemeWrap），自己【不得】addEventListener：account-entry-behavior 的护栏用
   indexOf("window.addEventListener('resize'") 取「第一个」resize 监听来校验
   syncThemeWrap，在这里新增一个会把它的取样截到本面板的监听上而误报。 */
test('the captcha scale must be re-measured on resize and its hook cleaned up', () => {
  const ui = stripJsComments(read('ui/js/app-account.js'));
  const render = ui.slice(ui.indexOf('function renderCaptcha('), ui.indexOf('function positionTile('));
  assert.ok(render.length > 0, 'renderCaptcha must exist');
  assert.ok(/state\.onResize = function/.test(render) && /captchaResizeHooks\.push\(state\.onResize\)/.test(render),
    'the panel must register a resize hook that re-measures the track, otherwise a stale scale skews the submitted coordinates');
  assert.ok(!/addEventListener\('resize'/.test(render),
    'renderCaptcha must NOT register its own resize listener — it would shadow the first-listener sampling that account-entry-behavior uses to verify syncThemeWrap');
  assert.ok(/captchaResizeHooks\.splice\(captchaResizeHooks\.indexOf\(panel\.__onResize\), 1\)/.test(render),
    'a re-render must detach the previous round\'s hook (each one holds a closure over the old challenge + DOM)');
  const close = ui.slice(ui.indexOf('function closeCaptcha('), ui.indexOf('function closeCaptcha(') + 900);
  assert.ok(/captchaResizeHooks\.splice\(at, 1\)/.test(close) && /panel\.__onResize = null/.test(close),
    'closeCaptcha must detach the resize hook too, or it leaks past the panel lifetime');
  // 既有全局监听必须真的遍历调用登记表，否则上面这些登记全是死代码。
  const globalResize = ui.slice(ui.indexOf("window.addEventListener('resize'"));
  assert.ok(/captchaResizeHooks\[r\]\(\)/.test(globalResize.slice(0, 900)),
    'the existing global resize listener must drain captchaResizeHooks, otherwise the registered hooks never run');
  // 弹层自身的定位/换行重测不能被这次改动挤掉。
  assert.ok(/syncThemeWrap\(\)/.test(globalResize.slice(0, 900)),
    'the global resize listener must still re-measure the popover wrap state');
});

/* 【P2 护栏】滑块面板是模态层，Esc 必须【只取消滑块】。
   旧实现直接 hideModal()，用户已填的用户名/密码/邮箱/验证码全部丢失 —— 面板上明明有
   「取消」按钮，Esc 却比它更暴力。 */
test('Escape must cancel only the captcha while it is up', () => {
  // 必须剥注释：Esc 分支的说明注释里就写着 hideModal()，直接扫全文会假绿。
  const ui = stripJsComments(read('ui/js/app-account.js'));
  const keydown = /document\.addEventListener\('keydown', function \(e\) \{([\s\S]*?)\n        \}\);/.exec(ui);
  assert.ok(keydown, 'the Escape handler must exist');
  assert.ok(/if \(captchaPending\) \{ onCaptchaCancel\(\); return; \}/.test(keydown[1]),
    'Escape must cancel the captcha first — hideModal() would throw away the whole filled-in form');
  assert.ok(keydown[1].indexOf('onCaptchaCancel') < keydown[1].indexOf('hideModal()'),
    'the captcha branch must be checked before hideModal(), otherwise the form is destroyed while the slider is up');
});

/* 【P2 护栏】面板盖住表单期间，底下的表单/提示/提交按钮必须从焦点序与读屏树里摘掉，
   否则 Tab 仍能聚焦到被遮住的输入框、读屏会念出用户看不见的控件；失败提示是异步出现的，
   必须有 aria-live 才会被播报。 */
test('the form is inert while the captcha covers it, and the hint is announced', () => {
  const ui = read('ui/js/app-account.js');
  const inert = ui.slice(ui.indexOf('function setFormInert('), ui.indexOf('function setCaptchaBusy('));
  assert.ok(inert.length > 0, 'setFormInert must exist');
  for (const id of ['accountForm', 'accountSubmit']) {
    assert.ok(inert.includes("'" + id + "'"), 'setFormInert must cover #' + id);
  }
  assert.ok(/setAttribute\('inert', ''\)/.test(inert) && /removeAttribute\('inert'\)/.test(inert),
    'the form must be marked inert while covered and restored afterwards');
  assert.ok(/setAttribute\('aria-hidden', 'true'\)/.test(inert),
    'aria-hidden is needed alongside inert for screen readers that ignore inert');
  const render = ui.slice(ui.indexOf('function renderCaptcha('), ui.indexOf('function positionTile('));
  assert.ok(/setFormInert\(true\)/.test(render), 'renderCaptcha must make the covered form inert');
  const close = ui.slice(ui.indexOf('function closeCaptcha('), ui.indexOf('function closeCaptcha(') + 900);
  assert.ok(/setFormInert\(false\)/.test(close), 'closeCaptcha must restore the form');
  assert.ok(/id="accountCaptchaHint"[^>]*role="status"[^>]*aria-live="polite"/.test(render),
    'the in-panel hint appears asynchronously, so it needs role=status + aria-live=polite to be announced');
});

/* 【人机校验护栏】后台 /api/status 的 captcha_provider 必须显式解析：
   - 缺字段（旧后台）→ "close"（不弹滑块），但 email_verification 缺字段仍判探测失败；
   - 只有 "slider" 原样保留，turnstile/未知 → "close"（桌面端无法嵌入 Turnstile SDK）。
   注册响应附带的「注册即登录」ticket 必须显式解析，缺字段 → 空串（由后台决定是否放行）。 */
test('captcha provider and post-register ticket are parsed explicitly', () => {
  const src = stripRustComments(read('src-tauri/src/auth.rs'));
  const probe = rustBody(src, 'fn parse_status_config(', '\n#[derive(Debug, Clone, Default, Deserialize, PartialEq)]');
  assert.ok(probe.includes('.map(normalize_captcha_provider)'), 'captcha_provider must be normalized, never passed raw');
  assert.ok(probe.includes('.unwrap_or_else(|| "close".to_string())'),
    'a missing captcha_provider must default to close (old admin), not fail the whole probe');
  const norm = rustBody(src, 'fn normalize_captcha_provider(', '\n}');
  assert.ok(norm.includes('"slider" => "slider".to_string()'), 'only slider is kept verbatim');
  assert.ok(norm.includes('_ => "close".to_string()'), 'turnstile/unknown must degrade to close on desktop');
  assert.ok(src.includes('pub fn slider_captcha_required(cfg: &AuthConfig) -> bool'),
    'the UI gate must be an explicit pure predicate');
  const ticket = rustBody(src, 'fn register_login_ticket(', '\n    }');
  assert.ok(ticket.includes('v.get("captcha_ticket")'), 'post-register ticket must be read from the register response');
  assert.ok(ticket.includes('.unwrap_or_default()'), 'a missing post-register ticket must be empty, never invented');
  // 挑战/校验接口必须显式 success:true（不能把 200 的错误 JSON 当成功）
  for (const fn of ['pub async fn captcha_challenge(', 'pub async fn captcha_verify(']) {
    const body = rustBody(src, fn, '\n    }\n}');
    assert.ok(body.includes('!= Some(true)'), fn + ' must require explicit success:true');
  }
  assert.ok(src.includes('"{}/api/captcha/slider"'), 'challenge endpoint must match admin router');
  assert.ok(src.includes('"{}/api/captcha/slider/verify"'), 'verify endpoint must match admin router');

  // 【回归锁】挑战 GET 必须有有限重试。线上 nginx 间歇性 reset 连接（实测 13 次里 4 次，
  // 连 1.4KB 的 /api/status 也会中），零重试会让约三成登录直接报
  // `error sending request for url (.../api/captcha/slider)`。
  // 只允许重试「传输层失败」：拿到 HTTP 响应后的业务失败（限流/未启用）必须如实上报，
  // 否则限流会被重试放大、错误被掩盖。
  assert.ok(src.includes('CAPTCHA_CHALLENGE_ATTEMPTS'), 'challenge GET must declare a bounded retry count');
  const challenge = rustBody(src, 'pub async fn captcha_challenge(', '\n    }\n}');
  assert.ok(/for attempt in 0\.\.CAPTCHA_CHALLENGE_ATTEMPTS/.test(challenge),
    'challenge GET must retry within the bounded attempt budget');
  assert.ok(challenge.includes('continue;'),
    'transport failures must continue to the next attempt');
  assert.ok(challenge.includes('return Err(if msg.is_empty()'),
    'business failures (rate limit / disabled) must be reported, never retried');
});

/* 【codereview 修复：M5 护栏缺口】
   变异测试实测：把登录加密探测从 `.await?` 改成 `.await.unwrap_or_default()`
   （即「探测失败就静默发明文密码」）后，原先的文本断言全部照绿 —— 因为
   `password_encrypted` / `encryption_key_id` 字样依旧存在，变异只改了失败
   分支的降级方式。

   本仓库 CI 只跑 test:js（见文件头注释：Linux 缺 WebKitGTK，desktop crate
   的 Rust 单测被排除），所以 auth.rs 里的 `unavailable_must_not_be_treated_
   as_plaintext` 在 CI 上不会执行。这里必须在 JS 侧把同一语义锁住，否则
   CI 上该缺陷永远 SURVIVE。

   锁死的是**结构**而非字面量：判定必须是三态（Required / 明确关闭 / 旧后台
   404 回退明文 / 无法判定必须报错），且 login() 里对「无法判定」只允许
   `return Err`，不允许任何形式的静默降级。 */
test('login encryption probe must never silently fall back to plaintext', () => {
  const src = stripRustComments(read('src-tauri/src/auth.rs'));

  // 判定必须是三态枚举，而不是 bool/Option 这类会被压平的形状。
  for (const variant of ['Required(', 'Disabled', 'LegacyBackend', 'Unavailable(']) {
    assert.ok(src.includes('LoginEncryption::' + variant) || src.includes(variant),
      'login encryption decision must keep the 4-state enum, missing: ' + variant);
  }
  assert.ok(src.includes('enum LoginEncryption'),
    'the decision type must be an explicit enum (a bool invites silent plaintext)');

  // 判定必须被抽成纯函数：只有纯函数才能被单测直接断言每个分支。
  assert.ok(src.includes('fn decide_login_encryption(status: u16, body: &str) -> LoginEncryption'),
    'the decision must live in a pure function so its branches are unit-testable');

  // 旧版后台没有该端点（404）才允许明文；这是唯一合法的「非确认关闭」回退。
  assert.ok(src.includes('status == 404'),
    'only a 404 (legacy backend without the endpoint) may fall back to plaintext');
  assert.ok(src.includes('LoginEncryption::LegacyBackend'),
    'legacy backends must be a distinct state, not folded into Disabled');

  // admin 的业务错误是 HTTP 200 + success:false（ApiErrorT→ApiErrorStatus(200)），
  // 只看状态码会漏掉「开了加密但公钥没配好」，进而静默发明文。
  const decide = rustBody(src, 'fn decide_login_encryption', '\nfn ');
  assert.ok(decide.includes('!success'),
    'HTTP 200 + success:false must be treated as a failure, not as "encryption off"');

  // login() 对「无法判定」只能报错退出。结束标记用剥离注释后的真实代码。
  const login = rustBody(src, 'pub async fn login(', '\n    pub async fn register(');
  assert.ok(login.includes('LoginEncryption::Unavailable(reason) =>'),
    'login() must handle the Unavailable arm explicitly');
  assert.ok(login.includes('return Err(format!('),
    'login() must abort on an undecidable probe instead of sending plaintext');
  // 精确盯住 M5 的变异形状：任何形式的 unwrap_or_default / unwrap_or(false)
  // 都会把「探测失败」变成「当作没开加密」。
  assert.ok(!/login_encryption\(\)[\s\S]{0,80}unwrap_or/.test(login),
    'login() must not swallow probe failures with unwrap_or*() — that is the silent-plaintext bug');
  assert.ok(!login.includes('.unwrap_or(false)'),
    'no bool-flattening of the encryption decision');

  /* 【M5 精确护栏 —— 变异测试实测的存活缺口】
     M5 变异体是 `let _k = self.login_encryption().await; match
     LoginEncryption::Disabled { ... }`：它丢弃探测结果、把 match 的判定对象
     换成硬编码常量，却**保留了全部 arm**，因此上面基于 arm 文本的断言全部
     照过（变异实测 SURVIVE）。真正要锁死的不变量是：login() 必须
     **直接对探测调用本身做 match**，判定对象不能是被丢弃的结果或常量。 */
  assert.ok(login.includes('match self.login_encryption().await {'),
    'login() must match directly on the probe call, not on a discarded result or a constant');
  assert.ok(!/match\s+LoginEncryption::/.test(login),
    'login() must not match on a hardcoded LoginEncryption::* constant (that discards the probe — the M5 silent-plaintext bug)');

  // 双探测真相源必须已移除：加密与否只问 encryption-key 端点自己。
  assert.ok(!/auth_config\(\)[\s\S]{0,200}password_login_encryption_enabled/.test(login),
    'login() must not gate encryption on a second /api/status probe');
});

test('absolute session ceiling matches between backend and desktop client', () => {
  // 服务端硬上限与客户端自算上限必须一致：不一致时客户端会臆造一个更早的
  // 到期时间，在服务端仍认为会话有效时提前把用户判成登出。
  const days = (source, re) => {
    const m = source.match(re);
    assert.ok(m, 'absolute TTL constant not found');
    return Number(m[1]);
  };
  const backend = fs.readFileSync(
    path.join(ROOT, '..', '..', 'gourd-work-admin', 'service', 'auth_token.go'),
    'utf8'
  );
  const goDays = days(backend, /LoginSessionAbsoluteTTL\s*=\s*(\d+)\s*\*\s*24\s*\*\s*time\.Hour/);
  const rust = read('src-tauri/src/auth.rs');
  const clientDays = days(rust, /ABSOLUTE_TTL_SECS:\s*i64\s*=\s*(\d+)\s*\*\s*24\s*\*\s*60\s*\*\s*60/);
  assert.equal(clientDays, goDays,
    'auth.rs::ABSOLUTE_TTL_SECS must equal service/auth_token.go::LoginSessionAbsoluteTTL');
  // 产品决策：放宽到一年，避免常开的桌面端每季度被强制登出。
  assert.equal(goDays, 365);
});

test('subscription checkout stays on the admin pay routes and the account entry opens it', () => {
  const auth = stripRustComments(read('src-tauri/src/auth.rs'));
  const checkout = auth.slice(auth.indexOf('fn auth_subscription_checkout'));
  assert.ok(checkout.length > 0, 'auth_subscription_checkout missing');
  for (const route of [
    '"/api/subscription/stripe/pay"',
    '"/api/subscription/creem/pay"',
    '"/api/subscription/waffo-pancake/pay"',
    '"/api/subscription/epay/pay"',
    '"/api/subscription/balance/pay"'
  ]) {
    assert.ok(auth.includes(route), 'missing pay route ' + route);
  }
  // 四条在线支付都不走 ApiSuccess。解包 data 会把 message:"success" 判成失败，
  // 也会丢掉 epay 顶层 url 和必须 POST 的签名字段。
  assert.ok(checkout.includes('authorized_post_raw'),
    'checkout must keep the raw payment envelope');
  assert.ok(!checkout.includes('authorized_post('),
    'checkout must not unwrap payment responses as ApiSuccess');
  assert.ok(auth.includes('fn payment_response_ok'),
    'payment envelopes need their own success check');
  assert.ok(auth.includes('fn authorized_send'),
    'GET and POST must share one authenticated send path');

  const ui = read('ui/js/app-subscription.js');
  assert.ok(ui.includes('authSubscriptionPlans'), 'plans must go through IPC');
  assert.ok(ui.includes('authSubscriptionBalancePay'), 'balance pay must go through IPC');
  assert.ok(ui.includes("window.open(url, '_blank'"), 'online checkout must open through the system-browser handler');
  assert.ok(ui.includes("form.method = 'POST'"), 'epay checkout must submit its signed fields');
  assert.ok(!ui.includes('a.target'), 'a clicked blank anchor stays inside the app window');
  assert.ok(!/fetch\s*\(/.test(ui), 'subscription UI must not call the backend directly');
  assert.ok(read('ui/js/app-account.js').includes("act === 'subscription'"),
    'account menu must open the subscription panel');
  assert.ok(read('ui/js/app-bootstrap.js').includes("'/js/app-subscription.js'"),
    'subscription script must be loaded by bootstrap');
});
