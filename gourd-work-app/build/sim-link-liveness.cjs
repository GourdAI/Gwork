'use strict';
/* ===== build/sim-link-liveness.cjs =====
 * 设备中转链路（utils/gwork-link.ts）的【行为级模拟】：把真实源码 transpile 成 CJS，
 * 注入假的 uni.connectSocket / 凭据 / REST，用虚拟时钟驱动，逐场景断言链路活性。
 *
 * 覆盖用户报障「有运行中任务时 App 切后台再切回来，运行中信息不再加载，只有
 * 顶部执行时间还在跳」（2026-12-11）：
 *  S1 半开连接（后台回来 / NAT 超时，onClose 永不回调）：看门狗判死后必须拆链自愈；
 *  S2 死 socket 上的 GET：36s 超时必须 reject，且链路必须被裁决重建，之后的请求能通；
 *  S3 死 socket 上的 POST：超时 reject，链路同样重建，但【绝不重发】（设备可能已受理）；
 *  S4 回前台复验 reviveLink：静默太久必须重建；链路新鲜时只补 ping 不重建；
 *  S5 正常链路：10 分钟心跳下不得重建、请求正常往返、不得误发 resumed；
 *  S6 复验/并发 connect 不得叠连接。
 *
 * 覆盖 2026-12 报障「手机网络下消息加载时快时慢」（RTC 健康门槛）：
 *  S7 未知质量先走中继 → 探针合格切 P2P → 变慢自动降级 → 恢复后再切回；
 *  S8 通道判死（探针连续无响应）→ 后台静默重协商（不重建 WSS、不弹离线）；
 *  S9 RTC 上的 36s 请求超时 → 只降级，不拆 RTC 通道、不重建连接；
 *  S10 探针有回应但 RTT 超门槛 → 同样降级走中继。
 *
 * 运行：node build/sim-link-liveness.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');

const APP = path.join(__dirname, '..');
const LINK_PATH = path.join(APP, 'utils', 'gwork-link.ts');
/* 修复前的实现会在超时/断链路径抛出无人接的 rejection（Node 默认直接崩进程）。
 * 这里降级成记一条失败证据，让「修复前」的回归能完整列出每个场景结论，而不是整场崩掉。 */
const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(e && e.message ? e.message : String(e)); });

/* ---------------- 虚拟时钟（setTimeout + setInterval） ---------------- */
function makeClock() {
    let now = 1_700_000_000_000;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms | 0), fn, order: id, every: 0 }); return id; },
        setInterval(fn, ms) { const id = ++seq; timers.set(id, { at: now + Math.max(1, ms | 0), fn, order: id, every: Math.max(1, ms | 0) }); return id; },
        clearTimeout(id) { timers.delete(id); },
        clearInterval(id) { timers.delete(id); },
        pending: () => timers.size,
        async tick(ms, frozen) {
            const target = now + ms;
            await new Promise((r) => setImmediate(r));
            /* frozen=true：模拟 App 切后台——墙钟照走，但 JS 定时器**完全不触发**。
             * 这是判据是否「冻结安全」的唯一试金石：任何基于墙钟时间差的活性判定
             * 都会在这里把后台时长误当成链路静默时长，从而回前台误杀健康连接。 */
            if (frozen) { now = target; return; }
            for (let guard = 0; guard < 200000; guard++) {
                let next = null;
                for (const [id, t] of timers) {
                    if (t.at > target) continue;
                    if (next == null || t.at < next[1].at || (t.at === next[1].at && t.order < next[1].order)) next = [id, t];
                }
                if (next == null) break;
                const [id, t] = next;
                now = Math.max(now, t.at);
                if (t.every > 0) t.at = now + t.every; else timers.delete(id);
                try { t.fn(); } catch (e) { console.error('[timer threw]', e); }
                for (let k = 0; k < 8; k++) { await new Promise((r) => setImmediate(r)); await drainMicrotasks(); }
            }
            now = target;
            for (let k = 0; k < 8; k++) { await new Promise((r) => setImmediate(r)); await drainMicrotasks(); }
        },
    };
}
async function drainMicrotasks() { for (let i = 0; i < 60; i++) await Promise.resolve(); }

/* ---------------- 假 socket ----------------
 * mode:
 *  - 'alive'   : open 后可收发；send 成功；close() 会回调 onClose；ping 自动回 pong
 *  - 'halfopen': open 成功但对端已死：send 静默成功（写进本地缓冲），永不回帧，
 *                close() 【永不回调 onClose】（后台回来 / NAT 超时的真机形态） */
