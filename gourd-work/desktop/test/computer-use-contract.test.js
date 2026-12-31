/**
 * 电脑控制（Computer Use）契约回归。
 *
 * ── 用户需求 ──────────────────────────────────────────────────────────────
 * 「内核没有 Computer Use 的能力……借鉴 zcode / qoder / codex / Claude Code / dsh，
 *   在输入框中可以关闭和启用电脑控制。」
 *
 * ── 钉死的契约 ────────────────────────────────────────────────────────────
 * 前端：双宿主 DOM（欢迎页托盘 + 对话页工具栏）、脚本装载顺序、会话开关不继承、
 *       打开必须过风险确认（勾选才可点）、i18n 键集（12 语言）、关闭走真实接口。
 * 后端（源码接线断言，行为级由 Rust 单测承担）：
 *       SessionContext.computerUse、/web/chat/computer/select 路由、chat_models 回显、
 *       run 路径 gate 注入、ToolGate 双端门控、**子代理只能继承不能自授**。
 *
 * 为什么这些必须钉死（每一条都对应一个真实会复发的问题）：
 *   - 「打开不需确认」= 用户点一下就把键鼠交出去，没有任何刹车。
 *   - 「新会话继承上一会话的开启态」= 新建对话默认就能截屏。
 *   - 「子代理定义能自授」= 项目目录里的一个 md 文件能拿到用户的键盘鼠标。
 *   - 「关闭时工具从注册表消失」= 模型猜到名字时拿到 "Unknown tool"，反复换名字
 *     重试而不是告诉用户去拨开关。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const UI = path.join(ROOT, 'gourd-work', 'desktop', 'ui');
const CORE = path.join(ROOT, 'gourd-work', 'core', 'src');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

const computerJs = read(path.join(UI, 'js', 'app-computer-use.js'));
/* 【2026-12-17 公共封装】风险确认弹窗已收敛到 app-composer-kit.js（聊天页与定时任务页共用）。 */
const kitJs = read(path.join(UI, 'js', 'app-composer-kit.js'));
const chatHtml = read(path.join(UI, 'chat.html'));
const bootstrap = read(path.join(UI, 'js', 'app-bootstrap.js'));
const historyJs = read(path.join(UI, 'js', 'app-history.js'));
const appCss = read(path.join(UI, 'css', 'app.css'));
const serverMod = read(path.join(CORE, 'server', 'mod.rs'));
const sessionMod = read(path.join(CORE, 'session', 'mod.rs'));
const registryRs = read(path.join(CORE, 'tools', 'registry.rs'));
const agentsRs = read(path.join(CORE, 'agents', 'mod.rs'));
const teamRs = read(path.join(CORE, 'team', 'mod.rs'));
const agentToolRs = read(path.join(CORE, 'tools', 'agent.rs'));
const computerToolRs = read(path.join(CORE, 'tools', 'computer.rs'));
const promptRs = read(path.join(CORE, 'react', 'prompt.rs'));

const I18N_KEYS = [
    'computer_title', 'computer_off', 'computer_on',
    'computer_confirm_title', 'computer_confirm_desc',
    'computer_risk_screen', 'computer_risk_screen_desc',
    'computer_risk_click', 'computer_risk_click_desc',
    'computer_risk_key', 'computer_risk_key_desc',
    'computer_ack', 'computer_allow', 'computer_cancel',
    'computer_toast_on', 'computer_toast_off', 'computer_failed',
];

