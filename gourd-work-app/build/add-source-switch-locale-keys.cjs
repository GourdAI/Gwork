#!/usr/bin/env node
/* 一次性脚本：发现页「渠道商 / 渠道源切换」+ 连接器形态徽标词条（12 语言对齐）。
 *
 * 【为什么需要】2026-12 用户报障「不同渠道商切换的怎么没了」+「移动端太丑」：
 *   - 技能页渠道商切换（SkillHub / ClawHub / ModelScope）恢复后需要展示名；
 *   - 连接器页渠道源切换（精选 / ModelScope / 腾讯云 / Smithery）此前源是硬编码
 *     常量，全页无切换入口，现在需要四个源名；
 *   - 连接器卡片补形态徽标（MCP / CLI / 登录扫码授权 / Token），内核早已返回
 *     `kind` 与 `auth_kind`，前端从未画出来。
 *
 * 品牌专名（ModelScope / Smithery / CLI / MCP / Token）在各语言里保持原样。
 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale') + path.sep;

const KEYS = [
	'discover.srcFeatured', 'discover.srcModelscope', 'discover.srcTencent', 'discover.srcSmithery',
	'discover.kindCli', 'discover.kindMcp', 'discover.oauthBadge', 'discover.tokenBadge'
];

const PACKS = {
	'zh-Hans': ['精选', 'ModelScope', '腾讯云', 'Smithery', 'CLI', 'MCP', '登录/扫码授权', 'Token'],
	'zh-Hant': ['精選', 'ModelScope', '騰訊雲', 'Smithery', 'CLI', 'MCP', '登入/掃碼授權', 'Token'],
	'en': ['Featured', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Sign in / QR auth', 'Token'],
	'de': ['Empfohlen', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Anmeldung / QR-Auth', 'Token'],
	'ja': ['おすすめ', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'ログイン / QR認証', 'Token'],
	'ru': ['Рекомендуемые', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Вход / QR-авторизация', 'Token'],
	'el': ['Επιλεγμένα', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Σύνδεση / QR-auth', 'Token'],
	'es': ['Destacados', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Iniciar sesión / auth QR', 'Token'],
	'fr': ['Sélection', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Connexion / auth QR', 'Token'],
	'pt': ['Destaques', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Entrar / auth QR', 'Token'],
	'ro': ['Recomandate', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Autentificare / QR', 'Token'],
	'vi': ['Nổi bật', 'ModelScope', 'Tencent Cloud', 'Smithery', 'CLI', 'MCP', 'Đăng nhập / xác thực QR', 'Token']
};

for (const lang of Object.keys(PACKS)) {
	const file = dir + lang + '.json';
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	const values = PACKS[lang];
	if (values.length !== KEYS.length) throw new Error(lang + ' value count ' + values.length + ' != ' + KEYS.length);
	KEYS.forEach((k, i) => { pack[k] = values[i]; });
	fs.writeFileSync(file, JSON.stringify(pack, null, '\t') + '\n');
	console.log(lang, 'ok, keys =', Object.keys(pack).length);
}
