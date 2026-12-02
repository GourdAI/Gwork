'use strict';
/* 一次性补齐邮箱换绑相关词条（每语言 18 条新增）：
 *
 * 【2026-12-01 用户报障「换绑第一步一直网络异常」+「未绑邮箱账号第一步验证当前邮箱不合理」】
 * - gwork.errVerify* / errProof* / errFlow* / errEmail* / errBind* / errResend* / errDelivery* /
 *   errStateChanged：后台 controller/secure_verification.go writeSecurityOperationError 的固定
 *   code 此前在移动端没有映射，失败时上屏英文原文 `Verification failed [SECURITY_VERIFICATION_FAILED]`。
 * - rebind.titleBind / submitBind / step1Bind / hintOldBind：未绑邮箱时页面是「绑定」语义，
 *   与 web 端 email-bind-dialog 一致（已绑→换绑，未绑→绑定）。
 * - rebind.step1 由「验证当前邮箱」修正为「验证身份」：第一步实际做的是「输新邮箱 + 验登录密码」，
 *   根本不碰当前邮箱，旧文案与真实流程不符。
 * - rebind.hintOld 由固定「向新旧邮箱发送验证码」修正为「已绑邮箱」语境（未绑走 hintOldBind）。
 *
 * 纪律：纯文本锚点插入，绝不 JSON.parse→stringify 重建（语言包有历史重复 key，
 * 重建会静默合并丢行）。锚点 = "gwork.errInternal" 行（12 份都有），沿用该行缩进与换行符。
 * 运行：node build/add-email-bind-locale-keys.cjs（幂等：已存在则跳过该 key）
 */
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'locale');

