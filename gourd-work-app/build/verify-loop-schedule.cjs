'use strict';
/* ===== build/verify-loop-schedule.cjs =====
 * 定时任务调度换算（utils/scheduled-schedule.ts）的真值表回归。
 *
 * 直接转译并执行源码本身（不复制实现），覆盖：
 *  1) 本地时:分 → UTC cron（内核按 UTC 求下一次触发，桌面端历史实现漏了这层换算）；
 *  2) 星期字段跨日换算（本地周一凌晨 = UTC 周日）；
 *  3) cron → 展示形态的往返一致性（build → parse 必须还原出同一个本地星期集合）；
 *  4) 非法输入必须被拒绝而不是退化成「像样的默认值」；
 *  5) 有效期日期 → RFC3339（表单已不再提交有效期，但换算函数仍在，不能坏）。
 *
 * 【2026-12-24】与桌面端对齐：星期从「每天/工作日/周末/周几」单选改成任意多选集合
 * （界面星期号 1=周一 … 7=周日），单次档去掉（那种 cron 没有年份字段，归 raw）。
 *
 * 运行：node build/verify-loop-schedule.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');

const SRC_PATH = path.join(__dirname, '..', 'utils', 'scheduled-schedule.ts');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');
const JS = ts.transpileModule(SRC, {
	compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
}).outputText;

// 转译产物里 export 用 exports.xxx；用一个最小模块壳接住
const module_ = { exports: {} };
// eslint-disable-next-line no-new-func
new Function('module', 'exports', JS)(module_, module_.exports);
const S = module_.exports;

let passed = 0;
function check(name, fn) {
	fn();
	passed++;
	console.log('  ok - ' + name);
}

/** 界面星期号（1=周一 … 7=周日），与桌面端 data-day 同口径 */
const ALL = [1, 2, 3, 4, 5, 6, 7];
const WORKDAY = [1, 2, 3, 4, 5];
const WEEKEND = [6, 7];
const MON = [1];

console.log('[scheduled-schedule]');

check('parseHm / formatHm 往返与非法输入', () => {
	assert.equal(S.parseHm('00:00'), 0);
	assert.equal(S.parseHm('20:13'), 20 * 60 + 13);
	assert.equal(S.formatHm(20 * 60 + 13), '20:13');
	assert.equal(S.formatHm(0), '00:00');
	assert.equal(S.formatHm(23 * 60 + 59), '23:59');
	// 非法输入必须报 -1：静默取默认值会让任务在错误时刻触发
	assert.equal(S.parseHm(''), -1);
	assert.equal(S.parseHm('24:00'), -1);
	assert.equal(S.parseHm('12:60'), -1);
	assert.equal(S.parseHm('abc'), -1);
	assert.equal(S.parseHm(':30'), -1);
});

check('本地时:分 → UTC 分钟（含跨日回绕）', () => {
	const offset = S.localOffsetMinutes();
	// 东八区：本地 20:13 = UTC 12:13；本地 02:00 = UTC 前一日 18:00 → 回绕到 18:00
	assert.equal(S.localHmToUtcMinutes('20:13'), (20 * 60 + 13 - offset + 1440 * 2) % 1440);
	const local = 2 * 60;
	const expect = (((local - offset) % 1440) + 1440) % 1440;
	assert.equal(S.localHmToUtcMinutes('02:00'), expect);
	assert.equal(S.localHmToUtcMinutes('bad'), -1);
	// UTC → 本地 是它的逆
	assert.equal(S.utcMinutesToLocalHm(S.localHmToUtcMinutes('20:13')), '20:13');
	assert.equal(S.utcMinutesToLocalHm(S.localHmToUtcMinutes('02:00')), '02:00');
});

check('uiDayToJs / jsDayToUi 与桌面端同口径（7=周日 ↔ 0=SUN）', () => {
	assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(S.uiDayToJs), [1, 2, 3, 4, 5, 6, 0]);
	assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(S.jsDayToUi), [7, 1, 2, 3, 4, 5, 6]);
	assert.deepEqual(S.normalizeUiDays([3, 1, 3, 8, 0, 7]), [1, 3, 7]);
	assert.deepEqual(S.normalizeUiDays([]), []);
});

