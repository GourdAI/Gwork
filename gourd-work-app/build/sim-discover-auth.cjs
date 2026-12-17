'use strict';

/* 行为级回归：执行真实 .uvue script（TypeScript transpile）及 Vue reactive watcher。 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');
const vue = require('vue');

const appRoot = path.join(__dirname, '..');
const uvuePath = path.join(appRoot, 'components/app-connector-detail-sheet/app-connector-detail-sheet.uvue');
const uvue = fs.readFileSync(uvuePath, 'utf8');
const scriptStart = uvue.indexOf('<script setup lang="ts">');
const scriptEnd = uvue.indexOf('</script>', scriptStart);
assert.ok(scriptStart >= 0 && scriptEnd > scriptStart, '详情弹层必须有 script setup');
const script = uvue.slice(scriptStart + '<script setup lang="ts">'.length, scriptEnd);
const ast = ts.createSourceFile(uvuePath, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
assert.equal(ast.parseDiagnostics.length, 0, '真实 .uvue script 必须语法可解析');

function compile(source) {
    const output = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None }
    });
    assert.ok(output.outputText.length > 0, '源码必须能转译');
    return output.outputText;
}

// 只移除 SFC 的 import 声明，其余组件逻辑（含 watch）完整执行。
const executableScript = ast.statements
    .filter((statement) => !ts.isImportDeclaration(statement))
    .map((statement) => script.slice(statement.getStart(ast), statement.end))
    .join('\n');
const componentSource = compile(executableScript);

const discoverPath = path.join(appRoot, 'utils/gwork-discover.ts');
const discover = fs.readFileSync(discoverPath, 'utf8');
const cancelAst = ts.createSourceFile(discoverPath, discover, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const cancelNode = cancelAst.statements.find((statement) =>
    ts.isFunctionDeclaration(statement) && statement.name && statement.name.text === 'cancelConnectorAuth');
assert.ok(cancelNode, 'cancelConnectorAuth 必须是可抽取的真实函数');
const cancelFunction = compile(discover.slice(cancelNode.getStart(cancelAst), cancelNode.end).replace(/^export\s+/, ''));

function makeHarness(overrides = {}) {
    const props = vue.reactive({
        visible: true, marketId: '', serverName: '', fallbackName: '', fallbackDesc: '', fallbackLogo: '',
        kind: 'mcp', authKind: 'oauth', busy: false, installError: ''
    });
    const clearCalls = [];
    const navCalls = [];
    const cleanups = [];
    let nextTimer = 1;
    const timers = new Map();
    const deps = {
        computed: vue.computed,
        ref: vue.ref,
        watch: vue.watch,
        onUnmounted: (callback) => cleanups.push(callback),
        defineOptions: () => {},
        defineProps: () => props,
        defineEmits: () => () => {},
        props,
        i18n: { global: { t: (key) => key } },
        errorToMessage: (error) => String(error.message || error),
        HTML_PREVIEW_KEY: 'preview',
        fetchConnectorDetail: async () => ({ id: 'default', name: '', chineseName: '', description: '', logoUrl: '', kind: 'mcp', authKind: 'oauth', readme: '', detailPage: '' }),
        fetchConnectorAuthState: async () => ({ authType: 'oauth', hasCredential: false, credentialUsable: false, authDeviceFlow: false, label: '', helpUrl: '', helpText: '' }),
        saveConnectorToken: async () => {},
        startConnectorOAuth: async () => 'https://auth.example/authorize',
        startConnectorDeviceAuth: async () => ({ userCode: 'code', verificationUri: 'https://auth.example/verify' }),
        pollConnectorAuthStatus: async () => ({ phase: 'waiting_for_browser', error: '' }),
        cancelConnectorAuth: async (name) => { clearCalls.push(name); },
        clearConnectorCredential: async () => {},
        uni: {
            setStorageSync: (key, value) => navCalls.push(['store', key, value]),
            navigateTo: (args) => navCalls.push(['navigate', args.url]),
            setClipboardData: () => {}
        },
        setTimeout: (callback, delay) => {
            const timer = nextTimer++;
            timers.set(timer, { callback, delay });
            return timer;
        },
        clearTimeout: (timer) => { timers.delete(timer); },
        ...overrides
    };
    const exposed = [
        'loadDetail', 'loadAuth', 'onReload', 'onStartOAuth', 'onCancelOAuth', 'onSaveToken',
        'onClearCredential', 'pollOnce', 'cancelOAuthOnDismiss', 'verificationUriHost',
        'isLoopbackVerificationUri', 'onOpenVerify', 'resetFlow'
    ];
    const suffix = `\nreturn { props, cleanups, refs: { detail, loading, loadError, authLoaded, authType, connected,
        authDeviceFlow, tokenLabel, authHelpUrl, authHelpText, authBusy, authError, phase, userCode,
        verificationUri, authorizationUrl, tokenInput, keyboardHeight }, get generation() { return generation; },
        setActiveAuthName: (name) => { activeAuthName = name; }, ${exposed.join(', ')} };`;
    const prelude = `const cleanups = deps.cleanups;\nconst { computed, ref, watch, onUnmounted, defineOptions, defineProps, defineEmits,
        i18n, errorToMessage, HTML_PREVIEW_KEY, fetchConnectorDetail, fetchConnectorAuthState,
        saveConnectorToken, startConnectorOAuth, startConnectorDeviceAuth, pollConnectorAuthStatus,
        cancelConnectorAuth, clearConnectorCredential, uni, setTimeout, clearTimeout } = deps;\n`;
    const factory = new Function('deps', 'vue', prelude + componentSource + suffix);
    const component = factory(deps, vue);
    return { ...component, clearCalls, navCalls, timers, cleanups, deps };
}

async function flushPromises() {
    await Promise.resolve();
    await Promise.resolve();
    await vue.nextTick();
    await new Promise((resolve) => setImmediate(resolve));
    await vue.nextTick();
}

(async () => {
    // A/B 乱序：直接执行真实加载函数，旧响应不能覆盖后发快照。
    {
        const detailResolvers = {};
        const authResolvers = {};
        const h = makeHarness({
            fetchConnectorDetail: (id) => new Promise((resolve) => { detailResolvers[id] = resolve; }),
            fetchConnectorAuthState: (name) => new Promise((resolve) => { authResolvers[name] = resolve; })
        });
        h.props.marketId = 'A'; h.props.serverName = 'A';
        await vue.nextTick();
        const detailA = detailResolvers.A;
        const authA = authResolvers.A;
        h.props.marketId = 'B'; h.props.serverName = 'B';
        await vue.nextTick();
        const detailB = detailResolvers.B;
        const authB = authResolvers.B;
        detailB({ id: 'B' }); authB({ authType: 'oauth', hasCredential: true, credentialUsable: true });
        await flushPromises();
        detailA({ id: 'A' }); authA({ authType: 'token', hasCredential: false, credentialUsable: false });
        await flushPromises();
        assert.equal(h.refs.detail.value.id, 'B');
        assert.equal(h.refs.authType.value, 'oauth');
        assert.equal(h.refs.connected.value, true);
        console.log('PASS discover-auth: 真实 .uvue loadDetail/loadAuth 的 generation + 快照防 A/B 乱序覆盖');
    }

    // 安装完成 serverName 从空变为非空时，真实 watcher 必须加载新凭据状态。
    {
        const authNames = [];
        const h = makeHarness({ fetchConnectorAuthState: async (name) => {
            authNames.push(name);
            return { authType: 'token', hasCredential: false, credentialUsable: false, label: '', helpUrl: '', helpText: '' };
        } });
        h.props.serverName = 'installed-after-market';
        await flushPromises();
        assert.deepEqual(authNames, ['installed-after-market']);
        assert.equal(h.refs.authLoaded.value, true);
        console.log('PASS discover-auth: 安装后 serverName 变化由真实 watcher 拉取授权状态');
    }

    // 关闭发生于 OAuth start pending：不盲目 cancel；start 成功后用启动时快照补偿取消。
    {
        let resolveStart;
        const h = makeHarness({ startConnectorOAuth: () => new Promise((resolve) => { resolveStart = resolve; }) });
        h.props.serverName = 'connector-start-snapshot';
        h.onStartOAuth();
        h.props.visible = false;
        await flushPromises();
        assert.deepEqual(h.clearCalls, [], 'start 未确定成功前不能取消不存在的会话');
        h.props.serverName = 'different-connector';
        await flushPromises();
        resolveStart('https://auth.example/authorize');
        await flushPromises();
        assert.deepEqual(h.clearCalls, ['connector-start-snapshot'], '必须按启动时 serverName 快照取消');
        assert.equal(h.refs.phase.value, '');
        console.log('PASS discover-auth: 关闭启动中的 OAuth 后响应成功按启动连接器快照补 cancel');
    }

    // onUnmounted 必须作废并补偿 pending start。
    {
        let resolveStart;
        const h = makeHarness({ startConnectorOAuth: () => new Promise((resolve) => { resolveStart = resolve; }) });
        h.props.serverName = 'unmounted-connector';
        h.props.authKind = 'oauth';
        h.onStartOAuth();
        for (const cleanup of h.cleanups) cleanup();
        resolveStart('https://auth.example/authorize');
        await flushPromises();
        assert.deepEqual(h.clearCalls, ['unmounted-connector']);
        console.log('PASS discover-auth: unmount 会使 pending OAuth 失效并补发 best-effort cancel');
    }

    // 已有会话取消在途时，同名新 start 必须等取消完成，避免新会话被旧 cancel 取消。
    {
        let finishCancel;
        const cancelGate = new Promise((resolve) => { finishCancel = resolve; });
        const h = makeHarness({
            cancelConnectorAuth: async (name) => { h.clearCalls.push(name); await cancelGate; },
            startConnectorOAuth: async () => 'https://auth.example/new-session'
        });
        h.props.serverName = 'same-connector';
        h.refs.phase.value = 'waiting';
        h.setActiveAuthName('same-connector');
        h.onCancelOAuth();
        await flushPromises();
        h.onStartOAuth();
        await flushPromises();
        assert.deepEqual(h.clearCalls, ['same-connector']);
        assert.equal(h.refs.phase.value, '', 'cancel 未完成前不可开始同名新会话');
        finishCancel();
        await flushPromises();
        assert.equal(h.refs.phase.value, 'waiting');
        assert.deepEqual(h.clearCalls, ['same-connector']);
        console.log('PASS discover-auth: 同名 OAuth start 等待旧 cancel 完成');
    }

    // idle ≠ 失败：终态被别的轮询方消费掉时，凭据可能其实已经落盘。
    {
        const h = makeHarness({
            pollConnectorAuthStatus: async () => ({ phase: 'idle', error: '' }),
            fetchConnectorAuthState: async () => ({ authType: 'oauth', hasCredential: false, credentialUsable: false, authDeviceFlow: false, label: '', helpUrl: '', helpText: '' })
        });
        h.props.serverName = 'idle-connector';
        h.onStartOAuth();
        await flushPromises();
        const pending = [...h.timers.entries()];
        assert.ok(pending.length > 0, 'waiting 状态应有轮询定时器');
        const [timerId, timer] = pending[pending.length - 1];
        h.timers.delete(timerId);
        timer.callback();
        await flushPromises();
        assert.equal(h.refs.authError.value, 'discover.authFailed', '凭据确实不可用才报失败');
        assert.equal([...h.timers.values()].length, 0);
        console.log('PASS discover-auth: idle 且凭据不可用 → 显示本地化错误并停止轮询');
    }

    // idle 但凭据已可用：终态被别人消费，授权其实成功，绝不能报失败。
    {
        let stateCalls = 0;
        const h = makeHarness({
            pollConnectorAuthStatus: async () => ({ phase: 'idle', error: '' }),
            fetchConnectorAuthState: async () => {
                stateCalls += 1;
                // 第一次（弹层打开/开始前）无凭据；idle 之后回查发现凭据已落盘。
                return stateCalls === 1
                    ? { authType: 'oauth', hasCredential: false, credentialUsable: false, authDeviceFlow: false, label: '', helpUrl: '', helpText: '' }
                    : { authType: 'oauth', hasCredential: true, credentialUsable: true, authDeviceFlow: false, label: '', helpUrl: '', helpText: '' };
            }
        });
        h.props.serverName = 'idle-but-authorized';
        h.onStartOAuth();
        await flushPromises();
        const pending = [...h.timers.entries()];
        const [timerId, timer] = pending[pending.length - 1];
        h.timers.delete(timerId);
        timer.callback();
        await flushPromises();
        assert.equal(h.refs.connected.value, true, '凭据已可用必须翻成已授权');
        assert.equal(h.refs.authError.value, '', '终态被消费但授权成功时不得报失败');
        assert.equal([...h.timers.values()].length, 0);
        console.log('PASS discover-auth: idle 但凭据已落盘 → 回查 state 判成功，不误报失败');
    }

    // 实际 gwork-discover.ts cancel 对 prep 和 request 拒绝均 best-effort。
    {
        const cancel = new Function('prep', 'request', `${cancelFunction}; return cancelConnectorAuth;`);
        await cancel(async () => { throw new Error('offline'); }, async () => {})('offline-connector');
        await cancel(async () => {}, async () => { throw new Error('request failed'); })('request-connector');
        console.log('PASS discover-auth: cancelConnectorAuth 对 prep/request 失败均不抛 rejection');
    }

    // loopback 验证 URI 不得打开手机 web-view；外部 HTTPS 保持可打开。
    {
        const h = makeHarness();
        for (const uri of [
            'http://localhost:8080/verify?code=secret', 'https://localhost/verify',
            'http://127.0.0.1:5050/verify', 'https://127.0.0.1/verify',
            'http://[::1]:8080/verify', 'https://[::1]/verify'
        ]) {
            assert.equal(h.isLoopbackVerificationUri(uri), true, uri);
            h.refs.verificationUri.value = uri;
            h.onOpenVerify();
            assert.equal(h.navCalls.length, 0, 'loopback URI 不得启动 web-view');
            assert.equal(h.refs.authError.value, 'discover.authFailed');
        }
        h.refs.verificationUri.value = 'https://auth.example/verify?user_code=visible';
        h.onOpenVerify();
        assert.equal(h.navCalls.length, 2, '非回环 HTTPS URI 应写入预览并导航');
        assert.equal(h.verificationUriHost('http://user@localhost:8080/path'), 'localhost');
        assert.equal(h.verificationUriHost('https:/bad-authority'), '');
        console.log('PASS discover-auth: localhost/127.0.0.1/[::1] 被拒绝，公网 HTTPS 可打开');
    }
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