// 新增 18 条。占位符与代码调用一致（verify-i18n 会校验）。
const T = {
	'zh-Hans': {
		'gwork.errVerifyFailed': '身份验证失败，请重试',
		'gwork.errVerifyLocked': '验证已被临时锁定，请稍后再试',
		'gwork.errVerifyUnavailable': '当前验证方式不可用',
		'gwork.errProofInvalid': '安全验证已失效，请重新验证',
		'gwork.errFlowInvalid': '验证流程已过期，请重新开始',
		'gwork.errEmailRejected': '该邮箱地址不可用，请更换',
		'gwork.errEmailTaken': '该邮箱已被其他账号使用',
		'gwork.errBindLocked': '验证码错误次数过多，已锁定，请稍后再试',
		'gwork.errResendWait': '发送过于频繁，请稍后再试',
		'gwork.errDeliveryFailed': '验证码邮件发送失败，请检查邮箱地址后重试',
		'gwork.errStateChanged': '账号安全状态已变更，请重新开始',
		'rebind.titleBind': '绑定邮箱',
		'rebind.submitBind': '确认绑定',
		'rebind.step1Bind': '验证身份',
		'rebind.step2Bind': '输入邮箱验证码',
		'rebind.hintOldBind': '为保障账号安全，需先验证登录密码，随后向新邮箱发送验证码。',
		'rebind.newEmailBind': '邮箱地址',
		'rebind.emailPlaceholderBind': '请输入邮箱地址'
	},
	'zh-Hant': {
		'gwork.errVerifyFailed': '身分驗證失敗，請重試',
		'gwork.errVerifyLocked': '驗證已被暫時鎖定，請稍後再試',
		'gwork.errVerifyUnavailable': '目前驗證方式不可用',
		'gwork.errProofInvalid': '安全驗證已失效，請重新驗證',
		'gwork.errFlowInvalid': '驗證流程已過期，請重新開始',
		'gwork.errEmailRejected': '該郵箱地址不可用，請更換',
		'gwork.errEmailTaken': '該郵箱已被其他帳號使用',
		'gwork.errBindLocked': '驗證碼錯誤次數過多，已鎖定，請稍後再試',
		'gwork.errResendWait': '發送過於頻繁，請稍後再試',
		'gwork.errDeliveryFailed': '驗證碼郵件發送失敗，請檢查郵箱地址後重試',
		'gwork.errStateChanged': '帳號安全狀態已變更，請重新開始',
		'rebind.titleBind': '綁定郵箱',
		'rebind.submitBind': '確認綁定',
		'rebind.step1Bind': '驗證身分',
		'rebind.step2Bind': '輸入郵箱驗證碼',
		'rebind.hintOldBind': '為保障帳號安全，需先驗證登入密碼，隨後向新郵箱發送驗證碼。',
		'rebind.newEmailBind': '郵箱地址',
		'rebind.emailPlaceholderBind': '請輸入郵箱地址'
	},
	'en': {
		'gwork.errVerifyFailed': 'Verification failed. Please try again.',
		'gwork.errVerifyLocked': 'Verification is temporarily locked. Please try again later.',
		'gwork.errVerifyUnavailable': 'This verification method is currently unavailable.',
		'gwork.errProofInvalid': 'Security verification is no longer valid. Please verify again.',
		'gwork.errFlowInvalid': 'Verification flow expired. Please start again.',
		'gwork.errEmailRejected': 'This email address cannot be used. Please use another one.',
		'gwork.errEmailTaken': 'This email address is already in use.',
		'gwork.errBindLocked': 'Too many incorrect codes. Please try again later.',
		'gwork.errResendWait': 'Requests are too frequent. Please try again later.',
		'gwork.errDeliveryFailed': 'Failed to send the verification email. Check the address and try again.',
		'gwork.errStateChanged': 'Account security state changed. Please start again.',
		'rebind.titleBind': 'Bind Email',
		'rebind.submitBind': 'Confirm binding',
		'rebind.step1Bind': 'Verify identity',
		'rebind.step2Bind': 'Enter email code',
		'rebind.hintOldBind': 'To protect your account, verify your password first. A code will then be sent to your new email.',
		'rebind.newEmailBind': 'Email address',
		'rebind.emailPlaceholderBind': 'Enter your email address'
	},
	'de': {
		'gwork.errVerifyFailed': 'Verifizierung fehlgeschlagen. Bitte erneut versuchen.',
		'gwork.errVerifyLocked': 'Verifizierung ist vorübergehend gesperrt. Bitte später erneut versuchen.',
		'gwork.errVerifyUnavailable': 'Diese Verifizierungsmethode ist derzeit nicht verfügbar.',
		'gwork.errProofInvalid': 'Die Sicherheitsverifizierung ist nicht mehr gültig. Bitte erneut verifizieren.',
		'gwork.errFlowInvalid': 'Verifizierungsablauf abgelaufen. Bitte neu starten.',
		'gwork.errEmailRejected': 'Diese E-Mail-Adresse kann nicht verwendet werden. Bitte eine andere angeben.',
		'gwork.errEmailTaken': 'Diese E-Mail-Adresse wird bereits verwendet.',
		'gwork.errBindLocked': 'Zu viele falsche Codes. Bitte später erneut versuchen.',
		'gwork.errResendWait': 'Anfragen zu häufig. Bitte später erneut versuchen.',
		'gwork.errDeliveryFailed': 'Verifizierungs-E-Mail konnte nicht gesendet werden. Adresse prüfen und erneut versuchen.',
		'gwork.errStateChanged': 'Kontosicherheitsstatus hat sich geändert. Bitte neu starten.',
		'rebind.titleBind': 'E-Mail verknüpfen',
		'rebind.submitBind': 'Verknüpfung bestätigen',
		'rebind.step1Bind': 'Identität verifizieren',
		'rebind.step2Bind': 'E-Mail-Code eingeben',
		'rebind.hintOldBind': 'Zum Schutz Ihres Kontos wird zuerst Ihr Passwort verifiziert. Anschließend wird ein Code an Ihre neue E-Mail gesendet.',
		'rebind.newEmailBind': 'E-Mail-Adresse',
		'rebind.emailPlaceholderBind': 'E-Mail-Adresse eingeben'
	},
	'ja': {
		'gwork.errVerifyFailed': '認証に失敗しました。もう一度お試しください。',
		'gwork.errVerifyLocked': '認証は一時的にロックされています。しばらくしてからお試しください。',
		'gwork.errVerifyUnavailable': 'この認証方法は現在利用できません。',
		'gwork.errProofInvalid': 'セキュリティ認証が無効になりました。もう一度認証してください。',
		'gwork.errFlowInvalid': '認証フローの有効期限が切れました。最初からやり直してください。',
		'gwork.errEmailRejected': 'このメールアドレスは利用できません。別のアドレスを入力してください。',
		'gwork.errEmailTaken': 'このメールアドレスは既に使用されています。',
		'gwork.errBindLocked': 'コードの入力ミスが多すぎます。しばらくしてからお試しください。',
		'gwork.errResendWait': '送信回数が多すぎます。しばらくしてからお試しください。',
		'gwork.errDeliveryFailed': '認証メールを送信できませんでした。アドレスを確認してもう一度お試しください。',
		'gwork.errStateChanged': 'アカウントのセキュリティ状態が変わりました。最初からやり直してください。',
		'rebind.titleBind': 'メールアドレスを連携',
		'rebind.submitBind': '連携を確定',
		'rebind.step1Bind': '本人確認',
		'rebind.step2Bind': '認証コードを入力',
		'rebind.hintOldBind': 'アカウントを保護するため、まずパスワードを確認します。その後、新しいメールアドレスに認証コードを送信します。',
		'rebind.newEmailBind': 'メールアドレス',
		'rebind.emailPlaceholderBind': 'メールアドレスを入力してください'
	},
	'ru': {
		'gwork.errVerifyFailed': 'Проверка не удалась. Повторите попытку.',
		'gwork.errVerifyLocked': 'Проверка временно заблокирована. Повторите позже.',
		'gwork.errVerifyUnavailable': 'Этот способ проверки сейчас недоступен.',
		'gwork.errProofInvalid': 'Проверка безопасности больше недействительна. Пройдите её снова.',
		'gwork.errFlowInvalid': 'Срок проверки истёк. Начните заново.',
		'gwork.errEmailRejected': 'Этот адрес нельзя использовать. Укажите другой.',
		'gwork.errEmailTaken': 'Этот адрес уже используется.',
		'gwork.errBindLocked': 'Слишком много неверных кодов. Повторите позже.',
		'gwork.errResendWait': 'Слишком частые запросы. Повторите позже.',
		'gwork.errDeliveryFailed': 'Не удалось отправить письмо с кодом. Проверьте адрес и повторите.',
		'gwork.errStateChanged': 'Состояние безопасности аккаунта изменилось. Начните заново.',
		'rebind.titleBind': 'Привязать почту',
		'rebind.submitBind': 'Подтвердить привязку',
		'rebind.step1Bind': 'Подтвердить личность',
		'rebind.step2Bind': 'Введите код из письма',
		'rebind.hintOldBind': 'Для защиты аккаунта сначала подтвердите пароль. Затем код будет отправлен на новый адрес.',
		'rebind.newEmailBind': 'Адрес почты',
		'rebind.emailPlaceholderBind': 'Введите адрес почты'
	},
	'el': {
		'gwork.errVerifyFailed': 'Η επαλήθευση απέτυχε. Δοκιμάστε ξανά.',
		'gwork.errVerifyLocked': 'Η επαλήθευση είναι προσωρινά κλειδωμένη. Δοκιμάστε αργότερα.',
		'gwork.errVerifyUnavailable': 'Αυτή η μέθοδος επαλήθευσης δεν είναι διαθέσιμη.',
		'gwork.errProofInvalid': 'Η επαλήθευση ασφαλείας δεν είναι πλέον έγκυρη. Επαληθεύστε ξανά.',
		'gwork.errFlowInvalid': 'Η διαδικασία επαλήθευσης έληξε. Ξεκινήστε ξανά.',
		'gwork.errEmailRejected': 'Αυτή η διεύθυνση δεν μπορεί να χρησιμοποιηθεί. Χρησιμοποιήστε άλλη.',
		'gwork.errEmailTaken': 'Αυτή η διεύθυνση χρησιμοποιείται ήδη.',
		'gwork.errBindLocked': 'Πολλοί λανθασμένοι κωδικοί. Δοκιμάστε αργότερα.',
		'gwork.errResendWait': 'Πολλές αιτήσεις. Δοκιμάστε αργότερα.',
		'gwork.errDeliveryFailed': 'Αποτυχία αποστολής email. Ελέγξτε τη διεύθυνση και δοκιμάστε ξανά.',
		'gwork.errStateChanged': 'Η κατάσταση ασφαλείας άλλαξε. Ξεκινήστε ξανά.',
		'rebind.titleBind': 'Σύνδεση email',
		'rebind.submitBind': 'Επιβεβαίωση σύνδεσης',
		'rebind.step1Bind': 'Επαλήθευση ταυτότητας',
		'rebind.step2Bind': 'Εισαγωγή κωδικού',
		'rebind.hintOldBind': 'Για την προστασία του λογαριασμού, επαληθεύστε πρώτα τον κωδικό. Στη συνέχεια θα σταλεί κωδικός στο νέο email.',
		'rebind.newEmailBind': 'Διεύθυνση email',
		'rebind.emailPlaceholderBind': 'Εισαγάγετε τη διεύθυνση email'
	},
	'es': {
		'gwork.errVerifyFailed': 'La verificación falló. Inténtalo de nuevo.',
		'gwork.errVerifyLocked': 'La verificación está bloqueada temporalmente. Inténtalo más tarde.',
		'gwork.errVerifyUnavailable': 'Este método de verificación no está disponible.',
		'gwork.errProofInvalid': 'La verificación de seguridad ya no es válida. Verifica de nuevo.',
		'gwork.errFlowInvalid': 'El flujo de verificación expiró. Empieza de nuevo.',
		'gwork.errEmailRejected': 'Esta dirección no se puede usar. Usa otra.',
		'gwork.errEmailTaken': 'Esta dirección ya está en uso.',
		'gwork.errBindLocked': 'Demasiados códigos incorrectos. Inténtalo más tarde.',
		'gwork.errResendWait': 'Solicitudes demasiado frecuentes. Inténtalo más tarde.',
		'gwork.errDeliveryFailed': 'No se pudo enviar el correo de verificación. Revisa la dirección e inténtalo de nuevo.',
		'gwork.errStateChanged': 'El estado de seguridad de la cuenta cambió. Empieza de nuevo.',
		'rebind.titleBind': 'Vincular correo',
		'rebind.submitBind': 'Confirmar vinculación',
		'rebind.step1Bind': 'Verificar identidad',
		'rebind.step2Bind': 'Introduce el código',
		'rebind.hintOldBind': 'Para proteger tu cuenta, verifica primero tu contraseña. Luego se enviará un código a tu nuevo correo.',
		'rebind.newEmailBind': 'Dirección de correo',
		'rebind.emailPlaceholderBind': 'Introduce tu dirección de correo'
	},
	'fr': {
		'gwork.errVerifyFailed': 'Échec de la vérification. Réessayez.',
		'gwork.errVerifyLocked': 'La vérification est temporairement verrouillée. Réessayez plus tard.',
		'gwork.errVerifyUnavailable': 'Cette méthode de vérification est actuellement indisponible.',
		'gwork.errProofInvalid': 'La vérification de sécurité n\'est plus valide. Vérifiez à nouveau.',
		'gwork.errFlowInvalid': 'Le flux de vérification a expiré. Recommencez.',
		'gwork.errEmailRejected': 'Cette adresse ne peut pas être utilisée. Utilisez-en une autre.',
		'gwork.errEmailTaken': 'Cette adresse est déjà utilisée.',
		'gwork.errBindLocked': 'Trop de codes incorrects. Réessayez plus tard.',
		'gwork.errResendWait': 'Requêtes trop fréquentes. Réessayez plus tard.',
		'gwork.errDeliveryFailed': 'Échec de l\'envoi de l\'e-mail de vérification. Vérifiez l\'adresse et réessayez.',
		'gwork.errStateChanged': 'L\'état de sécurité du compte a changé. Recommencez.',
		'rebind.titleBind': 'Lier un e-mail',
		'rebind.submitBind': 'Confirmer la liaison',
		'rebind.step1Bind': 'Vérifier l\'identité',
		'rebind.step2Bind': 'Saisir le code',
		'rebind.hintOldBind': 'Pour protéger votre compte, vérifiez d\'abord votre mot de passe. Un code sera ensuite envoyé à votre nouvelle adresse.',
		'rebind.newEmailBind': 'Adresse e-mail',
		'rebind.emailPlaceholderBind': 'Saisissez votre adresse e-mail'
	},
	'pt': {
		'gwork.errVerifyFailed': 'A verificação falhou. Tente novamente.',
		'gwork.errVerifyLocked': 'A verificação está temporariamente bloqueada. Tente mais tarde.',
		'gwork.errVerifyUnavailable': 'Este método de verificação não está disponível.',
		'gwork.errProofInvalid': 'A verificação de segurança não é mais válida. Verifique novamente.',
		'gwork.errFlowInvalid': 'O fluxo de verificação expirou. Comece de novo.',
		'gwork.errEmailRejected': 'Este endereço não pode ser usado. Use outro.',
		'gwork.errEmailTaken': 'Este endereço já está em uso.',
		'gwork.errBindLocked': 'Muitos códigos incorretos. Tente mais tarde.',
		'gwork.errResendWait': 'Solicitações frequentes demais. Tente mais tarde.',
		'gwork.errDeliveryFailed': 'Falha ao enviar o e-mail de verificação. Verifique o endereço e tente novamente.',
		'gwork.errStateChanged': 'O estado de segurança da conta mudou. Comece de novo.',
		'rebind.titleBind': 'Vincular e-mail',
		'rebind.submitBind': 'Confirmar vinculação',
		'rebind.step1Bind': 'Verificar identidade',
		'rebind.step2Bind': 'Inserir código',
		'rebind.hintOldBind': 'Para proteger sua conta, verifique primeiro sua senha. Um código será enviado ao seu novo e-mail.',
		'rebind.newEmailBind': 'Endereço de e-mail',
		'rebind.emailPlaceholderBind': 'Insira seu endereço de e-mail'
	},
	'ro': {
		'gwork.errVerifyFailed': 'Verificarea a eșuat. Încercați din nou.',
		'gwork.errVerifyLocked': 'Verificarea este blocată temporar. Încercați mai târziu.',
		'gwork.errVerifyUnavailable': 'Această metodă de verificare nu este disponibilă.',
		'gwork.errProofInvalid': 'Verificarea de securitate nu mai este validă. Verificați din nou.',
		'gwork.errFlowInvalid': 'Fluxul de verificare a expirat. Începeți din nou.',
		'gwork.errEmailRejected': 'Această adresă nu poate fi folosită. Folosiți alta.',
		'gwork.errEmailTaken': 'Această adresă este deja folosită.',
		'gwork.errBindLocked': 'Prea multe coduri greșite. Încercați mai târziu.',
		'gwork.errResendWait': 'Cereri prea frecvente. Încercați mai târziu.',
		'gwork.errDeliveryFailed': 'Trimiterea e-mailului de verificare a eșuat. Verificați adresa și încercați din nou.',
		'gwork.errStateChanged': 'Starea de securitate a contului s-a schimbat. Începeți din nou.',
		'rebind.titleBind': 'Leagă e-mailul',
		'rebind.submitBind': 'Confirmă legarea',
		'rebind.step1Bind': 'Verifică identitatea',
		'rebind.step2Bind': 'Introdu codul',
		'rebind.hintOldBind': 'Pentru a vă proteja contul, verificați mai întâi parola. Apoi un cod va fi trimis la noul e-mail.',
		'rebind.newEmailBind': 'Adresă de e-mail',
		'rebind.emailPlaceholderBind': 'Introduceți adresa de e-mail'
	},
	'vi': {
		'gwork.errVerifyFailed': 'Xác minh thất bại. Vui lòng thử lại.',
		'gwork.errVerifyLocked': 'Xác minh tạm thời bị khóa. Vui lòng thử lại sau.',
		'gwork.errVerifyUnavailable': 'Phương thức xác minh này hiện không khả dụng.',
		'gwork.errProofInvalid': 'Xác minh bảo mật không còn hiệu lực. Vui lòng xác minh lại.',
		'gwork.errFlowInvalid': 'Quy trình xác minh đã hết hạn. Vui lòng bắt đầu lại.',
		'gwork.errEmailRejected': 'Địa chỉ này không thể sử dụng. Vui lòng dùng địa chỉ khác.',
		'gwork.errEmailTaken': 'Địa chỉ này đã được sử dụng.',
		'gwork.errBindLocked': 'Quá nhiều mã sai. Vui lòng thử lại sau.',
		'gwork.errResendWait': 'Yêu cầu quá thường xuyên. Vui lòng thử lại sau.',
		'gwork.errDeliveryFailed': 'Gửi email xác minh thất bại. Kiểm tra địa chỉ rồi thử lại.',
		'gwork.errStateChanged': 'Trạng thái bảo mật tài khoản đã thay đổi. Vui lòng bắt đầu lại.',
		'rebind.titleBind': 'Liên kết email',
		'rebind.submitBind': 'Xác nhận liên kết',
		'rebind.step1Bind': 'Xác minh danh tính',
		'rebind.step2Bind': 'Nhập mã xác minh',
		'rebind.hintOldBind': 'Để bảo vệ tài khoản, hãy xác minh mật khẩu trước. Sau đó mã sẽ được gửi tới email mới.',
		'rebind.newEmailBind': 'Địa chỉ email',
		'rebind.emailPlaceholderBind': 'Nhập địa chỉ email'
	}
};

