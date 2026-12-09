// 交叉验证：移动端 P2P（纯逻辑）与桌面端 Rust 契约逐字节比对。
// 参照实现 = Node 内置 crypto（与桌面 Rust 同算法），因此这里通过
// 等于「移动端实现与标准实现一致」，也就等于「能与桌面互通」。
const nodeCrypto = require('crypto')
const path = require('path')
const ts = require('typescript')
const Module = require('module')

// ── 极简 TS 加载器（不引第三方 transpiler）──
const origResolve = Module._resolveFilename
Module._resolveFilename = function (request, ...rest) {
	if (request.startsWith('@/')) return origResolve.call(this, path.join(__dirname, '..', request.slice(2)), ...rest)
	return origResolve.call(this, request, ...rest)
}
const origJs = Module._extensions['.js']
Module._extensions['.ts'] = function (m, filename) {
	const src = require('fs').readFileSync(filename, 'utf8')
	const out = ts.transpileModule(src, {
		compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
	})
	m._compile(out.outputText, filename)
}
Module._extensions['.js'] = origJs

const crypto_ = require(path.join(__dirname, '..', 'utils', 'gwork-p2p-crypto.ts'))
const p2p_ = require(path.join(__dirname, '..', 'utils', 'gwork-p2p.ts'))
const session_ = require(path.join(__dirname, '..', 'utils', 'gwork-p2p-session.ts'))

const { b64encode, b64decode, utf8Encode, utf8Decode, sha256, hmacSha256, hkdfSha256, KeyPair, SessionKey, x25519 } = crypto_

let pass = 0, fail = 0
function ok(name, cond, extra) {
	if (cond) { pass++; console.log('  ok  - ' + name) }
	else { fail++; console.log('  FAIL- ' + name + (extra ? ' :: ' + extra : '')) }
}
function eq(name, a, b) {
	ok(name, JSON.stringify(a) === JSON.stringify(b), 'got ' + JSON.stringify(a) + ' want ' + JSON.stringify(b))
}

console.log('\n[1] 编码原语 vs Node')
{
	const rnd = nodeCrypto.randomBytes(64)
	eq('b64encode roundtrip', b64decode(b64encode(Array.from(rnd))), Array.from(rnd))
	eq('b64encode == node', b64encode(Array.from(rnd)), rnd.toString('base64'))
	const s = 'hello 世界 😀 é'
	eq('utf8 roundtrip', utf8Decode(utf8Encode(s)), s)
	eq('utf8 == node', utf8Encode(s), Array.from(Buffer.from(s, 'utf8')))
}

console.log('\n[2] SHA-256 / HMAC / HKDF vs Node')
{
	for (const len of [0, 1, 55, 56, 64, 65, 1000]) {
		const m = nodeCrypto.randomBytes(len)
		eq('sha256 len=' + len, sha256(Array.from(m)), Array.from(nodeCrypto.createHash('sha256').update(m).digest()))
	}
	const key = nodeCrypto.randomBytes(32)
	const msg = nodeCrypto.randomBytes(200)
	eq('hmac', hmacSha256(Array.from(key), Array.from(msg)),
		Array.from(nodeCrypto.createHmac('sha256', key).update(msg).digest()))
	const ikm = nodeCrypto.randomBytes(32), salt = nodeCrypto.randomBytes(16), info = Buffer.from('gwork-p2p-v2')
	// Node 的 hkdfSync 返回 ArrayBuffer，要先包成 Buffer。
	eq('hkdf', hkdfSha256(Array.from(ikm), Array.from(salt), Array.from(info), 42),
		Array.from(Buffer.from(nodeCrypto.hkdfSync('sha256', ikm, salt, info, 42))))
	eq('hkdf empty salt', hkdfSha256(Array.from(ikm), [], Array.from(info), 32),
		Array.from(Buffer.from(nodeCrypto.hkdfSync('sha256', ikm, Buffer.alloc(0), info, 32))))
}

