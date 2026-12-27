'use strict';
/**
 * DOM 停泊契约（2026-12-25）：折叠态的思考/工具正文不再驻留 DOM。
 *
 * 实测口径（CDP 接入运行中的 WebView2，1280×860、35 条消息的会话）：
 *   body 总节点 160,197，其中 display:none 的 .thinking-block-body / .tool-card-body 内 108,012 个；
 *   停泊后 164,085 → 64,076（-100,009 节点，-61%），embedder 堆 52.4MB → 40.8MB。
 * 下面这些断言锁住「省内存」与「不弄坏内容」两条边界，缺一条就会退化成
 * 「要么不省，要么展开是空的/预览 iframe 消失」。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ui = path.resolve(__dirname, '..', 'ui');
const park = fs.readFileSync(path.join(ui, 'js', 'app-dom-park.js'), 'utf8');
const turn = fs.readFileSync(path.join(ui, 'js', 'app-turn-display.js'), 'utf8');
const message = fs.readFileSync(path.join(ui, 'js', 'app-message.js'), 'utf8');
const bootstrap = fs.readFileSync(path.join(ui, 'js', 'app-bootstrap.js'), 'utf8');

test('停泊模块必须在批次折叠/消息渲染脚本之前装载', () => {
    const parkIdx = bootstrap.indexOf('/js/app-dom-park.js');
    const turnIdx = bootstrap.indexOf('/js/app-turn-display.js');
    const msgIdx = bootstrap.indexOf('/js/app-message.js');
    assert.ok(parkIdx > 0, 'app-bootstrap.js 未装载 app-dom-park.js');
    assert.ok(parkIdx < turnIdx && parkIdx < msgIdx,
        'app-dom-park.js 必须早于 app-turn-display.js / app-message.js（那两处改完折叠类后同步调用它）');
});

test('停泊只动隐藏的正文容器，且还原的是同一份 HTML（不重新解析 markdown）', () => {
    assert.match(park, /BODY_SELECTOR\s*=\s*'\.thinking-block-body, \.tool-card-body'/);
    /* 还原必须走 insertAdjacentHTML（原始 HTML 往返），不得触发 marked/hljs 重跑 */
    assert.match(park, /insertAdjacentHTML\('afterbegin', rec\.html\)/);
    assert.doesNotMatch(park, /marked\.|hljs\./);
});

