#!/usr/bin/env node
/* 一次性脚本：为「定时任务改版 + 发现页入口化 + 技能/连接器独立页」补 12 语言词条。
   追加到各语言文件末尾（12 个文件顺序一致，verify-i18n 的 key 集合/顺序校验都过）。 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale') + path.sep;

const KEYS = [
	'scheduled.tabTasks', 'scheduled.tabResults', 'scheduled.createTitle', 'scheduled.namePlaceholder',
	'scheduled.promptLabel', 'scheduled.promptPlaceholder', 'scheduled.modelDefault', 'scheduled.frequency',
	'scheduled.modeCycle', 'scheduled.modeInterval', 'scheduled.modeOnce',
	'scheduled.cycleDaily', 'scheduled.cycleWorkday', 'scheduled.cycleWeekend',
	'scheduled.cycleMon', 'scheduled.cycleTue', 'scheduled.cycleWed', 'scheduled.cycleThu',
	'scheduled.cycleFri', 'scheduled.cycleSat', 'scheduled.cycleSun',
	'scheduled.intervalLabel', 'scheduled.dateLabel', 'scheduled.timeLabel',
	'scheduled.validity', 'scheduled.validityHint', 'scheduled.startDate', 'scheduled.endDate',
	'scheduled.createBtn', 'scheduled.creating', 'scheduled.nameRequired', 'scheduled.promptRequired',
	'scheduled.timeRequired', 'scheduled.dateRequired', 'scheduled.intervalRequired',
	'scheduled.dateRangeInvalid', 'scheduled.createFailed', 'scheduled.resultsEmpty', 'scheduled.noResult',
	'scheduled.menuRun', 'scheduled.menuRemove', 'scheduled.paused', 'scheduled.onceAt',
	'scheduled.deviceRequired',
	'discover.skillsDesc', 'discover.connectorsDesc'
];

const PACKS = {
	'zh-Hans': ['任务', '结果', '新建定时任务', '输入任务名称', '提示词', '输入提示词，描述任务要做什么', '跟随默认模型', '执行频率',
		'周期', '间隔', '单次', '每天', '工作日', '周末', '周一', '周二', '周三', '周四', '周五', '周六', '周日',
		'每隔（分钟）', '日期', '时间', '有效期', '留空表示长期有效', '开始日期', '结束日期', '新建', '创建中…',
		'请输入任务名称', '请输入提示词', '请选择时间', '请选择日期', '请输入间隔分钟数', '结束日期不能早于开始日期',
		'创建失败', '暂无执行结果', '尚未执行', '立即执行', '删除', '已暂停', '{date} {time}（单次）', '请先选择设备',
		'技能市场与管理', '连接器市场与管理'],
	'zh-Hant': ['任務', '結果', '新增定時任務', '輸入任務名稱', '提示詞', '輸入提示詞，描述任務要做什麼', '跟隨預設模型', '執行頻率',
		'週期', '間隔', '單次', '每天', '工作日', '週末', '週一', '週二', '週三', '週四', '週五', '週六', '週日',
		'每隔（分鐘）', '日期', '時間', '有效期', '留空表示長期有效', '開始日期', '結束日期', '新增', '建立中…',
		'請輸入任務名稱', '請輸入提示詞', '請選擇時間', '請選擇日期', '請輸入間隔分鐘數', '結束日期不能早於開始日期',
		'建立失敗', '暫無執行結果', '尚未執行', '立即執行', '刪除', '已暫停', '{date} {time}（單次）', '請先選擇裝置',
		'技能市集與管理', '連接器市集與管理'],
	'en': ['Tasks', 'Results', 'New scheduled task', 'Task name', 'Prompt', 'Describe what the task should do', 'Follow default model', 'Frequency',
		'Cycle', 'Interval', 'Once', 'Every day', 'Workdays', 'Weekends', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday',
		'Every (minutes)', 'Date', 'Time', 'Validity', 'Leave empty for no expiry', 'Start date', 'End date', 'Create', 'Creating…',
		'Please enter a task name', 'Please enter a prompt', 'Please pick a time', 'Please pick a date', 'Please enter the interval in minutes',
		'The end date cannot be earlier than the start date', 'Failed to create', 'No results yet', 'Not run yet', 'Run now', 'Delete', 'Paused',
		'{date} {time} (once)', 'Please select a device first', 'Skill market and management', 'Connector market and management'],
	'de': ['Aufgaben', 'Ergebnisse', 'Neue geplante Aufgabe', 'Aufgabenname', 'Prompt', 'Beschreibe, was die Aufgabe tun soll', 'Standardmodell folgen', 'Häufigkeit',
		'Zyklus', 'Intervall', 'Einmal', 'Täglich', 'Werktage', 'Wochenende', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag',
		'Alle (Minuten)', 'Datum', 'Uhrzeit', 'Gültigkeit', 'Leer lassen für unbegrenzte Gültigkeit', 'Startdatum', 'Enddatum', 'Erstellen', 'Wird erstellt…',
		'Bitte einen Aufgabennamen eingeben', 'Bitte einen Prompt eingeben', 'Bitte eine Uhrzeit wählen', 'Bitte ein Datum wählen', 'Bitte das Intervall in Minuten eingeben',
		'Das Enddatum darf nicht vor dem Startdatum liegen', 'Erstellen fehlgeschlagen', 'Noch keine Ergebnisse', 'Noch nicht ausgeführt', 'Jetzt ausführen', 'Löschen', 'Pausiert',
		'{date} {time} (einmal)', 'Bitte zuerst ein Gerät wählen', 'Skill-Markt und Verwaltung', 'Connector-Markt und Verwaltung'],
	'ja': ['タスク', '結果', '定期タスクを作成', 'タスク名を入力', 'プロンプト', 'タスクの内容を記入', 'デフォルトモデルに従う', '実行頻度',
		'周期', '間隔', '1回', '毎日', '平日', '週末', '月曜日', '火曜日', '水曜日', '木曜日', '金曜日', '土曜日', '日曜日',
		'毎（分）', '日付', '時刻', '有効期間', '空欄で無期限', '開始日', '終了日', '作成', '作成中…',
		'タスク名を入力してください', 'プロンプトを入力してください', '時刻を選択してください', '日付を選択してください', '間隔（分）を入力してください',
		'終了日は開始日より前にできません', '作成に失敗しました', '結果はまだありません', '未実行', '今すぐ実行', '削除', '一時停止中',
		'{date} {time}（1回）', '先にデバイスを選択してください', 'スキル市場と管理', 'コネクタ市場と管理'],
	'ru': ['Задачи', 'Результаты', 'Новая задача по расписанию', 'Название задачи', 'Промпт', 'Опишите, что должна делать задача', 'Модель по умолчанию', 'Частота',
		'Цикл', 'Интервал', 'Один раз', 'Каждый день', 'Будни', 'Выходные', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье',
		'Каждые (минут)', 'Дата', 'Время', 'Срок действия', 'Оставьте пустым — без срока', 'Дата начала', 'Дата окончания', 'Создать', 'Создание…',
		'Введите название задачи', 'Введите промпт', 'Выберите время', 'Выберите дату', 'Введите интервал в минутах',
		'Дата окончания не может быть раньше даты начала', 'Не удалось создать', 'Результатов пока нет', 'Ещё не выполнялась', 'Выполнить сейчас', 'Удалить', 'Приостановлена',
		'{date} {time} (один раз)', 'Сначала выберите устройство', 'Рынок и управление навыками', 'Рынок и управление коннекторами'],
	'el': ['Εργασίες', 'Αποτελέσματα', 'Νέα προγραμματισμένη εργασία', 'Όνομα εργασίας', 'Προτροπή', 'Περιγράψτε τι πρέπει να κάνει η εργασία', 'Χρήση προεπιλεγμένου μοντέλου', 'Συχνότητα',
		'Κύκλος', 'Διάστημα', 'Μία φορά', 'Κάθε μέρα', 'Εργάσιμες', 'Σαββατοκύριακο', 'Δευτέρα', 'Τρίτη', 'Τετάρτη', 'Πέμπτη', 'Παρασκευή', 'Σάββατο', 'Κυριακή',
		'Κάθε (λεπτά)', 'Ημερομηνία', 'Ώρα', 'Ισχύς', 'Αφήστε κενό για απεριόριστη ισχύ', 'Ημερομηνία έναρξης', 'Ημερομηνία λήξης', 'Δημιουργία', 'Δημιουργία…',
		'Πληκτρολογήστε όνομα εργασίας', 'Πληκτρολογήστε προτροπή', 'Επιλέξτε ώρα', 'Επιλέξτε ημερομηνία', 'Πληκτρολογήστε το διάστημα σε λεπτά',
		'Η ημερομηνία λήξης δεν μπορεί να είναι πριν την έναρξη', 'Η δημιουργία απέτυχε', 'Δεν υπάρχουν αποτελέσματα', 'Δεν έχει εκτελεστεί', 'Εκτέλεση τώρα', 'Διαγραφή', 'Σε παύση',
		'{date} {time} (μία φορά)', 'Επιλέξτε πρώτα συσκευή', 'Αγορά και διαχείριση δεξιοτήτων', 'Αγορά και διαχείριση συνδέσεων'],
	'es': ['Tareas', 'Resultados', 'Nueva tarea programada', 'Nombre de la tarea', 'Indicación', 'Describe qué debe hacer la tarea', 'Seguir el modelo predeterminado', 'Frecuencia',
		'Ciclo', 'Intervalo', 'Una vez', 'Cada día', 'Días laborables', 'Fines de semana', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo',
		'Cada (minutos)', 'Fecha', 'Hora', 'Vigencia', 'Déjalo vacío para sin caducidad', 'Fecha de inicio', 'Fecha de fin', 'Crear', 'Creando…',
		'Introduce el nombre de la tarea', 'Introduce la indicación', 'Elige una hora', 'Elige una fecha', 'Introduce el intervalo en minutos',
		'La fecha de fin no puede ser anterior a la de inicio', 'No se pudo crear', 'Aún no hay resultados', 'Aún no ejecutada', 'Ejecutar ahora', 'Eliminar', 'En pausa',
		'{date} {time} (una vez)', 'Elige primero un dispositivo', 'Mercado y gestión de habilidades', 'Mercado y gestión de conectores'],
	'fr': ['Tâches', 'Résultats', 'Nouvelle tâche planifiée', 'Nom de la tâche', 'Invite', 'Décrivez ce que la tâche doit faire', 'Suivre le modèle par défaut', 'Fréquence',
		'Cycle', 'Intervalle', 'Une fois', 'Tous les jours', 'Jours ouvrés', 'Week-end', 'Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi', 'Dimanche',
		'Toutes les (minutes)', 'Date', 'Heure', 'Validité', 'Laisser vide pour une validité illimitée', 'Date de début', 'Date de fin', 'Créer', 'Création…',
		'Veuillez saisir un nom de tâche', 'Veuillez saisir une invite', 'Veuillez choisir une heure', 'Veuillez choisir une date', "Veuillez saisir l'intervalle en minutes",
		'La date de fin ne peut pas précéder la date de début', 'Échec de la création', 'Aucun résultat', 'Pas encore exécutée', 'Exécuter maintenant', 'Supprimer', 'En pause',
		'{date} {time} (une fois)', "Veuillez d'abord choisir un appareil", 'Marché et gestion des compétences', 'Marché et gestion des connecteurs'],
	'pt': ['Tarefas', 'Resultados', 'Nova tarefa agendada', 'Nome da tarefa', 'Instrução', 'Descreva o que a tarefa deve fazer', 'Seguir o modelo padrão', 'Frequência',
		'Ciclo', 'Intervalo', 'Uma vez', 'Todos os dias', 'Dias úteis', 'Fins de semana', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado', 'Domingo',
		'A cada (minutos)', 'Data', 'Hora', 'Validade', 'Deixe vazio para validade ilimitada', 'Data de início', 'Data de fim', 'Criar', 'Criando…',
		'Informe o nome da tarefa', 'Informe a instrução', 'Escolha um horário', 'Escolha uma data', 'Informe o intervalo em minutos',
		'A data de fim não pode ser anterior à de início', 'Falha ao criar', 'Ainda sem resultados', 'Ainda não executada', 'Executar agora', 'Excluir', 'Pausada',
		'{date} {time} (uma vez)', 'Escolha primeiro um dispositivo', 'Mercado e gestão de habilidades', 'Mercado e gestão de conectores'],
	'ro': ['Sarcini', 'Rezultate', 'Sarcină programată nouă', 'Numele sarcinii', 'Prompt', 'Descrie ce trebuie să facă sarcina', 'Urmează modelul implicit', 'Frecvență',
		'Ciclu', 'Interval', 'O dată', 'Zilnic', 'Zile lucrătoare', 'Weekend', 'Luni', 'Marți', 'Miercuri', 'Joi', 'Vineri', 'Sâmbătă', 'Duminică',
		'La fiecare (minute)', 'Dată', 'Oră', 'Valabilitate', 'Lasă gol pentru valabilitate nelimitată', 'Data de început', 'Data de sfârșit', 'Creează', 'Se creează…',
		'Introdu numele sarcinii', 'Introdu promptul', 'Alege o oră', 'Alege o dată', 'Introdu intervalul în minute',
		'Data de sfârșit nu poate fi anterioară celei de început', 'Crearea a eșuat', 'Încă nu există rezultate', 'Neexecutată încă', 'Rulează acum', 'Șterge', 'În pauză',
		'{date} {time} (o dată)', 'Alege mai întâi un dispozitiv', 'Piață și gestionare abilități', 'Piață și gestionare conectori'],
	'vi': ['Tác vụ', 'Kết quả', 'Tác vụ định kỳ mới', 'Nhập tên tác vụ', 'Câu lệnh', 'Mô tả tác vụ cần làm gì', 'Theo mô hình mặc định', 'Tần suất',
		'Chu kỳ', 'Khoảng cách', 'Một lần', 'Mỗi ngày', 'Ngày làm việc', 'Cuối tuần', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy', 'Chủ Nhật',
		'Mỗi (phút)', 'Ngày', 'Giờ', 'Thời hạn', 'Để trống nghĩa là không hết hạn', 'Ngày bắt đầu', 'Ngày kết thúc', 'Tạo', 'Đang tạo…',
		'Vui lòng nhập tên tác vụ', 'Vui lòng nhập câu lệnh', 'Vui lòng chọn giờ', 'Vui lòng chọn ngày', 'Vui lòng nhập khoảng cách (phút)',
		'Ngày kết thúc không được sớm hơn ngày bắt đầu', 'Tạo thất bại', 'Chưa có kết quả', 'Chưa chạy lần nào', 'Chạy ngay', 'Xóa', 'Đã tạm dừng',
		'{date} {time} (một lần)', 'Vui lòng chọn thiết bị trước', 'Chợ và quản lý kỹ năng', 'Chợ và quản lý trình kết nối']
};

const langs = Object.keys(PACKS);
for (const l of langs) {
	const file = dir + l + '.json';
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	const values = PACKS[l];
	if (values.length !== KEYS.length) throw new Error(l + ' value count ' + values.length + ' != ' + KEYS.length);
	KEYS.forEach((k, i) => { pack[k] = values[i]; });
	fs.writeFileSync(file, JSON.stringify(pack, null, '\t') + '\n');
	console.log(l, 'ok, keys =', Object.keys(pack).length);
}
