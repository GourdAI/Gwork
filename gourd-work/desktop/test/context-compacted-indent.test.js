/**
 * 契约测试：批次内「已压缩上下文」分隔线与成员列同列缩进（2026-12-15 用户报障）。
 *
 * 用户原话：「这个超出了，优化下」+ 截图红框（框在左侧层级引导线那一列、分隔线所在行）。
 *
 * 实测（无头 Chrome 量测 test/fixtures/probe-ccd.html，真实 app.css、两态；数值为相对
 * 气泡内容盒左缘的偏移）：
 *   真实 app.css 下 .msg-bubble 无内边距（:616/:626 只定 max-width），.tool-card 的
 *   1px 透明边框在两种可见态都被归零 ⇒ 成员列（类型图标左缘）在 26px；
 *   修前：分隔线左横线起点 = 自身 padding-left 10px ⇒ 比成员列【左凸 16px】，
 *         一头扎进层级引导线（left:16px）那一列 —— 用户红框位置。
 *   修后：padding-left 26px ⇒ 运行态 iconLeft 26.0 / ccdLineLeft 26.0，
 *         历史展开态 iconLeft 26.0 / ccdLineLeft 26.0，两态严格同列。
 *   ⚠ 早期版本注释里的「成员列 41px / 分隔线 24px / 修后 40px 差 1px」是夹具自造了
 *   14px 气泡内边距算出来的假数，已随夹具订正（见 star D2 的防回潮断言）。
 *
 * 根因：⑳「Qoder 层级缩进」只给三种过程行 header 写了 26px 缩进，而分隔线在
 * 2026-11-28 已改判批次成员（PROCESS_CLASSES 含 .context-compacted-divider），
 * 却没跟上缩进 —— 与 2026-11「分隔线左缘凸出」是同一类缺陷的二次回归。
 *
 * 钉死的契约：
 *  A. 批次内分隔线（data-turn-batch="1"）左内边距 26px，三种宿主口径齐备
 *     （气泡直接子级 / turn-compact-open 历史展开 / agent-card-body 卡内）。
 *  B. 批次外分隔线仍按 10px 与一级过程行同列（基础层规则不得被改掉）。
 *  C. 引导线仍在盖子 ::before、left 16px（位于分隔线内容列左侧的缩进沟内），
 *     不得被推右或改由分隔线自身承担 —— 层级线必须贯穿成员区不被打断。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.resolve(__dirname, '..', 'ui');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');

const cssClean = stripComments(read(path.join(UI, 'css', 'app.css')));

/* 取全部规则块（选择器列表 + 声明体），供按选择器精确/片段匹配。 */
function allRules() {
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(cssClean))) out.push({ sel: m[1].trim(), body: m[2].trim() });
    return out;
}
const RULES = allRules();
/* 取命中某选择器片段的规则块 */
function ruleBodies(selectorNeedle) {
    return RULES.filter(r => r.sel.indexOf(selectorNeedle) >= 0);
}

test('★ A 批次内分隔线与成员列同列：三种宿主口径都写 26px 左内边距', () => {
    const bodies = ruleBodies('.context-compacted-divider[data-turn-batch="1"]');
    assert.ok(bodies.length >= 1, '缺少批次内 .context-compacted-divider 的缩进规则');
    const hit = bodies.filter(b => /padding-left\s*:\s*26px/.test(b.body));
    assert.ok(hit.length >= 1, '批次内分隔线必须 padding-left: 26px（与成员 header 同缩进）');
    const sel = hit[0].sel;
    assert.match(sel, /\.msg-bubble\s*>\s*\.context-compacted-divider\[data-turn-batch="1"\]/,
        '必须覆盖「气泡直接子级」宿主（实时/回放主形态）');
    assert.match(sel, /turn-compact-open\s*>\s*\.context-compacted-divider\[data-turn-batch="1"\]/,
        '必须覆盖「整轮展开」宿主（历史回放展开态）');
    assert.match(sel, /agent-card-body\s*>\s*\.context-compacted-divider\[data-turn-batch="1"\]/,
        '必须覆盖「子智能体卡体」宿主（卡内压缩）');
});

