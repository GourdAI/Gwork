'use strict';
/* ===== build/sim-ask-input.cjs =====
 * 问答卡输入框「本地草稿」行为级模拟（app-interact-card.uvue 的 syncDrafts / draftOf / setDraft）。
 *
 * 【为什么需要】2026-12-22 用户报障「移动端问答卡还是输入不了文字」。
 * 旧实现是受控输入：输入框 :value 直读会话仓库作答态，每敲一个字都要
 * emit → app-chat → hook → 仓库 → 整片重渲染 → 属性下发 六段异步才回到原生 input；
 * 任何一段迟到都会把旧串写回 EditText（setText 抹字 / 光标跳位 / 清拼音合成区）。
 * 改成【本组件本地草稿】后，这个文件负责证明三件事（verify-mobile-fixes 只能查字面量）：
 *   ① 打字期间（该输入框聚焦）仓库回灌绝不得覆盖用户手里的草稿；
 *   ② 没聚焦时外部作答态变化（恢复/他端作答）必须照常回灌；
 *   ③ 失焦后以仓库为准（仓库拒收时不留「看得见却没被采纳」的假答案）。
 *
 * 【做法】从 .uvue 里按大括号配平抽出真实函数源码 → typescript transpile →
 * 用虚拟 props / 虚拟 ref 执行。抽的是真实代码，不是复制改写；改坏 .uvue 这里必红。
 *
 * 运行：node build/sim-ask-input.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');

const APP = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(APP, 'components', 'app-interact-card', 'app-interact-card.uvue'), 'utf8');

/** 按大括号配平抽出 `function name(` 的完整源码（含函数体） */
function extractFn(name) {
	const start = SRC.indexOf('function ' + name + '(');
	assert.ok(start >= 0, 'missing function ' + name + ' in app-interact-card.uvue');
	let i = SRC.indexOf('{', start);
	let depth = 0;
	for (let k = i; k < SRC.length; k++) {
		const ch = SRC[k];
		if (ch === '{') depth++;
		else if (ch === '}') {
			depth--;
			if (depth === 0) return SRC.slice(start, k + 1);
		}
	}
	throw new Error('unbalanced braces for ' + name);
}

const code = ['syncDrafts', 'draftOf', 'setDraft', 'syncDraftAt', 'syncDraftTo'].map(extractFn).join('\n\n');
const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;

function makeRig(init) {
	const state = {
		focusedIndex: init.focusedIndex ?? -1,
		answers: init.answers ?? ['']
	};
	const props = {
		block: {
			id: init.blockId ?? 'b1',
			questions: init.questions ?? props_questions(init),
			answers: state.answers.map((s) => ({ supplement: s, text: s, selectedLabel: '', selectedLabels: [] }))
		}
	};
	function props_questions(o) {
		const n = (o.answers ?? ['']).length;
		const out = [];
		for (let i = 0; i < n; i++) out.push({ header: 'q' + i, multiSelect: false });
		return out;
	}
	// answerOf：与 .uvue 里同名函数的语义一致（越界给一份空作答）
	const answerOf = (index) => {
		const list = props.block.answers;
		if (index < 0 || index >= list.length) return { supplement: '' };
		return list[index];
	};
	const ref = (v) => ({ value: v });
	// eslint-disable-next-line no-new-func
	const factory = new Function('props', 'ref', 'answerOf', 'state',
		'let focusedIndex = state.focusedIndex;'
		+ 'const drafts = ref([]);'
		+ js
		+ '\nreturn { syncDrafts, draftOf, setDraft, syncDraftAt, drafts,'
		+ ' setFocus(i) { focusedIndex = i; },'
		+ ' setStore(list) { props.block.answers = list.map((s) => ({ supplement: s })); } };');
	const api = factory(props, ref, answerOf, state);
	return { api, props };
}

let passed = 0;
function scenario(name, fn) {
	fn();
	passed++;
	console.log('PASS  ' + name);
}

/* ---------- S1 打字期间仓库滞后 → 草稿不回灌（报障主路径） ---------- */
scenario('S1 聚焦中打字 + 仓库值滞后（仍是旧串）→ 草稿必须保住用户输入', () => {
	const r = makeRig({ focusedIndex: 0, answers: [''] });
	r.api.syncDrafts(true);          // 首帧灌入
	r.api.setFocus(0);
	r.api.setDraft(0, '你');
	// 仓库这一拍还是空的（emit 还在路上 / 重渲染迟到）
	r.api.setStore(['']);
	r.api.syncDrafts(false);
	assert.equal(r.api.draftOf(0), '你', '聚焦中的输入框不得被仓库旧值回灌');
});

