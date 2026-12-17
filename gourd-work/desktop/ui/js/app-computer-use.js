/* ===== app-computer-use.js =====
   电脑控制（Computer Use）会话级开关——输入框下方的工具条里那个图标。

   为什么单独一个文件而不是塞进 app-access-mode.js：
   访问档位是「内核跑命令的权限」，电脑控制是「内核能不能看用户的屏幕、动用户的
   键鼠」。两者的风险模型完全不同（前者炸的是工作区，后者炸的是整台机器），
   所以：开关独立、确认弹窗独立、默认都是关，但**电脑控制不跟随完全访问档位**
   ——切成完全访问不会顺带把键鼠交出去，反之亦然。

   会话语义（与 access-mode 同口径，勿改）：
   - 开关随会话走；新建会话一律回到「关」。刻意**不**通过 inheritSelectionToSession
     继承——继承会让「新建对话」默认就能点用户的屏幕。
   - 同一会话重新打开保持原状态：优先本端缓存（sessionStateMap），缓存缺失由
     /web/chat/models?sessionId= 的 computerUse 回显。

   对接接口：
   - POST /web/chat/computer/select  表单 { sessionId, computerUse } → { code:200, data:bool }
     关闭时后端同时清空该会话的截图注册表并释放所有按住的键/鼠标键。
   - GET  /web/chat/models  data.computerUse 初始化回显。

   风险确认：打开**必须**过弹窗并勾选确认（与「完全访问」同范式，复用 layer +
   kd-layer skin + .access-confirm 样式族）；关闭不需要确认。 */
