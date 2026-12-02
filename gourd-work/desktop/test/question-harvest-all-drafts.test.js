'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
/* 契约测试（2026-12-02 用户报障「选了选项→下一步→切回上一题补一句→发送，补充/选项丢失」）：
 * 用 vm 跑 app-message.js 真实状态机函数，锁定 harvestQuestionInputOnSubmit 的新口径：
 *   ① 提交时收割【全部题】草稿（旧版只收 current，别题的草稿静默丢弃）；
 *   ② 草稿有键即以草稿为准，空串 = 清空（旧版忽略「全选删掉再发送」）；
 *   ③ 已跳过的题不被草稿复活；底部主输入框文本只归当前题；
 *   ④ 单选改选时收编先手写的自定义文本为补充（旧版只读 supplement，把它顶掉）。 */
const fs = require('fs'), path = require('path'), vm = require('vm');
const src = fs.readFileSync(path.resolve(__dirname, '..', 'ui', 'js', 'app-message.js'), 'utf8');
function extract(name) {
    const clean = src.replace(/\/\*[\s\S]*?\*\//g, '');
    const i = clean.indexOf('function ' + name + '('); if (i < 0) throw new Error(name);
    const o = clean.indexOf('{', i); let d = 1, j = o + 1;
    while (d > 0) { if (clean[j] === '{') d++; else if (clean[j] === '}') d--; j++; }
    return clean.slice(i, j);
}
const names = ['normalizeQuestionArgs', 'createQuestionCardState', 'questionAnswerFor', 'questionIsMultiSelect', 'questionSelectedLabels',
    'questionOptionSelected', 'composeQuestionAnswerText', 'composeMultiQuestionAnswer', 'questionIsAllAnswered', 'questionOthersAllAnswered',
    'questionHasPendingInput', 'questionSubmitMode', 'advanceQuestionCursor', 'nextUnansweredQuestionIndex', 'applyQuestionOptionAnswer',
    'toggleQuestionMultiOption', 'unselectQuestionOption', 'applyQuestionSupplement', 'applyQuestionCustomAnswer', 'skipQuestionAnswer',
    'skippedAnswer', 'fillUnansweredAsSkipped', 'buildQuestionAnswersPayload', 'harvestQuestionInputOnSubmit'];
const box = { input: '' };
const sb = { console, activeSessionId: 's', getInputText: () => box.input, clearInput: () => { box.input = ''; }, syncQuestionCard: () => {} };
vm.createContext(sb);
vm.runInContext(names.map(extract).join('\n') + '\nthis.harvest = harvestQuestionInputOnSubmit;', sb);
const questions = sb.normalizeQuestionArgs({ questions: [
    { header: 'Q1', options: [{ label: 'A' }, { label: 'B' }] },
    { header: 'Q2', options: [{ label: 'C' }, { label: 'D' }] }] });


function run(title, expect0, steps) {
    const st = sb.createQuestionCardState('act', questions);
    box.input = '';
    steps(st, () => sb.harvest({ sessionId: 's' }, st));
    const ans = sb.buildQuestionAnswersPayload(st).answers;
    const got = ans.map(a => `#${a.index} text="${a.text}"`).join(' | ');
    test('★ ' + title, () => { assert.equal(got, expect0); });
}
const clickOpt = (st, i, label) => { st.current = i; sb.applyQuestionOptionAnswer(st, i, label); };
const typeInCard = (st, i, s) => { st.current = i; st.drafts[i] = s; };   // input 事件只写 drafts

run('场景1：Q1 选 A → Q2 选 C → 切回 Q1 补一句(不回车) → 发送',
    '#0 text="A（补充：补充-不要动数据库）" | #1 text="C"',
    (st, H) => { clickOpt(st, 0, 'A'); clickOpt(st, 1, 'C'); typeInCard(st, 0, '补充-不要动数据库'); H(); });

run('场景2：Q1 选 A → 切回 Q1 补一句不回车 → 发送',
    '#0 text="A（补充：补充X）" | #1 text=""',
    (st, H) => { clickOpt(st, 0, 'A'); typeInCard(st, 0, '补充X'); H(); });

run('场景3：Q1 选 A + 已确认补充 S → 切回 Q1 全选删掉(不回车) → 发送',
    '#0 text="A" | #1 text=""',
    (st, H) => { clickOpt(st, 0, 'A'); st.current = 0; sb.applyQuestionSupplement(st, 0, 'S'); typeInCard(st, 0, ''); H(); });

run('场景4：Q1 先手写自定义 T(Enter) → 再点选项 A → 发送',
    '#0 text="A（补充：T）" | #1 text=""',
    (st, H) => { st.current = 0; sb.applyQuestionCustomAnswer(st, 0, 'T'); clickOpt(st, 0, 'A'); H(); });

run('场景5：Q2 补一句不回车 → 翻回 Q1 → 发送（Q2 草稿谁收？）',
    '#0 text="A" | #1 text="C（补充：Q2补充）"',
    (st, H) => { clickOpt(st, 0, 'A'); clickOpt(st, 1, 'C'); typeInCard(st, 1, 'Q2补充'); st.current = 0; H(); });

run('场景6：底部主输入框打字 → 发送（只归当前题）',
    '#0 text="A（补充：底部这句）" | #1 text="C"',
    (st, H) => { clickOpt(st, 0, 'A'); clickOpt(st, 1, 'C'); st.current = 0; box.input = '底部这句'; H(); });

run('场景7：X 跳过剩余 → 发送：已跳过题不被草稿复活',
    '#0 text="" | #1 text=""',
    (st, H) => { sb.fillUnansweredAsSkipped(st); st.drafts[0] = '残留'; H(); });

run('场景8：未点选项纯打字不回车 → 发送 = 自定义答案',
    '#0 text="手写" | #1 text=""',
    (st, H) => { typeInCard(st, 0, '手写'); H(); });

