'use strict';
/* ===== build/sim-ask-keyboard.cjs =====
 * ask 卡输入框键盘抬升（app-chat.uvue 的 revealCardInput / scheduleRevealCardInput /
 * scrollListToTail / cardViewportResized）的【行为级模拟】。
 *
 * 【为什么需要】build/verify-mobile-fixes.cjs 对这段逻辑只做【源码字符串断言】——
 * 「代码里出现了 overTop 字面量」不等于「几何判据在真实数值下行为正确」。
 * 2026-12-21 codereview 就在这里栽过：上一版声称「已补往回滚的补正」，
 * 断言全绿，但函数里根本没有那条分支；本轮又差点把「delta < 0」当成回滚判据
 * （那会把输入框位于屏幕中部的正常态整屏拽走）。字符串断言两者都抓不到。
 *
 * 【做法】从 .uvue 里【按大括号配平抽出真实函数源码】→ typescript transpile →
 * 用虚拟几何 / 虚拟时钟 / 虚拟 uni 执行，逐场景断言 scrollTop 绑定值与列表真实位置。
 * 抽的是真实代码，不是复制改写；改坏 .uvue 这里必红。
 *
 * 运行：node build/sim-ask-keyboard.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');

const APP = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(APP, 'components', 'app-chat', 'app-chat.uvue'), 'utf8');

/** 按大括号配平抽出 `function name(` 的完整源码（含函数体） */
function extractFn(name) {
	const start = SRC.indexOf('function ' + name + '(');
	assert.ok(start >= 0, 'missing function ' + name + ' in app-chat.uvue');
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

const code = ['revealCardInput', 'scheduleRevealCardInput', 'scrollListToTail', 'cardViewportResized']
	.map(extractFn).join('\n\n');
const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;

/* ---------------- 虚拟时钟 ---------------- */
function makeClock() {
	let now = 1_700_000_000_000;
	let seq = 0;
	const timers = new Map();
	return {
		now: () => now,
		setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
		clearTimeout(id) { timers.delete(id); },
		pending: () => timers.size,
		/** 推进并按到期顺序执行（回调里新排的 timer 也可能被执行，直到静默） */
		tick(ms) {
			const end = now + ms;
			for (let guard = 0; guard < 500; guard++) {
				let best = null;
				for (const [id, t] of timers) if (t.at <= end && (best == null || t.at < best.t.at)) best = { id, t };
				if (best == null) break;
				timers.delete(best.id);
				now = best.t.at;
				best.t.fn();
			}
			now = end;
		}
	};
}

/* ---------------- 场景执行器 ----------------
 * 状态变量与 .uvue 里的真实声明一一对应；函数体原样执行。 */
function makeRig(opts) {
	const clock = makeClock();
	const st = {
		cardInputFocused: opts.focused !== false,
		cardRawKbd: opts.rawKbd ?? 0,
		cardFocusInputId: opts.inputId ?? 'ask-input-b1-0',
		cardFocusWindowHeight: opts.focusWindowHeight ?? 800,
		cardScrollTimer: -1,
		cardRevealRetries: 0,
		CARD_REVEAL_MAX_RETRY: 3,
		CARD_INPUT_GAP: 12,
		listScrollTop: opts.baseline ?? 0,
		listScrollSynced: opts.synced === true,
		listTouching: { value: opts.touching === true },
		// 注意：这是【闭包变量】的初值，场景要改它必须走 opts（见 makeRig 注释）。
		listInertiaUntil: opts.inertiaOffset != null ? clock.now() + opts.inertiaOffset : 0,
		scrollTop: { value: opts.bindValue ?? 0 },
		// 几何
		listTop: opts.listTop ?? 100,
		listH: opts.listH ?? 600,
		inputTop: opts.inputTop ?? 400,
		inputH: opts.inputH ?? 40,
		windowHeight: opts.windowHeight ?? 800,
		// 输入框是否已被原生回收（getElementById 取不到）
		inputGone: opts.inputGone === true,
		// 记录
		uniCalls: 0,
		probes: 0
	};
	const uni = {
		getElementById(id) {
			if (id === 'app-chat-list') return { getBoundingClientRect: () => ({ top: st.listTop, height: st.listH }) };
			// 元素是否「已被原生回收」由场景显式声明（inputGone），不靠 id 巧合——
			// 函数体读的是闭包里的 cardFocusInputId，场景改 st 的 id 对它无效（见 makeRig 注释）。
			if (!st.inputGone && id === st.cardFocusInputId) {
				return { getBoundingClientRect: () => ({ top: st.inputTop, height: st.inputH }) };
			}
			return null;
		},
		getWindowInfo: () => ({ windowHeight: st.windowHeight })
	};
	const nextTick = (fn) => fn();
	const DateShim = { now: () => clock.now() };
	const setTimeoutShim = (fn, ms) => clock.setTimeout(fn, ms);
	const clearTimeoutShim = (id) => clock.clearTimeout(id);

	// eslint-disable-next-line no-new-func
	// 【仿真器陷阱】`let` 变量按【创建时的初值】被闭包捕获；场景运行中改 st.xxx 不会影响函数体
	// 读到的闭包变量（只有 sync() 能把闭包值写回 st）。凡是场景需要「非零惯性窗」这类运行期
	// 状态，一律走 opts 在创建时传入，不要在场景里改 st（那会造出假的绿/假红）。
	const factory = new Function('st', 'uni', 'nextTick', 'Date', 'setTimeout', 'clearTimeout',
		// .uvue 里这些是 script 顶层的 `let`（可写），这里原样按 let 声明；
		// 抽出来的函数体直接读写这些同名变量，两边保持同一套语义。
		'let cardInputFocused = st.cardInputFocused, cardRawKbd = st.cardRawKbd,'
		+ ' cardFocusInputId = st.cardFocusInputId, cardFocusWindowHeight = st.cardFocusWindowHeight,'
		+ ' cardScrollTimer = st.cardScrollTimer, cardRevealRetries = st.cardRevealRetries,'
		+ ' listScrollTop = st.listScrollTop, listScrollSynced = st.listScrollSynced,'
		+ ' listInertiaUntil = st.listInertiaUntil;'
		+ 'const CARD_REVEAL_MAX_RETRY = st.CARD_REVEAL_MAX_RETRY, CARD_INPUT_GAP = st.CARD_INPUT_GAP;'
		+ 'const listTouching = st.listTouching, scrollTop = st.scrollTop;'
		+ js
		+ '\nreturn { revealCardInput, scheduleRevealCardInput, scrollListToTail,'
		+ ' sync() { Object.assign(st, { cardInputFocused, cardRawKbd, cardFocusInputId, cardFocusWindowHeight,'
		+ ' cardScrollTimer, cardRevealRetries, listScrollTop, listScrollSynced, listInertiaUntil }); } };');
	const api = factory(st, uni, nextTick, DateShim, setTimeoutShim, clearTimeoutShim);
	// 每次调用后把闭包里的可变状态同步回 st（供断言读）
	const wrap = (name) => (...args) => { const v = api[name](...args); api.sync(); return v; };
	return {
		st, clock,
		api: {
			revealCardInput: wrap('revealCardInput'),
			scheduleRevealCardInput: wrap('scheduleRevealCardInput'),
			scrollListToTail: wrap('scrollListToTail')
		}
	};
}

/* 探针：滚底 = 把绑定值推到 10 万级（绝对值巨大）；绝对值滚动 = 绑定值落到 baseline 附近 */
const isProbe = (v) => v >= 100000;

let passed = 0;
function scenario(name, fn) {
	fn();
	passed++;
	console.log('PASS  ' + name);
}

/* ---------- S1 原始报障复现：基线未同步时绝不能用绝对值把列表拽回顶部 ---------- */
scenario('S1 基线未同步（baseline=0 / 真实位置 5000）+ 需抬升 → 只走滚底探针，绝不写小绝对值', () => {
	const r = makeRig({ synced: false, baseline: 0, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 600, inputH: 40 });
	// delta = (640+12) - min(700, 800-300=500) = 152 → 需抬升
	r.api.revealCardInput();
	assert.ok(isProbe(r.st.scrollTop.value),
		'未同步基线时必须走滚底探针，实际绑定值 ' + r.st.scrollTop.value);
	assert.ok(r.st.scrollTop.value > 1000,
		'绝不能把绑定值写成 baseline+delta 这种小绝对值（那会把列表拽回会话顶部），实际 ' + r.st.scrollTop.value);
});

/* ---------- S2 输入框位于屏幕中部（正常态）→ 一像素都不许动 ---------- */
scenario('S2 输入框在屏幕中部（delta<0 且 overTop<0）→ 不得触发任何滚动', () => {
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 300, inputH: 40 });
	// delta = (340+12) - 500 = -148（负！）；overTop = 100+12-300 = -188（负）
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 0, '正常态不得下发滚动，绑定值被改成了 ' + r.st.scrollTop.value);
	assert.equal(r.st.listScrollTop, 500, '乐观回写不得改写基线');
});

