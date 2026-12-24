/**
 * 对话内连接器选择器（WorkBuddy 式）契约回归。
 *
 * ── 用户需求 ──────────────────────────────────────────────────────────────
 * 「参考 workbuddy，在对话时可选择连接器」；默认语义用户拍板【默认不启用】：
 * 不勾选 = 本会话没有任何连接器工具（不是"全部启用"）。
 *
 * ── 钉死的契约 ────────────────────────────────────────────────────────────
 * 前端：双宿主 DOM（欢迎页/对话页）、脚本装载顺序、会话继承与回显接线、
 *       图标降级（名字字母底 + 代理 img）、i18n 键集（12 语言）。
 * 后端（源码接线断言，行为级由 Rust 单测承担）：
 *       SessionContext.mcpServers、/web/chat/mcp/select 路由、
 *       chat_models 回显、run 路径 gate 注入（Some(空)=无连接器）、
 *       ToolGate 双端（visible_mcp_tools + execute）与子代理继承。
 *
 * 【2026-12 CI 瘦身】原 ⑦⑧ 读 ROOT/gourd-ai-tauri/ui 做「双壳逐字节一致」——该目录
 * 已随 7370119 删除且被 gitignore，CI checkout 后不存在；且 UI2 在模块顶层 read，
 * ENOENT 发生在加载期会把本文件 10 个测试全部炸掉。Rust UI 是唯一前端真源，
 * 跨壳镜像契约废止，⑦ 只保留单源键集断言。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const UI = path.join(ROOT, 'gourd-work', 'desktop', 'ui');
const CORE = path.join(ROOT, 'gourd-work', 'core', 'src');
const read = p => fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');

const pickerJs = read(path.join(UI, 'js', 'app-connector-picker.js'));
/* 【2026-12-17 公共封装】清单拉取 / 图标 / 选项渲染 / 存活集合已收敛到 app-composer-kit.js，
   本文件的「图标 / CLI 行 / 修剪」类断言改为读公共层 —— 断言的是**行为归属**，不是文件位置。 */
const kitJs = read(path.join(UI, 'js', 'app-composer-kit.js'));
const chatHtml = read(path.join(UI, 'chat.html'));
const bootstrap = read(path.join(UI, 'js', 'app-bootstrap.js'));
const historyJs = read(path.join(UI, 'js', 'app-history.js'));
const appCss = read(path.join(UI, 'css', 'app.css'));
const serverMod = read(path.join(CORE, 'server', 'mod.rs'));
const sessionMod = read(path.join(CORE, 'session', 'mod.rs'));
const registryRs = read(path.join(CORE, 'tools', 'registry.rs'));
const teamRs = read(path.join(CORE, 'team', 'mod.rs'));

