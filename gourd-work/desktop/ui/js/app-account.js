/* ===== app-account.js =====
    桌面端账号入口：侧栏底栏（原「设置按钮」区域）整体为用户卡片 +
    就地向上展开的账号弹层 + 【独立居中登录弹框】三件套。

    参照设计稿（用户 11-09 提供并二次确认）：
      - 底栏区域 = 用户卡片：未登录显示「登录」，已登录显示头像 + 昵称 + 套餐；
      - 点击卡片向上展开弹层，内容是【设置 + 用户相关】菜单：
          已登录 = 用户信息面板（头像/昵称 + 同行右对齐余额 + 设置、外观系统/浅/深、
                  检查更新、退出登录）；
          未登录 = 登录入口行 + 设置菜单（设置、外观系统/浅/深、检查更新）；
    - 登录表单是【独立居中弹框】（.account-modal，半透明遮罩 + 居中），
        绝不塞进账号弹层里（用户明确否决过弹层内嵌表单的方案）。

    【余额展示纪律（用户 11-xx 报障「积分余额显示成一串原始整数」）】
    弹层只展示后台 GetSelf 下发的【服务端格式化字符串】quota_display
    （buildSelfUserData 按站点 USD/CNY/TOKENS/CUSTOM 规则换算好），
    客户端绝不拿原始 quota 整数自行拼展示值：原始整数（如 5039778957）
    既不是金额也不是可读余额，直接上屏就是误导。后台未下发 quota_display
    （旧版后台）时显示「—」，宁缺毋错。余额是只读展示：没有任何自服务
    接口接受 quota 作为入参（admin UpdateSelf 只写 Username/DisplayName/
    Password），故不存在经此入口篡改余额的路径。

    凭据与会话保活全部在 Rust 侧（auth.rs）：本页面只调用
    window.__GOURD_IPC__.auth*，绝不接触 access token / refresh cookie。

    【关键修复：点击没弹框 —— 两个叠加原因，别再只修一个】
    ① 主因（真实桌面壳命中的就是这条）：旧版 CSS
       `.account-overlay { display: none; ... }`，而旧版 show() 用
       `overlay.style.display = ''` 清空内联来「显示」。清空内联后元素回落到
       类规则 `display:none` —— 弹层永远不可见，点下去像没反应。注意
       __GOURD_IPC__ 由 src-tauri/lib.rs 的 initialization_script 注入，真实
       壳里必然存在，所以「无 IPC」并不是用户当时遇到的场景。
       现在 show()/showAuthModal() 显式写 `style.display = 'block'`：内联显式值
       优先于任何类默认值，即使日后有人把 `display:none` 加回 CSS 类也不会复现。
       account-entry-behavior.test.js / account-contract.test.js 双向锁死此契约。
    ② 次因（边缘场景）：旧版第 13 行
       `if (!ipc || typeof ipc.authStatus !== 'function') return;`
       让无 IPC 时连 onclick 都不绑定（浏览器直连、IPC 注入未就绪等命中）。
       现在 UI 层与后端能力解耦：入口恒绑定、弹层/弹框恒可开，只在真正发登录 /
       登出请求时检查能力，缺能力给明确文案，绝不静默失败。

    【布局纪律】用户卡片是 .sidebar-footer 的【首子项】（原设置按钮的位置），
    更新按钮是末子项。底栏 justify-content:space-between 下首子项恒贴左端、
    末子项恒贴右端，卡片位置不随「有无更新」跳变 —— 与原设置按钮同一纪律，
    由 account-contract.test.js 锁定。独立设置按钮已删除，设置入口在弹层里。

    ES5：与其余 app-*.js 保持一致。 */