check('星期字段：本地日 → Quartz 号是单射', () => {
	// 固定一个本地时刻，7 个本地日必须映射到 7 个互不相同的 UTC 星期号，
	// 否则 localDaysOfQuartzField 无法作为它的逆。
	for (const minutes of [0, 60, 9 * 60, 20 * 60 + 13, 23 * 60 + 59]) {
		const seen = new Set();
		for (let day = 0; day < 7; day++) seen.add(S.quartzDayOfLocalDay(day, minutes));
		assert.equal(seen.size, 7, 'minutes=' + minutes + ' must map 7 days onto 7 distinct quartz days');
	}
});

check('星期字段 ↔ 界面星期集合 互逆（含任意子集）', () => {
	const sets = [ALL, WORKDAY, WEEKEND, MON, [1, 3, 5], [2, 4], [7], []];
	for (const minutes of [0, 9 * 60, 20 * 60 + 13]) {
		for (const days of sets) {
			const field = S.utcDayFieldOf(S.uiDaysToJs(days), minutes);
			const back = S.localDaysOfQuartzField(field, minutes).map(S.jsDayToUi).sort((a, b) => a - b);
			const expect = days.length === 0 || days.length === 7 ? ALL.slice() : days.slice().sort((a, b) => a - b);
			assert.deepEqual(back, expect, JSON.stringify(days) + ' @' + minutes + ' field=' + field);
		}
	}
});

check('buildDailyCron 结构与往返解析（空集 = 每天，与桌面端一致）', () => {
	const cron = S.buildDailyCron('20:13', ALL);
	assert.match(cron, /^0 \d{1,2} \d{1,2} \? \* /);
	const shape = S.parseCron(cron);
	assert.equal(shape.mode, 'daily');
	assert.deepEqual(shape.days, [], '7 天全集必须收成空集（界面按全选画）');
	assert.equal(shape.hm, '20:13', '必须还原成本地时刻');

	// 一个都没选 = 每天，不是拒绝保存
	const none = S.parseCron(S.buildDailyCron('09:30', []));
	assert.equal(none.mode, 'daily');
	assert.deepEqual(none.days, []);
	assert.equal(none.hm, '09:30');

	const workday = S.parseCron(S.buildDailyCron('09:30', WORKDAY));
	assert.deepEqual(workday.days, WORKDAY);
	assert.equal(workday.hm, '09:30');

	const monday = S.parseCron(S.buildDailyCron('02:00', MON));
	assert.deepEqual(monday.days, MON, '本地周一凌晨跨到 UTC 周日时也必须还原成周一');
	assert.equal(monday.hm, '02:00');

	// 任意子集（旧的单选档表达不了的「周一+周三+周五」）必须原样往返
	const odd = S.parseCron(S.buildDailyCron('18:00', [1, 3, 5]));
	assert.deepEqual(odd.days, [1, 3, 5]);
	assert.equal(odd.hm, '18:00');

	// 非法时刻 → 空串（调用方必须报错，不能悄悄建一个间隔任务）
	assert.equal(S.buildDailyCron('nope', ALL), '');
	assert.equal(S.buildDailyCron('24:00', ALL), '');
});

check('buildIntervalCron / parse 往返（星期按本地 00:00 换算）', () => {
	const cron = S.buildIntervalCron(30, WORKDAY);
	assert.equal(cron, '0 */30 * ? * ' + S.utcDayFieldOf(S.uiDaysToJs(WORKDAY), 0));
	const shape = S.parseCron(cron);
	assert.equal(shape.mode, 'interval');
	assert.equal(shape.minutes, 30);
	assert.deepEqual(shape.days, WORKDAY);
	assert.equal(S.buildIntervalCron(0, ALL), '');
	assert.equal(S.buildIntervalCron(-5, ALL), '');
	// 空集与全集都是每天
	assert.equal(S.buildIntervalCron(30, []), S.buildIntervalCron(30, ALL));
});

