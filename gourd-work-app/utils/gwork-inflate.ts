/**
 * gwork-inflate — `bodyGz`（gzip + 标准 base64）的纯 TS 解压（PROTOCOL.md v1.4 §2.2）。
 *
 * ## 为什么是应用层压缩
 * 桌面 ⇄ 后台 ⇄ 手机这条链路**两端都无法协商 WebSocket 压缩**：
 * - 桌面用 `tokio-tungstenite 0.24`，其 tungstenite 无 `deflate` feature（上游
 *   permessage-deflate PR 早已被 revert），永远不会发 `Sec-WebSocket-Extensions`；
 * - 手机端 Android 走 OkHttp（实测 APK 里没有任何 `permessage-deflate` /
 *   `Sec-WebSocket-Extensions` 字符串），iOS/浏览器 WebSocket API 同样不支持 RFC 7692。
 * 后台 `gworkUpgrader` 虽然开了 `EnableCompression`，但协商制下**等于没开**。
 * 因此只能在**信封层**压：设备端把大响应体 gzip 后放进 `res.bodyGz`（标准 base64），
 * 后台是纯字节转发（`service/gwork_hub.go` 的 RouteRes/BroadcastFrame 原样透传），
 * 手机在这里解开。实测真实会话流 gzip L1 约 11x。
 *
 * ## 为什么零依赖、零平台 API
 * 不用 pako/fflate 这类 npm 库（uni-app x 的 UTS 编译对三方 CJS/UMD 的互操作
 * 已有前科：三方 UMD 包打包后曾拿到空对象），
 * 不用 `DecompressionStream`（原生端没有）、不用 `TextDecoder`（原生端不保证有）。
 * 只用 `Uint8Array` + number 运算，四端（Android/iOS/鸿蒙/Web）行为一致。
 *
 * ## 契约
 * - 输入：标准 base64（无换行）的 **gzip** 字节流（RFC 1952 头 + RFC 1951 deflate）。
 * - 输出：解压后的 UTF-8 字符串；任何失败（头非法/流损坏/超上限/非 UTF-8）返回 `null`，
 *   调用方**必须**能回落到「拿不到压缩体」的降级路径，绝不能静默产出半截 JSON。
 * - 体积上限 `MAX_OUTPUT_BYTES`：防压缩炸弹（设备端只压自己产出的响应，但手机上
 *   仍按「入站不可信」处理）。
 */

/**
 * 解压后字节数上限（32MB）。
 *
 * 【为什么是 32MB 而不是更大】后台对**每一帧**（含设备 → 手机的 res 信封）都按
 * `gworkMaxFrameSize = 16MB` 硬截断（controller/gwork.go 的 readGworkMessage），
 * 所以一个合法的 res 信封里，body 的明文长度不可能超过 16MB；能被解压出来的
 * 合法体积因此有上界。取 2× 留足余量，同时把「压缩炸弹」（几 KB 的 gzip 声称
 * 解出 GB 级数据）在动内存之前就挡掉 —— 实测 60MB 的解压会把进程 RSS 推到
 * 1.9GB，手机上必崩，这类输入必须直接拒绝而不是解压到一半。
 */
const MAX_OUTPUT_BYTES: number = 32 * 1024 * 1024

/* ---------------- base64 ---------------- */

const B64: string = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * 码表查找表：`-1` = 非 base64 字符。
 *
 * 【为什么要它】原先每个字符都 `B64.indexOf(clean.charAt(i))` 扫一遍 64 字符串，
 * 16MB 的 base64（后台帧上限）就是 1600 万次线性查找，UI 线程上要几百毫秒；
 * 换成一次数组下标读取后同量级只需十几毫秒。用 `number[]` 而不是
 * `Uint8Array`（-1 无法用无符号字节表示），UTS 四端行为一致。
 */
const B64_LUT: number[] = ((): number[] => {
	const t: number[] = []
	for (let i = 0; i < 128; i++) t.push(-1)
	for (let i = 0; i < B64.length; i++) t[B64.charCodeAt(i)] = i
	return t
})()

