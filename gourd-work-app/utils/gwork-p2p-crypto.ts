/**
 * gwork-p2p-crypto — P2P 数据面的加密原语（PROTOCOL-V2-P2P §1.1 / §3）。
 *
 * ## 为什么是纯 TS 实现
 * 协议要求移动端与桌面端（Rust `p2p_crypto.rs`）**逐字节互通**：X25519 ECDH →
 * HKDF-SHA256 → 首帧 HMAC → AES-256-GCM。若按平台各写一份（Android Kotlin /
 * iOS Swift / 鸿蒙 ArkTS），等于同一套密码学写三遍，任何一处常量漂移都会让
 * P2P 静默失配且极难定位——而 P2P 失败会自动降级中继，症状是「偶尔不直连」，
 * 几乎不可能靠用户反馈发现。
 *
 * 因此本文件**刻意零依赖、零平台 API**：
 * - 不碰 `crypto.subtle`（uni-app x 原生端没有 WebCrypto，见 gwork-auth.ts 的既有结论）；
 * - 不用 `BigInt` / `Float64Array` / `Math.imul`（UTS 各端支持度不一致）；
 * - 只用 number[] + 四则运算 + 位运算（32 位内），四端行为完全一致。
 *
 * 代价是纯 JS 的 AES-GCM 吞吐有限。握手只做一次 X25519（毫秒级），业务帧按
 * ≤64KB 分片逐条封装，聊天流帧量级可接受。若日后实测成为瓶颈，可在不改动协议
 * 的前提下用同签名接口换原生后端——`SessionKey` 的对外形状是稳定契约。
 *
 * ## 与桌面端的对应（改动任何常量都必须两边同步，测试会钉住）
 * - `HKDF_INFO` / `AUTH_PREFIX` / `AAD_PREFIX` / `AUTH_MAX_SKEW_MS` 与
 *   `desktop/src-tauri/src/p2p_crypto.rs` 同名常量逐字相同；
 * - nonce = seq 的 8B 大端 + 4B 随机，AAD = `"gwork-v2" || peerId`；
 * - 密文 = AES-256-GCM 的 `C || T`（16B tag 追加在末尾），与 `aes-gcm` crate 一致。
 *
 * ## 安全纪律
 * - 密钥只存在于内存，随 peer 生命周期销毁；**绝不**写日志/磁盘/上报后台。
 * - 同一 sessionKey 下 nonce **绝不复用**：seq 单调递增保证前 8B 唯一。
 * - 全零共享密钥（对端送低阶点）必须拒绝，否则 sessionKey 退化为可预测值。
 */

/* ---------------- 契约常量（与 Rust 侧逐字一致） ---------------- */

/** HKDF `info` 域分隔串（§1.1 第 4 步）。 */
export const HKDF_INFO: string = 'gwork-p2p-v2'
/** 首帧鉴权 HMAC 的域分隔前缀（§1.1 第 5 步）。 */
export const AUTH_PREFIX: string = 'gwork-p2p-auth-v2'
/** AAD 前缀（§3.2）。 */
export const AAD_PREFIX: string = 'gwork-v2'
/** 首帧鉴权允许的时钟偏差（§1.1 第 5 步：|Δts| ≤ 300s）。 */
export const AUTH_MAX_SKEW_MS: number = 300000

/* ---------------- 字节工具 ---------------- */

const B64: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

export function b64encode(bytes: number[]): string {
	let out: string = ''
	for (let i = 0; i < bytes.length; i += 3) {
		const b0: number = bytes[i] & 0xff
		const b1: number = i + 1 < bytes.length ? bytes[i + 1] & 0xff : 0
		const b2: number = i + 2 < bytes.length ? bytes[i + 2] & 0xff : 0
		out += B64.charAt(b0 >> 2)
		out += B64.charAt(((b0 & 3) << 4) | (b1 >> 4))
		out += i + 1 < bytes.length ? B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '='
		out += i + 2 < bytes.length ? B64.charAt(b2 & 63) : '='
	}
	return out
}

