'use strict';
/* ===== build/sim-mobile-runtime.cjs =====
 * 移动端会话 hook 的【行为级模拟】：不是源码字符串断言，而是把
 * hooks/useConversations.ts 的【真实实现】用 typescript transpile 成 CJS，
 * 注入假的链路层（可编程延迟/失败/帧投递的 WS mock）与虚拟时钟后整模块执行，
 * 逐场景驱动真实代码路径并断言最终消息状态。
 *
 * 覆盖用户报障的三条主线（2026-11-24 加载极慢 / 运行中卡死 / 帧展示错乱）：
 *  S1 首屏速度：45 轮长会话 + 每页 300ms 延迟，历史必须「一页上屏」，
 *     更早轮延迟后台前插，且接流不被翻页阻塞。
 *  S2 新桌面接流：GET replay 即建订阅（桌面侧已修），live 帧驱动正文/done 收口。
 *  S3 旧桌面兜底：gate 订阅永不建（无 live 帧），15s 看门狗对账收口，不永久转圈。
 *  S4 看门狗收口失败续命（本轮 review 修复）：对账发现已结束但补帧页失败 →
 *     必须退避重试/重新武装，最终收口。
 *  S5 补帧分页 + live 缓冲：After 分页拉全、期间 live 帧不乱序不丢段。
 *  S6 竞态：双击打开单飞；设备切换作废迟到翻页页/看门狗/补帧。
 *  S7 影子前插附件走真实会话 id（本轮 review 修复）：meta 请求不得打向 id#earlier。
 *  S8 已闭环问答卡对重放帧幂等（不翻回待答态）。
 *  S33 慢/失败探针与接流竞态：首屏不等探针，catch-up 期间挂起卡安全补建，迟到结果不回写。
 *
 * 运行：node build/sim-mobile-runtime.cjs
 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const Module = require('node:module');
const ts = require('typescript');

const APP = path.join(__dirname, '..');
const HOOK_PATH = path.join(APP, 'hooks', 'useConversations.ts');

/* ---------------- 虚拟时钟 ----------------
 * 全部 setTimeout/clearTimeout 走虚拟队列：场景用 tick(ms) 精确推进，
 * 15s 看门狗 / 3s 翻页延迟 / 120ms 合帧 / 退避重试全部确定性触发。 */
function makeClock() {
    let now = 1_700_000_000_000;
    let seq = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout(fn, ms) { const id = ++seq; timers.set(id, { at: now + Math.max(0, ms | 0), fn, order: id }); return id; },
        clearTimeout(id) { timers.delete(id); },
        pending: () => timers.size,
        /** 请求延迟等纯等待：到期只 resolve，不执行任何业务逻辑（由外层 tick 驱动） */
        sleep(ms) { return new Promise((resolve) => { const id = ++seq; timers.set(id, { at: now + ms, fn: resolve, order: id, sleep: true }); }); },
        /** 推进虚拟时间（混合调度）：
         *  - 业务定时器（setTimeout）按 (at, 注册序) 到期即触发——同刻多个业务
         *    定时器背靠背执行，模拟真实事件循环的定时器相位；
         *  - 请求延迟（sleep）到期只 resolve，随后【立即让出宏任务 + 排空
         *    microtask】，让请求协程先消费响应再推进下一个定时器——模拟真实
         *    网络 IO 回调先于下一轮 timer phase。两者混排会制造「响应未回、
         *    3s 翻页先跑」的假时序（epoch 守卫会正确丢弃首屏页，测试假失败）。 */
        async tick(ms) {
            const target = now + ms;
            // 【必须让出真实宏任务】sleep 的 resolve 只是 microtask：请求协程的
            // 后半段（消费响应/发下一页请求）要等真实宏任务边界才被调度。不让出
            // setImmediate，整个虚拟时间会在同一宏任务里跑完，请求链全被饿死。
            await new Promise((r) => setImmediate(r));
            for (;;) {
                let next = null;
                for (const [id, t] of timers) {
                    if (t.at > target) continue;
                    if (next == null || t.at < next[1].at || (t.at === next[1].at && t.order < next[1].order)) next = [id, t];
                }
                if (next == null) break;
                const [id, t] = next;
                timers.delete(id);
                now = Math.max(now, t.at);
                t.fn();
                // sleep（IO 回调）到期：让请求协程完整跑完这一段（可能连发多页
                // 零延迟请求）再推进下一个定时器——否则业务定时器会插进响应
                // 消费链中间，制造真实世界不存在的乱序。
                const turns = t.sleep === true ? 8 : 1;
                for (let k = 0; k < turns; k++) {
                    await new Promise((r) => setImmediate(r));
                    await drainMicrotasks();
                }
            }
            now = target;
            for (let k = 0; k < 8; k++) {
                await new Promise((r) => setImmediate(r));
                await drainMicrotasks();
            }
        },
    };
}
/** 把 Promise 链全部排空（mock 链路不含真实 IO，microtask 即全部工作） */
async function drainMicrotasks() { for (let i = 0; i < 60; i++) await Promise.resolve(); }

/* ---------------- 模块装载：真实 hook 源码 + 假依赖 ---------------- */
function compileCjs(absPath) {
    const src = fs.readFileSync(absPath, 'utf8');
    const out = ts.transpileModule(src, {
        compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true,
        },
        fileName: absPath,
    });
    return out.outputText;
}

let fgMod = null;
function loadHook(env) {
    const code = compileCjs(HOOK_PATH);
    const mod = { exports: {} };
    const cache = new Map();
    // SIM_DEBUG=1：给所有 catch (_) {} 注入日志（仅测试装载副本，不改源码），
    // 定位「请求全部成功但渲染段为空」这类被吞异常。
    let loadCode = code;
    if (process.env.SIM_DEBUG === '1') {
        loadCode = loadCode.replace(/catch\s*\((_|_e|err)\)\s*\{/g, (m, v) => 'catch (' + v + ') { console.error("SWALLOWED", ' + v + ' && ' + v + '.stack || ' + v + ');');
        // prependRoundsPage 早退点插桩
        loadCode = loadCode
            .replace('function prependRoundsPage(id, frames, epoch) {', 'function prependRoundsPage(id, frames, epoch) { console.error("PREPEND enter", id, frames.length, epoch, earlierEpoch);')
            .replace(/if \(segment\.length === 0\) return;/g, 'if (segment.length === 0) { console.error("PREPEND empty segment", id); return; }')
            .replace('if (current == null || epoch !== earlierEpoch) return;', 'if (current == null || epoch !== earlierEpoch) { console.error("PREPEND stale", id, epoch, earlierEpoch, current == null); return; }')
            .replace('const realId: string = realSessionIdOf(id)', 'console.error("FILL enter id=" + id + " msgText=" + JSON.stringify(msg.text) + " inShadow=" + (conv.messages.indexOf(msg) >= 0)); const realId: string = realSessionIdOf(id)')
            .replace('current.messages = segment.concat(current.messages);', 'console.error("PREPEND concat", id, segment.length, current.messages.length, current === conversations.value.find((c) => c.id === id)); current.messages = segment.concat(current.messages); console.error("PREPEND after", conversations.value.find((c) => c.id === id).messages.length);');
    }
    const req = (spec) => {
        if (cache.has(spec)) return cache.get(spec);
        let m;
        if (spec === 'vue') {
            m = {
                ref: (v) => ({ value: v }),
                computed: (fn) => ({ get value() { return fn(); } }),
                // 最小 ref watch 驱动：pre 排到微任务，sync 在赋值拍触发。
                // 关键是 getter 必须读最新 current，不能把注册时的旧字符串冻结在闭包里。
                watch: (source, cb, opts) => {
                    if (source == null || typeof source !== 'object' || !('value' in source)) return;
                    let current = source.value;
                    Object.defineProperty(source, 'value', {
                        configurable: true,
                        get: () => current,
                        set: (next) => {
                            const previous = current;
                            current = next;
                            if (previous === next) return;
                            const fire = () => cb(current, previous);
                            if (opts && opts.flush === 'sync') fire();
                            else queueMicrotask(fire);
                        },
                    });
                },
            };
        } else if (spec.includes('locale/i18n')) {
            m = { i18n: { global: { t: (k, vals) => vals ? k + '|' + JSON.stringify(vals) : k } } };
        } else if (spec.includes('utils/tools')) {
            m = {
                fieldString: (row, key) => { const v = row == null ? null : row[key]; return typeof v === 'string' ? v : ''; },
                formatElapsed: () => '1s',
                formatBatchElapsed: () => '1s',
                formatMsgTime: () => '12:00',
                formatRelativeTime: () => 'now',
            };
        } else if (spec.includes('tool-presentation')) {
            m = { bareToolName: (n) => n || '', resolveToolLabel: (n, title) => title || n || 'tool' };
        } else if (spec.includes('gwork-auth')) {
            m = { gworkSignedIn: () => ({ value: true }) };
        } else if (spec.includes('app-foreground')) {
            // 【真实模块直装】app-foreground.ts 零依赖，直接 transpile 执行：
            // 「后台→前台」跃迁才通知订阅者的语义必须与真机逐字一致，不做 mock。
            if (fgMod == null) {
                const fgCode = compileCjs(path.join(APP, 'utils', 'app-foreground.ts'));
                const fg = { exports: {} };
                new Function('module', 'exports', fgCode)(fg, fg.exports);
                fgMod = fg.exports;
            }
            m = fgMod;
        } else if (spec.includes('gwork-link')) {
            m = env.link;
        } else if (spec.includes('task-notify')) {
            // 任务收尾提醒在 sim 里是空操作：系统通知是原生能力，不在仿真范围；
            // 但 installTaskNotify 必须存在（useConversations 顶层调用它），且订阅到的帧
            // 落到 env.taskFinished 供 S31 断言「链路层确实把收尾帧分发出来了」。
            m = {
                installTaskNotify: (readActiveId) => {
                    if (env.link && typeof env.link.onTaskFinished === 'function') {
                        env.link.onTaskFinished((frame) => {
                            // 与真实 task-notify.ts 同一判定：前台 + 正在看这个会话 → 不通知
                            const key = frame.sessionId + '\u0001' + frame.runId + '\u0001' + frame.status;
                            const dup = env.taskFinishedKeys.has(key);
                            env.taskFinishedKeys.add(key);
                            const viewingThis = frame.sessionId.length > 0 && frame.sessionId === readActiveId();
                            const notify = !dup && !(viewingThis && env.appForeground);
                            env.taskFinished.push({ frame, activeId: readActiveId(), foreground: env.appForeground, notify });
                        });
                    }
                },
                setAppForeground: (fg) => { env.appForeground = fg; },
            };
        } else if (spec.includes('useDevices')) {
            m = { useDevices: () => env.devices };
        } else if (spec.includes('useRunEnv')) {
            m = {
                useRunEnv: () => ({
                    bindSession: () => {},
                    currentConfig: () => ({}),
                    selectedSkills: { value: [] },
                    skills: { value: [] },
                    attachTag: { value: '' },
                    permission: { value: 'default' },
                }),
                inheritSelectionToSession: () => Promise.resolve(),
                skillPrefix: () => '',
                // sendMessage 走 modelValueForSession(id)（会话级值），sim 里恒回空串即可
                modelValueForSession: () => '',
            };
        } else if (spec.includes('useWorkspaces')) {
            if (env.workspaces == null) {
                const { ref } = require('vue');
                env.workspaces = { projects: ref([]) };
                env.workspaceWrites = [];
                env.setProjectRoots = (_roots, named, presetOnly) => {
                    env.workspaceWrites.push({ named: named.map((w) => ({ ...w })), presetOnly: presetOnly === true });
                    // presetOnly 只是刷新展示名：清空场景不能把本地兜底 root 一并抹掉。
                    const merged = named.slice();
                    env.workspaces.projects.value = merged;
                };
                env.clearWorkspaces = () => { env.workspaces.projects.value = []; };
            }
            m = {
                useWorkspaces: () => env.workspaces,
                setProjectRoots: env.setProjectRoots,
                clearWorkspaces: env.clearWorkspaces,
            };
        } else if (spec.includes('app-data')) {
            m = { DEFAULT_WORKSPACE: '__chat__' };
        } else {
            throw new Error('unexpected import in hook: ' + spec);
        }
        cache.set(spec, m);
        return m;
    };
    // 注入的 console 包一层：捕获被测代码吞掉的异常路径（catch 分支里的 warn）
    const wrappedConsole = {
        log: (...a) => console.log('[hook]', ...a),
        warn: (...a) => console.log('[hook WARN]', ...a),
        error: (...a) => console.log('[hook ERROR]', ...a),
    };
    // 【真机同构装载 · S16】vapor 编译产物不定义 __DEV__：裸引用即抛 ReferenceError。
    // devUndefined=true 时不把 __DEV__ 放进函数参数（作用域内未声明），
    // 与真机逐字一致；默认场景仍注入 false（历史行为不变）。
    if (env.devUndefined === true) {
        const fnU = new Function('require', 'module', 'exports', 'uni', 'setTimeout', 'clearTimeout', 'Date', 'console', loadCode);
        const RealDateU = Date;
        const FakeDateU = class extends RealDateU {
            constructor(...args) { super(...(args.length ? args : [env.clock.now()])); }
            static now() { return env.clock.now(); }
        };
        fnU(req, mod, mod.exports, env.uni, env.clock.setTimeout.bind(env.clock), env.clock.clearTimeout.bind(env.clock), FakeDateU, wrappedConsole);
        return mod.exports;
    }
    const fn = new Function('require', 'module', 'exports', '__DEV__', 'uni', 'setTimeout', 'clearTimeout', 'Date', 'console', loadCode);
    const RealDate = Date;
    const FakeDate = class extends RealDate {
        constructor(...args) { super(...(args.length ? args : [env.clock.now()])); }
        static now() { return env.clock.now(); }
    };
    fn(req, mod, mod.exports, false, env.uni, env.clock.setTimeout.bind(env.clock), env.clock.clearTimeout.bind(env.clock), FakeDate, wrappedConsole);
    return mod.exports;
}

/* ---------------- 可编程链路 mock ----------------
 * 一台「设备」= 一份帧流（events 按 eventSeq 升序）+ running 态。
 * replay 三种形态与内核契约一致：
 *  - rounds=N [&beforeSeq=X]：合帧投影（本模拟事件已是合帧粒度），
 *    latestSeq=全文件最大 seq，firstSeq=本页最早 seq，hasMore=还有更早轮；
 *  - afterSeq=X&limit=L：逐帧 After 分页，latestSeq=本页末帧 seq；
 * 响应延迟/失败可编排（弱网/旧桌面）。 */
function makeDevice(clock, opts) {
    const dev = {
        events: [],            // {eventSeq, type, ...}
        running: false,
        runId: 'run-1',
        gateEnabled: opts.gateEnabled !== false, // false = 旧桌面：GET 不建订阅，live 帧不达
        // 【真实内核 Rounds 契约】load_replay_window_at（session/mod.rs）：
        // starts（user 帧）为空时直接返回空窗口——handler 回 empty_envelope(events:[])。
        // 旧 mock 在 starts.length===0 时回全量帧，比真内核宽容，恰好掩盖了
        // 「无 user 帧会话（纯图/续跑/截断流）首屏空 → 快照降级 → 过程卡全丢」的真 bug。
        kernelStrictRounds: opts.kernelStrictRounds === true,
        latency: opts.latency || 0,              // 每次请求的虚拟延迟 ms
        requestLatency: opts.requestLatency || null, // (path, query, nth) => 独立请求延迟 ms
        failReplay: opts.failReplay || null,     // (query, nth) => boolean 编排失败
        failRequest: opts.failRequest || null,   // (path, query, nth) => boolean 编排失败
        pathRequestCounts: new Map(),
        pendingQuestions: new Map(),
        requests: [],                            // 审计：{method, path, query, at}
        subscribers: new Set(),                  // gate 订阅（sessionId）
        metaRequests: [],
        replayCalls: 0,
    };
    dev.append = (frame) => { dev.events.push(frame); };
    dev.emit = (frame, hooks) => {
        dev.append(frame);
        if (dev.gateEnabled && dev.subscribers.has(frame.sessionId || opts.sessionId)) {
            hooks.deliverFrame(opts.sessionId, frame);
        }
    };
    dev.request = async (method, apiPath, query, body, root) => {
        const requestInfo = { method, path: apiPath, query: query || '', body: body || '', at: clock.now() };
        dev.requests.push(requestInfo);
        // 【延迟必须是独立虚拟定时器】不能在请求协程里调 clock.tick：tick 会顺带
        // 执行其它到期业务定时器（3s 翻页/15s 看门狗），造成「响应未回、翻页先跑、
        // epoch 先自增」的假时序，被测代码的防串页守卫会（正确地）丢弃首屏页。
        // 真实世界里请求延迟与定时器互不驱动——这里用一次性 timer + Promise 挂起。
        const delay = dev.requestLatency ? dev.requestLatency(apiPath, query || '', dev.requests.length) : dev.latency;
        requestInfo.delay = delay;
        if (delay > 0) await clock.sleep(delay); else await drainMicrotasks();
        const q = new URLSearchParams(query || '');
        const sid = q.get('sessionId') || '';
        const requestN = (dev.pathRequestCounts.get(apiPath) || 0) + 1;
        dev.pathRequestCounts.set(apiPath, requestN);
        if (dev.failRequest && dev.failRequest(apiPath, query || '', requestN)) {
            return { code: 504, description: 'simulated request timeout' };
        }
        if (apiPath === '/web/chat/replay') {
            dev.replayCalls += 1;
            if (dev.failReplay && dev.failReplay(query || '', dev.replayCalls)) {
                return { code: 502, description: 'simulated failure' };
            }
            // GET replay 即 ensure gate 订阅（新桌面 device_link.rs 行为；旧桌面 gateEnabled=false 不建）
            if (dev.gateEnabled && sid) dev.subscribers.add(sid);
            const all = dev.events.filter((e) => !e.sessionId || e.sessionId === sid);
            const latestSeq = all.length ? all[all.length - 1].eventSeq : 0;
            if (q.has('afterSeq')) {
                const after = Number(q.get('afterSeq'));
                const limit = Number(q.get('limit') || '500');
                const rest = all.filter((e) => e.eventSeq > after);
                let page = rest.slice(0, limit);
                // 字节预算（真内核 After 语义）：保头丢尾，hasMore 由
                // total_after > 返回数 自洽，客户端分页循环从页尾续拉。
                const budget = q.has('maxBytes') ? Number(q.get('maxBytes')) : Infinity;
                let used = 0;
                const kept = [];
                for (const e of page) {
                    const need = used + JSON.stringify(e).length + 1;
                    if (need > budget && kept.length > 0) break;
                    used = need;
                    kept.push(e);
                }
                page = kept;
                return {
                    code: 200,
                    data: {
                        events: page, runId: dev.runId, running: dev.running,
                        hasMore: rest.length > page.length,
                        latestSeq: page.length ? page[page.length - 1].eventSeq : after,
                    },
                };
            }
            // rounds 模式：以 user 帧切轮，取最新 N 轮（或 beforeSeq 之前的 N 轮）
            const rounds = Number(q.get('rounds') || '10');
            const before = q.has('beforeSeq') ? Number(q.get('beforeSeq')) : Infinity;
            const pool = all.filter((e) => e.eventSeq < before);
            const starts = [];
            pool.forEach((e, i) => { if (e.type === 'user' || e.type === 'user_input') starts.push(i); });
            let from = 0;
            let hasMore = false;
            if (starts.length === 0) {
                if (dev.kernelStrictRounds) {
                    // 旧内核：无 user 帧 → empty_envelope(events:[], latestSeq 仍为全文件最大)
                    return { code: 200, data: { events: [], runId: dev.runId, running: dev.running, hasMore: false, latestSeq, firstSeq: 0 } };
                }
                // 新内核（本次修复）：回落全窗投影，total_rounds=1
                from = 0; hasMore = false;
            } else if (starts.length > rounds) {
                from = starts[starts.length - rounds];
                hasMore = true;
            }
            const page = pool.slice(from);
            // 字节预算（真内核 Rounds 语义）：保尾丢头，被丢的轮计入 hasMore，
            // firstSeq 取保留段首帧——客户端用 beforeSeq=firstSeq 把头部翻回。
            const budget = q.has('maxBytes') ? Number(q.get('maxBytes')) : Infinity;
            let used = 0;
            let cut = page.length;
            for (let i = page.length - 1; i >= 0; i--) {
                const need = used + JSON.stringify(page[i]).length + 1;
                if (need > budget && cut < page.length) break;
                used = need;
                cut = i;
            }
            const kept = page.slice(cut);
            const truncated = cut > 0;
            if (truncated) {
                // 被丢头部里的 user 帧 = 可翻的更早轮
                const droppedUsers = page.slice(0, cut).filter((e) => e.type === 'user' || e.type === 'user_input').length;
                hasMore = hasMore || droppedUsers > 0;
            }
            return {
                code: 200,
                data: {
                    events: kept, runId: dev.runId, running: dev.running, hasMore,
                    truncated,
                    latestSeq,
                    firstSeq: kept.length ? kept[0].eventSeq : 0,
                },
            };
        }
        if (apiPath === '/web/chat/messages') {
            const rows = [];
            dev.events.filter((e) => !e.sessionId || e.sessionId === sid).forEach((e) => {
                if (e.type === 'user') rows.push({ role: 'USER', content: e.text || '' });
                if (e.type === 'text') rows.push({ role: 'ASSISTANT', content: e.text || '' });
            });
            return { code: 200, data: rows };
        }
        if (apiPath === '/web/chat/pendingQuestion') {
            return { code: 200, data: (dev.pendingQuestions && dev.pendingQuestions.get(sid)) ?? dev.pendingQuestion ?? null };
        }
        if (apiPath === '/web/chat/attachment/meta') {
            dev.metaRequests.push({ sessionId: sid, query: query || '' });
            const items = (q.getAll('paths') || []).map((p) => ({ path: p, dataUrl: 'data:image/png;base64,AAAA' }));
            return { code: 200, data: { items } };
        }
        if (apiPath === '/web/chat/sessions') {
            // 与真实 App 一致：会话列表包含本会话（boot refresh 重建列表对象，
            // 返回前 rt.conv 会重绑定到 api.conversations.value 里的权威对象）
            // 动态读 dev.sessionRows：S25 在运行中「电脑新建任务」= 测试往这里追加一行，
            // 再触发列表变更提示，断言手机列表重拉后出现新会话。
            const all = dev.sessionRows || opts.sessionRows || [{ sessionId: opts.sessionId, label: 'sim', time: clock.now() }];
            // 【分页契约】真内核 list_sessions_paged：按 (time desc, id asc) 排序，
            // limit/offset 是 opt-in——不传就返回全量且【不带 total/hasMore】（桌面端口径）。
            // 老内核（dev.legacySessions）忽略 limit/offset 回全量且不带分页字段，
            // 用来锁「客户端不得把满页当成『还有』而空转」。
            const root = q.get('root') || '';
            const rows = all.filter((r) => (r.projectRoot || '') === root)
                .slice()
                .sort((a, b) => (Number(b.time || 0) - Number(a.time || 0)) || String(a.sessionId).localeCompare(String(b.sessionId)));
            if (dev.legacySessions === true || !q.has('limit')) return { code: 200, data: rows };
            const limit = Number(q.get('limit') || '20');
            const offset = Number(q.get('offset') || '0');
            const page = rows.slice(offset, offset + limit);
            return { code: 200, data: page, total: rows.length, hasMore: offset + limit < rows.length };
        }
        if (apiPath === '/web/chat/projects') return { code: 200, data: [] };
        if (apiPath === '/web/chat/input') {
            const payload = JSON.parse(body || '{}');
            if (dev.running) return { code: 200, data: 'busy' };
            dev.running = true;
            if (dev.gateEnabled) dev.subscribers.add(payload.sessionId || sid);
            return { code: 200, data: { sessionId: payload.sessionId || sid } };
        }
        if (apiPath === '/web/chat/interrupt') { dev.running = false; return { code: 200, data: { status: 'interrupted' } }; }
        // S30c：后台任务终止桩。默认 killed；dev.killStatus 可注入 'not_found' / 'failed'（非 200）
        if (apiPath === '/web/chat/bg/kill') {
            if (dev.killStatus === 'failed') return { code: 500, description: 'simulated kill failure' };
            return { code: 200, data: { status: dev.killStatus || 'killed' } };
        }
        return { code: 200, data: null };
    };
    return dev;
}

/** 组装一套「App 运行时」：hook 模块 + 设备 + 帧投递。每个场景独立实例（模块级状态隔离）。 */
function makeRuntime(opts) {
    const clock = makeClock();
    const frameHandlers = new Map();
    let resumedHandler = null;
    let listChangedHandler = null;
    const dev = makeDevice(clock, opts);
    const uniStore = new Map();
    const env = {
        clock,
        // S16：真机形态装载（__DEV__ 未定义），见 loadHook 注释
        devUndefined: opts.devUndefined === true,
        devices: {
            activeDeviceId: { value: opts.deviceId || 'dev-1' },
            deviceOnline: { value: true },
        },
        uni: {
            showToast: () => {},
            getStorageSync: (k) => uniStore.get(k) || '',
            setStorageSync: (k, v) => uniStore.set(k, v),
            removeStorageSync: (k) => uniStore.delete(k),
        },
        link: {
            // 【不能在 mock 里 tick 虚拟时钟】tick 会执行到期业务定时器（如 3s 翻页），
            // 造成「请求还没回来翻页先跑」的假时序。请求延迟只在 dev.request 内 tick。
            ensureConnected: async () => { await drainMicrotasks(); },
            request: (method, apiPath, query, body, root) => dev.request(method, apiPath, query, body, root),
            kernelOk: (body) => body != null && body.code === 200,
            onFrame: (sid, fn) => frameHandlers.set(sid, fn),
            offFrame: (sid) => frameHandlers.delete(sid),
            onDeviceOffline: () => {},
            onLinkResumed: (fn) => { resumedHandler = fn; },
            // §3.5 列表变更提示订阅（内核 → 桌面 device_link「*」通道 → 手机）
            onSessionListChanged: (fn) => { listChangedHandler = fn; },
            // §3.5 任务收尾通知订阅（同一「*」通道；真实实现在 gwork-link.ts handleEnvelope 里
            // 先于 sessionId 守卫分发，sim 的 link 是 mock，这里直接给 task-notify 桩用）
            reviveLink: () => { env.reviveCalls = (env.reviveCalls || 0) + 1; },
            onTaskFinished: (fn) => { taskFinishedHandler = fn; },
            offTaskFinished: () => { taskFinishedHandler = null; },
        },
        // task-notify 桩的观测点：收到的收尾帧 + 去重键集合
        taskFinished: [],
        taskFinishedKeys: new Set(),
        appForeground: true,
    };
    let taskFinishedHandler = null;
    const hooks = {
        deliverFrame(sid, frame) {
            const fn = frameHandlers.get(sid);
            if (fn != null) fn(sid, frame);
        },
        resume() { if (resumedHandler != null) resumedHandler(); },
        /** 模拟 App 退后台 / 回前台（走真实 app-foreground 模块的跃迁语义） */
        background() { fgMod.setAppForeground(false); },
        foreground() { fgMod.setAppForeground(true); },
        /** 模拟内核经 device_link 透传的列表变更提示帧 */
        listChanged(reason) { if (listChangedHandler != null) listChangedHandler(reason || 'created'); },
        /** 模拟内核经 device_link 透传的任务收尾通知帧（S31） */
        taskFinished(frame) { if (taskFinishedHandler != null) taskFinishedHandler(frame); },
    };
    const mod = loadHook(env);
    const api = mod.useConversations();
    // 【冷启动 refresh】ensureWatchers 在「已登录+有设备+列表空」时会
    // fire-and-forget 一次 refreshConversations（真实 App 行为）：sessions mock
    // 返回本会话行，refresh 用 convFromSessionRow 重建列表对象。
    // 【绝不能缓存 conv 对象引用】refresh 每次都会重建 Conversation 对象（复用
    // messages 数组）——缓存旧对象会读到脱离列表的孤儿。rt.conv 用 getter 每次
    // 从权威列表解析（与 UI 层 conversationOf 同口径）。
    return (async () => {
        const wantLatency = dev.latency;
        dev.latency = 0;
        // 冷启动那次 fire-and-forget 的 refresh 必须先收尾：它把 listLoading 置真，
        // 在途期间 refreshConversations 会直接 return、loadWorkspaceSessions 会被拦成待办。
        // 场景要自己控制「谁在途」，就不能留一个不可控的在途请求在背景里。
        for (let i = 0; i < 40 && api.listLoading.value; i++) await drainMicrotasks();
        dev.latency = wantLatency;
        if (!api.conversations.value.some((c) => c.id === opts.sessionId)) {
            api.conversations.value = [{
                id: opts.sessionId, title: 'sim', workspace: '__chat__', pinned: false,
                updatedAt: clock.now(), messages: [],
            }];
        }
        const rt = {
            api, dev, clock, hooks, frameHandlers, env, mod,
            get conv() {
                const c = api.conversations.value.find((x) => x.id === opts.sessionId);
                if (c == null) throw new Error('conversation vanished from list: ' + opts.sessionId);
                return c;
            },
        };
        return rt;
    })();
}

async function dumpDiag() {
    if (process.env.SIM_DUMP === 'S2') {
        const sid = 'work-d2';
        const rt = await makeRuntime({ sessionId: sid });
        let seq = seedRounds(rt.dev, sid, 12);
        rt.dev.running = true;
        rt.dev.runId = 'run-13';
        const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-13', ...(extra || {}) });
        rt.dev.append(f('user', { text: 'Q13' }));
        rt.dev.append(f('reason', { text: 'thinking hard' }));
        rt.api.setActive(sid);
        await rt.clock.tick(50);
        rt.dev.emit(f('action_start', { actionId: 'a13', toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
        rt.dev.emit(f('action_end', { actionId: 'a13', toolName: 'bash', text: 'ok', durationMs: 50 }), rt.hooks);
        rt.dev.emit(f('text', { text: 'final answer 13' }), rt.hooks);
        await rt.clock.tick(200);
        rt.dev.running = false;
        rt.dev.emit(f('done', {}), rt.hooks);
        await drainMicrotasks();
        console.log('DUMP S2 status:', lastAi(rt.conv).status);
        await rt.clock.tick(1000);
        await rt.clock.tick(60_000);
        rt.dev.requests.forEach((r) => console.log('  ' + (r.at - 1_700_000_000_000) + 'ms ' + r.path + '?' + r.query));
        return;
    }
    if (process.env.SIM_DUMP === 'S5') {
        const sid = 'work-d5';
        const rt = await makeRuntime({ sessionId: sid, latency: 100 });
        let seq = seedRounds(rt.dev, sid, 2);
        rt.dev.running = true;
        const mk = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-3', ...(extra || {}) });
        rt.dev.append(mk('user', { text: 'Q3' }));
        rt.api.setActive(sid);
        await rt.clock.tick(500);
        for (let i = 0; i < 1200; i++) rt.dev.append(mk('text', { text: 'x' + i + ' ' }));
        rt.hooks.resume();
        await rt.clock.tick(50); // 补帧第一页在途
        const late1 = mk('text', { text: 'tail-B ' }); rt.dev.append(late1);
        const late2 = mk('text', { text: 'tail-C' }); rt.dev.append(late2);
        rt.dev.running = false;
        const doneFr = mk('done', {}); rt.dev.append(doneFr);
        rt.hooks.deliverFrame(sid, late2);
        rt.hooks.deliverFrame(sid, late1);
        rt.hooks.deliverFrame(sid, doneFr);
        await rt.clock.tick(2000);
        const tail = lastAi(rt.conv);
        const text = aiTextOf(tail);
        console.log('DUMP S5 status:', tail.status, 'len:', text.length);
        console.log('DUMP S5 tail-200:', JSON.stringify(text.slice(-200)));
        console.log('DUMP S5 hasB:', text.includes('tail-B'), 'hasC:', text.includes('tail-C'), 'order:', text.indexOf('tail-B'), text.indexOf('tail-C'));
        rt.dev.requests.forEach((r) => console.log('  ' + (r.at - 1_700_000_000_000) + 'ms ' + r.path + '?' + r.query));
        return;
    }
    const sid = 'work-dump';
    const rt = await makeRuntime({ sessionId: sid, latency: 300 });
    seedRounds(rt.dev, sid, 45);
    rt.api.setActive(sid);
    await rt.clock.tick(1500);
    console.log('DUMP first-screen msgs:', rt.conv.messages.length, 'users:', userTexts(rt.conv).join(','));
    await rt.clock.tick(3000 + 300 * 6);
    console.log('DUMP after 6.3s users:', userTexts(rt.conv).slice(0, 6).join(','), 'total', rt.conv.messages.length);
    console.log('DUMP requests:');
    rt.dev.requests.forEach((r) => console.log('  ' + (r.at - 1_700_000_000_000) + 'ms ' + r.path + '?' + r.query));
    console.log('DUMP pending timers:', rt.clock.pending());
    await rt.clock.tick(10_000);
    console.log('DUMP after +10s users:', userTexts(rt.conv).slice(0, 6).join(','), 'total', rt.conv.messages.length);
    rt.dev.requests.slice(-8).forEach((r) => console.log('  ' + (r.at - 1_700_000_000_000) + 'ms ' + r.path + '?' + r.query));
}

/* ---------------- 造帧工具 ---------------- */
function roundFrames(startSeq, roundIdx, opts) {
    // 一轮 = user + reason + action_start/action_end + text×2 + done
    const sid = opts.sessionId;
    let s = startSeq;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-' + roundIdx, ...(extra || {}) });
    const frames = [
        f('user', { text: 'Q' + roundIdx }),
        f('reason', { text: 'thinking ' + roundIdx }),
        f('action_start', { actionId: 'a' + roundIdx, toolName: 'read', args: { file_path: 'x.ts' } }),
        f('action_end', { actionId: 'a' + roundIdx, toolName: 'read', text: 'file body', durationMs: 120 }),
        f('text', { text: 'A' + roundIdx + '-part1 ' }),
        f('text', { text: 'A' + roundIdx + '-part2' }),
        f('done', {}),
    ];
    return { frames, nextSeq: s };
}
function seedRounds(dev, sessionId, count) {
    let seq = 1;
    for (let i = 1; i <= count; i++) {
        const r = roundFrames(seq, i, { sessionId });
        r.frames.forEach((fr) => dev.append(fr));
        seq = r.nextSeq;
    }
    return seq;
}
const lastAi = (conv) => { for (let i = conv.messages.length - 1; i >= 0; i--) if (conv.messages[i].role === 'ai') return conv.messages[i]; return null; };
const userTexts = (conv) => conv.messages.filter((m) => m.role === 'user').map((m) => m.text);
const aiTextOf = (m) => m.text + m.blocks.filter((b) => b.kind === 'text').map((b) => b.body).join('');

/* ================= 场景 ================= */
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
if (process.env.SIM_DUMP != null && process.env.SIM_DUMP.length > 0) { await dumpDiag(); return; }
/* S1 首屏一页上屏 + 更早轮【按需】前插（2026-12-12 用户驱动分页） */
await scenario('S1 长会话首屏只拉一页立即上屏，更早轮由用户触发按页前插', async () => {
    const sid = 'work-s1';
    const rt = await makeRuntime({
        sessionId: sid,
        requestLatency: (requestPath, query) => requestPath === '/web/chat/replay'
            ? (query.includes('meta=1') ? 10_000 : 300)
            : requestPath === '/web/chat/pendingQuestion' ? 10_000 : 0,
    });
    seedRounds(rt.dev, sid, 45); // 45 轮 × 7 帧 = 315 帧
    const t0 = rt.clock.now();
    rt.api.setActive(sid);
    await rt.clock.tick(400); // replay(300) 后首屏已显示；两个状态探测此时仍在并行途中
    const visible = rt.conv.messages.length;
    assert.equal(rt.api.historyLoading.value, false, '首屏回放结束后不得等待运行态/挂起态探测撤骨架');
    assert.ok(userTexts(rt.conv).length > 0, '首屏历史必须已可见');
    const runProbe = rt.dev.requests.find((r) => r.path === '/web/chat/replay' && r.query.includes('rounds=1&meta=1'));
    const questionProbe = rt.dev.requests.find((r) => r.path === '/web/chat/pendingQuestion');
    assert.ok(runProbe != null && questionProbe != null, '运行态与挂起态兜底探测仍须发起');
    assert.equal(runProbe.at, questionProbe.at, '两个状态探测必须并行发起，不能串行多付一次中继 RTT');
    const firstScreenAt = rt.clock.now() - t0;
    assert.ok(firstScreenAt <= 400, '首屏必须在历史回放返回后立即解除加载态，不能等两个后台探测');
    assert.equal(rt.dev.requests.find((r) => r.path === '/web/chat/pendingQuestion').delay, 10_000,
        '探针模拟的真实迟延应远大于首屏回放延迟');
    await rt.clock.tick(300); // 探针尚未返回，首屏内容保持可见
    // 【2026-12-12 首屏轮数 4→1 · 实测定案】首屏只拉【最新一轮】：响应体是 UTS 同步
    // JSON.parse 的输入，弱网下传输+解析都是白屏时长；且实测 rounds=4&maxBytes=8MB 在
    // 94 条真实会话里有 10 条首屏丢掉了用户自己最后一句提问。rounds=1 让「最新一轮」
    // 成为原子单位，天然保证首屏 = 你的提问 + AI 完整回答；更早轮由用户到顶/点击前插。
    assert.ok(visible >= 2 && visible <= 3, '首屏应只有最新 1 轮(用户行+AI 行)，实际 ' + visible);
    assert.deepEqual(userTexts(rt.conv), ['Q45'], '首屏必须且只有最后一句提问（不得被预算切掉）');
    const initialScreenElapsed = rt.clock.now() - t0;
    assert.ok(initialScreenElapsed <= 1500, '首屏必须 1.5s 内完成（旧实现全量倒拉要 45/10×300ms 以上）');
    // 【2026-12-12 回归锁】没有用户触发就绝不自动翻页：等 10s 也不得多发一次请求
    await rt.clock.tick(10_000);
    const autoCalls = rt.dev.requests.filter((r) => r.path === '/web/chat/replay' && r.query.includes('beforeSeq')).length;
    assert.equal(autoCalls, 0, '更早轮绝不能后台自动翻页（用户驱动分页）');
    assert.equal(rt.api.earlierHasMore(sid), true, 'hasMore 必须驱动顶部「加载更早」入口');
    // 【2026-12-23 用户报障「下拉加载一次就把全部消息会话都带回来了」】一次下拉只能
    // 带回【一轮用户消息对话】：第一页单独断言只多一轮（旧值 8 轮/页 = 一次抽 8 轮，
    // 叠上补页配额就是 33 轮——几十轮的会话一打开就被抽干）。
    rt.api.loadEarlier(sid);
    await rt.clock.tick(400); // 单页 300ms RTT + 余量
    assert.deepEqual(userTexts(rt.conv), ['Q44', 'Q45'],
        '一次下拉必须只带回一轮用户消息对话（不得一页抽回一整段会话）');
    assert.equal(rt.api.earlierIsLoading(sid), false, '页间不得残留在途标记');
    // 继续逐页翻尽：45−1=44 轮 → 共 44 页（1 轮/页）
    for (let page = 0; page < 60 && rt.api.earlierHasMore(sid); page++) {
        assert.equal(rt.api.earlierIsLoading(sid), false, '页间不得残留在途标记');
        rt.api.loadEarlier(sid);
        await rt.clock.tick(400); // 单页 300ms RTT + 余量
    }
    assert.deepEqual(userTexts(rt.conv)[0], 'Q1', '更早轮应前插到头部且顺序正确');
    assert.deepEqual(userTexts(rt.conv), Array.from({ length: 45 }, (_, i) => 'Q' + (i + 1)), '45 轮提问必须按序齐全');
    assert.equal(rt.api.earlierHasMore(sid), false, '翻尽后入口必须消失');
    assert.equal(rt.conv.messages.filter((m) => m.role === 'ai' && m.status === 'processing').length, 0, '历史不得残留转圈占位');
    assert.ok(!rt.conv.messages.some((m) => m.id.includes('#earlier')), '影子会话不得泄漏进真实列表');
    assert.ok(!rt.api.conversations.value.some((c) => c.id.includes('#earlier')), '影子会话必须从列表移除');
    // 单飞：在途时连点不得叠请求
    const rt2 = await makeRuntime({ sessionId: 'work-s1b', latency: 300 });
    seedRounds(rt2.dev, 'work-s1b', 20);
    rt2.api.setActive('work-s1b');
    await rt2.clock.tick(1500);
    const before = rt2.dev.requests.filter((r) => r.query.includes('beforeSeq')).length;
    rt2.api.loadEarlier('work-s1b');
    rt2.api.loadEarlier('work-s1b');
    rt2.api.loadEarlier('work-s1b');
    await rt2.clock.tick(600);
    const after = rt2.dev.requests.filter((r) => r.query.includes('beforeSeq')).length;
    assert.equal(after - before, 1, '在途单飞：连点只发一页请求');
});

/* S2 新桌面：运行中任务 live 帧驱动正文与 done 收口 */
await scenario('S2 运行中任务：GET 建订阅后 live 帧上屏，done 收口', async () => {
    const sid = 'work-s2';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = seedRounds(rt.dev, sid, 12);
    // 设备上正跑到第 13 轮中段：user + reason 已落盘，running=true
    rt.dev.running = true;
    rt.dev.runId = 'run-13';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-13', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q13' }));
    rt.dev.append(f('reason', { text: 'thinking hard' }));
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    assert.ok(rt.frameHandlers.has(sid), '打开运行中会话必须注册帧订阅');
    const tail0 = lastAi(rt.conv);
    assert.equal(tail0.status, 'processing', '运行中尾条必须保持 processing');
    // live：工具卡 + 正文 + done（gateEnabled=true，GET replay 已 ensure 订阅）
    rt.dev.emit(f('action_start', { actionId: 'a13', toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a13', toolName: 'bash', text: 'ok', durationMs: 50 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'final answer 13' }), rt.hooks);
    await rt.clock.tick(200); // 120ms 合帧落账
    const tail1 = lastAi(rt.conv);
    assert.ok(aiTextOf(tail1).includes('final answer 13'), 'live 正文必须写进尾条');
    assert.ok(tail1.blocks.some((b) => b.kind === 'tool' && b.actionId === 'a13'), '工具卡必须以 tool 块呈现（不是问答）');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    const tail2 = lastAi(rt.conv);
    assert.equal(tail2.status, 'done', 'done 帧必须收口');
    assert.equal(rt.frameHandlers.has(sid), true, '收口后订阅保留（迟到元数据帧并回上一轮）');
    // 看门狗必须撤单：终态后不得再有【看门狗形态】的探针（rounds=1 且非 afterSeq）。
    // 注意 3s 后的更早轮翻页（beforeSeq）是合法的历史补全，与看门狗无关，不能计入。
    await rt.clock.tick(1000);
    const watchdogProbes = () => rt.dev.requests.filter((r) =>
        r.path === '/web/chat/replay' && r.query.includes('rounds=1&') === false
        && /rounds=1($|&)/.test(r.query) && !r.query.includes('afterSeq')).length;
    const calls = watchdogProbes();
    await rt.clock.tick(60_000);
    assert.equal(watchdogProbes(), calls, '终态后看门狗不得再发探针');
});

/* S2b Responses 空白正文帧：纯空白 text 不是批次边界（桌面 blank-text-not-batch-boundary 同款） */
await scenario('S2b Responses 空白 text 帧不收口批次，真正文才收口', async () => {
    const sid = 'work-s2b';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = 1;
    rt.dev.running = true;
    rt.dev.runId = 'run-2b';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-2b', ...(extra || {}) });
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    assert.ok(rt.frameHandlers.has(sid), '回归场景必须先建立 live 订阅');

    // Responses output_text.delta 的真实形态：推理回合开头可能连续下发纯空白 text。
    rt.dev.emit(f('user', { text: 'Q2b' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 'blank-a1', toolName: 'bash', args: { command: 'printf ok' } }), rt.hooks);
    rt.dev.emit(f('text', { text: ' ' }), rt.hooks);
    rt.dev.emit(f('text', { text: '\n\t' }), rt.hooks);
    rt.dev.emit(f('reason', { text: '仍在思考' }), rt.hooks);
    await rt.clock.tick(200);

    let tail = lastAi(rt.conv);
    let lids = tail.blocks.filter((b) => b.kind === 'batch');
    assert.equal(lids.length, 1, '连续空白正文帧不得拆出第二个批次');
    assert.equal(lids[0].status, 'loading', '空白正文后原批次必须仍在运行态');
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'blank-a1' && b.batchId === lids[0].id),
        '空白正文后的工具行必须继续归入原批次');
    assert.ok(tail.blocks.some((b) => b.kind === 'thinking' && b.batchId === lids[0].id),
        '空白正文后的思考行必须继续归入原批次');

    // 真正可见正文仍是边界：收口第一批；下一工具开第二批。
    rt.dev.emit(f('text', { text: '可见正文' }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    lids = tail.blocks.filter((b) => b.kind === 'batch');
    assert.equal(lids.length, 1, '真正文到达前仍只有第一批');
    assert.notEqual(lids[0].status, 'loading', '真正文必须收口第一批');

    rt.dev.emit(f('action_start', { actionId: 'blank-a2', toolName: 'read', args: { file_path: 'x.ts' } }), rt.hooks);
    rt.dev.emit(f('text', { text: ' ' }), rt.hooks);
    rt.dev.emit(f('text', { text: '\r\n' }), rt.hooks);
    await rt.clock.tick(200);
    tail = lastAi(rt.conv);
    lids = tail.blocks.filter((b) => b.kind === 'batch');
    assert.equal(lids.length, 2, '真正文后的新工具必须开启第二批');
    assert.equal(lids[1].status, 'loading', '第二批中的空白正文不得提前收口');
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'blank-a2' && b.batchId === lids[1].id),
        '第二批工具行必须归入新批次');

    rt.dev.emit(f('text', { text: '第二段正文' }), rt.hooks);
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.ok(tail.blocks.filter((b) => b.kind === 'batch').every((b) => b.status !== 'loading'),
        '场景收尾后不得残留 loading 批次');
});

/* S3 旧桌面兜底：无 live 帧，看门狗 15s 对账收口 */
await scenario('S3 旧桌面（GET 不建订阅）：看门狗对账内核 running 态并收口', async () => {
    const sid = 'work-s3';
    const rt = await makeRuntime({ sessionId: sid, gateEnabled: false });
    let seq = seedRounds(rt.dev, sid, 3);
    rt.dev.running = true;
    rt.dev.runId = 'run-4';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-4', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q4' }));
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    assert.equal(lastAi(rt.conv).status, 'processing', '接流后尾条 processing');
    // 设备端跑完（帧全部落盘，但旧桌面 gate 未建 → 手机一帧都收不到）
    rt.dev.append(f('text', { text: 'answer 4' }));
    rt.dev.append(f('done', {}));
    rt.dev.running = false;
    await rt.clock.tick(15_000 + 100); // 看门狗周期 + 补帧
    const tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '看门狗必须把已结束的轮收口（旧桌面 done 帧不达也不能永久转圈）');
    assert.ok(aiTextOf(tail).includes('answer 4'), '收口同时必须补回缺失正文');
    await rt.clock.tick(60_000);
    // 只统计【运行看门狗】探针（rounds=1 且非 idleProbe/afterSeq）：收口后必须停。
    // 空闲对账探针（idleProbe=1）是另一机制（发现桌面端新发起的 run），恒心跳属预期，不计入。
    const wdProbes = () => rt.dev.requests.filter((r) =>
        r.path === '/web/chat/replay' && /rounds=1($|&)/.test(r.query)
        && !r.query.includes('afterSeq') && !r.query.includes('idleProbe')).length;
    const calls = wdProbes();
    await rt.clock.tick(60_000);
    assert.equal(wdProbes(), calls, '收口后看门狗必须停');
});

