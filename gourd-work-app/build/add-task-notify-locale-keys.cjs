/* 补齐「任务收尾提醒」词条（移动端 12 语言）。
 * 消费方：utils/task-notify.ts（headlineFor / bodyFor）。键名与桌面 UI locales 的 task_notify.* 对齐，
 * 移动端是扁平 key，故用 task_notify.xxx 形式。
 * 纪律同 add-voice-permission-keys.cjs：纯文本锚点插入，不 JSON.parse→stringify 重建（防历史重复 key 丢行）。
 * 锚点：每个文件最后一个条目 "chat.bg_task_close"（12 文件均为尾部最后一键，2026-12 核实）。
 * 运行：node build/add-task-notify-locale-keys.cjs（幂等）。 */
'use strict';
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale');

const KEYS = ['completed', 'question', 'hitl', 'max_turns', 'error', 'untitled',
	'body_completed', 'body_question', 'body_hitl', 'body_max_turns', 'body_error'];

const T = {
	'zh-Hans': ['任务已完成', '等你回答', '等待审批', '已达轮次上限', '任务出错', '未命名任务',
		'点击查看回复', '任务暂停，回答后继续', '任务暂停，批准操作后继续', '已达最大轮次，可继续追问', '任务出错中止，打开会话查看'],
	'zh-Hant': ['任務已完成', '等你回答', '等待審批', '已達輪次上限', '任務出錯', '未命名任務',
		'點擊查看回覆', '任務暫停，回答後繼續', '任務暫停，批准操作後繼續', '已達最大輪次，可繼續追問', '任務出錯中止，開啟對話查看'],
	en: ['Task finished', 'Needs your answer', 'Awaiting approval', 'Turn limit reached', 'Task failed', 'Untitled task',
		'Tap to view the reply', 'Paused — answer to continue', 'Paused — approve to continue', 'Max turns reached; you can follow up', 'Stopped by an error; open the session'],
	de: ['Aufgabe abgeschlossen', 'Antwort erforderlich', 'Wartet auf Freigabe', 'Rundenlimit erreicht', 'Aufgabe fehlgeschlagen', 'Unbenannte Aufgabe',
		'Tippen, um die Antwort anzuzeigen', 'Pausiert – antworten Sie, um fortzufahren', 'Pausiert – genehmigen Sie, um fortzufahren', 'Maximale Runden erreicht; Sie können nachfragen', 'Durch einen Fehler gestoppt; Sitzung öffnen'],
	el: ['Η εργασία ολοκληρώθηκε', 'Χρειάζεται απάντηση', 'Αναμένει έγκριση', 'Επιτεύχθηκε το όριο γύρων', 'Η εργασία απέτυχε', 'Ανώνυμη εργασία',
		'Πατήστε για να δείτε την απάντηση', 'Σε παύση – απαντήστε για να συνεχίσετε', 'Σε παύση – εγκρίνετε για να συνεχίσετε', 'Φτάσατε το όριο γύρων· μπορείτε να συνεχίσετε', 'Σταμάτησε λόγω σφάλματος· ανοίξτε τη συνεδρία'],
	es: ['Tarea completada', 'Necesita tu respuesta', 'Esperando aprobación', 'Límite de turnos alcanzado', 'La tarea falló', 'Tarea sin título',
		'Toca para ver la respuesta', 'En pausa — responde para continuar', 'En pausa — aprueba para continuar', 'Límite de turnos alcanzado; puedes continuar', 'Detenida por un error; abre la sesión'],
	fr: ['Tâche terminée', 'Réponse requise', 'En attente d\'approbation', 'Limite de tours atteinte', 'Échec de la tâche', 'Tâche sans titre',
		'Touchez pour voir la réponse', 'En pause — répondez pour continuer', 'En pause — approuvez pour continuer', 'Limite de tours atteinte ; vous pouvez relancer', 'Arrêtée par une erreur ; ouvrez la session'],
	ja: ['タスク完了', '回答が必要です', '承認待ち', 'ターン上限に到達', 'タスクでエラー', '無題のタスク',
		'タップして回答を表示', '一時停止中 — 回答すると再開します', '一時停止中 — 承認すると再開します', '上限に達しました。続けて質問できます', 'エラーで停止しました。セッションを開いてください'],
	pt: ['Tarefa concluída', 'Precisa da sua resposta', 'Aguardando aprovação', 'Limite de turnos atingido', 'A tarefa falhou', 'Tarefa sem título',
		'Toque para ver a resposta', 'Pausada — responda para continuar', 'Pausada — aprove para continuar', 'Limite de turnos atingido; você pode continuar', 'Parada por erro; abra a sessão'],
	ro: ['Sarcină încheiată', 'Necesită răspunsul tău', 'Așteaptă aprobarea', 'Limita de runde atinsă', 'Sarcina a eșuat', 'Sarcină fără titlu',
		'Atingeți pentru a vedea răspunsul', 'În pauză — răspundeți pentru a continua', 'În pauză — aprobați pentru a continua', 'Limita de runde atinsă; puteți continua', 'Oprită din cauza unei erori; deschideți sesiunea'],
	ru: ['Задача завершена', 'Нужен ваш ответ', 'Ожидает подтверждения', 'Достигнут лимит ходов', 'Ошибка задачи', 'Задача без названия',
		'Нажмите, чтобы открыть ответ', 'Пауза — ответьте, чтобы продолжить', 'Пауза — подтвердите, чтобы продолжить', 'Достигнут лимит ходов; можно продолжить вопросом', 'Остановлена из-за ошибки; откройте сессию'],
	vi: ['Tác vụ đã hoàn thành', 'Cần bạn trả lời', 'Đang chờ phê duyệt', 'Đã đạt giới hạn lượt', 'Tác vụ gặp lỗi', 'Tác vụ chưa đặt tên',
		'Nhấn để xem câu trả lời', 'Tạm dừng — trả lời để tiếp tục', 'Tạm dừng — phê duyệt để tiếp tục', 'Đã đạt giới hạn lượt; bạn có thể hỏi tiếp', 'Dừng do lỗi; mở phiên để xem']
};

let changed = 0;
for (const lang of Object.keys(T)) {
	const file = path.join(dir, lang + '.json');
	const src = fs.readFileSync(file, 'utf8');
	const pack = JSON.parse(src);
	if ('task_notify.completed' in pack) { console.log(lang + ': exists, skip'); continue; }
	if (T[lang].length !== KEYS.length) throw new Error(lang + ': translation count mismatch');
	const eol = src.includes('\r\n') ? '\r\n' : '\n';
	const lines = src.split(/\r?\n/);
	let i = lines.length - 1;
	while (i >= 0 && lines[i].trim() === '') i--;
	if (lines[i].trim() !== '}') throw new Error(lang + ': tail is not "}"');
	if (!/^\s*"chat\.bg_task_close":/.test(lines[i - 1])) throw new Error(lang + ': anchor chat.bg_task_close not at tail: ' + lines[i - 1]);
	if (!/,\s*$/.test(lines[i - 1])) lines[i - 1] = lines[i - 1] + ',';
	const add = KEYS.map((k, idx) => '  ' + JSON.stringify('task_notify.' + k) + ': ' + JSON.stringify(T[lang][idx]) + (idx < KEYS.length - 1 ? ',' : ''));
	lines.splice(i, 0, ...add);
	fs.writeFileSync(file, lines.join(eol), 'utf8');
	JSON.parse(fs.readFileSync(file, 'utf8'));
	changed++;
	console.log(lang + ': +task_notify (' + KEYS.length + ' keys)');
}
console.log('done, files changed:', changed);