test('① 双宿主 DOM：欢迎页托盘 + 对话页工具栏各有一个开关，id 不重复', () => {
    /* 【2026-12-17 用户拍板「整个对话框抽成公共的，三处共用一个组件」】
       骨架已收进 app-composer-dom.js，chat.html 里换成占位节点。断言改读公共组件的
       **真实产出** —— 钉的是「节点存在、唯一、且位置与现状一致」，不是文件位置。 */
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    const welcome = composerDom.html(composerDom.CONFIGS.welcome);
    const chat = composerDom.html(composerDom.CONFIGS.chat);
    for (const id of ['welcomeComputerSelector', 'welcomeComputerCurrent', 'chatComputerSelector', 'chatComputerCurrent']) {
        const n = (welcome + chat).split('id="' + id + '"').length - 1;
        assert.equal(n, 1, id + ' 必须恰好出现一次');
    }
    assert.match(welcome, /class="computer-selector composer-tray-item" id="welcomeComputerSelector"/,
        '欢迎页宿主在 composer-tray 内（与项目/权限/连接器选择器并排）');
    assert.match(chat, /class="computer-selector composer-tray-item" id="chatComputerSelector"/,
        '对话页宿主在 input-toolbar 左区');
    // 静态 label 带 data-i18n（首帧翻译），开/关文案由 JS 动态改写
    assert.match(welcome + chat, /class="computer-label" data-i18n="app\.computer_off"/);
    // 无障碍：开关必须暴露按压态
    assert.match(welcome + chat, /aria-pressed="false"/);
});

test('② 脚本装载：app-computer-use.js 在 app-access-mode / app-connector-picker 之后', () => {
    const at = bootstrap.indexOf('/js/app-computer-use.js');
    assert.ok(at > 0, '必须在 app-bootstrap 的装载清单里');
    assert.ok(at > bootstrap.indexOf('/js/app-access-mode.js'), '须在访问档位之后（同族钩子链）');
    assert.ok(at > bootstrap.indexOf('/js/app-connector-picker.js'), '须在连接器之后（同族钩子链）');
});

