/* 补齐 model.config.followDefault（12 语言各一条）。
 * 【2026-12-15】app-model-sheet 受控模式（detached）下一个值都没选时显示「跟随默认」，
 * 不能把空的「当前模型：」/空的思考·上下文行直接摆给用户看。
 * 幂等：已存在就跳过。 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale');
const text = {
	'zh-Hans': '跟随默认',
	'zh-Hant': '跟隨預設',
	'en': 'Follow default',
	'de': 'Standard folgen',
	'ja': 'デフォルトに従う',
	'ru': 'По умолчанию',
	'el': 'Προεπιλογή',
	'es': 'Seguir predeterminado',
	'fr': 'Suivre par défaut',
	'pt': 'Seguir o padrão',
	'ro': 'Urmează implicit',
	'vi': 'Theo mặc định'
};
const KEY = 'model.config.followDefault';
const ANCHOR = 'model.config.current';
for (const l of Object.keys(text)) {
	const p = path.join(dir, l + '.json');
	const pack = JSON.parse(fs.readFileSync(p, 'utf8'));
	if (KEY in pack) {
		console.log('skip', l)
		continue
	}
	const out = {};
	for (const k of Object.keys(pack)) {
		out[k] = pack[k];
		if (k === ANCHOR) out[KEY] = text[l];
	}
	if (!(KEY in out)) throw new Error('anchor missing in ' + l);
	fs.writeFileSync(p, JSON.stringify(out, null, '\t') + '\n', 'utf8');
	console.log('ok', l, Object.keys(out).length);
}
