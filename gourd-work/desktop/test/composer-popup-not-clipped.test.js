'use strict';
/**
 * 【2026-12-18 回归锁】工具条弹出层不得被祖先 `overflow:hidden` 裁掉。
 *
 * 事故经过：92ccb5aed（2026-12-17 22:03）为「防长内容把右侧模型选择器/发送按钮挤出
 * 输入框」，给 `.welcome-toolbar > .toolbar-left` / `.input-toolbar > .toolbar-left`
 * 加了 `overflow: hidden`。但 `#welcomePlusBtn` / `#chatPlusBtn` 弹出的 `.plus-menu`
 * 是 `position:absolute; bottom:100%` —— 几何上完全落在 `.toolbar-left` 的盒子**之外**，
 * 祖先一旦 `overflow:hidden` 就整块不可见。
 *
 * 用户报障原文：「对话的+号怎么展不开，弹层都没有了」「之前修的连接器要展示3个图标的
 * 怎么都没了」—— 两个现象同一个根因：+ 菜单与工具条上的「已选连接器摘要」都被这条
 * 规则裁掉。
 *
 * 本测试锁的是**几何不变式**而不是某一行文案：凡是 `.plus-menu` / `.plus-submenu` /
 * `.access-dropdown` / `.model-dropdown` 的**祖先链**上，都不得出现 `overflow:hidden`
 * 或 `overflow:clip`。防溢出只能交给自带 max-width 的**叶子节点**。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = path.join(__dirname, '..', 'ui');
const CSS_FILES = ['app.css', 'code.css', 'automation.css'];

/** 把一份 CSS 拆成「选择器 -> 声明」映射（够用即可：不解析 @media 嵌套） */
function parseRules(css) {
    // ⚠ 必须先剥离注释：注释里会引用被删掉的那行原文（`.toolbar-left { overflow:hidden }`），
    // 不剥离的话正则会把注释正文当成真规则报出来。
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(clean))) {
        const selector = m[1].trim();
        const body = m[2];
        // 跳过 @media / @keyframes 的外层壳（它们的 body 里还有花括号，上面正则已自然跳过）
        if (selector.startsWith('@')) continue;
        rules.push({ selector, body });
    }
    return rules;
}

/** 提取某条规则的 overflow 声明（hidden / clip 才是裁切） */
function clippingOf(body) {
    const m = /(?:^|;)\s*overflow\s*:\s*([^;]+)/.exec(body);
    if (!m) return null;
    const v = m[1].trim().toLowerCase();
    return (v === 'hidden' || v === 'clip') ? v : null;
}

function loadRules() {
    const all = [];
    for (const f of CSS_FILES) {
        const css = fs.readFileSync(path.join(UI, 'css', f), 'utf8');
        for (const r of parseRules(css)) all.push({ ...r, file: f });
    }
    return all;
}

/**
 * 弹出层选择器的「宿主容器」：这些类名一旦带 overflow:hidden，弹层就被裁掉。
 * 判定按**类名 token** 匹配，不按整串字面量 —— 免得有人把
 * `.input-toolbar > .toolbar-left` 改写成 `.toolbar-left` 就绕过检查。
 */
const POPUP_HOST_TOKENS = [
    'toolbar-left',      // .plus-menu 的父容器（bottom:100% 向上溢出）
    'toolbar-right',     // .model-dropdown 的父容器
    'input-toolbar',
    'welcome-toolbar',
    'auto-composer-toolbar',
    'plus-menu-wrap',    // .plus-submenu 是它的后代
    'input-box',         // 最外层输入框容器
    'welcome-input-box',
    'auto-composer',
    'composer-tray',
];