test('① 技能与连接器都是二级面板；两者都保留搜索功能', () => {
    /* 【2026-12-17 用户拍板「整个对话框抽成公共的，三处共用一个组件」】
       骨架已收进 app-composer-dom.js，chat.html 里换成占位节点。断言改为读公共组件的
       **真实产出**（welcome / chat 两个宿主各渲染一次）—— 钉的是「节点存在且唯一」，
       不是「字符串写在哪个文件」。 */
    const composerDom = require(path.join(UI, 'js', 'app-composer-dom.js'));
    const welcome = composerDom.html(composerDom.CONFIGS.welcome);
    const chat = composerDom.html(composerDom.CONFIGS.chat);
    const both = welcome + chat;
    for (const id of ['welcomeConnectorPanel', 'chatConnectorPanel', 'welcomeSkillPanel', 'chatSkillPanel']) {
        assert.equal(both.split('id="' + id + '"').length - 1, 1, id + ' 必须恰好出现一次');
    }
    /* 【2026-12-17 用户拍板】技能选择改成二级页面（和连接器一样），`/` 快捷触发保留。
       因此技能按钮与连接器按钮同构：都是 plus-submenu-trigger + data-submenu。 */
    for (const id of ['welcomeSkillBtn', 'chatSkillBtn', 'welcomeConnectorBtn', 'chatConnectorBtn']) {
        const tag = both.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
        assert.ok(tag && /class="[^"]*plus-submenu-trigger/.test(tag[0]), id + ' 必须打开二级面板');
        assert.match(tag[0], new RegExp('data-submenu="' + id.replace('Btn', 'Panel') + '"'));
    }
    // 子代理只有 @ 路由一种形态，没有二级列表可画：仍是普通菜单项
    for (const id of ['welcomeAgentBtn', 'chatAgentBtn']) {
        const tag = both.match(new RegExp('<button[^>]*id="' + id + '"[^>]*>'));
        assert.ok(tag, '缺少 #' + id);
        assert.doesNotMatch(tag[0], /plus-submenu-trigger|data-submenu=/);
    }
    for (const id of ['welcomeConnectorSearch', 'chatConnectorSearch']) {
        assert.match(both, new RegExp('<input type="search"[^>]*id="' + id + '"[^>]*aria-label="搜索连接器"'));
    }
    for (const id of ['welcomeSkillSearch', 'chatSkillSearch']) {
        assert.match(both, new RegExp('<input type="search"[^>]*id="' + id + '"[^>]*aria-label="搜索技能"'));
    }
    assert.match(both, /data-skills-view="connectors"/);
    assert.match(both, /data-skills-view="installed"/, '技能面板必须有「管理技能」入口');
    assert.doesNotMatch(both, /class="conn-selector/, '连接器不得在托盘保留重复入口');
    for (const id of ['welcomeSkillChips', 'chatSkillChips']) assert.match(both, new RegExp('id="' + id + '"'));

    /* chat.html 仍是宿主：占位节点必须留着，且 bootstrap 必须在应用脚本之前把它们渲染掉
       （app-base.js 等模块在解析期按 id 抓 composer 内部元素）。 */
    assert.match(chatHtml, /data-composer="welcome"/, 'chat.html 必须留欢迎页占位节点');
    assert.match(chatHtml, /data-composer="chat"/, 'chat.html 必须留对话页占位节点');
    assert.doesNotMatch(chatHtml, /id="welcomeInput"|id="chatInput"/,
        'chat.html 不得再写死 composer 骨架（否则又回到三份漂移）');
});

test('② 脚本装载：picker 在 app-history 之后（setActiveSession 钩子链）、随 access-mode 相邻', () => {
    const at = bootstrap.indexOf("'/js/app-connector-picker.js'");
    assert.ok(at > 0, 'APP_SCRIPTS 必须装载 picker');
    assert.ok(at > bootstrap.indexOf("'/js/app-history.js'"), '必须在 app-history 之后（钩子链依赖）');
    assert.ok(at > bootstrap.indexOf("'/js/app-access-mode.js'"), '与档位选择器同族相邻');
});

test('③ 默认不启用：空选择不得回退成"全部"，勾选走 toggle+persist', () => {
    // 内存真源初始为空数组；无缓存会话切换回空
    assert.match(pickerJs, /var currentPicked = \[\];/);
    assert.match(pickerJs, /currentPicked = \(sessionId && sessionPickMap\[sessionId\]\) \? sessionPickMap\[sessionId\]\.slice\(\) : \[\];/);
    // 持久化显式携带 JSON 数组（空数组也发——内核 Some([]) 语义）
    assert.match(pickerJs, /servers: JSON\.stringify\(picked\)/);
    assert.match(pickerJs, /SELECT_URL = '\/web\/chat\/mcp\/select'/);
    // 归属头与档位选择器同口径（缺头会写出第二份 context.json）
    assert.match(pickerJs, /window\.sessionCwdHeaders\(session\)/);
    // 提交必须按会话串行：后端 /web/chat/mcp/select 是 last-write-wins，没有版本号，
    // 并发 POST 乱序到达会把旧快照写回去，界面与内核门控相反。
    assert.match(pickerJs, /if \(!st \|\| st\.inFlight \|\| !st\.pending\) return;/,
        '同一会话同时最多一个在途 POST');
    assert.match(pickerJs, /st\.pending = \{ seq: st\.seq, picked: normalizePicked\(picked\) \};/,
        '在途期间只保留最新一份快照');
    assert.match(pickerJs, /if \(!ok\) revertFailedPersist\(session, st\);/,
        '最终快照失败必须回滚，不能停在没写进去的乐观值');
});

