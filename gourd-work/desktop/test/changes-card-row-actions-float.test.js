/**
 * 契约测试：变更卡文件行的行内按钮【悬浮显示、不占版位】（2026-12 用户报障）。
 *
 * 用户原话：「这个行数变更和右侧空一大片，这个就不能优化嘛，当鼠标移动上去时，
 * 这两个按钮才浮动显示，而不是像现在这样，预留一大片空白」。
 *
 * 真因：旧实现只给 .file-change-row-actions 置 opacity:0 —— 它仍是 flex 子项，
 * 版位照占，每行右侧恒留「打开 + 撤销文件」两块空白。
 *
 * 钉死的契约：
 *  A. 卡片内（.msg-run-changes-card）未撤销行的按钮组必须脱离文档流（position:absolute）
 *     并贴行右缘；行必须 position:relative 作为定位基准。
 *  B. 隐藏态必须 pointer-events:none（opacity:0 的按钮仍可被盲点），悬停/聚焦/已撤销
 *     三态才恢复 pointer-events:auto。
 *  C. 悬停/聚焦时同一位置的增删统计必须淡出，避免与按钮叠字。
 *  D. 按钮组底色左缘必须是渐变（实色硬边会从一个字符中间截断长路径）。
 *  E. 聚焦态行底色必须与悬停一致（键盘浮出时不得是灰块浮在未高亮的行上）。
 *  F. 禁止回潮：按钮组不得出现在任何 margin/width 占位规则里（占位=空白复活的根因）。
 *  G. code 模式（code.css）必须放行浮动按钮，压过其 #chatView 的 width:100% 旧排版。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.resolve(__dirname, '..', 'ui');
const readCss = p => fs.readFileSync(path.join(UI, 'css', p), 'utf8').replace(/^\uFEFF/, '');
const stripComments = s => s.replace(/\/\*[\s\S]*?\*\//g, '');
const appCss = stripComments(readCss('app.css'));
const codeCss = stripComments(readCss('code.css'));

/* 取「选择器 { 声明 }」整块；选择器按去空白后的串精确匹配，逗号分组逐段比对 */
function rule(css, selector) {
    const want = selector.replace(/\s+/g, '');
    const re = /([^{}]+)\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(css))) {
        const sels = m[1].split(',').map(s => s.replace(/\s+/g, '')).filter(Boolean);
        if (sels.length === want.split(',').length && sels.join(',') === want) return m[2];
    }
    assert.fail('规则缺失: ' + selector);
}
function decl(block, prop) {
    const m = new RegExp('(?:^|;)\\s*' + prop + '\\s*:\\s*([^;]+)').exec(block);
    return m ? m[1].trim() : null;
}

const FLOAT_SEL = '.msg-run-changes-card .file-change-row:not(.is-undone) .file-change-row-actions';

test('★ A 未撤销行的按钮组脱离文档流、贴行右缘；行是定位基准', () => {
    const row = rule(appCss, '.msg-run-changes-card .file-change-row');
    assert.equal(decl(row, 'position'), 'relative', '行必须 position:relative');
    const b = rule(appCss, FLOAT_SEL);
    assert.equal(decl(b, 'position'), 'absolute', '按钮组必须绝对定位（否则恒占版位=右侧空白）');
    assert.ok(/right:\s*\d+px/.test(b), '必须贴行右缘');
    assert.equal(decl(b, 'pointer-events'), 'none', '隐藏态不得可命中（盲点会误触）');
    assert.equal(decl(b, 'z-index'), '1', '必须盖在路径文字之上');
});

test('★ B 隐藏态 opacity:0，悬停/聚焦/已撤销三态才可见且可命中', () => {
    assert.equal(decl(rule(appCss, '.msg-run-changes-card .file-change-row-actions'), 'opacity'), '0');
    const shown = rule(appCss, '.msg-run-changes-card .file-change-row:hover .file-change-row-actions,\n'
        + '.msg-run-changes-card .file-change-row:focus-within .file-change-row-actions,\n'
        + '.msg-run-changes-card .file-change-row.is-undone .file-change-row-actions');
    assert.equal(decl(shown, 'opacity'), '1');
    assert.equal(decl(shown, 'pointer-events'), 'auto');
});

test('★ C 悬停/聚焦时增删统计淡出，不与按钮叠字', () => {
    const fade = rule(appCss, '.msg-run-changes-card .file-change-row:not(.is-undone):hover .file-change-main > .tool-diff-stat,\n'
        + '.msg-run-changes-card .file-change-row:not(.is-undone):focus-within .file-change-main > .tool-diff-stat');
    assert.equal(decl(fade, 'opacity'), '0', '统计必须随按钮浮出而淡出');
});

