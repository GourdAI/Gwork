/**
 * 回归钉：「变更汇总可能不完整」警示一律不上界面（2026-11 用户拍板）。
 *
 * 背景：用户明确要求该警示「就算展示不全，在页面上也不要展示」，两个渲染面已拆除——
 *   · app-file-changes.js 的警示条（.file-changes-warning + incompleteText()）；
 *   · app-task-monitor.js「本会话产出」区的警示行（incompleteOutputsRow()）。
 * 后端 possiblyIncomplete / incompleteReasons 仅作契约字段保留（监控/排障），前端不得再消费。
 *
 * 2026-12-03 gourdai-java 已整体删除，desktop/ui 为唯一源。历史上本文件同时锁
 * 「desktop/ui 与 Java static 两份字节一致」+「两份剥注释后无警示残留」；镜像字节锁
 * 随旧壳删除而移除，警示残留检查全部保留并只打唯一源，任一处复活立即红。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const desktop = path.resolve(__dirname, '..');                 // gourd-work/desktop
const DESKTOP_UI = path.join(desktop, 'ui');

const rd = (abs) => fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').split(/\r\n|\n/).join('\n');
/* 剥块注释与整行行注释：允许注释里解释「后端仍提供该字段」，但代码体不得读取/渲染。 */
const stripComments = (src) => src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
const pair = (rel) => [path.join(DESKTOP_UI, rel)];

test('★ 变更卡片面：app-file-changes.js 剥注释后无警示残留（desktop/ui 唯一源）', () => {
    for (const f of pair(path.join('js', 'app-file-changes.js'))) {
        const code = stripComments(rd(f));
        const tag = path.basename(path.dirname(path.dirname(f))) + '/' + path.basename(f);
        assert.doesNotMatch(code, /incompleteText\s*\(/, `${tag}: incompleteText() 不得复活`);
        assert.doesNotMatch(code, /summary\.incompleteReasons/, `${tag}: 不得读取 incompleteReasons 渲染警示`);
        assert.doesNotMatch(code, /\.possiblyIncomplete\b/, `${tag}: 不得读取 possiblyIncomplete 渲染警示`);
        assert.doesNotMatch(code, /file-changes-warning/, `${tag}: 警示条样式类不得复活`);
    }
});

test('★ 任务监控面：app-task-monitor.js 剥注释后无警示行残留（desktop/ui 唯一源）', () => {
    for (const f of pair(path.join('js', 'app-task-monitor.js'))) {
        const code = stripComments(rd(f));
        const tag = path.basename(path.dirname(path.dirname(f))) + '/' + path.basename(f);
        assert.doesNotMatch(code, /incompleteOutputsRow/, `${tag}: incompleteOutputsRow() 不得复活`);
        assert.doesNotMatch(code, /\.possiblyIncomplete\b/, `${tag}: 不得读取 possiblyIncomplete 渲染警示行`);
    }
});

test('★ app.css 无 .file-changes-warning 规则（desktop/ui 唯一源）', () => {
    for (const f of pair(path.join('css', 'app.css'))) {
        assert.doesNotMatch(rd(f), /\.file-changes-warning\b/,
            `${path.basename(path.dirname(path.dirname(f)))}/app.css: 警示样式规则不得复活`);
    }
});

test('★ locales ×12 语种 file_changes 块均无警示文案键（desktop/ui 唯一源）', () => {
    const LOCALES = ['zh-CN', 'zh-TW', 'en', 'de', 'el', 'es', 'fr', 'ja', 'pt', 'ro', 'ru', 'vi'];
    const BANNED = ['possibly_incomplete', 'possibly_incomplete_detail'];
    for (const loc of LOCALES) {
        for (const root of [DESKTOP_UI]) {
            const f = path.join(root, 'locales', loc + '.json');
            const block = (JSON.parse(rd(f)).file_changes) || {};
            for (const k of BANNED) {
                assert.ok(!(k in block),
                    `${path.basename(path.dirname(path.dirname(root)))}/${loc}.json: 警示文案键 ${k} 复活`);
            }
        }
    }
});