test('④ 会话继承与回显接线：inheritSelectionToSession + refreshSessionModel 双路径', () => {
    assert.match(historyJs, /GourdConnPicker\.inheritToSession\(newSessionId\)/,
        '新建会话必须继承选择（含空选择），否则欢迎页勾选带不过去');
    assert.match(historyJs, /GourdConnPicker\.applyServerSelection\(sessionId, data\.mcpServers\)/,
        '刷新后回显走 /web/chat/models 同一响应，不另发请求');
    // 本端已有权威基线时，后端回填不得覆盖刚做的本地选择。
    assert.match(pickerJs, /if \(sessionBackfilled\[sessionId\]\) return;/);
    // ⚠ 2026-12 codereview：旧判据 `if (sessionPickMap[sessionId]) return;` 会把
    // 「回填未到时先点的那一下」当成会话真源，回填到达后被丢弃 → 该会话原有的其他
    // 选择被整份覆盖。回填前必须只记增量，到达后以服务端值为基线重放并补写。
    assert.match(pickerJs, /pendingToggles\[session\] = pendingToggles\[session\] \|\| \[\]/,
        '回填前的勾选必须记成增量');
    assert.match(pickerJs, /if \(deltas\.length && !sameList\(merged, base\)\) persist\(sessionId, merged\.slice\(\)\);/,
        '合并结果必须补写回服务端');
    // 提交失败后的权威重同步必须与 refreshSessionModel 同一 URL 口径（含 __scope 段）。
    assert.match(historyJs, /window\.__gworkSessionModelsUrl = function \(sessionId\)/);
    assert.match(pickerJs, /window\.__gworkSessionModelsUrl/);
});

test('⑤ 图标降级与技能/连接器卡同款：字母底 + 内核代理 img + onerror 自毁', () => {
    // 图标口径已收敛到公共层（聊天页与定时任务页共用），断言读 kitJs
    assert.match(kitJs, /displayName\.substring\(0, 2\)\.toUpperCase\(\)/, '字母底在公共层（两页共用）');
    assert.match(kitJs, /\/web\/settings\/skills\/icon\?url=/);
    assert.match(kitJs, /onerror="this\.remove\(\)"/, '图标口径在公共层（两页共用）');
    assert.match(kitJs, /window\.__gworkApiUrl === 'function'/, '桌面壳必须取内核绝对地址');
    // CSS：图标容器化（img 叠上层），不得写死白底
    assert.match(appCss, /\.conn-pick-icon \{ position: relative;/);
    assert.doesNotMatch(/\.conn-pick-icon[^}]*\}/.exec(appCss)[0], /#fff/, '图标底禁写死白色');
});

test('⑥ 列表只列已启用连接器；管理入口直达技能页·连接器（挂起导航防异步覆盖）', () => {
    assert.match(kitJs, /it\.enabled !== false/, '只列已启用的（公共层过滤）');
    assert.match(pickerJs, /window\.switchSkillsView\('connectors'\)/);
    const skillsJs = read(path.join(UI, 'js', 'app-skills.js'));
    assert.match(skillsJs, /window\.switchSkillsView = function/, '导航入口必须存在');
    assert.match(skillsJs, /_pendingNavView/, 'resetAndLoad 异步回调会覆盖同步 switchView，必须走挂起目标');
});

