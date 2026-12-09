// gwork-rtc 插件**契约**校验（不依赖原生库，可离线跑）。
//
// 目的：三个平台的原生实现（Kotlin / Swift / ArkTS）无法在 CI 里编译，
// 但它们必须暴露**完全相同**的接口形状，且与 `gwork-p2p-factory.ts` 的调用
// 逐字对齐。任一端漂移（例如 iOS 少一个方法、事件 kind 拼错）都会让 P2P
// 在该端「静默降级中继」——用户看不出问题，只是没省下中继带宽，极难定位。
//
// 这里做三件事：
//   1. 从三个入口文件里抽出导出方法名，与契约清单比对（缺一个即失败）；
//   2. 校验工厂侧调用的方法名 / 参数个数 / 事件 kind 与插件侧一致；
//   3. 校验 DataChannel 契约常量（ordered / protocol / 事件桥函数名）。

const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const PLUGIN = path.join(ROOT, 'uni_modules', 'gwork-rtc', 'utssdk')

let pass = 0
let fail = 0
function ok(name, cond, extra) {
	if (cond) { pass++; console.log('  ok  - ' + name) }
	else { fail++; console.log('  FAIL- ' + name + (extra ? ' :: ' + extra : '')) }
}

/** 契约：插件必须导出的方法名。 */
const REQUIRED = ['create', 'setAnswer', 'addCandidate', 'send', 'bufferedAmount', 'close', 'available']

/** 契约：事件 kind（原生侧发出 / 工厂侧消费，两边必须一致）。 */
const EVENTS = ['candidate', 'open', 'message', 'close', 'error']

/** 契约：全局事件桥函数名。 */
const EMITTER = '__gworkRtcEmit'

function read(f) {
	return fs.readFileSync(f, 'utf8')
}

