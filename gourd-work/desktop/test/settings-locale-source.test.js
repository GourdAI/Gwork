/* 设置页语言回写回归契约（2026-11 用户报障）。

   现象：中文界面下第一次从账号弹层点「设置」打开设置面板，没动语言下拉，
   整个界面却被改成英文，且重启后仍是英文。

   根因（源码级实锤）：
     - core/src/config/mod.rs GeneralSettings::default() 里 locale: "en"；
     - settings.json 没显式写过 locale 时，GET /web/settings/general 就回 "en"；
     - 旧 app-settings-general.js loadGeneralSettings 拿到 d.locale 后无条件
       GourdI18n.setLocale(d.locale)，而 setLocale 内部会 localStorage.setItem
       (gourd_ai_locale)，于是内核默认值反而覆盖了用户本地真源并被持久化。

   契约：
     ① 界面语言真源 = app-i18n.js 的 localStorage(gourd_ai_locale)，设置页只回显；
     ② 加载通用设置不得调用 GourdI18n.setLocale；
     ③ 只有用户在 #generalLocale 下拉里主动切换时才 setLocale 并回写后端。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(ROOT, 'ui/js/app-settings-general.js'), 'utf8');
const code = src.replace(/\/\*[\s\S]*?\*\//g, ''); // 剥块注释，避免注释里的示例误伤

test('loadGeneralSettings never calls GourdI18n.setLocale with the backend locale', () => {
  const start = code.indexOf('function loadGeneralSettings');
  assert.ok(start >= 0, 'loadGeneralSettings missing');
  const body = code.slice(start, code.indexOf('window._settingsGeneral', start));
  assert.ok(!/setLocale\s*\(/.test(body),
    'loading general settings must not change the UI locale (backend default "en" was overriding the user choice)');
  assert.ok(!/d\.locale/.test(body),
    'the backend locale must not be read in loadGeneralSettings; it is not the UI language source');
});

test('the locale <select> handler remains the only place that applies + persists the locale', () => {
  assert.ok(/layui\.form\.on\('select\(generalLocale\)'/.test(code), 'select(generalLocale) handler missing');
  const h = code.slice(code.indexOf("layui.form.on('select(generalLocale)'"));
  const hBody = h.slice(0, h.indexOf('});') + 3);
  assert.ok(/GourdI18n\.setLocale\(data\.value\)/.test(hBody), 'select handler must apply the locale');
  assert.ok(/JSON\.stringify\(\{\s*locale:\s*data\.value\s*\}\)/.test(hBody), 'select handler must persist the locale to the backend');
  /* 全文件 setLocale 调用次数：只剩下拉处理里的这一次 */
  const calls = code.match(/setLocale\s*\(/g) || [];
  assert.equal(calls.length, 1, 'exactly one setLocale call may remain (inside the select handler), found ' + calls.length);
});

test('the locale select echoes the current local locale, not a backend value', () => {
  assert.ok(/GourdI18n\.getLocale\(\)/.test(code), 'loadGeneralSettings must read the current locale from GourdI18n.getLocale()');
  assert.ok(/\$\('#generalLocale'\)\.val\(currentLocale\)/.test(code), 'the select must be set to the local locale');
});

test('regression note stays discoverable: the i18n engine keeps localStorage as the single source', () => {
  const i18n = fs.readFileSync(path.join(ROOT, 'ui/js/app-i18n.js'), 'utf8');
  assert.ok(/var LOCALE_KEY = 'gourd_ai_locale'/.test(i18n), 'LOCALE_KEY contract');
  assert.ok(/localStorage\.setItem\(LOCALE_KEY, locale\)/.test(i18n), 'setLocale must persist to localStorage');
});