test('⑦ i18n：conn_pick 键集 5 键 × 12 语言齐全', () => {
    const KEYS = ['conn_pick_label', 'conn_pick_title', 'conn_pick_empty', 'conn_pick_manage', 'conn_pick_failed'];
    const langs = fs.readdirSync(path.join(UI, 'locales')).filter(f => f.endsWith('.json'));
    assert.equal(langs.length, 12);
    for (const f of langs) {
        const a = read(path.join(UI, 'locales', f));
        const json = JSON.parse(a);
        for (const k of KEYS) {
            assert.ok(json.app && typeof json.app[k] === 'string' && json.app[k].length > 0,
                f + ' 缺 app.' + k);
        }
    }
});

test('⑪ 内置图标不得走内核代理（企微/钉钉/飞书在选择器里曾退回字母底）', () => {
    // 真因：iconUrl = img/connectors/xxx 是随包分发的 UI 资源，送进内核
    // /web/settings/skills/icon 代理会被 SSRF 门禁拒（非 http(s) 不放行）→ 404
    // → onerror 自毁 → 对话内选择器里这三家永远只有字母底。
    // 口径必须与 app-mcp-market.js iconSrc / app-settings-mcp.js mcpIconSrc 一致。
    // 【2026-12-17】该口径已收敛到公共层 kitJs（聊天页与定时任务页共用同一份）。
    assert.match(kitJs, /function iconSrc\(url\)/, '必须抽出统一的图标地址函数');
    assert.match(kitJs, /url\.indexOf\('img\/'\) === 0\) return url;/,
        '内置图标（img/ 前缀）必须直接用页面相对地址，不得经内核代理');
    assert.match(kitJs, /escAttr\(iconSrc\(item\.iconUrl\)\)/,
        'iconHtml 必须经 iconSrc 且做属性转义');
    // 远程图标仍须走代理（不得为了修内置图标把远程的也改成直连）
    assert.match(kitJs, /\/web\/settings\/skills\/icon\?url=/, '远程图标仍走内核代理');
});

/* ⑧「双壳同步：涉改前端文件逐字节一致」已删（2026-12）：读的是已删除的
   gourd-ai-tauri/ui，CI 必 ENOENT。Rust UI 单源，跨壳镜像契约废止。 */

/* ── 2026-12-12 报障「连接器装了却选不到」→ 2026-12 用户拍板「逻辑一致，勾了才生效」
   第一轮把 CLI 渲染成**只读行 + 「全局生效」徽标**（理由：技能全局注入、不经会话
   gate）。用户判定该形态本身就是错的：连接器逻辑必须一致，只有选择使用连接器后
   才会生效——「你现在是全局生效嘛？」。

   修法口径（钉死，不得回退）：
     ① CLI 连接器与 MCP 在**同一个列表、同一个勾选交互、同一个持久化数组**，
        不分组、不加形态徽标、不加「全局生效」；
     ② 勾选值必须用内核下发的 `pick_key`（`cli:<id>`），绝不用裸 id——它与 MCP
        服务器名共用一个数组，裸 id 会让恰好同名（如 `wecom`）的 MCP 服务器连带
        开启对应连接器；内核不发 `pick_key` 时该条目不渲染（宁可少一行，不能提交
        一个内核不认的值）；
     ③ 内核按同一会话选择过滤技能注入与 skillread/refresh/search（见 ⑯）；
     ④ 两路清单独立拉取：CLI 端点抖动不得连带 MCP 列表不渲染；
     ⑤ 修剪 currentPicked 的存活集合必须是**两路清单的并集**，否则一打开下拉
        CLI 的勾选就被 MCP 清单判成「不存在」而清空。 */