/** 标准 base64 解码。非法字符（含换行/空白）先剥掉，padding 自然处理。 */
function b64ToBytes(s: string): Uint8Array {
	const clean: string = s.replace(/[^A-Za-z0-9+/]/g, '')
	const out: Uint8Array = new Uint8Array(Math.floor(clean.length * 3 / 4))
	let n: number = 0
	for (let i = 0; i < clean.length; i += 4) {
		const c0: number = B64_LUT[clean.charCodeAt(i)]
		const c1: number = i + 1 < clean.length ? B64_LUT[clean.charCodeAt(i + 1)] : -1
		const c2: number = i + 2 < clean.length ? B64_LUT[clean.charCodeAt(i + 2)] : -1
		const c3: number = i + 3 < clean.length ? B64_LUT[clean.charCodeAt(i + 3)] : -1
		// 剥掉非法字符后仍可能出现落单的 1 个字符：那是残缺编码，整体判非法，
		// 否则会凭空造出一个字节（后续 gzip 魔数/CRC 未必能拦住）。
		if (c0 < 0 || c1 < 0) return new Uint8Array(0)
		out[n] = ((c0 << 2) | (c1 >> 4)) & 0xff
		n += 1
		if (c2 >= 0) {
			out[n] = (((c1 & 15) << 4) | (c2 >> 2)) & 0xff
			n += 1
		}
		if (c3 >= 0) {
			out[n] = (((c2 & 3) << 6) | c3) & 0xff
			n += 1
		}
	}
	return out.subarray(0, n)
}

/* ---------------- UTF-8 解码 ---------------- */

/**
 * UTF-8 → string。刻意不依赖 `TextDecoder`（原生端不保证有）。
 * 非法序列**不抛错**而是返回 `null`：调用方据此判定「压缩体损坏」。
 *
 * ## 必须是**严格**解码（RFC 3629）
 * 只看首字节长度、不校验后续字节的宽松解码会把三类畸形序列**静默变成合法字符串**：
 * - 过长编码（`C0 AF` → `/`）：绕过任何按码点做的路径/长度校验；
 * - 代理区码点（`ED A0 80` → 孤立 `\uD800`）：拼出非法 JS 字符串；
 * - 后续字节不是 `10xxxxxx`（`41 C3 28 42` → `AèB`）：把随机损坏当成正文。
 * 这三种都会让「压缩体损坏」被误判成「内核返回了这段文本」，与本文件顶部
 * 「绝不静默产出半截数据」的契约直接冲突，因此一律返回 `null`。
 *
 * ## 为什么分块 `fromCharCode`
 * 逐字符 `s += String.fromCharCode(c)` 在 25MB replay 上实测 ~1.5s（Node，
 * 手机更慢）且全程占住 UI 线程；改成攒满 4096 个码元再一次性展开后同一负载
 * ~0.1s。展开用数组 spread（UTS 已在 `rice-form-item.uvue` 用过 `push(...arr)`），
 * 不用 `Function.prototype.apply`（UTS 不保证支持）。
 */
const UTF8_CHUNK: number = 4096

