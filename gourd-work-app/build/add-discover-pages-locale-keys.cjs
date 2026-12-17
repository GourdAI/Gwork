#!/usr/bin/env node
/* 一次性脚本：技能页 / 连接器页新增词条（12 语言对齐）。 */
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale') + path.sep;

const KEYS = [
	'discover.searchPlaceholder', 'discover.clear', 'discover.mySkills', 'discover.mySkillsDesc',
	'discover.myConnectors', 'discover.myConnectorsDesc', 'discover.disabled', 'discover.recommend',
	'discover.categoryAll', 'discover.noMore', 'discover.scopeGlobal', 'discover.deviceRequired',
	'discover.installFailed', 'discover.enable', 'discover.disable'
];

const PACKS = {
	'zh-Hans': ['搜索技能', '清空', '我的技能', '使用过和我安装的技能 · {n} 个', '我的连接器', '已安装的连接器 · {n} 个', '已停用', '推荐', '全部', '没有更多了', '全局', '请先选择设备', '安装失败', '启用', '停用'],
	'zh-Hant': ['搜尋技能', '清空', '我的技能', '使用過和我安裝的技能 · {n} 個', '我的連接器', '已安裝的連接器 · {n} 個', '已停用', '推薦', '全部', '沒有更多了', '全域', '請先選擇裝置', '安裝失敗', '啟用', '停用'],
	'en': ['Search skills', 'Clear', 'My skills', 'Skills I use and installed · {n}', 'My connectors', 'Installed connectors · {n}', 'Disabled', 'Recommended', 'All', 'No more', 'Global', 'Please select a device first', 'Install failed', 'Enable', 'Disable'],
	'de': ['Fähigkeiten suchen', 'Leeren', 'Meine Fähigkeiten', 'Genutzte und installierte Fähigkeiten · {n}', 'Meine Connectoren', 'Installierte Connectoren · {n}', 'Deaktiviert', 'Empfohlen', 'Alle', 'Keine weiteren', 'Global', 'Bitte zuerst ein Gerät wählen', 'Installation fehlgeschlagen', 'Aktivieren', 'Deaktivieren'],
	'ja': ['スキルを検索', 'クリア', 'マイスキル', '使用したスキルとインストール済み · {n} 件', 'マイコネクタ', 'インストール済みコネクタ · {n} 件', '無効', 'おすすめ', 'すべて', 'これ以上ありません', 'グローバル', '先にデバイスを選択してください', 'インストールに失敗しました', '有効にする', '無効にする'],
	'ru': ['Поиск навыков', 'Очистить', 'Мои навыки', 'Используемые и установленные навыки · {n}', 'Мои коннекторы', 'Установленные коннекторы · {n}', 'Отключено', 'Рекомендуем', 'Все', 'Больше нет', 'Глобально', 'Сначала выберите устройство', 'Не удалось установить', 'Включить', 'Отключить'],
	'el': ['Αναζήτηση δεξιοτήτων', 'Καθαρισμός', 'Οι δεξιότητές μου', 'Δεξιότητες που χρησιμοποιώ και εγκατεστημένες · {n}', 'Οι συνδέσεις μου', 'Εγκατεστημένες συνδέσεις · {n}', 'Απενεργοποιημένο', 'Προτεινόμενα', 'Όλα', 'Δεν υπάρχουν άλλα', 'Καθολικό', 'Επιλέξτε πρώτα συσκευή', 'Η εγκατάσταση απέτυχε', 'Ενεργοποίηση', 'Απενεργοποίηση'],
	'es': ['Buscar habilidades', 'Limpiar', 'Mis habilidades', 'Habilidades que uso e instaladas · {n}', 'Mis conectores', 'Conectores instalados · {n}', 'Desactivado', 'Recomendados', 'Todo', 'No hay más', 'Global', 'Elige primero un dispositivo', 'Error al instalar', 'Activar', 'Desactivar'],
	'fr': ['Rechercher des compétences', 'Effacer', 'Mes compétences', 'Compétences utilisées et installées · {n}', 'Mes connecteurs', 'Connecteurs installés · {n}', 'Désactivé', 'Recommandés', 'Tout', 'Plus rien', 'Global', "Veuillez d'abord choisir un appareil", "Échec de l'installation", 'Activer', 'Désactiver'],
	'pt': ['Pesquisar habilidades', 'Limpar', 'Minhas habilidades', 'Habilidades que uso e instaladas · {n}', 'Meus conectores', 'Conectores instalados · {n}', 'Desativado', 'Recomendados', 'Tudo', 'Não há mais', 'Global', 'Escolha primeiro um dispositivo', 'Falha ao instalar', 'Ativar', 'Desativar'],
	'ro': ['Caută abilități', 'Șterge', 'Abilitățile mele', 'Abilități folosite și instalate · {n}', 'Conectorii mei', 'Conectori instalați · {n}', 'Dezactivat', 'Recomandate', 'Toate', 'Nu mai sunt', 'Global', 'Alege mai întâi un dispozitiv', 'Instalarea a eșuat', 'Activează', 'Dezactivează'],
	'vi': ['Tìm kỹ năng', 'Xóa', 'Kỹ năng của tôi', 'Kỹ năng đã dùng và đã cài · {n}', 'Trình kết nối của tôi', 'Trình kết nối đã cài · {n}', 'Đã tắt', 'Gợi ý', 'Tất cả', 'Không còn nữa', 'Toàn cục', 'Vui lòng chọn thiết bị trước', 'Cài đặt thất bại', 'Bật', 'Tắt']
};

for (const lang of Object.keys(PACKS)) {
	const file = dir + lang + '.json';
	const pack = JSON.parse(fs.readFileSync(file, 'utf8'));
	const values = PACKS[lang];
	if (values.length !== KEYS.length) throw new Error(lang + ' value count ' + values.length + ' != ' + KEYS.length);
	KEYS.forEach((k, i) => { pack[k] = values[i]; });
	fs.writeFileSync(file, JSON.stringify(pack, null, '\t') + '\n');
	console.log(lang, 'ok, keys =', Object.keys(pack).length);
}
