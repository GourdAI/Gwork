#!/usr/bin/env node
/* 一次性脚本：定时任务改版后，三条「只能在桌面端创建」的旧文案已不成立
   （移动端现在能自己建任务），按新语义重写；scheduled.noSession 因列表不再
   依赖活跃会话而删除。 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale') + path.sep;

const PACKS = {
	'zh-Hans': ['点右上角 + 新建任务', '点右上角 + 新建第一个任务'],
	'zh-Hant': ['點右上角 + 新增任務', '點右上角 + 新增第一個任務'],
	'en': ['Tap + to create a task', 'Tap + to create your first task'],
	'de': ['Tippe auf +, um eine Aufgabe zu erstellen', 'Tippe auf +, um die erste Aufgabe zu erstellen'],
	'ja': ['右上の + からタスクを作成', '右上の + から最初のタスクを作成'],
	'ru': ['Нажмите +, чтобы создать задачу', 'Нажмите +, чтобы создать первую задачу'],
	'el': ['Πατήστε + για να δημιουργήσετε εργασία', 'Πατήστε + για να δημιουργήσετε την πρώτη εργασία'],
	'es': ['Toca + para crear una tarea', 'Toca + para crear la primera tarea'],
	'fr': ['Touchez + pour créer une tâche', 'Touchez + pour créer la première tâche'],
	'pt': ['Toque em + para criar uma tarefa', 'Toque em + para criar a primeira tarefa'],
	'ro': ['Atingeți + pentru a crea o sarcină', 'Atingeți + pentru a crea prima sarcină'],
	'vi': ['Nhấn + để tạo tác vụ', 'Nhấn + để tạo tác vụ đầu tiên']
};

for (const lang of Object.keys(PACKS)) {
	const file = dir + lang + '.json';
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	const [hint, emptyHint] = PACKS[lang];
	// 保持原 key 顺序：原地改值 + 删一个键
	const next = {};
	for (const key of Object.keys(pack)) {
		if (key === 'scheduled.noSession') continue
		if (key === 'scheduled.hint') { next[key] = hint; continue }
		if (key === 'scheduled.emptyHint') { next[key] = emptyHint; continue }
		next[key] = pack[key];
	}
	fs.writeFileSync(file, JSON.stringify(next, null, '\t') + '\n');
	console.log(lang, 'ok, keys =', Object.keys(next).length);
}
