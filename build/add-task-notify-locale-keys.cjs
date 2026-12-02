'use strict';
/* 一次性补齐「任务收尾提醒」词条（桌面 UI 12 语言，PC 桌面壳 + 浏览器 Web 端共用）。
 * 消费方：gourd-work/desktop/ui/js/app-task-notify.js（headlineFor / bodyFor）。
 * 纪律：纯文本锚点插入，绝不 JSON.parse→stringify 重建（语言包有历史重复 key，重建会静默合并丢行）。
 * 锚点：文件尾部 `  }` + `}`（最后一个顶层块 account 的闭合）。
 * 运行：node build/add-task-notify-locale-keys.cjs（幂等：已存在 task_notify 块则跳过）
 */
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'gourd-work', 'desktop', 'ui', 'locales');

const T = {
	'zh-CN': {
		completed: '任务已完成', question: '等你回答', hitl: '等待审批', max_turns: '已达轮次上限', error: '任务出错',
		untitled: '未命名任务',
		body_completed: '点击查看回复', body_question: '任务暂停，等待你的回答后继续', body_hitl: '任务暂停，等待你批准操作后继续',
		body_max_turns: '任务因达到最大轮次而停止，可继续追问', body_error: '任务因错误中止，打开会话查看详情'
	},
	'zh-TW': {
		completed: '任務已完成', question: '等你回答', hitl: '等待審批', max_turns: '已達輪次上限', error: '任務出錯',
		untitled: '未命名任務',
		body_completed: '點擊查看回覆', body_question: '任務暫停，等待你的回答後繼續', body_hitl: '任務暫停，等待你批准操作後繼續',
		body_max_turns: '任務因達到最大輪次而停止，可繼續追問', body_error: '任務因錯誤中止，開啟對話查看詳情'
	},
	en: {
		completed: 'Task finished', question: 'Needs your answer', hitl: 'Awaiting approval', max_turns: 'Turn limit reached', error: 'Task failed',
		untitled: 'Untitled task',
		body_completed: 'Click to view the reply', body_question: 'Paused — answer the question to continue', body_hitl: 'Paused — approve the action to continue',
		body_max_turns: 'Stopped after reaching the turn limit; you can follow up', body_error: 'Stopped by an error; open the session for details'
	},
	de: {
		completed: 'Aufgabe abgeschlossen', question: 'Antwort erforderlich', hitl: 'Wartet auf Freigabe', max_turns: 'Rundenlimit erreicht', error: 'Aufgabe fehlgeschlagen',
		untitled: 'Unbenannte Aufgabe',
		body_completed: 'Klicken, um die Antwort anzuzeigen', body_question: 'Pausiert – beantworten Sie die Frage, um fortzufahren', body_hitl: 'Pausiert – genehmigen Sie die Aktion, um fortzufahren',
		body_max_turns: 'Nach Erreichen des Rundenlimits gestoppt; Sie können nachfragen', body_error: 'Durch einen Fehler gestoppt; Sitzung für Details öffnen'
	},
	el: {
		completed: 'Η εργασία ολοκληρώθηκε', question: 'Χρειάζεται απάντηση', hitl: 'Αναμένει έγκριση', max_turns: 'Επιτεύχθηκε το όριο γύρων', error: 'Η εργασία απέτυχε',
		untitled: 'Ανώνυμη εργασία',
		body_completed: 'Κάντε κλικ για να δείτε την απάντηση', body_question: 'Σε παύση – απαντήστε για να συνεχίσετε', body_hitl: 'Σε παύση – εγκρίνετε την ενέργεια για να συνεχίσετε',
		body_max_turns: 'Σταμάτησε στο όριο γύρων· μπορείτε να συνεχίσετε με ερώτηση', body_error: 'Σταμάτησε λόγω σφάλματος· ανοίξτε τη συνεδρία για λεπτομέρειες'
	},
	es: {
		completed: 'Tarea completada', question: 'Necesita tu respuesta', hitl: 'Esperando aprobación', max_turns: 'Límite de turnos alcanzado', error: 'La tarea falló',
		untitled: 'Tarea sin título',
		body_completed: 'Haz clic para ver la respuesta', body_question: 'En pausa — responde para continuar', body_hitl: 'En pausa — aprueba la acción para continuar',
		body_max_turns: 'Se detuvo al alcanzar el límite de turnos; puedes continuar preguntando', body_error: 'Se detuvo por un error; abre la sesión para ver detalles'
	},
	fr: {
		completed: 'Tâche terminée', question: 'Réponse requise', hitl: 'En attente d\'approbation', max_turns: 'Limite de tours atteinte', error: 'Échec de la tâche',
		untitled: 'Tâche sans titre',
		body_completed: 'Cliquez pour voir la réponse', body_question: 'En pause — répondez pour continuer', body_hitl: 'En pause — approuvez l\'action pour continuer',
		body_max_turns: 'Arrêtée à la limite de tours ; vous pouvez relancer', body_error: 'Arrêtée par une erreur ; ouvrez la session pour les détails'
	},
	ja: {
		completed: 'タスク完了', question: '回答が必要です', hitl: '承認待ち', max_turns: 'ターン上限に到達', error: 'タスクでエラー',
		untitled: '無題のタスク',
		body_completed: 'クリックして回答を表示', body_question: '一時停止中 — 質問に回答すると再開します', body_hitl: '一時停止中 — 操作を承認すると再開します',
		body_max_turns: 'ターン上限に達したため停止しました。続けて質問できます', body_error: 'エラーで停止しました。セッションを開いて詳細を確認してください'
	},
	pt: {
		completed: 'Tarefa concluída', question: 'Precisa da sua resposta', hitl: 'Aguardando aprovação', max_turns: 'Limite de turnos atingido', error: 'A tarefa falhou',
		untitled: 'Tarefa sem título',
		body_completed: 'Clique para ver a resposta', body_question: 'Pausada — responda para continuar', body_hitl: 'Pausada — aprove a ação para continuar',
		body_max_turns: 'Parada ao atingir o limite de turnos; você pode continuar perguntando', body_error: 'Parada por erro; abra a sessão para ver detalhes'
	},
	ro: {
		completed: 'Sarcină încheiată', question: 'Necesită răspunsul tău', hitl: 'Așteaptă aprobarea', max_turns: 'Limita de runde atinsă', error: 'Sarcina a eșuat',
		untitled: 'Sarcină fără titlu',
		body_completed: 'Faceți clic pentru a vedea răspunsul', body_question: 'În pauză — răspundeți pentru a continua', body_hitl: 'În pauză — aprobați acțiunea pentru a continua',
		body_max_turns: 'Oprită la limita de runde; puteți continua cu o întrebare', body_error: 'Oprită din cauza unei erori; deschideți sesiunea pentru detalii'
	},
	ru: {
		completed: 'Задача завершена', question: 'Нужен ваш ответ', hitl: 'Ожидает подтверждения', max_turns: 'Достигнут лимит ходов', error: 'Ошибка задачи',
		untitled: 'Задача без названия',
		body_completed: 'Нажмите, чтобы открыть ответ', body_question: 'Пауза — ответьте на вопрос, чтобы продолжить', body_hitl: 'Пауза — подтвердите действие, чтобы продолжить',
		body_max_turns: 'Остановлена по лимиту ходов; можно продолжить вопросом', body_error: 'Остановлена из-за ошибки; откройте сессию для подробностей'
	},
	vi: {
		completed: 'Tác vụ đã hoàn thành', question: 'Cần bạn trả lời', hitl: 'Đang chờ phê duyệt', max_turns: 'Đã đạt giới hạn lượt', error: 'Tác vụ gặp lỗi',
		untitled: 'Tác vụ chưa đặt tên',
		body_completed: 'Nhấp để xem câu trả lời', body_question: 'Tạm dừng — trả lời để tiếp tục', body_hitl: 'Tạm dừng — phê duyệt thao tác để tiếp tục',
		body_max_turns: 'Đã dừng khi đạt giới hạn lượt; bạn có thể hỏi tiếp', body_error: 'Dừng do lỗi; mở phiên để xem chi tiết'
	}
};