test('⑫ CLI 连接器与 MCP 同列表可勾选（不得再出现只读行/分组/全局生效）', () => {
    // ① 必须有独立的 CLI 清单来源（清单拉取已收敛到公共层 kitJs）
    assert.match(kitJs, /CLI_LIST_URL = '\/web\/settings\/mcp\/cli\/list'/);
    assert.match(kitJs, /function loadCliServers\(\)/, '必须独立拉 CLI 清单');
    // ④ CLI 端点失败**保留上一份缓存**（绝不清空）：响应结构异常 ≠「没有 CLI」，
    // 清空会让 CLI 选项整体消失、已选摘要退回字母底，用户以为连接器被卸载了。
    // 清单拉取在公共层（定时任务页复用同一份），故断言读 kitJs。
    assert.match(kitJs, /function loadCliServers\(\) \{[\s\S]*?resp\.code !== 200 \|\| !resp\.data \|\| !Array\.isArray\(resp\.data\.connectors\)/,
        'CLI 清单必须校验业务响应结构并保留失败时的旧缓存');
    assert.match(kitJs, /return \{ request: request, succeeded: function \(\) \{ return succeeded; \} \};/,
        'CLI 一路必须暴露「本次是否成功」，调用方据此判断能否修剪');
    // 两路都成功才可修剪：失败的一路给的是上一份缓存，拿它修剪会把「端点抖了一下」
    // 当成「连接器被删了」，直接清掉用户的选择。竞态判定与会话强耦合，留在 picker。
    assert.match(pickerJs, /function loadServers\(pruneSelection\)[\s\S]*?shouldPrune && ok && ok\.mcp && ok\.cli/,
        '两路连接器清单都成功才可修剪会话选择');
    assert.match(pickerJs, /pruneSession === currentSession && loadSession === currentSession[\s\S]*?loadSessionSeq === sessionSwitchSeq/,
        '清单请求期间切换会话后不得把旧请求结果用于修剪新会话');
    // 只渲染已授权、已启用且内核给了 pick_key 的
    assert.match(kitJs, /it && it\.authorized && it\.enabled !== false && it\.pick_key/);
    assert.match(kitJs, /function cliOptionHtml\(item/, '必须产出可勾选项');
    const row = /function cliOptionHtml\(item[\s\S]*?\n    \}/.exec(kitJs);
    assert.ok(row, '无法提取 cliOptionHtml');
    // ① 必须复用 optionHtml（同一交互），且只用 pick_key 作为 data-name
    assert.match(row[0], /optionHtml\(\{/, 'CLI 必须复用与 MCP 同一套选项渲染');
    assert.match(row[0], /var key = item\.pick_key \|\| '';/, '勾选值必须取内核下发的 pick_key');
    assert.match(row[0], /if \(!key\) return '';/, '无 pick_key（老内核）不得渲染，避免提交内核不认的值');
    // ① 不得再有只读行 / 分组 / 状态徽标
    assert.ok(!kitJs.includes('cliRowHtml'), '只读行渲染函数必须已移除');
    assert.ok(!kitJs.includes('conn-pick-cli-badge'), '不得再有 CLI 状态徽标');
    assert.ok(!kitJs.includes('conn-pick-group'), '不得再有形态分组标题');
    assert.ok(!kitJs.includes('conn_pick_cli_active'), '不得再引用「全局生效」文案');
    // 「全局生效」只允许出现在**注释**里解释历史，不得作为渲染文案：
    // 拆掉引号/标签包裹的判据，命中即说明它又被写回了 HTML。
    assert.ok(!/['">]全局生效/.test(kitJs),
        '「全局生效」不得作为用户可见文案重新渲染（注释里解释历史不算）');
    // 空态判据必须同时看两路：只装 CLI 的用户不能再看到「暂无」空态
    assert.match(kitJs, /if \(!servers\.length && !clis\.length\)/, '空态判据必须包含 MCP 与 CLI，并允许搜索过滤');
});

test('⑬ CLI 与 MCP 共用同一勾选与持久化链路，且修剪用两路并集', () => {
    // 同一委托、同一个 toggle、同一个 servers 数组——前端不区分形态
    assert.match(pickerJs, /\$\(document\)\.on\('click', '\.conn-pick-option'/);
    assert.match(pickerJs, /servers: JSON\.stringify\(picked\)/);
    // ⑤ 存活集合必须并入 CLI 的 pick_key（公共层 aliveSet）
    assert.match(kitJs, /alive\[c\[j\]\.pick_key\] = true;/,
        '修剪的存活集合必须包含 CLI，否则打开下拉就把 CLI 勾选清空');
    assert.match(pickerJs, /kit\(\)\.aliveSet\(/, '选择器必须用公共层算存活集合');
    assert.match(pickerJs, /var pruned = currentPicked\.filter\(function \(n\) \{ return alive\[n\]; \}\);/);
});

test('⑯ 内核按会话选择过滤连接器技能（四处消费点全覆盖）', () => {
    const skills = read(path.join(CORE, 'skills', 'mod.rs'));
    const registryRs = read(path.join(CORE, 'tools', 'registry.rs'));
    // 归属标记是唯一判据：不得按目录名后缀猜（会误伤用户自建的 xxx-connector）
    assert.match(skills, /pub const CONNECTOR_OWNER_MARK: &str = "\.gwork-connector\.json";/);
    assert.match(skills, /pub fn connector_id_of_skill_dir\(dir: &Path\) -> Option<String>/);
    assert.match(skills, /pub const CONNECTOR_PICK_PREFIX: &str = "cli:";/);
    assert.match(skills, /pub fn connector_pick_key\(id: &str\) -> String/);
    // 过滤只在 load_enabled 一处（唯一可见真源），下游不再手写第二遍
    assert.match(skills, /\.filter\(\|s\| self\.allowed_by_connectors\(s\)\)/,
        '连接器选择过滤必须落在 load_enabled 里，四个消费点才能一起继承');
    assert.match(skills, /match skill\.connector\.as_deref\(\) \{[\s\S]*?picked\.contains\(&connector_pick_key\(id\)\)/,
        '必须按 cli: 命名空间比对，裸 id 会让同名 MCP 服务器连带开启连接器');
    // ⚠ 2026-12-13 codereview 修复：过滤**不得做 I/O**。
    // load_enabled 跑在 load_all 的 offload() 闭包之外，而 prompt_summary 每轮
    // 对话都在 async 上下文里调它 —— 在 allowed_by_connectors 里现读归属标记
    // 就是 N 次同步读盘直接落在 tokio worker 上，架空 offload 的存在理由。
    // 归属必须在 scan_dir（闭包内、且进指纹缓存）解析并存进 Skill::connector。
    const predicate = /fn allowed_by_connectors\([\s\S]*?\n    \}/.exec(skills);
    assert.ok(predicate, '无法提取 allowed_by_connectors');
    assert.ok(!/connector_id_of_skill_dir|read_to_string|std::fs/.test(predicate[0]),
        'allowed_by_connectors 必须是纯内存判定：不得读盘（阻塞 tokio worker）');
    assert.match(skills, /connector: connector_id_of_skill_dir\(&p\),/,
        '归属必须在扫描时解析并存进 Skill');
    // 标记进了扫描结果，就必须进指纹 —— 否则标记增删时缓存仍命中，
    // connector 永远是旧值（勾了永久隐藏 / 断开后仍被误伤）。
    // 判据用跨行匹配：rustfmt 会把这个数组按宽度折行，锁单行形状会假红。
    assert.match(skills, /\[\s*"SKILL\.md",\s*"skill\.md",\s*MARKET_META_FILE,\s*CONNECTOR_OWNER_MARK,?\s*\]/,
        'CONNECTOR_OWNER_MARK 必须进指纹，否则缓存会让归属永久过期');
    // 发布方与判定方共用同一个常量，不得各写一份字面量
    const featured = read(path.join(CORE, 'mcp', 'featured.rs'));
    assert.match(featured, /const SKILL_OWNER_MARK: &str = crate::skills::CONNECTOR_OWNER_MARK;/,
        '发布方必须引用同一常量，两处字面量漂移会让勾选永久失效');
    // 消费点 1：系统提示词技能清单（run 路径，与 gate 同源）
    assert.match(serverMod, /with_connectors\(Some\(picked_connectors\.clone\(\)\)\)/);
    assert.match(serverMod, /let picked_connectors: std::collections::HashSet<String> = session_ctx/,
        'prompt 注入必须与 ToolGate 同源读取 session_ctx.mcp_servers');
    // 消费点 2：`skillread` 用的 registry 工厂（`skillrefresh` / `skillsearch`
    // 已随 2026-12 工具收敛移除，这里只剩这一个消费点）
    assert.match(registryRs, /let picked = self\.gate\.as_ref\(\)\.and_then\(\|g\| g\.mcp_servers\.clone\(\)\);/);
    assert.match(registryRs, /crate::skills::SkillRegistry::with_workspace\(&root\)\.with_connectors\(picked\)/);
    assert.match(registryRs, /crate::skills::SkillRegistry::new\(\)\.with_connectors\(picked\)/);
    // cli/list 必须下发 pick_key（前端据此拼勾选值，不能自己拼前缀）
    const cliApi = read(path.join(CORE, 'server', 'mcp_cli_api.rs'));
    assert.match(cliApi, /item\["pick_key"\] = json!\(crate::skills::connector_pick_key\(c\.id\)\);/);
});

test('⑭ 内核接线：CLI 启停只翻技能 enabled，不动授权与凭据', () => {
    const cliApi = read(path.join(CORE, 'server', 'mcp_cli_api.rs'));
    const featured = read(path.join(CORE, 'mcp', 'featured.rs'));
    // 判据用跨行匹配：rustfmt 会把这条 route 按宽度折成三行，锁单行形状会假红。
    assert.match(serverMod, /"\/web\/settings\/mcp\/cli\/toggle",\s*post\(mcp_cli_api::mcp_cli_toggle\)/,
        '启停路由必须注册');
    // cli/list 必须单独下发 enabled（授权态与启停态是两个字段，合并会让前端画假开关）。
    // ⚠ 2026-12-12 codereview 修复：enabled 的读盘（归属标记 + SKILL.md + front matter，
    // 每条目 3 次同步 I/O）必须整批放进 blocking 池，不得在 async 上下文逐条直调。
    assert.match(cliApi, /item\["enabled"\] = json!\(enabled_flags\.get\(i\)\.copied\(\)\.unwrap_or\(false\)\)/);
    const listBody = cliApi
        .split('pub async fn mcp_cli_list')[1]
        .split('pub async fn mcp_cli_connect')[0];
    assert.match(listBody, /tokio::task::spawn_blocking/, 'enabled 读盘必须进 blocking 池（阻塞 tokio worker）');
    assert.ok(!listBody.includes('json!(featured::skill_enabled(c))'),
        '不得在 async 上下文逐条同步读盘');
    // 停用只改 front matter，绝不能走 remove_skill / 删 state.json / 删 profile
    const setter = /fn set_skill_enabled_in\([\s\S]*?\n\}/.exec(featured);
    assert.ok(setter, '无法提取 set_skill_enabled_in');
    assert.match(setter[0], /crate::skills::set_enabled/);
    assert.ok(!setter[0].includes('remove_skill'), '停用不得撤下技能（那是 disconnect 的职责）');
    assert.ok(!setter[0].includes('state_path'), '停用不得动 state.json（否则重开要重扫码）');
    assert.ok(!setter[0].includes('profile_dir'), '停用不得动隔离 profile（凭据必须保留）');
    // 非本模块发布的目录一个字节都不碰
    assert.match(setter[0], /if !skill_owned\(&dir, c\) \{[\s\S]*?return Err/);
    // ⚠ 2026-12-12 codereview 修复：toggle 缺 enabled 字段必须拒绝，绝不能默认 false
    // （否则任何只发 {id} 的调用都会把已连好的连接器**无声停用**）。
    assert.match(cliApi, /pub enabled: Option<bool>/, 'enabled 必须 Option，缺字段不能默认 false');
    assert.match(cliApi, /let Some\(enabled\) = body\.enabled else/,
        'handler 必须显式拒绝缺字段请求');
});

test('⑮ 失效 i18n 键必须清干净（只读行已删，「全局生效/已停用/CLI 连接器」不得残留）', () => {
    const DEAD = ['conn_pick_cli_group', 'conn_pick_cli_active', 'conn_pick_cli_disabled'];
    const langs = fs.readdirSync(path.join(UI, 'locales')).filter(f => f.endsWith('.json'));
    assert.equal(langs.length, 12);
    for (const f of langs) {
        const json = JSON.parse(read(path.join(UI, 'locales', f)));
        for (const k of DEAD) {
            assert.ok(!(json.app && k in json.app), f + ' 仍残留已失效的 app.' + k);
        }
    }
    // 存活键集不变：连接器选择器的 5 个基础键必须仍在
    const KEYS = ['conn_pick_label', 'conn_pick_title', 'conn_pick_empty', 'conn_pick_manage', 'conn_pick_failed'];
    for (const f of langs) {
        const json = JSON.parse(read(path.join(UI, 'locales', f)));
        for (const k of KEYS) {
            assert.ok(json.app && typeof json.app[k] === 'string' && json.app[k].length > 0,
                f + ' 缺 app.' + k);
        }
    }
    // 空态不得再用 `/MCP/i` 覆盖逻辑（那是绕「禁改语言包」的临时产物）
    assert.ok(!pickerJs.includes('/MCP/i.test(i18nEmpty)'), '空态不得再用 MCP 正则覆盖 i18n 值');
});

test('⑨ 内核接线：context 字段 + select 路由 + models 回显 + run gate 注入', () => {
    assert.match(sessionMod, /pub mcp_servers: Option<Vec<String>>/, 'SessionContext 持久化字段');
    assert.match(sessionMod, /rename = "mcpServers"/, '落盘键名与前端回显口径一致');
    assert.match(serverMod, /"\/web\/chat\/mcp\/select",\s*post\(chat_mcp_select\)/, '路由注册');
    assert.match(serverMod, /"mcpServers": mcp_servers/, 'chat_models 回显');
    // run 路径：交互聊天恒建 gate，Some(空)=无连接器（默认不启用的内核落点）
    // 判据用跨行匹配：rustfmt 会把这条链式调用按宽度折行，锁单行形状会假红。
    assert.match(serverMod, /with_mcp_servers\(Some\(\s*session_ctx\s*\.mcp_servers\s*\.clone\(\)\s*\.unwrap_or_default\(\)/,
        '交互 run 必须把会话选择注入 gate；unwrap_or_default 保证 None→空集→无连接器');
    // 非交互路径保持全量（CLI/ACP/loop 不受选择器影响）
    const scheduledRunner = read(path.join(CORE, 'server', 'scheduled_runner.rs'));
    assert.match(scheduledRunner, /gate: None/, '循环任务不经会话选择器');
});

test('⑩ 门控双端 + 子代理继承：可见与执行同源，定义不得放大选择', () => {
    assert.match(registryRs, /pub mcp_servers: Option<std::collections::HashSet<String>>/, 'ToolGate 选择轴');
    assert.match(registryRs, /g\.allows_server\(&t\.server_name\)/, '可见端过滤');
    assert.match(registryRs, /!gate\.allows\(&t\.name, true\) \|\| !gate\.allows_server\(&t\.server_name\)/, '执行端过滤');
    assert.match(teamRs, /with_mcp_servers\(parent\.mcp_servers\.clone\(\)\)/, '子代理继承会话选择');
    const agentRs = read(path.join(CORE, 'tools', 'agent.rs'));
    assert.match(agentRs, /mcp_servers: ctx\.gate\.as_ref\(\)\.and_then\(\|g\| g\.mcp_servers\.clone\(\)\)/, '委托链透传');
});