function makeSocketFactory(clock) {
    const sockets = [];
    function create(mode) {
        const s = {
            mode,
            opened: false,
            closed: false,
            autoPong: true,
            sends: [],
            handlers: { open: [], message: [], error: [], close: [] },
            onOpen(fn) { s.handlers.open.push(fn); },
            onMessage(fn) { s.handlers.message.push(fn); },
            onError(fn) { s.handlers.error.push(fn); },
            onClose(fn) { s.handlers.close.push(fn); },
            send(opts) {
                s.sends.push(opts.data);
                if (s.mode === 'alive' && s.autoPong && typeof opts.data === 'string' && opts.data.indexOf('"ping"') >= 0) {
                    clock.setTimeout(() => { s.deliver({ type: 'pong' }); }, 1);
                }
                if (opts.complete) opts.complete();
            },
            close() {
                s.closed = true;
                if (s.mode === 'alive') clock.setTimeout(() => { s.fire('close', { code: 1000 }); }, 1);
                // halfopen：永不回调（真机形态）
            },
            deliver(obj) {
                const text = typeof obj === 'string' ? obj : JSON.stringify(obj);
                s.handlers.message.forEach((fn) => fn({ data: text }));
            },
            fire(name, arg) { s.handlers[name].forEach((fn) => fn(arg)); },
            open() { s.opened = true; s.fire('open', {}); },
            /** 设备侧回一个 res 信封（对当前最后一条 req） */
            answerLast(body) {
                const last = s.sends[s.sends.length - 1];
                if (typeof last !== 'string') return false;
                let reqId = '';
                try { reqId = JSON.parse(last).reqId; } catch (_) { return false; }
                if (reqId.length === 0) return false;
                s.deliver({ type: 'res', reqId, status: 200, body: JSON.stringify(body) });
                return true;
            },
            /** 按 path 应答**最近一条**该 path 的请求（探活 ping 会插到 sends 末尾，
             *  answerLast 会误取到 ping 的 reqId=undefined） */
            answerPath(path, body) {
                for (let i = s.sends.length - 1; i >= 0; i--) {
                    const d = s.sends[i];
                    if (typeof d !== 'string' || d.indexOf(path) < 0) continue;
                    let reqId = '';
                    try { reqId = JSON.parse(d).reqId; } catch (_) { continue; }
                    if (typeof reqId !== 'string' || reqId.length === 0) continue;
                    s.deliver({ type: 'res', reqId, status: 200, body: JSON.stringify(body) });
                    return true;
                }
                return false;
            },
            sendCountOf(path) {
                return s.sends.filter((d) => typeof d === 'string' && d.indexOf(path) >= 0).length;
            },
        };
        sockets.push(s);
        return s;
    }
    return { sockets, create };
}

/* ---------------- 假原生 RTC 插件（uni_modules/gwork-rtc） ----------------
 * 与真实插件同形：rtcCreate(optionsJson, onEvent) → handle，另有 rtcSignal / rtcSend / rtcClose。
 * 原生侧的事件由测试用 rs.onEvent(JSON) 推进：offer / open / message / close / error。
 * 这样「DataChannel 打开 → 探针 → 降级 → 重协商」整条链都能在虚拟时钟上真实跑一遍。 */
function makeRtcFactory(clock) {
    const sessions = [];
    function find(handle) { return sessions.find((s) => s.handle === handle) || null; }
    return {
        sessions,
        find,
        rtcCreate(optionsJson, onEvent) {
            const s = { handle: 'h' + (sessions.length + 1), optionsJson: optionsJson, onEvent: onEvent, sent: [], signals: [], closed: false };
            sessions.push(s);
            return s.handle;
        },
        rtcSignal(handle, json) { const s = find(handle); if (s) s.signals.push(json); },
        rtcSend(handle, text) { const s = find(handle); if (s == null || s.closed) return false; s.sent.push(text); return true; },
        rtcClose(handle) { const s = find(handle); if (s) s.closed = true; },
    };
}

/** 取最近一条经 WSS 发出的 rtc 信令（offer/close…） */
function lastRtcSignal(sock, kind) {
    for (let i = sock.sends.length - 1; i >= 0; i--) {
        const d = sock.sends[i];
        if (typeof d !== 'string' || d.indexOf('"type":"rtc"') < 0) continue;
        try {
            const v = JSON.parse(d);
            if (v.type === 'rtc' && (kind == null || v.kind === kind)) return v;
        } catch (_) { }
    }
    return null;
}