let changed = 0;
for (const lang of Object.keys(T)) {
	const file = path.join(dir, lang + '.json');
	const src = fs.readFileSync(file, 'utf8');
	const pack = JSON.parse(src); // 只读校验
	if (pack.task_notify) { console.log(lang + ': task_notify exists, skip'); continue; }
	const eol = src.includes('\r\n') ? '\r\n' : '\n';
	const lines = src.split(/\r?\n/);
	// 从尾部找最后一个非空行（应为 "}"），其前一行应为 "  }"（account 块闭合）
	let i = lines.length - 1;
	while (i >= 0 && lines[i].trim() === '') i--;
	if (lines[i].trim() !== '}' || !/^ {2}\}\s*$/.test(lines[i - 1])) throw new Error(lang + ': unexpected tail shape');
	const indent = '  ';
	const entries = Object.entries(T[lang]).map(([k, v], idx, arr) => '    ' + JSON.stringify(k) + ': ' + JSON.stringify(v) + (idx < arr.length - 1 ? ',' : ''));
	const block = [indent + JSON.stringify('task_notify') + ': {'].concat(entries).concat([indent + '}']);
	// 给 account 块的闭合 "  }" 补逗号
	lines[i - 1] = lines[i - 1] + ',';
	lines.splice(i, 0, ...block);
	fs.writeFileSync(file, lines.join(eol), 'utf8');
	JSON.parse(fs.readFileSync(file, 'utf8')); // 回读校验
	changed++;
	console.log(lang + ': +task_notify (' + entries.length + ' keys)');
}
console.log('done, files changed:', changed);
