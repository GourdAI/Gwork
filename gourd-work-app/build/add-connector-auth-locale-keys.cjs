#!/usr/bin/env node
/* 一次性脚本：为「技能详情 / 连接器详情 + 授权配置（token 令牌 / OAuth 登录授权）」
   补 12 语言词条。追加到各语言文件末尾（12 个文件顺序一致，verify-i18n 的
   key 集合 + 占位符集合校验都能过：{name} / {label} 必须逐语言一致）。 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale') + path.sep;

const KEYS = [
	'discover.skillDetail',
	'discover.connectTitle',
	'discover.connectorIntro',
	'discover.connect',
	'discover.authTitle',
	'discover.authConnected',
	'discover.authNeed',
	'discover.authNone',
	'discover.authTokenLabel',
	'discover.authTokenPlaceholder',
	'discover.authHowToGet',
	'discover.authSave',
	'discover.authSaving',
	'discover.authLogin',
	'discover.authRelogin',
	'discover.authCancel',
	'discover.authClear',
	'discover.authWaiting',
	'discover.authWaitingHint',
	'discover.authDesktopHint',
	'discover.authDeviceIntro',
	'discover.authDeviceHint',
	'discover.authFailed',
	'discover.authTokenRequired'
];

const PACKS = {
	'zh-Hans': ['技能详情', '连接 {name}', '连接器介绍', '连接', '授权配置', '已授权', '未授权', '该连接器不需要授权',
		'接口令牌', '粘贴{label}', '如何获取{label}？', '保存', '保存中…', '登录授权', '重新授权', '取消授权', '清除凭据',
		'等待授权…', '已在电脑端浏览器打开授权页，请在电脑上完成授权，本页会自动更新',
		'点「登录授权」后会在电脑端浏览器打开授权页', '点「登录授权」获取验证码与授权链接',
		'在授权页输入上方验证码完成授权', '授权失败', '请先填写{label}'],
	'zh-Hant': ['技能詳情', '連接 {name}', '連接器介紹', '連接', '授權設定', '已授權', '未授權', '該連接器不需要授權',
		'介面權杖', '貼上{label}', '如何取得{label}？', '儲存', '儲存中…', '登入授權', '重新授權', '取消授權', '清除憑證',
		'等待授權…', '已在電腦端瀏覽器開啟授權頁，請在電腦上完成授權，本頁會自動更新',
		'點「登入授權」後會在電腦端瀏覽器開啟授權頁', '點「登入授權」取得驗證碼與授權連結',
		'在授權頁輸入上方驗證碼完成授權', '授權失敗', '請先填寫{label}'],
	'en': ['Skill details', 'Connect {name}', 'About this connector', 'Connect', 'Authorization', 'Authorized', 'Not authorized',
		'This connector needs no authorization', 'Access token', 'Paste {label}', 'How to get {label}?', 'Save', 'Saving…',
		'Sign in to authorize', 'Authorize again', 'Cancel authorization', 'Clear credentials', 'Waiting for authorization…',
		"The authorization page has been opened in your computer's browser — finish it there and this page updates automatically",
		'Tapping "Sign in to authorize" opens the authorization page in your computer\'s browser',
		'Tap "Sign in to authorize" to get a code and an authorization link',
		'Enter the code above on the authorization page to finish', 'Authorization failed', 'Please enter {label} first'],
	'de': ['Skill-Details', '{name} verbinden', 'Über diesen Konnektor', 'Verbinden', 'Autorisierung', 'Autorisiert', 'Nicht autorisiert',
		'Dieser Konnektor benötigt keine Autorisierung', 'Zugriffstoken', '{label} einfügen', 'Wie erhalte ich {label}?', 'Speichern',
		'Wird gespeichert…', 'Anmelden und autorisieren', 'Erneut autorisieren', 'Autorisierung abbrechen', 'Zugangsdaten löschen',
		'Warte auf Autorisierung…',
		'Die Autorisierungsseite wurde im Browser Ihres Computers geöffnet – schließen Sie sie dort ab, diese Seite aktualisiert sich automatisch',
		'„Anmelden und autorisieren“ öffnet die Autorisierungsseite im Browser Ihres Computers',
		'„Anmelden und autorisieren“ holt einen Code und einen Autorisierungslink',
		'Geben Sie den Code oben auf der Autorisierungsseite ein', 'Autorisierung fehlgeschlagen', 'Bitte zuerst {label} eingeben'],
	'ja': ['スキル詳細', '{name} を接続', 'コネクタの説明', '接続', '認可設定', '認可済み', '未認可', 'このコネクタは認可不要です',
		'アクセストークン', '{label} を貼り付け', '{label} の取得方法', '保存', '保存中…', 'ログインして認可', '再認可', '認可をキャンセル',
		'認証情報を削除', '認可を待っています…',
		'パソコンのブラウザに認可ページを開きました。パソコン側で認可を完了してください（この画面は自動で更新されます）',
		'「ログインして認可」をタップするとパソコンのブラウザで認可ページが開きます',
		'「ログインして認可」をタップすると認可コードとリンクが表示されます',
		'認可ページで上のコードを入力して認可を完了してください', '認可に失敗しました', '先に {label} を入力してください'],
	'ru': ['Детали навыка', 'Подключить {name}', 'О коннекторе', 'Подключить', 'Авторизация', 'Авторизовано', 'Не авторизовано',
		'Этот коннектор не требует авторизации', 'Токен доступа', 'Вставьте {label}', 'Как получить {label}?', 'Сохранить',
		'Сохранение…', 'Войти и авторизовать', 'Авторизовать снова', 'Отменить авторизацию', 'Очистить учётные данные',
		'Ожидание авторизации…',
		'Страница авторизации открыта в браузере на компьютере — завершите её там, эта страница обновится автоматически',
		'Нажатие «Войти и авторизовать» откроет страницу авторизации в браузере на компьютере',
		'Нажатие «Войти и авторизовать» покажет код и ссылку для авторизации',
		'Введите код выше на странице авторизации', 'Авторизация не удалась', 'Сначала введите {label}'],
	'el': ['Λεπτομέρειες δεξιότητας', 'Σύνδεση {name}', 'Σχετικά με τον σύνδεσμο', 'Σύνδεση', 'Εξουσιοδότηση', 'Εξουσιοδοτημένο',
		'Μη εξουσιοδοτημένο', 'Αυτός ο σύνδεσμος δεν απαιτεί εξουσιοδότηση', 'Διακριτικό πρόσβασης', 'Επικόλληση {label}',
		'Πώς να αποκτήσετε {label};', 'Αποθήκευση', 'Αποθήκευση…', 'Σύνδεση και εξουσιοδότηση', 'Νέος έλεγχος ταυτότητας',
		'Ακύρωση εξουσιοδότησης', 'Διαγραφή διαπιστευτηρίων', 'Αναμονή εξουσιοδότησης…',
		'Η σελίδα εξουσιοδότησης άνοιξε στον browser του υπολογιστή σας — ολοκληρώστε την εκεί και αυτή η σελίδα θα ενημερωθεί αυτόματα',
		'Το «Σύνδεση και εξουσιοδότηση» ανοίγει τη σελίδα εξουσιοδότησης στον browser του υπολογιστή σας',
		'Το «Σύνδεση και εξουσιοδότηση» σάς δίνει κωδικό και σύνδεσμο εξουσιοδότησης',
		'Εισαγάγετε τον παραπάνω κωδικό στη σελίδα εξουσιοδότησης', 'Η εξουσιοδότηση απέτυχε', 'Συμπληρώστε πρώτα το {label}'],
	'es': ['Detalles de la habilidad', 'Conectar {name}', 'Acerca del conector', 'Conectar', 'Autorización', 'Autorizado',
		'No autorizado', 'Este conector no requiere autorización', 'Token de acceso', 'Pega {label}', '¿Cómo obtener {label}?',
		'Guardar', 'Guardando…', 'Iniciar sesión y autorizar', 'Volver a autorizar', 'Cancelar autorización', 'Borrar credenciales',
		'Esperando autorización…',
		'La página de autorización se abrió en el navegador de tu ordenador: complétala allí y esta página se actualizará sola',
		'«Iniciar sesión y autorizar» abre la página de autorización en el navegador de tu ordenador',
		'«Iniciar sesión y autorizar» muestra un código y un enlace de autorización',
		'Introduce el código de arriba en la página de autorización', 'La autorización falló', 'Introduce primero {label}'],
	'fr': ['Détails de la compétence', 'Connecter {name}', 'À propos du connecteur', 'Connecter', 'Autorisation', 'Autorisé',
		'Non autorisé', 'Ce connecteur ne requiert aucune autorisation', "Jeton d'accès", 'Coller {label}', 'Comment obtenir {label} ?',
		'Enregistrer', 'Enregistrement…', 'Se connecter et autoriser', 'Réautoriser', "Annuler l'autorisation",
		'Effacer les identifiants', "En attente d'autorisation…",
		"La page d'autorisation s'est ouverte dans le navigateur de votre ordinateur : terminez-la là-bas, cette page se mettra à jour automatiquement",
		'« Se connecter et autoriser » ouvre la page d\'autorisation dans le navigateur de votre ordinateur',
		'« Se connecter et autoriser » affiche un code et un lien d\'autorisation',
		'Saisissez le code ci-dessus dans la page d\'autorisation', "Échec de l'autorisation", 'Veuillez d\'abord saisir {label}'],
	'pt': ['Detalhes da habilidade', 'Conectar {name}', 'Sobre o conector', 'Conectar', 'Autorização', 'Autorizado', 'Não autorizado',
		'Este conector não requer autorização', 'Token de acesso', 'Cole {label}', 'Como obter {label}?', 'Salvar', 'Salvando…',
		'Entrar e autorizar', 'Autorizar novamente', 'Cancelar autorização', 'Limpar credenciais', 'Aguardando autorização…',
		'A página de autorização abriu no navegador do seu computador — conclua por lá e esta página será atualizada automaticamente',
		'«Entrar e autorizar» abre a página de autorização no navegador do seu computador',
		'«Entrar e autorizar» mostra um código e um link de autorização',
		'Digite o código acima na página de autorização', 'A autorização falhou', 'Informe primeiro {label}'],
	'ro': ['Detalii abilitate', 'Conectează {name}', 'Despre conector', 'Conectează', 'Autorizare', 'Autorizat', 'Neautorizat',
		'Acest conector nu necesită autorizare', 'Token de acces', 'Lipește {label}', 'Cum obții {label}?', 'Salvează', 'Se salvează…',
		'Autentifică-te și autorizează', 'Reautorizează', 'Anulează autorizarea', 'Șterge credențialele', 'Se așteaptă autorizarea…',
		'Pagina de autorizare s-a deschis în browserul computerului tău — finalizează acolo, iar această pagină se va actualiza automat',
		'„Autentifică-te și autorizează” deschide pagina de autorizare în browserul computerului tău',
		'„Autentifică-te și autorizează” afișează un cod și un link de autorizare',
		'Introdu codul de mai sus în pagina de autorizare', 'Autorizarea a eșuat', 'Introdu mai întâi {label}'],
	'vi': ['Chi tiết kỹ năng', 'Kết nối {name}', 'Giới thiệu trình kết nối', 'Kết nối', 'Cấu hình ủy quyền', 'Đã ủy quyền',
		'Chưa ủy quyền', 'Trình kết nối này không cần ủy quyền', 'Mã truy cập', 'Dán {label}', 'Cách lấy {label}?', 'Lưu',
		'Đang lưu…', 'Đăng nhập và ủy quyền', 'Ủy quyền lại', 'Hủy ủy quyền', 'Xóa thông tin xác thực', 'Đang chờ ủy quyền…',
		'Trang ủy quyền đã mở trong trình duyệt trên máy tính — hãy hoàn tất ở đó, trang này sẽ tự động cập nhật',
		'Nhấn «Đăng nhập và ủy quyền» sẽ mở trang ủy quyền trong trình duyệt trên máy tính',
		'Nhấn «Đăng nhập và ủy quyền» để lấy mã và liên kết ủy quyền',
		'Nhập mã ở trên vào trang ủy quyền để hoàn tất', 'Ủy quyền thất bại', 'Vui lòng nhập {label} trước']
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