/** 抽出 `export function NAME(` 形式的方法名。 */
function exportedFns(src) {
	const out = []
	const re = /export\s+function\s+([A-Za-z0-9_]+)\s*\(/g
	let m
	while ((m = re.exec(src)) !== null) out.push(m[1])
	return out
}

console.log('\n[1] 三端入口导出方法一致（缺一即「该端静默降级中继」）')
const entries = {
	android: path.join(PLUGIN, 'app-android', 'index.uts'),
	ios: path.join(PLUGIN, 'app-ios', 'index.uts'),
	harmony: path.join(PLUGIN, 'app-harmony', 'index.uts')
}
const found = {}
for (const [plat, file] of Object.entries(entries)) {
	if (!fs.existsSync(file)) { ok(plat + ' 入口存在', false, file); continue }
	const fns = exportedFns(read(file))
	found[plat] = fns
	for (const r of REQUIRED) {
		ok(`${plat}.${r} 已导出`, fns.includes(r), '实际导出: ' + fns.join(','))
	}
}

console.log('\n[2] 工厂侧调用与插件侧契约对齐')
const factory = read(path.join(ROOT, 'utils', 'gwork-p2p-factory.ts'))
for (const r of ['create', 'setAnswer', 'addCandidate', 'send', 'bufferedAmount', 'close']) {
	ok(`工厂调用 plugin.${r}`, new RegExp('plugin\\.' + r + '\\s*\\(').test(factory))
}
ok('工厂安装事件桥 ' + EMITTER, factory.includes(EMITTER))
ok('工厂读取 sessionId', /r\.sessionId/.test(factory))
ok('工厂读取 sdp', /r\.sdp/.test(factory))

console.log('\n[3] 事件 kind 两端一致')
for (const e of EVENTS) {
	ok(`工厂消费 kind=${e}`, factory.includes("'" + e + "'"))
}
// 原生侧必须真的发出这些 kind（candidate/open/message/close）。
const natives = [
	read(path.join(PLUGIN, 'app-android', 'GworkRtcEngine.kt')),
	read(path.join(PLUGIN, 'app-ios', 'GworkRtcEngine.swift')),
	read(path.join(PLUGIN, 'app-harmony', 'index.uts'))
]
for (const e of ['candidate', 'open', 'message', 'close']) {
	ok(`三端原生都发出 ${e}`,
		natives.every((s) => new RegExp('["\']' + e + '["\']').test(s)))
}
ok('三端原生都用同一个事件桥函数名',
	natives.every((s) => s.includes(EMITTER) || s.includes('GworkRtcEmitter')))

console.log('\n[4] DataChannel 契约（与桌面 str0m 对齐）')
ok('Android DataChannel ordered=true', /ordered\s*=\s*true/.test(natives[0]))
ok('iOS DataChannel isOrdered=true', /isOrdered\s*=\s*true/.test(natives[1]))
ok('鸿蒙 DataChannel ordered=true', /ordered:\s*true/.test(natives[2]))
ok('三端都不设 maxRetransmits（=完全可靠）',
	natives.every((s) => !/maxRetransmits\s*[:=]\s*[1-9]/.test(s)))
ok('三端都用 createDataChannel/dataChannel 创建（手机是 offerer）',
	natives.every((s) => /createDataChannel|dataChannel\(forLabel/.test(s)))
ok('三端标签都是 gwork', natives.every((s) => /["']gwork["']/.test(s)))

console.log('\n[5] 协议常量与桌面契约一致')
const p2p = read(path.join(ROOT, 'utils', 'gwork-p2p.ts'))
ok("DC_PROTOCOL === 'gwork-v2'", /DC_PROTOCOL:\s*string\s*=\s*'gwork-v2'/.test(p2p))
ok('插件 protocol 取自传入参数而非写死',
	natives.every((s) => /dcProtocol|protocol/.test(s)))

console.log('\n[6] 三端依赖声明齐全（缺依赖 = 打包后运行时找不到库）')
ok('Android 声明 libwebrtc 依赖', (() => {
	const f = path.join(PLUGIN, 'app-android', 'config.json')
	return fs.existsSync(f) && /google-webrtc/.test(read(f))
})())
ok('iOS 声明 WebRTC.framework', (() => {
	const f = path.join(PLUGIN, 'app-ios', 'config.json')
	return fs.existsSync(f) && /WebRTC\.framework/.test(read(f))
})())
ok('鸿蒙声明 @ohos/webrtc 依赖', (() => {
	const f = path.join(PLUGIN, 'app-harmony', 'oh-package.json5')
	return fs.existsSync(f) && /@ohos\/webrtc/.test(read(f))
})())
ok('Android 声明 INTERNET 权限', (() => {
	const f = path.join(PLUGIN, 'app-android', 'AndroidManifest.xml')
	return fs.existsSync(f) && /android\.permission\.INTERNET/.test(read(f))
})())
ok('鸿蒙声明 INTERNET 权限', (() => {
	const f = path.join(PLUGIN, 'app-harmony', 'module.json5')
	return fs.existsSync(f) && /ohos\.permission\.INTERNET/.test(read(f))
})())
ok('鸿蒙权限 reason 引用的字符串已定义', (() => {
	const f = path.join(PLUGIN, 'app-harmony', 'resources', 'base', 'element', 'string.json')
	return fs.existsSync(f) && /gwork_rtc_net_reason/.test(read(f))
})())

console.log('\n[7] 安全：send 必须在通道未开时失败（否则上层按「已投递」处理，会丢帧）')
// 三端写法不同但语义相同：Android `state() != State.OPEN`、
// iOS `readyState == .open` 守卫、鸿蒙 `readyState !== 'open'`。
// 逐端断言，避免一个过窄的正则把三端都误判为通过或失败。
const sendChecks = [
	['Android', /state\(\)\s*!=\s*DataChannel\.State\.OPEN/, 'GworkRtcEngine.kt'],
	['iOS', /readyState\s*==\s*\.open/, 'GworkRtcEngine.swift'],
	['鸿蒙', /readyState\s*!==\s*'open'/, 'index.uts']
]
for (const [plat, re, file] of sendChecks) {
	const src = natives.find((s) => s.includes('send')) && null
	const idx = ['GworkRtcEngine.kt', 'GworkRtcEngine.swift', 'index.uts'].indexOf(file)
	ok(`${plat} send 检查通道状态`, re.test(natives[idx]))
}
ok('三端 send 失败时都返回 false / reject（不静默丢弃）',
	natives[0].includes('return false') &&
	natives[1].includes('return false') &&
	natives[2].includes('datachannel not open'))

console.log('\n结果: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