/** 让这条 RTC 会话走到「DataChannel 已打开」：ready 帧 → offer → answer → open */
async function bringUpRtc(clock, sock, rtc, expectIndex, promote) {
    sock.deliver({ type: 'ready', peerId: 'peer-1', rtc: { enabled: true } });
    await clock.tick(200); // ICE 凭据 promise 结算 → createRtcAfterReady
    const idx = expectIndex == null ? rtc.sessions.length - 1 : expectIndex;
    assert.ok(rtc.sessions.length > idx, '必须发起第 ' + (idx + 1) + ' 次 RTC 协商（实际 ' + rtc.sessions.length + ' 次）');
    const rs = rtc.sessions[idx];
    rs.onEvent(JSON.stringify({ kind: 'offer', payload: { sdp: 'v=0 offer ' + idx } }));
    await clock.tick(10);
    const offer = lastRtcSignal(sock, 'offer');
    assert.ok(offer != null, 'offer 必须经 WSS 信令发出');
    sock.deliver({ type: 'rtc', sessionId: offer.sessionId, peerId: offer.peerId, kind: 'answer', payload: { sdp: 'v=0 answer ' + idx } });
    await clock.tick(10);
    rs.onEvent(JSON.stringify({ kind: 'open' }));
    await clock.tick(10);
    // 通道刚打开是「未知」：默认再跑一次探针（800ms 后自动发 ping）+ 立刻回 pong → 判定合格 → 切 P2P
    if (promote !== false) {
        await clock.tick(800);
        assert.equal(rs.sent[rs.sent.length - 1], '{"type":"ping"}', 'DataChannel 打开后必须自动探活');
        rtcPong(rs);
        await clock.tick(10);
    }
    return rs;
}

/** 模拟设备侧在 DataChannel 上回一个 res（应答最近一条 req） */
function rtcAnswer(rs, body) {
    for (let i = rs.sent.length - 1; i >= 0; i--) {
        let v = null;
        try { v = JSON.parse(rs.sent[i]); } catch (_) { continue; }
        if (v == null || v.type !== 'req') continue;
        rs.onEvent(JSON.stringify({ kind: 'message', text: JSON.stringify({ type: 'res', reqId: v.reqId, status: 200, body: JSON.stringify(body) }) }));
        return true;
    }
    return false;
}

/** 模拟 DataChannel 上的 pong（探针回包） */
function rtcPong(rs) {
    rs.onEvent(JSON.stringify({ kind: 'message', text: '{"type":"pong"}' }));
}

/* ---------------- 模块装载：真实 gwork-link.ts + 假依赖 ---------------- */
function loadLink(env) {
    const src = fs.readFileSync(LINK_PATH, 'utf8');
    const out = ts.transpileModule(src, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        fileName: LINK_PATH,
    }).outputText;
    const cache = new Map();
    const req = (spec) => {
        if (cache.has(spec)) return cache.get(spec);
        let m;
        if (spec === 'vue') {
            m = { ref: (v) => ({ value: v }) };
        } else if (spec.includes('locale/i18n')) {
            m = { i18n: { global: { t: (k) => k } } };
        } else if (spec.includes('utils/tools')) {
            m = { fieldString: (row, key) => { const v = row == null ? null : row[key]; return typeof v === 'string' ? v : (typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''); } };
        } else if (spec.includes('gwork-auth')) {
            m = {
                ensureFresh: async () => ({ accessToken: 'tok', sid: 'sid', refreshToken: 'r' }),
                gworkSignedIn: () => ({ value: env.signedIn !== false }),
            };
        } else if (spec.includes('gwork-request')) {
            m = {
                gworkRequest: {
                    get: async (url) => {
                        // 与真实后台一致：/api/gwork/ice 返回可用的 ICE 凭据（RTC 协商的前置）。
                        // expiresAt 按**秒**下发（后台就是秒），源码会按 < 1e12 判成秒再 ×1000。
                        if (String(url).indexOf('/api/gwork/ice') >= 0) {
                            return {
                                data: {
                                    success: true,
                                    data: {
                                        enabled: true,
                                        iceServers: [{ urls: 'stun:stun.sim.invalid' }],
                                        expiresAt: Math.floor(env.clock.now() / 1000) + 3600,
                                    },
                                },
                            };
                        }
                        return { data: { success: true, data: [] } };
                    },
                },
                gworkOrigin: () => 'https://www.gourdwork.com',
                gworkHostIndex: () => 0,
                sessionHeader: (extra) => extra || {},
                ensureGworkHost: async () => 0,
            };
        } else if (spec.includes('uni_modules/gwork-rtc')) {
            // 原生 RTC 插件（utssdk）：测试用 env.rtc 注入可编程的假实现
            m = env.rtc || { rtcCreate: () => '', rtcSignal: () => { }, rtcSend: () => false, rtcClose: () => { } };
        } else if (spec.includes('gwork-config')) {
            m = { GWORK_BASES: ['/gwork'] };
        } else if (spec.includes('gwork-inflate')) {
            m = { gunzipBase64ToText: () => null };
        } else if (spec.includes('utils/request')) {
            m = {};
        } else {
            throw new Error('unexpected import in gwork-link: ' + spec);
        }
        cache.set(spec, m);
        return m;
    };
    const mod = { exports: {} };
    const RealDate = Date;
    const FakeDate = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [env.clock.now()])); }
        static now() { return env.clock.now(); }
    };
    const uni = {
        connectSocket(opts) {
            const mode = typeof env.socketMode === 'function' ? env.socketMode(env.factory.sockets.length) : (env.socketMode || 'alive');
            const s = env.factory.create(mode);
            s.url = opts.url;
            env.clock.setTimeout(() => { s.open(); }, 5);
            return s;
        },
    };
    const fn = new Function('require', 'module', 'exports', 'uni', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'location', 'console', out);
    fn(req, mod, mod.exports, uni,
        env.clock.setTimeout.bind(env.clock), env.clock.clearTimeout.bind(env.clock),
        env.clock.setInterval.bind(env.clock), env.clock.clearInterval.bind(env.clock),
        FakeDate, { protocol: 'https:', host: 'www.gourdwork.com' },
        { log: () => {}, warn: () => {}, error: () => {} });
    return mod.exports;
}