/* ---------- S2 多题卡：只跳过聚焦那题，其它题照常跟随仓库 ---------- */
scenario('S2 多题卡：聚焦第 2 题时，只有它保留草稿，第 1 题跟随仓库', () => {
	const r = makeRig({ focusedIndex: -1, answers: ['a', 'b'] });
	r.api.syncDrafts(true);
	r.api.setFocus(1);
	r.api.setDraft(1, '用户写的');
	r.api.setStore(['外部改的', '']);
	r.api.syncDrafts(false);
	assert.equal(r.api.draftOf(0), '外部改的', '未聚焦的题必须跟随仓库（外部恢复 / 他端作答）');
	assert.equal(r.api.draftOf(1), '用户写的', '聚焦中的那题不得被回灌');
});

/* ---------- S3 失焦后以仓库为准（仓库拒收不留假答案） ---------- */
scenario('S3 失焦（仓库拒收）→ 草稿回填仓库值，不留「看得见却没被采纳」的假答案', () => {
	const r = makeRig({ focusedIndex: 0, answers: [''] });
	r.api.setDraft(0, '写了但没进仓库');
	r.api.setFocus(-1);
	r.api.setStore(['']);
	r.api.syncDrafts(false);
	assert.equal(r.api.draftOf(0), '', '失焦后必须回填仓库真相');
});

/* ---------- S4 失焦后仓库已收下 → 草稿与仓库一致（不闪字） ---------- */
scenario('S4 失焦后仓库已收下这次输入 → 回填后仍是同一串', () => {
	const r = makeRig({ focusedIndex: 0, answers: [''] });
	r.api.setDraft(0, '我的回答');
	r.api.setFocus(-1);
	r.api.setStore(['我的回答']);
	r.api.syncDrafts(false);
	assert.equal(r.api.draftOf(0), '我的回答');
});

/* ---------- S5 force 首帧：无论聚焦与否都以仓库为准 ---------- */
scenario('S5 force=true（首帧灌入）→ 忽略聚焦态，一律以仓库为准', () => {
	const r = makeRig({ focusedIndex: 0, answers: ['仓库里的'] });
	r.api.syncDrafts(true);
	assert.equal(r.api.draftOf(0), '仓库里的');
});

/* ---------- S6 草稿越界 → 回退仓库值（首帧 drafts 还没灌时不得渲染成空） ---------- */
scenario('S6 drafts 为空（首帧渲染早于灌入）→ draftOf 回退仓库作答态', () => {
	const r = makeRig({ focusedIndex: -1, answers: ['仓库值'] });
	assert.equal(r.api.draftOf(0), '仓库值', '首帧草稿未灌时必须回退仓库值，否则输入框会闪成空');
});

/* ---------- S7 setDraft 越界要能自己长出来（题数 > 当前草稿长度） ---------- */
scenario('S7 setDraft 写入比当前草稿更靠后的题序 → 数组自动补齐，不丢值', () => {
	const r = makeRig({ focusedIndex: 1, answers: ['a', 'b'] });
	r.api.syncDrafts(true);
	r.api.setDraft(1, 'x');
	assert.equal(r.api.draftOf(1), 'x');
	assert.equal(r.api.draftOf(0), 'a', '补位不得清掉前面的题');
});

/* ---------- S8 失焦只回填【这一题】：别的题没进仓库的草稿不得被顺手抹掉 ---------- */
scenario('S8 失焦第 1 题（syncDraftAt）→ 只对齐第 1 题，第 2 题未进仓库的草稿必须保住', () => {
	const r = makeRig({ focusedIndex: -1, answers: ['a', ''] });
	r.api.syncDrafts(true);
	r.api.setFocus(1);
	r.api.setDraft(1, '第2题刚打的字');
	r.api.setDraft(0, '第1题打的字');
	r.api.setStore(['', '']);          // 仓库这一拍两题都还是空（emit 还在路上）
	r.api.setFocus(0);
	r.api.syncDraftAt(0);              // 第 1 题失焦：只按第 1 题对齐
	assert.equal(r.api.draftOf(0), '', '失焦的那题必须以仓库为准（仓库拒收不留假答案）');
	assert.equal(r.api.draftOf(1), '第2题刚打的字', '别的题（仓库还没收到）的草稿绝不能被 blur 顺手抹掉');
});

/* ---------- S9 syncDraftTo 相等即不动（每字一次的回灌不得多触发一轮渲染） ---------- */
scenario('S9 syncDraftAt 草稿与仓库已一致 → 不换数组（同一引用）', () => {
	const r = makeRig({ focusedIndex: -1, answers: ['同一串'] });
	r.api.syncDrafts(true);
	const before = r.api.drafts.value;
	r.api.setFocus(0);
	r.api.syncDraftAt(0);
	assert.equal(r.api.drafts.value, before, '内容一致时不得重造 drafts 数组');
});

console.log('\n' + passed + '/' + passed + ' scenarios passed');
console.log('ALL PASS — 问答卡输入本地草稿行为级模拟（真实 .uvue 函数 + 虚拟 props/ref）');
