/* 给 12 个语言包补 legal.* 词条（协议页）。逐文件按 login.agreeRequired 行插入，
 * 保持「原有行序 + 行尾逗号」不动（verify:i18n 要求 12 语言 key 集合与顺序一致）。 */
const fs = require('fs');
const path = require('path');
const dir = path.resolve(__dirname, '..', 'locale');

const KEYS = [
	'legal.agreementTitle',
	'legal.privacyTitle',
	'legal.loading',
	'legal.retry',
	'legal.empty',
	'legal.external',
	'legal.open',
	'legal.loadFailed'
];

const TEXT = {
	'zh-Hans': ['用户服务协议', '隐私政策', '加载中…', '重试', '管理员尚未配置该协议', '该协议由外部链接提供', '查看协议', '协议加载失败，请稍后重试'],
	'zh-Hant': ['使用者服務協議', '隱私政策', '載入中…', '重試', '管理員尚未設定該協議', '該協議由外部連結提供', '查看協議', '協議載入失敗，請稍後重試'],
	en: ['User Service Agreement', 'Privacy Policy', 'Loading…', 'Retry', 'The administrator has not configured this document yet.', 'This document is provided as an external link.', 'View document', 'Failed to load the document. Please try again later.'],
	de: ['Nutzungsbedingungen', 'Datenschutzerklärung', 'Wird geladen…', 'Wiederholen', 'Der Administrator hat dieses Dokument noch nicht konfiguriert.', 'Dieses Dokument wird als externer Link bereitgestellt.', 'Dokument ansehen', 'Dokument konnte nicht geladen werden. Bitte versuchen Sie es später erneut.'],
	ja: ['利用規約', 'プライバシーポリシー', '読み込み中…', '再試行', '管理者はまだこの文書を設定していません。', 'この文書は外部リンクとして提供されています。', '文書を表示', '文書の読み込みに失敗しました。後でもう一度お試しください。'],
	ru: ['Пользовательское соглашение', 'Политика конфиденциальности', 'Загрузка…', 'Повторить', 'Администратор ещё не настроил этот документ.', 'Этот документ представлен как внешняя ссылка.', 'Открыть документ', 'Не удалось загрузить документ. Повторите попытку позже.'],
	el: ['Όροι Χρήσης', 'Πολιτική Απορρήτου', 'Φόρτωση…', 'Επανάληψη', 'Ο διαχειριστής δεν έχει ρυθμίσει ακόμη αυτό το έγγραφο.', 'Το έγγραφο παρέχεται ως εξωτερικός σύνδεσμος.', 'Προβολή εγγράφου', 'Αποτυχία φόρτωσης του εγγράφου. Δοκιμάστε ξανά αργότερα.'],
	es: ['Acuerdo de Servicio', 'Política de Privacidad', 'Cargando…', 'Reintentar', 'El administrador aún no ha configurado este documento.', 'Este documento se ofrece como enlace externo.', 'Ver documento', 'No se pudo cargar el documento. Inténtalo de nuevo más tarde.'],
	fr: ['Conditions d\'utilisation', 'Politique de confidentialité', 'Chargement…', 'Réessayer', 'L\'administrateur n\'a pas encore configuré ce document.', 'Ce document est fourni sous forme de lien externe.', 'Voir le document', 'Échec du chargement du document. Veuillez réessayer plus tard.'],
	pt: ['Contrato de Serviço', 'Política de Privacidade', 'Carregando…', 'Tentar novamente', 'O administrador ainda não configurou este documento.', 'Este documento é fornecido como link externo.', 'Ver documento', 'Falha ao carregar o documento. Tente novamente mais tarde.'],
	ro: ['Acordul de servicii', 'Politica de confidențialitate', 'Se încarcă…', 'Reîncearcă', 'Administratorul nu a configurat încă acest document.', 'Acest document este furnizat ca link extern.', 'Vezi documentul', 'Încărcarea documentului a eșuat. Încercați din nou mai târziu.'],
	vi: ['Thỏa thuận dịch vụ', 'Chính sách bảo mật', 'Đang tải…', 'Thử lại', 'Quản trị viên chưa cấu hình tài liệu này.', 'Tài liệu này được cung cấp dưới dạng liên kết bên ngoài.', 'Xem tài liệu', 'Không thể tải tài liệu. Vui lòng thử lại sau.']
};

const ANCHOR = '"login.agreeRequired"';
let failed = 0;
for (const [lang, values] of Object.entries(TEXT)) {
	const file = path.join(dir, lang + '.json');
	const src = fs.readFileSync(file, 'utf8');
	if (src.includes('"legal.agreementTitle"')) { console.log(lang + ': already present, skipped'); continue; }
	const lines = src.split('\n');
	const idx = lines.findIndex((l) => l.includes(ANCHOR));
	if (idx < 0) { console.log('FAIL ' + lang + ': anchor line not found'); failed++; continue; }
	if (!lines[idx].endsWith(',')) { console.log('FAIL ' + lang + ': anchor line is not followed by more keys'); failed++; continue; }
	// 插入点后面还有 home.brand 等既有词条，所以每一条新行都必须带行尾逗号
	// （最后一条漏逗号会让整个 JSON 解析失败 —— 首跑就是这个原因，parse 校验拦住了）
	const added = KEYS.map((k, i) => '\t' + JSON.stringify(k) + ': ' + JSON.stringify(values[i]) + ',');
	lines.splice(idx + 1, 0, ...added);
	const out = lines.join('\n');
	try { JSON.parse(out); } catch (e) { console.log('FAIL ' + lang + ': JSON broken after insert: ' + e.message); failed++; continue; }
	fs.writeFileSync(file, out);
	console.log(lang + ': +' + added.length + ' keys');
}
process.exit(failed === 0 ? 0 : 1);
