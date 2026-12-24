// 定时任务调度纯函数层（app-scheduled-schedule.js）契约测试。
// 锁三件事：
// 1) 界面是本地语义、落盘是 UTC 语义 —— 换算（含跨零点时的星期位）必须精确可逆；
// 2) 「每 N 分钟」只有 cron 能**精确**表达时才允许落盘（此前 `0 */90 * ? * *` 实际是每小时 → 用户看到的「频率不对」）；
// 3) 存量任务不被静默改写：无法精确解析的表达式一律留在 raw。
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const desktop = path.join(__dirname, '..');
const modulePath = path.join(desktop, 'ui/js/app-scheduled-schedule.js');
const S = require(modulePath);

/** 在指定时区里跑一段表达式并取回 JSON（模块按运行环境的本地偏移换算，必须真起子进程） */
function inTz(tz, expr) {
    const code = 'process.env.TZ = ' + JSON.stringify(tz) + ';\n' +
        'const S = require(' + JSON.stringify(modulePath) + ');\n' +
        'const out = (' + expr + ');\n' +
        'process.stdout.write(JSON.stringify(out));';
    const out = execFileSync(process.execPath, ['-e', code], {
        env: Object.assign({}, process.env, { TZ: tz }),
        encoding: 'utf8'
    });
    return JSON.parse(out);
}

test('模块导出齐全（组装 / 反解析 / 可精确表达性）', () => {
    for (const k of ['buildDailyCron', 'buildIntervalCron', 'parseCron', 'intervalIsExact',
        'localHmToUtcMinutes', 'utcMinutesToLocalHm', 'utcDayFieldOf', 'localDaysOfQuartzField']) {
        assert.strictEqual(typeof S[k], 'function', '缺少导出 ' + k);
    }
});

test('东八区：本地 09:00 工作日 → UTC 01:00，星期位不变；反解析精确可逆', () => {
    const r = inTz('Asia/Shanghai', `({
        built: S.buildDailyCron('09:00', [1,2,3,4,5]),
        parsed: S.parseCron('0 0 1 ? * 2,3,4,5,6')
    })`);
    assert.strictEqual(r.built, '0 0 1 ? * 2,3,4,5,6');
    assert.strictEqual(r.parsed.mode, 'daily');
    assert.strictEqual(r.parsed.hm, '09:00');
    assert.deepStrictEqual(r.parsed.days, [1, 2, 3, 4, 5]); // JS 1=MON..5=FRI
});

test('东八区跨零点：本地周一 02:00 → UTC 周日 18:00，星期位必须跟着换', () => {
    const r = inTz('Asia/Shanghai', `({
        built: S.buildDailyCron('02:00', [1]),
        parsed: S.parseCron('0 0 18 ? * 1')
    })`);
    assert.strictEqual(r.built, '0 0 18 ? * 1'); // Quartz 1=SUN —— 本地周一落在 UTC 周日
    assert.strictEqual(r.parsed.mode, 'daily');
    assert.strictEqual(r.parsed.hm, '02:00');
    assert.deepStrictEqual(r.parsed.days, [1]); // 回到本地周一
});

test('西五区（无夏令时）：本地周一 20:00 → UTC 周二 01:00', () => {
    const r = inTz('America/Bogota', `({
        built: S.buildDailyCron('20:00', [1]),
        parsed: S.parseCron('0 0 1 ? * 3'),
        plain: S.buildDailyCron('09:00', [1])
    })`);
    assert.strictEqual(r.built, '0 0 1 ? * 3'); // Quartz 3=TUE
    assert.strictEqual(r.parsed.hm, '20:00');
    assert.deepStrictEqual(r.parsed.days, [1]);
    assert.strictEqual(r.plain, '0 0 14 ? * 2'); // 09:00 -(-5h) = 14:00 同日
});

test('半小时偏移（+5:30）：分钟位必须落到 30，不能被抹成整点', () => {
    const r = inTz('Asia/Kolkata', `({ built: S.buildDailyCron('09:00', [1]), parsed: S.parseCron('0 30 3 ? * 2') })`);
    assert.strictEqual(r.built, '0 30 3 ? * 2');
    assert.strictEqual(r.parsed.hm, '09:00');
    assert.deepStrictEqual(r.parsed.days, [1]);
});

test('间隔：只有 cron 能精确表达的间隔才允许落盘', () => {
    const exact = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60, 120, 180, 240, 360, 480, 720, 1440];
    for (const n of exact) assert.ok(S.intervalIsExact(n), n + ' 应可精确表达');
    // 实测：*/7 会出现 4 分钟的尾巴，*/45 是 45/15 交替，*/90 与 */120 都退化成「每小时」
    for (const n of [7, 45, 90, 100, 300, 0, -5, 2.5]) assert.ok(!S.intervalIsExact(n), n + ' 不该被当成可精确表达');
    assert.deepStrictEqual(S.exactIntervalChoices(), exact);
});

test('间隔：组装形态（分钟步进 / 小时步进）与拒绝', () => {
    assert.strictEqual(S.buildIntervalCron(5, []), '0 */5 * ? * *');
    assert.strictEqual(S.buildIntervalCron(60, []), '0 0 */1 ? * *');
    assert.strictEqual(S.buildIntervalCron(120, []), '0 0 */2 ? * *');
    assert.strictEqual(S.buildIntervalCron(1440, []), '0 0 */24 ? * *');
    assert.strictEqual(S.buildIntervalCron(90, []), ''); // 绝不悄悄落一个「每小时」的表达式
    assert.strictEqual(S.buildIntervalCron(45, []), '');
    // 星期边界按本地 00:00 换算（与移动端同口径）：东八区本地周一 00:00 = UTC 周日 16:00 → Quartz 1
    const r = inTz('Asia/Shanghai', `S.buildIntervalCron(5, [1])`);
    assert.strictEqual(r, '0 */5 * ? * 1');
});

