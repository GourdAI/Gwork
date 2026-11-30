/* 幂等：补齐后台任务面板 12 语言词条（重复执行只重写这 10 个键，不动其他词条）（chat.bg_task_* / chat.wait_tip_polling）。
 * 键名与值与 PC chat.* 同名同值（PC 侧由另一人同步加，中文为权威源；其余语言为对应译文）。
 * PS 5.1 改 JSON 会乱码：用 node 字节级读写，保持 2 空格缩进 / CRLF / 无 BOM（与既有文件一致）。
 * 插在 chat.detail.edit_failed 之后（chat.* 聚簇），键序全语言一致。 */
'use strict';
const fs = require('fs');
const path = require('path');
const dir = path.resolve(__dirname, '..', 'locale');

const KEYS = [
    'chat.bg_task_bash',
    'chat.bg_task_running_count',
    'chat.bg_task_all_done',
    'chat.bg_task_elapsed_running',
    'chat.bg_task_elapsed_done',
    'chat.bg_task_killed',
    'chat.bg_task_not_found',
    'chat.bg_task_kill_failed',
    'chat.wait_tip_polling',
    'chat.bg_task_close',
];

const T = {
    'zh-Hans': ['后台命令', '{n} 个后台任务运行中', '后台任务已完成', '已运行 {dur}', '已完成', '已终止', '任务已结束', '终止后台任务失败', '正在读取任务输出', '收起'],
    'zh-Hant': ['背景命令', '{n} 個背景任務執行中', '背景任務已完成', '已執行 {dur}', '已完成', '已終止', '任務已結束', '終止背景任務失敗', '正在讀取任務輸出', '收起'],
    en: ['Background command', '{n} background tasks running', 'Background tasks finished', 'Running for {dur}', 'Finished', 'Terminated', 'Task already ended', 'Failed to terminate background task', 'Reading task output…', 'Collapse'],
    de: ['Hintergrundbefehl', '{n} Hintergrundaufgaben aktiv', 'Hintergrundaufgaben abgeschlossen', 'Läuft seit {dur}', 'Abgeschlossen', 'Beendet', 'Aufgabe bereits beendet', 'Hintergrundaufgabe konnte nicht beendet werden', 'Aufgabenausgabe wird gelesen…', 'Einklappen'],
    ja: ['バックグラウンドコマンド', '{n} 件のバックグラウンドタスクを実行中', 'バックグラウンドタスク完了', '実行中 {dur}', '完了', '終了しました', 'タスクは終了しています', 'バックグラウンドタスクを終了できませんでした', 'タスク出力を読み取り中…', '折りたたむ'],
    ru: ['Фоновая команда', 'Фоновых задач выполняется: {n}', 'Фоновые задачи завершены', 'Выполняется {dur}', 'Завершено', 'Прервано', 'Задача уже завершена', 'Не удалось прервать фоновую задачу', 'Чтение вывода задачи…', 'Свернуть'],
    el: ['Εντολή παρασκηνίου', '{n} εργασίες παρασκηνίου σε εκτέλεση', 'Οι εργασίες παρασκηνίου ολοκληρώθηκαν', 'Εκτελείται για {dur}', 'Ολοκληρώθηκε', 'Τερματίστηκε', 'Η εργασία έχει ήδη ολοκληρωθεί', 'Αποτυχία τερματισμού εργασίας παρασκηνίου', 'Ανάγνωση εξόδου εργασίας…', 'Σύμπτυξη'],
    es: ['Comando en segundo plano', '{n} tareas en segundo plano en ejecución', 'Tareas en segundo plano finalizadas', 'En ejecución durante {dur}', 'Finalizado', 'Terminado', 'La tarea ya terminó', 'No se pudo terminar la tarea en segundo plano', 'Leyendo la salida de la tarea…', 'Contraer'],
    fr: ['Commande en arrière-plan', '{n} tâches en arrière-plan en cours', 'Tâches en arrière-plan terminées', 'En cours depuis {dur}', 'Terminé', 'Interrompu', 'La tâche est déjà terminée', 'Échec de l’interruption de la tâche en arrière-plan', 'Lecture de la sortie de la tâche…', 'Réduire'],
    pt: ['Comando em segundo plano', '{n} tarefas em segundo plano em execução', 'Tarefas em segundo plano concluídas', 'Em execução há {dur}', 'Concluído', 'Encerrado', 'A tarefa já terminou', 'Falha ao encerrar a tarefa em segundo plano', 'Lendo a saída da tarefa…', 'Recolher'],
    ro: ['Comandă în fundal', '{n} sarcini în fundal în execuție', 'Sarcinile în fundal s-au încheiat', 'În execuție de {dur}', 'Încheiat', 'Întreruptă', 'Sarcina s-a încheiat deja', 'Nu s-a putut întrerupe sarcina în fundal', 'Se citește ieșirea sarcinii…', 'Restrânge'],
    vi: ['Lệnh chạy nền', '{n} tác vụ nền đang chạy', 'Các tác vụ nền đã hoàn tất', 'Đã chạy {dur}', 'Đã hoàn tất', 'Đã chấm dứt', 'Tác vụ đã kết thúc', 'Không chấm dứt được tác vụ nền', 'Đang đọc kết quả tác vụ…', 'Thu gọn'],
};

let fail = 0;
for (const [lang, vals] of Object.entries(T)) {
    if (vals.length !== KEYS.length) { console.log('FAIL count', lang); fail++; continue; }
    const p = path.join(dir, lang + '.json');
    const raw = fs.readFileSync(p, 'utf8');
    const pack = JSON.parse(raw);
    const out = {};
    let inserted = false;
    for (const [k, v] of Object.entries(pack)) {
        if (KEYS.includes(k)) continue; // idempotent: drop old then re-insert at anchor
        out[k] = v;
        if (k === 'chat.detail.edit_failed') {
            KEYS.forEach((nk, i) => { out[nk] = vals[i]; });
            inserted = true;
        }
    }
    if (!inserted) { console.log('FAIL anchor', lang); fail++; continue; }
    fs.writeFileSync(p, JSON.stringify(out, null, '  ').replace(/\n/g, '\r\n') + '\r\n', 'utf8');
    console.log('OK', lang, Object.keys(out).length);
}
process.exit(fail ? 1 : 0);