test('★ D 按钮组底色左缘为渐变（不得实色硬边截断路径）', () => {
    const bg = decl(rule(appCss, FLOAT_SEL), 'background');
    assert.match(bg, /linear-gradient\(90deg,\s*rgba\(0,\s*0,\s*0,\s*0\)\s*0,\s*var\(--bg-hover\)\s*8px\)/,
        '底色必须是向右 8px 渐变到 --bg-hover');
    assert.equal(decl(rule(appCss, FLOAT_SEL), 'padding-left'), '8px', '渐变宽度必须与左内距同宽');
});

test('★ E 聚焦态行底色与悬停一致', () => {
    const hover = decl(rule(appCss, '.file-change-row:hover'), 'background');
    const focus = decl(rule(appCss, '.msg-run-changes-card .file-change-row:focus-within'), 'background');
    assert.ok(hover, '前置：行 hover 底色存在');
    assert.equal(focus, hover, 'focus-within 行底色必须与 hover 同值');
});

test('★ F 禁止回潮：按钮组不得再靠宽度/外边距占位', () => {
    const blocks = [];
    const re = /([^{}]+)\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(appCss))) {
        if (/\.file-change-row-actions/.test(m[1])) blocks.push({ sel: m[1].trim(), body: m[2] });
    }
    assert.ok(blocks.length >= 4, '前置：找到行按钮组规则');
    blocks.forEach(b => {
        assert.doesNotMatch(b.body, /(^|;)\s*margin-right\s*:/, b.sel + ' 不得用 margin-right 占位');
        assert.doesNotMatch(b.body, /(^|;)\s*visibility\s*:\s*hidden/, b.sel + ' 不得用 visibility（仍占版位）');
    });
    /* 占位宽度只允许出现在窄屏放行规则的 width:auto 里；媒体查询内查看器的
       width:100%（无行内按钮，占位无害）不在本契约范围 */
    blocks.forEach(b => {
        if (!/\.msg-run-changes-card/.test(b.sel)) return;
        const w = decl(b.body, 'width');
        if (w) assert.equal(w, 'auto', b.sel + ' 的 width 只能是 auto');
    });
});

test('★ G code 模式必须放行浮动按钮，且优先级压过 #chatView 旧排版', () => {
    const legacy = rule(codeCss, 'body.code-mode #chatView .file-change-main, body.code-mode #chatView .file-change-row-actions');
    assert.equal(decl(legacy, 'width'), '100%', '前置：code 模式旧排版是 width:100%');
    const legacyScore = 1 + 2; /* 1 个 ID + 2 个 class */
    const m = /body\.code-mode #chatView \.msg-run-changes-card \.file-change-row:not\(\.is-undone\) \.file-change-row-actions\s*\{([^}]*)\}/.exec(codeCss);
    assert.ok(m, 'code.css 缺少浮动按钮放行规则');
    assert.equal(decl(m[1], 'width'), 'auto', '必须解除 width:100%');
    assert.equal(decl(m[1], 'flex-wrap'), 'nowrap', '必须解除换行');
    const score = 1 + 4; /* 1 个 ID + 4 个 class */
    assert.ok(score > legacyScore, '放行规则特异性必须高于旧排版');
    /* 旧排版在源码中必须先于放行规则（同分时后者胜，这里双保险） */
    assert.ok(codeCss.indexOf('#chatView .file-change-row-actions {') < m.index
        || codeCss.indexOf('.file-change-main, body.code-mode #chatView .file-change-row-actions {') < m.index,
        '放行规则必须排在旧排版之后');
});

test('★ H 浮动规则必须限定在卡片内：查看器轮文件列表（无行内按钮）不受波及', () => {
    const re = /([^{}]+)\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(appCss))) {
        if (!/\.file-change-row-actions/.test(m[1])) continue;
        if (!/position\s*:\s*absolute/.test(m[1] + m[2])) continue;
        assert.match(m[1], /\.msg-run-changes-card/, '绝对定位规则必须带卡片前缀: ' + m[1].trim());
    }
    const js = fs.readFileSync(path.join(UI, 'js', 'app-gitdiff.js'), 'utf8');
    const fn = js.slice(js.indexOf("className = 'file-change-row run-changes-row'") - 400, js.indexOf("className = 'file-change-row run-changes-row'") + 400);
    assert.doesNotMatch(fn, /file-change-row-actions/, '查看器行不得有行内按钮（否则需要同步浮动规则）');
});
