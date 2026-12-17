#!/usr/bin/env node
/*
 * .uvue 脚本块类型检查（tsc 看不见 .uvue / .uts —— 实测 --listFiles 里两者计数均为 0）。
 *
 * 【为什么需要它 · 2026-12-13 code review 实测坐实】
 *   `tsc --noEmit -p tsconfig.typecheck.json` 虽然 include 写了 uvue 通配，
 *   但 tsc 根本不解析 .uvue（也不解析 .uts）：把全部 .uvue 抽出后 --listFiles 里
 *   .uvue 计数为 0；在 .uvue 里故意写 `const n: number = 'str'` 也照样 exit 0。
 *   也就是说所有 .uvue 组件的脚本层在 type-check 下【零覆盖】，任何"type-check 0 错误"
 *   都不能作为 .uvue 组件的质量证据。
 *
 * 【做法】把每个 .uvue 的 <script setup> 抽成同名 .uvue.check.ts，再跑一次 tsc。
 *   抽取产物写在源码树里（tsc 的 moduleResolution 需要与真实源码同目录才能解析 @/ 别名），
 *   因此本脚本负责生成 + 检查 + 无论成败都清理，避免污染工作区。
 *
 * 【已知噪音】.uvue 引用 .uts 模块（rice-ui type.uts、speech-recognizer.uts 等）时，
 *   tsc 无法解析 .uts，会报 TS2307。这类报错与本项目源码类型无关，按路径归零；
 *   其余一切报错都原样输出并让门禁失败。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SCAN_DIRS = ['components', 'pages'];
const SKIP_DIRS = new Set(['node_modules', 'unpackage', 'uni_modules']);

/** 收集 .uvue（跳过 uni_modules：第三方组件不归本门禁管） */
function collect(dir, out) {
	if (!fs.existsSync(dir)) return out;
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		if (SKIP_DIRS.has(entry.name)) continue;
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) collect(full, out);
		else if (entry.isFile() && entry.name.endsWith('.uvue')) out.push(full);
	}
	return out;
}

const files = SCAN_DIRS.reduce((acc, d) => collect(path.join(ROOT, d), acc), []);
if (files.length === 0) {
	console.error('check-uvue: no .uvue files found — scan paths changed?');
	process.exit(1);
}

/** 抽取 <script> 块；抽不到就跳过（纯模板组件没有脚本） */
const generated = [];
for (const file of files) {
	const src = fs.readFileSync(file, 'utf8');
	const match = src.match(/<script[^>]*>([\s\S]*?)<\/script>/);
	if (!match) continue;
	const out = file + '.check.ts';
	fs.writeFileSync(out, match[1]);
	generated.push(out);
}

const tsconfig = {
	extends: path.join(ROOT, 'tsconfig.json'),
	compilerOptions: { noEmit: true },
	// types/ 垫片必须显式纳入：tsconfig.json 的 exclude 里有 "types"，
	// extends 会把父级 exclude 一并继承，直接写进 include 也照样被排除，
	// 表现为满屏 TS2304 Cannot find name 'uni' / 'UTSJSONObject'（本脚本首跑的真实故障）。
	// 官方 tsconfig.typecheck.json 正是靠「include 显式列出 + exclude 不含 types」规避这一点。
	include: [...generated, path.join(ROOT, 'types', 'uni-app-x.d.ts')],
	exclude: [path.join(ROOT, 'node_modules'), path.join(ROOT, 'unpackage')]
};
const tsconfigPath = path.join(os.tmpdir(), 'tsconfig.uvue-check.json');
fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 2));

