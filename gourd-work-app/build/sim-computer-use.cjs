'use strict';
/* ===== build/sim-computer-use.cjs =====
 * 电脑控制（Computer Use）移动端开关的【行为级模拟】。
 *
 * 与 sim-mobile-runtime.cjs 同方法论：不复制实现、不做源码字符串断言，而是把
 * hooks/useRunEnv.ts 的**真实源码**用 typescript transpile 成 CJS，注入可编程的假链路
 * （响应延迟 / 失败 / 超时 / 断链）与假设备表，整模块执行后驱动真实代码路径断言最终状态。
 *
 * ── 为什么要专门给这一个开关建仿真 ────────────────────────────────────────
 * 2026-12-17 code review 揪出的三类缺陷，全都不是「语法/类型」问题，而是**时序与状态归属**：
 *   ① 提交失败/超时后本端认知被钉死（computerKnown.set(sid, prev)），而 prev 是乐观值之前的
 *      本地态；内核可能早已受理（超时 = 帧已写进 socket）。此后 refreshComputerUse 因
 *      `has(sid)` 永久短路 → 手机永远显示「关」而内核是「开」（安全方向的谎报）。
 *   ② 回显被认知永久短路 → 桌面端在同一会话拨过开关后手机永不更新。
 *   ③ 提交无 onDone → 未受理时界面照样跳走（假交互），失败静默不可见（移动端已禁用 toast）。
 * 这三类都只能靠「注入时序」复现，type-check 与字符串断言都抓不到。
 *
 * 运行：node build/sim-computer-use.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');

const APP = path.join(__dirname, '..');
const HOOK_PATH = path.join(APP, 'hooks', 'useRunEnv.ts');

function compileCjs(absPath) {
    return ts.transpileModule(fs.readFileSync(absPath, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
        fileName: absPath,
    }).outputText;
}

/** 排空 microtask：链路 mock 无真实 IO，Promise 链全部走 microtask */
async function drain(n = 120) { for (let i = 0; i < n; i++) await Promise.resolve(); }

/* ---------------- 装载真实 useRunEnv.ts ----------------
 * vue 只给最小可用实现（ref/computed/watch）；链路层 / 设备表 / 工作区全部可编程。
 * 【请求登记】每条 request 返回一个可由场景决定何时 resolve/reject 的 promise，
 * 由此注入「回显在途 / 写入在途 / 旧响应晚到 / 断链」等真实时序。 */
function loadEnv({ requests, devices, signedIn = true }) {
    const watchers = [];
    const mod = { exports: {} };
    const cache = new Map();
    const signedInRef = { value: signedIn };
    const req = (spec) => {
        if (cache.has(spec)) return cache.get(spec);
        let m;
        if (spec === 'vue') {
            m = {
                ref: (v) => ({ value: v }),
                computed: (fn) => ({ get value() { return fn(); } }),
                watch: (src, cb) => { watchers.push({ src, cb }); },
            };
        } else if (spec.includes('locale/i18n')) {
            m = { i18n: { global: { t: (k) => k } } };
        } else if (spec.includes('utils/tools')) {
            m = { fieldString: (row, key) => { const v = row == null ? null : row[key]; return typeof v === 'string' ? v : (typeof v === 'number' || typeof v === 'boolean') ? String(v) : ''; } };
        } else if (spec.includes('gwork-auth')) {
            m = { gworkSignedIn: () => signedInRef };
        } else if (spec.includes('gwork-link')) {
            m = {
                ensureConnected: async () => { },
                kernelOk: (body) => String(body.code ?? '') === '200',
                request: (method, p, query, body, cwd, ct) => {
                    const entry = { method, path: p, query, body, cwd, contentType: ct };
                    entry.promise = new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
                    requests.push(entry);
                    return entry.promise;
                },
            };
        } else if (spec.includes('useDevices')) {
            m = { useDevices: () => devices };
        } else if (spec.includes('useWorkspaces')) {
            m = {
                useWorkspaces: () => ({ current: { value: '__chat__' }, setCurrent: () => { }, projects: { value: [] } }),
                workspaceLabel: (k) => k,
            };
        } else if (spec.includes('app-data')) {
            m = {
                DEFAULT_WORKSPACE: '__chat__',
                PERMISSIONS: [{ name: 'default', labelKey: 'a', descKey: 'b' }, { name: 'full', labelKey: 'c', descKey: 'd' }],
            };
        } else if (spec.includes('utils/request')) {
            m = {};
        } else {
            throw new Error('unexpected import in useRunEnv: ' + spec);
        }
        cache.set(spec, m);
        return m;
    };
    const fn = new Function('require', 'module', 'exports', 'console', compileCjs(HOOK_PATH));
    fn(req, mod, mod.exports, { log: () => { }, warn: () => { }, error: () => { } });
    const env = mod.exports.useRunEnv();
    return { api: mod.exports, env, watchers, signedInRef };
}

