'use strict';
/* ===== build/verify-loop-schedule.cjs =====
 * 定时任务调度换算（utils/scheduled-schedule.ts）的真值表回归。
 *
 * 直接转译并执行源码本身（不复制实现），覆盖：
 *  1) 本地时:分 → UTC cron（内核按 UTC 求下一次触发，桌面端历史实现漏了这层换算）；
 *  2) 星期字段跨日换算（本地周一凌晨 = UTC 周日）；
 *  3) cron → 展示形态的往返一致性（build → parse 必须还原出同一个本地星期集合）；
 *  4) 非法输入必须被拒绝而不是退化成「像样的默认值」；
 *  5) 有效期日期 → RFC3339（结束日必须是当天 23:59:59 本地）。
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

check('星期字段：本地日 → Quartz 号是单射', () => {
	// 固定一个本地时刻，7 个本地日必须映射到 7 个互不相同的 UTC 星期号，
	// 否则 localDaysOfQuartzField 无法作为它的逆。
	for (const minutes of [0, 60, 9 * 60, 20 * 60 + 13, 23 * 60 + 59]) {
		const seen = new Set();
		for (let day = 0; day < 7; day++) seen.add(S.quartzDayOfLocalDay(day, minutes));
		assert.equal(seen.size, 7, 'minutes=' + minutes + ' must map 7 days onto 7 distinct quartz days');
	}
});

check('星期字段 ↔ 本地星期集合 互逆', () => {
	for (const minutes of [0, 9 * 60, 20 * 60 + 13]) {
		for (const kind of ['daily', 'workday', 'weekend', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) {
			const days = S.cycleDays(kind);
			const field = S.utcDayFieldOf(days, minutes);
			const back = S.localDaysOfQuartzField(field, minutes).sort((a, b) => a - b);
			assert.deepEqual(back, days.slice().sort((a, b) => a - b), kind + ' @' + minutes);
		}
	}
});

check('buildCycleCron 结构与往返解析', () => {
	const cron = S.buildCycleCron('daily', '20:13');
	assert.match(cron, /^0 \d{1,2} \d{1,2} \? \* /);
	const shape = S.parseCron(cron);
	assert.equal(shape.mode, 'cycle');
	assert.equal(shape.kind, 'daily');
	assert.equal(shape.hm, '20:13', '必须还原成本地时刻');

	const workday = S.parseCron(S.buildCycleCron('workday', '09:30'));
	assert.equal(workday.kind, 'workday');
	assert.equal(workday.hm, '09:30');

	const monday = S.parseCron(S.buildCycleCron('mon', '02:00'));
	assert.equal(monday.kind, 'mon', '本地周一凌晨跨到 UTC 周日时也必须还原成周一');
	assert.equal(monday.hm, '02:00');

	// 非法时刻 → 空串（调用方必须报错，不能悄悄建一个间隔任务）
	assert.equal(S.buildCycleCron('daily', 'nope'), '');
});

check('buildIntervalCron / parse 往返', () => {
	const cron = S.buildIntervalCron(30, 'workday');
	assert.equal(cron, '0 */30 * ? * ' + S.utcDayFieldOf(S.cycleDays('workday'), 0));
	const shape = S.parseCron(cron);
	assert.equal(shape.mode, 'interval');
	assert.equal(shape.minutes, 30);
	assert.equal(shape.kind, 'workday');
	assert.equal(S.buildIntervalCron(0, 'daily'), '');
	assert.equal(S.buildIntervalCron(-5, 'daily'), '');
});