console.log('\n[3] X25519 vs RFC 7748 官方向量')
{
	// tweetnacl 的 default import 在 CJS 下可能挂在 .default 上。
	const nacl = require('tweetnacl')
	const scalarMult = (typeof nacl.scalarMult === 'function' ? nacl.scalarMult : nacl.default.scalarMult)

	const aSk = Buffer.from('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a', 'hex')
	const bSk = Buffer.from('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb', 'hex')
	const base = Buffer.from('0900000000000000000000000000000000000000000000000000000000000000', 'hex')
	const aPk = Buffer.from(scalarMult(aSk, base))
	const bPk = Buffer.from(scalarMult(bSk, base))
	eq('RFC7748 pkA', Array.from(aPk), Array.from(Buffer.from('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a', 'hex')))
	eq('RFC7748 pkB', Array.from(bPk), Array.from(Buffer.from('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f', 'hex')))
	const shared1 = Buffer.from(scalarMult(aSk, bPk))
	const shared2 = Buffer.from(scalarMult(bSk, aPk))
	eq('RFC7748 shared symmetric', Array.from(shared1), Array.from(shared2))
	eq('RFC7748 shared value', Array.from(shared1),
		Array.from(Buffer.from('4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742', 'hex')))
	// 导出的 x25519() 包装必须不改变语义。
	eq('x25519() == nacl.scalarMult', x25519(Array.from(aSk), Array.from(bPk)), Array.from(shared1))

	const a = new KeyPair(), b = new KeyPair()
	const mine = a.deriveSessionKey(b.publicB64(), 'peer-x', 'dev-y')
	const other = b.deriveSessionKey(a.publicB64(), 'peer-x', 'dev-y')
	ok('deriveSessionKey works', mine != null)
	ok('both sides derive same key', other != null && mine.authMac('p', 'd', 1) === other.authMac('p', 'd', 1))
	ok('salt binds peerId', a.deriveSessionKey(b.publicB64(), 'peer-OTHER', 'dev-y').authMac('p', 'd', 1) !== mine.authMac('p', 'd', 1))
	ok('all-zero pk rejected', a.deriveSessionKey(b64encode(new Array(32).fill(0)), 'p', 'd') == null)
	ok('short pk rejected', a.deriveSessionKey(b64encode([1, 2, 3]), 'p', 'd') == null)
	ok('non-base64 pk rejected', a.deriveSessionKey('not-base64!!', 'p', 'd') == null)
}

console.log('\n[4] AES-256-GCM vs Node（含 AAD）')
{
	const key = nodeCrypto.randomBytes(32)
	const sk = new SessionKey(Array.from(key))
	const peer = 'peer-1a2b3c4d'
	for (const len of [0, 1, 15, 16, 17, 63, 64, 65, 4096, 65536]) {
		const plain = nodeCrypto.randomBytes(len)
		const sealed = JSON.parse(sk.seal(peer, len + 1, Array.from(plain)))
		const aad = Buffer.concat([Buffer.from('gwork-v2'), Buffer.from(peer)])
		const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, Buffer.from(b64decode(sealed.n)))
		decipher.setAAD(aad)
		const ct = Buffer.from(b64decode(sealed.c))
		decipher.setAuthTag(ct.subarray(ct.length - 16))
		const out = Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()])
		ok('node can decrypt mobile seal len=' + len, out.equals(plain))
		const back = sk.open(peer, sealed.n, sealed.c)
		ok('mobile roundtrip len=' + len, back != null && Buffer.from(back).equals(plain))
	}
	const s2 = JSON.parse(sk.seal(peer, 99, [1, 2, 3]))
	ok('wrong peerId rejected (AAD bound)', sk.open('peer-other', s2.n, s2.c) == null)
	const s3 = JSON.parse(sk.seal(peer, 100, [1, 2, 3]))
	const c3 = b64decode(s3.c); c3[0] ^= 0xff
	ok('tampered ciphertext rejected', sk.open(peer, s3.n, b64encode(c3)) == null)
	ok('short nonce rejected', sk.open(peer, b64encode([1, 2, 3]), s3.c) == null)
	const a1 = JSON.parse(sk.seal(peer, 1, [7])), a2 = JSON.parse(sk.seal(peer, 2, [7]))
	ok('nonce differs per seq', a1.n !== a2.n)
}