function makeDevices({ id = 'dev-1', online = true } = {}) {
    return {
        devices: { value: [] },
        activeDeviceId: { value: id },
        activeDevice: { value: null },
        deviceName: { value: id },
        deviceOnline: { value: online },
        loading: { value: false },
        loadError: { value: '' },
        linkState: { value: 'ready' },
        refreshDevices: async () => { },
        selectDevice: () => { },
    };
}

const echo = (on) => ({
    code: 200,
    data: { computerUse: on, list: [], selected: '', thinkingDepth: 'auto', contextLength: 256000, contextOptions: [], accessMode: 'default', mcpServers: null },
});

/* 【两条回显 GET 必须区分】bindSession 同时触发
 *   · refreshComputerUse  → query 只有 sessionId（无 root=）—— 开关专属回读
 *   · refreshModels       → query 带 root=（整张模型表）
 * 两者都会走 applyComputerEcho，但只有前者能验证「开关回读有没有真的发出去」。 */
const isEchoGet = (r, sid) => r.method === 'GET' && r.path === '/web/chat/models'
    && String(r.query || '').includes('sessionId=' + sid) && !String(r.query || '').includes('root=');
const isAnyGet = (r, sid) => r.method === 'GET' && r.path === '/web/chat/models' && String(r.query || '').includes('sessionId=' + sid);
const isSelectPost = (r) => r.method === 'POST' && r.path === '/web/chat/computer/select';
const echoGets = (requests, sid) => requests.filter((r) => isEchoGet(r, sid));
const posts = (requests) => requests.filter(isSelectPost);

/** 把某会话当前所有在途 GET 一次性按给定真值落地（两条回显路径一起收口，避免互相干扰断言） */
async function settleGets(requests, sid, on) {
    for (const r of requests.filter((x) => isAnyGet(x, sid))) r.resolve(echo(on));
    await drain();
}

const results = [];
async function scenario(name, fn) {
    try { await fn(); results.push([name, true]); console.log('PASS  ' + name); }
    catch (e) { results.push([name, false]); console.log('FAIL  ' + name + '\n      ' + (e && e.message)); }
}