test('★ B 批次外分隔线仍与一级过程行同列（基础层 10px 不得被改掉）', () => {
    const base = RULES.filter(r => r.sel === '.context-compacted-divider');
    assert.ok(base.length >= 1, '缺少 .context-compacted-divider 基础规则');
    const has10 = base.some(b => /padding\s*:\s*0\s+10px/.test(b.body));
    assert.ok(has10, '基础层 .context-compacted-divider 必须仍是 padding: 0 10px（批次外与一级过程行同列）');
    /* 【code review 修复 · 逐选择器判定】旧写法在【合并后的选择器列表】上 indexOf('data-turn-batch')，
       只要整条规则里有一个选择器带批次标记就全体放行 —— 万一有人把
       `.msg-row.assistant .msg-bubble > .context-compacted-divider`（无标记）塞进同一个
       逗号列表，批次外分隔线会被一起缩进 26px，测试却绿灯。必须逐个选择器查。 */
    const offenders = [];
    for (const r of RULES) {
        if (!/padding-left\s*:\s*26px/.test(r.body)) continue;
        for (const one of r.sel.split(',').map(s => s.trim()).filter(Boolean)) {
            if (one.indexOf('.context-compacted-divider') >= 0 && one.indexOf('data-turn-batch') < 0) {
                offenders.push(one);
            }
        }
    }
    assert.deepEqual(offenders, [],
        '26px 缩进只能作用于批次内（data-turn-batch="1"），逐选择器核对无批次标记者不得缩进');
});

test('★ C 层级引导线仍在盖子 ::before、left 16px（缩进沟内，不被打断）', () => {
    const bodies = ruleBodies('.turn-batch-header.turn-batch-open::before');
    assert.ok(bodies.length >= 1, '缺少引导线规则（盖子 ::before）');
    const b = bodies[0].body;
    assert.match(b, /left\s*:\s*16px/, '引导线必须仍贴盖子 chevron 中列（left 16px）');
    assert.match(b, /height\s*:\s*var\(--batch-guide-h/, '引导线高度仍由 JS 下发');
    assert.match(b, /width\s*:\s*1px/, '引导线仍为 1px');
});

test('★ D 无头 Chromium 实测口径自证（探针夹具在位，便于复测）', () => {
    const probe = path.join(__dirname, 'fixtures', 'probe-ccd.html');
    assert.ok(fs.existsSync(probe), '缺失量测夹具 fixtures/probe-ccd.html');
    const html = read(probe);
    assert.match(html, /context-compacted-divider/, '夹具必须含分隔线用例');
    assert.match(html, /data-turn-batch="1"/, '夹具必须给分隔线盖批次成员标记');
});

/* 【code review 新增】夹具不得自造气泡盒模型 —— 这是上一版量测给出假数（41/24/40）
   的直接原因：夹具在自己的 <style> 里写了 `.msg-row.assistant .msg-bubble
   { padding: 10px 14px }`，而真实 app.css 的 .msg-bubble 根本没有内边距。
   夹具一旦改写被测量对象的盒模型，量出来的绝对像素就只是夹具的，不是产品的。 */
test('★ D2 夹具不得自造 .msg-bubble 内边距，且两态（agent-live / turn-compact-open）都要测', () => {
    const html = read(path.join(__dirname, 'fixtures', 'probe-ccd.html'));
    /* 先剥 HTML 注释：夹具的注释里写了解释性文字（含「<style>」字样与旧写法的反例），
       不剥会把注释当成样式内容，断言自己打自己。 */
    const noComments = html.replace(/<!--[\s\S]*?-->/g, '');
    const style = (noComments.match(/<style>[\s\S]*?<\/style>/) || [''])[0].replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/\.msg-bubble[^{}]*\{[^{}]*padding/.test(style),
        '夹具的 <style> 不得给 .msg-bubble 写 padding（真实 app.css 无内边距，自造会量出假像素）');
    assert.match(html, /msg-row assistant agent-live/, '夹具必须含运行态（agent-live）');
    assert.match(html, /msg-bubble turn-compact-open/, '夹具必须含历史展开态（turn-compact-open）');
});
