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

   风险确认：打开**必须**过弹窗并勾选确认；关闭不需要确认。
   弹窗本体已收敛到公共层 GourdComposerKit.openComputerConfirm（2026-12-17）——
   定时任务页的电脑控制开关复用同一份，两页不再各写一份确认框。 */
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

    /* ⚠ 必须排除定时任务页的 `#autoComputerSelector`：它为了复用聊天页样式，带了
       **完全相同**的 `.computer-selector` / `.computer-selector-current` / `.computer-label`
       类名，而本页的 render() 与点击委托都是 document 级按类名匹配的。不排除的话：
         · 聊天页每次 render() 都会用**聊天会话的**开关状态覆盖任务级开关的显示；
         · 点任务级开关会连带触发本页的 openConfirm() → apply(true) → 把
           `computerUse=true` 落盘到**当前聊天会话**（用户只想给某个定时任务开电脑控制，
           结果当前对话也交出了键鼠）。 */
    function isTaskLevel(el) {
        /* 【codereview 2026-12-17 · P0】`el` 是 jQuery 回调里的 `this` —— 原生 DOM 元素。
           `Element.closest()` 返回 `Element` 或 `null`，都没有 `.length`：聊天页元素上
           读 `null.length` 抛 TypeError（电脑控制开关点不动，永远走不到 openConfirm），
           任务页元素上恒为 false（聊天会话状态会覆盖任务级开关的显示）。 */
        return !!(el && el.closest && el.closest('#autoComputerSelector'));
    }

    function render() {
        var labelKey = enabled ? 'app.computer_on' : 'app.computer_off';
        $('.computer-selector').each(function () {
            if (isTaskLevel(this)) return; // 任务级开关由 app-automation.js 自己画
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

    /* ===== 打开前的风险确认 =====

       弹窗本体已收敛到公共层 GourdComposerKit.openComputerConfirm（聊天页开关与定时任务页
       开关共用同一份）：三条风险 + 必须勾选才可点 + layer 不可用时降级到 layConfirm，
       绝不静默开启。本文件只保留「会话级」的开关语义与落盘。 */
    function openConfirm() {
        if (window.GourdComposerKit && typeof window.GourdComposerKit.openComputerConfirm === 'function') {
            window.GourdComposerKit.openComputerConfirm(function () { apply(true); });
            return;
        }
        /* 公共层缺席（装载顺序被改坏）时绝不放行：宁可点不动，也不能没有确认就把键鼠交出去。 */
        console.error('[computer] GourdComposerKit 不可用，拒绝静默开启电脑控制');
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
            // 任务级开关（#autoComputerSelector）走 app-automation.js 自己的处理：
            // 它持有的是表单态，不是会话态，绝不能由这里改聊天会话。
            if (isTaskLevel(this)) return;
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
        // opts 透传：定时任务『按任务设置套用』传 { force: true, silent: true }（同 setMode 口径）。
        setEnabled: function (on, opts) { apply(on, opts); },
        currentSessionId: currentSessionId,
        enabledForSession: enabledForSession,
        applyServerState: applyServerState,
        onSessionSwitch: onSessionSwitch
    };
})();
