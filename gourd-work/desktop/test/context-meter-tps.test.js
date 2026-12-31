/**
 * 行为级测试：上下文用量明细卡的「输出速度（TPS）」行。
 *
 * 用户报障：Rust 内核改造后输出速率不见了。根因是内核的 trace 帧只下发 elapsedMs，
 * 没有 generatedTokens/generationMs（旧 trace 弹层的速率计算字段），故改走 context_size 帧。
 * 本轮让内核把同口径的解码段累计值注入 context_size 帧的 args（与累计用量同源，
 * 天然参与历史回放与 createdAt 单调门禁），再由 app-context.js 渲染成明细卡的一行。
 *
 * 这里在 node:vm 沙箱里【真跑】app-context.js 的纯函数，而不是做源码字符串匹配：
 * 后者只能证明「函数被写了」，证明不了数字、口径或缺数据时的整行省略。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const uiRoot = path.resolve(__dirname, '../ui');
const SRC = fs.readFileSync(path.join(uiRoot, 'js', 'app-context.js'), 'utf8');
const LOCALE = JSON.parse(fs.readFileSync(path.join(uiRoot, 'locales', 'zh-CN.json'), 'utf8'));

const sandbox = {
    console,
    Date,
    Math,
    isFinite,
    parseInt,
    String,
    Number,
    GourdI18n: {
        t: (k) => k.split('.').reduce((o, p) => (o && o[p] !== undefined ? o[p] : undefined), LOCALE) || k
    },
    // app-context.js 顶层的 jQuery 调用只在函数体内执行，纯函数测试不会触碰
    $: () => ({ length: 0, find: () => ({ length: 0 }) }),
    activeSessionId: undefined
};
vm.createContext(sandbox);
vm.runInContext(SRC, sandbox, { filename: 'app-context.js' });

const chunk = (args) => ({
    type: 'context_size',
    totalTokens: 9800,
    args: Object.assign({ contextLength: 1000000, turnStartMs: 1700000000000 }, args),
    text: '6'
});

test('内核帧带解码段累计值时，明细卡显示输出速度行', () => {
    const html = sandbox.buildContextRows(chunk({
        generationMs: 4000,
        generatedTokens: 320,
        totalInputTokens: 12300,
        totalOutputTokens: 74400,
        totalMessages: 6
    }), {});
    assert.match(html, /输出速度（TPS）/, '必须出现输出速度行（复用既有 i18n 键）');
    assert.match(html, /80 tokens\/秒/, '320 tokens / 4s = 80 tokens/s');
    // 与其余行同结构，不引入新 DOM 层级
    assert.match(html, /class="context-meter-label"[^>]*>输出速度（TPS）</);
    assert.match(html, /class="context-meter-value"[^>]*>80 tokens\/秒</);
});

test('TPS 只输出整数（用户要求），不再有 <100 保留一位的分支', () => {
    const slow = sandbox.buildContextRows(chunk({ generationMs: 3000, generatedTokens: 25 }), {});
    assert.match(slow, /8 tokens\/秒/, '25 / 3s ≈ 8.33 → 8，不得出现 8.3');
    assert.ok(!/8\.3 tokens/.test(slow), '小数必须消失');
    const fast = sandbox.buildContextRows(chunk({ generationMs: 2000, generatedTokens: 249 }), {});
    assert.match(fast, /125 tokens\/秒/, '249 / 2s = 124.5 → 125');
    const shot = sandbox.buildContextRows(chunk({ generationMs: 10000, generatedTokens: 691 }), {});
    assert.match(shot, /69 tokens\/秒/, '69.1 → 69，与截图同款速率');
    assert.ok(!/69\.1/.test(shot));
    // 纯函数层也必须只吐整数
    assert.equal(sandbox.ctxTpsText({ generationMs: 10000, generatedTokens: 691 }), '69 tokens/秒');
});

test('旧历史帧无解码段字段时两行恒在显示 --，绝不拿 outputTokens ÷ elapsedMs 顶替', () => {
    const html = sandbox.buildContextRows(chunk({
        totalInputTokens: 12300, totalOutputTokens: 74400
    }), {});
    assert.match(html, /输出速度（TPS）/, '类别不得消失（用户报障：过一会儿才出现）');
    assert.match(html, /data-ctx-tps="1"[^>]*>--</, '无数据显示 --，不伪造速率');
    assert.ok(!/\d+\.?\d* tokens\/秒/.test(html), '不得出现一个伪造的速率值');
    // 但累计输入/输出等常规行不能丢
    assert.match(html, /累计输入/);
    assert.match(html, /累计输出/);
});

test('半边字段 / 零分母 / 非法值：行恒在且显示 --，不产生 Infinity 或 0.0', () => {
    const cases = [
        { generationMs: 0, generatedTokens: 320 },
        { generationMs: 4000, generatedTokens: 0 },
        { generationMs: 4000 },
        { generatedTokens: 320 },
        { generationMs: -5, generatedTokens: 320 },
        { generationMs: 4000, generatedTokens: -1 },
        { generationMs: NaN, generatedTokens: 320 }
    ];
    for (const c of cases) {
        const html = sandbox.buildContextRows(chunk(c), {});
        assert.match(html, /输出速度（TPS）/, '非法组合也不得整行消失：' + JSON.stringify(c));
        assert.match(html, /data-ctx-tps="1"[^>]*>--</, '显示 -- 而非伪造数值');
        assert.ok(!/Infinity|NaN/.test(html), '不得把 Infinity/NaN 渲染到卡面');
    }
});

test('任务耗时与输出速度两行共存且顺序稳定（速率在耗时之前）', () => {
    const html = sandbox.buildContextRows(
        chunk({ generationMs: 4000, generatedTokens: 320 }),
        { elapsedMs: 20000 }
    );
    const atTps = html.indexOf('输出速度');
    const atElapsed = html.indexOf('任务耗时');
    assert.ok(atTps > 0 && atElapsed > atTps, '速率行必须在任务耗时行之前');
    assert.match(html, /20s/, '任务耗时仍按 trace 定格值显示');
});

test('ctxTpsText 纯函数：有效输入给文本，无效输入给空串', () => {
    assert.equal(sandbox.ctxTpsText({ generationMs: 1000, generatedTokens: 50 }), '50 tokens/秒');
    assert.equal(sandbox.ctxTpsText({ generationMs: 0, generatedTokens: 50 }), '');
    assert.equal(sandbox.ctxTpsText({}), '');
});

test('ctxTpsText 负值契约：单边/双边负数一律空串，不得相除成正速率', () => {
    // 变异测试抓出的护栏缺口：把前置守卫弱化成 isFinite 后，双负值会「负÷负=正」
    // 算出一个像模像样的伪造速率（-1/-1 → 1000 tokens/秒），而第二道 tps>0 守卫
    // 恰好放行。生产上该函数还被 refreshContextTpsLiveI18n 直接调用（数值来自
    // DOM 属性，可能是旧卡面遗留），故负值契约必须在纯函数层被守住。
    assert.equal(sandbox.ctxTpsText({ generationMs: -1, generatedTokens: -1 }), '',
        '双负值不得相除成正速率');
    assert.equal(sandbox.ctxTpsText({ generationMs: -5, generatedTokens: 320 }), '', '分母负');
    assert.equal(sandbox.ctxTpsText({ generationMs: 4000, generatedTokens: -1 }), '', '分子负');
    assert.equal(sandbox.ctxTpsText({ generationMs: -Infinity, generatedTokens: -Infinity }), '');
    // 卡面层同样不得渲染出伪造速率
    const html = sandbox.buildContextRows(chunk({ generationMs: -1, generatedTokens: -1 }), {});
    assert.match(html, /data-ctx-tps="1"[^>]*>--</, '双负值显示 --');
    assert.ok(!/tokens\/秒/.test(html), '不得出现任何伪造速率值');
});

test('12 语言包都已有 output_tps / tps_unit（不新增 i18n 键）', () => {
    const dir = path.join(uiRoot, 'locales');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.equal(files.length, 12, '应有 12 个语言包');
    for (const f of files) {
        const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        assert.ok(j.chat && j.chat.output_tps, f + ' 缺 chat.output_tps');
        assert.ok(j.chat && j.chat.tps_unit && j.chat.tps_unit.includes('{n}'),
            f + ' 缺 chat.tps_unit 占位符');
    }
});

test('内核协议契约：context_size 帧的 args 必须注入两字段，零值时省略', () => {
    const proto = fs.readFileSync(
        path.resolve(__dirname, '../../core/src/protocol/mod.rs'), 'utf8');
    /* 正则对 rustfmt 的折行必须宽容：真实代码是
       `args.insert(\n    "generatedTokens".into(), ...)`（宽度超限即折行），
       写死 `args.insert("generatedTokens"` 会在一次 rustfmt 后假红。 */
    assert.match(proto, /args\.insert\(\s*"generationMs"/, '内核必须下发 generationMs');
    assert.match(proto, /args\.insert\(\s*"generatedTokens"/, '内核必须下发 generatedTokens');
    assert.match(proto, /if p\.generation_ms > 0 && p\.generated_tokens > 0/,
        '零值不得下发（否则前端会算出无穷大或 0）');
});