test('③ 打开必须过风险确认，且必须勾选后才可点（弹窗本体在公共层）', () => {
    // 本文件仍必须有 openConfirm，且它**只**把「同意」回调交给公共层
    assert.match(computerJs, /function openConfirm\(\)/, '必须有确认入口');
    assert.match(computerJs, /GourdComposerKit\.openComputerConfirm\(function \(\) \{ apply\(true\); \}\)/,
        '同意回调必须挂在公共层确认框上（裸调 apply(true) = 静默交出键鼠）');
    // 公共层缺席（装载顺序被改坏）时绝不放行：宁可点不动，也不能没有确认就交出键鼠
    const tail = computerJs.slice(computerJs.indexOf('function openConfirm()'));
    assert.match(tail, /GourdComposerKit\.openComputerConfirm[\s\S]*?return;/,
        '公共层可用时走公共层并 return');
    assert.match(tail, /console\.error\([\s\S]{0,160}?拒绝静默开启/, '公共层缺席时必须留痕并拒绝开启');
    // 确认按钮初始禁用，勾选后才放开（公共层）
    assert.match(kitJs, /access-allow-btn" disabled/, '确认按钮初始必须禁用');
    assert.match(kitJs, /\$allow\.prop\('disabled', !this\.checked\)/, '勾选才启用');
    // 兜底路径不许静默打开：layer 不可用时也必须过一道确认，绝不能直接 onAllow()
    assert.match(kitJs, /if \(!layer\) \{[\s\S]{0,700}?return;/,
        'layer 不可用时必须走兜底分支并 return');
    const noLayer = kitJs.slice(kitJs.indexOf('if (!layer)'), kitJs.indexOf('if (!layer)') + 700);
    for (const m of noLayer.matchAll(/onAllow()/g)) {
        // onAllow() 只能出现在某个回调体内部：从最近的 `function () {` 到调用点之间
        // 不允许出现语句结束（;）或块结束（}）——否则就是裸调 = 静默交出键鼠。
        const head = noLayer.slice(0, m.index);
        const open = head.lastIndexOf('function () {');
        assert.ok(open >= 0, '兜底分支里 onAllow() 必须挂在确认回调上：' + head.slice(-40));
        const between = head.slice(open);
        assert.doesNotMatch(between, /[;}]/, 'onAllow() 前不得有语句边界（裸调 = 静默开启）：' + between);
    }
    // 【2026-12-15 code review 修正】兜底必须是「另一道确认门」，不能是死按钮
    assert.match(noLayer, /window\.layConfirm\(/,
        'layer 不可用时必须降级到 layConfirm（应用内确认框），不能只写控制台变成死按钮');
    assert.match(noLayer, /console\.error\(/,
        'layConfirm 也不可用时必须 console.error 留痕并拒绝开启（绝不静默交出键鼠）');
    // 三条风险必须都在（公共层渲染；用 includes 判字面量，避免正则转义歧义）
    for (const k of ['screen', 'click', 'key']) {
        assert.ok(kitJs.includes("riskItemHtml('" + k + "')"), '风险项 ' + k + ' 必须展示');
    }
    // 关闭不需要确认
    assert.match(computerJs, /if \(enabled\) \{ apply\(false\); return; \}/, '关闭直接生效');
});

test('④ 会话语义：新会话一律从「关」起步；本端有认知时不被后端回显覆盖', () => {
    assert.match(computerJs, /var enabled = false;/, '默认必须是关');
    assert.match(computerJs, /enabled = false;\s*\n\s*fetchSessionState\(sessionId\);/,
        '未知会话一律从关起步，不得继承上一会话');
    assert.match(computerJs, /if \(sessionStateMap\[sessionId\] !== undefined\) return;/,
        '本端已有认知时，后端回显不得覆盖（本地选择可能刚发生而持久化尚在途中）');
    // 回显失败必须保持关闭——默认必须安全
    assert.match(computerJs, /fail\(function \(\) \{ \/\* 回显失败保持关闭——默认必须安全 \*\/ \}\)/);
});

test('⑤ 开关走真实接口，且带会话归属头', () => {
    assert.match(computerJs, /SELECT_URL = '\/web\/chat\/computer\/select'/);
    assert.match(computerJs, /data: \{ sessionId: session, computerUse: target \? 'true' : 'false' \}/);
    assert.match(computerJs, /window\.sessionCwdHeaders\(session\)/,
        '必须带 X-Session-Cwd，否则 context.json 落到全局根而 run 读项目绑定的那个');
    // 失败必须回滚
    assert.match(computerJs, /function rollback\(\)/);
    assert.match(computerJs, /showToast\(t\('app\.computer_failed'\), 'error'\)/);
});

test('⑥ 回显接线：app-history 在同一响应里回填 computerUse', () => {
    assert.match(historyJs, /GourdComputerUse\.applyServerState\(sessionId, data\.computerUse === true\)/,
        '必须与模型/档位/连接器共用同一次 /web/chat/models 响应，不额外发请求');
});

test('⑦ 样式：开启态必须一眼可辨（警示色），不能和「启用连接器」长得一样', () => {
    assert.match(appCss, /\.computer-selector\.is-on \.computer-selector-current/);
    const onRule = appCss.slice(appCss.indexOf('.computer-selector.is-on'));
    assert.ok(/--color-warning|--color-danger/.test(onRule.slice(0, 300)),
        '开启态必须用警示/危险色，不能用 accent');
});

test('⑧ i18n：12 语言键集齐全且非空', () => {
    const dir = path.join(UI, 'locales');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
    assert.equal(files.length, 12, '语言包数量');
    for (const f of files) {
        const j = JSON.parse(read(path.join(dir, f)));
        assert.ok(j.app, f + ' 必须有 app 段');
        for (const k of I18N_KEYS) {
            assert.equal(typeof j.app[k], 'string', f + ' 缺 app.' + k);
            assert.ok(j.app[k].trim().length > 0, f + ' 的 app.' + k + ' 不能为空');
        }
    }
});

test('⑨ 后端：SessionContext 持久化 + 路由 + 回显 + run 路径注入', () => {
    assert.match(sessionMod, /pub computer_use: Option<bool>/, '必须持久化到 context.json');
    assert.match(sessionMod, /rename = "computerUse"/, 'JSON 键名（前端按这个读）');
    assert.match(serverMod, /\.route\("\/web\/chat\/computer\/select", post\(chat_computer_select\)\)/);
    assert.match(serverMod, /async fn chat_computer_select\(/);
    assert.match(serverMod, /"computerUse": computer_use/, 'chat_models 必须回显');
    assert.match(serverMod, /let computer_use = ctx\.computer_use\.unwrap_or\(false\)/,
        '回显缺失一律按关闭');
    assert.match(serverMod, /\.with_computer\(session_ctx\.computer_use\.unwrap_or\(false\)\)/,
        'run 路径必须把开关折进 gate');
    // fail-closed：只有明确肯定值才算开
    assert.match(serverMod, /"true" \| "1" \| "on" \| "yes"/);
    // 关闭时必须清帧 + 释放按住的键
    const body = serverMod.slice(serverMod.indexOf('async fn chat_computer_select('), serverMod.indexOf('async fn chat_computer_select(') + 1800);
    assert.match(body, /forget_session\(&form\.session_id\)/, '关闭必须清空截图注册表');
    assert.match(body, /release_all\(\)/, '关闭必须释放按住的键/鼠标键');
});

test('⑩ 后端：ToolGate 双端门控 —— 关闭时隐藏定义、执行时给可执行拒绝', () => {
    assert.match(registryRs, /pub computer_allowed: bool/, '独立轴，不能混进 mcp_allowed');
    assert.match(registryRs, /computer_allowed: false/, '默认必须关闭');
    // definitions 隐藏
    const defs = registryRs.slice(registryRs.indexOf('pub fn definitions('), registryRs.indexOf('pub fn definitions(') + 1600);
    assert.match(defs, /computer::is_computer_tool\(name\)/);
    assert.match(defs, /g\.computer_allowed/, 'definitions 必须按开关隐藏');
    // execute 拒绝（不是 Unknown tool）
    const exec = registryRs.slice(registryRs.indexOf('pub async fn execute('), registryRs.indexOf('pub async fn execute(') + 1800);
    assert.match(exec, /computer::is_computer_tool\(name\)/);
    assert.match(exec, /computer::disabled_output\(name\)/, '关闭时必须给可执行拒绝，不能是 Unknown tool');
    // 始终注册
    assert.match(registryRs, /for tool in crate::tools::computer::tools\(\)/, '工具必须始终注册（否则是 Unknown tool）');
});

test('⑪ 子代理只能继承、不能自授', () => {
    assert.match(agentsRs, /computer_allowed: false/,
        '代理定义（项目目录里的 md，用户可写）绝不能自授电脑控制');
    assert.match(teamRs, /pub computer_use: bool/, 'ParentRun 必须显式携带');
    assert.match(teamRs, /\.with_computer\(parent\.computer_use\)/, '子代理 gate 只能继承父会话开关');
    // rustfmt 会把这条链式调用拆成多行。语义不变：只能从父 gate 继承，缺省关闭。
    assert.match(agentToolRs, /computer_use:\s*ctx\s*\.gate\s*\.as_ref\(\)\s*\.map\(\|g\|\s*g\.computer_allowed\)\s*\.unwrap_or\(false\)/);
});

test('⑫ 系统提示：开/关两态都有文案，关闭时告诉模型开关在哪', () => {
    assert.match(promptRs, /pub fn computer_use_guide\(\)/);
    assert.match(promptRs, /pub fn computer_use_off_notice\(\)/);
    const off = promptRs.slice(promptRs.indexOf('pub fn computer_use_off_notice()'), promptRs.indexOf('pub fn computer_use_off_notice()') + 700);
    assert.match(off, /电脑控制/, '关闭文案必须点名开关，否则用户永远找不到');
    assert.match(off, /switched OFF/, '必须说明当前是关的');
    // 指南必须含坐标契约，且不得出现任何数字（给了数字模型就会自己换算）
    const guide = promptRs.slice(promptRs.indexOf('pub fn computer_use_guide()'), promptRs.indexOf('pub fn computer_use_off_notice()'));
    assert.match(guide, /never scale, adjust or convert them/);
    assert.ok(!/\d{3,}/.test(guide), '指南里不得出现任何三位以上数字（分辨率/比例）');
    // 指南必须属近因附录，窗口要算上它的长度，否则挂起恢复会翻倍
    assert.match(promptRs, /COMPUTER_GUIDE_MAX_CHARS/);
    assert.match(promptRs, /TOOL_ROSTER_MAX_CHARS \+ COMPUTER_GUIDE_MAX_CHARS/);
});

test('⑬ 工具层：坐标契约与安全边界', () => {
    // 坐标描述里不得出现任何数字
    const coord = computerToolRs.slice(computerToolRs.indexOf('fn coordinate_desc()'), computerToolRs.indexOf('fn coordinate_schema()'));
    assert.ok(!/\d/.test(coord), '坐标描述不得含任何数字：' + coord);
    assert.match(coord, /do not scale/);
    // 系统级组合键必须被拦。
    //
    // 表项必须写成**归一化之后**的形式（`canon_key` 把 `del`→`delete`、
    // `escape`→`esc`），所以这里断言的也是规范形式；行为本身由 Rust 单测
    // `blocked_combos_are_matched_regardless_of_spelling` 与
    // `blocklist_entries_are_already_canonical` 钉死（写错拼写会永远匹配不上，
    // 而且是静默的）。
    for (const [combo, canonical] of [
        ['ctrl+alt+delete', 'delete'],
        ['ctrl+shift+escape', 'esc'],
        ['win+l', 'l'],
        ['alt+f4', 'f4'],
    ]) {
        const src = computerToolRs.slice(computerToolRs.indexOf('const BLOCKED_COMBOS'), computerToolRs.indexOf('const BLOCKED_COMBOS') + 700);
        assert.ok(src.includes('"' + canonical + '"'), combo + ' 必须在黑名单里（规范形式 ' + canonical + '）');
    }
    // 别名必须真的归一化到上面那些规范形式，否则表项永远匹配不上。
    const canon = computerToolRs.slice(computerToolRs.indexOf('fn canon_key'), computerToolRs.indexOf('fn canon_key') + 900);
    for (const [alias, canonical] of [['del', 'delete'], ['escape', 'esc'], ['control', 'ctrl'], ['menu', 'alt']]) {
        assert.match(canon, new RegExp('"' + alias + '"[^\n]*=> "' + canonical + '"'), alias + ' 必须归一化成 ' + canonical);
    }
    // 截图必须走视觉通道 + 登记帧
    assert.match(computerToolRs, /ok_with_images/, '截图必须作为图片回传给模型');
    assert.match(computerToolRs, /frames\(\)\.issue\(/, '截图必须登记帧');
    // 审计：type 不得落全文（可能是密码）
    const typeBranch = computerToolRs.slice(computerToolRs.indexOf('"type" => {'), computerToolRs.indexOf('"key" => {'));
    assert.ok(!/\"text\": text/.test(typeBranch), '审计不得记录输入的全文（可能是密码）');
});

// ── 2026-12 code review 修复的回归钉子 ──────────────────────────────────────
//
// 每一条都对应一个真实缺陷，而不是「更规范的写法」。行为级断言由 Rust 单测
// （`tools::computer::tests` / `computer::platform::tests` / `compress::tests`）
// 承担；这里只钉**接线**，因为接线断了单测照样全绿。

test('⑭ P0：开关是实时的——运行途中关掉，下一个动作立刻被拒', () => {
    // WHY: gate 是 run 启动快照，而一次 run 里模型能连发几十个动作。用户看着
    // 模型点自己的屏幕、赶紧关掉开关，按「关掉立即生效」的承诺下一个动作就得
    // 停——只有快照时那条 run 会带着旧权限一路点完，开关在用户眼里完全失效。
    assert.match(registryRs, /pub fn computer_live\(&self\) -> bool/, '必须有实时读口');
    assert.match(registryRs, /computer::live_state\(&self\.root_session_id\)/,
        '实时表必须按 root session id 查（子代理的帧渲染进同一个会话）');
    // execute 与 run_action 两处都必须走实时读口，不能再用快照
    const exec = registryRs.slice(registryRs.indexOf('pub async fn execute('), registryRs.indexOf('pub async fn execute(') + 1800);
    assert.match(exec, /ctx\.computer_live\(\)/, 'execute 必须走实时读口');
    assert.match(computerToolRs, /ctx\.computer_live\(\)/, 'run_action 必须走实时读口');
    assert.ok(!/gate\s*\.as_ref\(\)\s*\.map\(\|g\| g\.computer_allowed\)\.unwrap_or\(false\);\s*\n\s*if !enabled/.test(computerToolRs),
        'run_action 不得回退到只读快照');
    // 服务端必须写实时表
    const body = serverMod.slice(serverMod.indexOf('async fn chat_computer_select('), serverMod.indexOf('async fn chat_computer_select(') + 2200);
    assert.match(body, /set_live\(&form\.session_id, enabled\)/, '切开关必须写实时表');
    // 实时表只能收窄，绝不能凭空授权（否则 CLI 落在一个开着开关的会话 id 上
    // 就白拿到用户键鼠）
    const live = registryRs.slice(registryRs.indexOf('pub fn computer_live('), registryRs.indexOf('pub fn computer_live(') + 900);
    assert.match(live, /if !snapshot \{\s*return false;\s*\}/, '快照关时实时表不得授权');
});

test('⑮ P1：贴边坐标必须 clamp 而不是被拒（否则最右/最下一行的按钮永远点不到）', () => {
    const geometryRs = read(path.join(CORE, 'computer', 'geometry.rs'));
    assert.match(geometryRs, /sx\.clamp\(self\.origin_x, last_x\)/,
        '贴边坐标必须 clamp 回最后一个真实像素');
    // 真正的漂移仍然要拒：不能为了 clamp 放宽到任意越界
    assert.match(geometryRs, /sx > last_x \+ 1/, '超出不止一像素仍然必须拒绝');
});

test('⑯ P1：导航键必须带 EXTENDEDKEY（漏标是静默的：SendInput 照样返回成功）', () => {
    const platformRs = read(path.join(CORE, 'computer', 'platform.rs'));
    assert.match(platformRs, /fn is_extended_key\(vk: u16\) -> bool/, '判定必须是独立函数');
    // 方向键（alt+left 后退 / alt+right 前进是最典型的受害者）
    assert.match(platformRs, /0x25\.\.=0x28/, '方向键必须被标成扩展键');
    assert.match(platformRs, /0x2D \| 0x2E/, 'insert/delete 必须被标成扩展键');
    assert.match(platformRs, /0x24 \| 0x23/, 'home/end 必须被标成扩展键');
    // 两个调用点都必须走它，不能有一处还留着旧的 matches!
    assert.ok(!/matches!\(vk, 0xA0\.\.=0xA5 \| 0x5B\.\.=0x5C\)/.test(platformRs),
        '不得还有调用点用旧的「只判修饰键」判定');
});

test('⑰ P1：type 的换行必须翻成 Enter（字符 LF 在单行输入框里被丢弃）', () => {
    const platformRs = read(path.join(CORE, 'computer', 'platform.rs'));
    const ty = platformRs.slice(platformRs.indexOf('pub async fn type_text('), platformRs.indexOf('pub async fn press_keys('));
    assert.match(ty, /VK_RETURN/, '换行必须发真正的 Enter，而不是注入 U+000A 字符');
    assert.match(ty, /is_crlf/, 'CRLF 必须算一次回车，否则会连按两次 Enter（提交两次）');
    assert.match(ty, /VK_TAB/, 'Tab 同样必须走按键而不是字符');
});

test('⑱ P1：截图像素必须被回收（旧图每轮请求都整段重放，压缩器从不回收）', () => {
    const compressRs = read(path.join(CORE, 'compress.rs'));
    assert.match(compressRs, /fn drop_stale_tool_images\(/, '必须有专门的回收函数');
    // 必须在预算早退**之前**调用：估算对每张图只收 1000 token，而线上真实成本是
    // 几百 KB，所以「估算远低于阈值」的会话也会把请求体撑爆。
    //
    // 锚在真正干活的 `compress_for_model` 上：`compress` 现在只是它的薄封装
    // （按模型隔离熔断后新增），从封装起算 2500 字符的窗口已经盖不到早退分支。
    // 压缩入口后来收成 `compress`（按模型熔断在调用方）。回收必须仍在这个入口、
    // 且在预算早退之前；窗口按「早退分支」截断，不再靠固定 2500 字符碰运气。
    const at = compressRs.indexOf('pub fn compress(');
    assert.ok(at > 0, 'compress 必须存在');
    const earlyInFile = compressRs.indexOf('if !force && current <= budget', at);
    assert.ok(earlyInFile > at, '预算早退分支必须在 compress 内');
    const body = compressRs.slice(at, earlyInFile + 80);
    const dropAt = body.indexOf('drop_stale_tool_images(');
    const earlyReturnAt = body.indexOf('if !force && current <= budget');
    assert.ok(dropAt > 0, '必须在 compress 里被调用');
    assert.ok(earlyReturnAt > 0, '预算早退分支必须存在');
    assert.ok(dropAt < earlyReturnAt, '回收必须发生在预算早退之前');
    // 截图必须有字节闸门（像素预算管不住噪点/渐变屏的 PNG 体积）
    assert.match(computerToolRs, /MAX_PNG_BYTES/, '截图必须有字节上限');
});

test('⑲ P1：注册表不得静默覆盖同名工具', () => {
    const reg = registryRs.slice(registryRs.indexOf('pub fn register('), registryRs.indexOf('pub fn register(') + 900);
    assert.match(reg, /self\.tools\.contains_key\(&name\)/, '重名必须被拒绝');
    assert.match(reg, /return;/, '拒绝后不得继续 push 到 order（那会让模型看到重复定义）');
});

test('⑳ 电脑控制工具名不得与内置工具撞名', () => {
    // 撞名的后果是静默的：built-in-first 且不覆盖 → 电脑控制工具被丢弃，但
    // is_computer_tool(name) 仍为真 → 每次调用都被门控拦住报「开关没开」，
    // 用户明明开着开关却看到这句话。
    //
    // 内置工具名分散在 tools/builtin、tools/web、tools/agent 三个模块里，全部扫一遍
    // （只看 registry.rs 会漏掉绝大部分，撞名检查就成了摆设）。
    const builtinSrc = ['builtin/mod.rs', 'web.rs', 'agent.rs']
        .map(f => read(path.join(CORE, 'tools', f))).join('\n');
    // rustfmt 把 `fn name` 的返回值拆到下一行，单行正则会抽出 0 个名字，撞名检查就空转。
    const builtinNames = [...builtinSrc.matchAll(/fn name\(&self\) -> &str \{\s*"([a-z_]+)"/g)].map(m => m[1]);
    const declared = ['screenshot', 'cursor_position', 'left_click', 'right_click', 'middle_click',
        'double_click', 'triple_click', 'mouse_move', 'left_click_drag', 'left_mouse_down',
        'left_mouse_up', 'scroll', 'type', 'key', 'hold_key', 'wait', 'stop_computer_control'];
    assert.ok(builtinNames.length > 15,
        '应能从源码里抽出内置工具名，实际 ' + builtinNames.length + ': ' + builtinNames.join(','));
    for (const n of declared) {
        assert.ok(!builtinNames.includes(n), n + ' 与内置工具重名');
    }
    // 保留：工具名清单必须与声明一致（少一个就是能力缺失）
    for (const n of declared) {
        assert.ok(computerToolRs.includes('"' + n + '"'), n + ' 必须在工具层声明');
    }
});

test('㉑ 电脑控制工具名必须有展示文案（否则中文界面露出裸英文名）', () => {
    // WHY: 协议名故意保持英文稳定（模型按名字调用），但工具卡 / HITL / 子代理心跳
    // 走 GourdToolPresentation。漏一个映射，resolveToolPresentation 就回退成
    // screenshot / left_click 这种技术标识。开关文案（app.computer_*）翻译了，
    // 工具名本身没翻译，正是「电脑控制那几个工具没有国际化命名」。
    //
    // 注册名从 computer.rs 的 COMPUTER_TOOL_NAMES 反向抽出，不靠本文件手写清单：
    // 新增一个动作却忘了补展示键，这条会红。
    const block = computerToolRs.slice(
        computerToolRs.indexOf('pub const COMPUTER_TOOL_NAMES'),
        computerToolRs.indexOf('pub fn is_computer_tool')
    );
    const names = [...block.matchAll(/"([a-z_]+)"/g)].map(m => m[1]);
    assert.ok(names.length >= 17, '应从 COMPUTER_TOOL_NAMES 抽出全部工具名，实际 ' + names.length);
    const presentation = require(path.join(UI, 'js', 'app-tool-presentation.js'));
    const localeDir = path.join(UI, 'locales');
    const locales = fs.readdirSync(localeDir).filter(f => f.endsWith('.json'));
    assert.equal(locales.length, 12, '语言包必须是 12 份');
    const packs = Object.fromEntries(locales.map(f => [
        f, JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8')).chat
    ]));
    const missing = [];
    for (const name of names) {
        const key = presentation.TOOL_I18N_KEY[name];
        if (!key || !key.startsWith('chat.tool_')) {
            missing.push(name + ' 未映射到 chat.tool_*');
            continue;
        }
        const leaf = key.slice('chat.'.length);
        for (const file of locales) {
            const label = packs[file] && packs[file][leaf];
            if (typeof label !== 'string' || !label.trim()) {
                missing.push(file + ' 缺 ' + key);
            } else if (label === name || label === key) {
                missing.push(file + ' 的 ' + key + ' 仍是裸名');
            }
        }
        const zh = packs['zh-CN.json'][leaf];
        if (zh && /^[A-Za-z0-9_ ]+$/.test(zh)) missing.push('zh-CN 的 ' + key + ' 仍是英文: ' + zh);
    }
    assert.deepEqual(missing, [], '电脑控制工具展示名缺失:\n  ' + missing.join('\n  '));
    // 图标必须跟注册名走。别名族可以回落到同 key 的主图标，但电脑控制这 17 个
    // 名字各自独立，漏一个就会在工具卡上落到默认扳手。
    for (const name of names) {
        assert.ok(presentation.TOOL_ICON[name], name + ' 缺专属图标');
    }
});

test('㉒ 移动端必须补齐同一套电脑控制展示名（否则手机仍露裸英文名）', () => {
    // WHY: 手机看的是桌面会话的工具帧。桌面补了 chat.tool_screenshot，移动端
    // tool-presentation.ts 和 locale 没跟上时，工具行 / 心跳 / 授权卡仍显示 screenshot。
    // 文案以桌面语言包为权威源，键名扁平化为 chat.tool_*。
    const block = computerToolRs.slice(
        computerToolRs.indexOf('pub const COMPUTER_TOOL_NAMES'),
        computerToolRs.indexOf('pub fn is_computer_tool')
    );
    const names = [...block.matchAll(/"([a-z_]+)"/g)].map(m => m[1]);
    const presentation = require(path.join(UI, 'js', 'app-tool-presentation.js'));
    const mobileTs = read(path.join(ROOT, 'gourd-work-app', 'utils', 'tool-presentation.ts'));
    const localeDir = path.join(ROOT, 'gourd-work-app', 'locale');
    const map = { 'zh-CN': 'zh-Hans', 'zh-TW': 'zh-Hant' };
    const desktopDir = path.join(UI, 'locales');
    const missing = [];
    for (const name of names) {
        const key = presentation.TOOL_I18N_KEY[name];
        if (!key) { missing.push(name + ' 桌面未映射'); continue; }
        const leaf = key.slice('chat.'.length);
        if (!mobileTs.includes("['" + name + "', '" + key + "']")) {
            missing.push('移动端映射缺 ' + name);
        }
        if (!mobileTs.includes("['" + name + "', '<svg")) {
            missing.push('移动端图标缺 ' + name);
        }
        for (const file of fs.readdirSync(desktopDir).filter(f => f.endsWith('.json'))) {
            const pcLang = file.replace('.json', '');
            const appLang = map[pcLang] || pcLang;
            const pc = JSON.parse(fs.readFileSync(path.join(desktopDir, file), 'utf8')).chat || {};
            const app = JSON.parse(fs.readFileSync(path.join(localeDir, appLang + '.json'), 'utf8'));
            const want = pc[leaf];
            const got = app['chat.' + leaf];
            if (got !== want) missing.push(appLang + ' chat.' + leaf + ' 与桌面不一致');
        }
    }
    assert.deepEqual(missing, [], '移动端电脑控制展示名未补齐:\n  ' + missing.join('\n  '));
});