/* ---------- S3 输入框被顶出可视区上方 → 必须往回滚（上一版缺失的分支） ---------- */
scenario('S3 输入框顶边越过列表顶边（overTop>1）→ 必须往回滚把它拉回来', () => {
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 40, inputH: 40 });
	// delta = (80+12) - 500 = -408；overTop = 100+12-40 = 72 > 1
	r.api.revealCardInput();
	assert.ok(!isProbe(r.st.scrollTop.value), '回滚不得用滚底探针');
	assert.equal(r.st.scrollTop.value, 500 - 72, '必须按 overTop 精确回滚');
	assert.equal(r.st.listScrollTop, 428, '乐观回写必须跟随');
});

/* ---------- S4 键盘盖住输入框 → 按 delta 抬升 ---------- */
scenario('S4 输入框被键盘盖住（delta>1）→ 按实测差值抬升', () => {
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 600, inputH: 40 });
	// delta = (640+12) - min(700,500) = 152
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 652);
});

/* ---------- S5 幂等：已在位 → 不动 ---------- */
scenario('S5 输入框正好落在键盘上方（|delta|≤1 且 overTop≤1）→ 幂等不动', () => {
	// 目标 inputBottom + 12 = visibleBottom=500 → inputBottom=488 → inputTop=448
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 448, inputH: 40 });
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 0, '已到位不得再滚');
});