(function () {
    'use strict';

    var SELECT_URL = '/web/chat/computer/select';
    var MODELS_URL = '/web/chat/models';

    // 当前会话生效状态（内存真源）
    var enabled = false;
    // 状态所属会话 id（切会话时按此判定）
    var currentSession = '';
    // 会话级缓存 { sessionId: bool }
    var sessionStateMap = {};

    function t(key) {
        if (window.GourdI18n && typeof window.GourdI18n.t === 'function') return window.GourdI18n.t(key);
        return key;
    }

    function esc(s) {
        if (typeof window.escapeHtml === 'function') return window.escapeHtml(s);
        return String(s);
    }

    function currentSessionId() {
        if (typeof window.SESSION_ID === 'string' && window.SESSION_ID) return window.SESSION_ID;
        if (typeof window.activeSessionId === 'string' && window.activeSessionId) return window.activeSessionId;
        return '';
    }

    // 某会话的生效状态（供外部读取；只读缓存，不发请求）
    function enabledForSession(sessionId) {
        if (!sessionId) return enabled;
        if (sessionId === currentSession) return enabled;
        return sessionStateMap[sessionId] === true;
    }

    /* ===== 渲染 ===== */

    function render() {
        var labelKey = enabled ? 'app.computer_on' : 'app.computer_off';
        $('.computer-selector').each(function () {
            var $sel = $(this);
            $sel.toggleClass('is-on', enabled);
            // data-i18n 同步改写：否则语言切换时 translateDOM 会把 label 翻回另一个状态文案
            $sel.find('.computer-label').attr('data-i18n', labelKey).text(t(labelKey));
            /* aria-pressed 必须挂在【按钮】上：chat.html 里 aria-pressed 初始值就在
               .computer-selector-current（<button>）上，旧实现写到外层 <div> 上——
               外层是无 role 的普通容器（ARIA 无效），而按钮上的值永远停在 "false"，
               读屏在「已开启」时仍然播报「未按下」。 */
            $sel.find('.computer-selector-current').attr('aria-pressed', enabled ? 'true' : 'false');
        });
    }

    /* ===== 切换 ===== */

    function showToast(on) {
        if (typeof window.showToast !== 'function') return;
        window.showToast(t(on ? 'app.computer_toast_on' : 'app.computer_toast_off'), on ? 'warning' : 'success');
    }

    function apply(on, opts) {
        opts = opts || {};
        var prev = enabled;
        var next = (on === true);
        if (next === prev && !opts.force) {
            render();
            return;
        }
        enabled = next;
        currentSession = currentSessionId();
        if (currentSession) sessionStateMap[currentSession] = next;
        render();
        if (!opts.silent) showToast(next);

        var session = currentSession;
        if (!session) return;
        var target = next;
        $.ajax({
            url: SELECT_URL,
            type: 'POST',
            // 与其它选择器同一归属口径：缺头时会话上下文落到全局根，而 input 带
            // X-Session-Cwd 绑定项目根 → 两份 context.json，开关回显与实际门控不一致。
            headers: (typeof window.sessionCwdHeaders === 'function') ? window.sessionCwdHeaders(session) : {},
            data: { sessionId: session, computerUse: target ? 'true' : 'false' }
        })
            .done(function (resp) {
                if (resp && resp.code === 200) return;
                rollback();
            })
            .fail(function (err) {
                console.error('[computer] select failed:', err && err.status);
                rollback();
            });

        function rollback() {
            // 仅在「用户没有继续改动」时回滚，避免覆盖更新的选择
            if (enabled === target && currentSession === session) {
                enabled = prev;
                if (session) sessionStateMap[session] = prev;
                render();
            }
            if (typeof window.showToast === 'function') window.showToast(t('app.computer_failed'), 'error');
        }
    }

    /* ===== 打开前的风险确认（复用 layer + kd-layer，与「完全访问」同范式） ===== */

    function getLayer() {
        if (window.layer) return window.layer;
        if (window.layui && window.layui.layer) return window.layui.layer;
        return null;
    }

    var RISK_ICONS = {
        screen: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
        click: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 4l7.07 17 2.51-7.39L21 11.07z"/></svg>',
        key: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="6" y1="9" x2="6.01" y2="9"/><line x1="10" y1="9" x2="10.01" y2="9"/><line x1="14" y1="9" x2="14.01" y2="9"/><line x1="18" y1="9" x2="18.01" y2="9"/><line x1="7" y1="15" x2="17" y2="15"/></svg>'
    };

    // 弹窗左上角的警示徽标（标题旁的语义锚点：一眼看出这是「交出键鼠」级别的授权）
    var BADGE_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';

    function riskItemHtml(kind) {
        var nameKey = 'app.computer_risk_' + kind;
        var descKey = nameKey + '_desc';
        return '<div class="access-risk-item">'
            + '<span class="access-risk-icon">' + (RISK_ICONS[kind] || '') + '</span>'
            + '<div class="access-risk-body">'
            + '<div class="access-risk-name" data-i18n="' + nameKey + '">' + esc(t(nameKey)) + '</div>'
            + '<div class="access-risk-desc" data-i18n="' + descKey + '">' + esc(t(descKey)) + '</div>'
            + '</div></div>';
    }

    function openConfirm() {
        var layer = getLayer();
        if (!layer) {
            /* 极端兜底（layer 未就绪）：降级为应用内通用确认框（与「完全访问」openFullConfirm 同范式）。
               【为什么不能只写控制台】全端已禁 toast（app-base.js showToast 只写控制台），
               原实现走 window.showToast 报错 → 界面上什么都没有 = 用户点了按钮毫无反应的死按钮。
               底线不变：仍然必须过一道确认才允许打开，绝不静默开启。 */
            if (typeof window.layConfirm === 'function') {
                window.layConfirm(t('app.computer_confirm_title') + '\n' + t('app.computer_ack'), function () { apply(true); });
            } else {
                console.error('[computer] layer 与 layConfirm 均不可用，拒绝静默开启电脑控制');
            }
            return;
        }

        var html = '<div class="access-confirm">'
            + '<div class="access-confirm-head">'
            + '<span class="access-confirm-badge">' + BADGE_ICON + '</span>'
            + '<div class="access-confirm-heading">'
            + '<div class="access-confirm-title" data-i18n="app.computer_confirm_title">' + esc(t('app.computer_confirm_title')) + '</div>'
            + '<div class="access-confirm-desc" data-i18n="app.computer_confirm_desc">' + esc(t('app.computer_confirm_desc')) + '</div>'
            + '</div></div>'
            + '<div class="access-risk-list">'
            + riskItemHtml('screen')
            + riskItemHtml('click')
            + riskItemHtml('key')
            + '</div>'
            + '<label class="access-ack">'
            + '<input type="checkbox" class="access-ack-checkbox"/>'
            + '<span class="access-ack-box" aria-hidden="true"></span>'
            + '<span class="access-ack-text" data-i18n="app.computer_ack">' + esc(t('app.computer_ack')) + '</span>'
            + '</label>'
            + '<div class="access-confirm-btns">'
            + '<button class="kd-btn access-cancel-btn" data-i18n="app.computer_cancel">' + esc(t('app.computer_cancel')) + '</button>'
            + '<button class="kd-btn access-allow-btn" disabled>'
            + '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>'
            + '<span data-i18n="app.computer_allow">' + esc(t('app.computer_allow')) + '</span></button>'
            + '</div>'
            + '</div>';

        var idx = layer.open({
            type: 1,
            content: html,
            title: false,
            closeBtn: 0,
            shade: 0.3,
            shadeClose: false,
            skin: 'kd-layer',
            area: 'auto',
            success: function (layero) {
                var $ack = layero.find('.access-ack-checkbox');
                var $allow = layero.find('.access-allow-btn');
                var $ackRow = layero.find('.access-ack');
                // 未勾选风险确认时按钮保持 ghost 禁用态；勾选后才亮起为危险实底
                $ack.on('change', function () {
                    $allow.prop('disabled', !this.checked);
                    $ackRow.toggleClass('is-checked', this.checked);
                });
                $allow.on('click', function () {
                    if ($ack.length && !$ack.prop('checked')) return;
                    layer.close(idx);
                    apply(true);
                });
                layero.find('.access-cancel-btn').on('click', function () { layer.close(idx); });
            }
        });
    }

    /* ===== 会话联动 ===== */

    // 后端回填入口：由 app-history.js 的 refreshSessionModel 在同一响应里调用。
    // 已有本端认知时不覆盖：本地选择可能刚发生而持久化尚在途中。
    function applyServerState(sessionId, on) {
        if (!sessionId) return;
        if (typeof on !== 'boolean') return;
        if (sessionStateMap[sessionId] !== undefined) return;
        sessionStateMap[sessionId] = on;
        if (sessionId === currentSessionId() && currentSession === sessionId) {
            enabled = on;
            render();
        }
    }

    // 初始化回显（兜底路径）：仅当本端完全没有该会话认知时才发独立请求。
    function fetchSessionState(sessionId) {
        if (!sessionId) return;
        setTimeout(function () {
            if (!sessionId || sessionStateMap[sessionId] !== undefined) return; // 已被回填
            if (sessionId !== currentSessionId()) return;                       // 用户已切走
            var doFetch = function () {
                $.get(MODELS_URL + '?sessionId=' + encodeURIComponent(sessionId), function (resp) {
                    if (!resp || resp.code !== 200 || !resp.data) return;
                    applyServerState(sessionId, resp.data.computerUse === true);
                }).fail(function () { /* 回显失败保持关闭——默认必须安全 */ });
            };
            if (typeof window.__whenBackendReady === 'function') window.__whenBackendReady(doFetch);
            else doFetch();
        }, 120);
    }

    function onSessionSwitch(sessionId) {
        sessionId = sessionId || currentSessionId();
        currentSession = sessionId;
        if (sessionId && sessionStateMap[sessionId] !== undefined) {
            enabled = sessionStateMap[sessionId] === true;
        } else {
            // 新会话（或本端未缓存的会话）：一律从「关」起步。
            // 刻意不继承上一会话的开启态——满足「新会话默认关闭」。
            enabled = false;
            fetchSessionState(sessionId);
        }
        render();
    }

    function hookSetActiveSession() {
        var orig = window.setActiveSession;
        if (typeof orig !== 'function') return;
        window.setActiveSession = function (sid) {
            var ret = orig.apply(this, arguments);
            try { onSessionSwitch(sid); } catch (e) { console.error('[computer] session switch hook failed:', e); }
            return ret;
        };
    }

    /* ===== DOM 绑定 ===== */

    function bindUI() {
        // 两处宿主（欢迎页 / 对话页）都是同一个按钮：点一下切状态。
        // 打开要走确认弹窗；关闭直接生效（关掉永远不该有摩擦）。
        $(document).on('click', '.computer-selector-current', function (e) {
            e.stopPropagation();
            if (enabled) { apply(false); return; }
            openConfirm();
        });
    }

    /* ===== 引导 ===== */

    function init() {
        currentSession = currentSessionId();
        render();
        if (!currentSession || sessionStateMap[currentSession] === undefined) fetchSessionState(currentSession);
    }

    bindUI();
    hookSetActiveSession();

    document.addEventListener('i18n:localeChanged', function () {
        try { render(); } catch (err) { console.error('[i18n] computer use render failed:', err); }
    });

    (function boot() {
        function start() { init(); }
        function whenI18nReady(fn) {
            if (window.GourdI18n && typeof window.GourdI18n.whenReady === 'function') {
                window.GourdI18n.whenReady(fn);
            } else fn();
        }
        whenI18nReady(function () {
            if (typeof window.__whenBackendReady === 'function') window.__whenBackendReady(start);
            else start();
        });
    })();

    window.GourdComputerUse = {
        init: init,
        isEnabled: function () { return enabled; },
        // 程序化切换（不弹确认——确认只拦截用户从 UI 打开；程序化关闭随时允许）
        setEnabled: function (on) { apply(on); },
        currentSessionId: currentSessionId,
        enabledForSession: enabledForSession,
        applyServerState: applyServerState,
        onSessionSwitch: onSessionSwitch
    };
})();