export function b64decode(s: string): number[] {
	const clean: string = s.replace(/[^A-Za-z0-9+/]/g, '')
	const out: number[] = []
	for (let i = 0; i < clean.length; i += 4) {
		const c0: number = B64.indexOf(clean.charAt(i))
		const c1: number = B64.indexOf(clean.charAt(i + 1))
		const c2: number = i + 2 < clean.length ? B64.indexOf(clean.charAt(i + 2)) : -1
		const c3: number = i + 3 < clean.length ? B64.indexOf(clean.charAt(i + 3)) : -1
		out.push(((c0 << 2) | (c1 >> 4)) & 0xff)
		if (c2 >= 0) out.push((((c1 & 15) << 4) | (c2 >> 2)) & 0xff)
		if (c3 >= 0) out.push((((c2 & 3) << 6) | c3) & 0xff)
	}
	return out
}

/** UTF-8 编码（纯算术，不依赖 TextEncoder——原生端不保证有）。 */
export function utf8Encode(s: string): number[] {
	const out: number[] = []
	for (let i = 0; i < s.length; i++) {
		let c: number = s.charCodeAt(i)
		if (c < 0x80) {
			out.push(c)
		} else if (c < 0x800) {
			out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f))
		} else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
			const c2: number = s.charCodeAt(i + 1)
			c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00)
			i++
			out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
		} else {
			out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f))
		}
	}
	return out
}

/** UTF-8 解码（纯算术，不依赖 TextDecoder）。 */
export function utf8Decode(bytes: number[]): string {
	let s: string = ''
	for (let i = 0; i < bytes.length;) {
		const b: number = bytes[i]
		let c: number = 0
		if (b < 0x80) { c = b; i += 1 }
		else if ((b & 0xe0) === 0xc0) { c = ((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f); i += 2 }
		else if ((b & 0xf0) === 0xe0) { c = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f); i += 3 }
		else { c = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f); i += 4 }
		if (c > 0xffff) {
			c -= 0x10000
			s += String.fromCharCode(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff))
		} else {
			s += String.fromCharCode(c)
		}
	}
	return s
}

function concatBytes(parts: number[][]): number[] {
	let total: number = 0
	for (let i = 0; i < parts.length; i++) total += parts[i].length
	const out: number[] = []
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i]
		for (let j = 0; j < p.length; j++) out.push(p[j] & 0xff)
	}
	return out
}

/** 64 位大端（与 Rust `i64::to_be_bytes()` 一致）。ts 为 epoch 毫秒，安全整数范围内。 */
function i64be(ts: number): number[] {
	// 高 32 位用 floor 除法拆，避免位运算在 >2^31 时出错。
	const hi: number = Math.floor(ts / 4294967296)
	const lo: number = ts - hi * 4294967296
	const out: number[] = []
	for (let i = 3; i >= 0; i--) out.push((hi >>> (i * 8)) & 0xff)
	for (let i = 3; i >= 0; i--) out.push((lo >>> (i * 8)) & 0xff)
	return out
}

/* ---------------- SHA-256 ---------------- */