(function () {
    'use strict';

    /* 意见反馈 / 官网入口已随弹层菜单精简移除（用户 11-xx 要求去掉
       「记忆与进化」「意见反馈」两行），HOMEPAGE_URL 与 openExternal
       一并删除，避免留下无人调用的死代码。 */

    function t(key, fallback) {
        var msg = window.GourdI18n ? window.GourdI18n.t(key) : key;
        return (msg && msg !== key) ? msg : (fallback || key);
    }

    /* ── 账号错误码 → 本地化文案 ─────────────────────────────────────────
       【2026-11 用户报障】登录失败时弹框显示的是
         Conflict [AUTH_SESSION_LIMIT]
       用户原话「这个提示都不知道是啥错」。根因是两段拼接都没有面向用户的
       语义：服务端 writeAuthSessionError 把 message 写成 http.StatusText(409)
       （就是 "Conflict"），真因只放在 code 里；而本文件的 errText 又把 Rust
       侧的原始串直接上屏，中间少了一层 code→文案 的翻译。admin 的 web 控制台
       之所以正常，是因为它有 serverErrorMessageKeys 这张表，桌面端没有。

       所以这里补同一张表。契约是 Rust auth.rs::parse_api_response 的失败串
       恒为 "{message} [{code}]"，方括号里的 code 取自服务端 JSON 的 code 字段
       —— 只认这个后缀，不做宽松子串匹配，避免把正文里恰好出现的大写词当成
       错误码而给出误导文案。映射不到时原样透出，绝不吞掉后台的真因。 */
    var AUTH_ERROR_KEYS = {
        AUTH_SESSION_LIMIT: 'account.err_session_limit',
        AUTH_SESSION_ISSUANCE_LIMIT: 'account.err_issuance_limit',
        AUTH_SESSION_MISMATCH: 'account.err_session_mismatch',
        AUTH_REFRESH_RACE: 'account.err_refresh_race',
        AUTH_TOKEN_EXPIRED: 'account.err_token_expired',
        AUTH_SESSION_REVOKED: 'account.err_session_revoked',
        AUTH_UNAUTHORIZED: 'account.err_unauthorized',
        AUTH_INTERNAL_ERROR: 'account.err_internal'
    };
    /* 语言包缺键时的中文兜底（t(key, fallback) 语义）。正常 12 份语言包齐备，
       这层只防漂移后界面出现裸键名。 */
    var AUTH_ERROR_FALLBACK = {
        'account.err_session_limit': '登录设备数已达上限，已自动释放最久未使用的登录；若仍无法登录，请到网页端「安全 - 登录设备」中退出其他设备',
        'account.err_issuance_limit': '近 24 小时内登录次数过多，请稍后再试',
        'account.err_session_mismatch': '本地登录凭证已过期或不一致，请刷新后重新登录',
        'account.err_refresh_race': '登录状态正在刷新中，请几秒后重试',
        'account.err_token_expired': '登录已过期，请重新登录',
        'account.err_session_revoked': '登录已失效（例如修改过密码或在其他设备上退出），请重新登录',
        'account.err_unauthorized': '登录凭证无效，请重新登录',
        'account.err_internal': '登录服务暂时不可用，请稍后再试'
    };

    function authErrorKey(text) {
        var m = /\[([A-Z][A-Z0-9_]+)\]\s*$/.exec(String(text == null ? '' : text));
        if (!m) return null;
        var key = AUTH_ERROR_KEYS[m[1]];
        return key || null;
    }

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function ipc() { return window.__GOURD_IPC__ || null; }
    function hasAuth() { var i = ipc(); return !!(i && typeof i.authStatus === 'function'); }

    var state = {
        signed_in: false, username: '', display_name: '',
        balance: '', avatar_url: ''
    };
    var selfLoaded = false;
    /* 首帧状态是否已回显：启动恢复的 applyStatus 不算「翻转」，不派发
       auth-changed（否则每次开应用都触发一轮官方模型强制重取）。 */
    var statusInitialized = false;
    var entry = null;
    var backdrop = null;
    var popover = null;
    var modalBackdrop = null;
    var modal = null;
    var view = null;            // 'profile' | 'menu'，决定弹层当前渲染的骨架
    var authMode = 'login';     // 'login' | 'register'
    var busy = false;
    /* 后台能力探测结果（GET /api/status 的 email_verification）。
       【2026-11 注册 fail-open 修复】默认按 true（邮箱 + 验证码必填）：
       线上后台已开启邮箱验证，探测失败/未返回时若降级成「可选」，用户会漏填
       验证码并白白撞一次后台拒绝。只有探测**明确**返回 email_verification:false
       才放开。当前仅探测成功会写回真实值。 */
    var emailRequired = true;
    var codeSentOnce = false;   // 本次会话是否已发过验证码（按钮切「重新发送」）

    /* 提示容器 id：弹层与登录弹框【各持一个，绝不共用同 id】。
       【codereview P2 修复】此前两个视图都写 id="accountHint"：DOM 里同时存在
       两个同 id 节点时 getElementById 只返回先插入的那个（弹层先于弹框挂载），
       登录弹框打开期间 submit 失败提示会写进【已被隐藏的弹层节点】——弹框里
       看不到任何文案，正是「点了没反应」的同族静默失败。 */
    var HINT_POP = 'accountPopHint';
    var HINT_MODAL = 'accountModalHint';

    /* ---------- 通用 DOM 小工具 ---------- */

    function el(tag, cls, text) {
        var n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text !== undefined && text !== null) n.textContent = String(text);
        return n;
    }

    function avatarInitial(name) {
        var s = String(name || '').trim();
        return s ? s.charAt(0).toUpperCase() : 'G';
    }

    /* 有真实头像 URL 就渲染 <img>，加载失败退回昵称首字，绝不显示破图。 */
    function renderAvatar(node, url, name) {
        if (!node) return;
        node.innerHTML = '';
        if (url) {
            var img = document.createElement('img');
            img.src = url;
            img.alt = '';
            img.onerror = function () { node.textContent = avatarInitial(name); };
            node.appendChild(img);
        } else {
            node.textContent = avatarInitial(name);
        }
    }

    function isOpen() { return !!(popover && popover.style.display !== 'none'); }
    function isModalOpen() { return !!(modal && modal.style.display !== 'none'); }

    /* ---------- 触发卡片（侧栏底栏首子项） ---------- */

    function renderCard() {
        var name = document.getElementById('accountEntryName');
        var sub = document.getElementById('accountCardSub');
        var card = document.getElementById('accountEntryBtn');
        var display = state.display_name || state.username || '';

        if (name) {
            if (state.signed_in) {
                name.textContent = display || t('account.signed_in', '已登录');
                name.removeAttribute('data-i18n');
            } else {
                /* 入口行只说「登录」：注册在登录弹框内以 tab 形式提供，
                   卡片/弹层文案不再出现「注册」字样（用户 11-xx 要求）。 */
                name.textContent = t('account.entry', '登录');
                name.setAttribute('data-i18n', 'account.entry');
            }
        }
        /* 套餐不再展示（用户 11-xx 要求）：副标恒空，:empty 规则会隐藏该节点。 */
        if (sub) sub.textContent = '';
        if (card) {
            if (state.signed_in) card.classList.add('is-signed-in');
            else card.classList.remove('is-signed-in');
        }
        renderAvatar(document.getElementById('accountCardAvatar'), state.avatar_url, display);
    }

    /* ---------- 事件委托（弹层与登录弹框共用） ----------
       图标是 <svg>/<path> 时向上找带 data-act / data-mode 的祖先。 */
    function delegate(root) {
        return function (e) {
            var node = e.target;
            while (node && node !== root) {
                if (node.getAttribute) {
                    var mode = node.getAttribute('data-mode');
                    if (mode) { onTheme(mode); return; }
                    var act = node.getAttribute('data-act');
                    if (act) { onAction(act); return; }
                }
                node = node.parentNode;
            }
        };
    }

    /* ---------- 账号弹层（设置 + 用户相关） ---------- */

    function ensurePopover() {
        if (popover) return;
        backdrop = el('div', 'account-backdrop');
        backdrop.style.display = 'none';
        backdrop.onclick = hide;

        popover = el('div', 'account-popover');
        popover.id = 'accountPopover';
        popover.setAttribute('role', 'dialog');
        popover.setAttribute('aria-label', t('account.entry', '登录'));
        popover.style.display = 'none';
        popover.onclick = delegate(popover);

        document.body.appendChild(backdrop);
        document.body.appendChild(popover);
    }

    /* 就地定位：优先贴卡片上方；上方空间不足时落到下方。
       【宽度纪律】弹层宽度与触发它的用户卡片【等宽】（左缘对齐卡片左缘），
       视觉上像从卡片长出来的，不再比卡片宽出一截（用户报障「弹层太宽」：
       旧版 +24px 且夹在 280–340，比 252px 的卡片明显更宽）。
       夹在 240–300px：窄侧栏不至于把弹层挤成一条，宽侧栏也不至于摊成大面板。 */
    function position() {
        if (!entry || !popover) return;
        var r = entry.getBoundingClientRect();
        var vw = window.innerWidth || 1024;
        var vh = window.innerHeight || 768;
        popover.style.width = Math.max(240, Math.min(300, Math.round(r.width))) + 'px';
        var w = popover.offsetWidth;
        var h = popover.offsetHeight;
        var left = Math.min(Math.max(8, r.left), Math.max(8, vw - w - 8));
        var top = r.top - h - 8;
        if (top < 8) top = Math.min(r.bottom + 8, vh - h - 8);
        popover.style.left = left + 'px';
        popover.style.top = Math.max(8, top) + 'px';
    }

    function icon(paths) {
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
    }

    var ICON_GEAR = '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l-.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.83 1.83 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>';
    var ICON_THEME = '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z"/>';
    var ICON_UPDATE = '<circle cx="12" cy="12" r="9"/><polyline points="12 16 12 8"/><polyline points="8 12 12 8 16 12"/>';
    var ICON_LOGOUT = '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>';
    var ICON_LOGIN = '<path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8.5" cy="7" r="4"/><line x1="20" y1="8" x2="20" y2="14"/><line x1="23" y1="11" x2="17" y2="11"/>';
    var ICON_PLAN = '<path d="M3 7l9-4 9 4-9 4-9-4z"/><path d="M3 12l9 4 9-4"/><path d="M3 17l9 4 9-4"/>';

    /* 菜单行文案走 data-i18n，而不是渲染时就把译文烧进字符串：
       【2026-11 用户报障】「切到英文再切回中文，弹层这块没改回来」。旧实现
       translateDOM 只认 [data-i18n]，弹层是 innerHTML 字符串、译文在渲染那一刻
       就固化，切语言时 document 级重译根本扫不到它；而 localeChanged 回调里
       又只是把弹层 hide() 掉 —— 再打开时 view 没变、show() 不重绘，于是英文
       文案一直留到下次登录态翻转。现在：
         ① 静态文案挂 data-i18n（由 i18n 引擎统一重译，和其它菜单同一机制）；
         ② localeChanged 时弹层【若正打开】就地重译 + 刷新动态文本，不再收起。 */
    function menuItem(act, key, fallback, paths, danger) {
        return '<button class="account-pop-item' + (danger ? ' is-danger' : '') + '" type="button" data-act="' + act + '">'
            + icon(paths) + '<span class="account-pop-item-label" data-i18n="' + key + '">' + esc(t(key, fallback)) + '</span></button>';
    }

    /* 外观分段控件（系统 / 浅色 / 深色），与设置页共用 __themeApi；
       已登录信息面板与未登录设置菜单都带这一行。
       三档与设置页外观 tab 的 system|light|dark 完全同源（app-ui.js 主题引擎
       原生支持 system：跟随 OS 明暗），弹层不再只提供浅/深两档。 */
    function themeRow() {
        return '<div class="account-pop-item account-pop-item-theme">' + icon(ICON_THEME)
            + '<span class="account-pop-item-label" data-i18n="settings.tabs.appearance">' + esc(t('settings.tabs.appearance', '外观')) + '</span>'
            + '<span class="account-theme-switch" role="group" data-i18n-title="settings.tabs.appearance">'
            + '<button class="account-theme-btn" type="button" data-mode="system" id="accountThemeSystem" data-i18n="settings.appearance.mode.system">' + esc(t('settings.appearance.mode.system', '系统')) + '</button>'
            + '<button class="account-theme-btn" type="button" data-mode="light" id="accountThemeLight" data-i18n="settings.appearance.mode.light">' + esc(t('settings.appearance.mode.light', '浅色')) + '</button>'
            + '<button class="account-theme-btn" type="button" data-mode="dark" id="accountThemeDark" data-i18n="settings.appearance.mode.dark">' + esc(t('settings.appearance.mode.dark', '深色')) + '</button>'
            + '</span></div>';
    }

    /* 视图 A：已登录用户信息面板（弹层）。
       【布局优化 11-xx 二轮】余额不再单独占一张卡：并入顶部用户行，与
       头像/昵称/用户名同行、右对齐成「余额 + 数值」小 chip（用户建议
       「余额放头像和用户名一起」）。信息面板 = 用户行（含余额 chip）+
       菜单（设置 / 外观 / 检查更新 / 退出登录），弹层更短更聚焦。
       余额标签为「余额」，值取后台服务端格式化串 quota_display
       （见文件头「余额展示纪律」）。 */
    function renderProfile() {
        var h = '';
        h += '<div class="account-pop-profile">'
            + '<div class="account-pop-avatar" id="accountPopAvatar"></div>'
            + '<div style="flex:1 1 auto;min-width:0">'
            + '<div class="account-pop-name" id="accountPopName"></div>'
            + '<div class="account-pop-desc" id="accountPopDesc"></div>'
            + '</div>'
            + '<div class="account-pop-balance">'
            + '<div class="account-pop-balance-label" data-i18n="account.balance">' + esc(t('account.balance', '余额')) + '</div>'
            + '<div class="account-pop-balance-value" id="accountPopBalance">—</div>'
            + '</div></div>';
        h += '<div class="account-pop-menu">';
        h += menuItem('subscription', 'account.subscription', '订阅套餐', ICON_PLAN);
        h += menuItem('settings', 'settings.title', '设置', ICON_GEAR);
        h += themeRow();
        h += menuItem('update', 'settings.about.check_update', '检查更新', ICON_UPDATE);
        h += '<div class="account-pop-sep"></div>';
        h += menuItem('logout', 'account.sign_out', '退出登录', ICON_LOGOUT, true);
        h += '</div>';
        /* 【P1 静默失败修复】profile 视图必须带 hint 容器：登出失败或
           后端能力缺失时 setHint()/unavailable() 靠 getElementById 找它，
           少了这个节点错误会被完全吞掉（弹层还开着，用户以为按钮坏了，
           与「点击没反应」是同一类问题）。
           【P2】id 用 HINT_POP，与登录弹框的 HINT_MODAL 区分，杜绝同 id 双节点。 */
        h += '<div class="account-hint" id="' + HINT_POP + '"></div>';
        popover.innerHTML = h;
    }

    /* 视图 B：未登录设置菜单（弹层）—— 设置 + 用户相关（登录入口行）。
       登录表单不在这里，点「登录」行打开独立居中弹框。 */
    function renderMenu() {
        var h = '<div class="account-pop-menu">';
        h += menuItem('login', 'account.entry', '登录', ICON_LOGIN);
        h += '<div class="account-pop-sep"></div>';
        h += menuItem('settings', 'settings.title', '设置', ICON_GEAR);
        h += themeRow();
        h += menuItem('update', 'settings.about.check_update', '检查更新', ICON_UPDATE);
        h += '</div>';
        popover.innerHTML = h;
        refreshThemeBtns();
    }

    /* 只刷新动态文本，不动输入框 —— 60s 保活刷新不会清掉用户正在输入的内容。
       余额只认服务端格式化串 quota_display：拿不到就「—」，绝不回落到原始
       quota 整数（那串数字上屏就是用户报障的「5039778957」事故）。 */
    function refreshProfile() {
        var display = state.display_name || state.username || t('account.signed_in', '已登录');
        var n = document.getElementById('accountPopName');
        var d = document.getElementById('accountPopDesc');
        var bal = document.getElementById('accountPopBalance');
        if (n) n.textContent = display;
        if (d) d.textContent = state.username && state.username !== display ? state.username : '';
        if (bal) bal.textContent = state.balance || '—';
        renderAvatar(document.getElementById('accountPopAvatar'), state.avatar_url, display);
        refreshThemeBtns();
    }

    function refreshThemeBtns() {
        var api = window.__themeApi;
        var mode = api && typeof api.getThemeMode === 'function' ? api.getThemeMode() : null;
        if (!mode) mode = document.body && document.body.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
        /* 三档（system/light/dark）：active 只挂在【模式】上，不按解析后的明暗
           反推 —— 否则 system 模式下浅色/深色两档会同时「看起来选中」。 */
        var modes = ['system', 'light', 'dark'];
        for (var i = 0; i < modes.length; i++) {
            var b = document.getElementById('accountTheme' + modes[i].charAt(0).toUpperCase() + modes[i].slice(1));
            if (!b) continue;
            if (mode === modes[i]) b.classList.add('active');
            else b.classList.remove('active');
        }
        syncThemeWrap();
    }

    /* 外观行的分段控件是否已被 flex-wrap 换到标签下一行？是则打 data-wrapped="1"，
       CSS 据此让它整行铺满（而不是孤悬在右端）。纯 CSS 判断不了「有没有被换行」，
       只能测量：比较分段控件与其所在行首个子元素（图标）的顶边。弹层隐藏时
       getBoundingClientRect 全 0，测量无意义，故只在可见时打标记。 */
    function syncThemeWrap() {
        if (!popover || !isOpen() || !popover.querySelectorAll) return;
        var rows = popover.querySelectorAll('.account-pop-item-theme');
        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            var sw = null, first = null;
            var kids = row.children || [];
            for (var j = 0; j < kids.length; j++) {
                if (!sw && kids[j].classList && kids[j].classList.contains('account-theme-switch')) sw = kids[j];
                if (!first) first = kids[j];
            }
            if (!sw || !first) continue;
            var wrapped = sw.getBoundingClientRect().top > first.getBoundingClientRect().top + 4;
            if (wrapped) sw.setAttribute('data-wrapped', '1');
            else sw.removeAttribute('data-wrapped');
        }
    }

    function refreshView() {
        if (view === 'profile') refreshProfile();
    }

    /* ---------- 人机校验（拼图滑块） ----------
       后台 captcha_provider=slider 时，登录/注册/发验证码前必须先过一次滑块：
       authCaptchaChallenge 取挑战（id/主图/滑块图/起始坐标，不含答案）→ 用户拖动
       → authCaptchaVerify(id, x, y) 换一次性 captcha_ticket → 随业务请求提交。
       图片 300×220 原图，前端按容器等比缩放显示，提交时换算回原图像素。
       x = tile_x + 拖动像素/scale；y = tile_y（拼图只沿横轴滑）。
       captchaRequired 由 probeRegisterConfig 的 authConfig 结果写入（与邮箱契约
       同一次探测）；未探测/探测失败一律按「需要」处理：宁可多弹一次滑块，也不能让
       用户空等一次后台拒绝。 */
    var captchaRequired = null;   // null = 未探测

    /* 返回 Promise<string>：ticket；取消则 resolve(null)。非滑块模式直接 resolve('')。
       purpose 必传：票据在后台签发时写入用途、消费时精确比对（缺省会退回「通用票」，
       正是本次修复要堵的漏洞）。 */
    function runCaptcha(purpose) {
        if (captchaRequired === false) return Promise.resolve('');
        var i = ipc();
        if (!i || typeof i.authCaptchaChallenge !== 'function' || typeof i.authCaptchaVerify !== 'function') {
            return Promise.reject(t('account.unavailable', '登录服务暂不可用，请在桌面客户端中操作'));
        }
        return new Promise(function (resolve) {
            loadCaptcha(i, resolve, purpose || 'login');
        });
    }

    /* 滑块面板「换一张」/「取消」：面板是 Promise 回调的持有者，用 pending 闭包转发 */
    var captchaPending = null;   // { i, resolve }
    /* 面板的 resize 重测回调登记表：面板自己【不】addEventListener（见 renderCaptcha
       的实现约束），由文件末尾那个既有的全局 resize 监听统一遍历调用。 */
    var captchaResizeHooks = [];
    /* 【P1 修复】面板内提示。失败提示原先写进 modal 的 .account-hint，但
       .account-captcha 是 inset:0 + z-index:3 盖在整个 .account-auth-main 之上，
       而 hint 节点在 DOM 里位于面板之后 —— 提示被面板自己盖住，用户完全看不到
       「验证失败」。故滑块期间的提示必须写进面板内部的节点。
       变量形式而非直接写 DOM：失败后会 loadCaptcha 重渲染面板（innerHTML 会清空
       提示节点），所以要先存住、交给下一次 renderCaptcha 落地。 */
    var captchaNotice = null;    // { text, kind }
    function setCaptchaHint(text, kind) {
        captchaNotice = { text: text || '', kind: kind || 'error' };
        var node = document.getElementById('accountCaptchaHint');
        if (!node) return;   // 面板尚未渲染：下一次 renderCaptcha 会消费 captchaNotice
        node.textContent = captchaNotice.text;
        node.className = 'account-captcha-hint' + (captchaNotice.kind ? ' account-captcha-hint-' + captchaNotice.kind : '');
    }
    function onCaptchaRefresh() {
        var p = captchaPending;
        if (!p) { closeCaptcha(); return; }
        /* 校验在途时不允许换图：并发两个挑战会互相覆盖 captchaPending，后到的
           响应会覆盖先到的面板，而任一失败回调都可能把另一条链路置空。
           「取消」不受此限制 —— 用户必须随时能退出。 */
        if (p.verifying) return;
        /* 用户主动「换一张」= 新的一轮：上一轮的失败提示不再适用，直接清掉 */
        captchaNotice = null;
        loadCaptcha(p.i, p.resolve, p.purpose);
    }
    function onCaptchaCancel() {
        var p = captchaPending;
        captchaPending = null;
        closeCaptcha();
        if (p) p.resolve(null);
    }

    /* 面板盖住表单期间，底下的表单/提示/提交按钮必须从焦点序与读屏树里摘掉：
       否则 Tab 仍能聚焦到被遮住的输入框，读屏会念出用户看不见的控件。 */
    function setFormInert(on) {
        var ids = ['accountForm', HINT_MODAL, 'accountSubmit'];
        for (var k = 0; k < ids.length; k++) {
            var n = document.getElementById(ids[k]);
            if (!n) continue;
            if (on) { n.setAttribute('inert', ''); n.setAttribute('aria-hidden', 'true'); }
            else { n.removeAttribute('inert'); n.removeAttribute('aria-hidden'); }
        }
    }

    /* 校验在途期间只置灰「换一张」（见 onCaptchaRefresh 的 verifying 守卫）。
       【绝不能】连「取消」一起禁用：disabled 按钮不派发 click，用户会在校验往返
       期间被短暂困住；而「取消」是注册流程唯一的无损退出通路，任何时刻都必须可点。 */
    function setCaptchaBusy(on) {
        var btn = document.getElementById('accountCaptchaRefresh');
        if (!btn) return;
        if (on) btn.setAttribute('disabled', '');
        else btn.removeAttribute('disabled');
    }

    function loadCaptcha(i, resolve, purpose) {
        /* 【P1 修复·轮次令牌】每次取挑战都开一个新 round。challenge/verify 的
           回调都是异步的，回调里必须先比对 captchaPending === round 才允许动
           面板或 resolve —— 否则「在途期间用户点了取消/换一张」会让旧回调把已
           关闭的面板重新弹出来（失败分支无条件 loadCaptcha），而 resolve 打在
           一个早已 settle 的 Promise 上会被静默丢弃，用户看到的是「拖对了却毫无
           反应，登录永远不推进」。 */
        var round = { i: i, resolve: resolve, verifying: false, purpose: purpose || 'login' };
        captchaPending = round;
        i.authCaptchaChallenge().then(function (ch) {
            if (captchaPending !== round) return;   // 这一轮已作废：丢弃过期响应
            renderCaptcha(ch, round);
        }, function (e) {
            if (captchaPending !== round) return;
            /* 【P1 修复】取挑战失败时面板里已经没有可用挑战，必须连面板一起关掉。
               旧实现只置空 pending 就 resolve(null)，面板会留在屏幕上变成一块
               「点不出结果」的死板（按钮只会空转），用户被迫按 Esc 丢掉整个表单。 */
            captchaPending = null;
            closeCaptcha();
            resolve(null);
            setHint('modal', errText(e), 'error');
        });
    }

    function renderCaptcha(ch, round) {
        var panel = document.getElementById('accountCaptcha');
        if (!panel) {
            /* 面板节点不存在 = 弹框未渲染或已被关掉。绝不能 resolve('')：空 ticket
               在调用方语义是「本轮不需要滑块」，会带着它去打后端；且必须清掉
               pending，否则下一轮 loadCaptcha 的失败回调会拿一个已 settle 的
               round 继续跑。 */
            captchaPending = null;
            round.resolve(null);
            return;
        }
        /* 【居中修复】必须写 'flex'，绝不能写 'block' —— 内联 display 会覆盖
           .account-captcha 的 display:flex；一旦降级成 block，flex-direction/
           align-items/justify-content 全部失效，标题、滑块图、两个按钮会一起
           塌成「左对齐 + 顶部堆叠」的普通流，正是用户报障的「滑块和按钮没居中」。
           关闭时 closeCaptcha 写回 'none'，与初始内联样式一致。 */
        panel.style.display = 'flex';
        panel.innerHTML = ''
            + '<div class="account-captcha-title">' + esc(t('account.captcha_title', '安全验证')) + '</div>'
            + '<div class="account-captcha-track" id="accountCaptchaTrack">'
            + '<img class="account-captcha-master" alt="" draggable="false" src="' + esc(ch.master_image) + '">'
            + '<img class="account-captcha-tile" id="accountCaptchaTile" alt="" draggable="false" src="' + esc(ch.tile_image) + '">'
            + '</div>'
            + '<div class="account-captcha-actions">'
            + '<button class="account-captcha-btn" id="accountCaptchaRefresh" type="button" data-act="captcha-refresh">' + esc(t('account.captcha_refresh', '换一张')) + '</button>'
            + '<button class="account-captcha-btn" type="button" data-act="captcha-cancel">' + esc(t('account.captcha_cancel', '取消')) + '</button>'
            + '</div>'
            /* 【P1 修复】失败提示必须落在面板内部：面板 inset:0 盖住整个 main，
               写进 modal 的 .account-hint 会被它自己遮住。
               role=status + aria-live=polite：失败提示是异步出现的，读屏必须能播报。 */
            + '<div class="account-captcha-hint" id="accountCaptchaHint" role="status" aria-live="polite"></div>';
        /* 换图重渲染会清空提示节点，故每次渲染都把暂存的提示重新落地一次 */
        if (captchaNotice) setCaptchaHint(captchaNotice.text, captchaNotice.kind);
        setFormInert(true);
        var track = document.getElementById('accountCaptchaTrack');
        var tile = document.getElementById('accountCaptchaTile');
        var state = {
            ch: ch, scale: 1, offset: 0, dragging: false, startX: 0, startOffset: 0, settled: false,
            // 拖动轨迹采样：后台行为校验要求轨迹与终点坐标自洽（缺轨迹 / 点数不足 /
            // 耗时过短 / 终点不符都会被拒）。放在 state 上随轮次自然销毁。
            trailT: [], trailX: [], dragStartAt: 0
        };
        // 容器宽度 → 缩放比（容器 CSS 定宽 ≤ 300，随弹框缩放）
        state.scale = track.clientWidth ? (track.clientWidth / (ch.width || 300)) : 1;
        positionTile(tile, state);
        /* 采样当前位移（换算成原图像素，与提交坐标同一口径）。
           时间戳必须严格递增：同一毫秒内的重复采样会让后台判非法。

           【codereview 修复·按时间分桶】旧实现每个 pointermove 都采，60~120Hz（高回报率
           鼠标更密）下 1.5~2 秒就采满 200 点上限，之后 offset 继续变而轨迹永远停在最后
           一个点 —— 后台行为校验要求「轨迹终点 == 提交坐标」（容差 3px），于是判
           `trail ends at Xpx but submitted offset is Ypx` 直接拒绝，表现为「明明拖对齐了
           却一直验证失败」，且换图也救不回来（每轮都复现）。按 20ms 分桶后点数只与
           拖动时长成正比，轨迹末点始终是最新位移。
           【收尾采样必须成功】final=true 时不受分桶与点数上限限制：末点直接对齐提交位移
           （点数 >= 2 时就地改写末点，否则追加），时间戳取 now 与 last+1 的较大者。 */
        state.sampleTrail = function (final) {
            var now = Date.now() - state.dragStartAt;
            var x = Math.round(state.offset / state.scale);
            if (state.trailT.length === 0) {
                state.trailT.push(0);
                state.trailX.push(x);
                return;
            }
            var last = state.trailT[state.trailT.length - 1];
            if (!final) {
                if (now - last < CAPTCHA_MIN_SAMPLE_GAP_MS) return;
                if (state.trailT.length >= CAPTCHA_MAX_TRAIL_POINTS) return;
                state.trailT.push(now);
                state.trailX.push(x);
                return;
            }
            var at = now > last ? now : last + 1;
            if (state.trailT.length >= 2) {
                state.trailT[state.trailT.length - 1] = at;
                state.trailX[state.trailX.length - 1] = x;
            } else {
                state.trailT.push(at);
                state.trailX.push(x);
            }
        };
        /* 收尾合规化：末点已对齐提交位移后，若与倒数第二点的跨度超过后台
           MaxTrailStepPX(60)，就在这两点之间【向前插值补点】（时间戳线性插值、严格递增）；
           时间戳不够用（1ms 内跨 200px 补不出严格递增的点）或插值后仍超限时，改为
           【向前回删】到跨度合规（保留末点，且点数不低于后台 MinTrailPoints）。
           【为什么不能只覆盖末点】覆盖末点会让相邻两点一步跨出 60px 上限，同样被拒
           （行为级仿真实测：覆盖末点仍报 `step of 100px`）。 */
        state.finalizeTrail = function (submittedX) {
            var i = state.trailT.length - 1;
            while (i > 0) {
                var gap = state.trailX[i] - state.trailX[i - 1];
                if (gap > CAPTCHA_MAX_TRAIL_STEP_PX) {
                    var steps = Math.ceil(gap / CAPTCHA_MAX_TRAIL_STEP_PX);
                    var insT = [], insX = [];
                    var prevT = state.trailT[i - 1];
                    for (var k = 1; k < steps; k++) {
                        var tt = Math.round(state.trailT[i - 1] + (state.trailT[i] - state.trailT[i - 1]) * k / steps);
                        if (tt > prevT && tt < state.trailT[i]) {
                            insT.push(tt);
                            insX.push(Math.round(state.trailX[i - 1] + gap * k / steps));
                            prevT = tt;
                        }
                    }
                    if (insT.length > 0) {
                        state.trailT.splice.apply(state.trailT, [i, 0].concat(insT));
                        state.trailX.splice.apply(state.trailX, [i, 0].concat(insX));
                        i += insT.length;
                    }
                }
                i--;
            }
            var guard = 0;
            while (state.trailT.length > CAPTCHA_MIN_TRAIL_POINTS &&
                Math.abs(state.trailX[state.trailX.length - 1] - state.trailX[state.trailX.length - 2]) > CAPTCHA_MAX_TRAIL_STEP_PX &&
                guard < 4096) {
                state.trailT.splice(state.trailT.length - 2, 1);
                state.trailX.splice(state.trailX.length - 2, 1);
                guard++;
            }
            state.trailX[state.trailX.length - 1] = submittedX;
        };
        /* 【P2 修复·stale scale】轨道是 width:100% + max-width:300px，窗口缩放会改它的
           实际宽度。旧实现只在渲染那一刻量一次 scale，之后窗口变化不再重测，提交时
           仍按旧比值换算 —— 与移动端已修掉的「scale 量不准导致坐标系统性偏差」是
           同一个缺陷。resize 时重测并重排切片，challenge 本身不变。
           【实现约束】必须复用文件末尾那个既有的全局 resize 监听（弹层定位 +
           syncThemeWrap），而不是自己再 addEventListener 一个：account-entry-behavior
           的护栏用 indexOf("window.addEventListener('resize'") 取「第一个」resize 监听
           来校验 syncThemeWrap，在这里新增一个会把它截到本面板的监听上而误报。
           同样地，面板上的按钮已挂在 modal 的事件委托上（data-act），滑块期间的
           Esc 也走既有的 keydown 监听 —— 本面板不新增任何 document/window 级监听。 */
        state.onResize = function () {
            var t = document.getElementById('accountCaptchaTrack');
            if (!t || !t.clientWidth) return;
            state.scale = t.clientWidth / (ch.width || 300);
            positionTile(t.querySelector('#accountCaptchaTile') || tile, state);
        };
        /* 面板节点跨轮复用（renderAuth 建的），换图会重渲染 innerHTML：先摘掉上一轮
           的回调再挂新的，否则每换一张图泄漏一个闭包（还握着上一张的 state/DOM）。 */
        if (panel.__onResize) captchaResizeHooks.splice(captchaResizeHooks.indexOf(panel.__onResize), 1);
        panel.__onResize = state.onResize;
        captchaResizeHooks.push(state.onResize);
        track.onpointerdown = function (e) {
            if (state.settled) return;
            state.dragging = true;
            state.startX = e.clientX;
            state.startOffset = state.offset;
            // 每次按下都重开一段轨迹：后台要求轨迹从 0 起步且终点与提交坐标一致，
            // 上一段残留的采样会让本次提交直接被行为校验拒绝。
            state.trailT = [];
            state.trailX = [];
            state.dragStartAt = Date.now();
            state.sampleTrail();
            if (track.setPointerCapture) try { track.setPointerCapture(e.pointerId); } catch (_) { /* noop */ }
            e.preventDefault();
        };
        track.onpointermove = function (e) {
            if (!state.dragging) return;
            var max = ((ch.width || 300) - (ch.tile_width || 0) - (ch.tile_x || 0)) * state.scale;
            state.offset = Math.max(0, Math.min(max, state.startOffset + (e.clientX - state.startX)));
            tile.style.transform = 'translateX(' + state.offset + 'px)';
            state.sampleTrail();
        };
        track.onpointerup = function () { finishCaptcha(round, state, false); };
        // 系统打断（切窗/手势被接管）≠ 松手：只回弹，不提交校验、不消耗挑战
        track.onpointercancel = function () { finishCaptcha(round, state, true); };
    }

    function positionTile(tile, st) {
        var ch = st.ch, s = st.scale;
        tile.style.left = (ch.tile_x * s) + 'px';
        tile.style.top = (ch.tile_y * s) + 'px';
        tile.style.width = (ch.tile_width * s) + 'px';
        tile.style.height = (ch.tile_height * s) + 'px';
        tile.style.transform = 'translateX(' + st.offset + 'px)';
    }

    // 松手时位移不足此值（显示像素）不提交校验，直接回弹到起点。
    // 否则点一下图片就松手会白白消耗一张挑战并显示「验证失败」。
    var CAPTCHA_MIN_DRAG_PX = 8;
    /* 提交前本地预检的两条硬下限，与后台 behavior.go 的 MinTrailPoints /
       MinTrailDurationMS 同值（见 finishCaptcha 里的用法说明）。 */
    var CAPTCHA_MIN_TRAIL_POINTS = 5;
    var CAPTCHA_MIN_TRAIL_MS = 200;
    /* 轨迹采样：途中按时间分桶（点数只与拖动时长成正比，不会被高频事件采满）、
       收尾补点保证每一步都不超过后台 MaxTrailStepPX。两者与服务端同值。 */
    var CAPTCHA_MIN_SAMPLE_GAP_MS = 20;
    var CAPTCHA_MAX_TRAIL_POINTS = 380;
    var CAPTCHA_MAX_TRAIL_STEP_PX = 60;

    function finishCaptcha(round, st, isCancel) {
        if (!st.dragging || st.settled) return;
        st.dragging = false;
        // 系统打断或位移不足：不提交校验，回弹到起点，同一挑战可继续重试
        if (isCancel || st.offset < CAPTCHA_MIN_DRAG_PX) {
            st.offset = 0;
            st.trailT = [];
            st.trailX = [];
            var tileEl = document.getElementById('accountCaptchaTile');
            if (tileEl) tileEl.style.transform = 'translateX(0px)';
            return;
        }
        /* 这一轮已被取消/换图作废（onCaptchaCancel 置空 pending、onCaptchaRefresh
           开了新 round）：不再提交，避免打在已 settle 的 Promise 上。 */
        if (captchaPending !== round) return;
        // 显示像素 → 原图像素；tile_x 是滑块起始横坐标
        var originX = st.ch.tile_x + Math.round(st.offset / st.scale);
        var originY = st.ch.tile_y;
        st.sampleTrail(true); // 收尾采样：末点必须落在提交位移上（不受分桶/上限限制）
        st.finalizeTrail(Math.round(st.offset / st.scale)); // 末段跨度过大时向前插值补点
        /* 【codereview 修复·提交前本地预检】后台行为校验（behavior.go）失败的每一次提交
           都计入惩罚窗口（同一 IP 8 次/20 分钟）与提交限流（15 次/20 分钟）。「点数 < 5」
           「拖动耗时 < 200ms」是客户端自己就能判定的确定性失败，照发只会烧掉用户的限流
           额度、把用户锁 20 分钟后还看到同一句「验证失败，请重试」。这里本地拦下：
           只回弹、不提交、不消耗挑战，用户可以立刻重来。阈值与服务端同源
           （MinTrailPoints / MinTrailDurationMS）。 */
        if (st.trailT.length < CAPTCHA_MIN_TRAIL_POINTS || st.trailT.length < 2 ||
            (st.trailT[st.trailT.length - 1] - st.trailT[0]) < CAPTCHA_MIN_TRAIL_MS) {
            st.offset = 0;
            st.trailT = [];
            st.trailX = [];
            var backTile = document.getElementById('accountCaptchaTile');
            if (backTile) backTile.style.transform = 'translateX(0px)';
            return;
        }
        st.settled = true;
        round.verifying = true;
        setCaptchaBusy(true);
        round.i.authCaptchaVerify(st.ch.id, originX, originY, round.purpose, st.trailT, st.trailX).then(function (ticket) {
            /* 【P1 修复·轮次守卫】校验在途期间用户可能已点「取消」：此时 pending 已
               被置空、Promise 已被 resolve(null)。若无条件往下走，面板会重新弹出来，
               而 resolve 落在已 settle 的 Promise 上被静默丢弃 —— 用户看到的是
               「拖对了却毫无反应，登录永远不推进」。 */
            if (captchaPending !== round) return;
            captchaNotice = null;   // 校验通过：清掉上一轮的失败提示
            closeCaptcha();
            round.resolve(ticket || '');
        }, function (e) {
            if (captchaPending !== round) return;
            // 失败：提示并换一张继续（挑战已被消费，必须重取）
            st.settled = false;
            /* 【P1 修复】写进面板内部 hint，而不是被面板盖住的 modal hint */
            setCaptchaHint(errText(e) || t('account.captcha_failed', '验证失败，请重试'), 'error');
            loadCaptcha(round.i, round.resolve, round.purpose);
        });
    }

    function closeCaptcha() {
        var panel = document.getElementById('accountCaptcha');
        if (panel) {
            panel.style.display = 'none';
            panel.innerHTML = '';
            /* 面板是重建的：摘掉挂在上一次的 resize 回调，否则每换一张图就泄漏一个
               闭包（state 里还握着 DOM 引用），且旧回调会按旧 challenge 重排切片。 */
            if (panel.__onResize) {
                var at = captchaResizeHooks.indexOf(panel.__onResize);
                if (at >= 0) captchaResizeHooks.splice(at, 1);
                panel.__onResize = null;
            }
        }
        setFormInert(false);
        captchaPending = null;
        /* 面板每次都是重建的：残留的提示绝不能带到下一轮验证（比如取消后重新发起） */
        captchaNotice = null;
    }

    /* ---------- 独立居中登录弹框 ---------- */

    function ensureModal() {
        if (modal) return;
        modalBackdrop = el('div', 'account-modal-backdrop');
        modalBackdrop.style.display = 'none';
        modalBackdrop.onclick = hideModal;

        modal = el('div', 'account-modal');
        modal.id = 'accountModal';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-label', t('account.entry', '登录'));
        modal.style.display = 'none';
        modal.onclick = delegate(modal);

        document.body.appendChild(modalBackdrop);
        document.body.appendChild(modal);
    }

    /* 登录弹框视觉（参照 Qoder 官网登录页）：【左右分栏】——左品牌视觉区
       （手写体标语 + 漂浮图标插画 + 视觉署名），右表单区（品牌标 + 分段式
       登录/注册切换 + 表单 + 单一主操作按钮）。品牌标即产品名，登录/注册由
       分段控件表达，不再叠加「登录 GWork / 创建账号」副标题（避免重复）。
       窄屏（<680px）左栏由 CSS 隐藏，回落为单列表单，功能不受影响。
       【关闭按钮挤占修复】旧版 .account-close 浮在右上角、tabs 行又用 margin-right
       硬给它让位，导致「登录/注册」分段被挤偏、视觉重心失衡。现改为：关闭按钮
       绝对定位在弹框右上角、不占据内容流；tabs 居中且不再预留右侧空间。
       品牌名 GWork 与侧栏 .sidebar-logo-text 同源（产品名，不随语言翻译）。
       插画全部为内联 SVG（无外链资源、离线可用、随主题变量换色）。 */
    function renderAuth() {
        var h = '<div class="account-auth">';
        /* 【code review 修复】弹框切语言时现在【保持打开】（见 localeChanged 回调），
           故所有静态文案都必须挂 data-i18n / data-i18n-title 交给引擎重译；
           aria-label 烧死会残留旧语言（读屏用户听到上一门语言的「关闭」）。 */
        h += '<button class="account-close" type="button" data-act="close-modal" data-i18n-title="account.close" aria-label="' + esc(t('account.close', '关闭')) + '">'
            + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">'
            + '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>';
        /* 左：品牌视觉区。标语走 i18n（account.auth_slogan），插画纯装饰 aria-hidden。 */
        h += '<div class="account-auth-visual" aria-hidden="true">';
        h += '<div class="account-auth-slogan" id="accountAuthSlogan"></div>';
        h += '<div class="account-auth-art">' + AUTH_ART_SVG + '</div>';
        h += '<div class="account-auth-visual-mark">GWork</div>';
        h += '</div>';
        /* 右：表单区 */
        h += '<div class="account-auth-main">';
        h += '<div class="account-brand">'
            + '<img class="account-brand-logo" src="/img/favicon-128.png" alt="" aria-hidden="true">'
            + '<span class="account-brand-name">GWork</span></div>';
        /* 副标题（登录 GWork / 创建账号）已移除：品牌标与分段控件已表意，避免重复 */
        h += '<div class="account-tabs" data-mode="' + authMode + '">'
            + '<button class="account-tab' + (authMode === 'login' ? ' active' : '') + '" type="button" data-act="tab-login" data-i18n="account.sign_in">' + esc(t('account.sign_in', '登录')) + '</button>'
            + '<button class="account-tab' + (authMode === 'register' ? ' active' : '') + '" type="button" data-act="tab-register" data-i18n="account.sign_up">' + esc(t('account.sign_up', '注册')) + '</button>'
            + '</div>';
        h += '<div id="accountForm"></div>';
        /* 人机校验面板：覆盖在表单上方，默认隐藏；runCaptcha 时显示 */
        h += '<div class="account-captcha" id="accountCaptcha" style="display:none"></div>';
        h += '<div class="account-hint" id="' + HINT_MODAL + '"></div>';
        h += '<button class="account-submit" id="accountSubmit" type="button" data-act="submit"></button>';
        h += '</div>';
        h += '</div>';
        modal.innerHTML = h;
        renderForm(authMode);
        refreshAuthLabels();
    }

    /* 品牌插画：漂浮的「能力图标」（终端 / 智能星 / 对话 / 代码括号）落进文件夹，
       呼应 Qoder 登录页左侧的图标雨 + 文件夹构图。全部走主题变量 / currentColor
       取色，明暗主题自动适配；不引外部图片，离线与打包均安全。 */
    var AUTH_ART_SVG = ''
        + '<svg class="account-art-svg" viewBox="0 0 260 240" fill="none" xmlns="http://www.w3.org/2000/svg">'
        /* 背景光晕圆 */
        + '<circle cx="130" cy="118" r="96" class="account-art-halo"/>'
        /* 漂浮图标 1：终端 */
        + '<g class="account-art-float account-art-f1"><rect x="34" y="52" width="52" height="52" rx="14" class="account-art-tile-dark"/>'
        + '<path d="M48 70l9 8-9 8" class="account-art-stroke-light"/><line x1="61" y1="86" x2="72" y2="86" class="account-art-stroke-light"/></g>'
        /* 漂浮图标 2：智能星 */
        + '<g class="account-art-float account-art-f2"><rect x="104" y="20" width="52" height="52" rx="14" class="account-art-tile-light"/>'
        + '<path d="M130 34c2.6 8.4 6.9 12.7 15.3 15.3-8.4 2.6-12.7 6.9-15.3 15.3-2.6-8.4-6.9-12.7-15.3-15.3 8.4-2.6 12.7-6.9 15.3-15.3z" class="account-art-accent-fill"/></g>'
        /* 漂浮图标 3：对话气泡 */
        + '<g class="account-art-float account-art-f3"><rect x="172" y="58" width="52" height="52" rx="14" class="account-art-tile-dark"/>'
        + '<path d="M186 76h24a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4h-12l-7 6v-6h-5a4 4 0 0 1-4-4V80a4 4 0 0 1 4-4z" class="account-art-stroke-light-fill"/></g>'
        /* 文件夹后片 */
        + '<path d="M52 128h44l12 12h100a10 10 0 0 1 10 10v62a10 10 0 0 1-10 10H52a10 10 0 0 1-10-10v-74a10 10 0 0 1 10-10z" class="account-art-folder-back"/>'
        /* 文件夹里探出的代码卡片 */
        + '<g class="account-art-float account-art-f4"><rect x="112" y="112" width="56" height="44" rx="9" transform="rotate(-8 140 134)" class="account-art-tile-accent"/>'
        + '<path d="M132 128l-7 8 7 8M150 128l7 8-7 8" class="account-art-stroke-contrast"/></g>'
        /* 文件夹前片 */
        + '<path d="M42 152h176v60a10 10 0 0 1-10 10H52a10 10 0 0 1-10-10v-60z" class="account-art-folder-front"/>'
        + '</svg>';

    function showAuthModal() {
        ensureModal();
        renderAuth();
        /* 【P0 根因护栏】必须显式写 'block'，绝不能写 '' —— 清空内联会让元素
           回落到类规则；一旦有人给这些类加上 display:none（旧版 .account-overlay
           就是这样），弹框会永远不可见，表现正是「点击没反应」。 */
        modalBackdrop.style.display = 'block';
        modal.style.display = 'block';
        probeRegisterConfig();
        var first = document.getElementById('accountUsername');
        if (first) { try { first.focus(); } catch (e) { /* ignore */ } }
    }

    /* 探测后台注册契约（email_verification 是否强制）。只更新邮箱标签文案，
       绝不重建表单 —— 重建会清掉用户已输入的内容。探测失败保持「必填」：
       只在线上后台明确关闭邮箱验证时才降级为可选。 */
    function probeRegisterConfig() {
        var i = ipc();
        if (!i || typeof i.authConfig !== 'function') return;
        i.authConfig().then(function (c) {
            /* 人机校验方式与邮箱契约同源同缓存：captcha_provider 归一化后为 slider 即需过滑块 */
            captchaRequired = !!(c && c.captcha_provider === 'slider');
            var req = !(c && c.email_verification === false);
            if (req === emailRequired) return;
            emailRequired = req;
            var lbl = modal ? modal.querySelector('label[for="accountEmail"]') : null;
            if (lbl) {
                /* 【code review 修复】标签已挂 data-i18n 交给引擎重译，key 必须随探测结果
                   同步切换，否则下次切语言引擎会按旧 key 把标签翻回去。 */
                lbl.setAttribute('data-i18n', req ? 'account.email_required' : 'account.email');
                lbl.textContent = req
                    ? t('account.email_required', '电子邮件（验证必需）')
                    : t('account.email', '邮箱（可选）');
            }
        }, function () {
            /* 探测失败：邮箱沿用「必填」；人机校验按「需要」处理（宁可多弹一次滑块） */
            captchaRequired = true;
        });
    }

    function hideModal() {
        if (modal) modal.style.display = 'none';
        if (modalBackdrop) modalBackdrop.style.display = 'none';
        /* 关闭弹框：未完成的滑块按取消处理，避免 Promise 悬挂到下次打开 */
        onCaptchaCancel();
    }

    function renderForm(mode) {
        var form = document.getElementById('accountForm');
        if (!form) return;
        var h = '';
        /* 【code review 修复】标签挂 data-i18n：切语言保持弹框打开时由引擎就地重译。
           邮箱标签依赖 emailRequired（后台是否强制邮箱验证）在两个 key 间切换，
           两个候选 key 都标在 data-i18n-email-* 上，由 refreshAuthLabels 按当前态选定
           并同步 data-i18n —— 这样引擎的 document 级重译也走同一个 key。 */
        function field(id, label, type, i18nKey) {
            h += '<div class="account-field"><label class="account-label" for="' + id + '"'
                + (i18nKey ? ' data-i18n="' + i18nKey + '"' : '') + '>' + esc(label) + '</label>'
                + '<input class="account-input" id="' + id + '" type="' + type + '" autocomplete="off"></div>';
        }
        field('accountUsername', t('account.username', '用户名'), 'text', 'account.username');
        field('accountPassword', t('account.password', '密码'), 'password', 'account.password');
        if (mode === 'register') {
            field('accountPassword2', t('account.password_confirm', '确认密码'), 'password', 'account.password_confirm');
            /* 邮箱在后台开启邮箱验证时是【验证必需】（admin Register 强制
               email + verification_code），标签随探测结果切换；未探测到或
               探测失败时一律按「验证必需」渲染，避免漏填验证码。 */
            field('accountEmail', emailRequired
                ? t('account.email_required', '电子邮件（验证必需）')
                : t('account.email', '邮箱（可选）'), 'email', emailRequired ? 'account.email_required' : 'account.email');
            /* 验证码行：输入框 + 发送按钮。data-act 只挂在按钮上——
               delegate() 会沿祖先向上找 data-act，挂外层 div 会把点击
               输入框也误触发发送。 */
            h += '<div class="account-field account-code-row">'
                + '<input class="account-input account-code-input" id="accountCode" type="text" autocomplete="one-time-code" placeholder="' + esc(t('account.code_placeholder', '验证码')) + '" aria-label="' + esc(t('account.code', '验证码')) + '">'
                + '<button class="account-code-btn" id="accountSendCode" type="button" data-act="send-code">' + esc(t('account.send_code', '发送验证码')) + '</button>'
                + '</div>';
        }
        form.innerHTML = h;
        /* 回车提交：重建表单后重新绑定 */
        ['accountUsername', 'accountPassword', 'accountPassword2', 'accountEmail', 'accountCode'].forEach(function (id) {
            var n = document.getElementById(id);
            if (n) n.onkeydown = function (e) { if (e.key === 'Enter' && !busy) onSubmit(); };
        });
        refreshCodeBtn();
    }

    /* 发送验证码按钮的三态：空闲 / 冷却倒计时 / 请求中。
       后台 EmailVerificationRateLimit 的真实规则是「同一 IP 在 30 秒窗口内
       最多 2 次」（middleware/email-verification-rate-limit.go：
       EmailVerificationMaxRequests=2 / EmailVerificationDuration=30），超限回
       HTTP 429「Please wait before requesting another verification code.」。
       它不是「每次发送间隔 N 秒」。客户端这里取 60s 冷却：比后台窗口更宽松，
       单个客户端最多 1 次/60s，正常操作不可能撞上限流；真撞上（例如同 IP 下
       另一台设备刚发过）后台文案会原样回显。 */
    var codeCooldown = 0;      // 剩余秒数
    var codeCooldownTimer = null;
    var codeSending = false;

    function refreshCodeBtn() {
        var btn = document.getElementById('accountSendCode');
        if (!btn) return;
        if (codeSending) {
            btn.disabled = true;
            btn.textContent = t('account.working', '请稍候…');
            return;
        }
        if (codeCooldown > 0) {
            btn.disabled = true;
            btn.textContent = t('account.code_retry', '重新发送') + ' (' + codeCooldown + 's)';
            return;
        }
        btn.disabled = false;
        btn.textContent = codeSentOnce
            ? t('account.code_retry', '重新发送')
            : t('account.send_code', '发送验证码');
    }

    function startCodeCooldown() {
        codeCooldown = 60;
        if (codeCooldownTimer) clearInterval(codeCooldownTimer);
        codeCooldownTimer = setInterval(function () {
            codeCooldown -= 1;
            if (codeCooldown <= 0) {
                clearInterval(codeCooldownTimer);
                codeCooldownTimer = null;
                codeCooldown = 0;
            }
            refreshCodeBtn();
        }, 1000);
        refreshCodeBtn();
    }

    function onSendCode() {
        if (busy || codeSending || codeCooldown > 0) return;
        var i = ipc();
        if (!i || typeof i.authSendCode !== 'function') {
            unavailable();
            return;
        }
        var email = val('accountEmail');
        if (!email) {
            setHint('modal', t('account.email_first', '请先填写邮箱地址'), 'error');
            return;
        }
        codeSending = true;
        refreshCodeBtn();
        setHint('modal', '', '');
        /* 滑块人机校验：先拿一次性 ticket 再发码；取消则回到空闲 */
        runCaptcha('email').then(function (ticket) {
            if (ticket === null) { codeSending = false; refreshCodeBtn(); return; }
            return i.authSendCode(email, ticket).then(function (msg) {
                codeSending = false;
                codeSentOnce = true;
                startCodeCooldown();
                setHint('modal', msg || t('account.code_sent', '验证码已发送，请查收邮箱'), 'ok');
            }, function (e) {
                codeSending = false;
                refreshCodeBtn();
                setHint('modal', errText(e), 'error');
            });
        }, function (e) {
            codeSending = false;
            refreshCodeBtn();
            setHint('modal', errText(e), 'error');
        });
    }

    /* 左栏标语与提交按钮文案同步刷新。副标题已移除：品牌标 + 分段控件已表意，不再重复说明。 */
    function refreshAuthLabels() {
        /* 左栏手写体标语：随语言切换经本函数同步，无需额外钩子。 */
        var slogan = document.getElementById('accountAuthSlogan');
        if (slogan) {
            slogan.textContent = t('account.auth_slogan', '不止执行，更是创造。');
        }
        var submit = document.getElementById('accountSubmit');
        if (submit) {
            submit.textContent = busy ? t('account.working', '请稍候…')
                : (authMode === 'register' ? t('account.sign_up_submit', '注册并登录') : t('account.sign_in', '登录'));
            submit.disabled = busy;
        }
    }

    function switchTab(mode) {
        authMode = mode;
        /* 切段会重建表单：未完成的滑块按取消处理，避免 Promise 悬挂 */
        onCaptchaCancel();
        var tabs = modal ? modal.querySelectorAll('.account-tab') : [];
        for (var i = 0; i < tabs.length; i++) {
            var want = (i === 0 && mode === 'login') || (i === 1 && mode === 'register');
            if (want) tabs[i].classList.add('active');
            else tabs[i].classList.remove('active');
        }
        /* 分段控件的滑块靠父容器 data-mode 定位：只改 class 无法驱动 ::after，
           必须同步属性，否则切到「注册」时高亮块仍停在左半。
           刻意用 querySelectorAll()[0] 而非 querySelector：与模块内既有取节点
           方式一致，且不依赖调用方具备 querySelector 能力。 */
        var bar = modal ? modal.querySelectorAll('.account-tabs') : [];
        if (bar.length) bar[0].setAttribute('data-mode', mode);
        renderForm(mode);
        if (mode === 'register') probeRegisterConfig();
        setHint('modal', '', '');
        refreshAuthLabels();
    }

    /* 提示只写进【指定容器】的 hint 节点：'pop' = 账号弹层，'modal' = 登录弹框。
       两容器各持唯一 id（HINT_POP / HINT_MODAL），避免同 id 双节点时
       getElementById 命中被隐藏的那一个、提示对用户不可见。 */
    function setHint(scope, text, kind) {
        var hint = document.getElementById(scope === 'pop' ? HINT_POP : HINT_MODAL);
        if (!hint) return;
        hint.textContent = text || '';
        hint.className = 'account-hint' + (kind ? ' account-hint-' + kind : '');
    }

    function setBusy(on) {
        busy = !!on;
        refreshAuthLabels();
    }

    /* ---------- 打开 / 关闭弹层 ---------- */

    function show() {
        ensurePopover();
        var want = state.signed_in ? 'profile' : 'menu';
        if (view !== want) {
            view = want;
            if (want === 'profile') renderProfile(); else renderMenu();
        }
        refreshView();
        /* 【P0 根因护栏】同 showAuthModal：显式 'block'，绝不清空内联。 */
        backdrop.style.display = 'block';
        popover.style.display = 'block';
        position();
        syncThemeWrap();
        if (entry) entry.setAttribute('aria-expanded', 'true');
    }

    function hide() {
        if (popover) popover.style.display = 'none';
        if (backdrop) backdrop.style.display = 'none';
        if (entry) entry.setAttribute('aria-expanded', 'false');
    }

    /* ---------- 菜单动作 ---------- */

    function onTheme(mode) {
        var api = window.__themeApi;
        if (api && typeof api.applyThemeMode === 'function') api.applyThemeMode(mode);
        refreshThemeBtns();
    }

    function onAction(act) {
        if (act === 'close') { hide(); return; }
        if (act === 'close-modal') { hideModal(); return; }
        if (act === 'tab-login') { switchTab('login'); return; }
        if (act === 'tab-register') { switchTab('register'); return; }
        if (act === 'send-code') { onSendCode(); return; }
        /* 【P0 修复】滑块面板的两个按钮必须真的接上分发。
           此前 renderCaptcha 渲染了 data-act="captcha-refresh" / "captcha-cancel"，
           但这里没有对应分支，点击后 delegate → onAction 走完所有 if 都不命中、
           静默返回 ——「取消」「换一张」全是死的。后果比「按钮没反应」更严重：
           注册页点「发送验证码」会置 codeSending=true，滑块弹出后用户既取消不掉
           也换不了图（onCaptchaRefresh 零调用点），发送按钮永久禁用，只能按 Esc
           关掉整个弹框、已填的注册表单全部丢失。
           故这两个分支是注册流程「无损退出」的唯一通路，必须与 data-act 一一对应
           （见 account-contract.test.js 的 onAction 覆盖护栏）。 */
        if (act === 'captcha-refresh') { onCaptchaRefresh(); return; }
        if (act === 'captcha-cancel') { onCaptchaCancel(); return; }
        if (act === 'submit') { onSubmit(); return; }
        if (act === 'login') {
            /* 登录表单是独立弹框：收起弹层再开居中弹框 */
            hide();
            showAuthModal();
            return;
        }
        if (act === 'subscription') {
            hide();
            if (window.GourdSubscription && typeof window.GourdSubscription.open === 'function') {
                window.GourdSubscription.open();
            } else {
                setHint('pop', t('account.unavailable', '登录服务暂不可用，请在桌面客户端中操作'), 'error');
            }
            return;
        }
        if (act === 'settings') {
            hide();
            if (typeof window.openSettings === 'function') window.openSettings();
            return;
        }
        if (act === 'update') {
            hide();
            /* 检查更新能力在「设置 → 关于」页；打开后直接切到该 tab。 */
            if (typeof window.openSettings === 'function') {
                window.openSettings();
                if (window.$) window.$('.settings-tab[data-tab="about"]').trigger('click');
            }
            return;
        }
        if (act === 'logout') { onLogout(); return; }
    }

    /* ---------- 状态与后端 ---------- */

    function applyStatus(s) {
        var prev = state.signed_in;
        state.signed_in = !!(s && s.signed_in);
        state.username = (s && s.username) || '';
        state.display_name = (s && s.display_name) || '';
        if (!state.signed_in) {
            state.balance = ''; state.avatar_url = ''; selfLoaded = false;
        }
        renderCard();
        /* 登录态翻转时登录弹框没有存在意义了（已登录成功）：收起。 */
        if (isModalOpen() && state.signed_in) hideModal();
        if (isOpen()) {
            if (prev !== state.signed_in) show();  // 登录态翻转：重建弹层骨架
            else refreshView();                    // 同态刷新：只更文本，不动表单
        }
        /* 登录态翻转（侧栏登录成功 / 会话被服务端判死清理）统一在此派发事件：
           官方模型源面板与聊天模型下拉都靠它重载。首帧（启动恢复回显）不派发，
           避免每次开应用都白打一轮强制重取。 */
        var flip = statusInitialized && prev !== state.signed_in;
        statusInitialized = true;
        if (state.signed_in) refreshSelf();
        if (flip) notifyAuthChanged();
    }

    /* 登录态变化广播：官方模型面板重载登录态与模型列表、聊天模型下拉补拉
       /web/chat/models。接收方只做幂等重载，重复派发无副作用。 */
    function notifyAuthChanged() {
        try { $(document).trigger('gwork:auth-changed'); } catch (_) {}
    }

    /* 服务端登录态校验：本地 status() 只看本地 access token 过期时间，服务端
       已撤销的会话（改密码 / 他端退出 / 绝对上限到期）在壳的 keeper 清理落地
       前仍会显示「已登录」——侧栏假登录态的真因。

       【必须走 authSelf，不能用 authRefresh】refresh() 对「access token 仍在
       有效期内」直接本地短路返回（auth.rs REFRESH_LEAD_SECS 分支），根本不发
       网络请求；而服务端撤销会话后本地 JWT 通常还有最长 15 分钟有效期，
       authRefresh 校验恰好在这个假登录窗口里全程空转。authSelf →
       authorized_get('/api/user/self') 每次都真发请求，服务端 terminal 判死
       时壳已 mark_session_dead 清掉本地会话，回拉 authStatus 即同帧翻成
       未登录；网络/限流类失败不动状态，等下一轮。顺带刷新余额/头像展示。 */
    var VERIFY_MIN_INTERVAL_MS = 5 * 60 * 1000;
    var lastVerifyAt = 0;
    var verifying = false;

    function verifyAgainstServer() {
        var i = ipc();
        if (!i || typeof i.authSelf !== 'function') return;
        var nowMs = Date.now();
        if (verifying || nowMs - lastVerifyAt < VERIFY_MIN_INTERVAL_MS) return;
        lastVerifyAt = nowMs;
        verifying = true;
        i.authSelf().then(function (raw) {
            verifying = false;
            /* 会话被服务端认可：顺手把最新余额/头像刷进弹层（复用
               refreshSelf 的解析纪律：只取 quota_display，不做客户端换算）。 */
            var d = (raw && raw.data) ? raw.data : raw;
            if (d && typeof d === 'object') {
                if (typeof d.quota_display === 'string' && d.quota_display !== '') {
                    state.balance = d.quota_display;
                }
                state.avatar_url = d.avatar_url || d.avatar || state.avatar_url;
                renderCard();
                if (isOpen()) refreshView();
            }
        }, function () {
            verifying = false;
            i.authStatus().then(applyStatus, function () {
                // 状态也读不到：保留现状，下一轮轮询再试。
            });
        });
    }

    /* authSelf → invoke('auth_self') → authorized_get → parse_api_response
       已经把 {success,message,data} 信封解包成 data 本体，这里拿到的是
       buildSelfUserData 的字段：username / display_name / group（渠道分组，
       非套餐名）/ quota（原始额度整数）/ quota_display（服务端格式化余额串）
       等；后端【没有】avatar / avatar_url 字段，所以真实头像 URL 通常拿不到，
       展示一律退回昵称首字渐变底。
       【余额展示纪律】只取 quota_display：原始 quota 整数不做任何客户端换算
       或直显。旧后台未下发该字段时保持「—」。保留 raw.data 兼容分支只为
       防御后端改信封，尽力解析、失败静默降级「—」：绝不让补充信息阻塞主弹层。 */
    function refreshSelf() {
        var i = ipc();
        if (!i || typeof i.authSelf !== 'function' || selfLoaded) return;
        selfLoaded = true;
        i.authSelf().then(function (raw) {
            var d = (raw && raw.data) ? raw.data : raw;
            if (!d || typeof d !== 'object') return;
            if (typeof d.quota_display === 'string' && d.quota_display !== '') {
                state.balance = d.quota_display;
            }
            state.avatar_url = d.avatar_url || d.avatar || state.avatar_url;
            renderCard();
            if (isOpen()) refreshView();
        }, function () { selfLoaded = false; });
    }

    function refreshStatus() {
        if (!hasAuth()) {
            /* 无 IPC：不 return、不隐藏入口，只是把状态归位为未登录。
               入口依然可点，弹层/弹框依然能开 —— 这正是「点击没反应」的修复点。 */
            applyStatus({ signed_in: false, username: '', display_name: '' });
            return Promise.resolve();
        }
        return ipc().authStatus().then(function (s) {
            applyStatus(s);
            /* 本地说已登录才值得问服务端：借 authSelf 真发一次鉴权请求校验
               会话是否仍被服务端认可（节流 5 分钟），terminal 时壳已清本地、
               回拉即翻态。 */
            if (s && s.signed_in) verifyAgainstServer();
        }, function () {
            // 后台/模块暂不可用：保留上次状态，不把入口误显示成已登录。
        });
    }

    /* ---------- 表单动作 ---------- */

    function val(id) {
        var n = document.getElementById(id);
        return n ? String(n.value || '').trim() : '';
    }

    function unavailable() {
        /* 能力缺失只会发生在登录/登出请求路径上，两者此刻都在登录弹框或
           弹层里可见；submit 走弹框、logout 走弹层，故按调用点分域。 */
        setHint('modal', t('account.unavailable', '登录服务暂不可用，请在桌面客户端中操作'), 'error');
    }

    function onSubmit() {
        if (busy) return;
        var i = ipc();
        if (!i || typeof i.authLogin !== 'function' || typeof i.authRegister !== 'function') {
            unavailable();
            return;
        }
        var username = val('accountUsername');
        var password = val('accountPassword');
        if (!username || !password) {
            setHint('modal', t('account.required', '请填写用户名和密码'), 'error');
            return;
        }
        if (password.length < 8 || password.length > 128) {
            setHint('modal', t('account.password_policy', '密码长度需为 8–128 个字符'), 'error');
            return;
        }
        var email = '';
        var code = '';
        if (authMode === 'register') {
            var password2 = val('accountPassword2');
            if (password2 !== password) {
                setHint('modal', t('account.password_mismatch', '两次输入的密码不一致'), 'error');
                return;
            }
            email = val('accountEmail');
            code = val('accountCode');
            /* 后台开启邮箱验证时 email + verification_code 是注册接口的硬契约
               （admin controller/user.go::Register），前端先拦一道，避免用户
               空等一次往返。emailRequired 默认 true，探测失败也保持必填。 */
            if (emailRequired === true) {
                if (!email) {
                    setHint('modal', t('account.email_first', '请先填写邮箱地址'), 'error');
                    return;
                }
                if (!code) {
                    setHint('modal', t('account.code_required', '请输入邮箱验证码'), 'error');
                    return;
                }
            }
        }
        setBusy(true);
        setHint('modal', '', '');
        /* 滑块人机校验：先拿一次性 ticket 再提交；取消则静默返回 */
        runCaptcha(authMode === 'register' ? 'register' : 'login').then(function (ticket) {
            if (ticket === null) { setBusy(false); return; }
            var call = authMode === 'register'
                ? i.authRegister(username, password, email, code, ticket)
                : i.authLogin(username, password, ticket);
            return call.then(function (s) {
                setBusy(false);
                authMode = 'login';
                /* applyStatus 检测到登录态翻转会派发 gwork:auth-changed：
                   壳在 auth_login/auth_register 之后已把用户 key 与 /v1/models
                   写进内核进程内存，官方模型面板与聊天下拉据此重载。 */
                applyStatus(s);   // 内部会收起登录弹框
            }, function (e) {
                setBusy(false);
                setHint('modal', errText(e), 'error');
            });
        }, function (e) {
            setBusy(false);
            setHint('modal', errText(e), 'error');
        });
    }

    function onLogout() {
        if (busy) return;
        var i = ipc();
        if (!i || typeof i.authLogout !== 'function') {
            /* 登出发生在弹层里：提示必须写弹层的 hint，写弹框的会被隐藏吞掉。 */
            setHint('pop', t('account.unavailable', '登录服务暂不可用，请在桌面客户端中操作'), 'error');
            return;
        }
        setBusy(true);
        i.authLogout().then(function (s) {
            setBusy(false);
            authMode = 'login';
            /* applyStatus 的翻转派发会通知模型设置页回到「未登录」引导、
               聊天下拉摘掉官方模型（内核已清掉官方凭据内存态）。 */
            applyStatus(s);
            /* 退出后弹层重建为未登录设置菜单（参考图语义：退出即回未登录态） */
            if (isOpen()) show();
        }, function (e) {
            setBusy(false);
            setHint('pop', errText(e), 'error');
        });
    }

    function errText(e) {
        if (!e) return t('account.failed', '操作失败');
        var raw = (typeof e === 'string') ? e : String(e.message || e);
        /* 服务端错误码优先翻成本地化人话；映射不到就原样透出后台真因，
           绝不退化成一句无信息量的「操作失败」，也绝不吞掉原始串。 */
        var key = authErrorKey(raw);
        if (key) return t(key, AUTH_ERROR_FALLBACK[key]);
        return raw;
    }

    /* ---------- 初始化 ----------
       不依赖 IPC 是否存在；DOM 未就绪时等 DOMContentLoaded（动态脚本
       可能被提前注入），保证 onclick 一定绑上。 */
    function init() {
        entry = document.getElementById('accountEntryBtn');
        if (!entry) return;
        entry.onclick = function () { isOpen() ? hide() : show(); };
        window.addEventListener('resize', function () {
            if (isOpen()) { position(); syncThemeWrap(); }
            /* 滑块面板的缩放比重测统一走这里（面板自己不注册监听，见 renderCaptcha） */
            for (var r = 0; r < captchaResizeHooks.length; r++) captchaResizeHooks[r]();
        });
        document.addEventListener('keydown', function (e) {
            if (e.key !== 'Escape') return;
            /* 滑块面板是模态层：Esc 必须【只取消滑块】。旧实现直接 hideModal() 关掉
               整个登录弹框，用户已填的用户名/密码/邮箱/验证码全部丢失 —— 而面板上
               明明有「取消」按钮，Esc 却比它更暴力，属于不一致。 */
            if (captchaPending) { onCaptchaCancel(); return; }
            /* 登录弹框优先：它盖在弹层之上 */
            if (isModalOpen()) hideModal();
            else if (isOpen()) hide();
        });
        document.addEventListener('i18n:localeChanged', function () {
            renderCard();
            /* 弹层：文案已挂 data-i18n，由 i18n 引擎的 document 级重译统一刷新；
               这里只负责【动态文本】（昵称/余额/默认「已登录」）与 aria-label，
               并按新宽度重新定位。弹层【保持打开】，不再收起。
               旧实现 hide() + view=null 的结果是：用户切回中文后弹层要么被关掉、
               要么（view 未清时）带着旧语言文案直到登录态翻转 —— 即用户报障的
               「切回中文这块没改回来」。 */
            if (popover) {
                popover.setAttribute('aria-label', t('account.entry', '登录'));
                if (isOpen()) { refreshView(); position(); syncThemeWrap(); }
            }
            if (modal) modal.setAttribute('aria-label', t('account.entry', '登录'));
            /* 登录弹框是表单：语言切换时输入内容按 lang 属性变化重建会清空用户
               正在输入的内容，故仅在【未打开】时清掉缓存，下次打开按新语言渲染；
               正打开时只刷新非输入类文案（标语/提交按钮/标签）。 */
            if (isModalOpen()) refreshAuthLabels();
        });
        refreshStatus();
        setInterval(refreshStatus, 60000);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();

    // 暴露给控制台/测试，不含任何凭据。
    window.GourdAccount = {
        status: refreshStatus, show: show, hide: hide,
        showAuth: showAuthModal, hideAuth: hideModal,
        state: function () { return state; }
    };
})();