/* ---------- S6 惯性窗内不得丢抬升，且补排有上限 ---------- */
scenario('S6 惯性保护窗内被挡下 → 必须补排，且配额封顶不无限重试', () => {
	// 惯性窗 = 创建时「现在 + 300ms」：首次调用落在窗内
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 600, inputH: 40, inertiaOffset: 300 });
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 0, '惯性窗内不得下发滚动');
	assert.ok(r.st.cardRevealRetries >= 1, '被挡下的那次必须补排');
	// 补排的那一趟在窗口结束后执行；即便仍在窗内，配额也必须封顶（防自激）
	r.clock.tick(5000);
	assert.ok(r.st.cardRevealRetries <= 3,
		'重排配额必须封顶（防自激），实际 ' + r.st.cardRevealRetries);
});

/* ---------- S7 惯性窗结束后补排真的执行抬升 ---------- */
scenario('S7 惯性窗到期后补排的那一趟必须真的完成抬升', () => {
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 600, inputH: 40, inertiaOffset: 120 });
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 0, '窗内不下发');
	r.clock.tick(400);
	assert.equal(r.st.scrollTop.value, 652, '窗后补排必须真的抬升到位，实际 ' + r.st.scrollTop.value);
});

/* ---------- S8 未同步 + 需回滚 → 既不滚底也不写绝对值 ---------- */
scenario('S8 基线未同步 + 输入框已滚出屏幕 → 绝不滚底（只会越推越远），只补排等基线', () => {
	const r = makeRig({ synced: false, baseline: 0, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 40, inputH: 40 });
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 0, '未同步且需回滚时不得下发任何滚动');
	assert.ok(r.st.cardRevealRetries >= 1, '必须补排等基线回来');
});

/* ---------- S9 未同步 + 需抬升 → 探针后补排，收敛不发散 ---------- */
scenario('S9 基线未同步 + 需抬升 → 探针滚底后补排，配额封顶（列表不可滚动时也不自激）', () => {
	const r = makeRig({ synced: false, baseline: 0, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 600, inputH: 40 });
	r.api.revealCardInput();
	r.clock.tick(3000);
	assert.ok(r.st.cardRevealRetries <= 3, '补排必须封顶，实际 ' + r.st.cardRevealRetries);
});

/* ---------- S10 未聚焦 / 元素已回收 → 早退，不下发 ---------- */
scenario('S10 非聚焦态或输入框已被回收 → 早退，不下发任何滚动', () => {
	const a = makeRig({ focused: false, synced: true, baseline: 500, rawKbd: 300, inputTop: 600 });
	a.api.revealCardInput();
	assert.equal(a.st.scrollTop.value, 0, '非聚焦态不得滚');
	const b = makeRig({ synced: true, baseline: 500, rawKbd: 300, inputGone: true, inputTop: 600 });
	b.api.revealCardInput();
	assert.equal(b.st.scrollTop.value, 0, '元素取不到时不得滚');
});

/* ---------- S11 视口已压缩机型（adjustResize）→ 不双抬 ---------- */
scenario('S11 视口已被键盘压缩 → visibleBottom 不再减键盘高（防双抬）', () => {
	// focusWindowHeight=800，now=500，rawKbd=300 → 缩 300 > max(40,150) → resized
	const r = makeRig({ synced: true, baseline: 500, rawKbd: 300, focusWindowHeight: 800, windowHeight: 500,
		listTop: 100, listH: 300, inputTop: 250, inputH: 40 });
	// listBottom=400；resized → visibleBottom=400；delta=(290+12)-400=-98；overTop=112-250=-138 → 不动
	r.api.revealCardInput();
	assert.equal(r.st.scrollTop.value, 0, '压缩机型不得二次抬升');
});

/* ---------- S12 回滚不得越界到负值 ---------- */
scenario('S12 回滚目标为负 → 钳到 0', () => {
	const r = makeRig({ synced: true, baseline: 30, rawKbd: 300, windowHeight: 800,
		listTop: 100, listH: 600, inputTop: 20, inputH: 40 });
	// overTop = 112-20 = 92；next = 30-92 = -62 → 钳 0
	r.api.revealCardInput();
	assert.ok(r.st.scrollTop.value >= 0, 'scrollTop 不得为负，实际 ' + r.st.scrollTop.value);
});

console.log('\n' + passed + '/' + passed + ' scenarios passed');
console.log('ALL PASS — ask 卡键盘抬升行为级模拟（真实 .uvue 函数 + 虚拟几何/时钟）');