test('★ 回归锁：工具条容器不得 overflow:hidden（+ 号菜单 / 连接器摘要会被裁掉）', () => {
    const offenders = [];
    for (const r of loadRules()) {
        const clip = clippingOf(r.body);
        if (!clip) continue;
        // 逐个复合选择器判定。⚠ 只看**最后一段**（被裁切的那个盒子本身）是不是宿主容器：
        // 宿主容器一旦 overflow:hidden，它**后代里所有**向上/向外溢出的弹层都被裁掉；
        // 反过来「宿主容器 > 叶子节点」这种写法里，被裁的是叶子（自带 max-width），
        // 弹层是叶子的**兄弟**而非后代 —— 裁叶子不影响弹层，是允许的。
        for (const part of r.selector.split(',')) {
            const compound = part.trim().split(/[\s>]+/).filter(Boolean).pop() || '';
            const tokens = (compound.match(/\.[A-Za-z0-9_-]+/g) || []).map(t => t.slice(1));
            const hit = tokens.filter(t => POPUP_HOST_TOKENS.includes(t));
            if (hit.length) {
                offenders.push(`${r.file}: ${part.trim()} { overflow: ${clip} }  ← 被裁的是宿主容器 ${hit.join('/')}`);
            }
        }
    }
    assert.deepEqual(offenders, [],
        '以下规则会给弹出层的宿主容器加 overflow:hidden，导致 + 号菜单 / 连接器摘要不可见：\n  '
        + offenders.join('\n  '));
});

test('★ .plus-menu 仍必须是 bottom:100% 向上弹出（容器可见性依赖这一几何）', () => {
    const css = fs.readFileSync(path.join(UI, 'css', 'app.css'), 'utf8');
    const m = /\.plus-menu\s*\{([^}]*)\}/.exec(css);
    assert.ok(m, '.plus-menu 规则必须存在');
    assert.match(m[1], /position:\s*absolute/, '.plus-menu 必须是 absolute');
    assert.match(m[1], /bottom:\s*100%/, '.plus-menu 必须向上弹出（bottom:100%）');
});

test('★ .access-dropdown 仍必须是 bottom:100% 向上弹出（与 .plus-menu 同一几何）', () => {
    const css = fs.readFileSync(path.join(UI, 'css', 'app.css'), 'utf8');
    const m = /\.access-dropdown\s*\{([^}]*)\}/.exec(css);
    assert.ok(m, '.access-dropdown 规则必须存在');
    assert.match(m[1], /position:\s*absolute/, '.access-dropdown 必须是 absolute');
    assert.match(m[1], /bottom:\s*100%/, '.access-dropdown 必须向上弹出（bottom:100%）');
    /* 对话页的权限档位住在 `.toolbar-left` 里（tray:false），与 + 菜单**同一个**容器。
       所以「权限控制展不开」与「+ 号展不开」是同一条 overflow:hidden 造成的两个现象，
       上面的宿主容器断言已经覆盖；这里额外钉住几何，是为了让下一个改这段 CSS 的人
       一眼看到：把 bottom:100% 改成 top:100% 会让面板落回容器盒内而「看起来正常」，
       但在窄栏（code.css 的 @container）下会被工具条自身的行高挤掉。 */
});

test('★ 防溢出仍由自带 max-width 的叶子节点承担（不能一删了之）', () => {
    const css = fs.readFileSync(path.join(UI, 'css', 'app.css'), 'utf8');
    // 这三条是「工具条左区」里真正会被长文案撑宽的叶子盒，各自必须仍有宽度上限。
    for (const sel of ['.access-selector-current', '.computer-selector-current', '.conn-picked-summary']) {
        const m = new RegExp(sel.replace('.', '\\.') + '\\s*\\{([^}]*)\\}').exec(css);
        assert.ok(m, `${sel} 规则必须存在`);
        assert.match(m[1], /max-width:\s*\d+px/, `${sel} 必须保留 max-width，否则长文案会把发送按钮挤出输入框`);
    }
});

test('★ 已选连接器摘要必须仍是「前三个图标 + 总数」形态', () => {
    const css = fs.readFileSync(path.join(UI, 'css', 'app.css'), 'utf8');
    assert.match(css, /\.conn-picked-icons\s*\{/, '图标容器样式必须在');
    assert.match(css, /\.conn-picked-icons\s+\.conn-pick-icon\s*\+\s*\.conn-pick-icon\s*\{[^}]*margin-left:\s*-\d+px/,
        '三个图标必须叠压排布（负 margin），否则摘要宽度会把工具条撑爆');
    assert.match(css, /\.conn-picked-summary\[hidden\]\s*\{\s*display:\s*none\s*!important/,
        '空选择时摘要必须整体隐藏');
});
