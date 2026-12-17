/* ===== app-skill-picker.js =====
   对话内技能二级面板（2026-12-17）。

   【为什么从「直开 / 补全」改成二级面板】
   用户拍板：技能选择要和连接器一样做成二级页面（+ 菜单 → 技能 → 面板），同时
   **保留 `/` 快捷触发**。原先「+ → 技能」只是往输入框插一个 `/` 再弹补全面板，
   两个入口形态不一致，且面板与连接器面板的交互（搜索 / 管理入口 / 键盘）各写一份。

   语义（关键，勿改）：
   - 面板只**挂 chip**（addSkillChip，与 `/` 补全选中技能同一个函数），不改输入框文本：
     展示名可见、真实 id 藏在 data-skill-id、发送时由 app-streaming 注入 `/id ` 前缀。
   - 已挂的技能在面板里高亮（picked），但**仍可点**：重复挂卡由 addSkillChip 自己拒，
     不做成点了没反应的死行。
   - 面板**不关闭**：可连选多个技能（与连接器面板同款勾选体验）。
   - 清单与 `/` 补全**同一个数据源**（内核 /web/chat/hints 的 `type === 'skill'`），
     渲染交给公共层 GourdComposerKit.renderSkillOptions —— 定时任务页复用同一份。

   宿主：欢迎页 #welcomeSkillPanel / 对话页 #chatSkillPanel（chat.html），
   触发器 #welcomeSkillBtn / #chatSkillBtn（`.plus-submenu-trigger`）。
   开合与定位由 app-ui.js 的 plus-submenu 协议统一负责（本文件不自己摆位置）。 */