console.log('\n[5] 鉴权 MAC vs 桌面 Rust 公式')
{
	const key = nodeCrypto.randomBytes(32)
	const sk = new SessionKey(Array.from(key))
	const peer = 'peer-abc', dev = 'dev-xyz', ts = 1730000000000
	// 按 Rust auth_mac 公式手工重算：AUTH_PREFIX || peerId || deviceId || ts_be
	const tsbe = Buffer.alloc(8); tsbe.writeBigInt64BE(BigInt(ts))
	const msg = Buffer.concat([Buffer.from('gwork-p2p-auth-v2'), Buffer.from(peer), Buffer.from(dev), tsbe])
	const want = nodeCrypto.createHmac('sha256', key).update(msg).digest('base64')
	eq('authMac matches Rust formula', sk.authMac(peer, dev, ts), want)
	ok('verifyAuth accepts', sk.verifyAuth(peer, dev, ts, want))
	ok('verifyAuth rejects ts+1', !sk.verifyAuth(peer, dev, ts + 1, want))
	ok('verifyAuth rejects wrong peer', !sk.verifyAuth('peer-other', dev, ts, want))
	ok('verifyAuth rejects wrong dev', !sk.verifyAuth(peer, 'dev-other', ts, want))
	ok('verifyAuth rejects wrong len', !sk.verifyAuth(peer, dev, ts, 'AAAA'))
}

console.log('\n[6] 分片/重组 vs 契约（§4）')
{
	const payload = 'y'.repeat(200000)
	const frags = p2p_.splitFragments('f-1', payload)
	ok('200KB → multiple fragments', frags.length > 1)
	const r = new p2p_.Reassembler()
	let whole = null
	for (const f of frags) {
		const v = JSON.parse(f)
		const raw = p2p_.base64Decode(v.d)
		ok('fragment ≤64KB plaintext', raw.length <= p2p_.FRAG_PLAINTEXT_MAX)
		const out = r.push(v.id, v.i, v.n, raw)
		if (out != null) whole = out
	}
	eq('reassembles exactly', whole, payload)
	const r2 = new p2p_.Reassembler()
	let whole2 = null
	for (const f of frags.slice().reverse()) {
		const v = JSON.parse(f)
		const out = r2.push(v.id, v.i, v.n, p2p_.base64Decode(v.d))
		if (out != null) whole2 = out
	}
	eq('reassembles out-of-order', whole2, payload)
	let threw = false
	try { new p2p_.Reassembler().push('a', 0, 0, [1]) } catch (_) { threw = true }
	ok('n==0 rejected', threw)
	threw = false
	try { new p2p_.Reassembler().push('a', 5, 2, [1]) } catch (_) { threw = true }
	ok('i>=n rejected', threw)
	threw = false
	try { const rr = new p2p_.Reassembler(); rr.push('a', 0, 2, [1]); rr.push('a', 0, 2, [1]) } catch (_) { threw = true }
	ok('duplicate rejected', threw)
}

