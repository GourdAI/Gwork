// Add three missing locale keys introduced by interact-card / model-sheet changes.
// Run via powershell + node.exe. ASCII source only; values are UTF-8 literals.
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'locale');
const translations = {
  'zh-Hans.json': ['已同意执行：{name}', '当前模型：{name}', '模型配置'],
  'zh-Hant.json': ['已同意執行：{name}', '當前模型：{name}', '模型設定'],
  'en.json':      ['Approved: {name}', 'Current model: {name}', 'Model config'],
  'de.json':      ['Freigegeben: {name}', 'Aktuelles Modell: {name}', 'Modellkonfiguration'],
  'es.json':      ['Aprobado: {name}', 'Modelo actual: {name}', 'Configuración del modelo'],
  'fr.json':      ['Approuvé : {name}', 'Modèle actuel : {name}', 'Configuration du modèle'],
  'ja.json':      ['承認済み: {name}', '現在のモデル: {name}', 'モデル設定'],
  'ko.json':      ['승인됨: {name}', '현재 모델: {name}', '모델 설정'],
  'pt.json':      ['Aprovado: {name}', 'Modelo atual: {name}', 'Configuração do modelo'],
  'ro.json':      ['Aprobat: {name}', 'Model curent: {name}', 'Configurare model'],
  'ru.json':      ['Одобрено: {name}', 'Текущая модель: {name}', 'Настройка модели'],
  'vi.json':      ['Đã phê duyệt: {name}', 'Mô hình hiện tại: {name}', 'Cấu hình mô hình'],
  'el.json':      ['Εγκρίθηκε: {name}', 'Τρέχον μοντέλο: {name}', 'Ρυθμίσεις μοντέλου'],
};
const keys = ['chat.interact.approvedTool', 'model.config.current', 'model.config.title'];
const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
for (const f of files) {
  const p = path.join(dir, f);
  const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
  let changed = false;
  const vals = translations[f] || translations['en.json'];
  keys.forEach((k, i) => {
    if (typeof obj[k] !== 'string' || !obj[k].length) { obj[k] = vals[i]; changed = true; }
  });
  if (changed) {
    fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    console.log('updated', f);
  } else {
    console.log('ok', f);
  }
}