check('间隔可精确表达性：只有 cron 能精确表达的间隔才允许落盘', () => {
	// 实测（cron 0.12.1）：`0 */7 * ? * *` 会出现 4 分钟尾巴；`0 */45` 是 45/15 交替；
	// `0 */90` 与 `0 */120` 都退化成「每小时」—— 用户看到的「频率不对」正是它们。
	const exact = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440];
	for (const n of exact) assert.equal(S.intervalIsExact(n), true, n + ' 应可精确表达');
	for (const n of [7, 45, 90, 100, 300, 0, -5, 2.5]) assert.equal(S.intervalIsExact(n), false, n + ' 不该被当成可精确表达');

	// N ≥ 60 且整除 60 → 小时位步进；否则分钟位步进
	assert.equal(S.buildIntervalCron(60, ALL), '0 0 */1 ? * *');
	assert.equal(S.buildIntervalCron(120, ALL), '0 0 */2 ? * *');
	assert.equal(S.buildIntervalCron(1440, ALL), '0 0 */24 ? * *');
	// 不能精确表达 → 空串（调用方必须报错，绝不悄悄落一个频率不对的表达式）
	assert.equal(S.buildIntervalCron(90, ALL), '');
	assert.equal(S.buildIntervalCron(45, ALL), '');
	assert.equal(S.buildIntervalCron(7, ALL), '');

	// 反解析：小时位步进认得；不能精确表达的旧表达式一律不认（回落原文展示）
	const hourly = S.parseCron('0 0 */2 ? * *');
	assert.equal(hourly.mode, 'interval');
	assert.equal(hourly.minutes, 120);
	assert.deepEqual(hourly.days, []);
	for (const raw of ['0 */45 * ? * *', '0 */90 * ? * *', '0 */7 * ? * *', '0 0 */5 ? * *']) {
		assert.equal(S.parseCron(raw).mode, 'raw', 'must not claim a wrong frequency: ' + raw);
		assert.equal(S.parseCron(raw).raw, raw, 'raw 必须原样带回，交给 Cron 页签');
	}
});

check('旧的单次「日 月」表达式归 raw：没有年份字段，不许再当成单次档回填', () => {
	const cron = '0 30 15 31 12 ?';
	const shape = S.parseCron(cron);
	assert.equal(shape.mode, 'raw');
	assert.equal(shape.raw, cron);
	// 2 月 30 日同样是 raw，不能被 Date 归一化成另一个日子再展示
	assert.equal(S.parseCron('0 0 9 30 2 ?').mode, 'raw');
});

check('parseCron 对无法识别的表达式返回 raw（空串除外）', () => {
	for (const cron of ['0 0 9 ? *', 'not a cron', '5 0 9 ? * *', '0 0 9 1 1 1', '0 */0 * ? * *', '0 99 9 ? * *', '0 0 9 ? * 1-5']) {
		const shape = S.parseCron(cron);
		assert.equal(shape.mode, 'raw', 'must not guess for: "' + cron + '"');
		assert.equal(shape.raw, cron.trim());
	}
	// 空串是「没有 cron 的纯间隔任务」，不是 raw
	assert.equal(S.parseCron('').mode, 'none');
	assert.equal(S.parseCron('   ').mode, 'none');
});

check('有效期换算函数仍在（表单不再提交，但日期工具不能坏）', () => {
	const start = S.localDateTimeToRfc3339('2026-12-20', '00:00', 0);
	assert.equal(new Date(start).getHours(), 0);
	assert.equal(new Date(start).getMinutes(), 0);
	const end = S.localDateTimeToRfc3339('2026-12-31', '23:59', 59);
	const d = new Date(end);
	assert.equal(d.getFullYear(), 2026);
	assert.equal(d.getMonth(), 11);
	assert.equal(d.getDate(), 31);
	assert.equal(d.getHours(), 23);
	assert.equal(d.getMinutes(), 59);
	assert.equal(d.getSeconds(), 59);
	assert.equal(S.localDateTimeToRfc3339('bad', '00:00', 0), '');
	assert.equal(S.localDateTimeToRfc3339('2026-12-20', 'bad', 0), '');
	for (const day of ['2026-01-01', '2026-12-31', '2027-03-01']) {
		assert.equal(S.rfc3339ToLocalDate(S.localDateTimeToRfc3339(day, '00:00', 0)), day);
	}
	assert.equal(S.rfc3339ToLocalDate(S.localDateTimeToRfc3339('2026-12-31', '23:59', 59)), '2026-12-31');
	assert.equal(S.rfc3339ToLocalDate(''), '');
	assert.equal(S.rfc3339ToLocalDate('   '), '');
	assert.equal(S.rfc3339ToLocalDate('not-a-time'), '');
});

check('todayLocal / nowLocalHm 格式', () => {
	assert.match(S.todayLocal(), /^\d{4}-\d{2}-\d{2}$/);
	assert.match(S.nowLocalHm(), /^\d{2}:\d{2}$/);
});

console.log('\nALL PASSED (' + passed + ' checks)');
