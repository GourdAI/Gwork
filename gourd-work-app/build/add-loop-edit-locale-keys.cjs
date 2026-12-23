#!/usr/bin/env node
/* 一次性脚本：为移动端定时任务「编辑 / 启用·停用」补 12 语言词条（2026-12-20）。
   追加到各语言文件末尾（12 个文件顺序一致，verify-i18n 的 key 集合/顺序校验都能过）。 */
const fs = require('fs');
const path = require('path');
const appDir = path.join(__dirname, '..', 'locale');

const LANGS = ['zh-Hans', 'zh-Hant', 'en', 'de', 'ja', 'ru', 'el', 'es', 'fr', 'pt', 'ro', 'vi'];

/** key → 12 语言文案 */
const KEYS = {
	'scheduled.menuEdit': {
		'zh-Hans': '编辑',
		'zh-Hant': '編輯',
		en: 'Edit',
		de: 'Bearbeiten',
		ja: '編集',
		ru: 'Изменить',
		el: 'Επεξεργασία',
		es: 'Editar',
		fr: 'Modifier',
		pt: 'Editar',
		ro: 'Editează',
		vi: 'Sửa'
	},
	'scheduled.menuEnable': {
		'zh-Hans': '启用',
		'zh-Hant': '啟用',
		en: 'Enable',
		de: 'Aktivieren',
		ja: '有効にする',
		ru: 'Включить',
		el: 'Ενεργοποίηση',
		es: 'Activar',
		fr: 'Activer',
		pt: 'Ativar',
		ro: 'Activează',
		vi: 'Bật'
	},
	'scheduled.menuDisable': {
		'zh-Hans': '停用',
		'zh-Hant': '停用',
		en: 'Disable',
		de: 'Deaktivieren',
		ja: '無効にする',
		ru: 'Отключить',
		el: 'Απενεργοποίηση',
		es: 'Desactivar',
		fr: 'Désactiver',
		pt: 'Desativar',
		ro: 'Dezactivează',
		vi: 'Tắt'
	},
	'scheduled.editTitle': {
		'zh-Hans': '编辑定时任务',
		'zh-Hant': '編輯定時任務',
		en: 'Edit scheduled task',
		de: 'Geplante Aufgabe bearbeiten',
		ja: '定期タスクを編集',
		ru: 'Изменить задачу по расписанию',
		el: 'Επεξεργασία προγραμματισμένης εργασίας',
		es: 'Editar tarea programada',
		fr: 'Modifier la tâche planifiée',
		pt: 'Editar tarefa agendada',
		ro: 'Editează sarcina programată',
		vi: 'Sửa tác vụ định kỳ'
	},
	'scheduled.saveBtn': {
		'zh-Hans': '保存',
		'zh-Hant': '儲存',
		en: 'Save',
		de: 'Speichern',
		ja: '保存',
		ru: 'Сохранить',
		el: 'Αποθήκευση',
		es: 'Guardar',
		fr: 'Enregistrer',
		pt: 'Salvar',
		ro: 'Salvează',
		vi: 'Lưu'
	},
	'scheduled.saving': {
		'zh-Hans': '保存中…',
		'zh-Hant': '儲存中…',
		en: 'Saving…',
		de: 'Wird gespeichert…',
		ja: '保存中…',
		ru: 'Сохранение…',
		el: 'Αποθήκευση…',
		es: 'Guardando…',
		fr: 'Enregistrement…',
		pt: 'Salvando…',
		ro: 'Se salvează…',
		vi: 'Đang lưu…'
	}
};

let fail = 0;
for (const l of LANGS) {
	const file = path.join(appDir, l + '.json');
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	for (const [key, table] of Object.entries(KEYS)) {
		const v = table[l];
		if (typeof v !== 'string' || v.length === 0) {
			console.error('FAIL missing copy: ' + l + ' ' + key);
			fail++;
			continue;
		}
		pack[key] = v;
	}
	// TAB 缩进：locale/*.json 仓库现有格式是制表符，写成 2 空格会产生整文件重排的噪音 diff
	fs.writeFileSync(file, JSON.stringify(pack, null, '\t') + '\n');
	console.log('OK ' + l + ' +' + Object.keys(KEYS).length + ' keys (total ' + Object.keys(pack).length + ')');
}
process.exit(fail === 0 ? 0 : 1);