/** connect() 的 socket 靠虚拟时钟 open：必须边挂起边推进时钟，否则 Promise 永不 settle */
async function openLink(link, clock, deviceId) {
    const p = link.connect(deviceId);
    p.catch(() => {});
    await clock.tick(300);
    return p;
}
/** 立刻挂上 catch，把结果包成 {ok}|{err}，避免虚拟时钟推进期间出现 unhandledRejection */
function settle(promise) {
    return promise.then((ok) => ({ ok }), (err) => ({ err }));
}

/* ---------------- 场景 ---------------- */
const results = [];
async function scenario(name, fn) {
    try {
        await fn();
        results.push([name, true, '']);
        console.log('PASS  ' + name);
    } catch (e) {
        results.push([name, false, e && e.message]);
        console.error('FAIL  ' + name + '\n      ' + (e && e.stack || e));
    }
}

async function main() {
    const keepAlive = setInterval(() => {}, 1000);
    const guard = setTimeout(() => {
        console.error('TIMEOUT: 场景未在 120s 内收尾（某条 Promise 永久 pending）');
        process.exit(2);
    }, 120000);
    const finish = (code) => { clearInterval(keepAlive); clearTimeout(guard); if (code) process.exitCode = code; };

    /* S1 半开连接：onClose 永不回调，链路必须自愈 */
    await scenario('S1 半开连接（onClose 永不回调）必须被看门狗判死并拆链重建 + 通知 resumed', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        let resumed = 0; let offline = 0;
        link.onLinkResumed(() => { resumed += 1; });
        link.onDeviceOffline(() => { offline += 1; });
        await openLink(link, clock, 'dev-1');
        assert.equal(link.useLinkState().value, 'ready', '首连必须 ready');
        assert.equal(factory.sockets.length, 1);
        // 之后这条 socket 变半开：不再有任何入站，close 也不回调
        factory.sockets[0].mode = 'halfopen';
        factory.sockets[0].autoPong = false;
        // 心跳 25s 一跳、判死阈值 75s ⇒ 第一次「超阈值」的心跳在 ~100s
        await clock.tick(120_000);
        assert.ok(factory.sockets.length >= 2, '半开连接必须被主动拆链并重建（实际连接数 ' + factory.sockets.length + '）');
        assert.equal(link.useLinkState().value, 'ready', '重建后必须回到 ready');
        assert.ok(offline >= 1, '判死必须通知离线（会话层据此显示离线提示）');
        assert.ok(resumed >= 1, '重建成功后必须通知 onLinkResumed（会话层据此补帧）');
    });

    /* S2 死 socket 上的 GET：超时 reject + 链路必须重建，之后的请求能通 */
    await scenario('S2 半开 socket 上的 GET：36s 超时 reject，且链路必须裁决重建、后续请求可通', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        await openLink(link, clock, 'dev-1');
        const first = factory.sockets[0];
        first.mode = 'halfopen'; first.autoPong = false;
        const pending = settle(link.request('GET', '/web/chat/replay', 'sessionId=x', '', ''));
        await clock.tick(36_000);
        const r = await pending;
        assert.ok(r.err != null, '超时必须 reject 交调用方（调用方按既有纪律退避重试）');
        // 超时后进入主动探活窗口（LINK_PROBE_MS=5s）：发了 ping 零入站才判死
        await clock.tick(8_000);
        assert.ok(factory.sockets.length >= 2, '超时必须裁决链路：死 socket 必须拆掉重建（实际连接数 ' + factory.sockets.length + '）');
        await clock.tick(2000);
        assert.equal(link.useLinkState().value, 'ready', '重建后必须回到 ready');
        // 重建后新请求必须能通
        const p2 = settle(link.request('GET', '/web/chat/replay', 'sessionId=x', '', ''));
        await clock.tick(50);
        const alive = factory.sockets[factory.sockets.length - 1];
        assert.ok(alive.answerLast({ code: 200, data: { events: [] } }), '新连接上必须发出同一条 GET');
        const r2 = await p2;
        assert.ok(r2.ok != null && r2.ok.code === 200, '重建后的请求必须正常往返');
    });

    /* S3 死 socket 上的 POST：链路重建但绝不重发 */
    await scenario('S3 半开 socket 上的 POST input：超时 reject、链路重建，但绝不重发', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        await openLink(link, clock, 'dev-1');
        const first = factory.sockets[0];
        first.mode = 'halfopen'; first.autoPong = false;
        const pending = settle(link.request('POST', '/web/chat/input', '', JSON.stringify({ input: 'hi' }), ''));
        await clock.tick(36_000);
        const r = await pending;
        assert.ok(r.err != null, 'POST 超时必须 reject');
        await clock.tick(8_000);
        const posts = factory.sockets.reduce((n, s) => n + s.sendCountOf('/web/chat/input'), 0);
        assert.equal(posts, 1, 'POST 绝不能重发（设备可能已受理；实际 ' + posts + ' 次）');
        assert.ok(factory.sockets.length >= 2, '死 socket 必须拆掉重建（否则后续所有请求永久卡死）');
    });

    /* S4 回前台复验：死的必须重建，活的绝不能被误杀 */
    await scenario('S4 回前台 reviveLink：探活零入站必须重建；有 pong 绝不得重建', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        let resumed = 0;
        link.onLinkResumed(() => { resumed += 1; });
        await openLink(link, clock, 'dev-1');
        assert.equal(typeof link.reviveLink, 'function', 'gwork-link 必须导出 reviveLink（回前台复验入口）');
        // 链路健康：探活窗口内必然收到 pong ⇒ 不得重建
        await clock.tick(2000);
        link.reviveLink();
        await clock.tick(8_000);
        assert.equal(factory.sockets.length, 1, '探活有入站（pong）时不得重建');
        assert.equal(resumed, 0, '链路健康时不得发 resumed');
        // 后台期间定时器被冻结：60s 无任何入站，回到前台时这条 socket 已死
        factory.sockets[0].autoPong = false;
        factory.sockets[0].mode = 'halfopen';
        await clock.tick(60_000, true);
        link.reviveLink();
        await clock.tick(8000);
        assert.ok(factory.sockets.length >= 2, '探活零入站的死链路必须主动重建');
        assert.equal(link.useLinkState().value, 'ready', '回前台复验后必须回到 ready');
        assert.ok(resumed >= 1, '重建后必须通知 resumed（会话层补帧）');
    });

    /* S4b 【code review 新增 · 冻结安全】后台时长绝不能被当成链路静默时长 */
    await scenario('S4b 冻结安全：后台 10 分钟（定时器冻结）+ 健康链路 → 回前台绝不得误杀', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        let offline = 0; let resumed = 0;
        link.onDeviceOffline(() => { offline += 1; });
        link.onLinkResumed(() => { resumed += 1; });
        await openLink(link, clock, 'dev-1');
        // 后台期间发出去、回来前还没回包的请求：它的 36s 超时定时器同样被冻结，
        // 回前台后会立刻触发——这是**正确行为**（不能当成功）。关键在于：
        // 它超时时链路已被探活证明是健康的，绝不能因此拆链。
        const inflight = settle(link.request('GET', '/web/chat/replay', 'sessionId=x', '', ''));
        await clock.tick(50);
        // 后台 10 分钟：墙钟照走，定时器全停；socket 本身完全健康
        await clock.tick(600_000, true);
        assert.equal(factory.sockets.length, 1, '冻结期间不得有任何连接变动');
        link.reviveLink();
        await clock.tick(8_000);
        assert.equal(factory.sockets.length, 1, '健康链路在后台 10 分钟后回前台绝不得被拆（实际连接数 ' + factory.sockets.length + '）');
        assert.equal(offline, 0, '健康链路不得触发离线通知');
        assert.equal(resumed, 0, '健康链路不得触发 resumed');
        assert.equal(link.useLinkState().value, 'ready', '链路必须仍为 ready');
        const stale = await inflight;
        assert.ok(stale.err != null, '冻结期间早已超时的请求回前台后必须 reject（绝不能假装成功）');
        // 链路必须仍然可用：新请求正常往返
        const p2 = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(50);
        assert.ok(factory.sockets[0].answerPath('/web/chat/meta', { code: 200, data: { ok: 1 } }),
            '同一条连接必须仍能发出并应答新请求');
        const r2 = await p2;
        assert.ok(r2.ok != null && r2.ok.code === 200, '回前台后的新请求必须正常往返');
        assert.equal(factory.sockets.length, 1, '整个过程不得重建连接');
    });

    /* S4c 【code review 新增】慢请求 ≠ 死链路：同连接还有别的在途请求时不得拆链 */
    await scenario('S4c 慢请求不得拆健康链路：同连接另有在途请求时只 reject 超时的那个', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        let offline = 0;
        link.onDeviceOffline(() => { offline += 1; });
        await openLink(link, clock, 'dev-1');
        const slow = settle(link.request('GET', '/web/chat/replay', 'sessionId=big', '', ''));
        const fast = settle(link.request('GET', '/web/chat/meta', 'sessionId=big', '', ''));
        await clock.tick(50);
        // 第二个请求正常回包（链路健康），第一个是内核长任务迟迟不回
        assert.ok(factory.sockets[0].answerPath('/web/chat/meta', { code: 200, data: { ok: 1 } }),
            '第二个请求必须被应答');
        await clock.tick(40_000);
        const a = await slow; const b = await fast;
        assert.ok(a.err != null, '慢请求必须 reject');
        assert.ok(b.ok != null && b.ok.code === 200, '另一个正常请求必须拿到结果');
        assert.equal(factory.sockets.length, 1, '链路健康时超时不得拆链（实际连接数 ' + factory.sockets.length + '）');
        assert.equal(offline, 0, '链路健康时不得触发离线通知');
        assert.equal(link.useLinkState().value, 'ready', '链路必须仍为 ready');
    });

    /* S5 正常链路 10 分钟不得重建 */
    await scenario('S5 正常链路：10 分钟心跳下不得重建，GET 正常往返', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        let resumed = 0;
        link.onLinkResumed(() => { resumed += 1; });
        await openLink(link, clock, 'dev-1');
        const p = settle(link.request('GET', '/web/chat/replay', 'sessionId=x', '', ''));
        await clock.tick(50);
        factory.sockets[0].answerLast({ code: 200, data: { events: [] } });
        const r = await p;
        assert.ok(r.ok != null && r.ok.code === 200);
        await clock.tick(600_000);
        assert.equal(factory.sockets.length, 1, '正常链路 10 分钟内不得重建');
        assert.equal(resumed, 0, '正常链路不得发 resumed');
        assert.equal(link.useLinkState().value, 'ready');
    });

    /* S6 复验/并发 connect 不得叠连接 */
    await scenario('S6 在途 connect 时 reviveLink / 并发 connect 只共享，不得叠连接', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive' });
        const c1 = link.connect('dev-1'); const c2 = link.connect('dev-1');
        c1.catch(() => {}); c2.catch(() => {});
        link.reviveLink();
        await clock.tick(1000);
        assert.equal(factory.sockets.length, 1, '并发复验不得叠出多条连接（实际 ' + factory.sockets.length + '）');
        assert.equal(link.useLinkState().value, 'ready');
    });

    /* S7 【RTC 健康门槛 · 2026-12】慢 P2P 必须自动降级到中继，探针恢复合格后立刻切回 P2P */
    await scenario('S7 RTC 健康门槛：未知先走中继→探针合格切 P2P→变慢自动降级→恢复后再切回（无需重开应用）', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const rtc = makeRtcFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive', rtc });
        await openLink(link, clock, 'dev-1');
        const sock = factory.sockets[0];
        const rs = await bringUpRtc(clock, sock, rtc, 0, false);
        // 0) 通道刚打开（还没测过）：不押注 P2P，请求先走中继
        const before0 = rs.sent.length;
        const p0 = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs.sent.length, before0, '通道刚打开（未知质量）时不得把请求投到 P2P');
        assert.ok(sock.answerPath('/web/chat/meta', { code: 200, data: { ok: 0 } }), '未知状态下请求必须经 WSS 中继发出');
        const r0 = await p0;
        assert.ok(r0.ok != null && r0.ok.code === 200, '中继路径必须拿到结果');
        // 1) 800ms 后自动探活；这次立刻回 pong → 合格 → 切 P2P
        await clock.tick(800);
        assert.equal(rs.sent[rs.sent.length - 1], '{"type":"ping"}', 'DataChannel 打开后必须自动探活');
        rtcPong(rs);
        await clock.tick(10);
        const before1 = rs.sent.length;
        const p1 = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs.sent.length, before1 + 1, '探针合格后新请求必须立刻切到 P2P');
        assert.ok(rtcAnswer(rs, { code: 200, data: { ok: 1 } }), 'P2P 上的请求必须能被应答');
        const r1 = await p1;
        assert.ok(r1.ok != null && r1.ok.code === 200, 'P2P 路径必须拿到结果');
        // 2) 这条路变慢：10s 周期的探针（下一次）不回 → 3.5s 超时 → 降级
        const pingCount = () => rs.sent.filter((x) => x === '{"type":"ping"}').length;
        const pingsBefore = pingCount();
        await clock.tick(10_000);
        assert.ok(pingCount() > pingsBefore, '健康通道上必须按 10s 周期持续探活');
        await clock.tick(4000); // 探针 3.5s 超时 → 降级
        const before2 = rs.sent.length;
        const p2 = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs.sent.length, before2, '降级后新请求不得再投到 P2P');
        assert.ok(sock.answerPath('/web/chat/meta', { code: 200, data: { ok: 2 } }), '降级后的请求必须经 WSS 中继发出');
        const r2 = await p2;
        assert.ok(r2.ok != null && r2.ok.code === 200, '中继路径必须拿到结果');
        // 3) 后台继续探活（4s 起跳）：这次立刻回 pong → 恢复 P2P
        const pingsNow = pingCount();
        let sawPing = false;
        for (let i = 0; i < 16 && !sawPing; i++) {
            await clock.tick(500);
            sawPing = pingCount() > pingsNow;
        }
        assert.ok(sawPing, '降级后必须继续后台探活（不能等下次重开应用才重试）');
        rtcPong(rs);
        await clock.tick(10);
        const before3 = rs.sent.length;
        const p3 = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs.sent.length, before3 + 1, '探针合格后新请求必须立刻切回 P2P');
        assert.ok(rtcAnswer(rs, { code: 200, data: { ok: 3 } }), '切回 P2P 后的请求必须能被应答');
        const r3 = await p3;
        assert.ok(r3.ok != null && r3.ok.code === 200, '切回 P2P 后请求必须正常往返');
        assert.equal(rtc.sessions.length, 1, '「只是慢」不得拆通道重协商');
        assert.equal(factory.sockets.length, 1, '不得重建 WSS 连接');
    });

    /* S8 【RTC 健康门槛 · 2026-12】通道彻底哑掉 → 后台静默重协商 → 成功即自动回到 P2P */
    await scenario('S8 通道判死：后台静默重协商（不重建 WSS），成功后自动切回 P2P', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const rtc = makeRtcFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive', rtc });
        let offline = 0;
        link.onDeviceOffline(() => { offline += 1; });
        await openLink(link, clock, 'dev-1');
        const sock = factory.sockets[0];
        const rs1 = await bringUpRtc(clock, sock, rtc, 0);
        const firstOffer = lastRtcSignal(sock, 'offer');
        // 通道哑掉：所有 ping 都不回（NAT 重绑 / 系统掐了 UDP 的真机形态）
        // 探针 3 次失败后拆通道 + 后台重协商（15s 起跳）→ 70s 内必须看到新协商
        await clock.tick(70_000);
        assert.equal(factory.sockets.length, 1, '重协商不得重建 WSS 连接');
        assert.equal(link.useLinkState().value, 'ready', '链路必须仍为 ready');
        assert.equal(offline, 0, '只是 P2P 通道坏掉，不得给用户弹离线');
        assert.ok(rtc.sessions.length >= 2, '通道判死后必须在后台重新协商（实际 ' + rtc.sessions.length + ' 次）');
        assert.equal(rs1.closed, true, '判死的通道必须被关掉');
        const rs2 = rtc.sessions[rtc.sessions.length - 1];
        rs2.onEvent(JSON.stringify({ kind: 'offer', payload: { sdp: 'v=0 offer 2' } }));
        await clock.tick(10);
        const offer2 = lastRtcSignal(sock, 'offer');
        assert.ok(offer2 != null && offer2.sessionId !== firstOffer.sessionId, '重协商必须用新的 sessionId 发 offer');
        sock.deliver({ type: 'rtc', sessionId: offer2.sessionId, peerId: offer2.peerId, kind: 'answer', payload: { sdp: 'v=0 answer 2' } });
        await clock.tick(10);
        rs2.onEvent(JSON.stringify({ kind: 'open' }));
        await clock.tick(10);
        // 新通道同样是「未知」状态：先走中继，800ms 后的探针合格才切 P2P
        await clock.tick(800);
        assert.equal(rs2.sent[rs2.sent.length - 1], '{"type":"ping"}', '重协商后的新通道必须同样自动探活');
        rtcPong(rs2);
        await clock.tick(10);
        const before = rs2.sent.length;
        const p = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs2.sent.length, before + 1, '重协商成功后请求必须自动切回 P2P');
        assert.ok(rtcAnswer(rs2, { code: 200, data: { ok: 3 } }), '新通道上的请求必须能被应答');
        const r = await p;
        assert.ok(r.ok != null && r.ok.code === 200, '切回 P2P 后请求必须正常往返');
    });

    /* S9 【RTC 健康门槛 · 2026-12】RTC 上的 36s 请求超时：只降级、不拆通道不重建连接 */
    await scenario('S9 RTC 请求 36s 超时：只降级到中继，不拆 RTC 通道、不重建 WSS', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const rtc = makeRtcFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive', rtc });
        await openLink(link, clock, 'dev-1');
        const sock = factory.sockets[0];
        const rs = await bringUpRtc(clock, sock, rtc, 0);
        const before = rs.sent.length;
        const p = settle(link.request('GET', '/web/chat/replay', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs.sent.length, before + 1, '健康通道上的请求必须走 P2P');
        await clock.tick(36_000);
        const r = await p;
        assert.ok(r.err != null, '36s 无回包必须 reject 交调用方');
        assert.equal(rtc.sessions.length, 1, '超时不得拆通道重协商（旧实现会 closeRtcSession 之后永不重试）');
        assert.equal(rs.closed, false, '超时只降级，不得关掉 RTC 通道');
        assert.equal(factory.sockets.length, 1, '不得重建 WSS 连接');
        // 降级后的重试必须走 WSS 中继
        const p2 = settle(link.request('GET', '/web/chat/replay', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.ok(sock.answerPath('/web/chat/replay', { code: 200, data: {} }), '降级后的重试必须经 WSS 中继发出');
        const r2 = await p2;
        assert.ok(r2.ok != null && r2.ok.code === 200, '中继路径必须拿到结果');
    });

    /* S10 【RTC 健康门槛 · 2026-12】pong 回来了但很慢（RTT 超门槛）→ 同样降级走中继 */
    await scenario('S10 RTC 探针「有回应但很慢」（RTT 400ms+）→ 降级走中继', async () => {
        const clock = makeClock();
        const factory = makeSocketFactory(clock);
        const rtc = makeRtcFactory(clock);
        const link = loadLink({ clock, factory, socketMode: 'alive', rtc });
        await openLink(link, clock, 'dev-1');
        const sock = factory.sockets[0];
        const rs = await bringUpRtc(clock, sock, rtc, 0, false);
        await clock.tick(800); // 首个探针发出
        assert.equal(rs.sent[rs.sent.length - 1], '{"type":"ping"}', 'DataChannel 打开后必须自动探活');
        // 600ms 后才回 pong：RTT 600ms > 绝对门槛 400ms（此时还没测到中继 RTT，基线取绝对下限）
        await clock.tick(600);
        rtcPong(rs);
        await clock.tick(10);
        const before = rs.sent.length;
        const p = settle(link.request('GET', '/web/chat/meta', 'sessionId=x', '', ''));
        await clock.tick(30);
        assert.equal(rs.sent.length, before, 'RTT 超门槛的 P2P 不得再承载请求');
        assert.ok(sock.answerPath('/web/chat/meta', { code: 200, data: { ok: 1 } }), '慢 P2P 下请求必须改走 WSS 中继');
        const r = await p;
        assert.ok(r.ok != null && r.ok.code === 200, '中继路径必须拿到结果');
        assert.equal(rtc.sessions.length, 1, '「慢」不得拆通道（继续后台探活等恢复）');
    });

    if (unhandled.length > 0) {
        console.error('UNHANDLED REJECTION x' + unhandled.length + ': ' + unhandled.join(' | '));
        results.push(['未处理的 rejection（超时/断链路径必须有人接）', false, unhandled[0]]);
    }
    const failed = results.filter(([, ok]) => !ok);
    console.log('\n' + (results.length - failed.length) + '/' + results.length + ' scenarios passed');
    if (failed.length) { finish(1); return; }
    console.log('ALL PASS — 链路活性模拟（真实 gwork-link 源码 + 虚拟时钟 + 可编程 socket）');
    finish(0);
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
