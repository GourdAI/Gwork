// ===== app-scheduled-schedule.js =====
// 定时任务调度的**纯函数层**（无 DOM / 无 jQuery，浏览器与 node 契约测试共用一份）。
//
// 【为什么抽出来（2026-12-23）】
// 桌面端此前在 app-automation.js 里「直接把界面选的时间写进 cron」——
// 而内核是按 **UTC** 解释 cron 的（与移动端 utils/scheduled-schedule.ts 同一口径，移动端一直显式做
// 本地→UTC 换算）。于是桌面「每天 09:00」在东八区实际 17:00 才触发。
// 换算本身必须可单测（跨零点时**星期位也要跟着换**，否则「每周一 02:00」会漂到上周日），
// 塞在满是 jQuery 的页面脚本里没法测 —— 故与移动端同构：纯函数单独成文件。
//
// 【三条硬规则】
// 1) 界面时间/星期一律是**本地**语义；落盘的 cron 一律是 **UTC** 语义；换算只在本文件做。
// 2) 「间隔」必须能被 cron **精确**表达才允许落盘：
//    分钟位步进（形如 `0 */N * ? * DOW`）的含义是「每小时内的第 0,N,2N… 分」，
//    只有 60 % N === 0 才是真正的「每 N 分钟」；N > 60 时分钟位直接退化成「每小时」
//    （实测 `0 */90 * ? * *` 与 `0 */120 * ? * *` 都是每小时）。
//    小时位步进同理只有 24 % H === 0 才精确（实测 `0 0 */5 ? * *` 会出现 5,5,5,5,4 的间隔）。
//    不能精确表达的间隔**宁可拒绝保存**，绝不悄悄落一个频率不对的表达式
//    （此前用户看到的「频率不对」正是它）。
// 3) 反解析只回填**能精确表达**的形态；无法精确表达的旧表达式原样留在「Cron 表达式」页签里，
//    用户不碰就不会被改写 —— 存量任务不做任何静默迁移。
//
// ⚠️ 本文件里凡是要写出 cron 字面量的注释，一律用 `//` 行注释：
//    块注释里出现 `*/` 会把注释提前截断（踩过一次，模块直接语法错误）。