test('反解析：能精确表达的才回填到表单，其余一律 raw（存量任务不被静默改写）', () => {
    assert.strictEqual(S.parseCron('0 */5 * ? * *').mode, 'interval');
    assert.strictEqual(S.parseCron('0 */5 * ? * *').minutes, 5);
    assert.strictEqual(S.parseCron('0 0 */2 ? * *').mode, 'interval');
    assert.strictEqual(S.parseCron('0 0 */2 ? * *').minutes, 120);
    // 旧式写法（`?` 在星期位、日期位是 `*`）：日期列表其实落在**月份位**（`0 */10 * * 2,3,4,5,6 ?`
    // = 内核按「2~6 月」解释），这种存量任务本身就跑不对 —— 绝不能悄悄「修正」成新式写法，
    // 一律留在 raw 让用户自己看见、自己改。
    assert.strictEqual(S.parseCron('0 */10 * * 2,3,4,5,6 ?').mode, 'raw');

    for (const raw of ['0 */45 * ? * *', '0 */90 * ? * *', '0 */7 * * 2,3 ?',
        '0 0,30 9 ? * *', '0 0 9-18 ? * *', '0 0 9 ? * * 2027', '5 0 9 ? * *', 'not a cron']) {
        assert.strictEqual(S.parseCron(raw).mode, 'raw', raw + ' 应保持 raw');
        assert.strictEqual(S.parseCron(raw).raw, raw);
    }
    assert.strictEqual(S.parseCron('').mode, 'none');
    assert.strictEqual(S.parseCron('   ').mode, 'none');
});

test('反解析：空星期集 / 全集 = 每天', () => {
    const all = S.parseCron('0 0 1 ? * *');
    assert.strictEqual(all.mode, 'daily');
    assert.deepStrictEqual(all.days, [0, 1, 2, 3, 4, 5, 6]);
});

test('反解析永不抛异常（任务卡渲染对每一条任务都要跑）', () => {
    for (const raw of ['', ' ', '*', '0', '0 0 0 ? * *', '0 0 0 ? * 1,2,3,4,5,6,7,8', '0 99 99 ? * *',
        '0 */0 * ? * *', '0 0 */0 ? * *', '0 0 */25 ? * *', '0 */60 * ? * *']) {
        assert.doesNotThrow(() => S.parseCron(raw), raw);
    }
});

test('页面脚本：cron 组装/反解析只有一份实现（不许在 app-automation.js 里再手拼）', () => {
    const src = fs.readFileSync(path.join(desktop, 'ui/js/app-automation.js'), 'utf8');
    assert.ok(/GourdScheduledSchedule/.test(src), 'app-automation.js 必须走公共纯函数层');
    assert.ok(!/'0 ' \+ m \+ ' ' \+ h \+ ' \? \* '/.test(src), '旧的每日手拼 cron 必须删除');
    assert.ok(!/return '0 \*\/' \+ mins/.test(src), '旧的间隔手拼 cron 必须删除');
    assert.ok(/intervalIsExact/.test(src), '保存前必须校验间隔可精确表达');
    assert.ok(/interval_not_exact/.test(src), '必须给用户可读的报错文案键');
    // 模板必须是本地语义（写死 cron 会把本地 09:00 钉成 UTC 09:00）
    const tplBlock = src.slice(src.indexOf('var TEMPLATES = ['), src.indexOf('function templateByKey'));
    assert.ok(!/cron:/.test(tplBlock), '模板不得再写死 cron');
    assert.ok(/hm: '09:00'/.test(tplBlock) && /days: \[1, 2, 3, 4, 5\]/.test(tplBlock), '模板应改成本地时刻+星期');
});

test('两个脚本必须能被真正编译（块注释里写 cron 字面量会被 `*/` 提前截断 → 整页语法错误）', () => {
    const vm = require('node:vm');
    for (const f of ['ui/js/app-scheduled-schedule.js', 'ui/js/app-automation.js', 'ui/js/app-bootstrap.js']) {
        const src = fs.readFileSync(path.join(desktop, f), 'utf8');
        assert.doesNotThrow(() => new vm.Script(src, { filename: f }), f + ' 必须语法合法');
    }
});

test('装载顺序：纯函数层必须在 app-automation.js 之前', () => {
    const src = fs.readFileSync(path.join(desktop, 'ui/js/app-bootstrap.js'), 'utf8');
    const a = src.indexOf("'/js/app-scheduled-schedule.js'");
    const b = src.indexOf("'/js/app-automation.js'");
    assert.ok(a > 0, 'app-bootstrap.js 必须装载 app-scheduled-schedule.js');
    assert.ok(a < b, 'app-scheduled-schedule.js 必须早于 app-automation.js');
});

test('12 个语言包都带新增文案键（缺键会在界面上显示成 key 字面量）', () => {
    const dir = path.join(desktop, 'ui/locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.strictEqual(files.length, 12);
    for (const f of files) {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        for (const k of ['interval_not_exact', 'cron_utc_hint']) {
            assert.ok(typeof j.settings.loop[k] === 'string' && j.settings.loop[k].length > 0, f + ' 缺 settings.loop.' + k);
        }
    }
});
