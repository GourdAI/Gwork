/**
 * app-settings-general.js — 通用设置模块
 *
 * 依赖：layui.js（jQuery）
 * 交互模式：触发即生效并持久化（无需手动保存）
 */
(function () {
    'use strict';

    function showToast(msg, type) {
        if (typeof window.showToast === 'function') {
            window.showToast(msg, type === 'error' ? 'error' : 'success');
        } else {
            layAlert(msg);
        }
    }

    // 解析数字字符串（支持千位分隔符 _ 和 ,，用于兼容旧数据）
    function parseNumStr(s) {
        if (!s) return null;
        var n = parseInt(s.replace(/[, _]/g, ''), 10);
        return isNaN(n) ? null : n;
    }

    // =========================================================
    // 防抖定时器（用于数字输入框，避免频繁请求）
    // =========================================================
    var saveDebounceTimer = null;
    var isSaving = false;
    var savePending = false; // 保存进行中又收到保存请求时挂起，完成后补发，避免开关状态丢失

    /**
     * 触发保存请求
     * @param {boolean} immediate 是否立即执行（跳过防抖）
     *
     * 注意：表单快照一律在 doSave 真正发请求的瞬间收集，而不是在触发点提前捕获——
     * 否则防抖窗口内或并发挂起期间用户又改了值，会保存陈旧状态。
     */
    function saveGeneralSettings(immediate) {
        if (!immediate) {
            // 防抖：500ms 内重复触发则重置定时器
            clearTimeout(saveDebounceTimer);
            saveDebounceTimer = setTimeout(function () {
                doSave();
            }, 500);
            return;
        }
        doSave();
    }

    function collectFormPayload() {
        return {
            historyWindowSize: parseNumStr($('#generalHistoryWindowSize').val().trim()),
            compressionRatio: (function () {
                var v = parseNumStr($('#generalCompressionRatio').val().trim());
                return (v != null && v >= 1 && v <= 100) ? v : null;
            })(),
            compressionTargetRatio: (function () {
                var v = parseNumStr($('#generalCompressionTargetRatio').val().trim());
                return (v != null && v >= 10 && v <= 95) ? v : null;
            })(),
            compressionReservedOutputTokens: (function () {
                var v = parseNumStr($('#generalCompressionReservedOutputTokens').val().trim());
                return (v != null && v >= 1000) ? v : null;
            })(),
            intentChainEnabled: $('#generalIntentChainEnabled').is(':checked'),
            // 技能清单预算两旋钮：越界一律传 null（= 不修改），让后端回落默认值。
            // 不在前端钳制：后端 SkillListingPolicy.normalizeFraction 是单一真源，
            // 两边各钳一次会出现「页面显示的值」与「实际生效的值」不一致。
            skillListingBudgetFraction: (function () {
                var v = parseNumStr($('#generalSkillListingBudgetFraction').val().trim());
                return (v != null && v >= 1 && v <= 10) ? v : null;
            })(),
            skillListingMaxDescChars: (function () {
                var v = parseNumStr($('#generalSkillListingMaxDescChars').val().trim());
                return (v != null && v >= 16 && v <= 8192) ? v : null;
            })(),
            apiRetries: parseNumStr($('#generalApiRetries').val().trim()),
            mcpRetries: parseNumStr($('#generalMcpRetries').val().trim()),
            modelRetries: parseNumStr($('#generalModelRetries').val().trim()),
            // 助手名称：输入框始终回显当前设置值，故每次保存原样回传是幂等的；
            // 空串 → null（后端 double_option 语义 = 清空回默认 GWork）。
            assistantName: (function () {
                var v = $('#generalAssistantName').val();
                v = (v == null) ? '' : String(v).trim();
                return v ? v : null;
            })()
        };
    }

    function doSave() {
        if (isSaving) { savePending = true; return; } // 防止并发请求；完成后补发（重新收集最新值）
        isSaving = true;

        var bodyObj = collectFormPayload(); // 发请求瞬间收集，避免陈旧快照
        $.ajax({ url: '/web/settings/general/save', method: 'POST', data: JSON.stringify(bodyObj), contentType: 'application/json', dataType: 'json' })
            .done(function (resp) {
                // 内核在 settings.json 损坏/写入失败时返回 HTTP 200 + code 500：
                // 不检查的话页面上每个数值都显示已保存，重启后全部回退。
                if (resp && resp.code !== 200) {
                    showToast((resp.msg || resp.message) || '设置保存失败：本次修改未落盘', 'error');
                    console.error('[Settings] Save refused:', resp);
                } else if (typeof window.refreshAssistantIdentity === 'function') {
                    // 落盘成功才刷聊天页身份头：名称缓存 + 已渲染行即时更新
                    window.refreshAssistantIdentity(bodyObj.assistantName);
                }
            })
            .fail(function (jqXHR) {
                showToast('设置保存失败', 'error');
                console.error('[Settings] Save failed:', jqXHR.status, jqXHR.responseText);
            })
            .always(function () {
                isSaving = false;
                if (savePending) {
                    savePending = false;
                    saveGeneralSettings(true); // 补发被挂起的保存
                }
            });
    }

    // ===== 开关类（switch）：变化即保存（即时，无防抖）=====
    // 自定义 .toggle-switch 样式的原生 checkbox 既不在 .layui-form 容器内、也没有
    // lay-filter 属性，layui 不会渲染它们，form.on('switch(...)') 事件永不触发
    // （此前 bug 根因：关闭开关后根本没有发起保存）。改用原生 change 事件委托。
    // 注：明暗模式与主题在外观设置（app-settings-appearance.js）。
    $(document).on('change', '#generalIntentChainEnabled', function () {
        saveGeneralSettings(true); // 即时保存
    });

    // ===== 界面语言：变化即保存（即时）=====
    var localeFormReady = false;
    function ensureLocaleFormReady(done) {
        if (localeFormReady && done) { done(); return; }
        layui.use('form', function () {
            if (!localeFormReady) {
                localeFormReady = true;
                layui.form.on('select(generalLocale)', function (data) {
                    if (window.GourdI18n) GourdI18n.setLocale(data.value);
                    $.ajax({ url: '/web/settings/general/save', method: 'POST', data: JSON.stringify({ locale: data.value }), contentType: 'application/json', dataType: 'json' })
                        .done(function (resp) {
                            if (resp && resp.code !== 200) {
                                showToast((resp.msg || resp.message) || '语言设置保存失败', 'error');
                            }
                        });
                });
            }
            if (done) done();
        });
    }

    // ===== 数字输入框：input 事件 + 防抖 =====
    $(document).on('input', '#generalHistoryWindowSize, #generalCompressionRatio, #generalCompressionTargetRatio, #generalCompressionReservedOutputTokens, #generalModelRetries, #generalMcpRetries, #generalApiRetries, #generalSkillListingBudgetFraction, #generalSkillListingMaxDescChars, #generalAssistantName', function () {
        saveGeneralSettings(false); // 防抖保存
    });

    function loadGeneralSettings() {
        /* 语言：【本地 localStorage 为唯一真源】，只回显，绝不被后端值改写。
           【2026-11 用户报障】「第一次从这里点设置，没切语言，语言也被改成英文」。
           根因：内核 GeneralSettings.locale 的默认值是 "en"（config/mod.rs），
           只要 settings.json 里没显式写过 locale，GET /web/settings/general 就
           返回 "en"；而旧 loadGeneralSettings 拿到 d.locale 后无条件
           GourdI18n.setLocale(d.locale) —— 打开一次设置页，界面就被英文默认值
           覆盖，并把 "en" 写进了 localStorage，下次启动也是英文。
           界面语言的真源自始是 app-i18n.js 的 localStorage(gourd_ai_locale)：
           启动按它（或浏览器语言）选定，用户在 #generalLocale 下拉里切换时
           才显式 setLocale + 回写后端。后端 locale 仅作模型回复语言的提示，
           不是 UI 语言源，这里只用于校验下拉选项是否有效。 */
        var currentLocale = (window.GourdI18n && GourdI18n.getLocale()) || 'zh-CN';
        ensureLocaleFormReady(function () {
            $('#generalLocale').val(currentLocale);
            layui.form.render('select');
        });
        $.get('/web/settings/general', function (resp) {
            if (resp.code === 200 && resp.data) {
                var d = resp.data;
                $('#generalHistoryWindowSize').val(d.historyWindowSize != null ? d.historyWindowSize : '');
                $('#generalCompressionRatio').val(d.compressionRatio != null ? d.compressionRatio : '');
                $('#generalCompressionTargetRatio').val(d.compressionTargetRatio != null ? d.compressionTargetRatio : '');
                $('#generalCompressionReservedOutputTokens').val(d.compressionReservedOutputTokens != null ? d.compressionReservedOutputTokens : '');
                $('#generalIntentChainEnabled').prop('checked', d.intentChainEnabled !== false);
                $('#generalSkillListingBudgetFraction').val(d.skillListingBudgetFraction != null ? d.skillListingBudgetFraction : '');
                $('#generalSkillListingMaxDescChars').val(d.skillListingMaxDescChars != null ? d.skillListingMaxDescChars : '');
                $('#generalApiRetries').val(d.apiRetries != null ? d.apiRetries : '');
                $('#generalMcpRetries').val(d.mcpRetries != null ? d.mcpRetries : '');
                $('#generalModelRetries').val(d.modelRetries != null ? d.modelRetries : '');
                $('#generalAssistantName').val(d.assistantName != null ? d.assistantName : '');
                /* 不再用 d.locale 调 setLocale（见函数头注释）。 */
            }
        }).fail(function () { console.error('[Settings] Failed to load general settings'); });
    }

    window._settingsGeneral = {
        load: loadGeneralSettings,
        save: saveGeneralSettings
    };
})();