(function (root) {
    'use strict';

    /* ---------------- 本地 ⇄ UTC 时刻 ---------------- */

    /** "HH:MM" → 本地当日分钟数；非法返回 -1 */
    function parseHm(hm) {
        if (typeof hm !== 'string') return -1;
        var idx = hm.indexOf(':');
        if (idx <= 0) return -1;
        var h = parseInt(hm.substring(0, idx), 10);
        var m = parseInt(hm.substring(idx + 1), 10);
        if (isNaN(h) || isNaN(m)) return -1;
        if (h < 0 || h > 23 || m < 0 || m > 59) return -1;
        return h * 60 + m;
    }

    /** 分钟数（可越界）→ "HH:MM"（按 24h 回绕） */
    function formatHm(total) {
        var t = ((total % 1440) + 1440) % 1440;
        var h = Math.floor(t / 60);
        var m = t % 60;
        return (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
    }

    /** 本地相对 UTC 的偏移（分钟，东区为正）。与移动端同口径：取**当前**偏移。 */
    function localOffsetMinutes() {
        return -new Date().getTimezoneOffset();
    }

    /** 本地 "HH:MM" → UTC 当日分钟数；非法返回 -1 */
    function localHmToUtcMinutes(hm) {
        var local = parseHm(hm);
        if (local < 0) return -1;
        var utc = local - localOffsetMinutes();
        return ((utc % 1440) + 1440) % 1440;
    }

    /** UTC 当日分钟数 → 本地 "HH:MM" */
    function utcMinutesToLocalHm(utcMinutes) {
        return formatHm(utcMinutes + localOffsetMinutes());
    }

    /* ---------------- 星期换算 ----------------
       Quartz 星期号 1=SUN..7=SAT；JS getDay() 0=SUN..6=SAT；界面 1=MON..7=SUN。 */

    function jsDayToQuartz(day) { return day + 1; }
    function quartzDayToJs(q) { return q - 1; }
    /** 界面 1=MON..7=SUN → JS 0=SUN..6=SAT */
    function uiDayToJs(d) { return d === 7 ? 0 : d; }
    /** JS 0=SUN..6=SAT → 界面 1=MON..7=SUN */
    function jsDayToUi(d) { return d === 0 ? 7 : d; }

    /**
     * 「本地某天某时刻」落在 **UTC 的星期几**（Quartz 号）。
     * 2024-01-01 是周一（JS day=1），按「本地日 + 本地分钟」推 UTC 时刻再取星期。
     */
    function quartzDayOfLocalDay(localDayJs, localMinutes) {
        var base = new Date(2024, 0, 1, Math.floor(localMinutes / 60), localMinutes % 60, 0, 0);
        var d = new Date(base.getTime() + (localDayJs - 1) * 86400000);
        return jsDayToQuartz(d.getUTCDay());
    }

    /** 本地星期集合 + 本地时刻 → cron 星期字段（UTC 口径）；空集或全集 = 每天（'*'） */
    function utcDayFieldOf(localDaysJs, localMinutes) {
        var out = [];
        for (var i = 0; i < localDaysJs.length; i++) {
            var q = quartzDayOfLocalDay(localDaysJs[i], localMinutes);
            if (out.indexOf(q) < 0) out.push(q);
        }
        out.sort(function (a, b) { return a - b; });
        if (out.length === 0 || out.length === 7) return '*';
        return out.join(',');
    }

    /** cron 星期字段（UTC 口径）+ 本地时刻 → 本地星期集合（utcDayFieldOf 的逆，固定 localMinutes 时一一对应） */
    function localDaysOfQuartzField(dow, localMinutes) {
        if (!dow || dow === '*' || dow === '?') return [0, 1, 2, 3, 4, 5, 6];
        var items = dow.split(',');
        var out = [];
        for (var day = 0; day < 7; day++) {
            var q = quartzDayOfLocalDay(day, localMinutes);
            for (var i = 0; i < items.length; i++) {
                if (parseInt(items[i], 10) === q) { out.push(day); break; }
            }
        }
        return out;
    }

    /* ---------------- 间隔可精确表达性 ---------------- */

    // 该「每 N 分钟」能否被 cron **精确**表达。
    // · N < 60：分钟位步进（`0 */N * ? * DOW`）= 每小时内第 0,N,2N… 分 → 必须 60 % N === 0；
    // · N ≥ 60 且是 60 的整数倍：改用小时位步进（`0 0 */H ? * DOW`，H = N/60）→ 必须 24 % H === 0；
    // · 其余（7 / 45 / 90 / 100 / 300 分钟…）cron 表达不了「滚动每 N 分钟」，一律 false。
    function intervalIsExact(minutes) {
        if (typeof minutes !== 'number' || !isFinite(minutes)) return false;
        if (minutes <= 0 || Math.floor(minutes) !== minutes) return false;
        if (minutes < 60) return 60 % minutes === 0;
        if (minutes % 60 !== 0) return false;
        var hours = minutes / 60;
        return hours <= 24 && 24 % hours === 0;
    }

    /** 便于界面提示：当前能被精确表达的间隔清单（分钟） */
    function exactIntervalChoices() {
        return [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440];
    }

    /* ---------------- 组装（本地语义 → UTC cron） ---------------- */

    /** 每天/每周：本地时刻 + 本地星期集合 → UTC cron；非法返回 ''（调用方必须报错，不得退化成无 cron 的间隔任务） */
    function buildDailyCron(hm, localDaysJs) {
        var localMinutes = parseHm(hm);
        if (localMinutes < 0) return '';
        var utcMinutes = localHmToUtcMinutes(hm);
        if (utcMinutes < 0) return '';
        var dayField = utcDayFieldOf(localDaysJs || [], localMinutes);
        if (!dayField) return '';
        return '0 ' + (utcMinutes % 60) + ' ' + Math.floor(utcMinutes / 60) + ' ? * ' + dayField;
    }

    /**
     * 间隔：每 N 分钟 + 本地星期集合 → UTC cron；不能精确表达返回 ''。
     * 星期边界按**本地 00:00** 换算（与移动端同口径）。
     */
    function buildIntervalCron(minutes, localDaysJs) {
        if (!intervalIsExact(minutes)) return '';
        var dayField = utcDayFieldOf(localDaysJs || [], 0);
        if (!dayField) return '';
        if (minutes < 60) return '0 */' + minutes + ' * ? * ' + dayField;
        return '0 0 */' + (minutes / 60) + ' ? * ' + dayField;
    }

    /* ---------------- 反解析（UTC cron → 界面语义） ---------------- */

    function rawShape(cron) {
        return { mode: 'raw', hm: '', days: [], minutes: 0, raw: cron };
    }

    function isPlainInt(s, lo, hi) {
        if (!/^\d+$/.test(s)) return false;
        var n = parseInt(s, 10);
        return n >= lo && n <= hi;
    }

    /** 星期字段只接受 '*' / '?' / 1..7 的逗号列表，否则按 raw 处理（不猜） */
    function isSimpleDayField(dow) {
        if (dow === '*' || dow === '?') return true;
        var items = dow.split(',');
        for (var i = 0; i < items.length; i++) {
            if (!isPlainInt(items[i], 1, 7)) return false;
        }
        return true;
    }

    // cron → { mode, hm, days(JS 0=SUN..6=SAT), minutes, raw }
    //   mode = 'none'     空串：内核按 intervalMinutes 跑的纯间隔任务
    //          'daily'    `0 m h ? * DOW`（UTC）→ hm/days 已换算回**本地**
    //          'interval' `0 */N * ? * DOW`（新式分钟步进）或 `0 0 */H ? * DOW`（新式小时步进）
    //          'raw'      其它（含无法精确表达的旧间隔表达式）：原样交给「Cron 表达式」页签
    function parseCron(cron) {
        var trimmed = (cron || '').trim();
        if (!trimmed) return { mode: 'none', hm: '', days: [], minutes: 0, raw: '' };
        var parts = trimmed.split(/\s+/);
        if (parts.length !== 6 || parts[0] !== '0') return rawShape(trimmed);
        var min = parts[1], hour = parts[2], dom = parts[3], month = parts[4], dow = parts[5];
        if (month !== '*' && month !== '?') return rawShape(trimmed);
        if (dom !== '?' && dom !== '*') return rawShape(trimmed);
        if (!isSimpleDayField(dow)) return rawShape(trimmed);

        // 新式小时步进：`0 0 */H ? * DOW`（H 必须整除 24）
        if (min === '0' && hour.indexOf('*/') === 0) {
            var hs = hour.substring(2);
            if (!isPlainInt(hs, 1, 24) || !intervalIsExact(parseInt(hs, 10) * 60)) return rawShape(trimmed);
            return {
                mode: 'interval',
                hm: '',
                days: localDaysOfQuartzField(dow === '?' ? '*' : dow, 0),
                minutes: parseInt(hs, 10) * 60,
                raw: trimmed
            };
        }
        // 分钟步进：`0 */N * ? * DOW`（新）/ `0 */N * * DOW ?`（旧，`?` 在星期位）
        if (min.indexOf('*/') === 0 && hour === '*') {
            var ns = min.substring(2);
            if (!isPlainInt(ns, 1, 59) || !intervalIsExact(parseInt(ns, 10))) return rawShape(trimmed);
            var dayPart = (dow === '?') ? '*' : dow;
            return {
                mode: 'interval',
                hm: '',
                days: localDaysOfQuartzField(dayPart, 0),
                minutes: parseInt(ns, 10),
                raw: trimmed
            };
        }
        // 每天/每周：必须是「点」（列表 / 区间 / 步进一律交给 raw，不猜）
        if (!isPlainInt(min, 0, 59) || !isPlainInt(hour, 0, 23)) return rawShape(trimmed);
        var utcMinutes = parseInt(hour, 10) * 60 + parseInt(min, 10);
        var hm = utcMinutesToLocalHm(utcMinutes);
        return {
            mode: 'daily',
            hm: hm,
            days: localDaysOfQuartzField(dow === '?' ? '*' : dow, parseHm(hm)),
            minutes: 0,
            raw: trimmed
        };
    }

    var api = {
        parseHm: parseHm,
        formatHm: formatHm,
        localOffsetMinutes: localOffsetMinutes,
        localHmToUtcMinutes: localHmToUtcMinutes,
        utcMinutesToLocalHm: utcMinutesToLocalHm,
        jsDayToQuartz: jsDayToQuartz,
        quartzDayToJs: quartzDayToJs,
        uiDayToJs: uiDayToJs,
        jsDayToUi: jsDayToUi,
        quartzDayOfLocalDay: quartzDayOfLocalDay,
        utcDayFieldOf: utcDayFieldOf,
        localDaysOfQuartzField: localDaysOfQuartzField,
        intervalIsExact: intervalIsExact,
        exactIntervalChoices: exactIntervalChoices,
        buildDailyCron: buildDailyCron,
        buildIntervalCron: buildIntervalCron,
        parseCron: parseCron
    };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.GourdScheduledSchedule = api;
})(typeof window !== 'undefined' ? window : this);