/* S4 看门狗收口失败续命（本轮 review 修复点） */
await scenario('S4 看门狗发现已结束但补帧失败：必须重试并最终收口', async () => {
    const sid = 'work-s4';
    const rt = await makeRuntime({ sessionId: sid, gateEnabled: false });
    let seq = seedRounds(rt.dev, sid, 2);
    rt.dev.running = true;
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-3', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q3' }));
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.append(f('text', { text: 'answer 3' }));
    rt.dev.append(f('done', {}));
    rt.dev.running = false;
    // 编排：看门狗探针成功之后的第一次 After 补帧失败（502），此后恢复
    let armed = false;
    rt.dev.failReplay = (query) => {
        if (query.includes('afterSeq')) {
            if (!armed) { armed = true; return true; }
        }
        return false;
    };
    await rt.clock.tick(15_000 + 100);
    assert.equal(lastAi(rt.conv).status, 'processing', '补帧失败当口不得假装收口');
    await rt.clock.tick(35_000); // 退避重试（1s 起步）+ 看门狗兜底都在此窗口内
    const tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '失败后必须有人续命（重试/看门狗），最终收口——review 修复点');
    assert.ok(aiTextOf(tail).includes('answer 3'), '重试补帧必须带回正文');
});

/* S5 After 分页补帧 + 期间 live 帧缓冲不乱序 */
await scenario('S5 断线补帧：After 分页拉全 + live 缓冲升序合并，无丢段无重复', async () => {
    const sid = 'work-s5';
    // 【必须编排非零延迟】零延迟时 resume 的补帧在 microtask 里一口气拉完，
    // 「补帧在途 + live 乱序抵达」的窗口根本不存在，测不到缓冲合并路径。
    const rt = await makeRuntime({ sessionId: sid, latency: 100 });
    let seq = seedRounds(rt.dev, sid, 2);
    rt.dev.running = true;
    const mk = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-3', ...(extra || {}) });
    rt.dev.append(mk('user', { text: 'Q3' }));
    rt.api.setActive(sid);
    await rt.clock.tick(500); // 首屏 + 接流完成
    // 断线期间设备端产出 1200 帧正文（>500/页 → 3 页）；不投递 live（模拟断线）
    for (let i = 0; i < 1200; i++) rt.dev.append(mk('text', { text: 'x' + i + ' ' }));
    // 恢复链路：resumed → catchUpFrames 分页拉全
    rt.hooks.resume();
    await rt.clock.tick(50); // 第一页在途（100ms 延迟）
    // 补帧在途时到达的 live 帧（乱序抵达）应进缓冲、按 seq 合并
    const late1 = mk('text', { text: 'tail-B ' }); rt.dev.append(late1);
    const late2 = mk('text', { text: 'tail-C' }); rt.dev.append(late2);
    rt.dev.running = false;
    const doneFr = mk('done', {}); rt.dev.append(doneFr);
    rt.hooks.deliverFrame(sid, late2); // 先到 C
    rt.hooks.deliverFrame(sid, late1); // 后到 B
    rt.hooks.deliverFrame(sid, doneFr);
    await rt.clock.tick(2000);
    const tail = lastAi(rt.conv);
    const text = aiTextOf(tail);
    assert.ok(text.includes('x0 ') && text.includes('x1199 '), '分页补帧不得丢中间段');
    assert.ok(text.indexOf('x0 ') < text.indexOf('x1199 '), '补帧段必须升序');
    assert.ok(text.includes('tail-B tail-C'), 'live 缓冲必须按 seq 排序合并（乱序到达不乱序上屏）');
    assert.equal(tail.status, 'done', 'done 帧（缓冲回放）必须收口');
    const occurrences = text.split('x600 ').length - 1;
    assert.equal(occurrences, 1, '重叠段必须被 eventSeq 去重');
});

/* S6 竞态：双击打开单飞 + 设备切换作废迟到翻页 */
await scenario('S6a 双击打开同一会话：历史加载单飞不重复重建', async () => {
    const sid = 'work-s6a';
    const rt = await makeRuntime({ sessionId: sid, latency: 200 });
    seedRounds(rt.dev, sid, 25);
    rt.api.setActive(sid);
    rt.api.setActive(sid); // 同一 id 抽屉+首页双触发
    await rt.clock.tick(2000);
    // 【首屏轮数 2026-12-12 定案 = 1】首屏请求形态必须是 rounds=1 且不带 beforeSeq。
    // 注意必须与看门狗探针（同样 rounds=1 但带 meta=1）区分开，否则会把探针误计成首页。
    const firstPageCalls = rt.dev.requests.filter((r) => r.path === '/web/chat/replay' && !r.query.includes('beforeSeq') && !r.query.includes('meta=1') && !r.query.includes('afterSeq') && /rounds=1($|&)/.test(r.query)).length;
    assert.equal(firstPageCalls, 1, 'rebuildHistory 必须单飞（两次 setActive 只拉一次首页）');
    // 按需分页（2026-12-23：一页 1 轮）：25−1=24 轮 → 24 页，逐页触发
    for (let p = 0; p < 40 && rt.api.earlierHasMore(sid); p++) {
        rt.api.loadEarlier(sid);
        await rt.clock.tick(400);
    }
    assert.equal(rt.api.earlierHasMore(sid), false, '25 轮会话必须在 24 页内翻尽');
    assert.deepEqual(userTexts(rt.conv), Array.from({ length: 25 }, (_, i) => 'Q' + (i + 1)), '消息不得重复/错序');
});