function utf8ToString(bytes: Uint8Array, len: number): string | null {
	const parts: string[] = []
	let buf: number[] = new Array<number>(UTF8_CHUNK)
	let n: number = 0
	let i: number = 0
	while (i < len) {
		const b: number = bytes[i]
		let c: number = 0
		if (b < 0x80) {
			c = b
			i += 1
		} else if (b >= 0xc2 && b <= 0xdf) {
			// 0x80–0xc1 作首字节 = 孤立后续字节 / 过长编码，落到 else 返回 null。
			if (i + 1 >= len) return null
			const b1: number = bytes[i + 1]
			if ((b1 & 0xc0) !== 0x80) return null
			c = ((b & 0x1f) << 6) | (b1 & 0x3f)
			i += 2
		} else if (b >= 0xe0 && b <= 0xef) {
			if (i + 2 >= len) return null
			const b1: number = bytes[i + 1]
			const b2: number = bytes[i + 2]
			if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return null
			c = ((b & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f)
			// <0x800 = 过长编码；D800–DFFF = 代理区（UTF-8 里非法）。
			if (c < 0x800 || (c >= 0xd800 && c <= 0xdfff)) return null
			i += 3
		} else if (b >= 0xf0 && b <= 0xf4) {
			if (i + 3 >= len) return null
			const b1: number = bytes[i + 1]
			const b2: number = bytes[i + 2]
			const b3: number = bytes[i + 3]
			if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return null
			c = ((b & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f)
			// <0x10000 = 过长编码；>0x10FFFF 超出 Unicode 范围（0xf5–0xff 落到 else）。
			if (c < 0x10000 || c > 0x10ffff) return null
			i += 4
		} else {
			return null
		}
		if (c > 0xffff) {
			c -= 0x10000
			buf[n] = 0xd800 + (c >> 10)
			n += 1
			if (n === UTF8_CHUNK) {
				parts.push(String.fromCharCode(...buf))
				n = 0
			}
			buf[n] = 0xdc00 + (c & 0x3ff)
			n += 1
		} else {
			buf[n] = c
			n += 1
		}
		if (n === UTF8_CHUNK) {
			parts.push(String.fromCharCode(...buf))
			n = 0
		}
	}
	if (n > 0) {
		// 尾块按实际长度截取：buf 是复用的定长数组，超出 n 的槽位是上一块的残留。
		parts.push(String.fromCharCode(...buf.slice(0, n)))
	}
	return parts.join('')
}

/* ---------------- CRC32（gzip 尾部校验） ---------------- */

let crcTable: number[] | null = null

function crc32Table(): number[] {
	if (crcTable != null) return crcTable as number[]
	const t: number[] = []
	for (let n = 0; n < 256; n++) {
		let c: number = n
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
		}
		t.push(c >>> 0)
	}
	crcTable = t
	return t
}

function crc32(bytes: Uint8Array, len: number): number {
	const t: number[] = crc32Table()
	let c: number = 0xffffffff
	for (let i = 0; i < len; i++) {
		c = t[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
	}
	return (c ^ 0xffffffff) >>> 0
}

/* ---------------- inflate（RFC 1951，puff 式逐位解码） ---------------- */

/**
 * 霍夫曼表（puff.c 的 `struct huffman` 同构）。
 * `count[len]` = 码长为 len 的码字数；`symbol[]` = 按规范码序排列的符号表。
 */
class Huffman {
	count: number[]
	symbol: number[]

	constructor(lengths: Uint8Array, n: number) {
		this.count = []
		for (let len = 0; len <= 15; len++) this.count.push(0)
		for (let i = 0; i < n; i++) this.count[lengths[i]] += 1
		// 【必须清零】码长 0 表示「该符号不出现」，它不能参与 offs 的累加，
		// 否则所有符号的位置都会整体偏移，解码全错（puff.c 的 offs[1] 恒为 0 同理）。
		this.count[0] = 0
		// offs[len] = 码长严格小于 len 的码字总数（puff.c 的 offs 语义）。
		const offs: number[] = []
		offs.push(0) // offs[0] 不用
		for (let len = 1; len <= 15; len++) {
			offs.push(offs[len - 1] + this.count[len - 1])
		}
		const total: number = offs[15] + this.count[15]
		this.symbol = []
		for (let i = 0; i < total; i++) this.symbol.push(0)
		for (let i = 0; i < n; i++) {
			const len: number = lengths[i]
			if (len !== 0) {
				this.symbol[offs[len]] = i
				offs[len] += 1
			}
		}
	}
}

/** 位读取器 + 解压状态（单次解压一份，用完即弃）。 */
class Inflater {
	src: Uint8Array
	pos: number
	bitBuf: number
	bitCnt: number
	out: Uint8Array
	outLen: number
	overflow: boolean

	constructor(src: Uint8Array) {
		this.src = src
		this.pos = 0
		this.bitBuf = 0
		this.bitCnt = 0
		this.out = new Uint8Array(Math.min(Math.max(src.length * 4, 4096), MAX_OUTPUT_BYTES))
		this.outLen = 0
		this.overflow = false
	}

	bits(need: number): number {
		while (this.bitCnt < need) {
			if (this.pos >= this.src.length) {
				// 读尽即损坏：抛错由调用方统一转 null。
				throw new Error('inflate: truncated stream')
			}
			this.bitBuf |= this.src[this.pos] << this.bitCnt
			this.pos += 1
			this.bitCnt += 8
		}
		const val: number = this.bitBuf & ((1 << need) - 1)
		this.bitBuf >>>= need
		this.bitCnt -= need
		return val
	}

	decode(h: Huffman): number {
		// puff.c 的 canonical 解码：逐位加码，沿各码长的 first/index 区间定位。
		let code: number = 0
		let first: number = 0
		let index: number = 0
		for (let len = 1; len <= 15; len++) {
			code |= this.bits(1)
			const count: number = h.count[len]
			if (code - count < first) return h.symbol[index + (code - first)]
			index += count
			first += count
			first <<= 1
			code <<= 1
		}
		throw new Error('inflate: invalid code')
	}

	push(b: number): void {
		if (this.outLen >= MAX_OUTPUT_BYTES) {
			this.overflow = true
			throw new Error('inflate: output exceeds cap')
		}
		if (this.outLen >= this.out.length) {
			const grown: Uint8Array = new Uint8Array(Math.min(this.out.length * 2, MAX_OUTPUT_BYTES))
			grown.set(this.out)
			this.out = grown
		}
		this.out[this.outLen] = b
		this.outLen += 1
	}

	/** 解一个完整的 deflate 流（gzip 里的全部 block）。 */
	run(): void {
		const lenBase: number[] = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]
		const lenExtra: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]
		const distBase: number[] = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]
		const distExtra: number[] = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]

		let last: number = 0
		while (last === 0) {
			last = this.bits(1)
			const type: number = this.bits(2)
			if (type === 0) {
				// stored：对齐到字节边界后是 LEN/NLEN + 原始字节
				this.bitBuf = 0
				this.bitCnt = 0
				if (this.pos + 4 > this.src.length) throw new Error('inflate: stored header truncated')
				const len: number = this.src[this.pos] | (this.src[this.pos + 1] << 8)
				const nlen: number = this.src[this.pos + 2] | (this.src[this.pos + 3] << 8)
				this.pos += 4
				if ((len ^ 0xffff) !== nlen) throw new Error('inflate: stored length mismatch')
				if (this.pos + len > this.src.length) throw new Error('inflate: stored body truncated')
				for (let i = 0; i < len; i++) this.push(this.src[this.pos + i])
				this.pos += len
				continue
			}
			let lit: Huffman
			let dist: Huffman
			if (type === 1) {
				const litLens: Uint8Array = new Uint8Array(288)
				for (let i = 0; i < 144; i++) litLens[i] = 8
				for (let i = 144; i < 256; i++) litLens[i] = 9
				for (let i = 256; i < 280; i++) litLens[i] = 7
				for (let i = 280; i < 288; i++) litLens[i] = 8
				lit = new Huffman(litLens, 288)
				const distLens: Uint8Array = new Uint8Array(30)
				for (let i = 0; i < 30; i++) distLens[i] = 5
				dist = new Huffman(distLens, 30)
			} else if (type === 2) {
				const nlen: number = this.bits(5) + 257
				const ndist: number = this.bits(5) + 1
				const ncode: number = this.bits(4) + 4
				if (nlen > 286 || ndist > 30) throw new Error('inflate: too many lengths')
				const order: number[] = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]
				const codeLens: Uint8Array = new Uint8Array(19)
				for (let i = 0; i < ncode; i++) codeLens[order[i]] = this.bits(3)
				const codeHuff: Huffman = new Huffman(codeLens, 19)
				const lens: Uint8Array = new Uint8Array(nlen + ndist)
				let idx: number = 0
				while (idx < nlen + ndist) {
					const sym: number = this.decode(codeHuff)
					if (sym < 16) {
						lens[idx] = sym
						idx += 1
					} else if (sym === 16) {
						if (idx === 0) throw new Error('inflate: no previous length')
						const prev: number = lens[idx - 1]
						const rep: number = 3 + this.bits(2)
						for (let k = 0; k < rep; k++) {
							if (idx >= nlen + ndist) throw new Error('inflate: length repeat overflow')
							lens[idx] = prev
							idx += 1
						}
					} else if (sym === 17) {
						const rep: number = 3 + this.bits(3)
						for (let k = 0; k < rep; k++) {
							if (idx >= nlen + ndist) throw new Error('inflate: length repeat overflow')
							lens[idx] = 0
							idx += 1
						}
					} else {
						const rep: number = 11 + this.bits(7)
						for (let k = 0; k < rep; k++) {
							if (idx >= nlen + ndist) throw new Error('inflate: length repeat overflow')
							lens[idx] = 0
							idx += 1
						}
					}
				}
				if (lens[256] === 0) throw new Error('inflate: missing end-of-block code')
				lit = new Huffman(lens.subarray(0, nlen), nlen)
				dist = new Huffman(lens.subarray(nlen, nlen + ndist), ndist)
			} else {
				throw new Error('inflate: reserved block type')
			}

			for (; ;) {
				const sym: number = this.decode(lit)
				if (sym < 256) {
					this.push(sym)
					continue
				}
				if (sym === 256) break
				const li: number = sym - 257
				if (li >= lenBase.length) throw new Error('inflate: invalid length symbol')
				const length: number = lenBase[li] + this.bits(lenExtra[li])
				const di: number = this.decode(dist)
				if (di >= distBase.length) throw new Error('inflate: invalid distance symbol')
				const distance: number = distBase[di] + this.bits(distExtra[di])
				if (distance > this.outLen) throw new Error('inflate: distance too far')
				const from: number = this.outLen - distance
				for (let k = 0; k < length; k++) this.push(this.out[from + k])
			}
		}
		// 末尾已对齐到字节边界：bitCnt 此刻必须 < 8
		this.bitBuf = 0
		this.bitCnt = 0
	}
}

