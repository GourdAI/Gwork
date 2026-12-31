'use strict';
/** 定时任务选择器的行为级回归：执行真实 TS，不复制技能拆分或模型解析实现。 */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const ts = require('typescript');
const vue = require('vue');
const APP = path.join(__dirname, '..');

function loadTs(file, mocks = {}) {
	const source = fs.readFileSync(file, 'utf8');
	const code = ts.transpileModule(source, {
		compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }
	}).outputText;
	const mod = { exports: {} };
	const localRequire = (spec) => {
		if (mocks[spec]) return mocks[spec];
		if (spec === 'vue') return vue;
		throw new Error('unexpected import ' + spec + ' from ' + file);
	};
	new Function('require', 'module', 'exports', '__DEV__', code)(localRequire, mod, mod.exports, false);
	return mod.exports;
}

(async () => {
	const skills = loadTs(path.join(APP, 'utils/scheduled-skills.ts'));
	for (const separator of [' ', '\t', '\n', '\r\n', '\u00a0', '\u3000']) {
		const split = skills.splitScheduledSkillPrefix('/alpha' + separator + '正文', ['alpha']);
		assert.deepEqual(split, { ids: ['alpha'], text: '正文' });
		assert.equal(skills.composeScheduledSkillPrompt(split.text, split.ids), '/alpha 正文');
	}
	assert.deepEqual(skills.splitScheduledSkillPrefix('/tmp 目录', []), { ids: [], text: '/tmp 目录' });
	assert.equal(skills.composeScheduledSkillPrompt('/tmp 目录', []), '/tmp 目录');
	assert.equal(skills.composeScheduledSkillPrompt('/alpha\r\n正文', ['alpha']), '/alpha 正文');
	assert.equal(skills.composeScheduledSkillPrompt('/alpha /beta\n正文', ['alpha', 'beta']), '/alpha /beta 正文');
	assert.equal(skills.composeScheduledSkillPrompt('/tmp 目录', ['alpha']), '/alpha /tmp 目录');
	console.log('PASS skill-prefix: real-list matching, Unicode whitespace, idempotent selected-prefix composition');

	const activeDeviceId = vue.ref('device-a');
	const online = vue.ref(true);
	const pending = new Map();
	const requests = [];
	const devices = {
		activeDeviceId,
		deviceOnline: vue.computed(() => online.value && activeDeviceId.value.length > 0),
		deviceName: vue.computed(() => activeDeviceId.value),
		devices: vue.ref([]),
		selectDevice(id) { activeDeviceId.value = id; }
	};
	const mocks = {
		'@/locale/i18n.ts': { i18n: { global: { t: (key) => key } } },
		'@/utils/builtin-icon.ts': { hydrateIconUrls() {} },
		'@/utils/tools.ts': { fieldString: (row, key) => typeof row[key] === 'string' ? row[key] : '' },
		'@/utils/gwork-auth.ts': { gworkSignedIn: () => vue.ref(true) },
		'@/utils/gwork-link.ts': {
			ensureConnected: async () => {},
			kernelOk: (body) => Number(body.code) === 200,
			request: (method, route, query, form) => new Promise((resolve, reject) => {
				const item = { method, route, query, form, device: activeDeviceId.value, resolve, reject };
				requests.push(item);
				if (!pending.has(route)) pending.set(route, []);
				pending.get(route).push(item);
			})
		},
		'@/hooks/useDevices': { useDevices: () => devices },
		'@/hooks/useWorkspaces': {
			workspaceLabel: (root) => root,
			useWorkspaces: () => ({ current: vue.ref(''), workspaces: vue.ref([]), setCurrent() {} })
		},
		'@/data/app-data': { DEFAULT_WORKSPACE: '__chat__', PERMISSIONS: [{ name: 'default' }, { name: 'full' }] }
	};
	const hook = loadTs(path.join(APP, 'hooks/useRunEnv.ts'), mocks);
	const env = hook.useRunEnv();
	env.selectedSkills.value = ['chat-skill'];
	env.connectorStates.value = { cloud: true };
	const chatSelection = { ...env.connectorStates.value };

	const first = hook.refreshModelOptions();
	await Promise.resolve();
	const firstRequest = requests.find((r) => r.route === '/web/chat/models');
	assert.ok(firstRequest, 'first model request must be sent');
	activeDeviceId.value = 'device-b';
	await vue.nextTick();
	await Promise.resolve();
	const secondRequest = requests.filter((r) => r.route === '/web/chat/models').find((r) => r.device === 'device-b');
	assert.ok(secondRequest, 'device switch must invalidate the in-flight lock and fetch the new device list');
	secondRequest.resolve({ code: 200, data: { list: [{ name: 'model-b', model: 'b', thinkingLevels: ['high'] }], contextOptions: [128000] } });
	await vue.nextTick();
	assert.equal(env.models.value[0].name, 'model-b');
	firstRequest.resolve({ code: 200, data: { list: [{ name: 'model-a', model: 'a', thinkingLevels: ['max'] }], contextOptions: [1000000] } });
	await first;
	assert.equal(env.models.value[0].name, 'model-b', 'late device-A response must not overwrite device-B models');
	assert.equal(env.contextWindows.value[0].value, '128000', 'late response must not overwrite context options');
	console.log('PASS model-options: device switch starts a fresh request; stale response and stale finally cannot overwrite/unlock new state');

	// 设备切换会按设计清空会话资产；隔离测试在新设备上建立聊天选集。
	env.selectedSkills.value = ['chat-skill'];
	env.connectorStates.value = { cloud: true };
	const countModels = requests.filter((r) => r.route === '/web/chat/models').length;
	const connectorsRefresh = env.refreshConnectors(true);
	await Promise.resolve();
	assert.equal(requests.filter((r) => r.route === '/web/settings/mcp/servers').length, 1);
	pending.get('/web/settings/mcp/servers')[0].resolve({ code: 200, data: [{ name: 'cloud', enabled: true }] });
	await Promise.resolve();
	assert.equal(requests.filter((r) => r.route === '/web/settings/mcp/cli/list').length, 1);
	pending.get('/web/settings/mcp/cli/list')[0].resolve({ code: 200, data: { connectors: [] } });
	await connectorsRefresh;
	assert.deepEqual(env.connectorStates.value, chatSelection, 'detached list loading must not rewrite chat connector state');
	assert.equal(requests.filter((r) => r.route === '/web/chat/models').length, countModels, 'detached connectors must not read the chat session echo');
	console.log('PASS connectors: optionsOnly loads assets without a chat-session echo');

	const skillRequest = env.refreshSkills(true);
	await Promise.resolve();
	pending.get('/web/settings/skills/installed')[0].resolve({ code: 200, data: [] });
	await skillRequest;
	assert.deepEqual(env.selectedSkills.value, ['chat-skill'], 'detached skills must not consume chat selection');
	console.log('PASS skills: optionsOnly does not prune the chat selection');

	assert.deepEqual(hook.parseModelRows({ list: [{ name: 'limited', model: 'x', thinkingLevels: ['low', 'high'] }] })[0].thinkingLevels, ['low', 'high']);
	const sheetSource = fs.readFileSync(path.join(APP, 'components/app-model-sheet/app-model-sheet.uvue'), 'utf8');
	assert.match(sheetSource, /valid \? currentThink\.value : 'auto'/);
	console.log('PASS model-change: detached picker drops an unsupported old thinking level to auto');
	console.log('\nALL SCHEDULED SELECTOR CHECKS PASSED');
})().catch((error) => { console.error(error); process.exitCode = 1; });