const ANCHOR = '"gwork.errInternal"';
let changed = 0;
for (const lang of Object.keys(T)) {
	const file = path.join(dir, lang + '.json');
	let src = fs.readFileSync(file, 'utf8');
	const pack = JSON.parse(src); // 只读校验，不回写
	const eol = src.includes('\r\n') ? '\r\n' : '\n';
	const lines = src.split(/\r?\n/);
	const idx = lines.findIndex((l) => l.includes(ANCHOR));
	if (idx === -1) throw new Error(lang + ': anchor gwork.errInternal not found');
	const indent = (lines[idx].match(/^\s*/) || [''])[0];

	// 1) 新增
	const add = [];
	for (const [k, v] of Object.entries(T[lang])) {
		if (k in pack) continue; // 幂等
		add.push(indent + JSON.stringify(k) + ': ' + JSON.stringify(v) + ',');
	}
	if (add.length > 0) lines.splice(idx + 1, 0, ...add);

	if (add.length === 0) { console.log(lang + ': nothing to do'); continue; }
	fs.writeFileSync(file, lines.join(eol), 'utf8');
	JSON.parse(fs.readFileSync(file, 'utf8')); // 回读校验 JSON 合法
	changed++;
	console.log(lang + ': +' + add.length + ' keys');
}
console.log('done, files changed:', changed);