/**
 * 解开 gzip（RFC 1952）字节流，返回解压后的原始字节。
 * 失败一律返回 `null`（不抛错，调用方只需判空）。
 */
function gunzipBytes(src: Uint8Array): Uint8Array | null {
	try {
		if (src.length < 18) return null
		if (src[0] !== 0x1f || src[1] !== 0x8b) return null
		if (src[2] !== 8) return null
		const flg: number = src[3]
		let p: number = 10
		// FEXTRA
		if ((flg & 4) !== 0) {
			if (p + 2 > src.length) return null
			const xlen: number = src[p] | (src[p + 1] << 8)
			p += 2 + xlen
		}
		// FNAME
		if ((flg & 8) !== 0) {
			while (p < src.length && src[p] !== 0) p += 1
			p += 1
		}
		// FCOMMENT
		if ((flg & 16) !== 0) {
			while (p < src.length && src[p] !== 0) p += 1
			p += 1
		}
		// FHCRC
		if ((flg & 2) !== 0) p += 2
		if (p >= src.length) return null

		const body: Uint8Array = src.subarray(p)
		const inf: Inflater = new Inflater(body)
		inf.run()
		// 尾部 CRC32 + ISIZE（各 4B，小端）必须与解压结果一致——这是「压缩体完整」
		// 的唯一硬证据，缺了它就可能把半截数据当成成功。
		const tail: number = p + inf.pos
		if (tail + 8 > src.length) return null
		const wantCrc: number = (src[tail] | (src[tail + 1] << 8) | (src[tail + 2] << 16) | (src[tail + 3] << 24)) >>> 0
		const wantLen: number = (src[tail + 4] | (src[tail + 5] << 8) | (src[tail + 6] << 16) | (src[tail + 7] << 24)) >>> 0
		if (wantLen !== inf.outLen) return null
		if (crc32(inf.out, inf.outLen) !== wantCrc) return null
		return inf.out.subarray(0, inf.outLen)
	} catch (_) {
		return null
	}
}

/**
 * 解开 `res.bodyGz`（标准 base64 的 gzip），返回解压后的字符串。
 *
 * 任何失败返回 `null`：调用方**必须**据此走降级（请求失败/重试），
 * 绝不能把空串当成「内核返回了空 body」继续解析。
 */
export function gunzipBase64ToText(b64: string): string | null {
	if (b64.length === 0) return null
	const gz: Uint8Array = b64ToBytes(b64)
	if (gz.length === 0) return null
	const raw: Uint8Array | null = gunzipBytes(gz)
	if (raw == null) return null
	return utf8ToString(raw, raw.length)
}