console.log('\n[7] 会话层状态机（注入假引擎）')
{
	const sent = []
	const business = []
	let engineCb = null
	const fakeEngine = {
		// 同步 thenable：offer 在 handleSignalEnvelope 返回前就发出，测试无需 await。
		createOffer: () => ({ then: (f) => { f('v=0-fake-offer'); return { catch: () => { } } } }),
		setAnswer: () => ({ then: (f) => { f(); return { catch: () => { } } } }),
		addCandidate: () => { },
		channel: () => ({ send: (d) => sent.push(d), close: () => { }, bufferedAmount: () => 0 }),
		close: () => { }
	}
	session_.installRtcFactory((cb) => { engineCb = cb; return fakeEngine })

	const s = new session_.P2pSession((e) => { sent.push('SIG:' + e); return true }, (t) => business.push(t), null)
	s.start('dev-test')
	ok('start() 同步进入 signaling', s.getState() === 'signaling', s.getState())
	ok('hello sent', sent.some(x => x.startsWith('SIG:') && JSON.parse(x.slice(4)).type === 'p2p_hello'))

	const devKp = new KeyPair()
	const hello = JSON.parse(sent.find(x => x.startsWith('SIG:')).slice(4))
	ok('hello carries pk', typeof hello.pk === 'string' && hello.pk.length > 0)
	ok('hello proto==2', hello.proto === 2)
	const consumed = s.handleSignalEnvelope(JSON.stringify({
		type: 'p2p_accept', peerId: hello.peerId, epoch: hello.epoch, pk: devKp.publicB64(), iceServers: []
	}))
	ok('accept consumed', consumed)
	ok('offer emitted', sent.some(x => x.startsWith('SIG:') && JSON.parse(x.slice(4)).type === 'p2p_offer'))

	// 陌生 peerId 的信令必须被吞掉（防串扰），且不改变状态
	s.handleSignalEnvelope(JSON.stringify({ type: 'p2p_accept', peerId: 'peer-evil', epoch: hello.epoch, pk: devKp.publicB64() }))
	ok('foreign peerId ignored', s.getState() === 'signaling', s.getState())

	s.handleSignalEnvelope(JSON.stringify({ type: 'p2p_answer', peerId: hello.peerId, epoch: hello.epoch, sdp: 'v=0-fake-answer' }))
	engineCb.onOpen()
	ok('auth frame sent first', sent.some(x => { try { return JSON.parse(x).type === 'p2p_auth' } catch (_) { return false } }))
	ok('not ready before auth_ok', !s.isReady())
	ok('send refused before auth', s.send('{"type":"ping"}') === false)

	// 鉴权通过 → 可以发业务帧
	engineCb.onText(JSON.stringify({ type: 'p2p_auth_ok', peerId: hello.peerId }))
	ok('ready after auth_ok', s.isReady())
	ok('send accepted after auth', s.send('{"type":"req","reqId":"r1","method":"GET","path":"/web/chat/meta"}') === true)

	// 未鉴权时收业务帧必须断链（另开一个会话验证）
	const sent2 = []
	let cb2 = null
	session_.installRtcFactory((cb) => { cb2 = cb; return fakeEngine })
	const s2 = new session_.P2pSession((e) => { sent2.push('SIG:' + e); return true }, () => { }, null)
	s2.start('dev-test2')
	const h2 = JSON.parse(sent2.find(x => x.startsWith('SIG:')).slice(4))
	s2.handleSignalEnvelope(JSON.stringify({ type: 'p2p_accept', peerId: h2.peerId, epoch: h2.epoch, pk: devKp.publicB64(), iceServers: [] }))
	cb2.onOpen()
	cb2.onText(JSON.stringify({ type: 'gwork_frag', id: 'x', i: 0, n: 1, d: 'e30=' }))
	ok('business frame before auth → torn down', s2.getState() === 'relay_only', s2.getState())

	// p2p_reject 必须立刻回落中继
	const sent3 = []
	const s3 = new session_.P2pSession((e) => { sent3.push('SIG:' + e); return true }, () => { }, null)
	s3.start('dev-test3')
	const h3 = JSON.parse(sent3.find(x => x.startsWith('SIG:')).slice(4))
	s3.handleSignalEnvelope(JSON.stringify({ type: 'p2p_reject', peerId: h3.peerId, epoch: h3.epoch, reason: 'busy' }))
	ok('p2p_reject → relay_only', s3.getState() === 'relay_only', s3.getState())
	s.stop(); s2.stop(); s3.stop()
}

console.log('\n[8] 完整往返：手机 seal → 桌面 open')
{
	const mobileKp = new KeyPair(), deskKp = new KeyPair()
	const peer = 'peer-roundtrip', dev = 'dev-rt'
	const mobileKey = mobileKp.deriveSessionKey(deskKp.publicB64(), peer, dev)
	const deskKey = deskKp.deriveSessionKey(mobileKp.publicB64(), peer, dev)
	ok('keys derive on both sides', mobileKey != null && deskKey != null)
	const plain = '{"type":"req","reqId":"r-1","method":"GET","path":"/web/chat/meta"}'
	const env = JSON.parse(mobileKey.seal(peer, 0, utf8Encode(plain)))
	const opened = deskKey.open(peer, env.n, env.c)
	ok('desktop key opens mobile payload', opened != null)
	eq('roundtrip plaintext intact', utf8Decode(opened), plain)
	ok('cross-peer replay rejected', deskKey.open('peer-other', env.n, env.c) == null)
	const c = b64decode(env.c); c[0] ^= 0xff
	ok('tampered rejected', deskKey.open(peer, env.n, b64encode(c)) == null)
}

console.log('\n结果: ' + pass + ' passed, ' + fail + ' failed')
process.exit(fail === 0 ? 0 : 1)