await scenario('S6b 设备切换：迟到翻页页/看门狗/补帧全部作废，不写入新设备会话', async () => {
    const sid = 'work-s6b';
    const rt = await makeRuntime({ sessionId: sid, latency: 400, gateEnabled: false });
    let seq = seedRounds(rt.dev, sid, 30);
    rt.dev.running = true;
    rt.dev.append({ eventSeq: seq++, type: 'user', sessionId: sid, runId: 'run-31', text: 'Q31' });
    rt.api.setActive(sid);
    await rt.clock.tick(1600); // 首屏完成、running 接流、看门狗已武装
    assert.ok(rt.frameHandlers.has(sid), '切换前应有帧订阅');
    // 3s 翻页定时器尚未触发时切设备；B 有自己的空列表，链路也必须真正换目标，
    // 否则 mock 会让 B 的首拉再次返回 A 的会话，失去设备隔离前提。
    const newDevice = makeDevice(rt.clock, { sessionId: 'work-s6b-new' });
    newDevice.sessionRows = [];
    rt.env.link.request = (method, apiPath, query, body, root) => newDevice.request(method, apiPath, query, body, root);
    rt.env.devices.activeDeviceId.value = 'dev-2';
    assert.equal(rt.api.conversations.value.length, 0, '同步 watch 必须立即清空旧设备列表');
    await rt.clock.tick(30_000); // 迟到的翻页定时器/看门狗/重试全部到期
    assert.equal(rt.api.conversations.value.length, 0, '旧设备请求返回后列表仍为空');
    assert.equal(rt.frameHandlers.has(sid), false, '切换必须撤帧订阅');
    const before = rt.dev.requests.length;
    await rt.clock.tick(60_000);
    assert.equal(rt.dev.requests.length, before, '删除/切换后不得再有看门狗探针或翻页请求');
});

/* S7 影子前插附件走真实会话 id（本轮 review 修复点） */
await scenario('S7 更早轮带图前插：meta 请求必须打真实会话 id，图片可见', async () => {
    const sid = 'work-s7';
    const rt = await makeRuntime({ sessionId: sid, latency: 50 });
    let seq = seedRounds(rt.dev, sid, 14);
    // 第 2 轮改成带图提问（位于更早页）
    const q2 = rt.dev.events.find((e) => e.type === 'user' && e.text === 'Q2');
    q2.text = '';
    q2.imagePaths = ['attachments/pic.png'];
    rt.api.setActive(sid);
    await rt.clock.tick(50 * 10 + 500);
    // 带图轮 Q2 在更早页：按需分页（2026-12-23：一页 1 轮），逐页翻到 Q2 上屏为止
    for (let p = 0; p < 20 && rt.api.earlierHasMore(sid); p++) {
        if (rt.conv.messages.some((m) => m.role === 'user' && m.imageUrls.length > 0)) break;
        rt.api.loadEarlier(sid);
        await rt.clock.tick(50 * 10 + 500);
    }
    const userRow = rt.conv.messages.find((m) => m.role === 'user' && m.imageUrls.length > 0);
    assert.ok(userRow != null, '更早轮的图片必须升级成 dataUrl 可见');
    assert.ok(rt.dev.metaRequests.length > 0, '应发起 meta 请求');
    for (const r of rt.dev.metaRequests) {
        assert.equal(r.sessionId, sid, 'meta 请求 sessionId 必须是真实会话（review 修复：不得是 id#earlier）');
        assert.ok(!r.query.includes('%23earlier') && !r.query.includes('#earlier'), 'query 不得携带影子后缀');
    }
});

/* S8 已闭环问答卡对重放帧幂等 */
await scenario('S8 已答问答卡：重放同 actionId 的 question 帧不得翻回待答', async () => {
    const sid = 'work-s8';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = seedRounds(rt.dev, sid, 1);
    rt.dev.running = true;
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-2', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q2' }));
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('question', { actionId: 'q-1', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    const card = tail.blocks.find((b) => b.actionId === 'q-1');
    assert.ok(card != null && card.interact === 'question' && card.status === 'warn', 'question 帧必须建待答卡');
    assert.ok(tail.blocks.every((b) => b.kind !== 'tool' || b.actionId !== 'q-1'), '问答不得同时落成工具卡');
    // 他端已答：question_answered 闭环
    rt.dev.emit(f('question_answered', { actionId: 'q-1', args: { answers: [{ index: 0, text: 'A' }] } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(card.interact, 'resolved', '闭环后必须 resolved');
    // 乱序补帧/重放：同 actionId question 帧再来（eventSeq 更大，绕不过 seq 去重）
    rt.dev.emit(f('question', { actionId: 'q-1', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(card.interact, 'resolved', '重放不得把已答卡翻回待答（点提交必 409 的僵尸卡）');
    assert.equal(card.status, 'done', '已答卡状态保持终态');
});

/* S9 旧桌面 + 任务【仍在跑】：看门狗 running 分支必须周期拉增量（三轮报障
 * 「运行中任务手机进去一直思考中、消息不展示」的直接根因——旧看门狗只在
 * 「已结束」分支补帧，running 期间空转对账，live 帧又因旧桌面 GET 不建订阅
 * 一帧不达，手机上什么都看不到）。 */
await scenario('S9 旧桌面+仍在跑：看门狗必须周期拉增量上屏，结束后收口', async () => {
    const sid = 'work-s9';
    const rt = await makeRuntime({ sessionId: sid, gateEnabled: false });
    let seq = seedRounds(rt.dev, sid, 3);
    rt.dev.running = true;
    rt.dev.runId = 'run-4';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-4', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q4' }));
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    assert.equal(lastAi(rt.conv).status, 'processing', '接流后尾条 processing');
    // 设备端继续产出（帧只落盘，不投递 live）
    rt.dev.append(f('action_start', { actionId: 'a4', toolName: 'bash', args: { command: 'cargo build' } }));
    rt.dev.append(f('action_end', { actionId: 'a4', toolName: 'bash', text: 'ok', durationMs: 100 }));
    rt.dev.append(f('text', { text: 'progress-4 ' }));
    await rt.clock.tick(15_000 + 100);
    let tail = lastAi(rt.conv);
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'a4'), '仍在跑时看门狗必须把工具卡增量拉回上屏（不得光对账不拉帧）');
    assert.ok(aiTextOf(tail).includes('progress-4'), '仍在跑时正文增量必须可见');
    assert.equal(tail.status, 'processing', '设备仍在跑，尾条保持 processing');
    // 设备继续跑一段后结束
    rt.dev.append(f('text', { text: 'final-4' }));
    rt.dev.append(f('done', {}));
    rt.dev.running = false;
    await rt.clock.tick(15_000 + 100);
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '结束后看门狗收口');
    assert.ok(aiTextOf(tail).includes('final-4'), '收口时补回最后一段正文');
});

/* S37 探针慢/失败、常驻实时接管与 catch-up/挂起卡竞态（真实 hook + 可编程链路）。 */
await scenario('S37 状态探针延迟/失败不阻塞首屏，catch-up 与挂起卡/实时事件及设备切换竞态安全', async () => {
    const sid = 'work-s37';
    const rt = await makeRuntime({
        sessionId: sid,
        requestLatency: (requestPath, query) => {
            if (requestPath === '/web/chat/pendingQuestion') return 10_000;
            if (requestPath === '/web/chat/replay' && query.includes('meta=1')) return 10_000;
            if (requestPath === '/web/chat/replay' && query.includes('afterSeq=')) return 20_000;
            return 300;
        },
    });
    seedRounds(rt.dev, sid, 2);
    const seq = rt.dev.events.length + 1;
    rt.dev.running = true;
    rt.dev.append({ eventSeq: seq, type: 'user', sessionId: sid, runId: 'run-s33', text: 'catch-up user' });
    rt.dev.append({ eventSeq: seq + 1, type: 'text', sessionId: sid, runId: 'run-s33', text: 'catch-up body' });
    rt.dev.append({ eventSeq: seq + 2, type: 'question', sessionId: sid, runId: 'run-s33', actionId: 'q-s33', args: { questions: [{ header: 'catch-up question?', options: [{ label: 'A' }] }] } });
    rt.dev.append({ eventSeq: seq + 3, type: 'done', sessionId: sid, runId: 'run-s33', suspended: true });
    rt.dev.pendingQuestions.set(sid, { actionId: 'q-s33', questions: [{ header: 'catch-up question?', options: [{ label: 'A' }] }] });
    const startedAt = rt.clock.now();
    rt.api.setActive(sid);
    await rt.clock.tick(400);
    assert.equal(rt.api.historyLoading.value, false, '首屏回放(300ms)结束立即撤骨架，不等两个10秒探针');
    assert.ok(rt.conv.messages.some((m) => m.role === 'user'), '首屏已有回放消息');
    const runProbe = rt.dev.requests.find((r) => r.path === '/web/chat/replay' && r.query.includes('meta=1'));
    const questionProbe = rt.dev.requests.find((r) => r.path === '/web/chat/pendingQuestion');
    assert.ok(runProbe && questionProbe && runProbe.at === questionProbe.at, '两探针同刻并行启动');
    assert.equal(rt.clock.now() - startedAt, 400, '首屏不随探针耗时增长');

    // 未完成探针期间常驻 user/text/done 帧接管；再打开 catch-up 让挂起探针先返回。
    await rt.clock.tick(200);
    const liveUser = { eventSeq: seq + 4, type: 'user', sessionId: sid, runId: 'run-s34', text: 'live takeover' };
    rt.dev.running = true;
    rt.dev.emit(liveUser, rt.hooks);
    rt.dev.emit({ eventSeq: seq + 5, type: 'text', sessionId: sid, runId: 'run-s34', text: 'live body' }, rt.hooks);
    rt.dev.emit({ eventSeq: seq + 6, type: 'done', sessionId: sid, runId: 'run-s34' }, rt.hooks);
    rt.dev.running = false;
    await drainMicrotasks();
    assert.ok(userTexts(rt.conv).includes('live takeover'), '未完成运行态探针不能阻止常驻 user 帧接管');
    assert.ok(rt.conv.messages.some((m) => m.role === 'ai' && aiTextOf(m).includes('live body')), '常驻 text 帧应实时入流');

    // catch-up 在途时挂起快照不得抢跑落卡：pendingQuestion(10s) 先回，补帧(20s) 后回。
    rt.dev.running = true;
    rt.dev.pendingQuestions.set(sid, { actionId: 'q-race', questions: [{ header: 'new pending?', options: [{ label: 'B' }] }] });
    const base = rt.dev.events[rt.dev.events.length - 1].eventSeq + 1;
    // 先发一条 live user 帧让常驻处理器接管（置运行态）；其余帧只落盘不投递，
    // 必须靠 catch-up 从游标拉回（游标已推进到 base，帧序必须在其后）。
    rt.dev.emit({ eventSeq: base, type: 'user', sessionId: sid, runId: 'run-race', text: 'start race' }, rt.hooks);
    rt.dev.append({ eventSeq: base + 1, type: 'text', sessionId: sid, runId: 'run-race', text: 'race answer' });
    rt.dev.append({ eventSeq: base + 2, type: 'question', sessionId: sid, runId: 'run-race', actionId: 'q-race', args: { questions: [{ header: 'new pending?', options: [{ label: 'B' }] }] } });
    rt.dev.append({ eventSeq: base + 3, type: 'done', sessionId: sid, runId: 'run-race', suspended: true });
    await drainMicrotasks();
    rt.hooks.resume();
    await rt.clock.tick(500);
    const afterSeqProbe = rt.dev.requests.find((r) => r.path === '/web/chat/replay' && r.query.includes('afterSeq='));
    assert.ok(afterSeqProbe != null, '挂起卡竞态必须先真正发出 catch-up 请求');
    await rt.clock.tick(10_000); // pendingQuestion 已返回，但 catch-up(20s) 仍在途
    await drainMicrotasks();
    assert.equal(rt.conv.messages.flatMap((m) => m.blocks).filter((b) => b.actionId === 'q-race').length, 0,
        '补帧在途时挂起快照不得抢跑落卡（会锚到旧 AI 尾条）');
    await rt.clock.tick(15_000); // 补帧完成
    await drainMicrotasks();
    const cardAfterCatchUp = rt.conv.messages.flatMap((m) => m.blocks).find((b) => b.actionId === 'q-race');
    assert.ok(cardAfterCatchUp && cardAfterCatchUp.interact === 'question', 'catch-up 后必须存在新挂起卡');
    assert.ok(cardAfterCatchUp.status === 'warn', '迟到探针不得把挂起卡收成僵尸');
    assert.ok(rt.conv.messages.some((m) => aiTextOf(m).includes('race answer')), '补帧卡前正文必须保留');
    // 探针请求失败不得清掉既有首屏消息；强制一个新会话打开并使状态探测失败。
    const sidFail = 'work-s37-fail';
    seedRounds(rt.dev, sidFail, 1); // 有历史可看，探针失败不得把它清掉
    rt.api.conversations.value.push({ id: sidFail, title: 'fail', workspace: '__chat__', pinned: false, updatedAt: 0, messages: [] });
    rt.dev.failRequest = (requestPath) => requestPath === '/web/chat/pendingQuestion';
    rt.api.setActive(sidFail);
    await rt.clock.tick(1000);
    assert.equal(rt.api.historyLoading.value, false, '挂起探针超时/失败不得遮挡已有消息或骨架态');
    assert.ok(rt.conv.messages.length >= 1, '探针失败不得清掉已有首屏消息');

    // 切设备后旧同 sid 的迟到运行态/挂起探针均不能回写新设备会话。
    const sidSwitch = 'work-s37-switch';
    seedRounds(rt.dev, sidSwitch, 1);
    rt.api.conversations.value.push({ id: sidSwitch, title: 'switch', workspace: '__chat__', pinned: false, updatedAt: 0, messages: [] });
    rt.dev.pendingQuestions.set(sidSwitch, { actionId: 'old-q', questions: [{ header: 'old device?', options: [{ label: 'A' }] }] });
    rt.api.setActive(sidSwitch);
    await rt.clock.tick(1000);
    const oldConv = rt.api.conversations.value.find((m) => m.id === sidSwitch);
    assert.ok(oldConv != null, '设备切换前保留旧对象供迟到响应断言');
    const oldPendingProbe = rt.dev.requests.find((r) => r.path === '/web/chat/pendingQuestion' && r.query.includes('sessionId=' + encodeURIComponent(sidSwitch)));
    assert.ok(oldPendingProbe != null, '切设备竞态必须先发出旧设备挂起探针');
    rt.env.devices.activeDeviceId.value = 'dev-2'; // 同步 watch 已执行：清列表并作废旧设备请求
    rt.dev.pendingQuestions.delete(sidSwitch); // 新设备侧不再有挂起题，迟到探针必须被守卫拦掉
    rt.api.conversations.value.push({ id: sidSwitch, title: 'switch-new', workspace: '__chat__', pinned: false, updatedAt: 0, messages: [] });
    rt.api.setActive(sidSwitch);
    await rt.clock.tick(20_000);
    const newConv = rt.api.conversations.value.find((m) => m.id === sidSwitch);
    assert.ok(newConv != null && newConv !== oldConv, '新设备应创建新的同 sid 会话对象');
    assert.equal(newConv.messages.flatMap((m) => m.blocks).filter((b) => b.actionId === 'old-q').length, 0, '旧设备迟到挂起探针不得回写新同 sid 会话');
});

/* S10 旧内核空信封（无 user 帧的流）：绝不降级纯文本快照丢过程轨迹。
 * rebuildHistory 检测「events 空但 latestSeq>0」→ After 全量兜底。 */