(function () {
    'use strict';

    var skills = null;      // null = 还没拉过；[] = 拉到了但一个都没有
    var loading = false;

    function kit() { return window.GourdComposerKit; }

    /* ⚠ 【codereview 2026-12-17 · P0】本页的委托全部挂在 document 上、按**类名**匹配，
       而定时任务页的二级面板为了复用同一套样式与渲染，带了**完全相同**的
       `.plus-submenu-skills` / `.skill-pick-option` / `.skill-submenu-list` 类名
       （见 app-automation.js 的 #autoSkillPanel）。两页同处一个文档，于是：
         · 在定时任务表单里打字搜技能 → 本页的 input 委托被触发，用**聊天页的**技能
           缓存与**聊天输入框的** chip 状态重画任务面板；
         · 在定时任务表单里点技能行 → 本页的 click 委托被触发，把 chip 挂到
           **聊天输入框**上（用户明明点的是定时任务）。
       统一用这道闸把任务级 DOM 排除在外；任务级面板由 app-automation.js 自己处理。 */
    function isTaskLevel(el) {
        /* 【codereview 2026-12-17 · P0】`el` 是 jQuery 委托回调里的 `this` —— **原生 DOM
           元素**，不是 jQuery 对象。`Element.closest()` 按规范返回 `Element` 或 `null`，
           两者都没有 `.length`。原写法 `el.closest('#autoPlusWrap').length` 两个方向同时坏：
             · 聊天页元素（closest 返回 null）→ 读 `null.length` 抛 TypeError，委托当场中断，
               技能面板的搜索 / 键盘导航 / 点选挂 chip **全部静默失效**；
             · 任务页元素（closest 返回 Element）→ `element.length` 是 undefined → 恒 false，
               这道闸形同虚设，聊天页会用会话状态重画任务面板。
           判据只有这一份（三处 picker 共用同一写法），故只在这里改一处。 */
        return !!(el && el.closest && el.closest('#autoPlusWrap'));
    }

    // 当前面板属于哪个输入框（由触发器所在的 plus-menu-wrap 决定）
    /* 【codereview 2026-12-17 · P2】未知面板 id 必须返回 null，不能默认落到 chatInput：
       旧写法的 else 分支把**任何**非 welcome 面板都映射到聊天输入框，将来加第三个宿主（或任务页
       误用本模块）时，chip 会静默挂到聊天输入框上。调用方两处都已有 null 守卫（attachedIds 与
       click 的 `!inputEl` 判定），返回 null 是安全的。 */
    function inputFor($panel) {
        var id = $panel.attr('id');
        if (id === 'welcomeSkillPanel') {
            return typeof welcomeInput !== 'undefined' ? welcomeInput : document.getElementById('welcomeInput');
        }
        if (id === 'chatSkillPanel') {
            return typeof chatInput !== 'undefined' ? chatInput : document.getElementById('chatInput');
        }
        return null;
    }

    function attachedIds(inputEl) {
        if (!inputEl || typeof window.getSkillChipIds !== 'function') return [];
        return window.getSkillChipIds(inputEl) || [];
    }

    function renderPanel($panel) {
        if (!$panel || !$panel.length || !kit()) return;
        var $list = $panel.find('.skill-submenu-list');
        if (!$list.length) return;
        $list.html(kit().renderSkillOptions({
            skills: skills || [],
            attached: attachedIds(inputFor($panel)),
            query: $panel.find('.plus-submenu-search-input').val() || '',
            loading: skills === null && loading,
            emptyKey: 'app.skill_pick_empty'
        }));
    }

    function renderAll() {
        $('#welcomeSkillPanel, #chatSkillPanel').each(function () { renderPanel($(this)); });
    }

    function loadSkills() {
        if (!kit() || loading) return;
        loading = true;
        kit().loadSkillHints(function (rows) {
            skills = rows;
            loading = false;
            renderAll();
        });
    }

    /* ===== DOM 绑定 ===== */

    function bindUI() {
        // 面板展开：每次都重新拉清单（技能安装/启停后无需刷新页面），先按缓存画一遍避免闪空
        $(document).on('plus:submenu-open', function (e, panelId) {
            if (panelId !== 'welcomeSkillPanel' && panelId !== 'chatSkillPanel') return;
            var $panel = $('#' + panelId);
            renderPanel($panel);
            loadSkills();
        });

        // 搜索：只重画所属面板（任务级面板由 app-automation.js 自己处理，见 isTaskLevel）
        $(document).on('input', '.plus-submenu-skills .plus-submenu-search-input', function () {
            if (isTaskLevel(this)) return;
            renderPanel($(this).closest('.plus-submenu'));
            if (typeof window.repositionPlusSubmenus === 'function') window.repositionPlusSubmenus();
        });

        // 键盘：Enter 选第一个 / ↓ 聚焦第一个（与连接器面板同款）
        $(document).on('keydown', '.plus-submenu-skills .plus-submenu-search-input', function (e) {
            if (isTaskLevel(this)) return;
            if (e.key !== 'ArrowDown' && e.key !== 'Enter') return;
            e.preventDefault();
            var $first = $(this).closest('.plus-submenu').find('.skill-pick-option').first();
            if (!$first.length) return;
            if (e.key === 'Enter') $first.trigger('click');
            else $first.trigger('focus');
        });
        $(document).on('keydown', '.plus-submenu-skills .skill-pick-option', function (e) {
            if (isTaskLevel(this)) return;
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            var $items = $(this).closest('.skill-submenu-list').find('.skill-pick-option');
            var index = $items.index(this) + (e.key === 'ArrowDown' ? 1 : -1);
            if (index < 0) $(this).closest('.plus-submenu').find('.plus-submenu-search-input').trigger('focus');
            else $items.eq(Math.min(index, $items.length - 1)).trigger('focus');
        });

        // 点技能行 → 挂 chip（面板保持打开，可连选）
        $(document).on('click', '.plus-submenu-skills .skill-pick-option', function (e) {
            if (isTaskLevel(this)) return;
            e.stopPropagation();
            var $option = $(this);
            var $panel = $option.closest('.plus-submenu');
            var id = $option.attr('data-skill-id');
            var inputEl = inputFor($panel);
            if (!id || !inputEl || typeof window.addSkillChip !== 'function') return;
            window.addSkillChip(inputEl, {
                name: id,
                displayName: $option.attr('data-skill-name') || id
            });
            // 重画以刷新 picked 态（同一 id 的行保持焦点，键盘可连续操作）
            renderPanel($panel);
            var $same = $panel.find('.skill-pick-option').filter(function () {
                return $(this).attr('data-skill-id') === id;
            });
            if ($same.length) $same.trigger('focus');
        });
    }

    bindUI();

    document.addEventListener('i18n:localeChanged', function () {
        try { renderAll(); } catch (err) { console.error('[i18n] skill picker render failed:', err); }
    });

    window.GourdSkillPicker = {
        reload: loadSkills,
        render: renderAll
    };
})();
