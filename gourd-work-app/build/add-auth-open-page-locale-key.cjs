#!/usr/bin/env node
/* 一次性脚本：为设备码流（RFC 8628）补「打开授权页」入口的 12 语言词条。
   verify-i18n 校验 key 集合与占位符集合逐语言一致，故 12 个文件必须同步写。 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale') + path.sep;

const KEY = 'discover.authOpenPage';

const VALUES = {
	'zh-Hans': '打开授权页',
	'zh-Hant': '開啟授權頁',
	'en': 'Open authorization page',
	'ja': '認可ページを開く',
	'ru': 'Открыть страницу авторизации',
	'de': 'Autorisierungsseite öffnen',
	'es': 'Abrir la página de autorización',
	'fr': "Ouvrir la page d'autorisation",
	'pt': 'Abrir a página de autorização',
	'ro': 'Deschide pagina de autorizare',
	'el': 'Άνοιγμα σελίδας εξουσιοδότησης',
	'vi': 'Mở trang ủy quyền'
};

const langs = Object.keys(VALUES);
for (const l of langs) {
	const file = dir + l + '.json';
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	pack[KEY] = VALUES[l];
	fs.writeFileSync(file, JSON.stringify(pack, null, '\t') + '\n');
	console.log(l, '->', VALUES[l]);
}
console.log('done, langs =', langs.length);