test('停泊的安全边界一条都不能少：流式 / iframe / 交互控件 / mermaid / 链接', () => {
    /* 流式中停泊会丢正在写入的落点 */
    assert.match(park, /function isStreaming\(/);
    assert.match(park, /_streamMd/);
    assert.match(park, /closest\('\.streaming'\)|closest\("\.streaming"\)/);
    /* 序列化会销毁 srcdoc iframe 的 document，且无法原样还原 */
    assert.match(park, /UNSAFE_SELECTOR[\s\S]*iframe/);
    /* 链接与按钮上可能挂着直接监听器，innerHTML 往返会丢 */
    assert.match(park, /UNSAFE_SELECTOR[\s\S]*a\[href\]/);
    assert.match(park, /button:not\(\.code-copy-btn\):not\(\.code-preview-btn\)/);
    /* mermaid 进程可能还在排队注入 */
    assert.match(park, /\.language-mermaid/);
    /* 还原后必须重绑代码块按钮监听 */
    assert.match(park, /addCodeBlockButtons\(body\)/);
});

test('停泊有总开关，且默认开启', () => {
    assert.match(park, /gourd\.domPark/);
    assert.match(park, /function setEnabled\(/);
    assert.match(park, /enabled:\s*enabled/);
});

test('停泊在两条折叠入口都接了：applyMembers 与 noteProcessInsert', () => {
    const applyIdx = turn.indexOf('function applyMembers(header, open)');
    assert.ok(applyIdx > 0, 'applyMembers 未找到');
    const applyBody = turn.slice(applyIdx, turn.indexOf('function createHeader', applyIdx));
    assert.match(applyBody, /GourdDomPark\.syncMember\(ms\[p\]\)/,
        'applyMembers 改完成员折叠类后必须收敛正文（且早于 refreshWindow 量高度）');
    const insertIdx = turn.indexOf("if (header.getAttribute('data-batch-open') === 'false') {");
    assert.ok(insertIdx > 0, 'noteProcessInsert 的继承折叠态分支未找到');
    const insertBody = turn.slice(insertIdx, insertIdx + 700);
    assert.match(insertBody, /GourdDomPark\.syncMember\(el\)/,
        '后到成员一出生就是折叠的，必须同样收敛');
});

test('思考块与工具卡的展开开关都接了停泊', () => {
    assert.match(message, /toggleClass\('expanded'\);[\s\S]{0,400}GourdDomPark\.syncMember\(block\)/,
        '思考块展开/收起必须收敛正文');
    assert.match(message, /toggleClass\('expanded'\);[\s\S]{0,400}GourdDomPark\.syncMember\(card\)/,
        '工具卡展开/收起必须收敛正文');
});

test('秒级 ticker：页面不可见整拍跳过，查询根收窄到可见会话容器', () => {
    const start = turn.indexOf('function startTicker()');
    assert.ok(start > 0, 'startTicker 未找到');
    /* 只看每秒那一拍：resize 兜底是防抖 200ms 的低频路径，保留 document 查询无妨。 */
    const end = turn.indexOf("window.addEventListener('resize'", start);
    const body = turn.slice(start, end > start ? end : start + 4000);
    assert.match(body, /if \(document\.hidden === true\) return;/,
        '最小化/遮挡时整拍跳过（回前台下一拍自愈）');
    assert.match(turn, /function activeScope\(/);
    assert.match(body, /var scope = activeScope\(\);/);
    assert.doesNotMatch(body, /document\.querySelectorAll\('\.turn-batch-header/,
        '三次全文档查询必须换成 scope（会话 DOM 十万级节点时这是常驻 CPU/GC 压力源）');
});

/* ===== 2026-12-25 code review 补：写方约定与观察者收敛 ===== */

test('写方约定：任何清空/重写正文容器的路径必须先 invalidate（否则旧 HTML 会被前置还原）', () => {
    /* ensureToolCardBody（懒构建）与展开全文（appendExpandFullBtn）都整块重写卡体 */
    const ensureIdx = message.indexOf('function ensureToolCardBody(cardEl)');
    assert.ok(ensureIdx > 0, 'ensureToolCardBody 未找到');
    const ensureBody = message.slice(ensureIdx, message.indexOf('window.ensureToolCardBody', ensureIdx));
    assert.match(ensureBody, /GourdDomPark\.invalidate\(bodyEl\)[\s\S]{0,200}bodyEl\.innerHTML = ''/,
        'ensureToolCardBody 重建卡体前必须作废停泊记录');
    const fullIdx = message.indexOf("'/web/chat/replay/full?sessionId='");
    assert.ok(fullIdx > 0, 'appendExpandFullBtn 未找到');
    const fullBody = message.slice(fullIdx, fullIdx + 900);
    assert.match(fullBody, /GourdDomPark\.invalidate\(bodyEl\)[\s\S]{0,200}bodyEl\.innerHTML = ''/,
        '展开全文重写卡体前必须作废停泊记录');
    /* HITL 接管：清空审批卡体 */
    assert.match(message, /GourdDomPark\.invalidate\(approvedBody\)/, 'HITL 接管清空卡体前必须作废');
    /* 审批卡复用收口：停泊了审批文本，紧接着要把新结果写进同一卡体 */
    assert.match(message, /GourdDomPark\.syncMember\(rc\);[\s\S]{0,400}GourdDomPark\.invalidate\(rc\)/,
        '审批卡复用分支必须在停泊后、ensureToolCardBody 前作废');
});

test('写方约定：按当前 DOM 结构定位子节点前必须先 restore（思考块复用路径）', () => {
    const idx = message.indexOf('var reused = h._lastFinishedThinkingBlockEl;');
    assert.ok(idx > 0, '思考块复用分支未找到');
    const body = message.slice(idx, idx + 900);
    assert.match(body, /GourdDomPark\.restore\(reused\)[\s\S]{0,200}find\('\.thinking-block-body'\)/,
        '复用块必须先还原正文，再按 DOM 找 .thinking-inner-out');
});

test('停泊记录与计数器同增减：invalidate/restore 导出，移除成员时作废记录', () => {
    assert.match(park, /function dropBody\(/, '必须有统一的作废出口');
    assert.match(park, /function invalidate\(/);
    assert.match(park, /function restore\(/);
    assert.match(park, /invalidate:\s*invalidate/);
    assert.match(park, /restore:\s*restore/);
    /* 记录删除与计数必须在同一个函数里成对出现，防止 stats 永久漂移 */
    const dropIdx = park.indexOf('function dropBody(');
    const dropBody = park.slice(dropIdx, park.indexOf('function parkBody(', dropIdx));
    assert.match(dropBody, /parked\.delete\(body\)/);
    assert.match(dropBody, /parkedBodies--/);
    assert.match(dropBody, /parkedNodes -=/);
    assert.match(dropBody, /parkedChars -=/);
    /* restoreBody 必须走 dropBody，而不是自己再写一遍 delete（否则漏减计数） */
    const restoreIdx = park.indexOf('function restoreBody(');
    const restoreBody = park.slice(restoreIdx, park.indexOf('function bodiesOf(', restoreIdx));
    assert.match(restoreBody, /dropBody\(body\)/, 'restoreBody 必须复用 dropBody 收计数');
    assert.doesNotMatch(restoreBody, /parked\.delete\(/);
    /* 成员被整体移除（切会话/整轮重绘）时记录必须作废 */
    assert.match(park, /function dropRecordsIn\(/);
    assert.match(park, /dropRecordsIn\(rec\.removedNodes\[r\]\)/);
    /* 但「搬动」（摘下又插回，别处仍在文档里）不得作废记录，否则正文永久丢失 */
    assert.match(park, /rec\.removedNodes\[r\]\.isConnected\) continue;/,
        '被搬动而非删除的成员必须保留停泊记录');
});

test('还原后必须重绑图片灯箱（img 上的 click 监听同样会随 innerHTML 往返丢失）', () => {
    assert.match(park, /addImageLightbox\(body\)/);
});

test('兜底观察者只收敛脏成员，不再每拍全量扫会话', () => {
    assert.match(park, /function markMember\(/);
    assert.match(park, /function takeDirty\(/);
    /* 只认成员自身的 class（memberHidden 的唯一依据），不再监听 style */
    assert.match(park, /attributeFilter:\s*\['class'\]/);
    assert.doesNotMatch(park, /attributeFilter:\s*\['class',\s*'style'\]/);
    /* 收敛回调里不得出现全量扫描 */
    const sweepIdx = park.indexOf('function scheduleSweep()');
    const sweepBody = park.slice(sweepIdx, park.indexOf('function installObserver(', sweepIdx));
    assert.doesNotMatch(sweepBody, /syncAll\(/, '收敛回调不得全量扫（十万级节点下是常驻 CPU/GC 压力源）');
    assert.doesNotMatch(sweepBody, /querySelectorAll\(/, '收敛回调不得再查文档');
    assert.match(sweepBody, /takeDirty\(\)/);
});

test('安全边界补：<script> 一律不碰（停泊/还原是一次 innerHTML 往返）', () => {
    assert.match(park, /UNSAFE_SELECTOR[\s\S]*script/);
});