check('间隔可精确表达性：只有 cron 能精确表达的间隔才允许落盘', () => {
	// 实测（cron 0.12.1）：`0 */7 * ? * *` 会出现 4 分钟尾巴；`0 */45` 是 45/15 交替；
	// `0 */90` 与 `0 */120` 都退化成「每小时」—— 用户看到的「频率不对」正是它们。
	const exact = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440];
	for (const n of exact) assert.equal(S.intervalIsExact(n), true, n + ' 应可精确表达');
	for (const n of [7, 45, 90, 100, 300, 0, -5, 2.5]) assert.equal(S.intervalIsExact(n), false, n + ' 不该被当成可精确表达');

	// N ≥ 60 且整除 60 → 小时位步进；否则分钟位步进
	assert.equal(S.buildIntervalCron(60, 'daily'), '0 0 */1 ? * *');
	assert.equal(S.buildIntervalCron(120, 'daily'), '0 0 */2 ? * *');
	assert.equal(S.buildIntervalCron(1440, 'daily'), '0 0 */24 ? * *');
	// 不能精确表达 → 空串（调用方必须报错，绝不悄悄落一个频率不对的表达式）
	assert.equal(S.buildIntervalCron(90, 'daily'), '');
	assert.equal(S.buildIntervalCron(45, 'daily'), '');
	assert.equal(S.buildIntervalCron(7, 'daily'), '');

	// 反解析：小时位步进认得；不能精确表达的旧表达式一律不认（回落原文案展示）
	const hourly = S.parseCron('0 0 */2 ? * *');
	assert.equal(hourly.mode, 'interval');
	assert.equal(hourly.minutes, 120);
	for (const raw of ['0 */45 * ? * *', '0 */90 * ? * *', '0 */7 * ? * *', '0 0 */5 ? * *']) {
		assert.equal(S.parseCron(raw).mode, '', 'must not claim a wrong frequency: ' + raw);
	}
});

check('buildOnceCron 用 UTC 日/月且可往返', () => {
	const cron = S.buildOnceCron('2026-12-31', '23:30');
	const parts = cron.split(' ');
	assert.equal(parts.length, 6);
	assert.equal(parts[0], '0');
	assert.equal(parts[5], '?', '单次模式末位必须是 ?');
	const shape = S.parseCron(cron);
	assert.equal(shape.mode, 'once');
	assert.equal(shape.hm, '23:30');
	assert.equal(S.buildOnceCron('2026-13-01', '10:00'), '');
	assert.equal(S.buildOnceCron('bad', '10:00'), '');
});

check('parseCron 对无法识别的表达式返回空 shape', () => {
	for (const cron of ['', '   ', '0 0 9 ? *', 'not a cron', '5 0 9 ? * *', '0 0 9 1 1 1', '0 */0 * ? * *', '0 99 9 ? * *']) {
		const shape = S.parseCron(cron);
		assert.equal(shape.mode, '', 'must not guess for: "' + cron + '"');
	}
});

check('parseCron 拒绝 2 月 30 日这类被 Date 归一化的日期', () => {
	// Date.UTC(2026, 1, 30) 会被归一化成 3 月 2 日；不校验就会显示成一个不存在的日子
	assert.equal(S.parseCron('0 0 9 30 2 ?').mode, '');
});

check('有效期：本地日期 → RFC3339', () => {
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
});

check('todayLocal / nowLocalHm 格式', () => {
	assert.match(S.todayLocal(), /^\d{4}-\d{2}-\d{2}$/);
	assert.match(S.nowLocalHm(), /^\d{2}:\d{2}$/);
});

check('rfc3339ToLocalDate：UTC 时刻 → 本地日期（编辑回填有效期用）', () => {
	// localDateTimeToRfc3339 产出的是 UTC 的 Z 时刻，回填必须按本地时区读回
	for (const day of ['2026-01-01', '2026-12-31', '2027-03-01']) {
		assert.equal(S.rfc3339ToLocalDate(S.localDateTimeToRfc3339(day, '00:00', 0)), day);
	}
	assert.equal(S.rfc3339ToLocalDate(S.localDateTimeToRfc3339('2026-12-31', '23:59', 59)), '2026-12-31');
	// 空串 / 非法 → 空串（表单不显示日期，不能回落成今天）
	assert.equal(S.rfc3339ToLocalDate(''), '');
	assert.equal(S.rfc3339ToLocalDate('   '), '');
	assert.equal(S.rfc3339ToLocalDate('not-a-time'), '');
});

console.log('\nALL PASSED (' + passed + ' checks)');