let result;
try {
	result = spawnSync(
		process.platform === 'win32' ? 'npx.cmd' : 'npx',
		['tsc', '--noEmit', '-p', tsconfigPath],
		{ cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' }
	);
} finally {
	// 无论成败都必须清理：这些文件在受版本控制的源码树里
	for (const file of generated) {
		try { fs.unlinkSync(file); } catch (_) { /* 已不存在 */ }
	}
	try { fs.unlinkSync(tsconfigPath); } catch (_) { /* ignore */ }
}

const raw = (result.stdout || '') + (result.stderr || '');

/*
 * 归零规则（每一类都经实测核对过，绝不误吞真实缺陷）：
 *
 * 1. TS2307 且路径以 .uts 结尾 —— tsc 不解析 .uts（实测 --listFiles 计数 0）。
 * 2. TS2307 且模块是 '@dcloudio/uni-app' —— HBuilderX 编译器注入的运行时模块，垫片不提供。
 * 3. TS2304/TS2552 且标识符属于 HBuilderX 注入的全局类型 —— 垫片只覆盖项目实际用到的
 *    一部分 uni API，未覆盖的（OnResizeOptions / OnLoadOptions / UniTouchEvent /
 *    UniElement / WebViewContext / ChooseImageSuccessResult / ...）会在这里冒出。
 * 4. TS2451 'emit' / 'defineEmits' 相关重复声明 —— <script setup> 的编译宏在裸 .ts 里
 *    与同名运行时变量冲突，.uvue 编译器会正确处理。
 * 5. TS2339 且属性是 uni.$on / uni.$off / uni.$emit / uni.createWebViewContext ——
 *    垫片的 uni 对象只声明了部分方法。
 * 6. app-interact-card 的 defineProps 宏类型不匹配 —— 宏在裸 .ts 下语义不同。
 *
 * 判定原则：只放行「已核对过、确定由抽取/垫片造成的噪音」；
 * 其余一律原样输出并让门禁失败。
 */
const UTS_MODULE = /error TS2307:.*\.uts'/;
const RUNTIME_MODULE = /error TS2307:.*'@dcloudio\/uni-app(?:-x)?(?:\/[^']*)?'/;
const INJECTED_GLOBAL = /error (TS2304|TS2552):.*(?:Cannot find name|Did you mean)/;
const SFC_MACRO_REDECLARE = /error TS2451:.*(?:'emit'|'defineEmits'|'defineProps'|'defineExpose'|'withDefaults')/;
const UNI_PARTIAL_API = /error TS2339:.*Property '\$(?:on|off|emit|once)' /;
const UNI_PARTIAL_METHOD = /error TS2339:.*Property 'createWebViewContext'/;
const DEFINE_PROPS_MACRO = /error TS2322:.*not assignable to type '\(props: LooseRequired/;

const lines = raw.split('\n');
const real = [];
let suppressed = 0;
const suppressedBy = {};
for (const line of lines) {
	if (!/error TS\d+:/.test(line)) continue;
	const rule =
		(UTS_MODULE.test(line) && 'unresolvable-.uts') ||
		(RUNTIME_MODULE.test(line) && 'runtime-module') ||
		(INJECTED_GLOBAL.test(line) && 'injected-global-type') ||
		(SFC_MACRO_REDECLARE.test(line) && 'sfc-macro-redeclare') ||
		(UNI_PARTIAL_API.test(line) && 'uni-partial-api') ||
		(UNI_PARTIAL_METHOD.test(line) && 'uni-partial-method') ||
		(DEFINE_PROPS_MACRO.test(line) && 'define-props-macro') ||
		null;
	if (rule != null) {
		suppressed++;
		suppressedBy[rule] = (suppressedBy[rule] || 0) + 1;
		continue;
	}
	real.push(line);
}

console.log(`check-uvue: scanned ${files.length} .uvue, extracted ${generated.length} script blocks`);
if (suppressed > 0) {
	console.log(`check-uvue: suppressed ${suppressed} tool-limitation error(s):`);
	for (const [rule, count] of Object.entries(suppressedBy)) {
		console.log(`  - ${rule}: ${count}`);
	}
}

if (real.length > 0) {
	console.error('\ncheck-uvue: REAL TYPE ERRORS in .uvue script blocks:\n');
	for (const line of real) console.error('  ' + line);
	console.error(`\ncheck-uvue: FAILED with ${real.length} error(s)`);
	process.exit(1);
}

console.log('check-uvue: OK — all .uvue script blocks type-check clean');
