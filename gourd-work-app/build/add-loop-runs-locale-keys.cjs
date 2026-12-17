#!/usr/bin/env node
/* 一次性脚本：为移动端定时任务「运行记录」弹层补 12 语言词条（2026-12-17）。
   文案与桌面端 automation.runs.* 同口径（{0} → 具名占位符 {n}/{d}），
   追加到各语言文件末尾（12 个文件顺序一致，verify-i18n 的 key 集合/顺序校验都过）。 */
const fs = require('fs');
const path = require('path');
const appDir = path.join(__dirname, '..', 'locale');
const deskDir = path.join(__dirname, '..', '..', 'gourd-work', 'desktop', 'ui', 'locales');

const LANGS = ['zh-Hans', 'zh-Hant', 'en', 'de', 'ja', 'ru', 'el', 'es', 'fr', 'pt', 'ro', 'vi'];
/** 移动端语言码 → 桌面端语言码（文案源） */
const DESK = { 'zh-Hans': 'zh-CN', 'zh-Hant': 'zh-TW' };

/** [移动端 key, 桌面端 automation.runs.* 子键, 需把 {0} 换成什么占位符] */
const FROM_DESK = [
	['scheduled.runs.title', 'title', null],
	['scheduled.runs.empty', 'empty', null],
	['scheduled.runs.loadFailed', 'load_failed', null],
	['scheduled.runs.detailFailed', 'detail_failed', null],
	['scheduled.runs.justNow', 'just_now', null],
	['scheduled.runs.runningHint', 'running_hint', null],
	['scheduled.runs.statusCompleted', 'status_completed', null],
	['scheduled.runs.statusInterrupted', 'status_interrupted', null],
	['scheduled.runs.statusError', 'status_error', null],
	['scheduled.runs.statusRunning', 'status_running', null],
	['scheduled.runs.iteration', 'iteration', 'n'],
	['scheduled.runs.duration', 'duration', 'd'],
	['scheduled.runs.goalAchieved', 'goal_achieved', null],
	['scheduled.runs.prompt', 'prompt', null],
	['scheduled.runs.result', 'result', null],
	['scheduled.runs.noResult', 'no_result', null],
	['scheduled.runs.steps', 'steps', 'n'],
	['scheduled.runs.stepsEmpty', 'steps_empty', null]
];

/** 桌面端没有对应词条的键（直接给 12 语言译文） */
const EXTRA = {
	'scheduled.runs.loading': {
		'zh-Hans': '正在加载运行记录…',
		'zh-Hant': '正在載入執行記錄…',
		en: 'Loading run history…',
		de: 'Ausführungsverlauf wird geladen…',
		ja: '実行履歴を読み込み中…',
		ru: 'Загрузка истории запусков…',
		el: 'Φόρτωση ιστορικού εκτελέσεων…',
		es: 'Cargando historial de ejecuciones…',
		fr: "Chargement de l'historique d'exécution…",
		pt: 'Carregando histórico de execuções…',
		ro: 'Se încarcă istoricul execuțiilor…',
		vi: 'Đang tải lịch sử thực thi…'
	}
};

const deskPacks = {};
for (const l of LANGS) {
	const d = DESK[l] || l;
	deskPacks[l] = JSON.parse(fs.readFileSync(path.join(deskDir, d + '.json'), 'utf8')).automation.runs;
}

let fail = 0;
for (const l of LANGS) {
	const file = path.join(appDir, l + '.json');
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	const add = {};
	for (const [key, sub, named] of FROM_DESK) {
		let v = deskPacks[l][sub];
		if (typeof v !== 'string' || v.length === 0) {
			console.error('FAIL missing desktop copy: ' + l + ' automation.runs.' + sub);
			fail++;
			continue;
		}
		if (named != null) {
			if (v.indexOf('{0}') < 0) {
				console.error('FAIL desktop copy has no {0}: ' + l + ' ' + key + ' = ' + v);
				fail++;
			}
			v = v.replace('{0}', '{' + named + '}');
		}
		add[key] = v;
	}
	for (const key of Object.keys(EXTRA)) add[key] = EXTRA[key][l];
	for (const [key, v] of Object.entries(add)) {
		// 已有则覆盖（脚本可重复执行），没有则追加到末尾（顺序在 12 个文件里一致）
		pack[key] = v;
	}
	// 2 空格缩进：与仓库现有 locale 文件格式一致（避免整文件重排的噪音 diff）
	fs.writeFileSync(file, JSON.stringify(pack, null, 2) + '\n');
	console.log('OK ' + l + ' +' + Object.keys(add).length + ' keys (total ' + Object.keys(pack).length + ')');
}
process.exit(fail === 0 ? 0 : 1);