(async () => {
    /* ---------- C1 提交成功 ---------- */
    await scenario('C1 开启成功：内核 200 → 界面开、认知开', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-a', '');
        await drain();
        assert.equal(echoGets(requests, 'work-a').length, 1, 'bindSession 必须发一次开关回显');
        await settleGets(requests, 'work-a', false);
        assert.equal(env.computerUse.value, false);

        assert.equal(env.setComputerUse(true), true, '必须受理');
        await drain(); // POST 在 ensureConnected 之后的 microtask 里发出
        const post = posts(requests)[0];
        assert.ok(post, '必须发出 computer/select POST');
        assert.ok(String(post.body).includes('sessionId=work-a') && String(post.body).includes('computerUse=true'),
            'form 必须带 sessionId + computerUse=true');
        post.resolve({ code: 200, data: true });
        await drain();
        assert.equal(env.computerUse.value, true, '成功后界面必须是开');
    });

    /* ---------- C2 P0-①：失败后认知作废 + 立刻强制回读真值 ---------- */
    await scenario('C2 P0① 提交超时（内核其实已受理）→ 必须回读真值，不得钉死在「关」', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-b', '');
        await drain();
        await settleGets(requests, 'work-b', false);

        const done = [];
        env.setComputerUse(true, (ok) => done.push(ok));
        await drain();
        // 内核已受理（写进 context.json + live 表），但响应在链路上丢了
        posts(requests)[0].reject(new Error('timeout'));
        await drain();

        assert.deepEqual(done, [false], '失败必须通知调用方一次');
        assert.equal(env.computerUse.value, false, '乐观值先回滚');
        assert.equal(echoGets(requests, 'work-b').length, 2,
            '失败后必须【强制新发】一条回读：在途那条发起于失败之前，复用它等于没回读');
        await settleGets(requests, 'work-b', true); // 内核真值：已开
        assert.equal(env.computerUse.value, true,
            '回读到的内核真值必须落地——否则用户以为关着、实际键鼠已交出去');
    });

    /* ---------- C3 P0-②：桌面端拨过开关，手机必须能回读到 ---------- */
    await scenario('C3 P0② 桌面端在同一会话开启后，手机回显必须更新（不得被认知永久短路）', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-c', '');
        await drain();
        await settleGets(requests, 'work-c', false);
        assert.equal(env.computerUse.value, false);

        // 桌面端拨开（手机无感知），手机再次打开弹层
        env.refreshComputerUse();
        await drain();
        assert.equal(echoGets(requests, 'work-c').length, 2, '已有认知也必须重新回读（认知可能已过期）');
        await settleGets(requests, 'work-c', true);
        assert.equal(env.computerUse.value, true, '桌面端拨过的状态必须同步到手机');
    });

    /* ---------- C4 写入在途时旧回显必须让位 ---------- */
    await scenario('C4 写入在途时回来的旧回显不得冲掉乐观值', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-d', '');
        await drain();
        const inflight = echoGets(requests, 'work-d')[0];
        assert.ok(inflight, '回显在途');
        env.setComputerUse(true, () => { }); // 回显还在飞，用户已点「开启」
        await drain();
        inflight.resolve(echo(false)); // 旧值：关
        await drain();
        assert.equal(env.computerUse.value, true, '在途写入期间旧回显必须让位');
        posts(requests)[0].resolve({ code: 200, data: true });
        await drain();
        assert.equal(env.computerUse.value, true);
    });

    /* ---------- C5 结算之前发起的旧 GET 不得盖掉已确认的新状态 ---------- */
    await scenario('C5 旧 GET 晚到（发起早于本次写入）不得盖掉已确认的新状态', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-e', '');
        await drain();
        const stale = echoGets(requests, 'work-e')[0]; // 发起于写入之前
        env.setComputerUse(true, () => { });
        await drain();
        posts(requests)[0].resolve({ code: 200, data: true });
        await drain();
        assert.equal(env.computerUse.value, true);
        stale.resolve(echo(false)); // 内核旧快照晚到
        await drain();
        assert.equal(env.computerUse.value, true, 'stamp 早于本次写入的旧响应必须整条丢弃');
    });

    /* ---------- C6 403/404 只读降级 ---------- */
    await scenario('C6 旧桌面壳 403 / Java 内核 404 → 只读降级，不伪造成功', async () => {
        for (const code of ['403', '404']) {
            const sid = 'work-f' + code;
            const requests = [];
            const { env } = loadEnv({ requests, devices: makeDevices() });
            env.bindSession(sid, '');
            await drain();
            await settleGets(requests, sid, false);

            const done = [];
            env.setComputerUse(true, (ok) => done.push(ok));
            await drain();
            posts(requests)[0].resolve({ code: code });
            await drain();
            assert.deepEqual(done, [false], code + ' 必须回调 false');
            assert.equal(env.computerSelectable.value, false, code + ' 必须降级为只读');
            assert.equal(env.computerUse.value, false, code + ' 不得伪造已开启');

            const before = posts(requests).length;
            assert.equal(env.setComputerUse(true), false, '只读态必须拒绝受理');
            await drain();
            assert.equal(posts(requests).length, before, '只读态不得再发 POST');
        }
    });

    /* ---------- C7 欢迎态不可开启 ---------- */
    await scenario('C7 欢迎态（无 sessionId）不可开启：不得发 POST、不得伪造', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        const done = [];
        assert.equal(env.setComputerUse(true, (ok) => done.push(ok)), false);
        await drain();
        assert.deepEqual(done, [false], '未受理也必须回调一次 onDone(false)，调用方只需处理一个出口');
        assert.equal(posts(requests).length, 0, '欢迎态绝不能向空 sessionId 发 POST');
        assert.equal(env.computerUse.value, false);
    });

    /* ---------- C8 新会话不继承上一会话的开启态 ---------- */
    await scenario('C8 新建会话不继承上一会话的开启态（默认回「关」）；切回已有会话按认知恢复', async () => {
        const requests = [];
        const { env, api } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-g', '');
        await drain();
        await settleGets(requests, 'work-g', false);
        env.setComputerUse(true, () => { });
        await drain();
        posts(requests)[0].resolve({ code: 200, data: true });
        await drain();
        assert.equal(env.computerUse.value, true);

        env.beginNewSession(true);
        await drain();
        assert.equal(env.computerUse.value, false, '回欢迎态必须归「关」');
        assert.equal(api.activeSessionId(), '');

        env.bindSession('work-g', ''); // 切回已有会话：per-session 认知必须保留，不闪
        await drain();
        assert.equal(env.computerUse.value, true, '切回已有会话必须按 per-session 认知瞬间恢复');
    });

    /* ---------- C9 换设备作废在途响应（跨设备串台） ---------- */
    await scenario('C9 换设备：上一台设备在途的回显不得写进当前设备', async () => {
        const requests = [];
        const devices = makeDevices({ id: 'dev-1' });
        const { env, watchers } = loadEnv({ requests, devices });
        env.bindSession('work-h', '');
        await drain();
        const staleGet = echoGets(requests, 'work-h')[0];
        assert.ok(staleGet, '回显在途');

        devices.activeDeviceId.value = 'dev-2';
        for (const w of watchers) w.cb('dev-2');
        await drain();
        assert.equal(env.computerUse.value, false, '换设备必须回「关」');
        assert.equal(env.computerSelectable.value, true, '换设备必须复位可选态');

        staleGet.resolve(echo(true)); // 上一台设备的状态晚到
        await drain();
        assert.equal(env.computerUse.value, false, '旧设备的回显必须整条丢弃（不得串台）');
    });

    /* ---------- C10 离线不可受理 ---------- */
    await scenario('C10 设备离线：不可受理、不发 POST、回调 false', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices({ online: false }) });
        env.bindSession('work-i', '');
        await drain();
        const done = [];
        assert.equal(env.setComputerUse(true, (ok) => done.push(ok)), false);
        await drain();
        assert.deepEqual(done, [false]);
        assert.equal(posts(requests).length, 0);
    });

    /* ---------- C11 值未变时幂等成功 ---------- */
    await scenario('C11 目标值与当前一致：直接成功，不发 POST', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-j', '');
        await drain();
        await settleGets(requests, 'work-j', true);
        const done = [];
        assert.equal(env.setComputerUse(true, (ok) => done.push(ok)), true);
        await drain();
        assert.deepEqual(done, [true]);
        assert.equal(posts(requests).length, 0, '值未变不得重复提交');
    });

    /* ---------- C12 快速连点：晚到的旧结果不得打回新选择 ---------- */
    await scenario('C12 快速连点开关：晚到的旧失败不得回滚用户的新选择', async () => {
        const requests = [];
        const { env } = loadEnv({ requests, devices: makeDevices() });
        env.bindSession('work-k', '');
        await drain();
        await settleGets(requests, 'work-k', false);

        env.setComputerUse(true, () => { });
        await drain();
        env.setComputerUse(false, () => { });
        await drain();
        assert.equal(posts(requests).length, 2, '两次点击各发一条 POST');

        posts(requests)[0].reject(new Error('late failure')); // 第一条（开启）失败晚到
        await drain();
        posts(requests)[1].resolve({ code: 200, data: false });
        await drain();
        assert.equal(env.computerUse.value, false, '最终态必须以最后一次选择为准');
    });

    const failed = results.filter(([, ok]) => !ok);
    console.log('\n' + (results.length - failed.length) + '/' + results.length + ' scenarios passed');
    if (failed.length) {
        console.log('FAILED: ' + failed.map(([n]) => n).join(' | '));
        process.exitCode = 1;
    } else {
        console.log('ALL PASS — 电脑控制行为级模拟（真实 useRunEnv.ts + 可编程链路）');
    }
})().catch((e) => { console.error(e); process.exit(1); });