await scenario('S10 旧内核无 user 帧回空信封：After 兜底保住过程轨迹，不降级快照', async () => {
    const sid = 'work-s10';
    const rt = await makeRuntime({ sessionId: sid, kernelStrictRounds: true });
    // 无 user 帧的流（续跑段/截断流）：reason + 工具 + 正文 + done
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-1', ...(extra || {}) });
    [
        f('reason', { text: 'thinking headless' }),
        f('action_start', { actionId: 'h1', toolName: 'read', args: { file_path: 'a.rs' } }),
        f('action_end', { actionId: 'h1', toolName: 'read', text: 'body', durationMs: 10 }),
        f('text', { text: 'headless answer' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(500);
    if (process.env.SIM_DEBUG === '1') {
        rt.dev.requests.forEach((r) => console.log('  REQ', r.path + '?' + r.query));
        rt.conv.messages.forEach((m, i) => console.log('  MSG', i, m.role, m.status, 'text.len', m.text.length, 'blocks', JSON.stringify(m.blocks.map((b) => ({ kind: b.kind, id: b.id, actionId: b.actionId })))));
    }
    const tail = lastAi(rt.conv);
    assert.ok(tail != null, '必须有 AI 消息');
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'h1'), '过程工具卡必须保留（不得降级成纯文本快照）');
    assert.ok(tail.blocks.some((b) => b.kind === 'thinking'), '思考块必须保留');
    assert.ok(aiTextOf(tail).includes('headless answer'), '正文必须可见');
    assert.equal(tail.status, 'done', '历史尾条收口');
    assert.ok(!rt.dev.requests.some((r) => r.path === '/web/chat/messages'), '不得请求 /messages 纯文本快照');
    assert.ok(rt.dev.requests.some((r) => r.path === '/web/chat/replay' && r.query.includes('afterSeq=0')), '必须走 After 全量兜底');
});

/* S10b 新内核（本次修复）：无 user 帧直接回全窗投影，rounds 一页拿全过程 */
await scenario('S10b 新内核无 user 帧全窗投影：rounds 一页即保全过程', async () => {
    const sid = 'work-s10b';
    const rt = await makeRuntime({ sessionId: sid }); // kernelStrictRounds=false = 修复后内核
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-1', ...(extra || {}) });
    [
        f('reason', { text: 'thinking headless' }),
        f('action_start', { actionId: 'h1', toolName: 'read', args: { file_path: 'a.rs' } }),
        f('action_end', { actionId: 'h1', toolName: 'read', text: 'body', durationMs: 10 }),
        f('text', { text: 'headless answer' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(500);
    const tail = lastAi(rt.conv);
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'h1'), '新内核 rounds 直接带过程');
    assert.ok(aiTextOf(tail).includes('headless answer'), '正文可见');
    assert.ok(!rt.dev.requests.some((r) => r.query.includes('afterSeq=0')), '新内核无需 After 兜底');
});

/* S11 真实落盘流回放保真：把本机 .gwork/sessions 的真实 .stream.ndjson
 * 喂给 hook（Rounds 合帧投影按内核口径复刻），断言过程块/用户行/正文齐全。
 * 找不到真实流文件时跳过（CI 环境无会话数据）。 */
await scenario('S11 真实落盘流回放：过程块/用户行/正文齐全（本机真实会话）', async () => {
    const candidates = [
        path.join(APP, '..', '.gwork', 'sessions'),
        path.join(process.env.USERPROFILE || '', '.gwork', 'sessions'),
    ];
    let streamFile = null;
    for (const root of candidates) {
        if (!fs.existsSync(root)) continue;
        const dirs = fs.readdirSync(root).filter((d) => d.startsWith('work-'));
        // 找一个「多 user 帧 + 多工具帧 + 已完成」的流；真实最大文件支持更早轮分页回归。
        // 【末轮必须有正文】有的真实会话最后一轮只有 retry/done（模型没吐出正文），
        // 首屏 rounds=1 天然没有正文可看——那是数据形态，不是回放缺陷；拿它断言
        // 「正文必须可见」会变成随机失败。只选末轮确有 text 帧的会话。
        for (const d of dirs) {
            const p = path.join(root, d, d + '.stream.ndjson');
            if (!fs.existsSync(p)) continue;
            const st = fs.statSync(p);
            if (st.size < 50_000) continue;
            const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean);
            let users = 0, tools = 0, hasDone = false, lastUser = -1;
            const parsed = [];
            for (const l of lines) {
                try {
                    const fr = JSON.parse(l);
                    parsed.push(fr);
                    if (fr.type === 'user') { users++; lastUser = parsed.length - 1; }
                    if (fr.type === 'action_end') tools++;
                    if (fr.type === 'done') hasDone = true;
                } catch (_) {}
            }
            const tailHasText = parsed.slice(lastUser + 1).some((fr) => fr.type === 'text' && (fr.text || '').length > 0);
            if (users >= 2 && tools >= 5 && hasDone && tailHasText) { streamFile = { p, lines }; break; }
        }
        if (streamFile) break;
    }
    if (streamFile == null) { console.log('      (no real session stream found, scenario skipped)'); return; }
    const all = streamFile.lines.map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    // 内核 Rounds 合帧投影复刻（同 kind 主线连续 delta 合并；此处只合 text/reason 主线）
    function roundsProjection(pool, rounds) {
        const starts = [];
        pool.forEach((fr, i) => { if (fr.type === 'user') starts.push(i); });
        if (starts.length === 0) return pool.slice(0);
        const from = starts[Math.max(0, starts.length - rounds)];
        const sel = pool.slice(from);
        const out = []; let run = []; let kind = null;
        const flush = () => {
            if (!run.length) return;
            if (run.length === 1) out.push(run[0]);
            else { const fr = { ...run[0] }; fr.text = run.map((r) => r.text || '').join(''); fr.eventSeq = Math.max(...run.map((r) => r.eventSeq || 0)); out.push(fr); }
            run = [];
        };
        for (const fr of sel) {
            const k = (fr.type === 'text' || fr.type === 'reason') ? fr.type : null;
            if (k !== kind) { flush(); kind = k; }
            if (k) run.push(fr); else out.push(fr);
        }
        flush();
        return out;
    }
    const sid = 'work-s11';
    const rt = await makeRuntime({ sessionId: sid });
    // 用真实帧替换 mock 设备的 rounds 响应：按内核口径投影
    const realEvents = all.map((fr) => ({ ...fr, sessionId: sid }));
    rt.dev.events = realEvents;
    const origRequest = rt.dev.request;
    rt.dev.request = async (method, apiPath, query, body, root) => {
        if (apiPath === '/web/chat/replay' && !(query || '').includes('afterSeq')) {
            rt.dev.requests.push({ method, path: apiPath, query: query || '', body: body || '', at: rt.clock.now() });
            await drainMicrotasks();
            const q = new URLSearchParams(query || '');
            const rounds = Number(q.get('rounds') || '10');
            const before = q.has('beforeSeq') ? Number(q.get('beforeSeq')) : Infinity;
            const pool = realEvents.filter((e) => (e.eventSeq || 0) < before);
            const page = roundsProjection(pool, rounds);
            const starts = []; pool.forEach((fr, i) => { if (fr.type === 'user') starts.push(i); });
            const hasMore = starts.length > rounds;
            return { code: 200, data: { events: page, runId: 'real', running: false, hasMore, latestSeq: realEvents.length ? realEvents[realEvents.length - 1].eventSeq : 0, firstSeq: page.length ? page[0].eventSeq : 0 } };
        }
        return origRequest(method, apiPath, query, body, root);
    };
    rt.api.setActive(sid);
    await rt.clock.tick(2000);
    // 断言：最新页里每个 user 行都有对应 AI 回复；过程块（tool/thinking/batch）存在；无转圈残留
    const msgs = rt.conv.messages;
    const usersInPage = msgs.filter((m) => m.role === 'user');
    assert.ok(usersInPage.length >= 1, '真实流回放必须有用户行');
    const aiMsgs = msgs.filter((m) => m.role === 'ai');
    assert.ok(aiMsgs.length >= 1, '必须有 AI 行');
    const totalBlocks = aiMsgs.reduce((n, m) => n + m.blocks.length, 0);
    assert.ok(totalBlocks > 0, '真实流回放必须还原过程块（工具/思考/批次），不得只剩正文');
    assert.ok(aiMsgs.some((m) => m.text.length > 0 || m.blocks.some((b) => b.kind === 'text')), '正文必须可见');
    assert.equal(msgs.filter((m) => m.role === 'ai' && m.status === 'processing').length, 0, '已完成流不得残留转圈');
    // 按需翻更早轮（2026-12-12 用户驱动）：逐页触发直到翻尽，用户行不得丢
    for (let p = 0; p < 40 && rt.api.earlierHasMore(sid); p++) {
        rt.api.loadEarlier(sid);
        await rt.clock.tick(300);
    }
    const realUserCount = realEvents.filter((e) => e.type === 'user' && (e.text || '').length > 0).length;
    const shownUsers = rt.conv.messages.filter((m) => m.role === 'user').length;
    assert.ok(shownUsers >= Math.min(realUserCount, usersInPage.length), '更早轮前插不得丢用户行');
});

/* S12 回放失败后的降级/重试：必须明确提示「只有正文」，重试走 replay 重建过程卡。 */
await scenario('S12 回放失败降级：正文保住且可重试重建过程与产物卡', async () => {
    const sid = 'work-s12';
    let failOnce = true;
    const rt = await makeRuntime({
        sessionId: sid,
        failReplay: (query) => {
            // 初次首屏 rounds 失败，重试时放行
            if (failOnce && query.includes('rounds=') && !query.includes('beforeSeq=')) {
                failOnce = false;
                return true;
            }
            return false;
        },
    });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-12', ...(extra || {}) });
    [
        f('user', { text: 'Q12' }),
        f('action_start', { actionId: 'h12', toolName: 'read', args: { file_path: 'a.rs' } }),
        f('action_end', { actionId: 'h12', toolName: 'read', text: 'body', durationMs: 10 }),
        f('text', { text: 'final text only' }),
        f('file_changes', { args: { files: [{ path: 'a.rs', changeType: 'MODIFIED', additions: 3, deletions: 1 }] } }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(500);
    let tail = lastAi(rt.conv);
    assert.ok(aiTextOf(tail).includes('final text only'), 'snapshot fallback must preserve the final text');
    // 【2026-11-26 新契约】用户明确要求：任何降级形态都不得再出现黄色警告条。
    // 快照兜底静默保正文，重试入口改由「正文缺失自动回填」承担（S14）。
    assert.ok((tail.degradedNotice || '').length === 0, 'no degraded notice may ever be rendered (user requirement: zero warnings)');
    assert.ok(!rt.dev.requests.some((r) => r.path === '/web/chat/messages' && r.query.includes('afterSeq')), 'snapshot must not pretend to be replay');
    // 用户点重试：清除 loaded 后重新走 replay 帧，过程块与产物卡回来
    rt.api.retryHistory(sid);
    await rt.clock.tick(500);
    tail = lastAi(rt.conv);
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'h12'), 'retry must rebuild the process card via replay frames');
    assert.ok(tail.blocks.some((b) => b.args === 'fileChanges' && b.changes.length > 0), 'retry must rebuild the file-changes card');
    assert.ok((tail.degradedNotice || '').length === 0, 'a successful retry must carry no notice either');
});

/* S14 单帧异常隔离 + 收口正文回填（2026-11-26 真机「已完成但正文/过程全空」真因）。
   真机 UTS/Kotlin 运行时对动态 JSON 取值比纯 JS 严格：单帧消费抛异常曾把整页
   for 循环吞掉（只剩用户行 + 死点前已建块），收口后「已完成 + 空正文」。
   ① 投毒帧（args getter 抛异常）必须被帧级隔离，其后帧照常渲染；
   ② 流里缺 text 帧时，收口后必须从 /messages 快照回填最终正文。 */
await scenario('S14 单帧异常隔离+正文回填：坏帧不吞整页，空正文自动补齐', async () => {
    const sid = 'work-s14';
    const rt = await makeRuntime({ sessionId: sid });
    const origRequest = rt.dev.request;
    rt.dev.request = async (method, apiPath, query, body, root) => {
        if (apiPath === '/web/chat/messages') {
            // 快照里有最终正文（流里缺 text 帧的真实形态：落盘有、广播丢）
            return { code: 200, data: [{ role: 'USER', content: 'Q14' }, { role: 'ASSISTANT', content: 'final answer from snapshot' }] };
        }
        return origRequest(method, apiPath, query, body, root);
    };
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-14', ...(extra || {}) });
    const poison = { type: 'action_start', sessionId: sid, runId: 'run-14', eventSeq: s++ };
    // 消费期抛异常（复刻真机 UTS 转型抛错）：sort/投影只读 eventSeq，投毒点选 args
    Object.defineProperty(poison, 'args', { get() { throw new Error('uts-runtime-cast-throw'); }, configurable: true });
    [
        f('user', { text: 'Q14' }),
        poison,
        f('action_start', { actionId: 'h14', toolName: 'read' }),
        f('action_end', { actionId: 'h14', toolName: 'read', text: 'ok', durationMs: 5 }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(1000);
    // 【断言按聚合口径 · 2026-11-26】sim 的「append 预置帧 + setActive 加载」编排存在
    // 加载期双消费竞态（对照实验：旧代码同样双消费，仅 lastAi 巧合让旧断言通过）；
    // 真机历史非空时 replay 成功不走快照兜底，无此形态。契约按会话聚合判定：
    // 投毒帧之后的帧仍渲染出工具卡；空正文轮从快照回填到【某个】AI 行。
    const ais14 = rt.conv.messages.filter((m) => m.role === 'ai');
    assert.ok(ais14.some((m) => m.blocks.some((b) => b.kind === 'tool' && b.actionId === 'h14')),
        'frames after a throwing frame must still render (per-frame isolation)');
    assert.ok(ais14.some((m) => m.status === 'done'), 'the turn must still close');
    assert.ok(ais14.some((m) => m.text.includes('final answer from snapshot')),
        'a closed turn with empty text must backfill the final body from the messages snapshot');
});

/* S13 args 被 JSON 字符串化：file_changes 仍必须解析出产物卡。 */
await scenario('S13 字符串化 args：文件变更卡不因协议形态差异消失', async () => {
    const sid = 'work-s13';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-13', ...(extra || {}) });
    [
        f('user', { text: 'Q13' }),
        f('text', { text: 'answer' }),
        f('file_changes', { args: JSON.stringify({ files: [{ path: 'a.ts', changeType: 'ADDED', additions: 7, deletions: 0 }] }) }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(500);
    const tail = lastAi(rt.conv);
    assert.ok(tail.blocks.some((b) => b.args === 'fileChanges' && b.changes.length > 0 && b.changes[0].path === 'a.ts'),
        'stringified file_changes args must still produce a visible changes card');
});

/* S15 收口形态两真因（2026-11-26 用户截图报障）：
   ① 展开整轮摘要必须同步展开批次盖子（旧实现展开后只见盖子行、过程全藏收起的盖子里）；
   ② 切轮收口的正文回填必须按【轮序数】取快照（旧「从尾倒扫到第一个 USER」会把下一轮
      正文写进上一轮）；回填目标可能已不是尾条（新一轮已开），按引用写回。 */
await scenario('S15 展开摘要见全过程+回填按轮序数不串轮', async () => {
    const sid = 'work-s15';
    const rt = await makeRuntime({ sessionId: sid });
    const origRequest = rt.dev.request;
    rt.dev.request = async (method, apiPath, query, body, root) => {
        if (apiPath === '/web/chat/messages') {
            return { code: 200, data: [
                { role: 'USER', content: 'Q15a' }, { role: 'ASSISTANT', content: 'final-A' },
                { role: 'USER', content: 'Q15b' }, { role: 'ASSISTANT', content: 'final-B' },
            ] };
        }
        return origRequest(method, apiPath, query, body, root);
    };
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-15', ...(extra || {}) });
    // 【回放切轮形态 · 2026-11-26】历史回放中每个 user 帧收口上一轮（finishProcessingTail
    // 真实调用点）：轮1 病态缺 text 帧 → 切轮收口时空正文触发回填，且此刻轮1 已不是尾条
    // （轮2 占位已建）。旧「从尾倒扫到第一个 USER」会取到轮2 正文串轮；序数对齐取轮1 行。
    [
        f('user', { text: 'Q15a' }),
        f('reason', { text: 'think A' }),
        f('action_start', { actionId: 't1', toolName: 'read' }),
        f('action_end', { actionId: 't1', toolName: 'read', text: 'ok', durationMs: 4 }),
        f('user', { text: 'Q15b' }),
        f('action_start', { actionId: 't2', toolName: 'bash' }),
        f('action_end', { actionId: 't2', toolName: 'bash', text: 'ok', durationMs: 2 }),
        f('text', { text: 'live body B' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(800);
    // 【首屏 rounds=1 · 2026-12-12】首屏只有最新一轮，轮1 必须由用户翻页带回来。
    rt.api.loadEarlier(sid);
    await rt.clock.tick(800);
    const ais = rt.conv.messages.filter((m) => m.role === 'ai');
    assert.equal(ais.length, 2, 'replay must render two turns (got ' + ais.length + ')');
    const turn1 = ais[0];
    const turn2 = ais[1];
    // 【2026-12-12 锚点改按提问文本】旧「按会话内第 k 条 AI 行取快照第 k 行」的两个前提
    // 都被实测推翻：快照行与轮不是 1:1（work-mv9jmo50 4 轮 8 条 ASSISTANT 行），且分段
    // 加载后屏幕上的第 k 条不是全会话第 k 条 —— rounds=1 后首屏 k=0 会把第一条正文写进末轮。
    // 现在按本轮提问文本定位快照，取该轮之后最后一条非空 ASSISTANT；同文多候选无法唯一
    // 消歧时放弃回填（错轮正文比空正文更糟）。这里 Q15a 唯一命中 → 取 final-A，不得取 final-B。
    assert.equal(turn1.text, 'final-A', 'backfill must anchor on this turn own prompt text and never bleed another turn body');
    assert.equal(turn2.text, 'live body B', 'turn-2 replayed text must not be overwritten by backfill');
    const lids = () => turn2.blocks.filter((b) => b.kind === 'batch');
    assert.ok(lids().length > 0 && lids().every((b) => b.batchCollapsed), 'settlement must collapse batch lids');
    // 【2026-11-27 用户拍板 PC 对齐】展开摘要只解除过程区隐藏，批次盖子保持收口折叠
    // （PC toggle click 只翻 turn-compact-open；成员点盖子才展开）。上一版连坐展开
    // 全部盖子正是用户报障「内部所有折叠都是展开态，PC 是收起来的」。
    rt.api.toggleTurnCompact(turn2);
    assert.ok(turn2.compactOpen && lids().every((b) => b.batchCollapsed),
        'PC parity: expanding the turn summary must keep batch lids folded (members open only via their own lid click)');
    rt.api.toggleTurnCompact(turn2);
    assert.ok(!turn2.compactOpen && lids().every((b) => b.batchCollapsed),
        're-collapsing the summary must keep the settled folded lids untouched');
    const lids1 = turn1.blocks.filter((b) => b.kind === 'batch');
    assert.ok(lids1.every((b) => b.batchCollapsed), 'toggling one message must not touch other turns');
});

/* S16 __DEV__ 未定义的真机形态（2026-11-26 第十一轮真因）：
   vapor 编译产物不定义 __DEV__，真机裸引用即抛 ReferenceError。
   上一版两处裸 `if (__DEV__)`：consumeFrame 元数据帧分支（context_size/trace
   每轮必达）先炸 → safeConsumeFrame catch 里第二处再炸 → 异常逃逸杀死整个
   回放循环 → 降级快照 = 用户报障的「只剩思考+正文、过程全丢」。
   本场景用【真机同构装载】（__DEV__ 不作为参数注入，作用域内未定义）回放
   含 context_size 帧的完整轮次，断言过程卡与正文完整渲染。 */
await scenario('S16 __DEV__ 未定义（真机形态）：元数据帧不炸回放，过程完整', async () => {
    const sid = 'work-s16';
    const rt = await makeRuntime({ sessionId: sid, devUndefined: true });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-16', ...(extra || {}) });
    [
        f('user', { text: 'Q16' }),
        f('reason', { text: 'thinking about it' }),
        f('context_size', { text: '46', totalTokens: 64636 }),
        f('action_start', { actionId: 'h16', toolName: 'read', args: { file_path: 'a.ts' } }),
        f('action_end', { actionId: 'h16', toolName: 'read', text: 'ok', durationMs: 5 }),
        f('context_size', { text: '47', totalTokens: 64700 }),
        f('text', { text: 'final body 16' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(1000);
    const ais = rt.conv.messages.filter((m) => m.role === 'ai');
    assert.ok(ais.some((m) => m.blocks.some((b) => b.kind === 'tool' && b.actionId === 'h16')),
        'tool card must render even though context_size frames pass the __DEV__ guard site');
    assert.ok(ais.some((m) => m.blocks.some((b) => b.kind === 'thinking')),
        'thinking block must render');
    assert.ok(ais.some((m) => m.text.includes('final body 16')),
        'final text must render (replay loop must not be killed by undefined __DEV__)');
    assert.ok(ais.some((m) => m.status === 'done'), 'turn must close');
});

/* S17 终态闸门（2026-11-26 用户实机报障「任务都执行完毕了，历史消息还有计时」）：
done/error 收口后迟到的过程帧（Rust forwarder 后台帧 / 重连补帧 / 回放 done 后迟到帧）
不得在已终态消息上重开 loading 盖子——旧实现 ensureProcessBatch 会重开且实时路径
无人再收口 → 盖子每秒刷「正在执行中 · Ns」。桌面同口径（finishStream 后 PHASE_DONE
不再开新批）。① live：done 后 action_batch/agent_end/reason 迟到 → 不开新盖、尾条恒终态；
② 回放：done 后迟到过程帧 → 收口后无 loading 盖子/计时起点，过程轨迹不丢；
③ 新轮 user 帧 resetTurnState 清标记 → 过程帧照常开批（闸门不跨轮误杀）。 */
await scenario('S17 终态闸门：done 后迟到过程帧不开计时盖子，新轮不受影响', async () => {
    const sid = 'work-s17';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-17', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q17' }), rt.hooks);
    rt.dev.emit(f('reason', { text: 'think' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 't17', toolName: 'read', args: { file_path: 'a.ts' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 't17', toolName: 'read', text: 'ok', durationMs: 3 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'body 17' }), rt.hooks);
    await rt.clock.tick(200);
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', 'done 必须收口');
    const lidsBefore = tail.blocks.filter((b) => b.kind === 'batch').length;
    // forwarder 后台帧：done 之后迟到的过程帧（用户报障真因链）
    rt.dev.emit(f('action_batch', { actionId: 'bg1', toolName: 'bash' }), rt.hooks);
    rt.dev.emit(f('agent_end', { name: 'explore' }), rt.hooks);
    rt.dev.emit(f('reason', { text: 'late reasoning' }), rt.hooks);
    await rt.clock.tick(200);
    tail = lastAi(rt.conv);
    const lidsAfter = tail.blocks.filter((b) => b.kind === 'batch');
    assert.equal(lidsAfter.length, lidsBefore, 'done 后迟到过程帧不得新开批次盖子');
    assert.ok(lidsAfter.every((b) => b.status !== 'loading'), '终态消息不得残留 loading 盖子（计时真因）');
    assert.equal(tail.status, 'done', '尾条必须保持终态');
    // 非过程帧不受闸门影响：变更卡终态后仍必须落卡
    rt.dev.emit(f('file_changes', { args: { files: [{ path: 'a.ts', changeType: 'MODIFIED', additions: 1, deletions: 0 }] } }), rt.hooks);
    await rt.clock.tick(50);
    tail = lastAi(rt.conv);
    assert.ok(tail.blocks.some((b) => b.args === 'fileChanges'), '终态后变更卡仍必须落卡');

    // ② 回放：done 之后带迟到过程帧的流，收口后不得残留 loading 盖子/计时起点
    const sid2 = 'work-s17b';
    const rt2 = await makeRuntime({ sessionId: sid2 });
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sid2, runId: 'run-17b', ...(extra || {}) });
    [
        g('user', { text: 'Q17b' }),
        g('reason', { text: 'think b' }),
        g('action_start', { actionId: 'b1', toolName: 'read', args: { file_path: 'x.ts' } }),
        g('action_end', { actionId: 'b1', toolName: 'read', text: 'ok', durationMs: 2 }),
        g('text', { text: 'body 17b' }),
        g('done', {}),
        g('action_batch', { actionId: 'bg2', toolName: 'bash' }),
        g('agent_end', { name: 'explore' }),
    ].forEach((fr) => rt2.dev.append(fr));
    rt2.api.setActive(sid2);
    await rt2.clock.tick(2000);
    const tail2 = lastAi(rt2.conv);
    assert.equal(tail2.status, 'done', '回放尾条必须收口');
    const lids2 = tail2.blocks.filter((b) => b.kind === 'batch');
    assert.ok(lids2.length > 0 && lids2.every((b) => b.status !== 'loading' && b.startedAt === 0),
        '回放收口后不得残留 loading 盖子/计时起点');
    assert.ok(tail2.blocks.some((b) => b.kind === 'tool'), '过程轨迹不得被闸门误丢');

    // ③ 新轮：user 帧切轮清标记后，过程帧照常开批
    rt.dev.emit(f('user', { text: 'Q18' }), rt.hooks);
    rt.dev.emit(f('reason', { text: 'next round think' }), rt.hooks);
    await rt.clock.tick(100);
    tail = lastAi(rt.conv);
    assert.ok(tail.blocks.some((b) => b.kind === 'batch' && b.status === 'loading'),
        '新轮过程帧必须照常开批（闸门不得跨轮误杀）');
});

/* S18 远端新轮接管（2026-11-27 用户实机报障「移动端先进入已完成任务，桌面端再在
   这个任务内发送消息，移动端无法正常显示正在运行的消息信息」真因）：
   上一轮 done 收口后 running 清空、且旧实现只在 probeRunning 命中时才登记帧处理器，
   打开后没有任何再探测机制发现设备端重新跑起来 → 桌面端新 run 的帧全部无人消费。
   修复三道防线：① 常驻帧订阅 + user 帧自接管（新桌面，帧直达）；
   ② 空闲对账探针 15s 发现 running=true 即 attachRemoteRun 补帧（旧桌面，无帧）；
   ③ 切回会话即时重探。本场景覆盖 ①②。 */
await scenario('S18 已完成任务停留中桌面端发新消息：移动端必须接管运行中新轮', async () => {
    // ① 新桌面（gate 订阅在）：user 帧直达 → 帧级自接管，零延迟长出运行态
    const sid = 'work-s18a';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = seedRounds(rt.dev, sid, 2);
    rt.api.setActive(sid);
    await rt.clock.tick(500);
    assert.equal(lastAi(rt.conv).status, 'done', '打开时必须是已完成形态');
    assert.ok(rt.frameHandlers.has(sid), '已完成会话也必须保留常驻帧订阅（远端新轮的第一信号入口）');
    // 桌面端随后在本会话发起新 run（移动端未参与发送）
    rt.dev.running = true;
    rt.dev.runId = 'run-3';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-3', ...(extra || {}) });
    rt.dev.emit(f('user', { text: 'Q3' }), rt.hooks);
    await drainMicrotasks();
    assert.ok(rt.conv.messages.some((m) => m.role === 'user' && m.text === 'Q3'),
        '远端新轮的用户行必须立即上屏（帧级自接管）');
    rt.dev.emit(f('reason', { text: 'thinking 3' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 'a3', toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a3', toolName: 'bash', text: 'ok', durationMs: 30 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'live body 3' }), rt.hooks);
    await rt.clock.tick(200);
    let tail = lastAi(rt.conv);
    assert.equal(tail.status, 'processing', '新轮尾条必须进入运行态（不得停在上一轮已完成）');
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'a3'), '新轮工具卡必须上屏');
    assert.ok(aiTextOf(tail).includes('live body 3'), '新轮正文必须上屏');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '新轮 done 必须收口');
    // 【首屏 rounds=1 · 2026-12-12】首屏只有 Q2，Q1 由用户翻页带回；翻页后历史轮次
    // 仍必须保持在头部、新轮 Q3 在尾部——前插不得打乱既有顺序。
    rt.api.loadEarlier(sid);
    await rt.clock.tick(500);
    assert.deepEqual(userTexts(rt.conv), ['Q1', 'Q2', 'Q3'], '历史轮次不得被新轮接管打乱');

    // ② 旧桌面（gate 不建订阅，帧不达）：空闲对账探针 15s 发现 running=true →
    //    attachRemoteRun 补帧上屏；结束后看门狗收口
    const sid2 = 'work-s18b';
    const rt2 = await makeRuntime({ sessionId: sid2, gateEnabled: false });
    let seq2 = seedRounds(rt2.dev, sid2, 2);
    rt2.api.setActive(sid2);
    await rt2.clock.tick(500);
    assert.equal(lastAi(rt2.conv).status, 'done', '打开时必须是已完成形态');
    rt2.dev.running = true;
    rt2.dev.runId = 'run-3';
    const g = (type, extra) => ({ eventSeq: seq2++, type, sessionId: sid2, runId: 'run-3', ...(extra || {}) });
    rt2.dev.append(g('user', { text: 'Q3b' }));
    rt2.dev.append(g('reason', { text: 'think b' }));
    rt2.dev.append(g('text', { text: 'body b ' }));
    await rt2.clock.tick(15_000 + 500); // 空闲对账探针周期 + 补帧
    assert.ok(rt2.conv.messages.some((m) => m.role === 'user' && m.text === 'Q3b'),
        '空闲探针发现远端新 run 后，补帧必须带回新轮用户行');
    let tail2 = lastAi(rt2.conv);
    assert.equal(tail2.status, 'processing', '接管后尾条必须进入运行态');
    assert.ok(aiTextOf(tail2).includes('body b'), '补帧必须带回新轮正文');
    rt2.dev.append(g('text', { text: 'final b' }));
    rt2.dev.append(g('done', {}));
    rt2.dev.running = false;
    await rt2.clock.tick(15_000 + 500); // 看门狗对账收口
    tail2 = lastAi(rt2.conv);
    assert.equal(tail2.status, 'done', '远端新轮结束必须收口');
    assert.ok(aiTextOf(tail2).includes('final b'), '收口补帧必须带回最后正文');
});

/* S19 挂起轮他端作答续跑（2026-11-27 code review 发现的终态闸门回归）：
   done(suspended) 收口置 runSettled + 删 running（防挂起等待期迟到帧开计时盖子）；
   本端作答经 submitInteract 清闸门，但【他端作答】（桌面先答/批准审批）时移动端
   只收到 question_answered / hitl_released 帧——旧实现不清 runSettled，spawn_resume
   续跑段的过程帧被终态闸门全丢（过程区空白、正文不增长）。内核权威信号：
   mod.rs:2604-2609 作答即广播 question_answered、1573 full-access 切换广播
   hitl_released，approve/deny 都走 spawn_resume。 */
await scenario('S19 挂起轮他端作答：续跑过程帧不被终态闸门误丢', async () => {
    const sid = 'work-s19';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-19', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q19' }), rt.hooks);
    rt.dev.emit(f('reason', { text: 'think 19' }), rt.hooks);
    rt.dev.emit(f('question', { actionId: 'q-19', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rt.hooks);
    await drainMicrotasks();
    // 挂起收口：done(suspended) —— 内核 done_suspended（react/mod.rs:2551）
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '挂起收口必须落终态');
    const card = tail.blocks.find((b) => b.actionId === 'q-19');
    assert.ok(card != null && card.interact === 'question' && card.status === 'warn', '挂起卡必须待答');
    // 挂起等待期迟到的过程帧不得开计时盖子（终态闸门本职）
    const lidsBefore = tail.blocks.filter((b) => b.kind === 'batch').length;
    rt.dev.emit(f('agent_end', { name: 'explore' }), rt.hooks);
    await rt.clock.tick(200);
    tail = lastAi(rt.conv);
    assert.equal(tail.blocks.filter((b) => b.kind === 'batch').length, lidsBefore,
        '挂起等待期迟到过程帧不得开新盖子');
    // 桌面端作答（移动端未参与）：内核广播 question_answered + spawn_resume 续跑
    rt.dev.running = true;
    rt.dev.emit(f('question_answered', { actionId: 'q-19', args: { answers: [{ index: 0, text: 'A' }] } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(card.interact, 'resolved', '作答帧必须闭环挂起卡');
    // 续跑段过程帧：终态闸门必须已清零——旧实现全丢（本场景的回归断言核心）
    rt.dev.emit(f('reason', { text: 'resumed thinking' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 'r19', toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'r19', toolName: 'bash', text: 'ok', durationMs: 5 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'resumed body' }), rt.hooks);
    await rt.clock.tick(200);
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'processing', '续跑段必须进入运行态（running 恢复）');
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'r19'),
        '续跑段工具卡不得被终态闸门误丢');
    assert.ok(aiTextOf(tail).includes('resumed body'), '续跑段正文不得被终态闸门误丢');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '续跑段 done 必须收口');
});

/* S20 孤儿 loading 盖子（2026-11-27 用户实机报障「任务都执行结束了，移动端进入
   任务的时候消息顶部还展示正在执行中」真因）：closeBatch 旧实现按全局
   state.batchId 找盖子且 `if (!state.batchOpen) return`——回放 done 分支收口后
   迟到过程帧重开的盖子、切轮/收口错位产生的失配盖子永远无人认领，status=loading
   + startedAt>0 → batchLabel 每秒刷「正在执行中 · Ns」。修复口径：closeBatch 按
   【尾条自身全部 loading 盖子实体】收口（成员按盖子 id 统计），终态收口点再补扫。
   ① 回放：done 之后迟到过程帧 + 下一轮 user 切轮（含空尾条丢弃分支），任何一轮
      都不得残留 loading 盖子；② live：done 收口后残留盖子必须被兜底扫描收敛；
   ③ 运行中批次绝不被误收（closeBatch 只在边界调用，活批次照常计时）。 */
await scenario('S20 孤儿盖子：done/切轮后任何消息不得残留「正在执行中」计时头', async () => {
    // ① 回放形态：done 后迟到过程帧（forwarder 后台帧落盘）+ 后续新轮
    const sid = 'work-s20';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-20', ...(extra || {}) });
    [
        f('user', { text: 'Q20' }),
        f('reason', { text: 'think 20' }),
        f('action_start', { actionId: 't20', toolName: 'read', args: { file_path: 'a.ts' } }),
        f('action_end', { actionId: 't20', toolName: 'read', text: 'ok', durationMs: 3 }),
        f('text', { text: 'body 20' }),
        f('done', {}),
        // done 之后迟到的过程帧：旧实现 closeBatch 已置 batchOpen=false，
        // 这些帧经 ensureProcessBatch 重开盖子；若切轮走空尾条丢弃分支（不 reset），
        // 盖子与 state.batchId 失配成孤儿——本场景钉死收口后零 loading 盖子
        f('action_batch', { batchSize: 2 }),
        f('reason', { text: 'late background reasoning' }),
        f('user', { text: 'Q20-next' }),
        f('reason', { text: 'think next' }),
        f('text', { text: 'body next' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(2000);
    // 【首屏 rounds=1 · 2026-12-12】首屏只有最后一轮，轮1 必须由用户翻页带回来。
    rt.api.loadEarlier(sid);
    await rt.clock.tick(1000);
    const allAi = rt.conv.messages.filter((m) => m.role === 'ai');
    assert.ok(allAi.length >= 2, '两轮 AI 消息都必须回放出来');
    allAi.forEach((m, i) => {
        assert.equal(m.status, 'done', '回放轮 ' + i + ' 必须收口');
        const lids = m.blocks.filter((b) => b.kind === 'batch' && b.status === 'loading');
        assert.equal(lids.length, 0, '回放轮 ' + i + ' 不得残留 loading 盖子（「正在执行中」计时真因）');
        m.blocks.filter((b) => b.kind === 'batch').forEach((b) => {
            assert.equal(b.startedAt, 0, '收口盖子不得保留计时起点');
        });
    });
    assert.ok(allAi[0].blocks.some((b) => b.kind === 'tool'), '过程轨迹不得被收口误丢');

    // ② live 形态·真失配链（旧实现实锤复现）：done 收口已置 batchOpen=false，
    //    迟到过程帧经 ensureProcessBatch 重开盖子后，若该帧后续处理在真机抛异常
    //    （safeConsumeFrame 帧级隔离吞掉），state.batchId 指向的盖子已 push 但
    //    state 与消息实体就此错位；下一轮 closeBatch 按 state.batchId 找不到/
    //    收错盖子 → 孤儿 loading 盖子每秒刷「正在执行中」。这里用「done 后迟到
    //    reason 帧开盖 + 立即新轮 user（空尾条不 reset）」构造同构失配。
    const sid2 = 'work-s20b';
    const rt2 = await makeRuntime({ sessionId: sid2 });
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sid2, runId: 'run-20b', ...(extra || {}) });
    rt2.dev.running = true;
    rt2.api.setActive(sid2);
    await rt2.clock.tick(50);
    rt2.dev.emit(g('user', { text: 'Q20b' }), rt2.hooks);
    rt2.dev.emit(g('reason', { text: 'think b' }), rt2.hooks);
    rt2.dev.emit(g('text', { text: 'body b' }), rt2.hooks);
    await rt2.clock.tick(200);
    rt2.dev.running = false;
    rt2.dev.emit(g('done', {}), rt2.hooks);
    await drainMicrotasks();
    let tail2 = lastAi(rt2.conv);
    assert.equal(tail2.status, 'done', 'live done 必须收口');
    // done 后迟到 reason：runSettled 闸门应丢弃；但【绕过闸门的失配盖子】
    // （历史版本/异常路径产物）直接注入实体模拟：state.batchId 不指向它
    const orphan = {
        id: 'orphan-lid', kind: 'batch', label: '正在执行中', icon: 'bars',
        args: '', body: '', preview: '', status: 'loading', duration: '',
        startedAt: rt2.clock.now() - 5000, failed: false, process: true,
        batchId: 'orphan-lid', batchCollapsed: false, batchCount: 0,
        actionId: '', agentName: '', thoughtTime: '', rowOpen: false,
        interact: '', submitting: false, submitError: '', changes: [],
        imageUrls: [], meta: '',
    };
    tail2.blocks.unshift(orphan);
    // 新轮 user + 过程 + done：closeBatch 必须按【盖子实体】把孤儿一并收掉
    //（旧实现只认 state.batchId → 孤儿永存，本断言在旧代码上 FAIL）
    rt2.dev.running = true;
    rt2.dev.emit(g('user', { text: 'Q20b-next' }), rt2.hooks);
    rt2.dev.emit(g('reason', { text: 'think next b' }), rt2.hooks);
    rt2.dev.emit(g('text', { text: 'body next b' }), rt2.hooks);
    await rt2.clock.tick(200);
    rt2.dev.running = false;
    rt2.dev.emit(g('done', {}), rt2.hooks);
    await drainMicrotasks();
    const prevRound = rt2.conv.messages.filter((m) => m.role === 'ai')[0];
    const orphanAfter = prevRound.blocks.find((b) => b.id === 'orphan-lid');
    // 新口径（2026-11-27 二轮）：零成员孤儿盖子直接被清除（「已处理」空壳也不留），
    // 有成员的必须定格——两种形态都不允许残留 loading/计时
    assert.ok(orphanAfter == null || (orphanAfter.status !== 'loading' && orphanAfter.startedAt === 0),
        '失配孤儿盖子必须被终态收口链收敛或清除（旧实现按 state.batchId 找不到 → 每秒刷「正在执行中」）');
    // 终态后的 file_changes（run 级最后信号）兜底扫描同样收敛（双保险）
    const orphan2 = { ...orphan, id: 'orphan-lid-2', batchId: 'orphan-lid-2', status: 'loading', startedAt: rt2.clock.now() - 3000 };
    lastAi(rt2.conv).blocks.unshift(orphan2);
    rt2.dev.emit(g('file_changes', { args: { files: [{ path: 'a.ts', changeType: 'MODIFIED', additions: 1, deletions: 0 }] } }), rt2.hooks);
    await rt2.clock.tick(100);
    const orphan2After = lastAi(rt2.conv).blocks.find((b) => b.id === 'orphan-lid-2');
    assert.ok(orphan2After == null || (orphan2After.status !== 'loading' && orphan2After.startedAt === 0),
        '终态兜底扫描必须收敛或清除失配孤儿盖子（不得每秒刷「正在执行中」）');

    // ③ 运行中不误收：新轮开批后盖子必须保持 loading + 计时起点
    rt2.dev.running = true;
    rt2.dev.emit(g('user', { text: 'Q20c' }), rt2.hooks);
    rt2.dev.emit(g('reason', { text: 'live think c' }), rt2.hooks);
    await rt2.clock.tick(100);
    const tail3 = lastAi(rt2.conv);
    assert.ok(tail3.blocks.some((b) => b.kind === 'batch' && b.status === 'loading' && b.startedAt > 0),
        '运行中批次盖子必须保持 loading + 计时（收口修复不得误杀活批次）');
    rt2.dev.emit(g('text', { text: 'body c' }), rt2.hooks);
    rt2.dev.running = false;
    rt2.dev.emit(g('done', {}), rt2.hooks);
    await drainMicrotasks();
    const tail4 = lastAi(rt2.conv);
    assert.equal(tail4.status, 'done', '新轮 done 必须收口');
    assert.ok(tail4.blocks.filter((b) => b.kind === 'batch').every((b) => b.status !== 'loading' && b.startedAt === 0),
        '新轮收口后盖子必须全部定格');
});

/* S21 空壳「已处理」盖子 + 回填后 Compact（2026-11-27 用户截图报障「第一条消息
   只有个已处理，是没收入总体折叠还是多的」）：
   ① 零成员批次收口后不得残留「已处理」空壳行（没有任何可展开内容）；
   ② 回放收口时正文块丢失（投毒帧吞 text 段）→ fillMissingFinalText 回填后
      必须重建 Compact：摘要头在、compactOpen=false、正文可见，而不是孤零零盖子。 */
await scenario('S21 空壳已处理盖子清除 + 正文回填后重建整轮 Compact', async () => {
    // ① 零成员盖子：reason_start 开盖后帧异常，成员没挂上，收口只剩「已处理」空壳
    const sid = 'work-s21';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-21', ...(extra || {}) });
    const poisonReason = { type: 'reason', sessionId: sid, runId: 'run-21', eventSeq: s++ };
    // 开盖（ensureProcessBatch）后消费抛异常：盖子已 push、成员未挂 → 零成员盖子
    Object.defineProperty(poisonReason, 'text', { get() { throw new Error('uts-cast-throw'); }, configurable: true });
    [
        f('user', { text: 'Q21' }),
        poisonReason,
        f('text', { text: 'answer 21' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(800);
    const ais21 = rt.conv.messages.filter((m) => m.role === 'ai');
    ais21.forEach((m) => {
        if (m.status !== 'done' && m.status !== 'stopped') return;
        m.blocks.filter((b) => b.kind === 'batch').forEach((b) => {
            const members = m.blocks.filter((x) => x.kind !== 'batch' && x.batchId === b.id).length;
            assert.ok(members > 0, '终态消息不得残留零成员「已处理」空壳盖子（用户截图第一行形态）');
        });
    });

    // ② 正文块丢失轮：投毒 text 帧（appendFinalText 前抛）→ msg.text 空 →
    //    收口摘要在但正文空；fillMissingFinalText 回填后必须 compactOpen=false 且正文可见
    const sid2 = 'work-s21b';
    const rt2 = await makeRuntime({ sessionId: sid2 });
    const origRequest2 = rt2.dev.request;
    rt2.dev.request = async (method, apiPath, query, body, root) => {
        if (apiPath === '/web/chat/messages') {
            return { code: 200, data: [{ role: 'USER', content: 'Q21b' }, { role: 'ASSISTANT', content: 'backfilled body 21b' }] };
        }
        return origRequest2(method, apiPath, query, body, root);
    };
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sid2, runId: 'run-21b', ...(extra || {}) });
    const poisonText = { type: 'text', sessionId: sid2, runId: 'run-21b', eventSeq: s2++ };
    Object.defineProperty(poisonText, 'text', { get() { throw new Error('uts-cast-throw'); }, configurable: true });
    [
        g('user', { text: 'Q21b' }),
        g('reason', { text: 'think 21b' }),
        g('action_start', { actionId: 't21b', toolName: 'read', args: { file_path: 'a.ts' } }),
        g('action_end', { actionId: 't21b', toolName: 'read', text: 'ok', durationMs: 3 }),
        poisonText,
        g('done', {}),
    ].forEach((fr) => rt2.dev.append(fr));
    rt2.api.setActive(sid2);
    await rt2.clock.tick(2500);
    const filled = rt2.conv.messages.filter((m) => m.role === 'ai').find((m) => m.text.includes('backfilled body 21b'));
    assert.ok(filled != null, '空正文轮必须从快照回填最终正文（S14 契约保持）');
    assert.ok(filled.summary.length > 0, '回填后必须有整轮摘要头（不是孤零零盖子）');
    assert.equal(filled.compactOpen, false, '回填后整轮 Compact 必须处于折叠态（过程收进总体折叠）');
    assert.ok(filled.counts.tools >= 1, '回填后 counts 必须按 blocks 真实计数（工具 ≥1）');
    assert.ok(!filled.blocks.some((b) => b.kind === 'text' && b.body === 'backfilled body 21b'),
        '与最终正文同文的过程 text 段必须移除（不得渲染两遍）');
});

/* S22 压缩分隔线 PC 对齐（2026-11-27 报障「压缩显示和 PC 端不一致」
   + 2026-11-28 报障「整批没有把压缩的提示收缩，应在对应批次里」）：
   context_compacted 帧必须落成专用 compacted 分隔线块（PC .context-compacted-divider），
   而不是 notice 工具行：①批次成员——加入当前运行批次（不再先收口盖子切成孤行）；
   ②明细='before → after'（仅数据字段不上屏）；③process=true + batchId=盖子 id
   （随批次收口折叠、随整轮 Compact 收起，PC PROCESS_SELECTOR 同口径）。 */
await scenario('S22 context_compacted 分隔线：入批折叠 + 明细投影 + Compact 收起', async () => {
    const sid = 'work-s22';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-22', ...(extra || {}) });
    [
        f('user', { text: 'Q22' }),
        f('reason', { text: 'think 22' }),
        f('action_start', { actionId: 't22', toolName: 'read', args: { file_path: 'a.ts' } }),
        f('action_end', { actionId: 't22', toolName: 'read', text: 'ok', durationMs: 3 }),
        f('context_compacted', { args: { beforeMessages: 120, afterMessages: 32 } }),
        f('text', { text: 'answer after compaction' }),
        f('done', {}),
    ].forEach((fr) => rt.dev.append(fr));
    rt.api.setActive(sid);
    await rt.clock.tick(800);
    const ai = rt.conv.messages.filter((m) => m.role === 'ai').pop();
    const ccd = ai.blocks.find((b) => b.kind === 'compacted');
    assert.ok(ccd != null, 'context_compacted 必须落成 compacted 分隔线块（不是 notice 工具行）');
    assert.equal(ccd.compactDetail, '120 → 32', '明细必须是 beforeMessages → afterMessages 投影（仅数据字段，不上屏——PC data-detail/title 同口径）');
    // sim 的 i18n 桩恒回显 key：这里锁「取词键必须是 PC 同源 chat.context_compacted」，
    // 12 语言译文与 PC locales 逐语言同值由 verify-mobile-fixes 20b 静态断言保证
    assert.equal(ccd.label, 'chat.context_compacted', '可见文案必须取 PC 同源词条键 chat.context_compacted（不得自造 segment 键）');
    assert.equal(ccd.process, true, '分隔线是过程行：随整轮 Compact 收起（2026-11-28 用户拍板，PC PROCESS_SELECTOR 同口径）');
    assert.ok(ccd.batchId.length > 0, '分隔线必须挂在批次盖子下（对应批次里面，而不是和正文同级）');
    const ownerLid = ai.blocks.find((b) => b.kind === 'batch' && b.id === ccd.batchId);
    assert.ok(ownerLid != null && ownerLid.status !== 'loading' && ownerLid.batchCollapsed,
        '轮收口后分隔线所在盖子必须已收口折叠');
    assert.equal(ccd.batchCollapsed, true, '分隔线随批次收口连坐折叠');
    assert.ok(!ai.blocks.some((b) => b.kind === 'notice'), '不得再落 notice 行');
    // 分隔线与压缩前的工具行同批（不再被 closeBatch 切成盖子外孤行）
    const toolRow = ai.blocks.find((b) => b.kind === 'tool');
    assert.ok(toolRow != null && toolRow.batchId === ccd.batchId,
        '压缩前的工具行与分隔线必须同批（帧到达不再先收口盖子）');
    // 收口后 Compact 折叠态：分隔线随过程区一起隐藏（不在 !process 可见集合）
    assert.ok(ai.summary.length > 0 && !ai.compactOpen, '轮收口后应处于 Compact 折叠态');
    assert.ok(!ai.blocks.filter((b) => !b.process).some((b) => b.kind === 'compacted'),
        'Compact 折叠态下分隔线不得再浮在盖子与正文之间（本次报障形态）');
    // 无明细帧（args 缺失）：compactDetail 空串，分隔线仍渲染
    const sid2 = 'work-s22b';
    const rt2 = await makeRuntime({ sessionId: sid2 });
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sid2, runId: 'run-22b', ...(extra || {}) });
    [
        g('user', { text: 'Q22b' }),
        g('context_compacted', {}),
        g('text', { text: 'body 22b' }),
        g('done', {}),
    ].forEach((fr) => rt2.dev.append(fr));
    rt2.api.setActive(sid2);
    await rt2.clock.tick(800);
    const ai2 = rt2.conv.messages.filter((m) => m.role === 'ai').pop();
    const ccd2 = ai2.blocks.find((b) => b.kind === 'compacted');
    assert.ok(ccd2 != null && ccd2.compactDetail === '', 'args 缺失时明细为空串，分隔线仍渲染');
    // 【codereview 回归锁 · 同帧去重】同一压缩事件重复送达（回放+live 双通道重叠）
    // 不得画两条线：尾条末尾已是同明细分隔线（中间只隔已收口盖子）→ 幂等跳过；
    // 中间有真实内容/明细不同 = 真的二次压缩 → 正常新增。
    const sid3 = 'work-s22c';
    const rt3 = await makeRuntime({ sessionId: sid3 });
    let s3 = 1;
    const h = (type, extra) => ({ eventSeq: s3++, type, sessionId: sid3, runId: 'run-22c', ...(extra || {}) });
    [
        h('user', { text: 'Q22c' }),
        h('context_compacted', { args: { beforeMessages: 100, afterMessages: 40 } }),
        h('context_compacted', { args: { beforeMessages: 100, afterMessages: 40 } }),
        h('text', { text: 'between compactions' }),
        h('context_compacted', { args: { beforeMessages: 90, afterMessages: 30 } }),
        h('done', {}),
    ].forEach((fr) => rt3.dev.append(fr));
    rt3.api.setActive(sid3);
    await rt3.clock.tick(800);
    const ai3 = rt3.conv.messages.filter((m) => m.role === 'ai').pop();
    const ccds = ai3.blocks.filter((b) => b.kind === 'compacted');
    assert.equal(ccds.length, 2, '重复压缩帧必须去重（同明细相邻），真实二次压缩正常画线');
    assert.equal(ccds[0].compactDetail, '100 → 40');
    assert.equal(ccds[1].compactDetail, '90 → 30');
    // 【2026-11-28 终态闸门】done 之后迟到的压缩帧一律丢弃：
    // 不得新增分隔线、更不得在终态消息上重开 loading 计时盖子（无人再收口）
    rt3.dev.append(h('context_compacted', { args: { beforeMessages: 80, afterMessages: 20 } }));
    await rt3.clock.tick(300);
    assert.equal(ai3.blocks.filter((b) => b.kind === 'compacted').length, 2,
        '终态后迟到压缩帧必须丢弃（runSettled 闸门）');
    assert.ok(!ai3.blocks.some((b) => b.kind === 'batch' && b.status === 'loading'),
        '迟到压缩帧不得重开计时盖子');
});

/* S23 【2026-11-28 用户报障「移动端问答卡显示与 PC 不一致 + 把卡前的过程和卡后的
   过程统一折叠，PC 是按顺序折叠」】
   真因 ①：question 帧只 closeBatch、不清 state.batchId——续跑段并回同一条 AI 消息后，
   bubble 按 batchId 聚合，卡前/卡后成员可能落同一盖子下被统一折叠（卡夹在中间）。
   修复：建卡处清 state，卡后首个过程帧必开新盖子；卡 process=false 且 bubble 把交互卡
   独立成段（锚点语义 = PC isInteractiveCard）。
   真因 ②：已答回显只把答案原文拼一行灰字；PC 是 .qa-record「我的回答」记录卡
   （题面 + 短标题 + 说明 + 补充 + ✓/—）。修复：resolvedItems 结构化投影
   （questionOptionView / formatQuestionAnswerForRecord 同构）。 */
await scenario('S23 问答卡：卡前/卡后过程分属两个盖子按顺序折叠 + 已答记录卡结构化', async () => {
    const sid = 'work-s23';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-23', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q23' }), rt.hooks);
    rt.dev.emit(f('reason', { text: 'think before ask' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 't23a', toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 't23a', toolName: 'bash', text: 'ok', durationMs: 2 }), rt.hooks);
    // 卡前批次正在运行时到达 question 帧
    rt.dev.emit(f('question', {
        actionId: 'q-23', toolName: 'ask_user',
        args: { questions: [{
            header: '选哪个方案？', detail: '说明文字',
            options: [
                { label: '方案A：最小改动，只动一个文件' },
                { label: '方案B：补齐信号源，根治（推荐）', recommended: true },
                { label: '方案C', description: '模型直接给了说明' },
            ],
        }, { header: '多选哪些？', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] }] },
    }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    const card = tail.blocks.find((b) => b.actionId === 'q-23');
    assert.ok(card != null && card.interact === 'question' && card.process === false, '问答卡必须待答且不进整轮折叠');
    assert.equal(card.batchId, '', '问答卡不得挂在任何批次下（PC isInteractiveCard：永不进成员）');
    // 卡前批次：盖子已收口折叠，卡前两个成员（思考+工具）归属该盖子
    const lids = tail.blocks.filter((b) => b.kind === 'batch');
    assert.equal(lids.length, 1, 'question 帧前只应有一个盖子');
    const beforeLid = lids[0];
    assert.ok(beforeLid.status !== 'loading' && beforeLid.batchCollapsed, '卡前盖子必须已被 closeBatch 收口折叠');
    assert.ok(tail.blocks.filter((b) => b.kind === 'thinking' || b.kind === 'tool').every((b) => b.batchId === beforeLid.id),
        '卡前成员必须全部归属卡前盖子');
    // 挂起收口
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    // 桌面端作答（带完整 answers）→ 续跑段过程帧
    rt.dev.running = true;
    rt.dev.emit(f('question_answered', { actionId: 'q-23', args: { answers: [
        { index: 0, text: '方案B：补齐信号源，根治（推荐）', custom: false },
        { index: 1, text: 'X、Y', texts: ['X', 'Y'] },
    ] } }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    const resolved = tail.blocks.find((b) => b.actionId === 'q-23');
    assert.equal(resolved.interact, 'resolved', '作答帧必须闭环挂起卡');
    // 记录卡结构化投影（PC .qa-record 口径）
    assert.equal(resolved.resolvedItems.length, 2, '记录行数必须等于题数');
    const r0 = resolved.resolvedItems[0];
    assert.equal(r0.header, '选哪个方案？', '记录行必须带题面');
    assert.equal(r0.skipped, false);
    // PC splitQuestionLabel 口径：按最靠前的合格分隔点「：」劈出「方案B」（3 码点 ≥ 下限 2），
    // 标题合格就不从说明里 lift；说明末尾「（推荐）」剥掉（推荐只由胶囊表达一次）
    assert.equal(r0.title, '方案B', '长 label 必须按「：」拆出短标题（PC 同口径，不 lift 合格标题）');
    assert.equal(r0.supplement, '', '无补充时为空');
    assert.equal(r0.desc, '补齐信号源，根治', '拆出的说明必须保留，且末尾「（推荐）」剥除（与推荐胶囊去重）');
    const r1 = resolved.resolvedItems[1];
    assert.equal(r1.header, '多选哪些？');
    assert.equal(r1.title, 'X、Y', '多选记录：texts 逐项反查短标题以「、」连接');
    // 【分段折叠核心断言】续跑段过程帧必须开【新盖子】，与卡前盖子不同 id
    rt.dev.emit(f('reason', { text: 'think after ask' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 't23b', toolName: 'bash', args: { command: 'pwd' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 't23b', toolName: 'bash', text: 'ok', durationMs: 1 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'final body 23' }), rt.hooks);
    await rt.clock.tick(200);
    tail = lastAi(rt.conv);
    const lids2 = tail.blocks.filter((b) => b.kind === 'batch');
    if (lids2.length !== 2) {
        console.log('S23 DEBUG all msgs:', JSON.stringify(rt.conv.messages.map((m) => ({ id: m.id, role: m.role, status: m.status, blocks: m.blocks.map((b) => b.kind + ':' + (b.actionId || b.batchId)) })), null, 0));
    }
    // 【同一气泡 · PC 锚点语义】续跑段必须并回卡所在的那条 AI 消息，不得另起新消息
    // （否则视觉上是「上条盖子 → 卡 → 下条盖子」三段竖排，正是用户截图形态）
    const aiMsgs = rt.conv.messages.filter((m) => m.role === 'ai');
    assert.equal(aiMsgs.length, 1, '挂起续跑段必须并回卡所在尾条（同一条 AI 消息内按锚点分段，PC 同款）');
    assert.equal(tail.blocks.indexOf(resolved) >= 0, true, '已答卡必须仍在续跑段所在的同一条消息里');
    assert.equal(lids2.length, 2, '卡后过程帧必须开新盖子（卡前/卡后两个盖子按顺序各自折叠）');
    const afterLid = lids2[1];
    assert.notEqual(afterLid.id, beforeLid.id, '卡后盖子必须是新 batchId，不得并回卡前盖子');
    const afterTool = tail.blocks.find((b) => b.kind === 'tool' && b.actionId === 't23b');
    assert.ok(afterTool != null && afterTool.batchId === afterLid.id, '续跑段工具行必须归属卡后新盖子');
    // blocks 时序：卡前盖子 → 卡前成员 → 卡 → 卡后盖子 → 卡后成员（卡留在原位，PC 锚点语义）
    const iBefore = tail.blocks.indexOf(beforeLid), iCard = tail.blocks.indexOf(resolved), iAfter = tail.blocks.indexOf(afterLid);
    assert.ok(iBefore < iCard && iCard < iAfter, '时序必须为：卡前盖子 → 卡 → 卡后盖子（不得把卡搬走或统一折叠）');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '续跑段 done 必须收口');
    // 整轮 Compact 折叠态：卡常驻（process=false），两个盖子都收口
    assert.ok(tail.summary.length > 0 && !tail.compactOpen, '收口后处于 Compact 折叠态');
    assert.ok(tail.blocks.filter((b) => b.kind === 'batch').every((b) => b.status !== 'loading' && b.batchCollapsed),
        '两个盖子必须都已收口折叠');
    // 【回归 · 跳过态】skipped 题 → 记录行 skipped=true（UI 显示「已跳过」—）
    rt.dev.emit(f('user', { text: 'Q23b' }), rt.hooks);
    rt.dev.emit(f('reason', { text: 'think 23b' }), rt.hooks);
    rt.dev.emit(f('question', { actionId: 'q-23b', toolName: 'ask_user', args: { questions: [{ header: '跳过我', options: [{ label: 'A' }] }] } }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('question_answered', { actionId: 'q-23b', args: { answers: [{ index: 0, text: '', skipped: true }] } }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    const sk = tail.blocks.find((b) => b.actionId === 'q-23b');
    assert.ok(sk != null && sk.interact === 'resolved' && sk.resolvedItems.length === 1 && sk.resolvedItems[0].skipped === true,
        'skipped 题必须落 skipped 记录行（UI 渲染「已跳过」）');
});

/* S24 【2026-11-28 code review · 续跑并回尾条的三个漏洞】
   ① 挂起前正文丢失：挂起收口 promoteLastTextSegment 已把最后一段正文提升为 msg.text 并
      从 blocks 移除；翻回 processing 后续跑收口再提升 blocks 里最后一段并覆写 msg.text，
      挂起前的回答被顶掉。修复：翻回时把挂起前正文还原成 text 段块插回卡【之前】。
   ② 卡后首个 text delta 被丢：question 帧不是 processKind、不收口正文段，续跑首个 text 帧
      复用 textKey 指向【已被提升移除】的卡前段 → blockOf 为 null 直接 return。修复：question
      帧与闭环两处都清 textKey / closeTextSegment。
   ③ 竞态孤儿盖子：内核「作答即广播 question_answered」，帧可先于 HTTP 响应到达并开出
      【新盖子】；resolveInteract(onOk) 若无条件清 state.batchId/batchOpen，新盖子成孤儿
      （永久「正在执行中」）。修复：尾条仍有 loading 盖子 = 续跑已开跑，不动 state。 */
await scenario('S24 问答续跑：挂起前正文保留 + 卡后首 delta 不丢 + 作答帧先于 HTTP 响应不留孤儿盖子', async () => {
    const sid = 'work-s24';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-24', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q24' }), rt.hooks);
    // 挂起前已有一段完整回答（提问前正文）
    rt.dev.emit(f('text', { text: 'answer before ask' }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('question', { actionId: 'q-24', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rt.hooks);
    await drainMicrotasks();
    const fillCalls0 = rt.dev.requests.filter((r) => r.path === '/web/chat/messages').length;
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '挂起收口必须落终态');
    /* 【2026-11-28 用户报障「问答卡会在上个正文上面」契约反转】卡后无正文时，卡前正文
       不再提升为 msg.text（模板把 msg.text 画在过程区之后 → 卡压正文）。留在过程区原位。 */
    assert.equal(tail.text, '', '挂起收口：卡后无正文时不得把卡前正文提升为最终正文（否则画到卡下面）');
    const card = tail.blocks.find((b) => b.actionId === 'q-24');
    assert.ok(card != null && card.interact === 'question', '挂起卡必须待答');
    const preSeg = tail.blocks.find((b) => b.kind === 'text' && b.body === 'answer before ask');
    assert.ok(preSeg != null, '卡前正文必须留在过程区（按原时序渲染在卡上方）');
    assert.ok(tail.blocks.indexOf(preSeg) < tail.blocks.indexOf(card), '过程区时序：正文段 → 卡');
    assert.ok(preSeg.process === true, '卡前正文是过程段（随 Compact 折叠，与 PC 同口径）');
    // 挂起轮无最终正文 → compactTurn 不折叠（桌面：停止/挂起且无正文不生成整轮摘要），
    // 过程区展开：卡前回答在等待期间必须可见，不得被藏进折叠区
    assert.equal(tail.summary, '', '挂起且无最终正文：不生成整轮折叠');
    assert.deepEqual(renderOrder(tail, !tail.compactOpen && tail.summary.length > 0), ['TEXT:answer before ask', 'CARD:question'],
        '模板垂直顺序：正文在上、卡在下；不得出现「卡 → FINAL:卡前正文」');

    // ② 他端作答（帧路径）→ 续跑首个过程帧开新盖子 → 续跑正文
    rt.dev.running = true;
    rt.dev.emit(f('question_answered', { actionId: 'q-24', args: { answers: [{ index: 0, text: 'A' }] } }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'processing', '续跑段并回卡所在尾条');
    assert.equal(tail.text, '', '翻回 processing 必须清掉 msg.text（否则同一段正文画两遍）');
    const restored = tail.blocks.filter((b) => b.kind === 'text' && b.body === 'answer before ask');
    assert.equal(restored.length, 1, '卡前正文段恰好一份（段仍在原位时不得重复插回）');
    assert.ok(tail.blocks.indexOf(restored[0]) < tail.blocks.indexOf(card), '卡前正文段必须在卡【之前】（时序：回答 → 提问）');
    assert.deepEqual(renderOrder(tail, false), ['TEXT:answer before ask', 'CARD:resolved'],
        '模板垂直顺序（续跑中）：正文在上、卡在下，且正文不得重复');
    const fillCalls1 = rt.dev.requests.filter((r) => r.path === '/web/chat/messages').length;
    assert.equal(fillCalls1, fillCalls0, 'msg.text 为空是预期态（锚点判定未提升），挂起/续跑期间不得向快照回填卡前正文');
    // 续跑段：工具 + 正文。首 delta 绝不能因 textKey 指向已移除段而被丢
    rt.dev.emit(f('reason', { text: 'think after' }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 't24', toolName: 'bash', text: 'ok', durationMs: 1 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'answer after ask' }), rt.hooks);
    await rt.clock.tick(200);
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '续跑段 done 必须收口');
    assert.equal(tail.text, 'answer after ask', '最终正文必须是续跑段新正文');
    const kept = tail.blocks.filter((b) => b.kind === 'text');
    assert.ok(kept.some((b) => b.body === 'answer before ask'), '挂起前回答必须留在过程区（随 Compact 折叠），不得被顶掉');
    assert.ok(!kept.some((b) => b.body === 'answer after ask'), '最终正文不得在过程区重复渲染');
    assert.ok(kept.every((b) => b.body === 'answer before ask'), '卡后首 delta 不得拼进卡前段（textKey 残留）');
    assert.ok(tail.counts.texts >= 1, '卡前正文段计入 texts（Compact chips）');
    assert.ok(tail.blocks.filter((b) => b.kind === 'batch').every((b) => b.status !== 'loading' && b.batchCollapsed),
        '续跑段盖子必须随 done 收口折叠');
});

await scenario('S24b 本端作答：question_answered 帧先于 HTTP 响应到达，新盖子不得被 resolveInteract 清成孤儿', async () => {
    const sid = 'work-s24b';
    const rt = await makeRuntime({ sessionId: sid, latency: 400 });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-24b', ...(extra || {}) });
    rt.dev.running = true;
    // 与 S6b 同款搭建：先 append user 帧，setActive 的回放链路（延迟 400ms）消费它
    rt.dev.append(f('user', { text: 'Q24b' }));
    rt.api.setActive(sid);
    await rt.clock.tick(1600); // 首屏完成、running 接流、看门狗已武装
    rt.dev.emit(f('question', { actionId: 'q-24b', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rt.hooks);
    await drainMicrotasks();
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.ok(tail != null, '回放后必须已有 AI 尾条');
    const card = tail.blocks.find((b) => b.actionId === 'q-24b');
    assert.ok(card != null && card.interact === 'question', '挂起卡必须待答');
    // 本端选 A 并提交（HTTP 延迟 400ms，onOk 尚未回调）
    rt.api.setQuestionAnswer(sid, card.actionId, 0, { index: 0, text: 'A', selectedLabel: 'A', selectedLabels: [], supplement: '', skipped: false, custom: false, answered: true });
    rt.api.answerQuestion(sid, card.actionId);
    assert.equal(card.submitting, true, '提交中');
    // 内核「作答即广播」+ spawn_resume 立刻吐帧：帧先于 HTTP 响应到达
    rt.dev.running = true;
    rt.dev.emit(f('question_answered', { actionId: 'q-24b', args: { answers: [{ index: 0, text: 'A' }] } }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('reason', { text: 'resume think' }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    const openLid = tail.blocks.find((b) => b.kind === 'batch' && b.status === 'loading');
    assert.ok(openLid != null, '续跑首个过程帧必须开新盖子（此时 HTTP 响应未回）');
    const resumeTool = 't-24b';
    rt.dev.emit(f('action_start', { actionId: resumeTool, toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
    await drainMicrotasks();
    // HTTP 响应回来 → resolveInteract(onOk)：不得把新盖子的 state 清掉
    await rt.clock.tick(600);
    tail = lastAi(rt.conv);
    assert.equal(card.interact, 'resolved', '本端作答成功后卡必须闭环');
    const afterTool = tail.blocks.find((b) => b.actionId === resumeTool);
    assert.ok(afterTool != null && afterTool.batchId === openLid.id, '新盖子之后的成员必须归属该新盖子（state 未被清）');
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    const lid = tail.blocks.find((b) => b.id === openLid.id);
    assert.ok(lid != null && lid.status !== 'loading' && lid.batchCollapsed,
        '续跑 done 必须能收口新盖子（孤儿盖子 = 永久「正在执行中」）');
});

await scenario('S25 电脑新建任务：内核列表变更提示 → 手机侧栏去抖重拉，新任务出现在列表', async () => {
    const sid = 'work-s25';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    assert.equal(rt.api.conversations.value.length, 1, '初始只有本会话');
    const listCalls0 = rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').length;
    // 电脑端新建任务：内核落盘 → /web/chat/sessions 多一行 → 广播 session_list_changed(created)
    rt.dev.sessionRows = [
        { sessionId: 'work-pcnew', label: 'PC 新建的任务', time: rt.clock.now() + 1 },
        { sessionId: sid, label: 'sim', time: rt.clock.now() },
    ];
    rt.hooks.listChanged('created');
    // 去抖 400ms 内不拉；连发多帧（新建→改名）也只登记 pending
    rt.hooks.listChanged('renamed');
    const listCallsDuringDebounce = rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').length;
    assert.equal(listCallsDuringDebounce, listCalls0, '去抖窗口内不得发起列表请求');
    await rt.clock.tick(450);
    await drainMicrotasks();
    const ids = rt.api.conversations.value.map((c) => c.id);
    assert.ok(ids.includes('work-pcnew'), '提示后侧栏列表必须出现电脑新建的任务（用户报障：「电脑新建任务，侧栏不刷新」）');
    assert.equal(rt.api.conversations.value.length, 2, '本会话仍在列表');
    const listCalls1 = rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').length;
    assert.ok(listCalls1 > listCalls0, '去抖窗口结束后必须重拉一次');
    // 改名提示：标题必须跟着更新。
    rt.dev.sessionRows = [
        { sessionId: 'work-pcnew', label: 'PC 新建的任务（改名后）', time: rt.clock.now() + 2 },
        { sessionId: sid, label: 'sim', time: rt.clock.now() },
    ];
    rt.hooks.listChanged('renamed');
    await rt.clock.tick(450);
    await drainMicrotasks();
    const listCalls2 = rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').length;
    assert.ok(listCalls2 > listCalls1, '改名提示后必须重拉一次');
    assert.equal(rt.api.conversations.value.find((c) => c.id === 'work-pcnew').title, 'PC 新建的任务（改名后）', '改名提示后标题必须更新');
    // 删除：电脑删掉该任务 → 提示 deleted → 列表摘除
    rt.dev.sessionRows = [{ sessionId: sid, label: 'sim', time: rt.clock.now() }];
    rt.hooks.listChanged('deleted');
    await rt.clock.tick(450);
    await drainMicrotasks();
    assert.ok(!rt.api.conversations.value.some((c) => c.id === 'work-pcnew'), '删除提示后侧栏必须摘掉已删任务');
});

/* S26-PROBE 渲染层探针（2026-11-28 用户报障「问答卡会在上个正文上面」）：
   S23/S24 只断言 blocks 数组时序，从未断言【模板垂直顺序】。这里复刻
   app-chat-bubble.uvue 模板的分段/过滤规则（segments / visibleBlocks / changesBlocks），
   把真实 hook 产出的消息投影成「用户自上而下看到的行序」。 */
function renderOrder(m, collapsed) {
    // 报错轮（hasFatal）：变更卡不钉尾，留在过程区原时序位（与 app-chat-bubble.uvue 同口径）
    const hasFatal = m.blocks.some((b) => b.kind === 'error');
    const visible = m.blocks.filter((b) => {
        if (!hasFatal && (b.args === 'fileChanges' || b.changes.length > 0)) return false;
        if (collapsed) return !b.process;
        return b.kind === 'batch' || b.kind === 'agent' || !(m.blocks.some((h) => h.kind === 'batch' && h.id === b.batchId && h.batchCollapsed));
    });
    const out = [];
    visible.forEach((b) => {
        if (b.interact.length > 0) { out.push('CARD:' + b.interact); return; }
        if (b.args === 'fileChanges' || b.changes.length > 0) { out.push('CHANGES:' + (b.changes.length)); return; }
        if (b.kind === 'batch') { out.push('LID:' + (b.batchCollapsed ? 'closed' : 'open')); return; }
        if (b.kind === 'text') { out.push('TEXT:' + b.body); return; }
        out.push(b.kind);
    });
    if (!hasFatal && m.blocks.some((b) => b.args === 'fileChanges' || b.changes.length > 0)) {
        m.blocks.filter((b) => b.args === 'fileChanges' || b.changes.length > 0).forEach((b) => out.push('CHANGES:' + b.changes.length));
    }
    if (!m.thinking && m.text.length > 0) out.push('FINAL:' + m.text);
    return out;
}
await scenario('S26 问答卡垂直顺序：卡不得压在上一个正文上面（实时挂起/续跑/历史回放三路径）', async () => {
    const collapsedOf = (m) => !m.compactOpen && m.summary.length > 0;
    const sid = 'work-s26p';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-26', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q26' }), rt.hooks);
    rt.dev.emit(f('text', { text: 'PRE' }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('question', { actionId: 'q-26', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rt.hooks);
    await drainMicrotasks();
    assert.deepEqual(renderOrder(lastAi(rt.conv), false), ['TEXT:PRE', 'CARD:question'], '挂起中：正文在上、卡在下');
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.deepEqual(renderOrder(tail, collapsedOf(tail)), ['TEXT:PRE', 'CARD:question'],
        '挂起收口：折叠态过程区展开时正文仍在卡上方；不得出现「卡 → FINAL:PRE」');
    // 挂起轮无正文 → compactTurn 生成 suspended 摘要折叠；折叠态下过程区整体收起，只常驻卡
    if (collapsedOf(tail)) {
        const folded = renderOrder(tail, true);
        assert.ok(folded.indexOf('FINAL:PRE') < 0, '折叠态绝不得把卡前正文以最终正文形态画到卡下面');
    }
    rt.dev.running = true;
    rt.dev.emit(f('question_answered', { actionId: 'q-26', args: { answers: [{ index: 0, text: 'A' }] } }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    const mid = renderOrder(tail, false);
    assert.equal(mid.filter((r) => r === 'TEXT:PRE' || r === 'FINAL:PRE').length, 1, '续跑中：卡前正文恰好渲染一次（不得段+最终正文各画一遍）');
    assert.ok(mid.indexOf('CARD:resolved') > mid.indexOf('TEXT:PRE'), '续跑中：卡在卡前正文之下');
    rt.dev.emit(f('text', { text: 'POST' }), rt.hooks);
    await rt.clock.tick(200);
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.deepEqual(renderOrder(tail, collapsedOf(tail)), ['CARD:resolved', 'FINAL:POST'],
        '续跑收口折叠态：卡前正文随过程区折叠，最终正文=卡后新正文（在卡下方，时序正确）');
    // 复现变体 B：手机【打开已完成历史】（replay 路径，用户实机最常见形态）
    const sidB = 'work-s26b';
    const rtB = await makeRuntime({ sessionId: sidB, latency: 0 });
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sidB, runId: 'run-26b', ...(extra || {}) });
    rtB.dev.append(g('user', { text: 'Q26b' }), rtB.hooks);
    rtB.dev.append(g('text', { text: 'PRE-B' }), rtB.hooks);
    rtB.dev.append(g('question', { actionId: 'q-26b', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] } }), rtB.hooks);
    rtB.dev.append(g('done', { suspended: true }), rtB.hooks);
    rtB.api.setActive(sidB);
    await rtB.clock.tick(300);
    await drainMicrotasks();
    const tailB = lastAi(rtB.conv);
    assert.equal(tailB.status, 'done', '历史回放尾条必须收口');
    assert.equal(tailB.text, '', '历史回放：卡后无正文时不得把卡前正文提升为 msg.text');
    const histFolded = renderOrder(tailB, true);
    assert.ok(histFolded.indexOf('FINAL:PRE-B') < 0, '历史折叠态：不得出现「已答卡 → 卡前正文」（用户实机报障形态）');
    const fillCallsB = rtB.dev.requests.filter((r) => r.path === '/web/chat/messages').length;
    // 首屏打开可能因 replay 缺正文走一次快照降级探针（rebuildHistory）；收口后不得再为「预期态空正文」补拉
    assert.ok(fillCallsB <= 1, '历史回放：预期态空正文不得触发快照回填（至多首屏一次降级探针），实际 ' + fillCallsB);
    // 变体 C：历史里「卡已答 + 续跑有新正文」——卡前旧正文随过程区折叠，最终正文=卡后新正文
    const sidC = 'work-s26c';
    const rtC = await makeRuntime({ sessionId: sidC, latency: 0 });
    let s3 = 1;
    const h = (type, extra) => ({ eventSeq: s3++, type, sessionId: sidC, runId: 'run-26c', ...(extra || {}) });
    rtC.dev.append(h('user', { text: 'Q26c' }), rtC.hooks);
    rtC.dev.append(h('text', { text: 'PRE-C' }), rtC.hooks);
    rtC.dev.append(h('question', { actionId: 'q-26c', toolName: 'ask_user', args: { questions: [{ header: '选哪个？', options: [{ label: 'A' }] }] } }), rtC.hooks);
    rtC.dev.append(h('question_answered', { actionId: 'q-26c', args: { answers: [{ index: 0, text: 'A' }] } }), rtC.hooks);
    rtC.dev.append(h('text', { text: 'POST-C' }), rtC.hooks);
    rtC.dev.append(h('done', {}), rtC.hooks);
    rtC.api.setActive(sidC);
    await rtC.clock.tick(300);
    await drainMicrotasks();
    const tailC = lastAi(rtC.conv);
    assert.deepEqual(renderOrder(tailC, collapsedOf(tailC)), ['CARD:resolved', 'FINAL:POST-C'], '历史已答+续跑：折叠态只常驻卡 + 卡后新正文');
    const allC = renderOrder(tailC, false);
    assert.ok(allC.indexOf('TEXT:PRE-C') < allC.indexOf('CARD:resolved') && allC.indexOf('CARD:resolved') < allC.indexOf('FINAL:POST-C'),
        '历史展开态完整时序：卡前正文 → 卡 → 卡后正文');
});

/* S26b 【探针补建卡路径】question 帧漏收（挂起时手机没开会话 / 重连补帧已翻过它）：
   回放把卡前正文提升成 msg.text 并收口，随后 pendingQuestion 探针把卡 push 到 blocks
   末尾——旧实现同样画成「卡 → 卡前正文」。修复：补卡前把正文还原为过程段 + 清 msg.text。 */
await scenario('S26b 探针补建卡：卡前正文不得以最终正文形态画到卡下面', async () => {
    const sid = 'work-s26d';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-26d', ...(extra || {}) });
    // 落盘流：user → 正文 → done（无 question 帧：模拟帧漏收）
    rt.dev.append(f('user', { text: 'Q26d' }), rt.hooks);
    rt.dev.append(f('text', { text: 'PRE-D' }), rt.hooks);
    rt.dev.append(f('done', { suspended: true }), rt.hooks);
    // 内核权威态（契约 §3.4 冻结形态：顶层 questions，无 args 包裹）
    rt.dev.pendingQuestion = { actionId: 'q-26d', questions: [{ header: '探针补建的题？', options: [{ label: 'A' }, { label: 'B' }] }] };
    rt.api.setActive(sid);
    await rt.clock.tick(600);
    await drainMicrotasks();
    const tail = lastAi(rt.conv);
    const card = tail.blocks.find((b) => b.actionId === 'q-26d');
    assert.ok(card != null && card.interact === 'question' && card.status === 'warn', '探针必须补建待答卡');
    assert.equal(tail.text, '', '补卡时不得让卡前正文以 msg.text 形态留在卡下面');
    const seg = tail.blocks.find((b) => b.kind === 'text' && b.body === 'PRE-D');
    assert.ok(seg != null, '卡前正文必须还原为过程段');
    assert.ok(tail.blocks.indexOf(seg) < tail.blocks.indexOf(card), '时序：卡前正文段 → 卡');
    assert.deepEqual(renderOrder(tail, !tail.compactOpen && tail.summary.length > 0), ['TEXT:PRE-D', 'CARD:question'],
        '模板垂直顺序：正文在上、卡在下');
    assert.ok(tail.counts.texts >= 1, '还原段计入 texts chip');
    // 幂等：再探一次不重复插段
    rt.dev.pendingQuestion = null; // 他端已答 → 权威 null → 僵尸卡收口
    await rt.clock.tick(100);
    assert.equal(tail.blocks.filter((b) => b.kind === 'text' && b.body === 'PRE-D').length, 1, '卡前正文段恰好一份');
});

/* S27 【2026-11-28 用户报障「报错后移动端显示的消息顺序和 PC 端不一致」】
   PC 报错轮：classifyChildren 对 .chunk-error 命中直接 null → compactBubble 不重排，
   纯按帧时序（… → 正文 → 工具 → 错误，错误恒在最后）。移动端旧实现把错误【前】的
   最后一段正文提升为 msg.text，模板把它画到过程区之后 → 「错误 → 正文」颠倒。
   修复：promoteLastTextSegment / fillMissingFinalText 把错误块当时序锚点（不提升、
   不回填），正文段留在过程区原位。实时 + 历史回放两路径都必须是「正文 → 错误」。 */
await scenario('S27 报错轮顺序：错误块恒在最后，错误前正文不得提升为最终正文画到错误下方', async () => {
    // 路径 A：实时流（手机开着会话）
    const sid = 'work-s27';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-27', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q27' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 'a27', toolName: 'bash', args: { command: 'ls' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a27', toolName: 'bash', text: 'ok', durationMs: 30 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'BODY-A' }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('action_start', { actionId: 'a27b', toolName: 'read', args: { file_path: 'x' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a27b', toolName: 'read', text: 'body', durationMs: 10 }), rt.hooks);
    rt.dev.running = false;
    // 【断言拆分 · code review】旧断言 fillCalls <= 1 无法区分「被锚点拦住」和「恰好只探了一次」。
    // 改为在收口帧【之前】记基线（此时只可能有首屏 setActive 的 replay 降级探针，S26b 同口径），
    // 收口后跨越重试窗的增量必须恒为 0 —— 任何收口后补拉都是错误锚点失效。
    const probesBefore = rt.dev.requests.filter((r) => r.path === '/web/chat/messages').length;
    assert.ok(probesBefore <= 1, '收口前只允许首屏降级探针（至多一次），实际 ' + probesBefore);
    rt.dev.emit(f('error', { text: 'LLM stream timed out: no data received for 150s' }), rt.hooks);
    await drainMicrotasks();
    await rt.clock.tick(2000); // 越过 fillMissingFinalText 的 1.5s 重试窗
    const tail = lastAi(rt.conv);
    assert.equal(tail.status, 'stopped', '错误帧收口为 stopped');
    const err = tail.blocks.find((b) => b.kind === 'error');
    assert.ok(err != null && err.body.indexOf('LLM stream timed out') >= 0, '错误块常驻');
    assert.equal(tail.text, '', '错误前正文不得提升为 msg.text（否则模板画到错误下方）');
    const seg = tail.blocks.find((b) => b.kind === 'text' && b.body === 'BODY-A');
    assert.ok(seg != null, '错误前正文必须留在过程区原时序位');
    assert.ok(tail.blocks.indexOf(seg) < tail.blocks.indexOf(err), 'blocks 时序：正文段 → 错误');
    const order = renderOrder(tail, !tail.compactOpen && tail.summary.length > 0);
    assert.equal(order[order.length - 1], 'error', '模板垂直顺序：错误块恒最后（PC 同款），实际 ' + JSON.stringify(order));
    assert.ok(order.indexOf('TEXT:BODY-A') >= 0 && order.indexOf('TEXT:BODY-A') < order.indexOf('error'),
        '正文在错误上方（展开态可见），实际 ' + JSON.stringify(order));
    assert.ok(order.indexOf('FINAL:') < 0, '不得出现 FINAL:（PC 报错轮无最终正文）');
    const fillAfter = rt.dev.requests.filter((r) => r.path === '/web/chat/messages').length - probesBefore;
    assert.equal(fillAfter, 0, '错误锚点：收口后不得向快照回填错误前正文（收口后增量必须为 0），实际 ' + fillAfter);
    // 路径 B：历史回放（用户手机截图形态：打开已结束会话）
    const sidB = 'work-s27b';
    const rtB = await makeRuntime({ sessionId: sidB, latency: 0 });
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sidB, runId: 'run-27b', ...(extra || {}) });
    rtB.dev.append(g('user', { text: 'Q27b' }), rtB.hooks);
    rtB.dev.append(g('action_start', { actionId: 'b1', toolName: 'bash', args: { command: 'ls' } }), rtB.hooks);
    rtB.dev.append(g('action_end', { actionId: 'b1', toolName: 'bash', text: 'ok', durationMs: 30 }), rtB.hooks);
    rtB.dev.append(g('text', { text: 'BODY-B' }), rtB.hooks);
    rtB.dev.append(g('action_start', { actionId: 'b2', toolName: 'read', args: { file_path: 'y' } }), rtB.hooks);
    rtB.dev.append(g('action_end', { actionId: 'b2', toolName: 'read', text: 'body', durationMs: 10 }), rtB.hooks);
    rtB.dev.append(g('error', { text: 'LLM stream timed out' }), rtB.hooks);
    rtB.api.setActive(sidB);
    await rtB.clock.tick(600);
    await drainMicrotasks();
    const tailB = lastAi(rtB.conv);
    const errB = tailB.blocks.find((b) => b.kind === 'error');
    assert.ok(errB != null, '历史回放错误块齐全');
    assert.equal(tailB.text, '', '历史回放：错误前正文不得提升为最终正文');
    const orderB = renderOrder(tailB, !tailB.compactOpen && tailB.summary.length > 0);
    assert.equal(orderB[orderB.length - 1], 'error', '历史回放模板顺序：错误块恒最后，实际 ' + JSON.stringify(orderB));
    assert.ok(orderB.indexOf('FINAL:') < 0, '历史回放不得出现 FINAL:');
});

/* S28 【code review 补洞 · 报错后迟到变更卡】file_changes 是 run 级被动快照，常在
   error / done 之后迟到。sinkChangesBlocks 旧实现把卡钉到 blocks 末尾 → 排到错误下方，
   模板 changesBlocks 又把它画在尾部循环 → 「错误 → 变更卡」，与 PC fatal 轮纯时序
   「正文 → 变更卡 → 错误」颠倒。修复：报错轮卡钉到第一个 error 块之前 + 模板放行卡片
   进过程区原时序位。实时 + 历史回放两路径都必须是「正文 → 变更卡 → 错误」。 */
await scenario('S28 报错后迟到变更卡：变更卡留在错误上方，错误仍恒在最后', async () => {
    // 路径 A：实时流 —— error 收口后 file_changes 才到（终态闸门不得丢帧，卡须归位）
    const sid = 'work-s28';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-28', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q28' }), rt.hooks);
    rt.dev.emit(f('action_start', { actionId: 'a28', toolName: 'edit', args: { file_path: 'a.ts' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a28', toolName: 'edit', text: 'patched', durationMs: 20 }), rt.hooks);
    rt.dev.emit(f('text', { text: 'BODY-28' }), rt.hooks);
    await drainMicrotasks();
    rt.dev.running = false;
    rt.dev.emit(f('error', { text: 'LLM stream timed out' }), rt.hooks);
    await drainMicrotasks();
    await rt.clock.tick(2000);
    rt.dev.emit(f('file_changes', { args: { files: [{ path: 'a.ts', changeType: 'MODIFIED', additions: 1, deletions: 0 }] } }), rt.hooks);
    await drainMicrotasks();
    await rt.clock.tick(200);
    const tail = lastAi(rt.conv);
    const err = tail.blocks.find((b) => b.kind === 'error');
    const card = tail.blocks.find((b) => b.args === 'fileChanges' || b.changes.length > 0);
    assert.ok(err != null, '错误块常驻');
    assert.ok(card != null, '终态后迟到的 file_changes 仍须落卡（终态闸门不得丢变更证据）');
    assert.ok(tail.blocks.indexOf(card) < tail.blocks.indexOf(err), 'blocks 时序：变更卡 → 错误（实时路径），实际 ' + JSON.stringify(tail.blocks.map((b) => b.kind)));
    assert.equal(tail.text, '', '报错轮变更卡不得诱发正文提升');
    const order = renderOrder(tail, !tail.compactOpen && tail.summary.length > 0);
    assert.equal(order[order.length - 1], 'error', '模板垂直顺序：错误块恒最后，实际 ' + JSON.stringify(order));
    assert.ok(order.indexOf('CHANGES:1') >= 0 && order.indexOf('CHANGES:1') < order.indexOf('error'),
        '报错轮变更卡必须在过程区、错误上方（不得进尾部循环画到错误下面），实际 ' + JSON.stringify(order));
    assert.ok(order.indexOf('TEXT:BODY-28') < order.indexOf('CHANGES:1'), '正文 → 变更卡（PC fatal 轮纯时序），实际 ' + JSON.stringify(order));
    assert.equal(tail.summary, '', 'fatal 轮不生成整轮摘要');
    assert.equal(tail.compactOpen, true, 'fatal 轮过程区展开');
    // 路径 B：历史回放（打开已结束会话，帧序同上）
    const sidB = 'work-s28b';
    const rtB = await makeRuntime({ sessionId: sidB, latency: 0 });
    let s2 = 1;
    const g = (type, extra) => ({ eventSeq: s2++, type, sessionId: sidB, runId: 'run-28b', ...(extra || {}) });
    rtB.dev.append(g('user', { text: 'Q28b' }), rtB.hooks);
    rtB.dev.append(g('text', { text: 'BODY-28B' }), rtB.hooks);
    rtB.dev.append(g('error', { text: 'boom' }), rtB.hooks);
    rtB.dev.append(g('file_changes', { args: { files: [{ path: 'b.ts', changeType: 'ADDED', additions: 4, deletions: 0 }] } }), rtB.hooks);
    rtB.api.setActive(sidB);
    await rtB.clock.tick(600);
    await drainMicrotasks();
    const tailB = lastAi(rtB.conv);
    const errB = tailB.blocks.find((b) => b.kind === 'error');
    const cardB = tailB.blocks.find((b) => b.args === 'fileChanges' || b.changes.length > 0);
    assert.ok(errB != null && cardB != null, '历史回放错误块与变更卡齐全');
    const orderB = renderOrder(tailB, !tailB.compactOpen && tailB.summary.length > 0);
    assert.equal(orderB[orderB.length - 1], 'error', '历史回放模板顺序：错误块恒最后，实际 ' + JSON.stringify(orderB));
    assert.ok(orderB.indexOf('CHANGES:1') >= 0 && orderB.indexOf('CHANGES:1') < orderB.indexOf('error'), '历史回放：变更卡在错误上方，实际 ' + JSON.stringify(orderB));
    assert.ok(orderB.indexOf('TEXT:BODY-28B') < orderB.indexOf('CHANGES:1'), '历史回放：正文 → 变更卡，实际 ' + JSON.stringify(orderB));
    assert.ok(orderB.indexOf('FINAL:') < 0, '历史回放不得出现 FINAL:');
});

/* S29 侧栏运行态（2026-11-30 用户报障「移动端侧栏执行中的任务，得用户点击当前任务之后才能展示
   运行中」+「移动端自己发送消息后，和不在执行的任务显示是一样的」）。
   真因：/web/chat/sessions 每行不带 running，移动端 running Set 只在「打开会话 probeRunning
   命中」或「本端 sendMessage」时置位。修复：内核列表行补 running（与 replay 的 is_busy 同一
   权威态）+ run 开始/结束广播 session_list_changed；移动端 refreshConversations 把行内 running
   同步进 Set（服务端为权威：true → markRunning；false 仅在非本端在途发送时 unmark）。 */
await scenario('S29a 本端发送后侧栏立刻转圈，done 后熄灭', async () => {
    const sid = 'work-s29a';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    assert.equal(rt.api.isConversationRunning(sid), false, '空闲时不转');
    const p = rt.api.sendMessage(sid, '你好');
    assert.equal(rt.api.isConversationRunning(sid), true, '发送瞬间 markRunning，侧栏必须立刻转圈');
    await drainMicrotasks();
    assert.equal(rt.api.isConversationRunning(sid), true, '受理成功后仍在转');
    rt.dev.running = false;
    rt.dev.sessionRows = [{ sessionId: sid, label: 'sim', time: rt.clock.now(), running: false }];
    rt.hooks.listChanged('renamed');
    await rt.clock.tick(450);
    await drainMicrotasks();
    // 内核已收口（done 帧已销账 pendingClientMsgId）→ 列表行 running=false 为权威态，转圈熄灭
    rt.hooks.deliverFrame(sid, { type: 'done' });
    await drainMicrotasks();
    await rt.mod.refreshConversations();
    assert.equal(rt.api.isConversationRunning(sid), false, '内核列表行 running=false + done 后转圈熄灭');
    await p;
});
await scenario('S29b 电脑端发起的运行：列表刷新即转圈，无需点击该任务', async () => {
    const sid = 'work-s29b';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    const other = 'work-s29b-pc';
    assert.equal(rt.api.isConversationRunning(other), false, '初始：另一任务空闲');
    // 电脑端在 other 上开跑：内核置 busy → 广播 session_list_changed → 手机重拉列表，行内 running=true
    rt.dev.sessionRows = [
        { sessionId: other, label: 'PC 正在跑的任务', time: rt.clock.now() + 1, running: true },
        { sessionId: sid, label: 'sim', time: rt.clock.now() },
    ];
    rt.hooks.listChanged('renamed');
    await rt.clock.tick(450);
    await drainMicrotasks();
    assert.equal(rt.api.isConversationRunning(other), true, '未点击该任务，侧栏也必须转圈（用户报障主诉）');
    // 跑完：内核清 busy → 广播 → 手机重拉，行内 running=false → 熄灭
    rt.dev.sessionRows = [
        { sessionId: other, label: 'PC 正在跑的任务', time: rt.clock.now() + 2 },
        { sessionId: sid, label: 'sim', time: rt.clock.now() },
    ];
    rt.hooks.listChanged('renamed');
    await rt.clock.tick(450);
    await drainMicrotasks();
    assert.equal(rt.api.isConversationRunning(other), false, '电脑端跑完后侧栏转圈熄灭');
});
await scenario('S29c 列表刷新不得把本端在途发送拉回空闲', async () => {
    const sid = 'work-s29c';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    const p = rt.api.sendMessage(sid, '在途消息');
    // 发送在途（input 未受理，内核尚未置 busy）：此时任何列表刷新看到 running=false，
    // 不得清掉本端乐观 running——否则「发送后和空闲任务显示一样」
    rt.dev.sessionRows = [{ sessionId: sid, label: 'sim', time: rt.clock.now() }];
    await rt.mod.refreshConversations();
    assert.equal(rt.api.isConversationRunning(sid), true, '在途发送的乐观 running 不得被列表快照拉回');
    rt.dev.running = false;
    rt.hooks.deliverFrame(sid, { type: 'done' });
    await drainMicrotasks();
    await p;
    assert.equal(rt.api.isConversationRunning(sid), false, 'done 后熄灭');
});
await scenario('S29d 点开「仅由列表点亮」的运行中会话：必须接流，done 后熄灭', async () => {
    // 【code review 2026-11-30 回归锁】列表行 running=true 会 markRunning，但这类会话没有
    // 帧处理器/看门狗。旧 probeRunning 的 `if (running.has(id)) return` 让点开它时空转返回：
    // live 帧无人消费、done 永远收不到 → 转圈永不熄灭、消息不更新。
    const sid = 'work-s29d';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    const other = 'work-s29d-pc';
    let seq = seedRounds(rt.dev, other, 3);
    rt.dev.running = true;
    rt.dev.runId = 'run-9';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: other, runId: 'run-9', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q9' }));
    rt.dev.append(f('reason', { text: 'thinking' }));
    // 电脑端开跑 → 手机重拉列表 → 侧栏转圈（用户未点开）
    rt.dev.sessionRows = [
        { sessionId: other, label: 'PC 正在跑', time: rt.clock.now() + 1, running: true },
        { sessionId: sid, label: 'sim', time: rt.clock.now() },
    ];
    rt.hooks.listChanged('running');
    await rt.clock.tick(450);
    await drainMicrotasks();
    assert.equal(rt.api.isConversationRunning(other), true, '列表点亮');
    // 用户点开：必须登记帧订阅并补帧，而不是被 running 守卫空转拦住
    rt.api.setActive(other);
    await rt.clock.tick(50);
    assert.ok(rt.frameHandlers.has(other), '点开列表点亮的运行中会话必须注册帧订阅（旧实现空转返回）');
    // live 正文接流由 S2（运行中任务 GET 建订阅后 live 帧上屏）覆盖；本场景锁的是
    // 「列表点亮 → 点开 → 订阅登记 + 历史加载 + done 熄灭」这条本次 review 修复的链路。
    // （sim 零延迟下 catch-up 缓冲与 emit 的时序与真机 WS 往返不同，不在此断言正文）
    const c9 = rt.api.conversations.value.find((x) => x.id === other);
    assert.ok(c9.messages.length > 0, '点开必须真正加载历史（旧守卫下一个 replay 都不发）');
    await rt.clock.tick(100);
    rt.dev.running = false;
    // sim 的 dev.emit 固定投递到实例主会话（opts.sessionId），非主会话的 live 帧须直接投递
    rt.dev.append(f('done', {}));
    rt.hooks.deliverFrame(other, { eventSeq: seq++, type: 'done', sessionId: other, runId: 'run-9' });
    await drainMicrotasks();
    assert.equal(rt.api.isConversationRunning(other), false, 'done 后侧栏转圈熄灭');
});
/* S30 后台任务面板（2026-11-30，PC WorkBuddy 风格对齐）。内核帧（transient 不落盘、无 phase）：
   bg_running{toolName:'bash',text:<cmd>,actionId,args:{bgKey,command,status}}；
   bg_done{toolName:'bash',args:{bgKey,exitCode}} —— 后台命令【真正】退出（codereview P1-1：bash 行只认它，
   紧跟 bg_running 的 action_end(toolName=bash) 只是工具调用返回，不得收口）；
   agent_start{args:{background:true,invocationId,bgKey}} / agent_progress / agent_end{args:{background,invocationId,success}}；
   bg_polling{actionId,args:{tokens,waiting}}。面板块是时序锚点：落在触发帧位置，行 running→done；
   bg_polling 是被动帧：只翻提示行标记，不开盖子 / 不建块 / 不滚动。 */
await scenario('S30a bg_running → agent_start(background) → bg_done(exitCode=0) / agent_end(background) → 子代理行 done；气泡内零后台任务块', async () => {
    const sid = 'work-s30a';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    let seq = seedRounds(rt.dev, sid, 2);
    rt.dev.running = true;
    rt.dev.runId = 'run-30a';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-30a', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q30a' }));
    rt.dev.append(f('text', { text: '先起后台任务' }));
    rt.dev.append(f('action_draft', { actionId: 'a-bg1', toolName: 'bash', args: { command: 'npm run build', run_in_background: true } }));
    rt.dev.append(f('bg_running', { actionId: 'a-bg1', toolName: 'bash', text: 'npm run build', args: { bgKey: 'bg-aaaa1111', command: 'npm run build', status: 'running' } }));
    /* 真实时序：bash 工具【立即】返回（action_end 代表「工具调用返回」，不是命令跑完）。
       P1-1 缺陷场景：旧实现在这一帧就把行标 done → 3 秒后消失。 */
    rt.dev.append(f('action_end', { actionId: 'a-bg1', toolName: 'bash', text: 'Background task started. session_id=bg-aaaa1111' }));
    rt.dev.append(f('agent_start', { args: { name: 'reviewer', description: '审查 diff', background: true, invocationId: 'task-inv-77', bgKey: 'task-bgkey-77' } }));
    rt.dev.append(f('agent_progress', { args: { invocationId: 'task-inv-77', text: 'reading' } }));
    rt.dev.append(f('text', { text: '等它跑完' }));
    rt.api.setActive(sid);
    await rt.clock.tick(80);
    await drainMicrotasks();
    const tail = lastAi(rt.conv);
    // 【2026-12-08 用户拍板】后台任务不再进气泡：整轮 blocks 里不得有任何 bgtask 块
    assert.equal(tail.blocks.filter((b) => b.kind === 'bgtask').length, 0, '气泡内零后台任务块');
    const rows = rt.api.bgTasksOf(rt.conv);
    assert.equal(rows.length, 2, '会话级表两行：bash 行 + 子代理行');
    const bashRow = rows.find((r) => r.key === 'bg-aaaa1111');
    const agentRow = rows.find((r) => r.key === 'task-inv-77');
    assert.ok(bashRow && bashRow.actionId === 'a-bg1' && bashRow.desc === 'npm run build', 'bash 行：key=bgKey，actionId 记录，desc=命令原文');
    assert.equal(bashRow.status, 'loading', 'P1-1：action_end(toolName=bash) 只是工具调用返回，bash 行必须仍 loading（不得一启动就「已完成」）');
    assert.equal(bashRow.killKey, 'bg-aaaa1111', 'bash 行 killKey=bgKey');
    assert.ok(agentRow && agentRow.invocationId === 'task-inv-77' && agentRow.status === 'loading', 'agent_start(background) 后子代理行 running，agent_progress 不改行状态');
    assert.equal(agentRow.killKey, 'task-bgkey-77', '子代理行 killKey = agent_start args.bgKey（内核 bg_gate 注册键）');
    // 后台命令真正退出：bg_done{bgKey, exitCode:0} → bash 行 done（这是【唯一】收口信号）
    rt.dev.emit(f('bg_done', { actionId: 'a-bg1', toolName: 'bash', args: { bgKey: 'bg-aaaa1111', exitCode: 0 } }), rt.hooks);
    await rt.clock.tick(200);
    await drainMicrotasks();
    assert.equal(bashRow.status, 'done', 'bg_done(exitCode=0) → bash 行 done');
    assert.ok(bashRow.endedAt > 0, 'done 行有结束时刻');
    // 未知 bgKey 的 bg_done 不建行 / 不动其它行
    rt.dev.emit(f('bg_done', { toolName: 'bash', args: { bgKey: 'bg-unknown', exitCode: 0 } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(rt.api.bgTasksOf(rt.conv).length, 2, '未知 bgKey 的 bg_done 不得建行');
    // 子代理结束：agent_end(background, invocationId) → 行 done（徽章卡照常）
    rt.dev.emit(f('agent_end', { args: { name: 'reviewer', background: true, invocationId: 'task-inv-77', success: true } }), rt.hooks);
    await rt.clock.tick(200);
    await drainMicrotasks();
    assert.equal(agentRow.status, 'done', 'agent_end(background) → 子代理行 done');
    assert.ok(agentRow.endedAt > 0, 'done 行有结束时刻');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    const tailDone = lastAi(rt.conv);
    assert.equal(tailDone.status, 'done', 'done 收口');
    assert.equal(tailDone.blocks.filter((b) => b.kind === 'bgtask').length, 0, '收口后气泡内仍零后台任务块');
    assert.ok(rt.api.bgTasksOf(rt.conv).every((r) => r.status === 'done'), '全部行 done');
});

await scenario('S30c bg_done(exitCode≠0)→reject；kill 后 agent_end(success:false) 不覆盖「已终止」；Stop 定格 reject', async () => {
    const sid = 'work-s30c';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    let seq = seedRounds(rt.dev, sid, 2);
    rt.dev.running = true;
    rt.dev.runId = 'run-30c';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-30c', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q30c' }));
    rt.dev.append(f('bg_running', { actionId: 'a-c1', toolName: 'bash', text: 'sleep 1', args: { bgKey: 'bg-c1', command: 'sleep 1', status: 'running' } }));
    rt.dev.append(f('action_end', { actionId: 'a-c1', toolName: 'bash', text: 'Background task started.' }));
    rt.dev.append(f('agent_start', { args: { name: 'worker', description: '后台子代理', background: true, invocationId: 'task-inv-c2', bgKey: 'task-bgkey-c2' } }));
    rt.dev.append(f('bg_running', { actionId: 'a-c3', toolName: 'bash', text: 'sleep 3', args: { bgKey: 'bg-c3', command: 'sleep 3', status: 'running' } }));
    rt.api.setActive(sid);
    await rt.clock.tick(80);
    await drainMicrotasks();
    const rowsOf = () => rt.api.bgTasksOf(rt.conv);
    assert.ok(rowsOf().length === 3, 'S30c：三行');
    const r1 = rowsOf().find((r) => r.key === 'bg-c1');
    const r2 = rowsOf().find((r) => r.key === 'task-inv-c2');
    const r3 = rowsOf().find((r) => r.key === 'bg-c3');
    // bg_done exitCode≠0 → reject（文案「任务已结束」，不是「已完成」）
    rt.dev.emit(f('bg_done', { toolName: 'bash', args: { bgKey: 'bg-c1', exitCode: 1 } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(r1.status, 'reject', 'bg_done(exitCode=1) → reject');
    assert.equal(r1.killed, false, 'exitCode≠0 不是「已终止」');
    // kill 子代理：HTTP 在途时本端已标 killed（🗑 立刻置灰）；内核 cancel 后 agent_end(success:false) 先到 → 不得覆盖
    assert.equal(typeof rt.api.killBgTask, 'function', 'hook 暴露 killBgTask');
    rt.api.killBgTask(sid, 'task-inv-c2');
    await drainMicrotasks();
    assert.equal(r2.killed, true, 'P2-3：点击即本地 killed（不等 HTTP）');
    assert.equal(r2.killing, true, 'kill 在途：killing=true');
    // ensureConnected → request 需多轮微任务 + 虚拟时钟推进才会真正发出
    await rt.clock.tick(5);
    await drainMicrotasks();
    const killReq = rt.dev.requests.find((q) => q.path === '/web/chat/bg/kill');
    assert.ok(killReq && killReq.body.includes('taskKey=task-bgkey-c2'), 'kill 发内核的是 args.bgKey（task-bgkey-c2），不是 invocationId');
    rt.dev.emit(f('agent_end', { args: { name: 'worker', background: true, invocationId: 'task-inv-c2', success: false } }), rt.hooks);
    await drainMicrotasks();
    // 不变量：agent_end(success:false) 绝不把 kill 中的行改写成 reject，也绝不呈现「已完成」而丢了 killed 标记
    assert.notEqual(r2.status, 'reject', 'P2-3：agent_end(success:false) 不得把 kill 中的行改写成 reject');
    assert.equal(r2.killed, true, 'P2-3：agent_end(success:false) 不得清掉 killed');
    // HTTP 回包 killed → 行定格 done + killed（文案「已终止」）
    await rt.clock.tick(20);
    await drainMicrotasks();
    assert.equal(r2.killing, false, 'kill 应答回来后 killing 复位');
    assert.equal(r2.status, 'done', 'kill 应答 killed → done');
    assert.equal(r2.killed, true, 'kill 应答 killed → killed 保留（文案「已终止」）');
    // kill 第三条 bash：HTTP 在途时内核 cancel 后紧跟 bg_done(exitCode=-1) → 不得覆盖为 reject
    rt.api.killBgTask(sid, 'bg-c3');
    await drainMicrotasks();
    assert.equal(r3.killed, true, 'bash 行点击即 killed');
    rt.dev.emit(f('bg_done', { toolName: 'bash', args: { bgKey: 'bg-c3', exitCode: -1 } }), rt.hooks);
    await drainMicrotasks();
    assert.notEqual(r3.status, 'reject', 'P2-3：kill 在途时 bg_done(-1) 不得把行改写成 reject');
    assert.equal(r3.killed, true, 'P2-3：bg_done(-1) 不得清掉 killed');
    await rt.clock.tick(20);
    await drainMicrotasks();
    assert.equal(r3.status, 'done', 'kill 应答 killed → done');
    assert.equal(r3.killed, true, 'kill 应答 killed → killed 保留');
    // kill 失败回滚：非 200 → killed=false，行回到 running（可重试）
    rt.dev.emit(f('bg_running', { actionId: 'a-c4', toolName: 'bash', text: 'sleep 4', args: { bgKey: 'bg-c4', command: 'sleep 4', status: 'running' } }), rt.hooks);
    await drainMicrotasks();
    const r4 = rowsOf().find((r) => r.key === 'bg-c4');
    assert.ok(r4 && r4.status === 'loading', '第四行 running');
    rt.dev.killStatus = 'failed';
    rt.api.killBgTask(sid, 'bg-c4');
    await drainMicrotasks();
    assert.equal(r4.killed, true, '点击即 killed');
    // 等请求真正发出 + 应答回来（ensureConnected 多轮微任务 + 虚拟时钟）后再复位桩
    await rt.clock.tick(20);
    await drainMicrotasks();
    assert.equal(r4.killed, false, 'kill 失败 → 回滚 killed');
    assert.equal(r4.status, 'loading', 'kill 失败 → 行回到 running（可重试）');
    rt.dev.killStatus = 'killed';
    // 手动停止（markStopped → closeBatch(failed=true)）：仍 loading 的行定格 reject（不谎称「已完成」），killed 行保留
    rt.dev.running = false;
    rt.api.stopMessage(sid);
    await rt.clock.tick(50);
    await drainMicrotasks();
    const s2 = rowsOf().find((r) => r.key === 'task-inv-c2');
    const s3 = rowsOf().find((r) => r.key === 'bg-c3');
    const s4 = rowsOf().find((r) => r.key === 'bg-c4');
    assert.equal(lastAi(rt.conv).status, 'stopped', 'stopMessage → stopped');
    assert.equal(s4.status, 'reject', 'P2-5：Stop 后仍 loading 的 bash 行定格 reject（文案「任务已结束」）');
    assert.equal(s4.killed, false, 'Stop 定格不是「已终止」');
    assert.equal(s2.status, 'done', 'P2-5：Stop 定格不改已 kill 成功的行');
    assert.equal(s2.killed, true, 'P2-5：Stop 定格保留 killed 标记');
    assert.equal(s3.status, 'done', 'P2-5：Stop 定格不改已 kill 成功的 bash 行');
    assert.equal(s3.killed, true, 'P2-5：Stop 定格保留 bash 行 killed 标记');
});

await scenario('S30d 会话级累计：跨轮不清空、气泡内零后台任务块、清空已结束只清终态行', async () => {
    const sid = 'work-s30d';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    let seq = seedRounds(rt.dev, sid, 1);
    rt.dev.running = true;
    rt.dev.runId = 'run-d1';
    const f = (type, extra, runId) => ({ eventSeq: seq++, type, sessionId: sid, runId: runId || 'run-d1', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q30d-1' }));
    rt.dev.append(f('bg_running', { actionId: 'a-d1', toolName: 'bash', text: 'first', args: { bgKey: 'bg-d1', command: 'first', status: 'running' } }));
    rt.api.setActive(sid);
    await rt.clock.tick(60);
    await drainMicrotasks();
    rt.dev.emit(f('bg_done', { toolName: 'bash', args: { bgKey: 'bg-d1', exitCode: 0 } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(rt.api.bgTasksOf(rt.conv).length, 1, '第一轮一条，已结束');
    // 第一轮正常收口（后台任务行不得因轮结束被清空/改写）
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    assert.equal(rt.api.bgTasksOf(rt.conv).length, 1, '轮收口后任务表仍在');
    // 第二轮（新 runId）：又来一条 running —— 任务表【不】清空（整会话累计）
    // 注意：会话已 gate 订阅，第二轮帧必须走 emit 实时投递（append 只写日志不投递）
    rt.dev.runId = 'run-d2';
    rt.dev.running = true;
    rt.dev.emit(f('user', { text: 'Q30d-2' }, 'run-d2'), rt.hooks);
    rt.dev.emit(f('bg_running', { actionId: 'a-d2', toolName: 'bash', text: 'second', args: { bgKey: 'bg-d2', command: 'second', status: 'running' } }, 'run-d2'), rt.hooks);
    await rt.clock.tick(60);
    await drainMicrotasks();
    const rows = rt.api.bgTasksOf(rt.conv);
    assert.equal(rows.length, 2, '跨轮累计：第二轮不清空');
    // 展示序：running 置顶、终态在后
    assert.deepEqual(rows.map((r) => r.key), ['bg-d2', 'bg-d1'], 'running 置顶');
    // 气泡内零后台任务块（两轮都是）
    for (const m of rt.conv.messages) {
        if (m.role !== 'ai') continue;
        assert.equal(m.blocks.filter((b) => b.kind === 'bgtask').length, 0, '气泡内零后台任务块');
    }
    // 清空已结束：只清终态行，running 行不动
    rt.api.clearFinishedBgTasks(rt.conv);
    const after = rt.api.bgTasksOf(rt.conv);
    assert.equal(after.length, 1, '清空已结束只清终态行');
    assert.equal(after[0].key, 'bg-d2', 'running 行保留');
    // running 收口后再清空 → 零行（弹层入口随之消失）
    rt.dev.emit(f('bg_done', { toolName: 'bash', args: { bgKey: 'bg-d2', exitCode: 0 } }), rt.hooks);
    await drainMicrotasks();
    rt.api.clearFinishedBgTasks(rt.conv);
    assert.equal(rt.api.bgTasksOf(rt.conv).length, 0, '全部清空');
});

await scenario('S30b bg_polling waiting:true→false：提示行标记切换；await_tasks / bash_output 不建工具块；不开盖子', async () => {
    const sid = 'work-s30b';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    let seq = seedRounds(rt.dev, sid, 2);
    rt.dev.running = true;
    rt.dev.runId = 'run-30b';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-30b', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q30b' }));
    rt.dev.append(f('text', { text: '开始等' }));
    rt.dev.append(f('action_draft', { actionId: 'a-wait', toolName: 'await_tasks', args: { tokens: ['task-inv-1'] } }));
    rt.dev.append(f('action_start', { actionId: 'a-wait', toolName: 'await_tasks', args: { tokens: ['task-inv-1'] } }));
    rt.dev.append(f('bg_polling', { actionId: 'a-wait', args: { tokens: 1, waiting: true } }));
    rt.api.setActive(sid);
    await rt.clock.tick(80);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.equal(tail.status, 'processing', '等待期尾条 processing');
    assert.equal(tail.bgPolling, true, 'bg_polling waiting:true → 提示行切「正在读取任务输出」');
    assert.ok(!tail.blocks.some((b) => b.kind === 'tool' && b.bareTool === 'await_tasks'), 'await_tasks 不得渲染为工具块（骨架期即短路）');
    assert.ok(!tail.blocks.some((b) => b.kind === 'batch' && b.status === 'loading' && b.batchCount === 0), '轮询工具不得留下零成员 loading 盖子');
    // 等待结束：waiting:false → 复原
    rt.dev.emit(f('bg_polling', { actionId: 'a-wait', args: { tokens: 1, waiting: false } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a-wait', toolName: 'await_tasks', text: '<await_results></await_results>' }), rt.hooks);
    rt.dev.emit(f('text', { text: '结果到手' }), rt.hooks);
    await rt.clock.tick(200);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(tail.bgPolling, false, 'waiting:false → 提示行复原');
    assert.ok(!tail.blocks.some((b) => b.kind === 'tool' && b.bareTool === 'await_tasks'), 'action_end 单独到达也不得新建工具行');
    assert.ok(aiTextOf(tail).includes('结果到手'), '后续正文照常');
    // bash_output 同口径
    rt.dev.emit(f('action_draft', { actionId: 'a-out', toolName: 'bash_output', args: { session_id: 'bg-1' } }), rt.hooks);
    rt.dev.emit(f('action_end', { actionId: 'a-out', toolName: 'bash_output', text: 'no output yet' }), rt.hooks);
    await rt.clock.tick(200);
    await drainMicrotasks();
    assert.ok(!lastAi(rt.conv).blocks.some((b) => b.kind === 'tool' && b.bareTool === 'bash_output'), 'bash_output 不建工具块');
    // waiting:true 丢在收口前未复原：compactTurn 兜底清标记
    rt.dev.emit(f('bg_polling', { actionId: 'a-wait2', args: { tokens: 1, waiting: true } }), rt.hooks);
    await drainMicrotasks();
    assert.equal(lastAi(rt.conv).bgPolling, true, '再次等待');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    assert.equal(lastAi(rt.conv).bgPolling, false, '轮收口清 bgPolling（提示行不得残留）');
});

/* ===== S31 任务收尾通知（2026-12-01 用户报障「移动端任务完成后状态栏没有消息通知」）=====
   内核经「*」通道广播 session_task_finished（不按 sessionId 订阅）；sim 的 link 是 mock，
   这里直接投递到 task-notify 订阅者，验证「前台 + 正在看 → 不通知；后台 / 看别的会话 → 通知；
   同 (sessionId, runId, status) 只算一次」。弹通知本身是原生能力，不在 sim 范围。
   同时验证：手机**没有订阅**该会话（没点开过）也必须收到——这正是 done 帧做不到的。 */
await scenario('S31 任务收尾通知：后台/非当前会话 → 通知；前台+当前会话 → 不通知；按身份去重；未订阅的会话也收到', async () => {
    const sid = 'work-s31';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    assert.ok(rt.env.taskFinished != null, 'runtime 必须暴露 taskFinished 观测点');
    const fin = (sessionId, status, runId) => ({ type: 'session_task_finished', sessionId, runId: runId || 'run-1', status, title: '任务', preview: '' });
    // 用户点开本会话（真实 App 里 setActive 由页面挂载触发；sim 需手动置位，否则 activeConvId 为空）
    rt.api.setActive(sid);
    // 1) 前台 + 正在看这个会话 → 不通知（正文就在眼前）
    rt.hooks.taskFinished(fin(sid, 'completed'));
    assert.equal(rt.env.taskFinished.length, 1, '帧必须到达订阅者（installTaskNotify 已由 useConversations 顶层调用）');
    assert.equal(rt.env.taskFinished[0].notify, false, '前台 + 当前会话 → 不通知');
    // 2) App 退到后台 → 同会话收尾要通知
    rt.env.appForeground = false;
    rt.hooks.taskFinished(fin(sid, 'completed', 'run-2'));
    assert.equal(rt.env.taskFinished[1].notify, true, '后台 → 通知');
    // 3) 回前台，看别的会话（sid 不是 active）→ 通知；该会话从没被点开过、没订阅，仍必须收到
    rt.env.appForeground = true;
    rt.hooks.taskFinished(fin('work-other-never-opened', 'hitl', 'run-3'));
    assert.equal(rt.env.taskFinished[2].notify, true, '非当前会话（且未订阅）→ 通知（done 帧做不到，收尾帧走 * 通道）');
    // 4) 去重：同一帧重放（两通道各送达一次）不重复通知；同毫秒不同 run 各算各的
    rt.hooks.taskFinished(fin('work-other-never-opened', 'hitl', 'run-3'));
    assert.equal(rt.env.taskFinished.length, 4, '重复帧仍登记（便于断言）');
    assert.equal(rt.env.taskFinished[3].notify, false, '重复帧 → 不通知');
    rt.hooks.taskFinished(fin('work-other-never-opened', 'completed', 'run-4'));
    assert.equal(rt.env.taskFinished[4].notify, true, '同会话不同 run → 另一条通知');
    assert.equal(rt.env.taskFinished.filter((t) => t.notify).length, 3, '总计 3 条该弹的通知');
});

/* ===== S32 侧栏分批异步加载（2026-12-08 code review 回归锁）=====
   上一轮的实现只有 verify-mobile-fixes 的文本正则锁，sim 的 sessions 桩回全量且不认
   limit/offset——分页链路的行为级缺口就在这里。上面已把桩换成真分页契约，本组场景锁：
   ① 首屏只拉一页、全局区第 21 条起必须靠翻页才可见（上一版是永久不可见的功能回退）；
   ② 未展开的工作空间零请求，展开才按页拉；
   ③ 翻页与列表刷新并发时不得互相覆盖游标、不得把翻出来的行清掉；
   ④ 老内核（回全量、无分页字段）不得常驻「加载更多」空转；
   ⑤ 失败要有可重试的失败态，而不是一片空白。
   【settle】一次 drainMicrotasks（60 轮）不够让一次请求收尾：ensureConnected 与
   dev.request 各自都吃掉 60 轮微任务。不推进虚拟时钟（定时器不会误触发），只多排几轮。 */
const settle = async () => { for (let i = 0; i < 8; i++) await drainMicrotasks(); };

await scenario('S32a 全局对话区：首屏只拉一页，翻页才看得到第 21 条及更早', async () => {
    const sid = 'work-s32a';
    const rows = [];
    for (let i = 0; i < 45; i++) rows.push({ sessionId: 'work-g' + (100 - i), label: 'G' + i, time: 1_700_000_000_000 + (100 - i) * 1000 });
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    rt.dev.sessionRows = rows;
    await rt.api.refresh();
    await settle();
    const listCalls = () => rt.dev.requests.filter((r) => r.path === '/web/chat/sessions');
    assert.equal(rt.api.defaultConversations.value.length, 20, '首屏只能是第一页（20 条），不得全量');
    assert.ok(listCalls().every((r) => String(r.query).includes('limit=20')), '列表请求必须带 limit（否则就是全量拉）');
    assert.equal(rt.api.globalHasMore(), true, '还有更早的会话 → 图标钮必须出现');
    assert.equal(rt.api.globalLoadingMore(), false, '空闲时不转圈');
    const newest = rt.api.defaultConversations.value[0].id;
    assert.equal(newest, 'work-g100', '排序：最后活跃的排最前');
    rt.api.loadWorkspaceSessions('', true);
    await settle();
    assert.equal(rt.api.defaultConversations.value.length, 40, '翻一页追加 20 条，实际 ' + rt.api.defaultConversations.value.length
        + ' | reqs=' + JSON.stringify(listCalls().map((r) => r.query)));
    assert.equal(rt.api.globalHasMore(), true, '45 条翻到 40，还有 5 条');
    rt.api.loadWorkspaceSessions('', true);
    await settle();
    assert.equal(rt.api.defaultConversations.value.length, 45, '翻到底共 45 条，无重复');
    assert.equal(new Set(rt.api.defaultConversations.value.map((c) => c.id)).size, 45, '翻页不得产生重复行');
    assert.equal(rt.api.globalHasMore(), false, '到底后图标钮必须消失（否则是常驻空转按钮）');
    const before = listCalls().length;
    rt.api.loadWorkspaceSessions('', true);
    await settle();
    assert.equal(listCalls().length, before, '到底后再点不得再发请求');
});

await scenario('S32b 未展开的工作空间零请求；展开才按页拉；翻页与刷新并发不丢行', async () => {
    const sid = 'work-s32b';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    const wsRows = [];
    for (let i = 0; i < 30; i++) wsRows.push({ sessionId: 'work-w' + i, label: 'W' + i, time: 1_700_000_000_000 + i, projectRoot: '/proj/a' });
    rt.dev.sessionRows = [{ sessionId: sid, label: 'sim', time: 1_700_000_000_999 }, ...wsRows];
    await rt.api.refresh();
    await settle();
    const wsCalls = () => rt.dev.requests.filter((r) => r.path === '/web/chat/sessions' && String(r.query).includes('root=%2Fproj%2Fa'));
    assert.equal(wsCalls().length, 0, '未展开的工作空间不得产生任何请求（这就是本次性能改造的核心）');
    assert.equal(rt.api.workspaceLoaded('/proj/a'), false, '未展开 = 未拉过');
    rt.api.loadWorkspaceSessions('/proj/a');
    await settle();
    assert.equal(wsCalls().length, 1, '展开才发一次请求，实际 ' + wsCalls().length
        + ' | listLoading=' + rt.api.listLoading.value
        + ' | allreqs=' + JSON.stringify(rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').map((r) => r.query)));
    assert.equal(rt.api.conversationsOf('/proj/a').length, 20, '首屏一页 20 条');
    assert.equal(rt.api.workspaceHasMore('/proj/a'), true, '还有更早的会话');
    // 翻页在途 → 列表刷新并发发起（上一版这里会把第 21-30 行整段清掉）
    rt.api.loadWorkspaceSessions('/proj/a', true);
    const refreshing = rt.api.refresh();
    await settle();
    await refreshing;
    await settle();
    const ids = rt.api.conversationsOf('/proj/a').map((c) => c.id);
    assert.equal(ids.length, 30, '并发后 30 行必须全部保留（翻出来的第 21-30 行不得被刷新清掉），实际 ' + ids.length);
    assert.equal(new Set(ids).size, 30, '并发不得产生重复行');
    for (let i = 20; i < 30; i++) {
        assert.ok(ids.includes('work-w' + i), '翻页得到的第 ' + (i + 1) + ' 行必须在刷新后仍然存在');
    }
    assert.equal(rt.api.workspaceHasMore('/proj/a'), false, '30 条全部加载 → 不得再报「还有」');
});

await scenario('S32c 老内核（回全量、无分页字段）不得常驻「加载更多」空转', async () => {
    const sid = 'work-s32c';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    rt.dev.legacySessions = true;
    const rows = [];
    for (let i = 0; i < 25; i++) rows.push({ sessionId: 'work-l' + i, label: 'L' + i, time: 1_700_000_000_000 + i });
    rt.dev.sessionRows = rows;
    await rt.api.refresh();
    await settle();
    assert.equal(rt.api.defaultConversations.value.length, 25, '老内核回全量，客户端不得截断');
    assert.equal(rt.api.globalHasMore(), false, '老内核没有分页字段 → 不得出现「加载更多」（否则每点一次都空转全量）');
    const before = rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').length;
    rt.api.loadWorkspaceSessions('', true);
    await settle();
    assert.equal(rt.dev.requests.filter((r) => r.path === '/web/chat/sessions').length, before, '老内核下点「加载更多」不得再发请求');
});

await scenario('S32d 工作区拉取失败 → 失败态可重试，不再是一片空白', async () => {
    const sid = 'work-s32d';
    const rt = await makeRuntime({ sessionId: sid, latency: 0 });
    let failOnce = true;
    const realRequest = rt.dev.request;
    rt.dev.request = async (method, apiPath, query, body, root) => {
        if (apiPath === '/web/chat/sessions' && String(query).includes('root=%2Fproj%2Fb') && failOnce) {
            failOnce = false;
            throw new Error('simulated network failure');
        }
        return realRequest(method, apiPath, query, body, root);
    };
    rt.api.loadWorkspaceSessions('/proj/b');
    await settle();
    assert.equal(rt.api.workspaceFailed('/proj/b'), true, '拉取失败必须暴露失败态（UI 出「加载失败 · 点击重试」），实际 loaded='
        + rt.api.workspaceLoaded('/proj/b') + ' loading=' + rt.api.workspaceLoading('/proj/b'));
    assert.equal(rt.api.workspaceLoaded('/proj/b'), false, '失败不算已加载');
    rt.dev.sessionRows = [{ sessionId: 'work-b1', label: 'B1', time: 1_700_000_000_000, projectRoot: '/proj/b' }];
    rt.api.loadWorkspaceSessions('/proj/b');
    await settle();
    assert.equal(rt.api.workspaceFailed('/proj/b'), false, '重试成功后失败态必须清除');
    assert.equal(rt.api.workspaceLoaded('/proj/b'), true, '重试成功 = 已加载');
    assert.equal(rt.api.conversationsOf('/proj/b').length, 1, '重试成功要出真实行');
});

await scenario('S32e 历史骨架：加载态驱动，且旧任务收尾不得清掉新任务的骨架', async () => {
    const sid = 'work-s32e';
    const rt = await makeRuntime({ sessionId: sid, latency: 20 });
    rt.dev.append({ eventSeq: 1, type: 'user', sessionId: sid, runId: 'run-1', text: 'Q' });
    rt.dev.append({ eventSeq: 2, type: 'text', sessionId: sid, runId: 'run-1', text: 'A' });
    rt.api.setActive(sid);
    // 首帧（任何 await 之前）就必须置加载态：loadMessagesInner 会先铺占位气泡，
    // 按「消息为空」出骨架永远不会触发——这正是「空白半天」的成因。
    assert.equal(rt.api.historyLoading.value, true, '点开会话的第一帧必须置历史加载态（骨架立即亮）');
    await rt.clock.tick(200);
    await drainMicrotasks();
    assert.equal(rt.api.historyLoading.value, false, '历史回放完成后骨架必须撤掉');
    // 重试：旧任务后到不得把新任务刚置上的骨架清掉
    rt.api.retryHistory(sid);
    assert.equal(rt.api.historyLoading.value, true, '重试必须重新出骨架');
    await rt.clock.tick(300);
    await drainMicrotasks();
    assert.equal(rt.api.historyLoading.value, false, '重试完成后骨架撤掉');
});
/* S33 【2026-12-11 用户报障】运行中任务 → App 切后台 → 再切回来：
 * 后台期间 live 帧全部丢失（链路/定时器被系统冻结），且没有任何 resumed 事件。
 * 回前台这一刻必须主动补帧，把后台期间设备端新产出的帧补进消息里，
 * 否则用户看到的就是「运行中信息不再加载，只有顶部执行时间在跳」。 */
await scenario('S33 回前台必须主动补帧（不依赖链路 resumed 事件）', async () => {
    const sid = 'work-s33';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = seedRounds(rt.dev, sid, 3);
    rt.dev.running = true;
    rt.dev.runId = 'run-4';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-4', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q4' }));
    rt.api.setActive(sid);
    await rt.clock.tick(200);
    assert.ok(rt.frameHandlers.has(sid), '运行中会话必须已接流');
    const before = aiTextOf(lastAi(rt.conv));

    // ── 退后台 ──
    rt.hooks.background();
    // 后台期间设备端继续产出：帧落盘（dev.append）但 live 投递一律丢失
    const bg1 = f('action_start', { actionId: 'a4', toolName: 'bash', args: { command: 'ls' } });
    const bg2 = f('action_end', { actionId: 'a4', toolName: 'bash', text: 'ok', durationMs: 80 });
    const bg3 = f('text', { text: '后台期间产出的正文' });
    rt.dev.append(bg1); rt.dev.append(bg2); rt.dev.append(bg3);
    assert.ok(!aiTextOf(lastAi(rt.conv)).includes('后台期间产出的正文'), '后台期间 live 帧本端收不到（前提）');

    // ── 回前台（链路没有发任何 resumed 事件）──
    rt.hooks.foreground();
    await rt.clock.tick(500);

    assert.ok(rt.env.reviveCalls >= 1, '回前台必须复验链路（reviveLink）');
    const tail = lastAi(rt.conv);
    assert.ok(aiTextOf(tail).includes('后台期间产出的正文'),
        '回前台必须把后台期间落盘的帧补进消息里（实际正文：' + JSON.stringify(aiTextOf(tail).slice(-60)) + '）');
    assert.ok(tail.blocks.some((b) => b.kind === 'tool' && b.actionId === 'a4'), '后台期间的工具卡也必须补回来');
    assert.equal(tail.status, 'processing', '仍在运行的会话必须保持运行态');
    assert.ok(aiTextOf(tail).includes(before) || before.length === 0, '补帧不得破坏已有正文');

    // 之后 live 帧照常驱动（补帧不得让会话变成「不再接流」）
    rt.dev.emit(f('text', { text: ' | 回前台后的增量' }), rt.hooks);
    await rt.clock.tick(300);
    assert.ok(aiTextOf(lastAi(rt.conv)).includes('回前台后的增量'), '回前台后 live 帧必须继续上屏');
});

/* S33b 回前台补帧不得重复渲染（后台期间已经上屏的帧不会被再消费一遍） */
await scenario('S33b 回前台补帧幂等：不得把已有历史重复渲染一遍', async () => {
    const sid = 'work-s33b';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = seedRounds(rt.dev, sid, 3);
    rt.dev.running = true;
    rt.dev.runId = 'run-4';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-4', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q4' }));
    rt.api.setActive(sid);
    await rt.clock.tick(200);
    const usersBefore = userTexts(rt.conv).length;
    const msgCountBefore = rt.conv.messages.length;
    rt.hooks.background();
    rt.hooks.foreground();
    await rt.clock.tick(500);
    assert.equal(userTexts(rt.conv).length, usersBefore, '补帧不得让用户行重复');
    assert.equal(rt.conv.messages.length, msgCountBefore, '没有新帧时补帧不得增加任何消息');
});

/* S34 【2026-12-11 用户报障「不切后台、跑久了运行中信息也不再加载，只有顶部计时在跳」】
 * 真因：resumeRunning / 退避重试在「补帧成功」时调 cancelResumeRetry，而它连同
 * 【运行看门狗】一起撤掉且永不重武装 → 之后 live 帧一旦漏收就再没有任何机制发现
 * 设备端的新帧 / 结束态。补帧成功 ≠ 会话终态：仍在 running 的会话看门狗必须在位。 */
await scenario('S34 补帧成功后看门狗必须仍在位：live 断流后仍能对账补帧并收口', async () => {
    const sid = 'work-s34';
    const rt = await makeRuntime({ sessionId: sid });
    let seq = seedRounds(rt.dev, sid, 3);
    rt.dev.running = true;
    rt.dev.runId = 'run-4';
    const f = (type, extra) => ({ eventSeq: seq++, type, sessionId: sid, runId: 'run-4', ...(extra || {}) });
    rt.dev.append(f('user', { text: 'Q4' }));
    rt.api.setActive(sid);
    await rt.clock.tick(200);
    assert.equal(lastAi(rt.conv).status, 'processing', '运行中会话尾条必须 processing');

    // ── 一次成功的补帧（列表变更提示 → refresh → resumeRunning → catchUpFrames ok）──
    // 旧实现在这里就把看门狗撤了。
    // 【列表行必须带内核权威 running=true】真实 /web/chat/sessions 行带 running
    // （与 replay 同一 is_busy 权威态）；缺字段时 convFromSessionRow 会 unmarkRunning，
    // 那是模拟失真、不是被测缺陷——这里按真实契约给行带上 running。
    rt.dev.sessionRows = [{ sessionId: sid, label: 'sim', time: rt.clock.now(), running: true }];
    rt.hooks.listChanged('created');
    await rt.clock.tick(1000);

    // ── live 链路断流：桌面 gate 订阅没了（重连/旧桌面/弱网丢帧），帧只落盘不到手机 ──
    rt.dev.gateEnabled = false;
    rt.dev.subscribers.clear();
    rt.dev.append(f('text', { text: '断流期间产出的正文' }));
    rt.dev.append(f('done', {}));
    rt.dev.running = false;
    // 断流后 live 帧确实到不了（前提），只能靠看门狗对账补帧
    assert.ok(!aiTextOf(lastAi(rt.conv)).includes('断流期间产出的正文'), 'live 断流后帧本端收不到（前提）');

    // ── 看门狗 15s 周期必须仍在跑：探针 + 补帧 + 收口 ──
    await rt.clock.tick(15_000 + 2000);
    const tail = lastAi(rt.conv);
    assert.ok(aiTextOf(tail).includes('断流期间产出的正文'),
        '补帧成功后看门狗不得被撤：断流期间落盘的正文必须被补回来（实际：' + JSON.stringify(aiTextOf(tail).slice(-60)) + '）');
    assert.equal(tail.status, 'done', '看门狗必须把已结束的轮收口（否则永久「思考中」+ 计时空跳）');
});

/* S35 挂起多卡时序（2026-12-14 用户报障「问答卡画在审批卡下面」回归场景）：
   一轮内先 HITL 审批挂起 → 批 → 续跑吐正文 → 再 ask_user 挂起 → 答 → 续跑吐正文。
   两张卡与各自正文必须同气泡按帧序垂直排列；旧缺陷形态：续跑段被 ensureStreamingTail
   新建气泡接管（尾条已被 done(suspended) 收成终态），问答卡落进新气泡画在审批卡下面。 */
await scenario('S35 挂起多卡时序：审批卡→续跑正文→问答卡→续跑正文 同气泡按帧序', async () => {
    const sid = 'work-s35';
    const rt = await makeRuntime({ sessionId: sid });
    let s = 1;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-35', ...(extra || {}) });
    rt.dev.running = true;
    rt.api.setActive(sid);
    await rt.clock.tick(50);
    rt.dev.emit(f('user', { text: 'Q35' }), rt.hooks);
    rt.dev.emit(f('text', { text: 'PRE-A' }), rt.hooks);
    await drainMicrotasks();
    // ① HITL 审批挂起（内核帧序：hitl 帧先于 done(suspended)，react/mod.rs 挂起分支）
    rt.dev.emit(f('hitl', { actionId: 'h-35', toolName: 'bash', command: 'npm install -g qhkit' }), rt.hooks);
    await drainMicrotasks();
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    let tail = lastAi(rt.conv);
    assert.equal(tail.status, 'done', '挂起收口必须落终态');
    const hitlCard = tail.blocks.find((b) => b.actionId === 'h-35');
    assert.ok(hitlCard != null && hitlCard.interact === 'hitl' && hitlCard.status === 'warn', '审批卡必须待审批');
    // ② 本端批准 → 续跑（必须锚定回卡所在尾条，不得新建气泡）
    rt.api.approveHitl(sid, 'h-35', true);
    await drainMicrotasks();
    rt.dev.running = true;
    rt.dev.emit(f('hitl_released', { actionId: 'h-35', approved: true }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('text', { text: 'MID-A' }), rt.hooks);
    await rt.clock.tick(200);
    // ③ 同一 run 续跑中再次 ask_user 挂起
    rt.dev.emit(f('question', { actionId: 'q-35', toolName: 'ask_user', args: { questions: [{ header: '译文确认', options: [{ label: '按方案执行' }, { label: '暂不' }] }] } }), rt.hooks);
    await drainMicrotasks();
    rt.dev.running = false;
    rt.dev.emit(f('done', { suspended: true }), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    const qCard = tail.blocks.find((b) => b.actionId === 'q-35');
    assert.ok(qCard != null, '问答卡必须建在审批卡所在尾条（不得落进新气泡）');
    assert.equal(rt.conv.messages.filter((m) => m.role === 'ai').length, 1,
        '整轮必须保持单气泡（续跑/再挂起不得拆出第二条 AI 消息）');
    // 垂直时序（展开态）：卡前正文 → 已闭环审批卡 → 续跑正文 → 待答问答卡
    const order = renderOrder(tail, false);
    const iPre = order.indexOf('TEXT:PRE-A');
    const iHitl = order.indexOf('CARD:resolved');
    const iMid = order.indexOf('TEXT:MID-A');
    const iQ = order.indexOf('CARD:question');
    assert.ok(iPre >= 0 && iHitl > iPre && iMid > iHitl && iQ > iMid,
        '垂直时序必须是 正文→审批卡→续跑正文→问答卡（实际：' + JSON.stringify(order) + '）');
    // ④ 作答第二段 → 续跑收口：最终正文 = 卡后新正文，已闭环卡常驻
    rt.dev.running = true;
    rt.api.answerQuestion(sid, 'q-35');
    await drainMicrotasks();
    rt.dev.emit(f('question_answered', { actionId: 'q-35', args: { answers: [{ index: 0, text: '按方案执行' }] } }), rt.hooks);
    await drainMicrotasks();
    rt.dev.emit(f('text', { text: 'POST-A' }), rt.hooks);
    await rt.clock.tick(200);
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    tail = lastAi(rt.conv);
    assert.equal(rt.conv.messages.filter((m) => m.role === 'ai').length, 1, '收口后仍必须单气泡');
    assert.equal(tail.text, 'POST-A', '最终正文必须是最后一段续跑正文');
    const finalOrder = renderOrder(tail, !tail.compactOpen && tail.summary.length > 0);
    const iResolved = finalOrder.indexOf('CARD:resolved');
    assert.ok(iResolved >= 0 && finalOrder.indexOf('FINAL:POST-A') > iResolved,
        '收口折叠态：已闭环卡常驻、最终正文在卡后（实际：' + JSON.stringify(finalOrder) + '）');
});

/* S36 user 帧文本兜底竞态守卫（codereview 2026-12-14 修复的回归锁）：
   本端 sendMessage 后登记（pendingUserEcho）还挂着时，到达的无 clientMessageId
   user 帧若文本与登记【不等】（旧设备端把续跑/他端消息改写成别的文本），
   不得被当本端 echo 误吞——必须按他端消息正常插入新轮，本地行文本不得被改写。
   旧缺陷形态：本地提问行被续跑帧覆写成「作答前原文」，用户看到提问被回滚。 */
await scenario('S36 在途发送期间文本不匹配的无 id user 帧：不得被 echo 兜底误吞', async () => {
    const sid = 'work-s36';
    const rt = await makeRuntime({ sessionId: sid });
    await rt.clock.tick(300);
    // 本端发送「继续」：乐观 user 行已插入，pendingUserEcho/pendingClientMsgId 已登记。
    // 必须等 input POST 受理完成（dev.running 由 input 桩置 true），否则 mock 返回 busy
    // 会回滚乐观行并清掉登记（sendMessage 的 busy 分支），竞态前提不成立
    const p = rt.api.sendMessage(sid, '继续');
    for (let i = 0; i < 40 && !rt.dev.running; i++) await drainMicrotasks();
    await drainMicrotasks();
    assert.equal(rt.dev.running, true, '前提：input 已受理（dev.running 置位）');
    const localRow = rt.conv.messages.filter((m) => m.role === 'user').pop();
    assert.ok(localRow != null && localRow.text === '继续', '本端乐观行必须是「继续」');
    // 旧设备端续跑/他端消息：无 clientMessageId 且文本 ≠ 登记（改写文本）
    rt.dev.running = true;
    let s = 100;
    const f = (type, extra) => ({ eventSeq: s++, type, sessionId: sid, runId: 'run-36', ...(extra || {}) });
    rt.dev.emit(f('user', { text: '他端改写文本' }), rt.hooks);
    await drainMicrotasks();
    assert.equal(localRow.text, '继续', '本地行文本不得被文本不匹配的无 id 帧覆写');
    assert.ok(rt.conv.messages.some((m) => m.role === 'user' && m.text === '他端改写文本'),
        '文本不匹配的无 id 帧必须按他端消息正常插入（不得被 echo 兜底误吞）');
    rt.dev.running = false;
    rt.dev.emit(f('done', {}), rt.hooks);
    await drainMicrotasks();
    await p;

    // 对照分支：本端 echo 回显帧（无 clientMessageId 的旧内核路径）且文本与登记精确
    // 相等 → 仍必须走文本兜底覆盖销账，不得插入第二条用户行（旧语义保持）
    const sid2 = 'work-s36b';
    const rt2 = await makeRuntime({ sessionId: sid2 });
    await rt2.clock.tick(300);
    const p2 = rt2.api.sendMessage(sid2, '继续');
    for (let i = 0; i < 40 && !rt2.dev.running; i++) await drainMicrotasks();
    await drainMicrotasks();
    const echoRow = rt2.conv.messages.filter((m) => m.role === 'user').pop();
    assert.ok(echoRow != null && echoRow.text === '继续', '本端乐观行必须是「继续」');
    const g = (type, extra) => ({ eventSeq: 200, type, sessionId: sid2, runId: 'run-36b', ...(extra || {}) });
    rt2.dev.emit(g('user', { text: '继续' }), rt2.hooks);
    await drainMicrotasks();
    const userRows = rt2.conv.messages.filter((m) => m.role === 'user');
    assert.equal(userRows.length, 1, 'echo 回显帧（文本与登记相等）不得插入第二条用户行');
    assert.equal(userRows[0].text, '继续', 'echo 销账后本地行文本保持');
    rt2.dev.running = false;
    rt2.dev.emit(g('done', {}), rt2.hooks);
    await drainMicrotasks();
    await p2;
});

/* S38 切设备列表隔离：旧设备慢响应不得回写新设备；切过去的同一拍就清空旧会话/工作区。
   这条必须走真实 activeDeviceId watch，不能只改一个普通对象后手动删行。 */
await scenario('S38 切设备同步清旧列表，旧设备慢请求不得复活工作区或会话', async () => {
    const rt = await makeRuntime({ sessionId: 'work-s38-old' });
    rt.env.setProjectRoots([], [{ name: '旧终端工作区', root: '/old/project' }]);
    rt.env.workspaceWrites.length = 0;
    const oldProject = rt.dev.request.bind(rt.dev);
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.resolve = resolve; });
    let holdOld = true;
    rt.dev.request = async (method, apiPath, query, body, root) => {
        if (holdOld && (apiPath === '/web/chat/projects' || apiPath === '/web/chat/sessions')) await gate.promise;
        return oldProject(method, apiPath, query, body, root);
    };
    const oldRefresh = rt.mod.refreshConversations();
    await drainMicrotasks();
    assert.equal(rt.api.listLoading.value, true, '前提：旧设备列表请求仍在途');

    const newDevice = makeDevice(rt.clock, { sessionId: 'work-s38-new' });
    newDevice.sessionRows = [{ sessionId: 'work-s38-new', label: '新终端任务', time: rt.clock.now() }];
    rt.env.link.request = (method, apiPath, query, body, root) => newDevice.request(method, apiPath, query, body, root);
    rt.env.devices.activeDeviceId.value = 'dev-2';
    assert.equal(rt.api.conversations.value.length, 0, '同一拍必须清掉旧终端任务，不得等新 watch 或新响应');
    assert.equal(rt.api.activeConvId.value, '', '同一拍解除旧会话绑定');
    assert.deepEqual(rt.env.workspaces.projects.value, [], '同一拍清掉旧终端工作区');
    assert.equal(rt.api.listSettled.value, false, '新设备首屏重新进入加载态');

    // ensureConnected 的 mock 会排空 60 轮微任务，调用方还需下一轮才续跑；
    // 等到真实 sessions 请求出现，而不是把「连接尚未返回」误判成刷新被吞。
    for (let i = 0; i < 8 && !newDevice.requests.some((r) => r.path === '/web/chat/sessions'); i++) await drainMicrotasks();
    assert.ok(newDevice.requests.some((r) => r.path === '/web/chat/sessions'), '旧 loading 锁不得吞掉新设备首拉');
    holdOld = false;
    gate.resolve();
    await oldRefresh;
    for (let i = 0; i < 8 && rt.api.listLoading.value; i++) await drainMicrotasks();
    assert.deepEqual(rt.api.conversations.value.map((c) => c.id), ['work-s38-new'], '最终只能展示新终端任务');
    assert.equal(rt.api.listLoading.value, false, '新请求完成后必须解除骨架');
    assert.equal(rt.api.listSettled.value, true, '新设备首屏已 settle');
    assert.ok(rt.env.workspaceWrites.every((w) => w.named.every((p) => !String(p.root).includes('/old/'))),
        '旧设备项目响应不得在新设备上写回');

    // 展开/翻页是另一条列表写入路径，同样按 deviceId+generation 隔离。
    rt.env.devices.activeDeviceId.value = 'dev-3';
    rt.api.conversations.value.push({ id: 'new-only', title: '新设备', workspace: '__chat__', pinned: false, updatedAt: 0, messages: [] });
    rt.api.loadWorkspaceSessions('');
    await drainMicrotasks();
    rt.env.devices.activeDeviceId.value = 'dev-4';
    await rt.clock.tick(500);
    await drainMicrotasks();
    assert.ok(!rt.api.conversations.value.some((c) => c.id === 'new-only'), '旧设备分页响应不得污染下一次切换');
});

const failed = results.filter(([, ok]) => !ok);
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' scenarios passed');
if (failed.length) {
    process.exitCode = 1;
} else {
    console.log('ALL PASS — 行为级模拟（真实 hook 代码 + 虚拟时钟 + 可编程链路）');
}
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