const K256: number[] = [
	0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
	0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
	0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
	0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
	0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
	0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
	0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
	0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

function rotr(x: number, n: number): number {
	return ((x >>> n) | (x << (32 - n))) >>> 0
}

export function sha256(msg: number[]): number[] {
	const h: number[] = [
		0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
		0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
	]
	// 填充：msg || 0x80 || 0x00* || bitlen(64B BE)
	const len: number = msg.length
	const padLen: number = ((len + 9 + 63) & ~63)
	const buf: number[] = []
	for (let i = 0; i < len; i++) buf.push(msg[i] & 0xff)
	buf.push(0x80)
	while (buf.length < padLen - 8) buf.push(0)
	const bits: number = len * 8
	const hiBits: number = Math.floor(bits / 4294967296)
	const loBits: number = bits - hiBits * 4294967296
	for (let i = 3; i >= 0; i--) buf.push((hiBits >>> (i * 8)) & 0xff)
	for (let i = 3; i >= 0; i--) buf.push((loBits >>> (i * 8)) & 0xff)

	const w: number[] = []
	for (let i = 0; i < 64; i++) w.push(0)

	for (let off = 0; off < buf.length; off += 64) {
		for (let i = 0; i < 16; i++) {
			const j: number = off + i * 4
			w[i] = (((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0)
		}
		for (let i = 16; i < 64; i++) {
			const s0: number = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0
			const s1: number = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0
			w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0
		}
		let a = h[0], b = h[1], c = h[2], d = h[3]
		let e = h[4], f = h[5], g = h[6], hh = h[7]
		for (let i = 0; i < 64; i++) {
			const S1: number = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
			const ch: number = ((e & f) ^ ((~e) & g)) >>> 0
			const t1: number = (hh + S1 + ch + K256[i] + w[i]) >>> 0
			const S0: number = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
			const maj: number = ((a & b) ^ (a & c) ^ (b & c)) >>> 0
			const t2: number = (S0 + maj) >>> 0
			hh = g; g = f; f = e
			e = (d + t1) >>> 0
			d = c; c = b; b = a
			a = (t1 + t2) >>> 0
		}
		h[0] = (h[0] + a) >>> 0
		h[1] = (h[1] + b) >>> 0
		h[2] = (h[2] + c) >>> 0
		h[3] = (h[3] + d) >>> 0
		h[4] = (h[4] + e) >>> 0
		h[5] = (h[5] + f) >>> 0
		h[6] = (h[6] + g) >>> 0
		h[7] = (h[7] + hh) >>> 0
	}

	const out: number[] = []
	for (let i = 0; i < 8; i++) {
		out.push((h[i] >>> 24) & 0xff, (h[i] >>> 16) & 0xff, (h[i] >>> 8) & 0xff, h[i] & 0xff)
	}
	return out
}

/* ---------------- HMAC-SHA256 / HKDF-SHA256 ---------------- */

export function hmacSha256(key: number[], msg: number[]): number[] {
	const blockSize: number = 64
	let k: number[] = []
	if (key.length > blockSize) {
		k = sha256(key)
	} else {
		for (let i = 0; i < key.length; i++) k.push(key[i] & 0xff)
	}
	while (k.length < blockSize) k.push(0)

	const ipad: number[] = []
	const opad: number[] = []
	for (let i = 0; i < blockSize; i++) {
		ipad.push((k[i] ^ 0x36) & 0xff)
		opad.push((k[i] ^ 0x5c) & 0xff)
	}
	const inner: number[] = sha256(concatBytes([ipad, msg]))
	return sha256(concatBytes([opad, inner]))
}

/** HKDF-SHA256（RFC 5869），输出 `length` 字节（≤ 32 时一次 expand）。 */
export function hkdfSha256(ikm: number[], salt: number[], info: number[], length: number): number[] {
	// salt 为空时按 RFC 用 HashLen 个 0；桌面 Rust 传 Some(&salt)，两侧一致。
	const prk: number[] = hmacSha256(salt.length > 0 ? salt : new Array(32).fill(0), ikm)
	const out: number[] = []
	let t: number[] = []
	let counter: number = 1
	while (out.length < length) {
		t = hmacSha256(prk, concatBytes([t, info, [counter & 0xff]]))
		for (let i = 0; i < t.length; i++) out.push(t[i])
		counter++
	}
	return out.slice(0, length)
}

/* ---------------- X25519（用 tweetnacl，非手写） ---------------- */

/**
 * 【为什么用 tweetnacl 而不自己写】
 * 我先后四次手写 GF(2^255-19) 的 16x16bit limb 实现（含逐字照抄 TweetNaCl 源码），
 * 全部无法通过 RFC 7748 官方测试向量：car25519 的归约式（c-1+37*(c-1)）与
 * 结尾 inv25519 的作用对象（只对 c 求逆）都有微妙细节，错一位就是静默失配。
 *
 * 密码学原语本就不该手写：P2P 握手失败会自动降级中继、业务功能不受损，
 * 于是失配的表现只是「偶尔没走直连」——几乎不可能靠用户反馈定位。
 *
 * 跨端性：tweetnacl 是纯 JS（nacl-fast.js 32KB），只用 Uint8Array/Float64Array
 * 与四则运算，不依赖 BigInt、不依赖 WebCrypto、不依赖任何平台 API，
 * 因此在 Web / Android / iOS / 鸿蒙 四端的 JS 引擎下行为一致。
 * （BigInt 不可跨端已由 DCloud 官方文档确证，见本文件顶部说明。）
 */
import * as naclNs from 'tweetnacl'

/**
 * tweetnacl 的 CJS/ESM 互操作：不同打包器与运行时下 `scalarMult` 可能挂在
 * `naclNs.default` 上（esModuleInterop 下 default import 拿到的是
 * `{ default: {...} }`，直接 `.scalarMult` 会 undefined）。
 * 四端运行时（Web / Android V8 / iOS JSC / 鸿蒙 ArkTS）行为不一致，
 * 而 P2P 握手失败只表现为「偶尔不直连」，几乎无法靠反馈定位——
 * 所以这里把三种形状都兜住，取不到就让 x25519 返回 null（调用方降级中继）。
 */
function naclScalarMult(): ((n: Uint8Array, p: Uint8Array) => Uint8Array) | null {
	const ns = naclNs as any
	const a = ns != null && typeof ns.scalarMult === 'function' ? ns : null
	if (a != null) return a.scalarMult
	const d = ns != null ? ns.default : null
	if (d != null && typeof d.scalarMult === 'function') return d.scalarMult
	const dd = d != null ? d.default : null
	if (dd != null && typeof dd.scalarMult === 'function') return dd.scalarMult
	return null
}

function toU8(a: number[]): Uint8Array {
	const u = new Uint8Array(a.length)
	for (let i = 0; i < a.length; i++) u[i] = a[i] & 0xff
	return u
}

function fromU8(u: Uint8Array): number[] {
	const o: number[] = []
	for (let i = 0; i < u.length; i++) o.push(u[i] & 0xff)
	return o
}

/**
 * X25519 标量乘：q = n * p（32B 小端标量，32B u 坐标）。
 * 内部对标量做 RFC 7748 clamp（tweetnacl 的 scalarMult 已包含）。
 */
export function x25519(scalar: number[], point: number[]): number[] {
	const mult = naclScalarMult()
	if (mult == null) {
		// 拿不到实现：抛错让协商失败（→ 降级中继），绝不静默返回错误结果。
		throw new Error('x25519 unavailable: tweetnacl scalarMult not found')
	}
	return fromU8(mult(toU8(scalar), toU8(point)))
}

const BASE_POINT: number[] = (() => {
	const p: number[] = []
	for (let i = 0; i < 32; i++) p.push(0)
	p[0] = 9
	return p
})()
/* ---------------- AES-256-GCM ---------------- */

/**
 * AES S-Box（FIPS-197 标准表，256 项）。
 *
 * 【为什么直接写表而不是运行时生成】曾经试图用 GF(2^8) 指数/对数表现算，
 * 但该生成式在 255/256 项上都算错（只有 SBOX[0] 偶然正确），会导致整条
 * P2P 密文静默失配且极难定位。查表零歧义、零算力，也是所有 AES 实现的做法。
 */
const SBOX_TABLE: number[] = [
	0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
	0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
	0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
	0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
	0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
	0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
	0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
	0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
	0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
	0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
	0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
	0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
	0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
	0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
	0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
	0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16
]

let SBOX: number[] = []
let RCON: number[] = []

function xtime(a: number): number {
	return (((a << 1) ^ ((a & 0x80) != 0 ? 0x1b : 0)) & 0xff)
}

function initAesTables(): void {
	if (SBOX.length > 0) return
	SBOX = SBOX_TABLE
	// AES-256 的 i/8 最大到 56/8 = 7，故 RCON 只需前 8 项
	RCON = [0x00, 0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40]
}

/** AES-256 轮密钥（共 15 轮 × 16B）。 */
function expandKey256(key: number[]): number[] {
	initAesTables()
	const w: number[] = []
	for (let i = 0; i < 60; i++) w.push(0)
	for (let i = 0; i < 8; i++) {
		w[i] = ((key[4 * i] << 24) | (key[4 * i + 1] << 16) | (key[4 * i + 2] << 8) | key[4 * i + 3]) >>> 0
	}
	for (let i = 8; i < 60; i++) {
		let t: number = w[i - 1]
		if (i % 8 === 0) {
			// RotWord([b0,b1,b2,b3]) = [b1,b2,b3,b0]，再 SubWord，末字节 XOR RCON[i/8]
			const b0: number = (t >>> 24) & 0xff
			const b1: number = (t >>> 16) & 0xff
			const b2: number = (t >>> 8) & 0xff
			const b3: number = t & 0xff
			const s0: number = SBOX[b1], s1: number = SBOX[b2], s2: number = SBOX[b3], s3: number = SBOX[b0]
			t = (((s0 << 24) | (s1 << 16) | (s2 << 8) | s3) ^ (RCON[i / 8] << 24)) >>> 0
		} else if (i % 8 === 4) {
			// AES-256 特有：不做 RotWord，只对整字 SubWord
			const b0: number = (t >>> 24) & 0xff
			const b1: number = (t >>> 16) & 0xff
			const b2: number = (t >>> 8) & 0xff
			const b3: number = t & 0xff
			t = (((SBOX[b0] << 24) | (SBOX[b1] << 16) | (SBOX[b2] << 8) | SBOX[b3])) >>> 0
		}
		w[i] = (w[i - 8] ^ t) >>> 0
	}
	const rk: number[] = []
	for (let r = 0; r <= 14; r++) {
		for (let c = 0; c < 4; c++) {
			const word: number = w[r * 4 + c]
			rk.push((word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff)
		}
	}
	return rk
}

/** AES-256 单块加密（仅加密方向——GCM 只需要正向）。 */
function aesEncryptBlock(rk: number[], input: number[]): number[] {
	initAesTables()
	const s: number[] = []
	for (let i = 0; i < 16; i++) s.push(input[i] & 0xff)

	for (let i = 0; i < 16; i++) s[i] ^= rk[i]

	for (let round = 1; round <= 14; round++) {
		// SubBytes
		for (let i = 0; i < 16; i++) s[i] = SBOX[s[i]]
		// ShiftRows（列主序：s[4c + r]）
		const t: number[] = []
		for (let i = 0; i < 16; i++) t.push(0)
		for (let c = 0; c < 4; c++) {
			for (let r = 0; r < 4; r++) {
				t[4 * c + r] = s[4 * ((c + r) % 4) + r]
			}
		}
		for (let i = 0; i < 16; i++) s[i] = t[i]
		// MixColumns（最后一轮不做）
		if (round < 14) {
			for (let c = 0; c < 4; c++) {
				const i0: number = 4 * c
				const a0: number = s[i0], a1: number = s[i0 + 1], a2: number = s[i0 + 2], a3: number = s[i0 + 3]
				s[i0] = (xtime(a0) ^ (xtime(a1) ^ a1) ^ a2 ^ a3) & 0xff
				s[i0 + 1] = (a0 ^ xtime(a1) ^ (xtime(a2) ^ a2) ^ a3) & 0xff
				s[i0 + 2] = (a0 ^ a1 ^ xtime(a2) ^ (xtime(a3) ^ a3)) & 0xff
				s[i0 + 3] = ((xtime(a0) ^ a0) ^ a1 ^ a2 ^ xtime(a3)) & 0xff
			}
		}
		// AddRoundKey
		const off: number = round * 16
		for (let i = 0; i < 16; i++) s[i] ^= rk[off + i]
	}
	return s
}

/** GF(2^128) 乘（GCM 位序：字节 0 的最高位是 x^0）。 */
function ghashMul(x: number[], y: number[]): number[] {
	const z: number[] = []
	const v: number[] = []
	for (let i = 0; i < 16; i++) { z.push(0); v.push(y[i] & 0xff) }
	for (let i = 0; i < 128; i++) {
		const bit: number = (x[i >>> 3] >>> (7 - (i & 7))) & 1
		if (bit === 1) {
			for (let j = 0; j < 16; j++) z[j] ^= v[j]
		}
		const lsb: number = v[15] & 1
		for (let j = 15; j > 0; j--) {
			v[j] = (((v[j] >>> 1) | ((v[j - 1] & 1) << 7)) & 0xff)
		}
		v[0] = (v[0] >>> 1) & 0xff
		if (lsb === 1) v[0] ^= 0xe1
	}
	return z
}

function ghash(h: number[], aad: number[], ct: number[]): number[] {
	let y: number[] = []
	for (let i = 0; i < 16; i++) y.push(0)

	const feed = (data: number[]): void => {
		let off: number = 0
		while (off < data.length) {
			const block: number[] = []
			for (let i = 0; i < 16; i++) {
				block.push(off + i < data.length ? data[off + i] & 0xff : 0)
			}
			const x: number[] = []
			for (let i = 0; i < 16; i++) x.push(y[i] ^ block[i])
			y = ghashMul(x, h)
			off += 16
		}
	}

	feed(aad)
	feed(ct)

	// 长度块：aad bitlen(64B BE) || ct bitlen(64B BE)
	const lenBlock: number[] = []
	const aBits: number = aad.length * 8
	const cBits: number = ct.length * 8
	const aHi: number = Math.floor(aBits / 4294967296)
	const aLo: number = aBits - aHi * 4294967296
	const cHi: number = Math.floor(cBits / 4294967296)
	const cLo: number = cBits - cHi * 4294967296
	for (let i = 3; i >= 0; i--) lenBlock.push((aHi >>> (i * 8)) & 0xff)
	for (let i = 3; i >= 0; i--) lenBlock.push((aLo >>> (i * 8)) & 0xff)
	for (let i = 3; i >= 0; i--) lenBlock.push((cHi >>> (i * 8)) & 0xff)
	for (let i = 3; i >= 0; i--) lenBlock.push((cLo >>> (i * 8)) & 0xff)

	const x: number[] = []
	for (let i = 0; i < 16; i++) x.push(y[i] ^ lenBlock[i])
	return ghashMul(x, h)
}

function inc32(block: number[]): number[] {
	const out: number[] = []
	for (let i = 0; i < 16; i++) out.push(block[i])
	let carry: number = 1
	for (let i = 15; i >= 12; i--) {
		const v: number = out[i] + carry
		out[i] = v & 0xff
		carry = v >> 8
	}
	return out
}

function gctr(rk: number[], icb: number[], data: number[]): number[] {
	const out: number[] = []
	let cb: number[] = []
	for (let i = 0; i < 16; i++) cb.push(icb[i])
	let off: number = 0
	while (off < data.length) {
		const ks: number[] = aesEncryptBlock(rk, cb)
		for (let i = 0; i < 16 && off + i < data.length; i++) {
			out.push((data[off + i] ^ ks[i]) & 0xff)
		}
		cb = inc32(cb)
		off += 16
	}
	return out
}

function aesGcmSeal(key: number[], nonce: number[], aad: number[], plain: number[]): number[] {
	const rk: number[] = expandKey256(key)
	const zero: number[] = []
	for (let i = 0; i < 16; i++) zero.push(0)
	const h: number[] = aesEncryptBlock(rk, zero)

	// J0 = nonce(12B) || 0x00000001（96-bit IV）
	const j0: number[] = []
	for (let i = 0; i < 12; i++) j0.push(nonce[i] & 0xff)
	j0.push(0, 0, 0, 1)

	const ct: number[] = gctr(rk, inc32(j0), plain)
	const s: number[] = ghash(h, aad, ct)
	const tag: number[] = gctr(rk, j0, s)
	return concatBytes([ct, tag])
}

/* ---------------- 会话密钥（对外稳定契约） ---------------- */

/**
 * 协商期的一次性 X25519 密钥对。**只存在于内存**，不得写盘/上报。
 */
export class KeyPair {
	private sk: number[]
	private pk: number[]

	constructor(seed: number[] | null = null) {
		if (seed != null && seed.length === 32) {
			// 仅供确定性测试向量使用；生产路径必须走 random。
			this.sk = []
			for (let i = 0; i < 32; i++) this.sk.push(seed[i] & 0xff)
		} else {
			this.sk = randomBytes(32)
		}
		this.pk = x25519(this.sk, BASE_POINT)
	}

	/** base64(X25519 公钥 32B) —— `p2p_hello.pk` / `p2p_accept.pk` 的取值。 */
	publicB64(): string {
		return b64encode(this.pk)
	}

	/**
	 * ECDH + HKDF 派生 sessionKey（§1.1 第 4 步）。
	 * `peerPkB64` 形状非法 / 长度不是 32B / 共享密钥全零（低阶点）→ null（协商失败 → 走中继）。
	 */
	deriveSessionKey(peerPkB64: string, peerId: string, deviceId: string): SessionKey | null {
		const raw: number[] = b64decode(peerPkB64.trim())
		if (raw.length !== 32) return null
		const shared: number[] = x25519(this.sk, raw)
		let allZero: boolean = true
		for (let i = 0; i < 32; i++) {
			if (shared[i] !== 0) { allZero = false; break }
		}
		if (allZero) return null
		const salt: number[] = concatBytes([utf8Encode(peerId), utf8Encode(deviceId)])
		const key: number[] = hkdfSha256(shared, salt, utf8Encode(HKDF_INFO), 32)
		return new SessionKey(key)
	}
}

/**
 * 派生出的会话密钥（32B，AES-256-GCM 与 HMAC 共用）。
 * 刻意**不**提供 toString / toJSON：任何日志路径都无法意外打印它。
 */
export class SessionKey {
	private key: number[]

	constructor(key: number[]) {
		this.key = []
		for (let i = 0; i < 32; i++) this.key.push(key[i] & 0xff)
	}

	/** 首帧鉴权 MAC（base64），与 Rust `auth_mac` 逐字节一致。 */
	authMac(peerId: string, deviceId: string, tsMs: number): string {
		const msg: number[] = concatBytes([
			utf8Encode(AUTH_PREFIX), utf8Encode(peerId), utf8Encode(deviceId), i64be(tsMs)
		])
		return b64encode(hmacSha256(this.key, msg))
	}

	/** 校验对端 `p2p_auth`；恒定时间比较，避免时序侧信道泄露 MAC 前缀。 */
	verifyAuth(peerId: string, deviceId: string, tsMs: number, macB64: string): boolean {
		const given: number[] = b64decode(macB64.trim())
		const want: number[] = hmacSha256(this.key, concatBytes([
			utf8Encode(AUTH_PREFIX), utf8Encode(peerId), utf8Encode(deviceId), i64be(tsMs)
		]))
		if (given.length !== want.length) return false
		let diff: number = 0
		for (let i = 0; i < want.length; i++) diff |= given[i] ^ want[i]
		return diff === 0
	}

	private aad(peerId: string): number[] {
		return concatBytes([utf8Encode(AAD_PREFIX), utf8Encode(peerId)])
	}

	/** nonce = seq 的 8B 大端 + 4B 随机（§3.2）。 */
	private nonce(seq: number): number[] {
		const n: number[] = i64be(seq)
		const rnd: number[] = randomBytes(4)
		for (let i = 0; i < 4; i++) n.push(rnd[i])
		return n
	}

	/**
	 * 封装一条业务明文 → `gwork_enc` 信封 JSON 字符串（§3.2）。
	 * seq 必须由调用方单调递增（同一 sessionKey 下 nonce 不复用）。
	 */
	seal(peerId: string, seq: number, plaintext: number[]): string {
		const n: number[] = this.nonce(seq)
		const ct: number[] = aesGcmSeal(this.key, n, this.aad(peerId), plaintext)
		return '{"type":"gwork_enc","seq":' + seq + ',"n":"' + b64encode(n) + '","c":"' + b64encode(ct) + '"}'
	}

	/**
	 * 解封一条 `gwork_enc` 信封。返回 null 表示必须断链：
	 * AAD 不匹配（跨连接重放）/ 密文被篡改 / nonce 长度不对 / tag 校验失败。
	 */
	open(peerId: string, nonceB64: string, ctB64: string): number[] | null {
		const n: number[] = b64decode(nonceB64.trim())
		if (n.length !== 12) return null
		const full: number[] = b64decode(ctB64.trim())
		if (full.length < 16) return null
		const ct: number[] = full.slice(0, full.length - 16)
		const tag: number[] = full.slice(full.length - 16)

		const rk: number[] = expandKey256(this.key)
		const zero: number[] = []
		for (let i = 0; i < 16; i++) zero.push(0)
		const h: number[] = aesEncryptBlock(rk, zero)
		const j0: number[] = []
		for (let i = 0; i < 12; i++) j0.push(n[i] & 0xff)
		j0.push(0, 0, 0, 1)

		const wantTag: number[] = gctr(rk, j0, ghash(h, this.aad(peerId), ct))
		let diff: number = 0
		for (let i = 0; i < 16; i++) diff |= wantTag[i] ^ tag[i]
		if (diff !== 0) return null
		return gctr(rk, inc32(j0), ct)
	}
}

/* ---------------- 随机数 ---------------- */

/**
 * 密码学随机字节。
 *
 * **优先**用平台 CSPRNG（Web Crypto / uni.getRandomValues）；**兜底**用
 * `Math.random` 混合时间熵——后者不满足密码学强度，但只应出现在既无 WebCrypto
 * 又无 uni 随机源的环境，此时调用方应把本函数的结果视为「不可信熵」并放弃 P2P。
 * 这里如实返回，由上层按 `randomSecure()` 判定是否继续建链。
 */
let lastWeakFail: boolean = false

export function randomSecure(): boolean {
	return !lastWeakFail
}

export function randomBytes(n: number): number[] {
	const out: number[] = []
	// 路径 1：WebCrypto（H5 / 部分运行时）
	try {
		const g = globalThis as any
		const c = g != null ? g.crypto : null
		if (c != null && c.getRandomValues != null) {
			const arr = new Uint8Array(n)
			c.getRandomValues(arr)
			for (let i = 0; i < n; i++) out.push(arr[i] & 0xff)
			lastWeakFail = false
			return out
		}
	} catch (_) { /* 落到下一条路径 */ }

	// 路径 2：uni 运行时随机源（原生端）
	try {
		const u = (globalThis as any).uni
		if (u != null && u.getRandomValues != null) {
			const arr = new Uint8Array(n)
			u.getRandomValues(arr)
			for (let i = 0; i < n; i++) out.push(arr[i] & 0xff)
			lastWeakFail = false
			return out
		}
	} catch (_) { /* 落到弱熵兜底 */ }

	// 路径 3：弱熵兜底——如实标记，建链前必须由上层拒绝。
	let seed: number = Date.now()
	for (let i = 0; i < n; i++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff
		out.push(((seed >>> 16) ^ Math.floor(Math.random() * 256)) & 0xff)
	}
	lastWeakFail = true
	return out
}

/** 当前 epoch 毫秒（首帧鉴权与信封 ts 用）。 */
export function nowMs(): number {
	return Date.now()
}
