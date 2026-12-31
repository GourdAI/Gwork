/* ===== 连接器目录（魔搭/腾讯云/Smithery）+ 三 Tab 接线契约 =====
 *
 * 2026-11 SolonCode 集成轮（用户拍板）：三个内置目录源 = 魔搭 ModelScope（默认）
 * + 腾讯云 MCP 广场 + Smithery（SolonCode v2026.11 同源契约），二级导航按技能页
 * 「已安装/各市场」同构直切，「广场」中间层 tab 退役。不做用户自定义目录源 /
 * MCP 官方 Registry / deploy / operational；自建官方连接器源（admin 远程目录）
 * 与随它提供数据的厂商命令行连接器流程均已整体下线（见被删测试 ㉒~㉕/㉙ 的历史）。
 * 「手动添加 MCP」入口在全部连接器视图可见（用户报障：目录视图找不到入口）。
 *
 * 本测试专抓「接线断点」：脚本加载顺序、宿主容器（不能把整个 pane 当宿主，
 * 否则 innerHTML 会冲掉迁入的 MCP 配置 DOM）、手动添加按钮、后端路由、i18n 键集。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..', '..', '..');
const UI = path.join(REPO, 'gourd-work', 'desktop', 'ui');
// 2026-12-03 gourdai-java 已整体删除，desktop/ui 为唯一源：原 Java static 镜像变体（ST / 'static' tag）随旧壳删除而移除，契约收敛为单源。
const read = p => fs.readFileSync(p, 'utf8');
const VARIANTS = [{ tag: 'desktop', base: UI }];

function flatKeys(obj, prefix, out) {
  Object.keys(obj).forEach(k => {
    const key = prefix ? prefix + '.' + k : k;
    if (obj[k] && typeof obj[k] === 'object' && !Array.isArray(obj[k])) flatKeys(obj[k], key, out);
    else out.add(key);
  });
  return out;
}

test('① app-skills.js 是「3 主 tab + 技能内二级源」两级结构', () => {
  VARIANTS.forEach(v => {
    const s = read(path.join(v.base, 'js', 'app-skills.js'));
    ["var VIEW_CONNECTORS = 'connectors'", "var VIEW_INTERFACES = 'interfaces'",
      "var MAIN_SKILLS = 'skills'"].forEach(k =>
      assert.ok(s.includes(k), v.tag + ': 缺常量 ' + k));

    // 顶栏 renderMainTabs：只产出 3 个主 tab（技能 / 连接器 / 接口），用 data-main
    assert.match(s, /function renderMainTabs\(/, v.tag + ': 缺 renderMainTabs');
    assert.match(s, /data-main="'\s*\+\s*MAIN_SKILLS/, v.tag + ': 缺「技能」主 tab');
    assert.match(s, /data-main="'\s*\+\s*VIEW_CONNECTORS/, v.tag + ': 缺「连接器」主 tab');
    assert.match(s, /data-main="'\s*\+\s*VIEW_INTERFACES/, v.tag + ': 缺「接口」主 tab');
    assert.match(s, /GourdI18n\.t\('app\.nav\.connectors'\)/, v.tag + ': 连接器 tab 未走 i18n');
    assert.match(s, /GourdI18n\.t\('app\.nav\.interfaces'\)/, v.tag + ': 接口 tab 未走 i18n');
    // 顶栏里绝不能再出现「已安装 / 市场名」这些二级源（它们已收进技能模块）
    const mainFn = s.match(/function renderMainTabs\([\s\S]*?\n    \}/);
    assert.ok(mainFn, v.tag + ': 无法定位 renderMainTabs 函数体');
    assert.ok(!/VIEW_INSTALLED|_markets\.forEach|marketLabel/.test(mainFn[0]),
      v.tag + ': 顶栏主 tab 里混入了二级技能源（已安装 / 各市场），层级应收敛为 3 个');

    // 技能内二级源：已安装 + 各市场，用 data-view
    assert.match(s, /function renderSourceTabs\(/, v.tag + ': 缺 renderSourceTabs');
    const srcFn = s.match(/function renderSourceTabs\([\s\S]*?\n    \}/);
    assert.ok(srcFn, v.tag + ': 无法定位 renderSourceTabs 函数体');
    assert.match(srcFn[0], /data-view="'\s*\+\s*VIEW_INSTALLED/, v.tag + ': 二级源缺「已安装」');
    assert.match(srcFn[0], /_markets\.forEach/, v.tag + ': 二级源缺各市场');
    assert.match(srcFn[0], /\$skillsSourceTabs\.html/, v.tag + ': 二级源未渲染到 #skillsSourceTabs');

    // 事件层分派：主 tab 走 switchMain(data-main)，二级源走 switchView(data-view)
    assert.match(s, /\.skills-main-tab[\s\S]{0,120}switchMain/, v.tag + ': 主 tab 未接 switchMain');
    assert.match(s, /\.skills-source-tab[\s\S]{0,120}switchView/, v.tag + ': 二级源未接 switchView');
    assert.match(s, /function switchMain\(/, v.tag + ': 缺 switchMain');

    // showPane：二级源栏只在技能主 tab 显示；连接器/接口隐藏
    assert.match(s, /function showPane\(view\)/, v.tag + ': 缺 showPane');
    assert.match(s, /skillsPaneConnectors/, v.tag + ': showPane 未切换连接器 pane');
    assert.match(s, /skillsPaneInterfaces/, v.tag + ': showPane 未切换接口 pane');
    const paneFn = s.match(/function showPane\(view\)[\s\S]*?\n    \}/);
    assert.ok(paneFn, v.tag + ': 无法定位 showPane 函数体');
    assert.match(paneFn[0], /\$skillsSourceBarWrap[\s\S]{0,80}\.toggle\(isSkills\)/,
      v.tag + ': 二级源栏未随「技能」主 tab 显隐（连接器/接口页不得残留源切换）');
    assert.match(s, /_settingsMcp[\s\S]{0,120}\.load\(\)/, v.tag + ': 进入连接器未加载 MCP 配置');
    assert.match(s, /_settingsOpenapi[\s\S]{0,120}\.load\(\)/, v.tag + ': 进入接口未加载 OpenAPI 配置');
    // 关键回归：宿主必须是目录容器，不能是整块 pane
    assert.match(s, /setHost\('#mcpMarketRoot'\)/, v.tag + ': 市场宿主必须是 #mcpMarketRoot');
    assert.ok(!s.includes("setHost('#skillsPaneConnectors')"),
      v.tag + ': 把整个 pane 当宿主会 innerHTML 冲掉迁入的 #mcpAddBtn 等配置 DOM');
  });
});

test('② 保留「手动添加 MCP」入口（用户明确要求）', () => {
  VARIANTS.forEach(v => {
    const html = read(path.join(v.base, 'skills.html'));
    assert.match(html, /id="skillsAddMcpBtn"/, v.tag + ': 缺手动添加按钮');
    assert.match(html, /id="mcpAddBtn"/, v.tag + ': 迁入的 MCP 添加表单入口丢失');
    const js = read(path.join(v.base, 'js', 'app-skills.js'));
    assert.match(js, /\$\(document\)\.on\('click',\s*'#skillsAddMcpBtn'/, v.tag + ': 按钮未用委托绑定');
    assert.match(js, /#mcpAddBtn'\)\.trigger\('click'\)|#mcpAddBtn'\)/, v.tag + ': 未复用 #mcpAddBtn 表单');
  });
});

test('③ bootstrap 加载 app-mcp-market.js，且必须在 app-skills.js 之前', () => {
  VARIANTS.forEach(v => {
    const s = read(path.join(v.base, 'js', 'app-bootstrap.js'));
    assert.match(s, /'\/js\/app-mcp-market\.js',/, v.tag + ': 未加载市场模块');
    const iMcp = s.indexOf('app-mcp-market.js'), iSkills = s.indexOf('app-skills.js');
    assert.ok(iMcp > 0 && iSkills > iMcp, v.tag + ': 市场模块必须在 app-skills.js 之前');
    assert.ok(!/\/app-mcp-market\.js',\s*\n\s*\n/.test(s), v.tag + ': 加载数组有空行残留');
  });
  const idx = read(path.join(UI, 'index.html'));
  assert.match(idx, /css\/mcp-market\.css/, 'desktop: 未引入市场样式');
});

test('④ 市场模块四个内置目录源（精选/魔搭/腾讯云/Smithery），不硬编码 Token，不实现自建官方源/用户自定义源', () => {
  VARIANTS.forEach(v => {
    const s = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.match(s, /\/web\/settings\/mcp\/market\/servers/, v.tag + ': 未接后端列表端点');
    assert.match(s, /\/web\/settings\/mcp\/market\/install/, v.tag + ': 未接一键安装端点');
    /* 2026-11 集成 SolonCode v2026.11 连接器市场：三个内置目录源
     * modelscope（默认）/ tencent / smithery，源切换走 app-skills.js 二级导航
     * （与技能页「已安装/各市场」同构，用户拍板「不要再显示广场」）。
     * 2026-12 新增 `featured`（精选，排目录源之前）：内核 mcp::featured 编译期
     * 静态表（远程 MCP + OAuth 扫码授权），走与本文件完全同一条安装管线，
     * 零体积。详见 ㉚ 精选护栏。
     * 已删除且不得复活的是**自建官方源**（official）与用户自定义目录源
     * （addSource/customSource —— 用户明确否决过），与本轮四个内置源无关。 */
    assert.match(s, /SOURCES\s*=\s*\['featured',\s*'modelscope',\s*'tencent',\s*'smithery'\]/,
      v.tag + ': 四源白名单漂移（须与后端 normalize_source 同口径）');
    assert.match(s, /state\.source/, v.tag + ': 缺 state.source（多源状态）');
    assert.match(s, /p\.set\('source'/, v.tag + ': 列表查询必须携带 source 参数');
    assert.match(s, /setSource/, v.tag + ': 缺 setSource（源切换入口）');
    assert.ok(!/mcpMarketSourceTabs|mcp-market-source-tab|syncSourceTabs/.test(s),
      v.tag + ': 壳内源 tabs 已退役（源切换统一在 app-skills.js 二级导航）');
    assert.ok(!/'official'|"official"/.test(s), v.tag + ': 不得残留自建官方源字面量');
    assert.ok(!/Authorization:\s*Bearer|api[_-]?key\s*[:=]\s*['"]ms-/.test(s),
      v.tag + ': 不得硬编码任何 Token（Smithery key 走 CredentialVault）');
    assert.ok(!/registry\.modelcontextprotocol\.io/.test(s),
      v.tag + ': MCP 官方 Registry 未启用（SolonCode 自己也注释停用），不得引入');
    assert.ok(!/addSource|customSource|sourceManager/.test(s),
      v.tag + ': 用户明确否决自定义目录源（三个内置源之外不加源管理）');
    /* 分页判定按源：魔搭 100 条窗口钳制必须保留；腾讯/Smithery 无窗口。 */
    assert.match(s, /hasMorePages/, v.tag + ': 缺分页判定');
    assert.match(s, /state\.source === 'modelscope'[\s\S]{0,80}< 100/,
      v.tag + ': 魔搭 100 条窗口钳制丢失');
  });
});

test('⑤ 后端注册 4 个路由且复用 mcp_server_add 持久化', () => {
  const mod = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mod.rs'));
  ['/web/settings/mcp/market/servers', '/web/settings/mcp/market/detail',
    '/web/settings/mcp/market/categories', '/web/settings/mcp/market/install']
    .forEach(r => assert.ok(mod.includes(r), 'server/mod.rs 未注册 ' + r));
  const h = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mcp_market_api.rs'));
  assert.match(h, /mcp_server_add\(/, '一键安装必须复用 mcp_server_add（同一校验/去重/热插拔）');
  assert.match(h, /resolve_env/, '必填环境变量必须校验');
  const m = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'market.rs'));
  assert.match(m, /page\s*\*\s*page_size|page_number\s*\*\s*page_size|clamp/i, '必须钳制上游 100 条分页窗口');
});

test('⑥ 24 份语言包含 settings.mcp.market.* 且键集一致', () => {
  [path.join(UI, 'locales')].forEach(dir => {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    assert.equal(files.length, 12, dir + ': 应有 12 份语言包');
    const sigs = new Set(files.map(f => [...flatKeys(JSON.parse(read(path.join(dir, f))), '', new Set())].sort().join('|')));
    assert.equal(sigs.size, 1, dir + ': 键集不一致（locale-parity 会红）');
    files.forEach(f => {
      const mkt = JSON.parse(read(path.join(dir, f))).settings.mcp.market;
      assert.ok(mkt, f + ': 缺 settings.mcp.market');
      /* 键集与 WorkBuddy 式弹窗改造后的实现同步（2026-11 codereview 轮）：
       *  · install → connect / save_connect（已移除）
       *  · try_it  → 随「试试这样用」区块一并删除。该区块曾从 readme 列表项
       *    提炼示例，实测提炼出的是「需要 Python 3.10」「uv >= 0.1.30」
       *    「本项目采用 MIT 许可证开源」—— 用格式判据冒充语义判据，
       *    属于 P0 级虚假内容。上游魔搭详情没有示例字段，用户拍板整块砍掉。
       *  · detail  → 卡片按钮改成与技能卡同形态的 `+` 号图标按钮后，
       *    「详情」文字按钮取消（点整卡即开弹窗），故键废弃。
       *  · 新增 load_failed / install_failed / installed_names / detail_failed
       *    （带 {msg} 占位）与 retry：此前错误文案硬编码中文，12 语种下
       *    英文用户会看到中文 toast。
       * 既防缺键（界面裸键）也防死键复活。 */
      ['title', 'source_featured', 'source_modelscope', 'source_tencent', 'source_smithery',
        'search_placeholder', 'installed', 'empty', 'required',
        'verified', 'connect', 'connect_title', 'save_connect', 'cancel', 'config',
        'load_failed', 'install_failed', 'installed_names', 'detail_failed', 'retry',
        'oauth_badge', 'token_badge', 'saved_connect_failed', 'installed_badge',
        /* 2026-11 运行时代装轮（「program not found」报障；用户二次拍板
         * 「缺少环境就自动安装，交互上只提示正在下载，不要确认点击；
         * 运行环境装好整个连接器才算安装完成」）：进度弹窗自动代装。 */
        'rt_title', 'rt_need', 'rt_source', 'rt_downloading',
        'rt_extracting', 'rt_done', 'rt_failed', 'rt_conn_failed',
        /* 2026-11 用户报障「加号在转」轮：安装中按钮/弹窗主按钮的进度文案
         * （安装 POST 同步等 MCP 握手，冷启动分钟级，静默等待像卡死）。 */
        'connecting',
        /* 2026-12 CLI 形态连接器回归（企微/钉钉/飞书官方 CLI + 扫码授权）。
         * 上一版这 6 个键在 12 份语言包全缺，m()/tMsg() 回落到硬编码中文，
         * 非中文用户看到中文 toast；而本文件当时用反向断言禁止任何 cli_* 键，
         * 等于把修法锁死。现在它们是必含键。 */
        'cli_scan_hint', 'cli_connected', 'cli_failed', 'cli_timeout',
        'cli_disconnect', 'cli_disconnected', 'cli_disconnect_failed',
        /* 2026-12-06 用户报障「扫码页面弹到默认浏览器，我记得之前是应用内弹框」：
         * 扫码改回应用内 iframe 弹框，新增标题/正文/兜底外链/装包进度 4 个键。
         * 兜底链接键刻意叫 cli_open_ext 而**不是** cli_open_browser —— 后者是
         * 官方源时代的死键（见下方反向断言），复用会撞名并让语义混淆。 */
        'cli_scan_title', 'cli_scan_body', 'cli_open_ext', 'cli_installing']
        .forEach(k => assert.equal(typeof mkt[k], 'string', f + ': 缺 ' + k));
      assert.ok(!('install' in mkt), f + ': install 键已废弃（UI 改用 connect/save_connect），不得复活');
      /* 死键反向断言：try_it / detail 若复活，说明「示例区」或「详情文字按钮」
       * 被重新引入 —— 前者是已定性的 P0 虚假内容，后者与整卡点击语义重复。 */
      assert.ok(!('try_it' in mkt), f + ': try_it 已随「试试这样用」区块删除，不得复活');
      assert.ok(!('detail' in mkt), f + ': detail 已随卡片文字按钮删除，不得复活');
      /* 「精选」**概念**在 2026-12 以 `featured` 源的形式重新启用（内核静态表，
       * 见 ㉚），但那是目录源 tab，不是卡片上的「精选」徽标/筛选勾选。
       * featured_only/featured_badge 仍是死键，不得复活。 */
      assert.ok(!('featured_only' in mkt), f + ': featured_only 是旧「精选」筛选勾选的死键，不得复活');
      assert.ok(!('featured_badge' in mkt), f + ': featured_badge 已随「精选」概念移除，不得复活');
      /* 自建官方源死键不得复活（source_official）。source_modelscope 在
       * SolonCode 集成轮以「三源 tab 展示名」语义回归（见上方必含键集），
       * 与已删除的官方/魔搭双源 tabs 无关。 */
      assert.ok(!('source_official' in mkt), f + ': source_official 已随自建官方源下线，不得复活');
      /* 「广场」中间层 tab 退役（用户拍板：按技能那样三源直切），market_tab 死键。 */
      assert.ok(!('market_tab' in mkt), f + ': market_tab 已随「广场」tab 退役，不得复活');
      /* qrcode_poll 厂商扫码徽标已随官方源下线：后端 AuthKind::parse 把
       * qrcode_poll/qrcode/qr_poll/scan 一族归入 None（不再授权），前端徽标必须
       * 同口径删除，否则卡片画「扫码授权」却根本不走扫码 = 误导。scan_badge 死键不得复活。 */
      assert.ok(!('scan_badge' in mkt), f + ': scan_badge 已随 qrcode_poll 扫码徽标下线，不得复活');
      /* 2026-12 CLI 形态回归：cli_scan_hint / cli_connected / cli_failed / cli_timeout /
       * cli_disconnect / cli_disconnected / cli_disconnect_failed 已转为必含键（见上）。
       * 下面这批是当年「官方源」时代的 CLI 键，数据来源随官方源删除，**仍不得复活**。 */
      ['cli_badge', 'cli_connect', 'cli_disconnect_confirm',
        'cli_preparing_node', 'cli_installing_cli',
        'cli_installing_skills', 'cli_scan_with', 'cli_scan_generic', 'cli_open_browser',
        'cli_auth_pending', 'cli_auth_success', 'cli_auth_failed', 'cli_auth_expired',
        'cli_node_failed', 'cli_install_failed', 'cli_skills_included', 'cli_source',
        'cli_app_dingtalk', 'cli_app_wecom', 'cli_app_feishu', 'cli_app_tmeet', 'cli_qr_invalid']
        .forEach(k => assert.ok(!(k in mkt), f + ': ' + k + ' 已随官方源下线删除，不得复活'));
      /* 白名单制：settings.mcp.market 下只允许上面登记的 cli_* 键，新增必须同步本契约。
       * cli_failed_reason（2026-12-06 第三轮 codereview）：失败态要显示**真实原因**
       * （二维码过期 / 手机上点了拒绝 / npm 下载失败），旧实现只有一个无占位符的
       * cli_failed，用户看不出下一步该做什么。必须带 {msg}（见 ㊷）。 */
      const ALLOWED_CLI_KEYS = new Set(['cli_scan_hint', 'cli_connected', 'cli_failed', 'cli_timeout',
        'cli_disconnect', 'cli_disconnected', 'cli_disconnect_failed',
        'cli_scan_title', 'cli_scan_body', 'cli_open_ext', 'cli_installing',
        'cli_failed_reason',
        /* 2026-12-07 「点击就是弹框、要显示具体进度」报障轮：CLI 连接进度面板。
         * cli_progress_title/log/downloaded + 四步步骤条 cli_step_*（runtime/
         * install/auth/verify）。下载量文案必须带 {msg}（见下方占位符断言）。 */
        'cli_progress_title', 'cli_progress_log', 'cli_progress_downloaded',
        'cli_step_runtime', 'cli_step_install', 'cli_step_auth', 'cli_step_verify',
        /* 2026-12-08 codereview：这 4 个键曾误挂在语言包**根级**（代码按
         * settings.mcp.market.<key> 取词，根级永远命中不到，非中文界面会回落
         * 中文硬编码）。挪回 market 下并登记。 */
        'cli_connecting', 'cli_phase_installing', 'cli_phase_authorizing', 'cli_phase_verifying',
        /* 2026-12-10 「飞书一直卡在弹框」报障轮：授权页不可内嵌时跳系统浏览器。
         * 飞书 `open.feishu.cn/page/cli` 实测 `X-Frame-Options: SAMEORIGIN`，内嵌
         * iframe 必然白屏禁号；内核实探 `authorizationEmbeddable=false` 后前端改
         * 走浏览器态弹框（标题/正文/重新打开链接）。 */
        'cli_browser_title', 'cli_browser_body', 'cli_browser_reopen']);
      /* 反向护栏：根级不得再出现 cli_* 键（挂错层级 = 该键在所有语种失效）。 */
      Object.keys(JSON.parse(read(path.join(dir, f)))).filter(k => /^cli_/.test(k)).forEach(k => assert.ok(false,
        f + ': cli_* 键不得挂在语言包根级（应在 settings.mcp.market 下）: ' + k));
      Object.keys(mkt).filter(k => /^cli_/.test(k)).forEach(k => assert.ok(ALLOWED_CLI_KEYS.has(k),
        f + ': 未登记的 cli_* 键 ' + k + '（新增需同步本契约）'));
      /* 2026-11 codereview 轮：hosted 是「已托管」勾选退役后残留的死键
       * （前端零引用），24 份语言包一并删除，反向断言防复活。 */
      assert.ok(!('hosted' in mkt), f + ': hosted 已随「已托管」概念移除，不得复活');
      /* 带占位符的错误文案必须真的含 {msg}，否则 GourdI18n 插值失效、
       * 界面上会漏出字面 {msg} 或丢掉真实错误原因。 */
      ['load_failed', 'install_failed', 'installed_names', 'detail_failed', 'saved_connect_failed',
        'rt_need', 'rt_downloading', 'rt_failed', 'rt_conn_failed']
        .forEach(k => assert.ok(mkt[k].includes('{msg}'), f + ': ' + k + ' 缺 {msg} 占位符'));
      /* 2026-11 排版重构：+market_tab（连接器二级导航「广场」标签，与技能页
       * 「已安装/各市场」同构）。17→18。
       * 2026-11 精选目录+真扫码：+featured_only/featured_badge/scan_badge/token_badge。18→22。
       * 2026-11 官方仓库轮：-featured_only/-featured_badge（精选概念移除），
       * +source_official/source_modelscope/oauth_badge。22→23。
       * 2026-11 codereview 轮：-hosted（「已托管」死键清除）。23→22。
       * 厂商命令行连接器轮：+cli_* 26 键。22→48。
       * 2026-11 用户拍板砍掉自建官方源：-source_official/-source_modelscope（目录源 tabs
       * 退役）/-cli_* 26 键（该流程数据源消失，UI 整体下线）。48→20。
       * 2026-11 codereview 轮：-scan_badge（qrcode_poll 扫码徽标随后端归 None 一并下线）。20→19。
       * 2026-11 安装链路修复轮：+saved_connect_failed（修1「已保存但连接失败」warning
       * toast，带 {msg}）/+installed_badge（修4 广场卡片与详情弹窗的「已安装」徽标）。19→21。
       * 2026-11 SolonCode 集成轮：-market_tab（「广场」中间层 tab 退役，三源直切）
       * +source_modelscope/+source_tencent/+source_smithery（源 tab 展示名）。21→23。
       * 2026-11 运行时代装轮：+rt_* 9 键（缺 uvx/npx 引导弹窗：告知/确认/进度/
       * 完成/失败，用户拍板「远程拉取运行环境，要考虑交互」）。23→32。
       * 2026-11 自动代装轮（用户二次拍板「不要确认点击，缺环境就自动装，
       * 装好整个连接器才算安装完成」）：-rt_install（确认按钮退役）
       * /-rt_installed（运行时就绪中间态 toast 退役，成功统一报 installed_names）
       * /+rt_conn_failed（运行时装好但重连仍失败，带 {msg}）。32→31。
       * 2026-11 「加号在转」报障轮：+connecting（安装中 spinner 的 title 与
       * 弹窗主按钮进度文案）。31→32。
       * 2026-12 精选源轮（用户拍板「开个精选，把扫码授权的加上，不影响
       * 安装包大小」）：+source_featured（二级导航「精选」tab 展示名）。32→33。
       * 2026-12 CLI 形态连接器轮（企微/钉钉/飞书官方 CLI + 扫码授权）：
       * +cli_scan_hint / cli_connected / cli_failed / cli_timeout /
       * cli_disconnect / cli_disconnected / cli_disconnect_failed。33→40。
       * 2026-12-06 「扫码页弹到默认浏览器」报障轮：扫码改回应用内 iframe 弹框，
       * +cli_scan_title / cli_scan_body / cli_open_ext / cli_installing。40→44。
       * 2026-12-06 第三轮 codereview：失败态要显示**真实原因**（二维码过期 /
       * 手机上点了拒绝 / npm 下载失败），+cli_failed_reason（带 {msg}）。44→45。
       * 2026-12-07 「连接器 = MCP + CLI 等等」+「CLI 连接要显示具体进度」报障轮：
       * +kind_cli / kind_mcp（连接器类型徽标，把内核早已给出的 kind 字段真正画出来）
       * +cli_progress_title / cli_progress_log / cli_progress_downloaded（进度面板）
       * +cli_step_runtime / install / auth / verify（四步步骤条）。45→54。
       * 2026-12-08 codereview：根级误挂的 4 键挪回 market
       * （+cli_connecting / cli_phase_installing / authorizing / verifying）。54→58。
       * 2026-12-10 「飞书一直卡在弹框」报障轮：授权页 `X-Frame-Options: SAMEORIGIN`
       * 禁内嵌（内核实探 `authorizationEmbeddable`），不可内嵌时跳系统浏览器，
       * +cli_browser_title / cli_browser_body / cli_browser_reopen。58→61。 */
      assert.equal(Object.keys(mkt).length, 61, f + ': market 键数漂移，键集契约需同步更新');
      /* 类型徽标是「连接器 ≠ MCP」语义的接线点：缺任一语言包键，徽标就会退回
       * JS 兜底（中文硬编码），英文界面会突然冒中文。 */
      ['kind_cli', 'kind_mcp', 'cli_step_runtime', 'cli_step_install',
        'cli_step_auth', 'cli_step_verify'].forEach(k => assert.ok(
          typeof mkt[k] === 'string' && mkt[k].length > 0, f + ': 缺连接器类型/步骤键 ' + k));
      /* 浏览器授权态三键：授权页不可内嵌时整屏只有这三句，缺任一键英文界面会冒中文。 */
      ['cli_browser_title', 'cli_browser_body', 'cli_browser_reopen'].forEach(k => assert.ok(
        typeof mkt[k] === 'string' && mkt[k].length > 0, f + ': 缺浏览器授权态键 ' + k));
      assert.ok(mkt.cli_progress_downloaded.includes('{msg}'),
        f + ': cli_progress_downloaded 缺 {msg} 占位符（下载量会漏成字面量）');
      /* 确认门死键防复活：自动代装没有「下载并安装」确认按钮，也没有
       * 「运行环境已就绪」中间态成功 toast（装好+重连成功才报安装完成）。 */
      assert.ok(!('rt_install' in mkt), f + ': rt_install 已随确认按钮退役，不得复活');
      assert.ok(!('rt_installed' in mkt), f + ': rt_installed 已随中间态 toast 退役，不得复活');
      /* connect_title 是纯标题（调用处不传 params），不得残留 {msg} 占位符——
       * zh-TW 曾写成「連接 {msg}」，界面直接漏出字面占位符。 */
      assert.ok(!String(mkt.connect_title || '').includes('{msg}'),
        f + ': connect_title 不得含 {msg} 占位符');
    });
  });
});

/* ===== ⑦ 运行时行为护栏 =====
 *
 * 上面 6 条全是「读源码找字符串」的静态断言。P1（委托监听器在持久 root 上
 * 每次 render 重绑 → 一次点击 install() 被调 N 次 → 后端 400 重名误报失败）
 * 就是静态断言测不出来的运行时缺陷，全量测试 435 绿也照样放行。
 *
 * 因此这里用 vm 沙箱加载**真实模块源码**，配最小 DOM stub，实际跑 render()
 * 若干轮再派发点击，断言安装回调只被触发一次。
 */
const vm = require('node:vm');

function makeEl(id) {
  const el = {
    id, _ls: {}, _html: '', children: [],
    style: {}, attrs: {},
    addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
    listenerCount(t) { return (this._ls[t] || []).length; },
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    closest() { return null; },
    // 模拟 innerHTML 替换：只丢子节点，root 自身的监听器必须保留（DOM 真实语义）
    set innerHTML(v) { this._html = v; this.children = []; },
    get innerHTML() { return this._html; },
  };
  return el;
}

function loadMarketModule(tag, file) {
  const root = makeEl('mcpMarketRoot');
  const byId = { mcpMarketRoot: root };
  const installed = [];
  const sandbox = {
    console,
    setTimeout, clearTimeout,
    URLSearchParams,
    document: {
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) => (sel === '#mcpMarketRoot' ? root : null),
      addEventListener() {},
    },
    window: { addEventListener() {}, showToast() {}, GourdI18n: null },
    // 桩掉 fetch：列表返回 1 张卡片，安装记录调用次数
    fetch: async (url) => {
      if (/market\/install/.test(url)) { installed.push(url); return { ok: true, status: 200, json: async () => ({ code: 200, data: { installed: ['fetch'] } }) }; }
      if (/market\/detail/.test(url)) return { ok: true, status: 200, json: async () => ({ code: 200, data: { server_config: [{ mcpServers: { fetch: { command: 'uvx' } } }], env_schema: { properties: {}, required: [] } } }) };
      if (/market\/categories/.test(url)) return { ok: true, status: 200, json: async () => ({ code: 200, data: [{ key: '', nameZh: '全部', name: 'All' }] }) };
      return { ok: true, status: 200, json: async () => ({ code: 200, data: { total_count: 1, mcp_server_list: [{ id: '@a/b', name: 'B' }] } }) };
    },
    Element: function () {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(file), sandbox, { filename: file });

  // render 是内部函数，通过对外 load()/refresh() 驱动（它们都会走 render→bind）
  const market = sandbox.window._mcpMarket;
  assert.ok(market && typeof market.setHost === 'function', tag + ': 模块未导出 window._mcpMarket');
  market.setHost('#mcpMarketRoot');
  return { tag, root, sandbox, installed, market };
}

test('⑦ 重复 load() 后一次点击只触发一次安装（P1 回归护栏）', async () => {
  for (const base of [UI]) {
    const tag = 'desktop';
    const ctx = loadMarketModule(tag, path.join(base, 'js', 'app-mcp-market.js'));
    // 模拟用户翻 5 次页 / 切 5 次分类：每轮 load 都会 render → bind
    for (let i = 0; i < 5; i++) await ctx.market.refresh();

    assert.equal(ctx.root.listenerCount('click'), 1,
      tag + ': 持久 root 上的委托监听器累积成 ' + ctx.root.listenerCount('click') +
      ' 个（每次 render 重绑）。innerHTML 只换子节点、不会移除 root 自身监听器，' +
      '必须记忆化只绑一次，否则一次点击 install() 被调 N 次，' +
      '后端对重名返回 400，用户看到「已安装」紧跟「安装失败：Server name already exists」');

    // 真实派发一次点击，验证安装只发生一次
    const fakeBtn = { getAttribute: (k) => (k === 'data-act' ? 'install' : '@a/b'), closest: function (s) { return s === '[data-act]' ? this : null; } };
    (ctx.root._ls.click || []).forEach(f => f({ target: fakeBtn }));
    await new Promise(r => setTimeout(r, 30));
    assert.equal(ctx.installed.length, 1,
      tag + ': 一次点击触发了 ' + ctx.installed.length + ' 次安装请求');
  }
});

test('⑧ 前端不得把空串 category 发给后端（P0 上游契约护栏）', () => {
  // 实测：上游 filter 里出现空串 category 键 → total_count=0（{"filter":{}} → 12799）。
  // 前端只在有值时才 set('category')；后端 list_body 也必须空则省略该键。
  VARIANTS.forEach(v => {
    const s = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.match(s, /if \(state\.category\) p\.set\('category'/,
      v.tag + ': category 为空时必须不发该参数，否则上游返回 0 条');
    assert.ok(!/p\.set\('category',\s*''\)/.test(s), v.tag + ': 禁止硬编码空串 category');
  });
  const m = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'market.rs'));
  assert.match(m, /if !cat\.is_empty\(\)/,
    'list_body 必须在 category 为空时省略该键（上游空串 category → total_count=0）');
});

/* ===== ⑨~⑫ 本轮（3 主 tab + 技能内二级 tab / 主题配色 / 详情弹窗）护栏 ===== */

test('⑨ 两级 tab 的 DOM 骨架在双端齐全且默认隐藏二级源栏', () => {
  VARIANTS.forEach(v => {
    const html = read(path.join(v.base, 'skills.html'));
    assert.match(html, /id="skillsViewTabs"/, v.tag + ': 缺顶栏主 tab 容器');
    assert.match(html, /id="skillsSourceTabs"/, v.tag + ': 缺技能内二级源容器');
    assert.match(html, /id="skillsSourceBarWrap"[^>]*style="display:none"/,
      v.tag + ': 二级源栏应默认隐藏（仅技能主 tab 激活时显示）');
    assert.match(html, /id="skillsCategoryBarWrap"/, v.tag + ': 市场分类 chips 必须保留在二级源下方');
    // 二级源栏必须排在分类栏之前（层级：主 tab → 二级源 → 分类 chips）
    assert.ok(html.indexOf('id="skillsSourceTabs"') < html.indexOf('id="skillsCategoryBarWrap"'),
      v.tag + ': 二级源栏应位于分类 chips 之上');
    const css = read(path.join(v.base, 'css', 'skills.css'));
    assert.match(css, /\.skills-source-tab/, v.tag + ': 缺二级源 tab 样式');
    assert.match(css, /\.skills-source-tab\.active[^}]*var\(--accent-light\)/,
      v.tag + ': 二级源激活态应走 --accent-light 主题令牌');
  });
});

test('⑩ 连接器 MCP 市场配色全部走真实主题令牌（不得用假变量或硬编码亮蓝）', () => {
  VARIANTS.forEach(v => {
    const raw = read(path.join(v.base, 'css', 'mcp-market.css'));
    /* 所有检测都必须在【剥离注释后的 CSS】上进行：本文件头注释会复述历史根因
     * （提到 --accent-color / #3b7cff 等），对整份文件做子串检测会被注释骗出假红 ——
     * 这是「检测正则被注释骗」的典型形态。同时只认实际 var() 用法，且 --bg-input
     * 是合法 --bg-input-box 的前缀，必须带 ) 或 , 边界才算命中。 */
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    ['--accent-color', '--bg-input', '--bg-subtle'].forEach(fake => {
      const use = new RegExp('var\\(\\s*' + fake.replace(/-/g, '\\-') + '\\s*[,\\)]');
      assert.ok(!use.test(css), v.tag + ': 用到了不存在的主题变量 ' + fake +
        '（会落回硬编码亮蓝 / 死白，与主题脱节）');
    });
    // 不得残留硬编码品牌蓝 / 死白
    assert.ok(!/#3b7cff/i.test(css), v.tag + ': 残留硬编码亮蓝 #3b7cff');
    assert.ok(!/background:\s*#fff\b/i.test(css), v.tag + ': 残留死白背景 #fff');
    // 关键控件必须用主题令牌
    ['--accent', '--accent-contrast', '--accent-hover', '--accent-light',
      '--bg-input-box', '--bg-card', '--bg-code-block', '--color-success',
      '--text-primary', '--text-secondary', '--text-tertiary', '--border-color']
      .forEach(tok => assert.ok(css.includes('var(' + tok), v.tag + ': 未使用真实令牌 ' + tok));
    /* 搜索框已上移技能页顶栏（唯一真源，2026-11 排版重构）：
     * 底色契约改锁 skills.css 的顶栏输入框；市场壳内搜索框不得复活。
     * env 表单输入框仍须 --bg-input-box（弹窗内唯一的输入控件）。 */
    const skillsCss = read(path.join(v.base, 'css', 'skills.css'));
    assert.match(skillsCss, /\.skills-search-input-wrap input\s*\{[^}]*var\(--bg-primary\)/,
      v.tag + ': 顶栏搜索框底色应走主题令牌（随主题切换）');
    assert.ok(!/\.mcp-market-search\s*\{/.test(css),
      v.tag + ': 壳内搜索框样式复活（搜索框唯一真源在顶栏）');
    assert.match(css, /\.mcp-market-field input\s*\{[^}]*var\(--bg-input-box\)/,
      v.tag + ': env 表单输入框底色应为 --bg-input-box');
    assert.match(css, /\.mcp-market-install-btn\s*\{[^}]*var\(--accent\)[^}]*var\(--accent-contrast\)/,
      v.tag + ': 安装按钮应为 accent 底 + accent-contrast 文字');
    /* 2026-11 官方仓库轮：分类 chip 与技能分类栏**同类名同样式**（用户拍板
     * 「分类切换的样式按照技能的统一」）。市场 CSS 不得再另画一套 chip；
     * 激活态唯一真源 = skills.css 的 .skills-category-chip.active。 */
    assert.ok(!/\.mcp-market-chip/.test(css),
      v.tag + ': 市场 CSS 残留独立 chip 样式（必须与技能分类栏统一为 .skills-category-chip）');
    assert.match(skillsCss, /\.skills-category-chip\.active/,
      v.tag + ': 技能分类 chip 激活态样式缺失（统一样式的唯一真源）');
    /* 目录源 tabs 已退役：样式不得残留死规则。 */
    assert.ok(!/\.mcp-market-source-tab/.test(css),
      v.tag + ': 目录源 tabs 样式已退役，不得残留');
    /* 2026-12-07 更正：厂商 CLI 连接器**并未**下线 —— 企微/钉钉/飞书 CLI 是当前
     * 精选源的真实形态（featured::CLI_CONNECTORS），旧断言「CLI 样式已随官方源
     * 下线、不得残留」是 2026-11 自建官方源下线时的过激清理，会把真实需要的
     * 进度面板样式判成死规则。正向钉住进度面板的三件真实信息：步骤条、
     * 字节进度、实时日志 —— 用户报障「点击就是弹框、搞半天展示个加载弹窗」，
     * 样式被删就等于回到只有转圈的旧形态。
     * 2026-12-09 用户报障「时间和关闭的×都挤一起了，那个时间干嘛的，没用就去掉」：
     * 已耗时显示整体移除，反向钉死不得复活（DOM 与 CSS 两处都钉）。 */
    assert.ok(!/\.mcp-market-cli-/.test(css),
      v.tag + ': 旧版 .mcp-market-cli-* 样式已退役，不得复活');
    ['.mcp-cli-step', '.mcp-cli-bar-fill', '.mcp-cli-log']
      .forEach(sel => assert.ok(css.includes(sel),
        v.tag + ': CLI 连接进度面板样式缺失 ' + sel + '（会退回只有转圈的旧弹窗）'));
    assert.ok(!css.includes('.mcp-cli-progress-elapsed') && !css.includes('.mcp-cli-elapsed-inline'),
      v.tag + ': 已耗时样式已按用户要求移除（与关闭×重叠），不得复活');
    const marketJs = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.ok(!/id="mcpCliElapsed"/.test(marketJs),
      v.tag + ': 弹窗不得再渲染 #mcpCliElapsed（用户拍板去掉耗时显示）');
  });
});

test('⑪ 详情弹窗是 skills.html 的持久节点，市场模块不得再动态生成', () => {
  VARIANTS.forEach(v => {
    const html = read(path.join(v.base, 'skills.html'));
    assert.match(html, /<div class="mcp-market-modal" id="mcpMarketDetail"[^>]*style="display:none"/,
      v.tag + ': 缺持久详情弹窗节点（应位于 .skills-view 下、滚动区外）');
    // 必须在 #skillDetailOverlay 之后（同级，滚动区外）
    assert.ok(html.indexOf('id="mcpMarketDetail"') > html.indexOf('id="skillDetailOverlay"'),
      v.tag + ': MCP 弹窗应与技能详情弹窗同级（.skills-view 直接子元素）');
    // 全文件恰好一个 id（防止双 ID 冲突）
    assert.equal((html.match(/id="mcpMarketDetail"/g) || []).length, 1,
      v.tag + ': mcpMarketDetail 出现多次（双 ID 会让 getElementById 命中不确定）');
    const js = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.ok(!/id="mcpMarketDetail"/.test(js),
      v.tag + ': 市场模块不得再生成弹窗节点（render() 会把正在显示的弹窗冲掉）');
    assert.match(js, /function bindModalOnce\(/,
      v.tag + ': 持久弹窗的委托监听必须一次性绑定（否则 render() 累积监听器）');
    assert.match(js, /e\.key !== 'Escape'|e\.key === 'Escape'/,
      v.tag + ': 弹窗应支持 Escape 关闭');
  });
});

test('⑫ 详情 readme 本地化 + 安全渲染（不得 <pre> 原样输出或 slice 截断）', () => {
  VARIANTS.forEach(v => {
    const js = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.match(js, /function pickReadme\(/, v.tag + ': 缺 readme 本地化选取（实测中文正文在 locales.zh.readme）');
    assert.ok(/locales[\s\S]{0,120}\.readme/.test(js), v.tag + ': 未从 locales 取本地化 readme');
    assert.match(js, /function renderReadme\(/, v.tag + ': 缺轻量 Markdown 渲染');
    // 上游 readme 含大量 HTML table，必须先剥离标签再 esc，否则显示一堆标签源码
    assert.match(js, /replace\(\/<\[\^>\]\*>\/g/, v.tag + ': 未剥离上游 HTML 标签');
    // 链接仅放行 http(s)，防 javascript:/data: 注入
    assert.match(js, /https\?:\\\/\\\//, v.tag + ': 链接渲染未限制 http(s) 协议');
    assert.ok(!/<pre class="mcp-market-readme">/.test(js),
      v.tag + ': 仍把 Markdown 原文塞进 <pre>（用户报详情显示有问题）');
    assert.ok(!/\.slice\(0,\s*1200\)/.test(js),
      v.tag + ': 仍把 readme 截断 1200 字（会截出半截 HTML table 标签）');
  });
});

/* ===== ⑬ 并发代际守卫：P0「搜索失效 + 内容加载不出来」回归护栏 =====
 *
 * 旧版 load() 开头 `if (!state.root || state.loading) return` 会在首屏请求在飞时
 * **静默吞掉** search()/翻页/切分类：请求根本不发出、不渲染、不报错。用户在慢网络
 * 或上游挂起时看到的就是「搜索没反应 + 内容一直空」。switchView(connectors) 里
 * showPane() 可能先调 search(q)、随后又调 load()，天然制造这种并发。
 *
 * vm 实测（真实源码）：修复前并发只发 1 个 servers 请求，修复后发 2 个。
 * 这里用可控 pending fetch 精确复现，并断言旧响应不得覆盖新结果。
 */
test('⑬ 并发 load 不吞请求，且旧响应不得覆盖新结果', async () => {
  function mkEl(id) {
    return {
      id, _ls: {}, _html: '', value: '', style: {}, attrs: {}, textContent: '',
      addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
      listenerCount(t) { return (this._ls[t] || []).length; },
      setAttribute(k, v) { this.attrs[k] = v; }, getAttribute(k) { return this.attrs[k]; },
      classList: { toggle() {} }, querySelectorAll() { return []; },
      querySelector() { return null; }, closest() { return null; },
      set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
    };
  }
  function parseIds(html, els) {
    const re = /id="([^"]+)"/g; let m;
    while ((m = re.exec(html))) els[m[1]] = mkEl(m[1]);
  }
  const ok = data => ({ ok: true, status: 200, json: async () => ({ code: 200, data }) });

  for (const base of [UI]) {
    const tag = 'desktop';
    const calls = [];
    const pending = [];
    const els = {};
    let renderCount = 0;   // root.innerHTML 被赋值次数 = render() 次数
    const root = mkEl('mcpMarketRoot');
    Object.defineProperty(root, 'innerHTML', {
      get() { return this._html; },
      set(v) { renderCount++; this._html = v; parseIds(v, els); },
    });
    els['mcpMarketRoot'] = root;
    els['mcpMarketDetail'] = mkEl('mcpMarketDetail');

    const sandbox = {
      console, setTimeout, clearTimeout, URLSearchParams,
      document: {
        getElementById: id => els[id] || null,
        querySelector: sel => (sel === '#mcpMarketRoot' ? root : null),
        addEventListener() {},
      },
      window: { addEventListener() {}, showToast() {}, GourdI18n: null },
      fetch: url => {
        if (/market\/install|market\/detail|market\/categories/.test(url)) {
          const d = /categories/.test(url) ? [{ key: '', nameZh: '全部', name: 'All' }] : {};
          return Promise.resolve(ok(d));
        }
        if (/market\/servers/.test(url)) {
          calls.push(url);
          return new Promise(resolve => pending.push(resolve));  // 两个请求都可控挂起
        }
        return Promise.resolve(ok({}));
      },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(read(path.join(base, 'js', 'app-mcp-market.js')), sandbox, { filename: 'app-mcp-market.js' });
    const market = sandbox.window._mcpMarket;
    market.setHost('#mcpMarketRoot');

    // 首屏 refresh()（无关键词）+ 紧接 search('amap')：旧布尔锁会吞掉第二次
    const pA = market.refresh();
    const pB = market.search('amap');
    await Promise.resolve();   // 让两个 async 都走到 fetch

    assert.equal(calls.length, 2,
      tag + ': 并发只发出 ' + calls.length + ' 个请求 —— state.loading 布尔锁又回来了？' +
      '首屏在飞时搜索/翻页/切分类会被静默吞掉（搜索失效 + 内容加载不出来）');
    assert.ok(!/search=/.test(calls[0]), tag + ': 首个请求应为无关键词首屏');
    assert.match(calls[1], /search=amap/, tag + ': 第二个请求必须带搜索关键词');

    // 新请求 B 先返回：应渲染（render 计数 +1），且 NEW 卡片真的写进 grid
    pending[1](ok({ total_count: 1, mcp_server_list: [{ id: '@new/NEW', name: 'NEW' }] }));
    await pB;
    assert.equal(renderCount, 1, tag + ': 最新请求返回后必须渲染一次');
    const gridAfterNew = els['mcpMarketGrid'] ? els['mcpMarketGrid'].innerHTML : '';
    assert.match(gridAfterNew, /NEW/,
      tag + ': 最新请求的数据没有渲染成卡片（只数 render 次数会漏掉「渲染了空壳」）');

    // 旧请求 A 后返回：代际守卫必须丢弃，不得再渲染、不得清掉新结果
    const countBeforeOld = renderCount;
    pending[0](ok({ total_count: 999, mcp_server_list: [{ id: '@old/OLD', name: 'OLD' }] }));
    await pA;
    assert.equal(renderCount, countBeforeOld,
      tag + ': 过期响应触发了 render，会把慢旧请求覆盖到新搜索结果上（代际守卫失效）');
    const gridAfterOld = els['mcpMarketGrid'] ? els['mcpMarketGrid'].innerHTML : '';
    assert.ok(/NEW/.test(gridAfterOld) && !/OLD/.test(gridAfterOld),
      tag + ': 慢旧请求把 OLD 覆盖到了新搜索结果上（内容级代际守卫必须拦住）');
  }
});

test('⑭ 不得回退成布尔锁 state.loading（静态形状锁）', () => {
  VARIANTS.forEach(v => {
    const s = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    /* 精确锁旧布尔锁字段 state.loading（词边界）：无限滚动的 state.appending
     * 是另一语义（追加在途标记，loadMore 内部防重入），不得误伤。 */
    assert.ok(!/if\s*\([^)]*state\.loading\b[^)]*\)\s*return/.test(s),
      v.tag + ': load() 又用 state.loading 静默吞并发请求');
    assert.match(s, /loadSeq/, v.tag + ': 缺并发代际序号');
    assert.match(s, /if\s*\(seq !== state\.loadSeq\)\s*return/,
      v.tag + ': 缺过期响应丢弃守卫');
  });
});

/* ===== ⑮ 顶栏搜索框不得跨视图复用（P1「幽灵过滤」+ P2「双搜索框」回归护栏）=====
 *
 * 旧版 showPane 在连接器页把顶栏 #skillsSearchInput 改占位符「复用为 MCP 搜索」，
 * 并把它的当前值当作市场查询词。两个缺陷：
 *   ① 市场模块 shell() 自带 #mcpMarketSearch → 同屏两个搜索框，状态互不同步；
 *   ② switchView 里 showPane(view) 先于 $skillsSearchInput.val('') 执行，
 *      「技能市场搜 foo → 点连接器」会把 foo 静默带成 MCP 过滤词，随后顶栏框被清空
 *      → 搜索框空白、列表却是被 foo 过滤的空态，用户无从察觉也无从自救。
 * 修法：顶栏搜索框在连接器/接口页一律隐藏，市场只保留自己那一个搜索框。
 */
test('⑮ 搜索框唯一真源在顶栏：壳内第二搜索框不得复活，查询词不得跨视图携带', () => {
  VARIANTS.forEach(v => {
    /* 所有子串检测都在【剥离注释后】的源码上做：本轮修复的说明注释里会复述
     * PLACEHOLDER_MCP / _mcpMarket.search 等旧写法，对整份文件检测会被注释骗出假红。 */
    const src = read(path.join(v.base, 'js', 'app-skills.js')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

    // (a) 跨视图改写占位符的机制必须彻底消失（否则又变成「一个框两种语义」）
    assert.ok(!/PLACEHOLDER_SKILLS\s*=/.test(src),
      v.tag + ': 仍在按视图改写顶栏搜索框占位符（连接器页曾把它复用为 MCP 搜索）');
    assert.ok(!/PLACEHOLDER_MCP\s*=/.test(src), v.tag + ': 同上，PLACEHOLDER_MCP 未清除');

    // (b) showPane 不得把顶栏搜索框的值当成市场查询词 —— 这就是幽灵过滤的来源。
    //     注意判据要精确对准缺陷形状：`$skillsSearchInput.val()` 在
    //     `$skillsSearchClear.toggle(isSkills && !!(...).trim())` 里是**合法**用法
    //     （决定 × 清除按钮显隐，与查询无关）。一刀切禁止 .val() 会误报，
    //     把「有清除按钮」的正常实现也拦死 —— 护栏过严同样是缺陷。
    const paneFn = /function showPane\(view\)\s*\{([\s\S]*?)\n    \}/.exec(src);
    assert.ok(paneFn, v.tag + ': 无法定位 showPane 函数体');
    const pane = paneFn[1];
    assert.ok(!/_mcpMarket\.search/.test(pane),
      v.tag + ': showPane 仍在用顶栏搜索框驱动市场查询，跨模块耦合回来了');
    const valUses = pane.split('\n').filter(l => /\$skillsSearchInput\.val\(\)/.test(l));
    valUses.forEach(l => assert.match(l, /\$skillsSearchClear\.toggle\(/,
      v.tag + ': showPane 里读取顶栏搜索框的值只能用于决定 × 按钮显隐，' +
      '不得作为市场查询词（switchView 里 showPane 先于 val(\'\') 执行，' +
      '会把上一个视图的搜索词静默带成 MCP 过滤条件）。实际行: ' + l.trim()));
    assert.ok(!/var\s+\w+\s*=\s*\(\$skillsSearchInput\.val\(\)/.test(pane),
      v.tag + ': 仍把顶栏搜索框的值取进局部变量待用作查询词');
    assert.ok(/setHost\('#mcpMarketRoot'\)/.test(pane),
      v.tag + ': 连接器页仍须把市场宿主指向 #mcpMarketRoot');

    // (c) 必须 toggle 整个 .skills-search-input-wrap：放大镜图标是 wrap 内的
    //     position:absolute 子元素，wrap 自身还是 flex:1 1 auto / min-width:180px，
    //     只藏 input 会留下悬空图标 + 180px 空白占位（接口页曾就是这个形态）。
    assert.ok(/\$skillsSearchWrap\s*=\s*\$skillsSearchInput\.closest\('\.skills-search-input-wrap'\)/.test(src),
      v.tag + ': 缺 $skillsSearchWrap（应从 input 向上取 .skills-search-input-wrap）');
    assert.match(pane, /\$skillsSearchWrap\.toggle\(isSkills\)/,
      v.tag + ': 技能视图的搜索框显隐仍须整体 toggle wrap（含放大镜图标）');
    assert.ok(!/\$skillsSearchInput\.toggle\(/.test(pane),
      v.tag + ': 只 toggle input 会留下悬空放大镜图标与 180px 空白占位');

    /* (d) 2026-11 排版重构后的新契约：连接器广场的搜索【就是】顶栏这一个框
     * （市场壳内 #mcpMarketSearch 已删除，双框状态不同步的旧缺陷被结构性消灭）。
     * 因此锁三点：
     *   1. 市场模块不得再渲染第二搜索框（id/类名都不得复活）；
     *   2. 顶栏搜索事件必须有连接器广场分支（否则广场搜不了）；
     *   3. 查询词不得跨视图携带：switchView 与 switchConnView 都必须清值。 */
    const mkt = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.ok(!/id="mcpMarketSearch"/.test(mkt),
      v.tag + ': 市场壳内第二搜索框复活（同屏双框、状态互不同步的旧缺陷回来了）');
    assert.ok(!/mcp-market-search/.test(mkt),
      v.tag + ': 壳内搜索框类名复活');
    assert.match(src, /_currentView === VIEW_CONNECTORS[\s\S]{0,200}_mcpMarket\.search/,
      v.tag + ': 顶栏搜索事件缺连接器广场分支（广场唯一搜索入口失效）');
    const connFn = /function switchConnView\(view\)\s*\{([\s\S]*?)\n    \}/.exec(src);
    assert.ok(connFn, v.tag + ': 无法定位 switchConnView 函数体');
    assert.match(connFn[1], /\$skillsSearchInput\.val\(''\)/,
      v.tag + ': 连接器二级视图切换不清搜索值（幽灵过滤会跨「已安装/广场」携带）');
  });
});

/* ===== ⑯ render() 必须恢复搜索框焦点（P2「打字无反应」）=====
 *
 * shell() 把 #mcpMarketSearch 一起画出来，而 render() 是整块 innerHTML 替换。
 * 用户输入触发 350ms 防抖 → load() → render() → 输入框被销毁重建 → 焦点掉到 body，
 * 用户接着打字毫无反应，必须重新点进框；光标位置也丢。
 * 这里用 vm 跑真实源码：先渲染拿到输入框、置为 activeElement，再触发第二次 render，
 * 断言焦点与 caret 落到了**新的**那个节点上。
 */
test('⑯ 搜索框是持久顶栏节点：render 不得重建/抢占它（焦点丢失缺陷的结构性修复）', async () => {
  function mkEl(id) {
    return {
      id, _ls: {}, _html: '', value: '', style: {}, attrs: {}, textContent: '',
      focusCalls: 0, caretSet: null, selectionStart: 0, disabled: false,
      focus() { this.focusCalls++; },
      setSelectionRange(a) { this.caretSet = a; },
      addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
      setAttribute(k, val) { this.attrs[k] = val; }, getAttribute(k) { return this.attrs[k]; },
      classList: { toggle() {} }, querySelectorAll() { return []; },
      querySelector() { return null; }, closest() { return null; },
      set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
    };
  }
  const ok = data => ({ ok: true, status: 200, json: async () => ({ code: 200, data }) });

  for (const base of [UI]) {
    const tag = 'desktop';
    const els = {};
    const root = mkEl('mcpMarketRoot');
    Object.defineProperty(root, 'innerHTML', {
      get() { return this._html; },
      set(v) {
        this._html = v;
        const re = /id="([^"]+)"/g; let m;
        while ((m = re.exec(v))) els[m[1]] = mkEl(m[1]);   // 每次 render 都换新节点
      },
    });
    els['mcpMarketRoot'] = root;
    els['mcpMarketDetail'] = mkEl('mcpMarketDetail');

    const sandbox = {
      console, setTimeout, clearTimeout, URLSearchParams,
      document: {
        activeElement: null,
        getElementById: id => els[id] || null,
        querySelector: sel => (sel === '#mcpMarketRoot' ? root : null),
        addEventListener() {},
      },
      window: { addEventListener() {}, showToast() {}, GourdI18n: null },
      fetch: url => {
        if (/market\/categories/.test(url)) return Promise.resolve(ok([
          { key: '', nameZh: '全部', name: 'All' },
          { key: 'search', nameZh: '搜索', name: 'Search' },
        ]));
        if (/market\/servers/.test(url)) {
          return Promise.resolve(ok({ total_count: 1, mcp_server_list: [{ id: '@a/b', name: 'B' }] }));
        }
        return Promise.resolve(ok({}));
      },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(read(path.join(base, 'js', 'app-mcp-market.js')), sandbox, { filename: 'app-mcp-market.js' });
    const market = sandbox.window._mcpMarket;
    market.setHost('#mcpMarketRoot');

    /* 头部筛选宿主是 skills.html 静态持久节点：首次 render 前就位（与真实 DOM 一致）。 */
    const headBar = mkEl('mcpMarketCatBar');
    els['mcpMarketCatBar'] = headBar;
    await market.load();   // 对外 load 会先拉 categories（refresh 只重查列表）
    /* 壳内不得再有任何输入框：搜索唯一真源在持久顶栏（#skillsSearchInput），
     * render() 整块 innerHTML 替换只发生在 #mcpMarketRoot 目录区，
     * 顶栏输入框根本不在替换范围内——焦点/光标丢失缺陷被结构性消灭。 */
    assert.ok(!els['mcpMarketSearch'],
      tag + ': 市场壳内又渲染出搜索框（render 重建 → 焦点掉 body 的旧缺陷回来了）');
    assert.ok(!/mcpMarketSearch/.test(root.innerHTML),
      tag + ': root.innerHTML 含搜索框节点');
    /* 头部宿主不得被 render 冲掉：chips 由 shell 回填 innerHTML，
     * 宿主自身与其监听器必须常驻（bindHeadOnce 记忆化）。 */
    await market.refresh();
    assert.equal((headBar._ls.click || []).length, 1,
      tag + ': 头部 chips 宿主委托监听器累积（bindHeadOnce 记忆化失效）');
    assert.match(headBar.innerHTML, /skills-category-chip/,
      tag + ': 分类 chips 未回填到头部持久宿主（且必须与技能分类栏同类名）');
  }
});

/* ===== ⑰~㉑ 2026-11 codereview 修复轮的回归护栏 =====
 *
 * 上一轮交付时我只做了「数量断言」（示例区恰好 2 条），结果 P0 级虚假内容
 * （把「需要 Python 3.10」「uv >= 0.1.30」「本项目采用 MIT 许可证开源」
 * 当成「试试这样用」示例）在 16 条契约测试全绿的情况下活了下来。
 * 教训：数量断言对语义失真恒真。以下护栏一律断言**内容与结构**，
 * 并且都跑真实模块源码（vm），不是读文本匹配。
 */

/** 最小 DOM stub + 可控 fetch，供 ⑰~㉑ 复用。detailOf/fetchImpl 由用例注入。 */
function mkMarketSandbox(opts) {
  const base = opts.base;
  const els = {};
  function mkEl(id) {
    return {
      id, _ls: {}, _html: '', value: '', style: {}, attrs: {}, textContent: '',
      addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      classList: { toggle() {} },
      /* collectEnv 会对 [data-env] 结果 .forEach，必须返回数组而不是 null */
      querySelectorAll() { return []; },
      querySelector() { return null; },
      closest() { return null; },
      set innerHTML(v) { this._html = v; },
      get innerHTML() { return this._html; },
    };
  }
  const root = mkEl('mcpMarketRoot');
  els['mcpMarketRoot'] = root;
  els['mcpMarketDetail'] = mkEl('mcpMarketDetail');
  const toasts = [];
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams,
    document: {
      activeElement: null,
      getElementById: id => els[id] || null,
      querySelector: sel => (sel === '#mcpMarketRoot' ? root : null),
      addEventListener() {},
    },
    window: { addEventListener() {}, showToast: (m, t) => toasts.push({ m, t }), GourdI18n: null },
  };
  sandbox.fetch = opts.fetch;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(path.join(base, 'js', 'app-mcp-market.js')), sandbox, { filename: 'app-mcp-market.js' });
  return { sandbox, root, modal: els['mcpMarketDetail'], els, toasts, market: sandbox.window._mcpMarket };
}

/** 上游真实形态的 readme：开头几行列表项就是环境要求与许可证（P0 的触发语料） */
const REALISTIC_README = [
  '# 飞书 MCP Server',
  '',
  '## Requirements',
  '',
  '- 需要 Python 3.10 或更高版本才能运行本服务',
  '- uv >= 0.1.30',
  '- 本项目采用 MIT 许可证开源',
  '- 安装完成后请重启客户端以生效',
  '',
  '## 安装步骤',
  '',
  '1. 安装 uv 包管理器',
  '2. 克隆仓库到本地',
  '3. 执行 uvx feishu-mcp 启动',
  '',
  '详见 [官方文档](https://example.com/doc)。',
].join('\n');

test('⑰ 详情弹窗不得出现「试试这样用」示例区（P0 虚假内容防复活）', async () => {
  for (const v of VARIANTS) {
    const src = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    // (a) 提炼函数与容器类名必须彻底不存在：留一半就是「看着砍了、实际还能跑」
    assert.ok(!/pickPrompts/.test(src), v.tag + ': pickPrompts 已按用户拍板删除，不得复活');
    assert.ok(!/mcp-market-prompt/.test(src), v.tag + ': 示例区 DOM 类名不得复活');
    // (b) 真实语料渲染：即使 readme 开头全是环境要求，也不得被摆进任何「示例」容器
    const h = mkMarketSandbox({
      base: v.base,
      fetch: async () => ({
        ok: true, status: 200,
        json: async () => ({ code: 200, data: { name: '飞书', description: 'd', env_schema: { properties: {}, required: [] }, readme: REALISTIC_README } }),
      }),
    });
    await h.market.showDetail('p0-case');
    const html = h.modal.innerHTML;
    assert.ok(!/mcp-market-prompts|试试这样用/.test(html), v.tag + ': 渲染结果仍含示例区');
    /* (c) 关键的反向断言：readme 里的环境要求**必须仍然出现**（在 readme 区正常显示），
     * 只是不能出现在「示例」语义容器里。若有人为了过 (b) 把 readme 整个砍掉，
     * 这条会失败——防止用「删内容」来蒙混过关。 */
    assert.ok(html.includes('需要 Python 3.10'), v.tag + ': readme 正文丢失（不是砍示例区，是砍了 readme）');
    assert.ok(/mcp-market-readme/.test(html), v.tag + ': readme 容器缺失');
    const css = read(path.join(v.base, 'css', 'mcp-market.css'));
    assert.ok(!/mcp-market-prompts?[^-]/.test(css), v.tag + ': CSS 仍留示例区死规则');
  }
});

test('⑱ showDetail 必须有代际守卫：慢的旧响应不得覆盖用户正在看的新详情', async () => {
  for (const v of VARIANTS) {
    const src = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.match(src, /detailSeq/, v.tag + ': 缺 detailSeq 代际号（与 loadSeq 同口径）');
    // 守卫必须在 await 之后生效，且要同时挡住「过期的成功」与「过期的失败」
    assert.ok((src.match(/seq !== state\.detailSeq/g) || []).length >= 2,
      v.tag + ': 过期响应丢弃点不足 2 处（成功分支 + 失败分支都要挡）');

    const delays = { slow: 60, fast: 1 };
    const h = mkMarketSandbox({
      base: v.base,
      fetch: async (url) => {
        const id = /id=([^&]+)/.exec(String(url))[1];
        await new Promise(r => setTimeout(r, id === 'SLOW' ? delays.slow : delays.fast));
        return {
          ok: true, status: 200,
          json: async () => ({ code: 200, data: { name: 'NAME-' + id, description: 'd', env_schema: { properties: {}, required: [] }, readme: '' } }),
        };
      },
    });
    // 用户先点 SLOW，再点 FAST：最终必须停在 FAST
    const p1 = h.market.showDetail('SLOW');
    const p2 = h.market.showDetail('FAST');
    await Promise.all([p1, p2]);
    await new Promise(r => setTimeout(r, delays.slow + 30));
    const html = h.modal.innerHTML;
    assert.ok(html.includes('NAME-FAST'), v.tag + ': 弹窗最终显示的不是用户最后点的服务（竞态未修）');
    assert.ok(!html.includes('NAME-SLOW'), v.tag + ': 慢的旧响应把弹窗改回了上一个服务');
    assert.equal(h.modal.getAttribute('data-current'), 'FAST',
      v.tag + ': data-current 停留在旧 id，点「连接」会装错服务');

    // 过期的**失败**同样不得覆盖用户正在看的成功详情
    const h2 = mkMarketSandbox({
      base: v.base,
      fetch: async (url) => {
        const id = /id=([^&]+)/.exec(String(url))[1];
        if (id === 'FAILSLOW') {
          await new Promise(r => setTimeout(r, 60));
          return { ok: false, status: 500, json: async () => ({ code: 500, description: '上游超时' }) };
        }
        return {
          ok: true, status: 200,
          json: async () => ({ code: 200, data: { name: 'OKFAST', description: 'd', env_schema: { properties: {}, required: [] }, readme: '' } }),
        };
      },
    });
    const q1 = h2.market.showDetail('FAILSLOW');
    const q2 = h2.market.showDetail('OKID');
    await Promise.all([q1, q2]);
    await new Promise(r => setTimeout(r, 90));
    assert.ok(h2.modal.innerHTML.includes('OKFAST'), v.tag + ': 过期的失败响应盖掉了用户正在看的详情');
    assert.ok(!h2.modal.innerHTML.includes('上游超时'), v.tag + ': 过期失败仍写入弹窗');
  }
});

test('⑲ env 表单可显示判据必须由内核给出，前端不得复刻 http 别名表', async () => {
  for (const v of VARIANTS) {
    const src = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    // (a) 前端只读后端注入的标志
    assert.match(src, /env_supported/, v.tag + ': 前端未读 env_supported 标志');
    // (b) 前端绝不能自己判 http 类型：复刻别名表必然漏（历史上就漏过 remote/ssehttp）
    assert.ok(!/streamable_stateless|ssehttp|streamablehttp/.test(src),
      v.tag + ': 前端复刻了 http 别名表，判据不再与内核同源');
  }
  // (c) 后端两个真源都必须存在且调用同一个 http 判定
  const rs = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mcp_market_api.rs'));
  assert.match(rs, /pub fn env_supported/, 'Rust 缺 env_supported');
  assert.match(rs, /env_supported/, 'detail 接口未注入 env_supported');
  assert.match(rs, /crate::mcp::is_http_type/, 'env_supported 必须复用 mcp::is_http_type 这一唯一真源');
  // （Java 内核 McpMarketConfigNormalizer / ModelscopeMcpMarket 两条断言随 gourdai-java 删除移除；Rust 为唯一内核。）
  /* (d) 行为验证：http 型服务（后端标 env_supported=false）即便 env_schema 有字段，
   * 也不得渲染表单 —— 否则用户填的值会被 normalize 的 http 分支静默丢弃，
   * 却仍提示「安装成功」（P1-2 的事故链）。 */
  for (const v of VARIANTS) {
    const h = mkMarketSandbox({
      base: v.base,
      fetch: async () => ({
        ok: true, status: 200,
        json: async () => ({
          code: 200,
          data: {
            name: 'SSE服务', description: 'd', env_supported: false,
            env_schema: { properties: { API_TOKEN: { description: 'token' } }, required: [] }, readme: '',
            server_config: [{ mcpServers: { s: { type: 'sse', url: 'https://x/sse' } } }],
          },
        }),
      }),
    });
    await h.market.showDetail('http-case');
    const html = h.modal.innerHTML;
    assert.ok(!/mcp-market-env"/.test(html), v.tag + ': http 型服务仍渲染 env 表单，密钥会被静默丢弃');
    assert.ok(!/data-env=/.test(html), v.tag + ': http 型服务仍有 env 输入框');
    assert.ok(!/save_connect|保存并连接/.test(html), v.tag + ': 无表单时页脚应为「连接」而非「保存并连接」');
    assert.ok(/data-confirm/.test(html), v.tag + ': 连接按钮缺失');
  }
  /* (e) stdio 服务不受影响：必须照常渲染三段式表单（变量名 + 红星 + 描述 + 输入框）。
   * 缺 env_supported 字段时也要按 true 处理，兼容未升级的老内核。 */
  for (const v of VARIANTS) {
    const h = mkMarketSandbox({
      base: v.base,
      fetch: async () => ({
        ok: true, status: 200,
        json: async () => ({
          code: 200,
          data: {
            name: 'Stdio服务', description: 'd',
            env_schema: { properties: { APP_ID: { description: '应用 ID' } }, required: ['APP_ID'] }, readme: '',
          },
        }),
      }),
    });
    await h.market.showDetail('stdio-case');
    const html = h.modal.innerHTML;
    assert.ok(/mcp-market-env"/.test(html), v.tag + ': stdio 服务的 env 表单被误杀');
    assert.ok(/data-env="APP_ID"/.test(html), v.tag + ': env 输入框缺失');
    assert.ok(/mcp-market-field-req/.test(html), v.tag + ': 必填红星缺失');
    assert.ok(html.includes('应用 ID'), v.tag + ': 字段描述行缺失');
    assert.ok(/保存并连接/.test(html), v.tag + ': 有表单时页脚应为「保存并连接」');
  }
});

test('⑳ 详情失败必须是同骨架错误卡（可关闭可重试），不得是裸文字浮层', async () => {
  for (const v of VARIANTS) {
    const h = mkMarketSandbox({
      base: v.base,
      fetch: async () => ({ ok: false, status: 503, json: async () => ({ code: 503, description: '上游超时' }) }),
    });
    await h.market.showDetail('err-case');
    const html = h.modal.innerHTML;
    assert.ok(/mcp-market-modal-close/.test(html), v.tag + ': 错误态无关闭按钮');
    assert.ok(/data-close/.test(html), v.tag + ': 错误态关闭按钮无 data-close，点不动');
    assert.ok(/data-retry/.test(html), v.tag + ': 错误态无重试入口');
    assert.ok(/重试|Retry/.test(html), v.tag + ': 重试按钮无文案');
    assert.ok(html.includes('上游超时'), v.tag + ': 真实错误原因丢失');
    assert.ok(/mcp-market-err-/.test(html), v.tag + ': 错误态无专属样式类，会是光秃秃一块文字');
    assert.ok(/mcp-market-modal-box/.test(html), v.tag + ': 错误态未复用正常态骨架');
    // 错误文案必须走 i18n，不能是硬编码中文串（GourdI18n 为 null 时才回落中文兜底）
    const css = read(path.join(v.base, 'css', 'mcp-market.css'));
    ['mcp-market-err-body', 'mcp-market-err-icon', 'mcp-market-err-text'].forEach(c =>
      assert.ok(css.includes(c), v.tag + ': CSS 缺 ' + c + '，错误态没有排版'));
    assert.ok(css.includes('mcp-market-modal-loading'), v.tag + ': CSS 缺加载态样式');
  }
});

test('㉑ 卡片安装入口必须与技能卡同形态（+ 号图标按钮），且不得有重复语义的文字按钮', async () => {
  const skillsPlus = /PLUS_SVG = '([^']*(?:'[^']*'[^']*)*)'/;
  const sk = read(path.join(UI, 'js', 'app-skills.js'));
  const skM = /var PLUS_SVG = '([\s\S]*?)';/.exec(sk);
  assert.ok(skM, 'app-skills.js 的 PLUS_SVG 常量找不到，测试前提失效');
  for (const v of VARIANTS) {
    const src = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    /* 行尾必须容忍 CRLF：本仓库 .gitattributes 下这些文件实际是 CRLF，
     * 写死 `;\n` 会让「常量存在」被误判成「常量缺失」（自伤过一次）。 */
    const mkM = /var PLUS_SVG = ([\s\S]*?);\r?\n/.exec(src);
    assert.ok(mkM, v.tag + ': 缺 PLUS_SVG 常量');
    // (a) 图标与技能卡逐字节一致（同 viewBox / 同 stroke-width / 同两条线），
    //     保证同页两种卡片的安装入口视觉同源
    /* 归一化必须同时处理两种写法：技能卡是单行字面量（捕获组不含外层引号），
     * 本模块是多行 ' + ' 拼接（捕获组仍带外层引号）。只剥连接符会让两边永远
     * 差一对引号、误报「形态割裂」——比对的是 SVG 标记本身，不是书写风格。 */
    const norm = s => s.replace(/'\s*\+\s*'/g, '').replace(/^\s*'|'\s*$/g, '')
      .replace(/\s+/g, ' ').trim();
    assert.equal(norm(mkM[1]), norm(skM[1]),
      v.tag + ': + 号 SVG 与技能卡不一致，同页两种卡片形态又开始割裂');
    // (b) 必须走 data-act="install" 委托，且是 mcp-market-card-add 类
    assert.match(src, /mcp-market-card-add/, v.tag + ': 卡片缺 + 号按钮类名');
    assert.ok(!/mcp-market-detail-btn/.test(src), v.tag + ': 「详情」文字按钮已废弃，不得复活（与整卡点击语义重复）');
    assert.ok(!/mcp-market-card-actions/.test(src), v.tag + ': 旧的文字按钮组容器已废弃');
    const css = read(path.join(v.base, 'css', 'mcp-market.css'));
    assert.ok(css.includes('.mcp-market-card-add'), v.tag + ': CSS 缺 + 号按钮样式');
    assert.ok(/\.mcp-market-card-add:hover\s*\{[^}]*--accent/.test(css),
      v.tag + ': + 号按钮 hover 未翻 accent 实底，与技能卡交互不一致');
    // (c) 卡片必须有相对定位，否则右上角绝对定位的 + 号会跑到页面角落
    assert.ok(/\.mcp-market-card\s*\{[^}]*position:\s*relative/.test(css),
      v.tag + ': .mcp-market-card 缺 position:relative，+ 号按钮定位基座丢失');
    // (d) 弹窗页脚主按钮的基础样式必须仍在（旧的共享规则被拆过，漏了会退回浏览器默认灰底）
    assert.ok(/\.mcp-market-install-btn\s*\{[^}]*--accent/.test(css),
      v.tag + ': 弹窗主按钮缺 accent 底色');
    assert.ok(/\.mcp-market-cancel-btn/.test(css), v.tag + ': 取消按钮样式缺失');
    /* (e) 弹窗「连接」主操作唯一在 foot（2026-11 用户报障「连接按钮重复了」）：
     * hero 曾同时渲染 .mcp-market-connect-btn（data-confirm）与 foot 的
     * .mcp-market-install-btn（data-confirm），同屏两个同语义主按钮，且 hero
     * 按钮不感知表单文案（有必填 env 时仍写「连接」）。行为级断言：真实渲染
     * 后 data-confirm 恰好 1 个、且在 foot 里；hero 按钮类名不得复活（JS/CSS）。 */
    assert.ok(!/mcp-market-connect-btn/.test(src),
      v.tag + ': hero「连接」按钮复活（与 foot 主按钮语义重复）');
    /* CSS 判据锁「规则」而非「字符串」：说明注释里会复述类名，整文件子串检测
     * 会被注释骗出假红（与 ⑮ 剥注释同口径）。 */
    assert.ok(!/\.mcp-market-connect-btn\s*[{,:]/.test(css),
      v.tag + ': CSS 残留 hero 连接按钮死规则');
    const hBtn = mkMarketSandbox({
      base: v.base,
      fetch: async () => ({
        ok: true, status: 200,
        json: async () => ({
          code: 200,
          data: {
            name: '按钮唯一性', description: 'd', readme: '',
            env_schema: { properties: { KEY: { description: 'k' } }, required: ['KEY'] },
          },
        }),
      }),
    });
    await hBtn.market.showDetail('btn-case');
    const btnHtml = hBtn.modal.innerHTML;
    assert.equal((btnHtml.match(/data-confirm/g) || []).length, 1,
      v.tag + ': 弹窗 data-confirm 主操作不是恰好 1 个（连接按钮重复/缺失）');
    const footIdx = btnHtml.indexOf('mcp-market-modal-foot');
    assert.ok(footIdx >= 0 && btnHtml.indexOf('data-confirm') > footIdx,
      v.tag + ': 唯一主操作必须在 foot（取消旁），不得回 hero');
  }
});

/* ===== ㉖ 2026-11 codereview 轮回归护栏（行为级，非字符串级） =====
 *
 * 本轮深审抓出的真实缺陷：安装无在途防重（连点 → 「已安装」紧跟「安装失败：重名」）。
 * 字符串断言测不出这类状态机缺陷，这里用 vm 沙箱跑真实模块源码钉行为。
 *
 * （原 ㉕「源切换必须重置分类/滚动并立即同步 tab 态」已随目录源 tabs 退役而删除：
 *   连接器广场只剩魔搭一个目录源，源切换这条路径不复存在，loadMarketWithHead
 *   增强沙箱也只服务于它，一并删除。）
 * （原 ㉗ 中「分类表按源」部分已删除，见下方 ㉗ 保留的徽标/authType 断言。） */

test('㉖ 安装在途防重：连点同一 id 只发一次安装请求（行为级回归护栏）', async () => {
  for (const base of [UI]) {
    const tag = 'desktop';
    const ctx = loadMarketModule(tag, path.join(base, 'js', 'app-mcp-market.js'));
    await ctx.market.refresh();
    const fakeBtn = { getAttribute: (k) => (k === 'data-act' ? 'install' : '@a/b'), closest: function (s) { return s === '[data-act]' ? this : null; } };
    // 连点 3 次（install 是异步链，第一发未返回时后两发必须被在途锁挡掉）
    (ctx.root._ls.click || []).forEach(f => f({ target: fakeBtn }));
    (ctx.root._ls.click || []).forEach(f => f({ target: fakeBtn }));
    (ctx.root._ls.click || []).forEach(f => f({ target: fakeBtn }));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(ctx.installed.length, 1,
      tag + ': 连点 3 次发出 ' + ctx.installed.length + ' 次安装请求（第二发起撞后端重名 400，' +
      '用户看到「已安装」紧跟「安装失败」）');
    // 在途结束后再点一次应可正常发起（锁必须释放，不能永久卡死）
    (ctx.root._ls.click || []).forEach(f => f({ target: fakeBtn }));
    await new Promise(r => setTimeout(r, 50));
    assert.equal(ctx.installed.length, 2, tag + ': 在途锁未释放，后续安装被永久卡死');
  }
});

test('㉘ 语言包值契约：connect_title 无占位符、zh-TW 授权块无英文残留、双壳字节一致', () => {
  [path.join(UI, 'locales')].forEach(dir => {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    const zhCN = JSON.parse(read(path.join(dir, 'zh-CN.json'))).settings.mcp;
    const zhTW = JSON.parse(read(path.join(dir, 'zh-TW.json'))).settings.mcp;
    const en = JSON.parse(read(path.join(dir, 'en.json'))).settings.mcp;
    files.forEach(f => {
      const mkt = JSON.parse(read(path.join(dir, f))).settings.mcp.market;
      /* m('connect_title','连接') 调用处不传 params：值里出现 {msg} 会直接漏到界面
       * （zh-TW 曾漂移为「連接 {msg}」）。 */
      assert.ok(!String(mkt.connect_title || '').includes('{msg}'),
        dir + '/' + f + ': connect_title 含 {msg} 占位符（调用处不传 params）');
    });
    /* zh-TW.json:526-555 的授权块历史上整段是英文占位。判据：zh-CN 值是中文
     * （含汉字）而 zh-TW 与 en 逐字相同 → 英文残留。含 Access Token / https 等
     * 专有词的键按「汉字存在」判据放行（其余部分应已译）。 */
    const cjk = /[\u3400-\u9fff]/;
    const leftovers = [];
    Object.keys(zhCN).forEach(k => {
      if (typeof zhCN[k] !== 'string') return;          // market 子对象由 ⑥ 单独校验
      if (!cjk.test(zhCN[k])) return;                   // 简体本身是术语，跳过
      if (String(zhTW[k]) === String(en[k]) && !cjk.test(String(zhTW[k]))) {
        leftovers.push(k + ' = ' + zhTW[k]);
      }
    });
    assert.deepStrictEqual(leftovers, [], dir + '/zh-TW.json: settings.mcp 授权块仍有英文残留');
    /* 「双壳语言包字节一致」契约随 gourdai-java 删除而移除（单源无另一壳可比）。 */
  });
});

/* ===== ㉙ 空目录空态（P1 观感回归） =====
 *
 * 原 ㉙「admin 软失败(registry_error) 时空态必须可重试」已随自建官方源下线而删除：
 * registry_error 是官方远程目录专用的软失败信号（HTTP 200 + 空列表 + 失败原因），
 * 连接器广场只剩魔搭一个源后不存在这条路径，前端消费代码与可重试空态一并退役。
 * 保留「空目录 = 未找到」这一侧的行为断言，并反向钉死软失败专用空态不得复活。
 *
 * 用 vm 沙箱加载真实模块 + 最小 DOM，断言空目录渲染「未找到 MCP 服务」。
 */
function loadMarketModuleEmpty(file, serversPayload) {
  const byId = {};
  const mk = (id) => (byId[id] = byId[id] || Object.assign(makeEl(id), {
    textContent: '', className: '',
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
  }));
  mk('mcpMarketRoot'); mk('mcpMarketGrid'); mk('mcpMarketCatBar');
  mk('mcpMarketTotal'); mk('mcpMarketSentinel');
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams,
    document: {
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) => (sel === '#mcpMarketRoot' ? byId.mcpMarketRoot : null),
      addEventListener() {},
    },
    window: { addEventListener() {}, showToast() {}, GourdI18n: null },
    fetch: async (url) => {
      if (/market\/categories/.test(url)) return { ok: true, status: 200, json: async () => ({ code: 200, data: [] }) };
      return { ok: true, status: 200, json: async () => serversPayload };
    },
    Element: function () {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(file), sandbox, { filename: file });
  const market = sandbox.window._mcpMarket;
  market.setHost('#mcpMarketRoot');
  return { market, grid: byId.mcpMarketGrid };
}

test('㉙ 空目录空态显示「未找到」，官方源专用的可重试软失败空态不得复活', async () => {
  for (const v of VARIANTS) {
    const file = path.join(v.base, 'js', 'app-mcp-market.js');
    const ctx = loadMarketModuleEmpty(file, {
      code: 200,
      data: { total_count: 0, mcp_server_list: [] },
    });
    await ctx.market.refresh();
    const html = ctx.grid.innerHTML;
    assert.ok(!html.includes('retry-catalog'),
      v.tag + ': registry_error 软失败空态已随官方源下线，不得复活: ' + html);
    assert.ok(!/mcp-market-empty-err/.test(html),
      v.tag + ': 软失败专用空态 class 不得复活: ' + html);
    assert.ok(/未找到连接器/.test(html), v.tag + ': 空目录应显示「未找到连接器」: ' + html);
  }
});

test('㉗ 授权徽标别名归一 + 详情扁平 authType（静态接线护栏）', () => {
  VARIANTS.forEach(v => {
    const js = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    /* 后端 AuthKind::parse（auth.rs）仍接受 token/oauth 两族的别名拼写
     * （static/apikey/api_key、oauth2/browser/login），卡片与详情徽标必须同口径
     * 归一，否则「后端要授权、卡片无徽标」。 */
    assert.match(js, /function canonicalAuthKind\(/, v.tag + ': 缺授权形态别名归一');
    assert.match(js, /canonicalAuthKind\(it\.auth_kind\)/, v.tag + ': 卡片徽标未走归一');
    assert.match(js, /canonicalAuthKind\(detailAuthKind\(d\)\)/, v.tag + ': 详情徽标未走归一');
    /* 反向断言：qrcode/scan 一族后端已归入 AuthKind::None（不再授权），前端
     * 若仍把它归一成 'qrcode_poll' 并画「扫码授权」徽标，就是空头承诺——
     * 用户点连接后 needsAuth:false、一个弹窗都不弹，连接器 401 且无从下手。
     * 这是 2026-11 官方源下线轮的收尾项，护栏防复活。 */
    assert.ok(!/return 'qrcode_poll'/.test(js),
      v.tag + ': canonicalAuthKind 不得再归一出 qrcode_poll（后端已归 None，徽标是空头承诺）');
    assert.ok(!/scan_badge/.test(js),
      v.tag + ': scan_badge 键已随扫码徽标删除，不得复活');
    assert.ok(!/mcp-market-(?:badge-)?scan/.test(js),
      v.tag + ': 扫码徽标 class 已删，不得复活');
    /* 后端 normalize 兼容扁平 authType，详情只读嵌套会「卡片有徽标、详情无」。 */
    assert.match(js, /cfg\.authType/, v.tag + ': detailAuthKind 未兼容扁平 authType');
    /* 连接器二级导航数量徽标已退役（用户拍板「连接器不要显示数量」）：
     * market 不得再直写 #mcpMarketTotal（否则宿主不接管时数字复活）。 */
    assert.ok(!/getElementById\('mcpMarketTotal'\)/.test(js),
      v.tag + ': 连接器数量徽标已退役，不得再直写 #mcpMarketTotal');
    /* 分类请求必须带 source（三个源的分类表完全不同：魔搭 kebab key /
     * 腾讯数字 id / Smithery 无分类）。SolonCode 集成轮由「不得带」反转为「必须带」。 */
    assert.match(js, /API\.categories[^\n]*source=/,
      v.tag + ': 分类请求必须携带 source 参数（三源分类表分流）');
  });
});

/* ===== ㉚ 2026-11 安装链路修复轮回归护栏（行为级，vm 跑真实源码） =====
 *
 * 修1：install 假成功 —— mcp_server_add 返回 code 200 但 connected:false +
 *      connectError 时，旧前端只判 code、照样弹绿色「已安装」。后端现透传
 *      connectErrors，前端必须弹 warning、绝不弹 success。
 * 修4：广场卡片「已安装」态 —— 匹配口径 = 后端落盘的 marketId（不是名字，
 *      落盘名多为 fetch/time 等通用名且重名会加 -2 后缀）。已安装卡的 + 号
 *      按钮必须换成对勾 disabled 态；名单拉取失败必须静默降级（全部按未安装
 *      渲染），不得让广场加载失败。
 */

/** 可控 fetch 的沙箱：installedList 为 null 时 /mcp/servers 返回 500（降级路径）。 */
function mkInstallSandbox(base, opts) {
  const els = {};
  function mkEl(id) {
    return {
      id, _ls: {}, _html: '', value: '', style: {}, attrs: {}, textContent: '',
      addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
      setAttribute(k, v) { this.attrs[k] = v; },
      getAttribute(k) { return this.attrs[k]; },
      classList: { toggle() {} },
      querySelectorAll() { return []; },
      querySelector() { return null; },
      closest() { return null; },
      set innerHTML(v) { this._html = v; },
      get innerHTML() { return this._html; },
    };
  }
  const root = mkEl('mcpMarketRoot');
  els['mcpMarketRoot'] = root;
  els['mcpMarketDetail'] = mkEl('mcpMarketDetail');
  const grid = mkEl('mcpMarketGrid');
  els['mcpMarketGrid'] = grid;
  const toasts = [];
  const ok = data => ({ ok: true, status: 200, json: async () => ({ code: 200, data }) });
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams,
    document: {
      getElementById: id => els[id] || null,
      querySelector: sel => (sel === '#mcpMarketRoot' ? root : null),
      addEventListener() {},
    },
    window: { addEventListener() {}, showToast: (m, t) => toasts.push({ m, t }), GourdI18n: null },
    fetch: async (url, init) => {
      url = String(url);
      if (/market\/install/.test(url)) {
        /* ㉟ 用：installGate 挂起安装响应，制造「POST 在途时卡片区重绘」窗口。 */
        if (opts.installGate) await opts.installGate;
        return ok(opts.installData);
      }
      if (/market\/detail/.test(url)) return ok({
        name: 'Fetch', description: 'd', readme: '',
        env_schema: { properties: {}, required: [] },
        server_config: [{ mcpServers: { fetch: { command: 'uvx' } } }],
      });
      if (/market\/categories/.test(url)) return ok([{ key: '', nameZh: '全部', name: 'All' }]);
      if (/market\/servers/.test(url)) return ok({ total_count: 1, mcp_server_list: [{ id: '@a/b', name: 'B' }] });
      /* 已落盘名单端点 /web/settings/mcp/servers（注意不带 market 段）。 */
      if (/\/mcp\/servers/.test(url)) {
        if (opts.installedList === null) return { ok: false, status: 500, json: async () => ({ code: 500, description: 'boom' }) };
        return ok(opts.installedList || []);
      }
      return ok({});
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(path.join(base, 'js', 'app-mcp-market.js')), sandbox, { filename: 'app-mcp-market.js' });
  const market = sandbox.window._mcpMarket;
  market.setHost('#mcpMarketRoot');
  return { market, root, grid, modal: els['mcpMarketDetail'], toasts };
}

test('㉚ 修1：connectErrors 非空时必须弹 warning「已保存但连接失败」，绝不弹绿色成功', async () => {
  for (const v of VARIANTS) {
    // (a) 半成功：installed 已落盘 + connectErrors 非空 → 只有 warning，无 success。
    const h = mkInstallSandbox(v.base, {
      installData: {
        installed: ['fetch'],
        connectErrors: [{ name: 'fetch', error: 'spawn uvx ENOENT' }],
      },
      installedList: [{ name: 'fetch', marketId: '@a/b' }],
    });
    await h.market.install('@a/b', {});
    await new Promise(r => setTimeout(r, 30));
    assert.equal(h.toasts.length, 1, v.tag + ': 应恰好一条 toast，实际 ' + JSON.stringify(h.toasts));
    assert.equal(h.toasts[0].t, 'warning',
      v.tag + ': connectErrors 非空仍弹 ' + h.toasts[0].t + '（假成功回归：连不上的服务弹绿色已安装）');
    assert.ok(h.toasts[0].m.includes('spawn uvx ENOENT'),
      v.tag + ': warning 文案丢失真实连接失败原因: ' + h.toasts[0].m);
    assert.ok(h.toasts[0].m.includes('fetch'),
      v.tag + ': warning 文案要指名失败的连接器: ' + h.toasts[0].m);
    assert.ok(!h.toasts.some(t => t.t === 'success'), v.tag + ': 半成功态不得出现 success toast');

    // (b) 全连接成功（connectErrors 空数组）→ 保持原有绿色 installed_names。
    const h2 = mkInstallSandbox(v.base, {
      installData: { installed: ['fetch'], connectErrors: [] },
      installedList: [],
    });
    await h2.market.install('@a/b', {});
    await new Promise(r => setTimeout(r, 30));
    assert.ok(h2.toasts.some(t => t.t === 'success' && t.m.includes('fetch')),
      v.tag + ': 全部连接成功必须仍弹绿色已安装: ' + JSON.stringify(h2.toasts));
    assert.ok(!h2.toasts.some(t => t.t === 'warning'), v.tag + ': 全成功不得误报 warning');

    // (c) 旧内核（无 connectErrors 字段）→ 行为与改造前一致（success）。
    const h3 = mkInstallSandbox(v.base, { installData: { installed: ['fetch'] }, installedList: [] });
    await h3.market.install('@a/b', {});
    await new Promise(r => setTimeout(r, 30));
    assert.ok(h3.toasts.some(t => t.t === 'success'), v.tag + ': 缺 connectErrors 字段的老响应必须兼容');
  }
});

test('㉛ 修4：已安装卡片（marketId 命中）+ 按钮为对勾 disabled 态；名单失败静默降级', async () => {
  for (const v of VARIANTS) {
    // (a) marketId 命中：卡片带 installed 类 + 徽标，+ 按钮 disabled 且不再是 install 入口。
    const h = mkInstallSandbox(v.base, {
      installData: { installed: [] },
      installedList: [{ name: 'fetch-2', marketId: '@a/b' }],  // 落盘名带后缀也必须命中
    });
    await h.market.refresh();
    await new Promise(r => setTimeout(r, 30));
    const html = h.grid.innerHTML;
    assert.ok(/mcp-market-card-installed/.test(html),
      v.tag + ': marketId 命中的卡片缺 .mcp-market-card-installed 类（按名字匹配会在加后缀后失效）');
    assert.ok(/mcp-market-installed-badge/.test(html), v.tag + ': 已安装卡片缺徽标');
    const btnM = /<button[^>]*mcp-market-card-add[^>]*>/.exec(html);
    assert.ok(btnM, v.tag + ': 卡片右上角按钮缺失');
    assert.ok(/\bdisabled\b/.test(btnM[0]),
      v.tag + ': 已安装卡片的 + 按钮必须是 disabled 对勾态: ' + btnM[0]);
    assert.ok(!/data-act="install"/.test(btnM[0]),
      v.tag + ': 已安装按钮不得再挂 install 动作');
    assert.ok(/polyline/.test(html), v.tag + ': 已安装按钮应画对勾而不是 + 号');

    // (b) 未命中（marketId 不同 / 无 marketId 的手动条目）：保持可安装的 + 号。
    const h2 = mkInstallSandbox(v.base, {
      installData: { installed: [] },
      installedList: [{ name: 'fetch', marketId: '@other/x' }, { name: 'time' }],
    });
    await h2.market.refresh();
    await new Promise(r => setTimeout(r, 30));
    const html2 = h2.grid.innerHTML;
    assert.ok(!/mcp-market-card-installed/.test(html2),
      v.tag + ': 按名字/无 marketId 匹配出现误判（唯一口径是 marketId === 市场 id）');
    assert.ok(/data-act="install"/.test(html2), v.tag + ': 未安装卡片必须保留 + 号安装入口');

    // (c) 名单端点失败：静默降级，广场照常渲染、全部按未安装、无错误 toast。
    const h3 = mkInstallSandbox(v.base, { installData: { installed: [] }, installedList: null });
    await h3.market.refresh();
    await new Promise(r => setTimeout(r, 30));
    assert.ok(/data-act="install"/.test(h3.grid.innerHTML),
      v.tag + ': 名单拉取失败必须降级为未安装渲染，不得让广场加载失败');
    assert.ok(!/mcp-market-card-installed/.test(h3.grid.innerHTML), v.tag + ': 降级态不得画已安装');
    assert.equal(h3.toasts.length, 0, v.tag + ': 名单失败必须静默，不得弹错误 toast');

    /* (d) 详情弹窗收口（2026-11 用户报障「已安装过的怎么还能点击安装」+ 拍板
     * 「禁用显示已安装」）：旧契约放行重复安装（后端重名加后缀装成 name-2，
     * 用户看到两张一样的卡）。现主按钮必须是 disabled「已安装」，DOM 层
     * 不得再挂 data-confirm；install() 外部直调也要被 isInstalled 兜底挡住。 */
    const h4 = mkInstallSandbox(v.base, {
      installData: { installed: [] },
      installedList: [{ name: 'fetch', marketId: '@a/b' }],
    });
    await h4.market.refresh();
    await new Promise(r => setTimeout(r, 30));
    await h4.market.showDetail('@a/b');
    const modalHtml = h4.modal.innerHTML;
    assert.ok(/mcp-market-installed-badge/.test(modalHtml), v.tag + ': 已安装条目的详情弹窗缺徽标');
    assert.ok(!/data-confirm/.test(modalHtml),
      v.tag + ': 已安装条目的弹窗仍挂 data-confirm（重复安装出 name-2 副本的口子没堵）');
    const footBtn = /<button[^>]*mcp-market-install-btn[^>]*>/.exec(modalHtml);
    assert.ok(footBtn && /\bdisabled\b/.test(footBtn[0]),
      v.tag + ': 已安装条目的弹窗主按钮必须 disabled: ' + (footBtn && footBtn[0]));
    assert.ok(/mcp-market-installed-btn/.test(modalHtml), v.tag + ': 缺已安装主按钮的幽灵态类名');
    // 兜底：绕过 DOM 直调 install() 也不得发出安装请求（无 toast、无副本）。
    await h4.market.install('@a/b', {});
    await new Promise(r => setTimeout(r, 30));
    assert.equal(h4.toasts.length, 0,
      v.tag + ': 已安装条目直调 install() 未被 isInstalled 兜底拦截: ' + JSON.stringify(h4.toasts));
  }
});

/* ===== ㉟ 2026-11 用户报障「加号在转」轮：安装中形态与状态保持 =====
 *
 * 报障链：.installing 直接旋转 PLUS_SVG —— 加号转 45° 是个 ×，且安装 POST
 * 同步等后端拉起 npx/uvx 完成 MCP 握手（冷启动分钟级），干转的加号像卡死。
 * 连带缺陷：cards() 因追加加载 / installed 索引回填反复重建 DOM，
 * setInstalling 打在旧节点上的 class 随重建丢失 → 界面可点、内存锁在。
 * 修法：SPINNER_SVG 圆弧 + cards() 生成时按 installing 内存表渲染（唯一真源）。
 */
test('㉟ 安装中必须是圆弧 spinner（不得旋转加号），且 cards() 重绘后状态不丢', async () => {
  for (const v of VARIANTS) {
    const src = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    // (a) 静态：SPINNER_SVG 存在且是圆弧 path（与 + 号的两条 line 结构不同）
    const spM = /var SPINNER_SVG = ([\s\S]*?);\r?\n/.exec(src);
    assert.ok(spM, v.tag + ': 缺 SPINNER_SVG 常量');
    assert.ok(/<path/.test(spM[1]) && !/<line/.test(spM[1]),
      v.tag + ': SPINNER_SVG 必须是圆弧 path，不得还是 + 号（旋转加号 = 用户报障的 ×）');
    // (b) cards() 生成时必须查 installing 内存表（重绘后状态保持的唯一真源）
    const cardsFn = /function cards\(\)[\s\S]*?\n  \}/.exec(src);
    assert.ok(cardsFn && /installing\[/.test(cardsFn[0]),
      v.tag + ': cards() 未按 installing 内存表渲染安装态（重绘后 spinner 丢失回归）');
    // (c) 行为：安装 POST 在途时触发一次重绘（模拟 installed 索引回填），
    //     重绘出的按钮必须仍是 installing disabled + spinner，且无 install 动作。
    let releaseInstall;
    const gate = new Promise(r => { releaseInstall = r; });
    const h = mkInstallSandbox(v.base, {
      installData: { installed: ['fetch'], connectErrors: [] },
      installedList: [],
      installGate: gate,
    });
    await h.market.refresh();
    await new Promise(r => setTimeout(r, 30));
    const inflight = h.market.install('@a/b', {});
    await new Promise(r => setTimeout(r, 30));   // 安装请求已在途（被 gate 卡住）
    await h.market.refresh();                    // 重绘：旧 DOM 节点连同 installing class 全部丢弃
    await new Promise(r => setTimeout(r, 30));
    const busyBtn = /<button[^>]*mcp-market-card-add[^>]*>/.exec(h.grid.innerHTML);
    assert.ok(busyBtn, v.tag + ': 重绘后卡片按钮缺失');
    assert.ok(/installing/.test(busyBtn[0]) && /\bdisabled\b/.test(busyBtn[0]),
      v.tag + ': 重绘后安装态丢失（界面可点、内存锁在的脱节态回归）: ' + busyBtn[0]);
    assert.ok(!/data-act="install"/.test(busyBtn[0]),
      v.tag + ': 安装中的按钮不得再挂 install 动作');
    assert.ok(/<path/.test(h.grid.innerHTML) && !/mcp-market-card-add[^>]*>\s*<svg[^>]*><line/.test(h.grid.innerHTML),
      v.tag + ': 安装中按钮应画圆弧 spinner 而不是 + 号');
    releaseInstall();
    await inflight;
    await new Promise(r => setTimeout(r, 30));
    // (d) 安装完成 + 索引回填后：对勾 disabled 态接管，spinner 退场。
    const doneBtn = /<button[^>]*mcp-market-card-add[^>]*>/.exec(h.grid.innerHTML);
    assert.ok(doneBtn && !/installing/.test(doneBtn[0]),
      v.tag + ': 安装完成后 spinner 未退场: ' + (doneBtn && doneBtn[0]));
  }
});

test('㉜ 修1/2/3/4 Rust 接线护栏：预检/后缀/connectErrors/marketId 必须在 install 必经之路上', () => {
  const rs = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mcp_market_api.rs'));
  const st = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'settings_api.rs'));
  // 修1：循环里必须收集 connect_error 并随成功响应透传 connectErrors。
  assert.match(rs, /collect_connect_error\(&name, &resp\)/, '修1: install 循环未收集连接失败');
  assert.match(rs, /"connectErrors": connect_errors/, '修1: 成功响应未透传 connectErrors');
  // 修2：落盘前读已存名单并分配唯一名。
  assert.match(rs, /read_settings_key\("mcpServers"\)/, '修2: 未读已存 mcpServers 名单');
  assert.match(rs, /assign_unique_names\(&mut entries, &mut taken\)/, '修2: 未做重名后缀分配');
  // 修3：预检必须先于后缀分配与落盘循环（顺序锁：preflight 的调用位置在 assign 之前）。
  const preIdx = rs.indexOf('preflight_entries(&entries)');
  const assignIdx = rs.indexOf('assign_unique_names(&mut entries');
  const addIdx = rs.indexOf('mcp_server_add(State(state.clone())');
  assert.ok(preIdx > 0 && assignIdx > preIdx && addIdx > assignIdx,
    '修3: 必须 预检 → 后缀分配 → 落盘 的顺序（预检名单与落盘名单一致，任一失败零落盘）');
  // 预检判据与落盘同源：preflight 内部必须调 settings_api 的 build_entry。
  assert.match(rs, /pub fn preflight_entries[\s\S]{0,400}build_entry\(body, None\)/,
    '修3: 预检必须复用 build_entry（另抄校验必然分叉）');
  // 修4：marketId 全链路（McpBody 字段 → build_entry 落盘 → mcp_servers 透传）。
  assert.match(st, /rename = "marketId"/, '修4: McpBody 缺 marketId 字段');
  assert.match(st, /prev_meta\("marketId", &body\.market_id\)/, '修4: build_entry 未落盘/保留 marketId');
  assert.match(st, /\["displayName", "iconUrl", "description", "marketId"\]/,
    '修4: mcp_servers 未透传 marketId（前端已安装索引拿不到匹配口径）');
  assert.match(rs, /attach_catalog_meta\(&data, &body\.id, &mut entries\)/,
    '修4: install 未把目录 id 作为 marketId 附着到条目');
  // 手动添加的重名 400 必须保持不变（仅市场路径加后缀）。
  assert.match(st, /Server name already exists/, '手动添加 mcp_server_add 的重名 400 不得被移除');
});

/* ===== ㉝ 运行时代装轮（2026-11「program not found」报障，用户拍板
 * 「远程拉取运行环境，要考虑交互，告诉用户在安装对应的运行环境」）=====
 *
 * 抓四类接线断点：
 * A. Rust：spawn NotFound → typed MissingProgram（含命令名）→ missingCommand
 *    透传 → collect_connect_error 结构化 runtime 字段；三个 runtime 路由；
 *    toggle 响应也透传 missingCommand（重连结果可判定）。
 * B. 前端（用户二次拍板：零确认点击）：connectErrors[].runtime →
 *    offerRuntimeInstall 进度弹窗挂载即自动 POST install → status 轮询 →
 *    done 后 toggle 重连并核实结果，全部成功才报「安装完成」；
 *    缺运行时不得先弹错误 toast。
 * C. 手动添加路径：resp.missingCommand → _mcpMarket.offerRuntime 同一自动流程，
 *    错误 toast 只在代装未接管/失败时出现。
 * D. 红线：不执行远程安装脚本（irm|iex / powershell -c）、不改系统 PATH。 */
test('㉝ 运行时代装：Rust typed 错误 + 3 路由 + 前端零确认自动安装 + 双壳一致', () => {
  const rt = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'runtime.rs'));
  const mod = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'mod.rs'));
  const srv = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mod.rs'));
  const mkt = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mcp_market_api.rs'));
  const st = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'settings_api.rs'));

  // A1: spawn NotFound 必须转 typed MissingProgram（裸 "program not found" 不含命令名）。
  assert.match(mod, /pub struct MissingProgram/, 'A1: 缺 typed MissingProgram');
  /* \s* 必须容忍 rustfmt 折行：真实代码是 `MissingProgram {\n    command: ...`，
     写死单行 `MissingProgram \{ command` 会在 rustfmt 折行后假红。 */
  assert.match(mod, /ErrorKind::NotFound[\s\S]{0,200}MissingProgram \{\s*command/,
    'A1: spawn NotFound 未携带命令名转 MissingProgram');
  // A2: 报错文案必须指名命令并给出安装出路（可行动化，非裸透传）。
  assert.match(rt, /pub fn missing_program_message/, 'A2: 缺可行动报错函数');
  assert.match(rt, /未找到命令/, 'A2: 报错未指名缺失命令');
  // A3: missingCommand 全链路：settings_api 提取 → mcp_saved_outcome 落响应 →
  //     collect_connect_error 转结构化 runtime。
  assert.match(st, /downcast_ref::<crate::mcp::MissingProgram>/, 'A3: sync_engine 未提取 MissingProgram');
  assert.match(st, /missingCommand/, 'A3: 保存响应未透传 missingCommand');
  assert.match(mkt, /runtime_for_command\(cmd\)/, 'A3: connectErrors 未做命令→运行时映射');
  assert.match(mkt, /"runtimeInstallable"/, 'A3: connectErrors 缺 runtimeInstallable');
  // A4: 三个路由 + AppState 挂 installer。
  ['/web/settings/mcp/runtime/check', '/web/settings/mcp/runtime/install', '/web/settings/mcp/runtime/status']
    .forEach(r => assert.ok(srv.includes(r), 'A4: 缺路由 ' + r));
  assert.match(srv, /mcp_runtime: Arc<crate::mcp::runtime::RuntimeInstaller>/, 'A4: AppState 未挂 RuntimeInstaller');
  // A5: 下载源契约：uv 走 astral CDN 首选，Node 走 npmmirror 首选 + nodejs.org 回退。
  assert.match(rt, /releases\.astral\.sh/, 'A5: uv 下载源缺 astral CDN');
  assert.match(rt, /npmmirror\.com/, 'A5: Node 下载源缺 npmmirror');
  assert.match(rt, /nodejs\.org\/dist/, 'A5: Node 缺官方回退源');
  // A6: uvx 首跑拉包走国内 PyPI 镜像（pypi.org 直连极慢 → initialize 超时，
  //     实机实证过的第二段根因）；只注入应用自管 uv，条目显式 env 优先。
  assert.match(rt, /pub fn apply_managed_env/, 'A6: 缺自管 uv 镜像注入');
  assert.match(rt, /UV_DEFAULT_INDEX/, 'A6: 缺 PyPI 镜像环境变量');
  assert.match(mod, /runtime::apply_managed_env\(&mut cmd/, 'A6: open_stdio 未接镜像注入');
  const iEnv = mod.indexOf('runtime::apply_managed_env(&mut cmd');
  const iCfgEnv = mod.indexOf('for (k, v) in &config.env', iEnv);
  assert.ok(iEnv > 0 && iCfgEnv > iEnv, 'A6: 镜像注入必须先于 config.env（条目显式配置覆盖默认值）');
  // A7: 幂等——已装（完整可用）不得重复下载。
  // ⚠ 2026-12-08 codereview P1-5：判据从 `managed_marker(id).is_some()`（只认
  // npx.cmd）改成 `managed_ready(id)`（探针 + npm 启动器）。旧判据下「npx.cmd 在、
  // npm.cmd 缺」的半成品目录会被永久当成已安装，CLI 连接器链路永远无法自愈。
  assert.match(rt, /managed_ready\(id\)[\s\S]{0,900}return Ok\(st\)/,
    'A7: start 缺已装幂等短路（重复触发同一运行时会重复下载）');
  assert.ok(!/if managed_marker\(id\)\.is_some\(\)[\s\S]{0,200}ensure_managed_on_path/.test(rt),
    'A7: 幂等短路不得只认 managed_marker —— 缺 npm.cmd 的目录会被永久当成已安装（CLI 链路不可自愈）');
  // A8: toggle 也走 mcp_saved_outcome（透传 missingCommand）——代装后的自动
  //     重连要据 toggle 响应判定「真的连上了 / 仍缺别的运行时」。
  const iToggle = st.indexOf('pub async fn mcp_server_toggle');
  const toggleBody = st.slice(iToggle, st.indexOf('pub async fn', iToggle + 10));
  assert.match(toggleBody, /sync_engine_outcome/, 'A8: toggle 未走 outcome 通道');
  assert.match(toggleBody, /Json\(mcp_saved_outcome\(outcome\)\)/,
    'A8: toggle 响应未透传 missingCommand（重连结果不可判定）');
  // D: 红线——不执行远程安装脚本、不改系统/用户 PATH（只改进程环境）。
  assert.ok(!/irm[^"]*\|\s*iex/.test(rt), 'D: 不得执行远程 PowerShell 安装脚本');
  assert.ok(!/setx|Environment\.Path|\[Environment\]::SetEnvironmentVariable/.test(rt),
    'D: 不得改系统/用户 PATH（只允许进程内 std::env::set_var）');

  // B/C: 前端双壳。
  VARIANTS.forEach(v => {
    const js = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    const sm = read(path.join(v.base, 'js', 'app-settings-mcp.js'));
    assert.match(js, /function offerRuntimeInstall\(/, v.tag + ': 缺运行时引导弹窗');
    assert.match(js, /runtimeCheck|runtime\/check/, v.tag + ': 缺 check 探测端点');
    assert.match(js, /runtimeInstall|runtime\/install/, v.tag + ': 缺 install 端点');
    assert.match(js, /runtimeStatus|runtime\/status/, v.tag + ': 缺 status 轮询端点');
    // 零确认点击（用户二次拍板）：进度弹窗挂载即自动开始下载安装。
    assert.match(js, /startRuntimeInstall\(runtime, names, restEntries, carryFailed \|\| \[\], carryOk \|\| \[\], gen, overlay, finish\);\s*\n\s*\}\);/,
      v.tag + ': offerRuntimeInstall 必须在弹窗挂载后立即自动开始安装（不要确认点击）');
    assert.ok(!js.includes('mcpRuntimeGo'), v.tag + ': 确认按钮 mcpRuntimeGo 已退役，不得复活');
    assert.ok(!/rt_install'/.test(js), v.tag + ': rt_install 确认文案已退役，不得复活');
    // 重试按钮只在失败后出现（footer 初始隐藏，showErr 才显示）。
    assert.match(js, /id="mcpRuntimeFooter" style="display:none"/,
      v.tag + ': 重试/关闭 footer 必须初始隐藏（失败才出现，不得变成确认门）');
    assert.match(js, /mcpRuntimeRetry'\)\.addEventListener\('click'[\s\S]{0,520}startRuntimeInstall/,
      v.tag + ': 失败后的重试必须重走自动安装');
    // code review 修复护栏：弹窗代际 + 节点身份判活（旧弹窗在途回调不得写新弹窗）；
    // 混合运行时其余条目并入续装（不得静默丢弃）；续装携带硬失败（不得吞掉）。
    assert.match(js, /var gen = \+\+rtState\.gen/, v.tag + ': 缺弹窗代际号（旧回调会污染新弹窗）');
    assert.match(js, /document\.getElementById\('mcpRuntimeOverlay'\) === overlay/,
      v.tag + ': alive 必须按节点身份判定（同 id 新弹窗不得被旧回调写入）');
    assert.match(js, /var restEntries = entries\.filter/, v.tag + ': 混合运行时的其余条目被静默丢弃');
    assert.match(js, /\.concat\(restEntries\)/, v.tag + ': 其余运行时条目未并入续装名单');
    assert.match(js, /\.concat\(carryFailed \|\| \[\]\)/, v.tag + ': 续装吞掉了上一轮硬失败');
    assert.match(js, /\.concat\(carryOk \|\| \[\]\)/, v.tag + ': 成功 toast 漏掉前几轮已装好的条目');
    // connectErrors[].runtime → 自动代装接线，且缺运行时不得先弹错误 toast。
    assert.match(js, /rtEntries[\s\S]{0,120}offerRuntimeInstall\(rtEntries\)/,
      v.tag + ': connectErrors 的 runtime 字段未接自动代装');
    assert.match(js, /var rtEntries = errs\.filter[\s\S]{0,400}var hardErrs[\s\S]{0,300}if \(hardErrs\.length\)/,
      v.tag + ': warning toast 只允许针对非运行时失败（hardErrs），缺运行时不算报错');
    // done 后自动重连（toggle off→on 热插拔）并核实结果：全部成功才报完成。
    assert.match(js, /function reconnectServers\(/, v.tag + ': 缺装后自动重连');
    assert.match(js, /servers\/toggle/, v.tag + ': 重连必须走 toggle 热插拔端点');
    assert.match(js, /var results = await reconnectServers\(names\)/,
      v.tag + ': 代装完成后必须核实重连结果（不能触发即算成功）');
    assert.match(js, /r\.ok = !!\(resp && resp\.connected !== false\)/,
      v.tag + ': 重连结果必须按 toggle 响应 connected 判定');
    assert.match(js, /if \(!failed\.length && !again\.length\)[\s\S]{0,420}installed_names/,
      v.tag + ': 运行环境装好且全部重连成功才报「安装完成」');
    assert.match(js, /rt_conn_failed/, v.tag + ': 重连仍失败必须如实报错（不得假成功）');
    // 手动添加路径同一入口：错误 toast 只在代装未接管/失败时出现。
    assert.match(sm, /resp\.missingCommand[\s\S]{0,200}offerRuntime/,
      v.tag + ': 手动保存失败分支未接运行时自动代装');
    assert.match(sm, /if \(!handled\)[\s\S]{0,160}showToast\(resp\.connectError/,
      v.tag + ': 缺运行时不得先弹错误 toast（代装接管时静默，失败才提示）');
    assert.match(js, /offerRuntime: offerRuntimeForCommand/, v.tag + ': 未对外暴露 offerRuntime');
    // 弹窗骨架复用认证弹窗样式（不新建平行视觉体系）。
    assert.match(js, /mcp-auth-overlay/, v.tag + ': 运行时弹窗必须复用 mcp-auth 骨架');
    const css = read(path.join(v.base, 'css', 'mcp-auth.css'));
    assert.match(css, /\.mcp-auth-runtime-bar-fill/, v.tag + ': 缺进度条样式');
    assert.ok(!/\.mcp-auth-runtime-bar-fill[^}]*#[0-9a-fA-F]{3,6}/.test(css),
      v.tag + ': 进度条颜色必须走主题令牌，禁硬编码');
  });
});

/* ===== ㉞ 运行时自动代装·运行时行为护栏（vm 沙箱跑真实模块源码）=====
 *
 * ㉝ 是静态断言；「零确认点击」「装好+重连成功才报完成」是行为语义，
 * 静态字符串测不出（例如弹窗挂载后忘了调 startRuntimeInstall，或把
 * 运行环境 done 直接当安装完成）。这里桩掉 fetch/DOM，真实走一遍：
 *   install 响应缺运行时 → 自动 POST runtime/install（无任何点击）
 *   → status done → toggle off/on 重连 → connected:true 才出成功 toast。
 * 反向场景：重连仍失败 → 不得出成功 toast，弹窗内如实报错。 */
function makeRtEl(tag) {
  const el = {
    tag, id: '', className: '', style: {}, textContent: '', _ls: {}, _html: '',
    addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
    querySelector(sel) { return (el._kids || []).find(k => k._sel === sel) || null; },
    querySelectorAll(sel) { return (el._kids || []).filter(k => k._sel === sel); },
    remove() { if (el._onRemove) el._onRemove(el); },
    set innerHTML(v) {
      this._html = v;
      /* 从模板里提取带 id 的节点 + data-rt-close 按钮，做成可查询的孩子。 */
      el._kids = [];
      const idRe = /id="([^"]+)"/g; let mm;
      while ((mm = idRe.exec(v))) {
        const k = makeRtEl('child'); k.id = mm[1]; k._sel = '#' + mm[1];
        el._kids.push(k);
      }
      if (v.includes('data-rt-close')) {
        const k = makeRtEl('close'); k._sel = '[data-rt-close]'; el._kids.push(k);
      }
    },
    get innerHTML() { return this._html; },
  };
  return el;
}

function loadRtModule(file, opts) {
  const calls = [];
  const toasts = [];
  const overlays = [];
  const removed = [];
  const root = makeEl('mcpMarketRoot');
  const byId = { mcpMarketRoot: root };
  let statusPolls = 0;
  const ok = (data) => ({ ok: true, status: 200, json: async () => ({ code: 200, data }) });
  const sandbox = {
    console, setTimeout, clearTimeout, URLSearchParams,
    document: {
      getElementById: (id) => byId[id] || null,
      querySelector: (sel) => (sel === '#mcpMarketRoot' ? root : null),
      addEventListener() {},
      createElement: () => makeRtEl('div'),
      body: {
        appendChild(el) {
          overlays.push(el); byId[el.id] = el;
          el._onRemove = (e) => { delete byId[e.id]; removed.push(e); };
        },
      },
    },
    window: {
      addEventListener() {},
      showToast(msg, type) { toasts.push({ msg, type }); },
      GourdI18n: null,
    },
    fetch: async (url, o) => {
      calls.push({ url, body: o && o.body ? JSON.parse(o.body) : null });
      if (/market\/install/.test(url)) {
        if (opts.mixed) {
          /* 混合运行时批次：uvx 条目 + npx 条目同装（code review 修复回归：
           * 其余运行时条目不得被静默丢弃，必须续装）。 */
          return ok({ installed: ['blender', 'fetcher'], connectErrors: [
            { name: 'blender', error: '未找到命令 uvx', missingCommand: 'uvx', runtime: 'uv', runtimeInstallable: true },
            { name: 'fetcher', error: '未找到命令 npx', missingCommand: 'npx', runtime: 'node', runtimeInstallable: true },
          ] });
        }
        return ok({ installed: ['blender'], connectErrors: [{ name: 'blender', error: '未找到命令 uvx', missingCommand: 'uvx', runtime: 'uv', runtimeInstallable: true }] });
      }
      if (/market\/detail/.test(url)) return ok({ server_config: [{ mcpServers: { blender: { command: 'uvx' } } }], env_schema: { properties: {}, required: [] } });
      if (/runtime\/install/.test(url)) return ok({ phase: 'downloading' });
      if (/runtime\/status/.test(url)) {
        statusPolls += 1;
        return ok(statusPolls < 2 ? { phase: 'downloading', received: 5, total: 10 } : { phase: 'done' });
      }
      if (/servers\/toggle/.test(url)) {
        const enabling = JSON.parse(o.body).enabled === true;
        return { ok: true, status: 200, json: async () => (enabling
          ? (opts.reconnectOk
            ? { code: 200, saved: true, connected: true }
            : { code: 200, saved: true, connected: false, connectError: 'handshake timeout' })
          : { code: 200 }) };
      }
      if (/mcp\/servers(\?|$)/.test(url)) return ok([]);
      if (/market\/categories/.test(url)) return ok([{ key: '', nameZh: '全部', name: 'All' }]);
      return ok({ total_count: 0, mcp_server_list: [] });
    },
    Element: function () {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read(file), sandbox, { filename: file });
  const market = sandbox.window._mcpMarket;
  market.setHost('#mcpMarketRoot');
  return { market, calls, toasts, overlays, removed };
}

async function waitFor(pred, ms) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout');
    await new Promise(r => setTimeout(r, 50));
  }
}

test('㉞ 缺运行时零点击自动代装：装好+重连成功才报完成，重连失败不假成功', async () => {
  for (const base of [UI]) {
    const tag = 'desktop';
    const file = path.join(base, 'js', 'app-mcp-market.js');

    // 场景1：重连成功 → 自动安装（零点击）→ 成功 toast 在 toggle-on 之后。
    {
      const ctx = loadRtModule(file, { reconnectOk: true });
      /* 不 await 跨 realm 的 install Promise：它要等整条代装链完成才 resolve，
       * 期间若事件循环短暂排空会被 node:test 误判挂起。发射后按观察态收敛。 */
      ctx.market.install('@x/blender', {});
      await waitFor(() => ctx.toasts.some(t => t.type === 'success'), 8000);
      const rtPost = ctx.calls.findIndex(c => /runtime\/install/.test(c.url));
      assert.ok(rtPost > 0, tag + ': 缺运行时未自动 POST runtime/install（零确认点击契约）');
      assert.equal(ctx.calls.filter(c => /runtime\/install/.test(c.url)).length, 1,
        tag + ': 一次安装只应触发一次 runtime/install');
      assert.ok(!ctx.toasts.some(t => t.type === 'warning' || t.type === 'error'),
        tag + ': 缺运行时不算报错，不得弹 warning/error toast');
      const iOn = ctx.calls.findIndex(c => /servers\/toggle/.test(c.url) && c.body && c.body.enabled === true);
      assert.ok(iOn > rtPost, tag + ': 必须先装运行环境再重连');
      assert.ok(ctx.toasts.some(t => t.type === 'success' && t.msg.includes('blender')),
        tag + ': 运行环境装好且重连成功后必须报「已安装：blender」');
      assert.ok(ctx.overlays.length >= 1 && ctx.overlays.every(o => ctx.removed.includes(o)),
        tag + ': 完成后进度弹窗必须关闭');
    }

    // 场景2：重连仍失败 → 不得假成功，弹窗内如实报错并可重试。
    {
      const ctx = loadRtModule(file, { reconnectOk: false });
      ctx.market.install('@x/blender', {});   // 同上：发射后按观察态收敛（此场景 Promise 永不 resolve）
      await waitFor(() => ctx.calls.some(c => /servers\/toggle/.test(c.url) && c.body && c.body.enabled === true), 8000);
      await new Promise(r => setTimeout(r, 300));
      assert.ok(!ctx.toasts.some(t => t.type === 'success'),
        tag + ': 重连失败绝不得报「安装完成」（假成功回归）');
      const ov = ctx.overlays[ctx.overlays.length - 1];
      const err = ov.querySelector('#mcpRuntimeError');
      assert.ok(err && err.style.display !== 'none' && /handshake timeout/.test(err.textContent),
        tag + ': 重连失败必须在弹窗内如实展示原因');
      const footer = ov.querySelector('#mcpRuntimeFooter');
      assert.ok(footer && footer.style.display !== 'none', tag + ': 失败后才出现重试/关闭按钮');
      const retry = ov.querySelector('#mcpRuntimeRetry');
      assert.ok(retry && retry._ls.click && retry._ls.click.length === 1, tag + ': 重试按钮必须可用');
      // 收尾：点关闭，清掉轮询定时器。
      ov.querySelectorAll('[data-rt-close]').forEach(b => (b._ls.click || []).forEach(f => f()));
    }

    // 场景3（code review 修复回归）：混合运行时批次 uv+node → 两个运行时都
    // 自动续装、两个条目都重连，成功 toast 必须包含全部名字（不得静默丢弃）。
    {
      const ctx = loadRtModule(file, { reconnectOk: true, mixed: true });
      ctx.market.install('@x/blender', {});
      await waitFor(() => ctx.toasts.some(t => t.type === 'success'), 12000);
      const rtPosts = ctx.calls.filter(c => /runtime\/install/.test(c.url)).map(c => c.body.runtime);
      assert.ok(rtPosts.includes('uv') && rtPosts.includes('node'),
        tag + ': 混合运行时批次必须两个都装（其余条目被静默丢弃回归）: ' + JSON.stringify(rtPosts));
      const onNames = ctx.calls.filter(c => /servers\/toggle/.test(c.url) && c.body && c.body.enabled === true)
        .map(c => c.body.name);
      assert.ok(onNames.includes('blender') && onNames.includes('fetcher'),
        tag + ': 两个条目都必须重连: ' + JSON.stringify(onNames));
      const okToast = ctx.toasts.find(t => t.type === 'success');
      assert.ok(okToast.msg.includes('blender') && okToast.msg.includes('fetcher'),
        tag + ': 成功 toast 必须涵盖全部装好的条目');
      assert.ok(!ctx.toasts.some(t => t.type === 'warning' || t.type === 'error'),
        tag + ': 混合批次全程成功不得弹错误');
      assert.ok(ctx.overlays.length >= 2 && ctx.overlays.every(o => ctx.removed.includes(o)),
        tag + ': 续装换弹窗后旧弹窗必须全部关闭');
    }

    // 场景4（code review 修复回归）：下载中用户点关闭 → 轮询终止，之后
    // 后端 done 也不得幽灵重连/假成功（旧回调判活按节点身份+代际）。
    {
      const ctx = loadRtModule(file, { reconnectOk: true });
      ctx.market.install('@x/blender', {});
      await waitFor(() => ctx.overlays.length >= 1, 8000);
      const ov = ctx.overlays[0];
      // 等到至少一次 status 轮询发生（下载中），再点关闭。
      await waitFor(() => ctx.calls.some(c => /runtime\/status/.test(c.url)), 8000);
      ov.querySelectorAll('[data-rt-close]').forEach(b => (b._ls.click || []).forEach(f => f()));
      const postsAtClose = ctx.calls.filter(c => /runtime\/status/.test(c.url)).length;
      await new Promise(r => setTimeout(r, 1500));   // > 2 个轮询周期
      assert.equal(ctx.calls.filter(c => /runtime\/status/.test(c.url)).length, postsAtClose,
        tag + ': 关闭后轮询必须终止');
      assert.ok(!ctx.calls.some(c => /servers\/toggle/.test(c.url)),
        tag + ': 关闭后不得幽灵重连');
      assert.ok(!ctx.toasts.some(t => t.type === 'success'),
        tag + ': 用户关闭后不得再报「安装完成」');
    }
  }
});

/* ===== ㊱ 精选源（2026-12，用户拍板「开个精选，把扫码授权的加上，
 * 只要不影响安装包大小都可以」）=====
 *
 * 精选 = 内核 `mcp::featured` 编译期静态表（远程 MCP + OAuth 扫码授权），
 * 与 2026-11 删除的自建官方源**不是一回事**：不拉 admin 远程目录、不装
 * 厂商 CLI、不打包运行时。四条红线：
 *  A. 零体积：featured.rs 不得出现 npm install / 厂商 CLI / Node 运行时相关
 *     字面量；安装必须复用 mcp_server_add（与魔搭同一条管线）。
 *  B. 列表/详情/安装全部按 `featured:` id 前缀分流到本地表，不请求上游。
 *  C. 认证链路：条目 auth 声明带 authType=oauth；授权服务器一律由标准 RFC 9728
 *     PRM 发现，`authorizationServerIssuer` 硬编码回落已于 2026-12 删除（其前提
 *     「腾讯文档 PRM 404」是打错 URL 的误判，PRM 是路径插入式发现），三处承载点
 *     （sanitize 白名单 / auth_spec_for FIELDS / AuthSpec 字段）+ 回落函数都不得复活。
 *  D. 前端：CONN_SOURCES 四源且 featured 在首位；精选条目走与魔搭同一套
 *     cards()/showDetail/install()，不得另造一套精选专用渲染。 */
test('㊱ 精选源：内核静态表零体积 + featured: 前缀分流 + 禁止 issuer 硬编码回落 + 前端复用同一管线', () => {
  const core = path.join(REPO, 'gourd-work', 'core', 'src');
  const feat = read(path.join(core, 'mcp', 'featured.rs'));
  const api = read(path.join(core, 'server', 'mcp_market_api.rs'));
  const auth = read(path.join(core, 'mcp', 'auth.rs'));
  const st = read(path.join(core, 'server', 'settings_api.rs'));
  const aa = read(path.join(core, 'server', 'mcp_auth_api.rs'));
  const mod = read(path.join(core, 'mcp', 'mod.rs'));

  // 模块注册 + 分流。
  assert.match(mod, /pub mod featured;/, 'mcp/mod.rs 未注册 featured 模块');
  assert.ok(!/pub mod cli_connector;/.test(mod),
    'mcp/mod.rs 不得再注册 cli_connector —— 用户拍板「彻底合成一个模块，不要维护两套」');
  assert.match(api, /pub const SOURCE_FEATURED: &str = "featured";/, '缺 SOURCE_FEATURED 常量');
  assert.match(api, /SOURCE_FEATURED => SOURCE_FEATURED,/, 'normalize_source 未放行 featured');
  assert.match(api, /starts_with\("featured:"\)[\s\S]{0,80}SOURCE_FEATURED/, 'source_of_id 未识别 featured: 前缀');
  // 合并后列表/分类/详情全部直连 featured 模块的单一入口，不得再有「合并两张表」的函数。
  assert.match(api, /SOURCE_FEATURED => Ok\(crate::mcp::featured::servers\(/, '列表未直连本地精选表');
  assert.match(api, /SOURCE_FEATURED => crate::mcp::featured::categories\(\)/, '分类未直连本地精选表');
  /* 详情分支是块体（`SOURCE_FEATURED => {\n    featured::detail(id)...`），
     故 arm 与调用之间允许 `{` 与换行 —— 写死 `=> crate::...` 会在块体写法下假红。 */
  assert.match(api, /SOURCE_FEATURED => \{\s*crate::mcp::featured::detail\(id\)/, '详情未分流到本地精选表');
  assert.ok(!/fn merged_featured/.test(api), '不得再有 merged_featured（两张表的合并逻辑）');
  assert.ok(!/fn merged_featured_categories/.test(api), '不得再有 merged_featured_categories');
  // E. CLI 形态连接器（企微/钉钉/飞书）：厂商官方 CLI **不是 MCP 服务**，必须
  //    走独立的 connect 流，且绝不能被当成 MCP 落进 settings.json。
  //    合并成单一模块后它们与远程 MCP 共用 `featured:` 前缀，靠 kind 字段区分。
  assert.ok(!/SOURCE_CLI/.test(api), 'mcp_market_api.rs 不得再有 SOURCE_CLI（单一模块、单一源）');
  assert.ok(!/starts_with\("cli:"\)/.test(api), 'mcp_market_api.rs 不得再识别 cli: 前缀（已统一为 featured:）');
  assert.ok(!/cli_connector/.test(api), 'mcp_market_api.rs 不得再引用 cli_connector 模块');
  assert.match(api, /crate::mcp::featured::is_cli_id\(&body\.id\)/,
    'install 必须靠 featured::is_cli_id 拦住 CLI 条目（会装出空 mcpServers 条目）');
  assert.match(feat, /pub static CLI_CONNECTORS/, 'featured.rs 必须收录 CLI 连接器表');
  assert.match(feat, /pub fn is_cli_id/, 'featured.rs 必须导出 is_cli_id（install 防线的新判据）');
  assert.match(feat, /"kind": "cli"/, 'CLI 条目必须带 kind=cli（前端 isCliItem 的唯一判据）');
  assert.match(feat, /"kind": "mcp"/, '远程 MCP 条目必须带 kind=mcp');
  assert.match(feat, /"id": format!\("featured:\{\}", c\.id\)/, 'CLI 条目 id 必须统一用 featured: 前缀');
  assert.ok(!/"id": format!\("cli:\{\}"/.test(feat), 'CLI 条目不得再用 cli: 前缀');
  // featured.rs 现在**同时**承载 CLI 执行面，所以「零体积红线」不再适用（用户已拍板
  // 彻底合成一个模块）。但 CLI 形态仍**不得内嵌任何资源**：npm 包按需下载，安装包零增量。
  // ⚠ 只扫生产代码段：本文件末尾 `#[cfg(test)] mod tests` 里用 `include_str!`
  // 读源码做自审（守护测试），那是测试不是内嵌资源，必须排除，否则这条断言
  // 会与「内核必须自测」互相锁死（两份需求都满足不了）。
  const cliProd = feat.split('#[cfg(test)]')[0];
  assert.ok(!/include_bytes!|include_str!/.test(cliProd),
    'featured.rs 生产代码不得内嵌任何二进制/资源（npm 包按需下载，安装包零增量）');
  // CLI 授权 URL 白名单：厂商 CLI 的 stdout 是不可信输入，绝不能直接 open_external。
  assert.match(feat, /fn is_allowed_auth_url/, 'CLI 授权 URL 必须过白名单校验');
  assert.match(feat, /pub auth_hosts: &'static \[&'static str\]/, '每个 CLI 连接器必须声明授权 host 白名单');

/* F. 2026-12-06 用户报障「扫码页面弹到默认浏览器，我记得之前是应用内弹框」。
 *
 * 三个必须钉死的点（任一被回退，用户报障原样复现）：
 *  1. 企微必须声明 `WECOM_CLI_CONFIG_DIR` —— 缺了它，隔离 profile 是空目录，
 *     而 `auth show --status` 去读真实 `~/.config/wecom` **恒报 authorized**，
 *     扫码没完成也写 state.json + 发技能（用户看到的就是「卡在授权页」）。
 *  2. `build_command` 必须真的注入该变量（只声明字段不注入等于没修）。
 *  3. 前端扫码必须走应用内 iframe，不得退回 `openBrowser`/`window.open`。
 */
assert.match(feat, /pub config_dir_env: &'static str/, '缺 config_dir_env 字段（厂商自己的配置目录变量）');
assert.match(feat, /config_dir_env: "WECOM_CLI_CONFIG_DIR"/, '企微必须声明 WECOM_CLI_CONFIG_DIR');
assert.match(feat, /if !c\.config_dir_env\.is_empty\(\)[\s\S]{0,200}cmd\.env\(c\.config_dir_env, vendor_config_dir\(c\)\)/,
  'build_command 必须把 config_dir_env 注入子进程（声明了不注入 = 隔离仍失效）');
assert.match(feat, /pub fn vendor_config_dir/, '缺 vendor_config_dir（disconnect 也要按它删凭据）');

const market = read(path.join(REPO, 'gourd-work', 'desktop', 'ui', 'js', 'app-mcp-market.js'));
assert.match(market, /function showCliQrModal/, '缺应用内扫码弹框 showCliQrModal');
assert.match(market, /id="mcpCliQrFrame"[\s\S]{0,160}sandbox=/, '扫码 iframe 必须带 sandbox');
assert.match(market, /referrerpolicy="no-referrer"/, '扫码 iframe 必须 no-referrer（不把本页 URL 泄给厂商）');
assert.match(market, /function isHttpsUrl/, '扫码 URL 必须过 https 判定');
// connectCliConnector 抓到 URL 后必须走 showCliQrModal，而不是只 openBrowser。
assert.match(market, /modalShown = showCliQrModal\(id, url/,
  'connectCliConnector 必须用应用内弹框展示二维码（回退 openBrowser = 用户报障复现）');
// 弹框关闭必须真的取消内核会话，否则 npm/厂商 CLI 仍在后台跑并持有 profile 锁。
assert.match(market, /function cancelCliConnector/, '缺 cancelCliConnector（关弹框必须杀进程树）');
assert.match(market, /data-cli-cancel/, '扫码弹框的取消入口必须带 data-cli-cancel');
// 合并后前端不得再靠 id 前缀猜形态：必须读后端给的 kind 字段。
assert.match(market, /function isCliItem[\s\S]{0,600}kind/,
  'isCliItem 必须读后端给的 kind 字段（合并后 cli: 前缀已退役，猜前缀必然误判）');
assert.ok(!/indexOf\('cli:'\) === 0/.test(market),
  'isCliItem 不得再判 cli: 前缀 —— CLI 与远程 MCP 现在都是 featured: 前缀');
assert.match(market, /function bareCliId[\s\S]{0,200}featured:/,
  'bareCliId 必须从 featured: 前缀剥出裸 id（后端 CLI 接口收裸 id）');

  // A. 合并后的 featured.rs 承载 CLI 执行面，「零体积红线」已按用户拍板整体删除
  //    （见上方 E 段的 cliProd 断言：仍禁止内嵌任何二进制/资源）。
  assert.match(feat, /"type": "streamable_http"/, '精选条目必须是远程 MCP（streamable_http）');
  // 远程 MCP 的 detail 仍必须是 oauth；CLI 的 detail 仍必须是空 server_config。
  assert.match(feat, /"authType": "oauth"/, '远程 MCP 条目 auth 必须是 oauth');
  assert.match(feat, /"server_config": \[\]/, 'CLI 条目 detail 必须返回空 server_config（不落 mcpServers）');
  // B. install 零分叉：不得出现精选专用安装分支。
  assert.ok(!/featured_install|install_featured/.test(api), '不得另造精选专用 install（必须复用 mcp_market_install）');
  assert.match(api, /attach_catalog_meta\(&data, &body\.id, &mut entries\)/, '精选条目也必须经 attach_catalog_meta 落 marketId');
  // C. 禁止 issuer 硬编码回落（PRM 是授权服务器信息的唯一来源）。
  // 只钉执行面：结构体字段 + detail() 写入；模块文档/测试里提到该 key 来说明「不得出现」是允许的。
  assert.ok(!/pub auth_issuer: /.test(feat), 'featured.rs 不得再有 auth_issuer 字段');
  assert.ok(!/auth\["authorizationServerIssuer"\]/.test(feat), 'featured.rs detail() 不得写 authorizationServerIssuer');
  assert.ok(!/authorizationServerIssuer/.test(st), 'settings_api::sanitize_auth_decl 不得放行 authorizationServerIssuer');
  assert.ok(!/authorizationServerIssuer|auth_issuer/.test(aa), 'mcp_auth_api::auth_spec_for 不得读 issuer');
  assert.ok(!/pub auth_issuer: String|discover_authorization_server|reason\.contains\("404"\)/.test(auth), 'auth.rs 不得复活 PRM 404 → issuer 回落');
  assert.match(auth, /fetch_protected_resource_metadata\(&client, &server_url, &resource, &challenge\)/, '浏览器/设备流都必须走标准 PRM 发现');
  // D. 前端四源 + 复用同一管线。
  VARIANTS.forEach(v => {
    const sk = read(path.join(v.base, 'js', 'app-skills.js'));
    assert.match(sk, /CONN_SOURCES = \['featured', 'modelscope', 'tencent', 'smithery'\]/,
      v.tag + ': CONN_SOURCES 四源漂移');
    assert.match(sk, /featured: '精选'/, v.tag + ': 缺 featured tab 兜底标签');
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.ok(!/featuredCard|renderFeatured|featured-grid/.test(mk), v.tag + ': 不得另造精选专用渲染（必须复用 cards/showDetail/install）');
    assert.match(mk, /detail_by_id|API\.detail \+ '\?id=' \+ encodeURIComponent\(id\)/, v.tag + ': 详情必须走统一 detail 端点');
  });
});
test('⑳ 卡片图标底色必须走主题令牌（禁写死白，暗色透明图标不可见问题留档）', () => {
  VARIANTS.forEach(v => {
    const raw = read(path.join(v.base, 'css', 'mcp-market.css'));
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    // 图标 <img> 底色不得写死白：mcp-market.css 契约禁 background:#fff（⑩），
    // 必须走 --bg-input-box 随主题切换。此前实现写 var(--bg-card) 而注释声称
    // 「白底垫透明横幅」，注释与实现不符——此处钉死走令牌且不许回退。
    assert.match(css, /\.mcp-market-logo-ph img\s*\{[^}]*background:\s*var\(--bg-input-box\)/,
      v.tag + ': 图标底色必须走 --bg-input-box 主题令牌');
  });
});

/* ===== ㊲ 2026-12-06 第二轮：用户报「手机上都授权了，但一直停留在授权页面」 =====
 *
 * 第一轮把扫码改回应用内弹框后，用户仍然卡住。真因**不是**集成问题，而是前端
 * 三条非 done 出口都不收口（code review 逐条钉死）：
 *
 *  1. error / 轮询超时 / `api()` 抛异常 → 只 throw 出 connectCliConnector，
 *     `install()` 的 catch 只弹 toast，**扫码弹框原样留在屏幕上**；
 *  2. 更致命：这些路径都把 `state.cliAuthId` 清空了，于是 bindModalOnce 里
 *     `if (state.cliAuthId)` 为假 → ×/取消按钮**直接 return，连 closeDetail 都
 *     不执行** → 弹框变成关不掉的死窗，用户只能重启应用；
 *  3. 前端轮询预算写死 600s，而内核授权超时是 900s —— 前端先超时并 POST
 *     /cancel 杀掉还在等扫码的厂商 CLI，用户扫完了也被判「授权超时」。
 *
 * 下面这些断言锁住修法，任何一条被回退，用户报障原样复现。
 */
test('㊲ CLI 授权流：所有出口必须收口关弹框（用户报「一直停留在授权页面」的真因）', () => {
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));

    // 1. connectCliConnector 必须有 finally 统一收口。
    const fn = mk.match(/async function connectCliConnector\([\s\S]*?\n  \}/);
    assert.ok(fn, v.tag + ': 无法定位 connectCliConnector 函数体');
    const body = fn[0];
    assert.match(body, /finally\s*\{/,
      v.tag + ': connectCliConnector 必须有 finally —— 否则 error/超时/异常路径不关弹框，用户被永久锁死在授权页');
    const fin = body.match(/finally\s*\{[\s\S]*?\n    \}/);
    assert.ok(fin, v.tag + ': 无法定位 finally 块');
    const finBody = fin[0];
    assert.match(finBody, /closeCliQrModal\(id\)/,
      v.tag + ': finally 里必须真的关掉扫码弹框（并传 id，不读 state）');
    assert.match(finBody, /state\.cliAuthId\s*=\s*''/,
      v.tag + ': cliAuthId 必须在 finally 里清空（与弹框关闭同一收口）');
    // 顺序守护：closeCliQrModal(id) 必须在清空 cliAuthId **之前**调用。
    // 清空后再读 state.cliAuthId 只能拿到空串。
    const closeAt = finBody.indexOf('closeCliQrModal');
    const clearAt = finBody.indexOf("state.cliAuthId = ''");
    assert.ok(closeAt >= 0 && clearAt >= 0 && closeAt < clearAt,
      v.tag + ': finally 里必须先 closeCliQrModal(id) 再清空 cliAuthId（反序会拿到空串）');
    // 第三轮：失败态弹框必须**保留**（catch 刚画的带重试按钮的错误卡）。
    assert.match(finBody, /!errorShown[\s\S]{0,40}closeCliQrModal/,
      v.tag + ': finally 关窗必须排除失败态 —— 否则会把 catch 刚画的「原因+重试」错误卡一起关掉');
    // 只有当前代际才允许收口，作废流不得碰弹框。
    assert.match(finBody, /mySeq\s*===\s*cliSeqOf\(id\)/,
      v.tag + ': finally 必须只在「仍持有当前代际」时收口，否则旧流会关掉新流的弹框');

    // 2. ×/取消按钮在「无在途会话」时也必须能关窗（旧实现直接 return = 死窗）。
    const modalHandler = mk.match(/modal\.addEventListener\('click', function \(e\) \{[\s\S]*?\n    \}\);/);
    assert.ok(modalHandler, v.tag + ': 无法定位弹框委托监听');
    const mh = modalHandler[0];
    assert.match(mh, /cliCancel[\s\S]{0,300}closeCliQrModal\(/,
      v.tag + ': ×/取消在无在途会话时必须关窗 —— 旧实现 cliAuthId 为空时直接 return，弹框关不掉');
    assert.ok(!/if \(cliCancel \|\| e\.target === modal && state\.cliAuthId\) \{[\s\S]{0,120}if \(state\.cliAuthId\) cancelCliConnector\(state\.cliAuthId\);\s*return;/.test(mh),
      v.tag + ': 不得回退成「cliAuthId 为空则什么都不做」的死窗写法');

    // 3. 关窗与取消必须分开：无在途会话时不该再发 cancel（会抹掉内核的真实错误原因）。
    assert.match(mk, /function closeCliQrModal\(id\)/,
      v.tag + ': 缺 closeCliQrModal(id)（纯关窗，不发 cancel）');
    // closeCliQrModal 绝不能读 state.cliAuthId（调用前已被清空 → 拿到空串）。
    const closeFn = mk.match(/function closeCliQrModal\([\s\S]*?\n  \}/);
    assert.ok(closeFn, v.tag + ': 无法定位 closeCliQrModal 函数体');
    assert.ok(!/state\.cliAuthId/.test(closeFn[0]),
      v.tag + ': closeCliQrModal 不得读 state.cliAuthId（finally 里已先清空，读它只能拿到空串，按钮永远复位不了）');
    assert.match(mk, /async function cancelCliConnector\(/,
      v.tag + ': 缺 cancelCliConnector（真取消内核会话 + 杀进程树）');

    // 4. 内核会话消失（disconnect 移除 → idle 且无 URL）不得被当成「进行中」空转。
    assert.match(mk, /function pollCliOnce\(/, v.tag + ': 缺 pollCliOnce');
    assert.match(mk, /phase === 'idle' && !st\.authorizationUrl/,
      v.tag + ': 会话消失必须判失败，不得无限空转到超时');

    // 5. 兜底链接必须用活键 cli_open_ext，不得用死键 cli_open_browser。
    assert.match(mk, /m\('cli_open_ext'/,
      v.tag + ': 兜底链接必须走 cli_open_ext（cli_open_browser 是已下线的死键，12 语种会回落成硬编码中文）');
    assert.ok(!/m\('cli_open_browser'/.test(mk),
      v.tag + ': 不得复活死键 cli_open_browser');
  });
});

test('㊳ 前后端超时契约：前端轮询预算必须大于内核最坏耗时', () => {
  const cli = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'featured.rs'));
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    assert.match(mk, /var CLI_POLL_BUDGET_MS\s*=/,
      v.tag + ': 缺 CLI_POLL_BUDGET_MS（轮询预算必须是显式常量，不得散落成魔法数）');
    const m = mk.match(/var CLI_POLL_BUDGET_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/);
    assert.ok(m, v.tag + ': CLI_POLL_BUDGET_MS 必须写成 分钟*60*1000 的可读形状');
    const minutes = Number(m[1]);
    // 内核最坏 = 2 个 registry 回退 × 600s + 授权 900s + 校验 60s = 2160s。
    // ⚠ 上一版这里按「单次 600s」算成 1560s，而内核实际会顺序试两个源 ——
    // 30 分钟预算小于真实最坏 36 分钟，前端会先超时误杀正在等扫码的会话。
    assert.ok(minutes * 60 > 2 * 600 + 900 + 60,
      v.tag + ': 前端轮询预算 ' + minutes + ' 分钟必须大于内核最坏 36 分钟（装包 2×600 + 授权 900 + 校验 60），否则前端先超时误杀内核会话');
    assert.ok(!/10 \* 60 \* 1000/.test(mk),
      v.tag + ': 不得回退成写死的 10 分钟（比内核授权超时 900s 还短）');
  });
  // 内核侧必须导出最坏耗时常量与前端预算分钟数，并自测（双向钉住，两处数字不许漂移）。
  assert.match(cli, /pub const CLI_FLOW_WORST_CASE_SECS/,
    '内核必须导出 CLI_FLOW_WORST_CASE_SECS，前后端超时契约要有单一真源');
  assert.match(cli, /pub const FRONTEND_POLL_BUDGET_MINS/,
    '内核必须导出 FRONTEND_POLL_BUDGET_MINS，前端分钟数要与它一致（两处各写数字必然漂移）');
  assert.match(cli, /fn frontend_poll_budget_must_exceed_core_worst_case/,
    '内核必须自测「前端预算 > 内核最坏」，否则契约只靠前端注释约束不住');
  assert.match(cli, /NPM_INSTALL_MAX_ATTEMPTS \* NPM_INSTALL_TIMEOUT_SECS/,
    '最坏耗时必须按「源尝试次数 × 单次超时」算，否则加一个源就悄悄超预算且无测试报警');
  // 前端分钟数必须与内核常量**逐字一致**（漂移即红灯）。
  const coreMins = cli.match(/pub const FRONTEND_POLL_BUDGET_MINS:\s*u64\s*=\s*(\d+)/);
  assert.ok(coreMins, '无法解析内核 FRONTEND_POLL_BUDGET_MINS');
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    const feMins = mk.match(/var CLI_POLL_BUDGET_MS\s*=\s*(\d+)\s*\*\s*60\s*\*\s*1000/);
    assert.equal(Number(feMins[1]), Number(coreMins[1]),
      v.tag + ': 前端预算分钟数 ' + feMins[1] + ' 与内核 FRONTEND_POLL_BUDGET_MINS ' + coreMins[1] +
      ' 不一致 —— 两处数字漂移会让超时契约静默失效');
  });
});

/**
 * 2026-12-06 第三轮 codereview 新增护栏。
 *
 * 第二轮只修了「弹框关不掉」，但把**并发与取消语义**整体漏掉了。真实缺陷：
 *
 *  1. **取消不中止轮询**：旧 `cancelCliConnector` 只清 `state.cliAuthId`，在途的
 *     `while` 循环照常每秒轮询 —— 用户点了取消，稍后内核走到 `done` 仍会弹
 *     「已连接」成功 toast（界面与用户意图相反），甚至把失败态弹框盖掉。
 *  2. **取消被当成失败**：取消后内核会话变 idle，旧循环撞上 `pollCliOnce` 的
 *     「会话消失」分支 throw，用户取消后反而看到红色「连接失败」。
 *  3. **装包 toast 每秒刷屏**：`if (!modalShown && phase === 'installing')` 在
 *     整个装包期（钉钉 141MB，几分钟）每秒弹一次，几百个 toast。
 *  4. **点遮罩不发 cancel**：委托监听第一行就是 `e.target === modal → closeDetail()`，
 *     点遮罩关掉扫码窗**不会**取消内核会话，后台 npm / 等扫码的 CLI 继续跑并持有
 *     profile 锁，再点连接就是两个 npm 写同一 prefix。
 *  5. **失败后无处重试**：失败只弹 toast 且弹框已关，用户得自己回忆去哪张卡片重试。
 *  6. **两个流抢一个弹框**：取消后立刻点别的连接器，两个 while 同时写 DOM。
 *  7. **旧流 finally 抹掉新流锁**：CLI 是「取消→立刻重试」的典型场景，旧 install()
 *     的 finally 无条件 setInstalling(false)，把新一轮刚上的锁抹掉。
 *  8. **代际号必须按 id 分桶**：全局一个号会让「取消企微」连带作废正在进行的钉钉流。
 */
test('㊵ CLI 授权流并发与取消语义（第三轮 codereview：8 个真实缺陷）', () => {
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));

    // ① 代际号必须**按 id 分桶**（全局号会跨连接器误杀）。
    assert.match(mk, /var cliFlowSeq\s*=\s*\{\}/,
      v.tag + ': 代际号必须按 id 分桶 —— 全局一个号会让「取消企微」连带作废正在进行的钉钉流');
    assert.match(mk, /function cliSeqOf\(id\)/,
      v.tag + ': 缺 cliSeqOf(id) 读取器');
    assert.ok(!/mySeq\s*!==\s*cliFlowSeq\b/.test(mk),
      v.tag + ': 不得把 mySeq 与全局 cliFlowSeq 直接比较（必须走 cliSeqOf(id)）');
    assert.ok(!/mySeq\s*===\s*cliFlowSeq\b/.test(mk),
      v.tag + ': 不得把 mySeq 与全局 cliFlowSeq 直接比较（必须走 cliSeqOf(id)）');

    // ② 作废检查必须在**每一轮轮询**做（sleep 之后 + await 之后 + 写 DOM 之前）。
    const flow = mk.match(/async function connectCliConnector\([\s\S]*?\n  \}/);
    assert.ok(flow, v.tag + ': 无法定位 connectCliConnector');
    const body = flow[0];
    const guardCount = (body.match(/mySeq\s*!==\s*cliSeqOf\(id\)/g) || []).length;
    assert.ok(guardCount >= 3,
      v.tag + ': 作废检查至少 3 处（sleep 后 / 轮询后 / 刷新后），实际 ' + guardCount +
      ' —— 少了会让被取消的流继续弹「已连接」或覆盖新流的二维码');
    // ③ 作废流必须**静默**退出，不得弹错误（用户取消 ≠ 失败）。
    assert.match(body, /catch[\s\S]{0,200}mySeq\s*!==\s*cliSeqOf\(id\)[\s\S]{0,80}return false/,
      v.tag + ': catch 里必须先判作废再决定是否报错 —— 否则用户取消后会看到红色「连接失败」');

    // ④ 装包/授权阶段**不弹 toast**，进度文案一律写进弹窗（2026-12-07 用户报障
    //    「一直显示『正在下载连接器运行环境』，没进度，我本机明明有 Node」）。
    //    旧实现开窗时把文案写死成「正在下载连接器运行环境…」，整段流程再也不更新，
    //    用户完全看不出「npm 已装完、正在等扫码」。现在：开窗只写「正在连接…」，
    //    每轮轮询用内核 message 覆盖 #mcpCliPhase，message 为空时按 phase 兜底。
    assert.doesNotMatch(mk, /installingToastShown/,
      v.tag + ': 装包进度不得再走 toast（toast 会消失、且与弹窗文案脱节）；进度必须写进弹窗');
    const connectBody4 = body.slice(body.indexOf('async function connectCliConnector('));
    assert.match(connectBody4, /if \(st && st\.message\) setCliPhaseText\(st\.message\)/,
      v.tag + ': 每轮轮询必须把内核 message 写进弹窗 —— 否则文案永远停在开窗那句写死的话');
    assert.match(connectBody4, /cliPhaseFallbackText\(phase\)/,
      v.tag + ': 内核 message 为空时必须按 phase 给兜底文案（不能留空）');
    assert.doesNotMatch(connectBody4, /cli_installing[\s\S]{0,40}正在下载连接器运行环境/,
      v.tag + ': 开窗文案不得写死「正在下载连接器运行环境」（本机有 Node 时是误导）');
    // 2026-12-08 codereview：else 分支曾写 `setCliPhaseText((st && st.message) || '')`，
    // 内核 message 为空的瞬间会把上面刚写好的兜底文案抹成空白。必须按 phase 兜底。
    assert.doesNotMatch(connectBody4, /setCliPhaseText\(\(st && st\.message\) \|\| ''\)/,
      v.tag + ': message 为空时不得写空串抹掉兜底文案（弹窗正文会瞬间空白）');
    assert.match(connectBody4, /setCliPhaseText\(\(st && st\.message\) \|\| cliPhaseFallbackText\(phase\)\)/,
      v.tag + ': else 分支同样必须按 phase 兜底（与 message 分支同一口径）');

    // ⑤ 失败态必须留在弹框里并给出「重试」，不能只剩一个 toast。
    assert.match(mk, /function showCliErrorModal\(/,
      v.tag + ': 缺 showCliErrorModal（失败要显示真实原因 + 重试入口，而不是关窗后只剩 toast）');
    assert.match(mk, /data-cli-retry/,
      v.tag + ': 失败态必须有重试按钮（扫码失败绝大多数重扫一次就好）');
    assert.match(mk, /cli_failed_reason/,
      v.tag + ': 失败态必须显示**真实原因**（二维码过期/拒绝/npm 失败），不能只有一句无占位符的「连接失败」');

    // ⑥ 点遮罩 / × / 取消 必须**真的**取消内核会话，且必须先于通用 data-close 判定。
    const modalHandler = mk.match(/modal\.addEventListener\('click', function \(e\) \{[\s\S]*?\n    \}\);/);
    assert.ok(modalHandler, v.tag + ': 无法定位弹框委托监听');
    const mh = modalHandler[0];
    const cliCancelAt = mh.indexOf('data-cli-cancel');
    const genericCloseAt = mh.indexOf("e.target.closest('[data-close]')");
    assert.ok(cliCancelAt >= 0 && genericCloseAt >= 0 && cliCancelAt < genericCloseAt,
      v.tag + ': CLI 取消判定必须**先于**通用 data-close —— 否则点遮罩只关窗不发 cancel，后台 npm 继续跑并持有 profile 锁');
    assert.match(mh, /e\.target === modal && state\.cliAuthId[\s\S]{0,80}cancelCliConnector/,
      v.tag + ': 点遮罩必须取消在途会话（不能只关窗）');

    // ⑦ cancelCliConnector 必须作废轮询，且 await 之后复查代际再复位锁。
    //    ⚠ 2026-12-10 真因：旧断言钉的是**手段**（`++cliFlowSeq[id]`），而那个手段
    //    恰恰是故障本身（`++undefined` → NaN）。改钉**意图**（走 nextCliSeq 唯一入口）。
    const cancel = mk.match(/async function cancelCliConnector\([\s\S]*?\n  \}/);
    assert.ok(cancel, v.tag + ': 无法定位 cancelCliConnector');
    assert.match(cancel[0], /mySeq\s*=\s*nextCliSeq\(id\)/,
      v.tag + ': 取消必须作废在途轮询（否则内核走到 done 仍会弹「已连接」）');
    assert.match(cancel[0], /cliSeqOf\(id\)\s*===\s*mySeq[\s\S]{0,60}setInstalling/,
      v.tag + ': cancel 的 await 之后必须复查代际再复位锁 —— 否则「取消→立刻重试」会抹掉新一轮的锁');

    // ⑧ install() 必须用令牌守卫复位锁（防旧流 finally 抹掉新流锁）。
    const install = mk.match(/async function install\(id, env\)[\s\S]*?\n  \}/);
    assert.ok(install, v.tag + ': 无法定位 install');
    assert.match(install[0], /installing\[id\]\s*===\s*myLock[\s\S]{0,40}setInstalling\(id, false\)/,
      v.tag + ': install 的 finally 必须用 myLock 令牌守卫，否则旧流会把新一轮的锁抹掉（界面可点、内存锁空）');
    // 令牌必须在 setInstalling(true) **之后**落（否则被它覆盖，锁永久卡住）。
    const setAt = install[0].indexOf('setInstalling(id, true)');
    const tokenAt = install[0].indexOf('installing[id] = myLock');
    assert.ok(setAt >= 0 && tokenAt > setAt,
      v.tag + ': myLock 令牌必须在 setInstalling(id,true) 之后落 —— setInstalling 会把 installing[id] 写成 true，先放令牌会被覆盖，锁就永久卡住');
  });
});

/**
 * SKILL.md 是**模型照抄执行**的说明书，内核必须与 `build_command` 的注入集合同源。
 *
 * 2026-12-06 第三轮 codereview 的 P0：内核 `build_command` 注入了
 * `WECOM_CLI_CONFIG_DIR`（企微在 Windows 上忽略 HOME/XDG，不注入它凭据就写进
 * 真实 `~/.config/wecom`），但 `skill_md` 只写 HOME/APPDATA/DWS_*，**漏了它**。
 * 后果：用户扫码成功、界面显示「已连接」，模型那次调用却退回读真实用户目录，
 * 报「未授权」—— 连接器看起来完全不可用，且没有任何报错指向真因。
 */
test('㊶ SKILL.md 必须写明厂商配置目录变量，且内核必须能升级自己发布的技能', () => {
  const cli = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'featured.rs'));
  // 内核自测必须存在（真正跑过 skill_md 断言，而不是只扫字符串）。
  assert.match(cli, /fn skill_md_declares_vendor_config_dir_env/,
    '内核必须自测 SKILL.md 含厂商配置目录变量 —— 模型照抄这段，漏了就读真实用户目录报未授权');
  assert.match(cli, /fn owned_skill_is_upgraded_when_content_changes/,
    '内核必须自测「自己的技能内容变了能升级」—— 旧实现只要 SKILL.md 存在就 return，修好的注入永远写不进已发布的那份');
  // publish_skill_in 不得「文件存在就 return」（那会把 bug 永久固化在已发布技能里）。
  const pub = cli.match(/fn publish_skill_in\([\s\S]*?\n\}/);
  assert.ok(pub, '无法定位 publish_skill_in');
  assert.ok(!/if dir\.join\("SKILL\.md"\)\.is_file\(\)\s*\{\s*\n\s*return Ok\(\(\)\);/.test(pub[0]),
    'publish_skill_in 不得「SKILL.md 存在就 return」：我们自己的技能必须能升级，否则上一版修好的内容永远写不进去');
  // 归属标记判定必须在「是否覆盖」之前（用户自装目录一个字节都不能碰）。
  assert.match(pub[0], /SKILL_OWNER_MARK[\s\S]{0,400}dir\.exists\(\) && !owned/,
    '必须先判归属标记再决定是否跳过 —— 用户自装的同名技能绝不能被覆盖或补标记（补了标记 disconnect 就会删掉它）');
  // 装包必须可取消 + 超时杀树 + 登记 PID。
  assert.match(cli, /fn npm_install_is_cancellable_and_kills_tree/,
    '内核必须自测「装包可取消/超时杀进程树」—— 旧 timeout(cmd.output()) 杀不掉孙进程且完全不响应取消');
  assert.match(cli, /fn pid_slot_is_taken_not_just_read/,
    '内核必须自测「取 PID 先 take 清槽」—— 留着已退出进程的 PID 会被 taskkill 复用误杀无关进程');
});

/**
 * 12 语种必须都有 `cli_failed_reason`（带 {msg} 占位符）。
 *
 * 失败态要显示**真实原因**（二维码过期 / 手机上点了拒绝 / npm 下载失败）。
 * 旧实现只有一个无占位符的 `cli_failed`，用户看到「连接失败」却不知道下一步
 * 该做什么，也看不出是二维码过期还是装包失败。
 */
test('㊷ 失败态文案必须带真实原因（12 语种 cli_failed_reason 含 {msg}）', () => {
  const files = fs.readdirSync(path.join(UI, 'locales')).filter(f => f.endsWith('.json'));
  assert.ok(files.length >= 12, '语言包数量异常: ' + files.length);
  files.forEach(f => {
    const j = JSON.parse(read(path.join(UI, 'locales', f)));
    const mkt = j.settings && j.settings.mcp && j.settings.mcp.market;
    assert.ok(mkt, f + ': 缺 settings.mcp.market');
    assert.equal(typeof mkt.cli_failed_reason, 'string', f + ': 缺 cli_failed_reason');
    assert.ok(mkt.cli_failed_reason.indexOf('{msg}') >= 0,
      f + ': cli_failed_reason 必须含 {msg} 占位符，否则显示不出真实失败原因');
  });
});


test('㊸ 第四轮 codereview：drain 必须读完整个流 / 取消杀树 / Node 判据含 npm / 防线前置 / tick 计时', () => {
  const feat = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'featured.rs'));
  const rt = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'runtime.rs'));
  const api = read(path.join(REPO, 'gourd-work', 'core', 'src', 'server', 'mcp_market_api.rs'));
  // 只扫生产代码段（内核自测用 include_str! 读自身，断言消息里的字面量会让
  // 「禁止出现 X」永远为假 —— 自指死锁）。
  const prod = feat.split('#[cfg(test)]')[0];

  /* P1-3：`take(N).read_to_end()` 读到上限就停、**不再读**，管道无人排空 → 子进程
   * 写满 64KB 缓冲后阻塞在 write，我们卡在 wait()，死锁到 600s/900s 超时。 */
  const takeCalls = prod.split('\n').filter(l => {
    const t = l.trim();
    return !t.startsWith('//') && /\.take\(\s*(?:\d|MAX_COLLECTED_OUTPUT)/.test(t);
  });
  assert.equal(takeCalls.length, 0,
    'drain 不得用 take(N) 截断（会停止排空管道 → 子进程写满缓冲后死锁到超时）：' + takeCalls.join(' | '));
  assert.match(prod, /async fn drain_capped</,
    '必须有 drain_capped：把整个流读完、只保留尾部供诊断');
  assert.match(prod, /drain_capped\(s, MAX_COLLECTED_OUTPUT\)/,
    'npm 的 stdout/stderr 必须走 drain_capped');
  /* 2026-12-07 用户报障「钉钉点了安装一直停在『正在下载连接器运行环境』」：
   * 钉钉 dws 把授权 URL 打到 **stderr**，旧实现 run_cli 只把 stderr 交给
   * drain_capped 当错误尾巴、从不抓 URL → 永远停在 authorizing，900s 超时。
   * 现在 stderr 必须逐行进主循环（与 stdout 同等抓 URL），同时持续排空防死锁。 */
  const runCliForStderr = prod.slice(prod.indexOf('async fn run_cli('));
  const runCliStderrBody = runCliForStderr.slice(0, runCliForStderr.indexOf('\nasync fn ') > 0 ? runCliForStderr.indexOf('\nasync fn ') : runCliForStderr.length);
  assert.match(runCliStderrBody, /Some\(line\) = err_rx\.recv\(\) =>/,
    'run_cli 的 stderr 必须逐行送进主循环 select!（钉钉的授权 URL 只在 stderr）');
  assert.match(runCliStderrBody, /err_rx[\s\S]{0,600}extract_auth_url|absorb\(&line, &mut collected\)[\s\S]{0,200}set_auth_url|absorb_line\(&line, &mut collected, c, mgr\)/,
    'stderr 行必须同样走 extract_auth_url → set_auth_url');
  /* 2026-12-08 codereview：抓 URL 逻辑收敛进 absorb_line 后，护栏必须钉住
   * absorb_line 本身真的抓 URL 并写会话，且 EOF 收尾用 recv_many 逐条处理排队行
   * （旧收尾 `err_rx.recv().await.is_none()` 会把队列里的钉钉 URL 整批丢弃）。 */
  const absorbBody = prod.slice(prod.indexOf('async fn absorb_line('));
  assert.match(absorbBody.slice(0, 1200), /extract_auth_url\(c, line\)[\s\S]{0,200}set_auth_url/,
    'absorb_line 必须抓授权 URL 并写进会话（stdout/stderr 共用这一份逻辑）');
  assert.match(runCliStderrBody, /err_rx\.recv_many\(&mut pending, 64\)/,
    'stdout EOF 后必须 recv_many 把 stderr 排队行逐条处理完（不能只等 channel 关闭丢行）');
  assert.match(runCliStderrBody, /collected\.trim\(\)\.is_empty\(\)[\s\S]{0,200}return Ok\(err_tail\)/,
    'stdout 为空时必须回退 stderr 尾部（钉钉 verify 的 JSON 只在 stderr，否则永远判未授权）');
  assert.match(runCliStderrBody, /append_capped\(&tail, &line\)/,
    'stderr 仍须持续读完并保留尾部（防管道写满死锁 + 失败诊断）');
  assert.match(feat, /fn drain_must_read_whole_stream_not_truncate/,
    '内核必须自测「drain 读完整个流」');

  /* P1-4：run_cli 的取消/超时必须走 kill_registered_tree（清槽 + 杀树）。 */
  const runCli = prod.slice(prod.indexOf('async fn run_cli('));
  const runCliBody = runCli.slice(0, runCli.indexOf('\nasync fn ') > 0 ? runCli.indexOf('\nasync fn ') : runCli.length);
  assert.match(runCliBody, /kill_registered_tree\(pid_slot, Some\(&mut child\)\)/,
    'run_cli 取消/超时必须杀进程树（厂商 CLI fork 的孙进程否则继续持有 profile 锁）');
  assert.ok(!/let _ = child\.kill\(\)\.await;\s*\n\s*if let Ok\(mut g\) = pid_slot\.lock\(\)/.test(runCliBody),
    'run_cli 不得「先清空 PID 槽再只 kill 直接子进程」—— cancel() 事后连补杀树都拿不到 PID');

  /* P1-5：Node 的「已装」判据必须同时要求 npm 启动器，否则「npx.cmd 在、npm.cmd 缺」
   * 的半成品目录会被幂等短路永久当成已安装，CLI 链路永远无法自愈。 */
  assert.match(rt, /fn managed_ready/,
    'runtime 必须有 managed_ready（探针 + Node 的 npm，缺一即重装）');
  assert.match(rt, /fn npm_in/, 'runtime 必须有 npm_in（直接找 npm 启动器，兼容根目录与 bin/）');
  const startBody = rt.slice(rt.indexOf('pub async fn start(self: &Arc<Self>'));
  assert.match(startBody.slice(0, 1200), /managed_ready\(id\)/,
    'RuntimeInstaller::start 的幂等短路必须用 managed_ready，不能只认 marker');
  assert.ok(!/if managed_marker\(id\)\.is_some\(\) \{\s*\n\s*ensure_managed_on_path/.test(rt),
    '幂等短路不得只看 managed_marker（缺 npm.cmd 的目录会被永久当成已安装）');
  assert.match(feat, /crate::mcp::runtime::managed_npm\(\)/,
    'npm_program 必须直接解析 npm，不得从 npx marker 推同目录');

  /* P2-6：cancel()/disconnect() 不得在持有 sessions 锁时同步 taskkill+wait。 */
  const cancelBody = prod.slice(prod.indexOf('pub async fn cancel('));
  const cancelFn = cancelBody.slice(0, cancelBody.indexOf('\n    }') > 0 ? cancelBody.indexOf('\n    }') : cancelBody.length);
  assert.match(cancelFn, /spawn_blocking\(move \|\| kill_process_tree\(pid\)\)/,
    'cancel 的杀树必须放 blocking 池 —— 持锁同步 taskkill+wait 会阻塞 worker 并连带卡住其他连接器');
  assert.match(cancelFn, /let \(pid, handle, token\) = \{/,
    'cancel 必须先取 PID/handle 再释放锁（与 disconnect 同款），不得持锁杀进程');

  /* P2-7：status 的同步 I/O 必须进 blocking 池（「放锁外」不等于不阻塞 worker）。 */
  assert.match(prod, /spawn_blocking\(move \|\| Self::idle_status\(c\)\)/,
    'status() 的同步读盘必须放 blocking 池 —— 旧实现只在锁外调，worker 照样被阻塞');

  /* P2-10：install 的 CLI 防线必须**先于** detail_by_id（裸 id 会打到上游撞名）。 */
  const installBody = api.slice(api.indexOf('pub async fn mcp_market_install('));
  const guardAt = installBody.indexOf('crate::mcp::featured::is_cli_id(&body.id)');
  const detailAt = installBody.indexOf('detail_by_id(&body.id)');
  assert.ok(guardAt >= 0, 'install 必须保留 is_cli_id 防线');
  assert.ok(detailAt >= 0 && guardAt < detailAt,
    'is_cli_id 必须**先于** detail_by_id —— 裸 id 会被打到上游，同名条目会被当 MCP 取回详情，防线形同虚设');

  /* P2-8/P2-9：前端。 */
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));
    const conn = mk.match(/async function connectCliConnector\(id\)[\s\S]*?\n  \}/);
    assert.ok(conn, v.tag + ': 无法定位 connectCliConnector');
    // ⚠ 必须先剥掉注释：本函数里就有两处注释用 `Date.now()` 说明「为什么不能用它」，
    // 朴素 includes 会让这条断言恒假（自指）。
    const connCode = conn[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    assert.ok(!/Date\.now\(\)/.test(connCode),
      v.tag + ': 轮询超时不得用 Date.now() 墙钟 —— 合盖/挂起时定时器暂停而墙钟照走，唤醒后立刻误杀还在等扫码的会话');
    assert.match(conn[0], /while \(ticks < CLI_POLL_TICKS\)/,
      v.tag + ': 必须按累计 tick 计数判超时');
    const ticks = mk.match(/var CLI_POLL_TICKS\s*=\s*Math\.floor\(CLI_POLL_BUDGET_MS\s*\/\s*CLI_POLL_TICK_MS\)/);
    assert.ok(ticks, v.tag + ': CLI_POLL_TICKS 必须由 预算/间隔 推出，两处数字不得各写一份');

    const disc = mk.match(/async function disconnectCliConnector\(id\)[\s\S]*?\n  \}/);
    assert.ok(disc, v.tag + ': 无法定位 disconnectCliConnector');
    assert.match(disc[0], /installing\[id\]\s*===\s*myLock[\s\S]{0,40}setInstalling\(id, false\)/,
      v.tag + ': disconnect 的 finally 必须用 myLock 令牌守卫（与 install 同款），否则「断开期间点连接」会抹掉新一轮的锁');
  });
});

test('㊴ 内核 CLI 流程必须有日志（本次无法定位的直接原因）', () => {
  const cli = read(path.join(REPO, 'gourd-work', 'core', 'src', 'mcp', 'featured.rs'));
  // 关键节点各留一条：装包开始/完成、子进程启动、取消、超时、抓到 URL、校验结果、终态。
  const need = [
    ['开始安装', /\[cli-connector\] \{\} 开始安装/],
    ['安装完成', /\[cli-connector\] \{\} 安装完成/],
    ['子进程启动', /\[cli-connector\] \{\} 执行 /],
    ['取消', /\[cli-connector\] \{\} 已取消/],
    ['命令超时', /\[cli-connector\] \{\} 命令超时/],
    // 2026-12-10 起改为「抓到**新**授权 URL」：只有 URL 真的变了才记一条（去重，
    // 否则 CLI 反复打印同一链接会刷屏并反复起探测 task）。两种措辞都认。
    ['抓到授权 URL', /\[cli-connector\] \{\} 抓到(新)?授权 URL/],
    ['校验结果', /\[cli-connector\] \{\} 授权校验结果/],
    ['流程完成', /\[cli-connector\] \{\} 授权流程完成/],
    ['流程失败', /\[cli-connector\] \{\} 授权流程失败/],
    ['收到取消请求', /\[cli-connector\] \{\} 收到取消请求/],
  ];
  need.forEach(([name, re]) => {
    assert.match(cli, re, '内核 CLI 流程缺「' + name + '」日志 —— 零日志会让「扫码没反应」类报障完全无法定位');
  });
  // 关键节点必须是 info 及以上（debug 在默认配置下看不到，等于没打）。
  const infoCount = (cli.match(/tracing::info!\(\s*"\[cli-connector\]/g) || []).length;
  assert.ok(infoCount >= 5, '至少 5 条 info 级日志（debug 级在默认配置下不可见 = 等于没打），实际 ' + infoCount);
});

test('㊵ 轮询体必须捕获 authorizationUrl，且不得残留调试探针（2026-12-09「完全无法安装/扫码、卡在弹框」真因）', () => {
  /* 真因（实锤，非推测）：上一轮排查时留下的三行 `[PROBE]` console.log 调试探针
   * 未清理就随包发出，其中一行**顶替掉了** `var url = st && st.authorizationUrl;`。
   * 于是每一轮轮询都在 `if (url && ...)` 处抛 `ReferenceError: url is not defined`
   *（文件是 IIFE + 'use strict'，且全局无同名兜底 → 必然抛，不是 undefined）。
   *
   * 后果与用户报障逐条对上：connectCliConnector 的 catch 捕获该异常 → 画失败态
   * 弹框并保留在屏幕上 → 表现就是「一直卡在这个弹框」；而二维码**永远画不出来**
   * （showCliQrModal 一次都没被调到）→「完全无法扫码授权」；流程在第一轮就中断，
   * 连装包/代装 Node 都没走完 → 「完全无法安装」。
   *
   * 关键教训：**这类故障在 40 条契约全绿的情况下照样发版** —— 既有契约只钉了
   * finally 收口、超时预算、并发语义，没有任何一条钉住「轮询体必须真的读到 URL」。
   * 所以这里必须双向钉死：① 捕获行必须在；② 调试探针不得残留。 */
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));

    // ① 整份文件不得残留调试探针（发版前清理是硬约束）。
    assert.ok(!/\[PROBE\]/.test(mk),
      v.tag + ': 残留 [PROBE] 调试探针 —— 上一次就是它顶掉了 url 捕获行导致扫码弹框永不出现');

    // ② 轮询体必须真的捕获 authorizationUrl（少这一行 = ReferenceError = 流程第一轮就死）。
    const fn = mk.match(/async function connectCliConnector\([\s\S]*?\n  \}/);
    assert.ok(fn, v.tag + ': 无法定位 connectCliConnector 函数体');
    assert.match(fn[0], /var\s+url\s*=\s*st\s*&&\s*st\.authorizationUrl/,
      v.tag + ': 轮询体必须保留 `var url = st && st.authorizationUrl;` —— ' +
      '删掉后 `if (url && ...)` 抛 ReferenceError，扫码窗永不出现且失败态弹框留在屏幕上（用户被卡死）');

    // ③ 抓到 URL 必须真的画扫码窗（捕获了但没接线同样是「无法扫码」）。
    assert.match(fn[0], /showCliQrModal\(id,\s*url/,
      v.tag + ': 捕获到 URL 后必须调 showCliQrModal(id, url) 展示二维码');

    // ④ 顺序守护：捕获行必须在**使用**之前（探针顶替位置就在这两行之间）。
    const capAt = fn[0].indexOf('var url = st && st.authorizationUrl');
    const useAt = fn[0].indexOf('showCliQrModal(id, url');
    assert.ok(capAt >= 0 && useAt >= 0 && capAt < useAt,
      v.tag + ': url 捕获必须先于 showCliQrModal 使用');
  });
});

test('㊶ 第五轮 codereview：扫码窗不许重建 iframe / 语言切换不许吃掉 CLI 窗 / cliKindIndex 不许被清空', () => {
  /* 2026-12-09 第二轮 codereview（子代理双路深审 + 主代理逐条复核代码后确认）。
   * 这三条都是「连接器 CLI 完全无法安装 / 扫码、一直卡在弹框」的直接成因：
   *
   * ① **URL 变化时重建整个 innerHTML** → #mcpCliQrFrame 被销毁重建，用户正在扫的
   *    二维码当场作废。内核 `set_auth_url` 明确「记录最新一个」且 absorb_line 对
   *    **每一行** CLI 输出都尝试抓 URL，厂商 CLI 只要重复打印一次链接就会触发。
   *
   * ② **语言切换无条件 showDetail(id)** → 扫码窗/进度窗/失败窗同样是
   *    display='flex' + data-current，showDetail 会把弹框换成详情页：iframe 销毁、
   *    且 state.cliAuthId 残留 → 详情页的 × 是 data-close 只关窗**不发 cancel**，
   *    内核 npm/等扫码进程继续跑并持有 profile 锁。
   *
   * ③ **refreshInstalled 外层 catch 顺带清空 cliKindIndex** → isCliItem() 变 false
   *    → install() 走 MCP 管线 → 后端 400「该连接器是厂商官方 CLI 形态，请通过
   *    连接按钮扫码授权」。用户点的明明就是连接按钮，却看到「完全无法安装」。 */
  VARIANTS.forEach(v => {
    const mk = read(path.join(v.base, 'js', 'app-mcp-market.js'));

    // ① URL 变更只能原地改 iframe 的 src，绝不能重建窗体。
    const fn = mk.match(/async function connectCliConnector\([\s\S]*?\n  \}/);
    assert.ok(fn, v.tag + ': 无法定位 connectCliConnector 函数体');
    /* 2026-12-10 起分支条件多了两条守卫：
     *   `if (url && embeddable !== null && (url !== opened || embeddable !== shownEmbeddable))`
     * ① 探测中（null）时**既不能开 iframe 也不能跳浏览器** —— 飞书授权页
     *    `X-Frame-Options: SAMEORIGIN`，探测完成前就开 iframe 会得到一个白屏禁号
     *    弹框（正是「一直卡在弹框」的成因）。
     * ② 结论**变化**也要重走分支（`embeddable !== shownEmbeddable`）：否则
     *    「URL 没变但结论从 null 变 true」会卡在浏览器态永远不显示二维码。
     * 「窗已开不许重建 iframe」的守卫本身一条都不能松。 */
    const urlBranch = fn[0].match(/if \(url && embeddable !== null && \(url !== opened \|\| embeddable !== shownEmbeddable\)\) \{[\s\S]*?\n        \} else if/);
    assert.ok(urlBranch, v.tag + ': 无法定位 URL 变更分支（必须带 embeddable 守卫）');
    /* showCliQrModal 只能在「窗还没开 / 首次抓 URL / 当前是浏览器态」时调；
     * **iframe 窗已开**时必须走 updateCliQrFrameUrl。钉的是守卫形状：
     * `if (!modalShown || firstTime || browserOpened) { show… } else { update… }`。
     * （不能简单禁掉 showCliQrModal —— 首次开窗本来就该调它。） */
    assert.match(urlBranch[0], /\} else if \(!modalShown \|\| firstTime \|\| browserOpened\) \{\s*(?:\/\/[^\n]*\n\s*)*modalShown = showCliQrModal\(/,
      v.tag + ': showCliQrModal 必须被 `!modalShown || firstTime || browserOpened` 守卫 —— 它会重写 innerHTML ' +
      '销毁 #mcpCliQrFrame，正在扫的二维码当场作废（内核每行输出都可能更新 URL）；' +
      'browserOpened 是唯一允许重画的理由（从浏览器态换回 iframe 态，此时没有正在扫的码）');
    assert.match(urlBranch[0], /\} else \{\s*updateCliQrFrameUrl\(url\);/,
      v.tag + ': iframe 窗已开时 URL 变更必须走 updateCliQrFrameUrl(url) 只改 iframe 的 src');
    /* 不可内嵌（embeddable === false）必须跳系统浏览器，且**只跳一次**
     * （browserOpened 守卫）—— 反复 window.open 会弹一串浏览器标签。 */
    assert.match(urlBranch[0], /if \(embeddable === false\) \{[\s\S]*?if \(!browserOpened\) \{[\s\S]*?showCliBrowserModal\(/,
      v.tag + ': 授权页不可内嵌时必须走 showCliBrowserModal，且被 browserOpened 守卫（只开一次浏览器）');
    assert.match(urlBranch[0], /updateCliBrowserLink\(url\)/,
      v.tag + ': 浏览器态下 URL 变了只能更新链接，不许重开浏览器标签');
    /* 形态变化必须记到 shownEmbeddable，否则下一轮又会重画（反复销毁 iframe）。 */
    assert.match(urlBranch[0], /shownEmbeddable = embeddable;/,
      v.tag + ': 必须记录当前窗体所依据的结论，否则每轮都重画窗体（反复打断扫码）');
    assert.match(mk, /function updateCliQrFrameUrl\(url\)/,
      v.tag + ': 缺 updateCliQrFrameUrl（只换 src、不重建 innerHTML）');
    const updFn = mk.match(/function updateCliQrFrameUrl\(url\) \{[\s\S]*?\n  \}/);
    assert.ok(updFn, v.tag + ': 无法定位 updateCliQrFrameUrl 函数体');
    assert.ok(!/innerHTML\s*=/.test(updFn[0]),
      v.tag + ': updateCliQrFrameUrl 绝不许写 innerHTML —— 重建就是打断扫码');

    // ② 语言切换必须整段跳过 CLI 窗。
    const i18n = mk.match(/window\.addEventListener\('i18n:localeChanged', function \(\) \{[\s\S]*?\n  \}\);/);
    assert.ok(i18n, v.tag + ': 无法定位 i18n:localeChanged 监听');
    assert.match(i18n[0], /if \(state\.cliAuthId\) return;/,
      v.tag + ': 语言切换必须先判 state.cliAuthId 直接 return —— 否则 showDetail 会把 ' +
      '扫码窗换成详情页、销毁 iframe，且详情页的 × 只关窗不发 cancel（内核进程继续跑）');
    assert.match(i18n[0], /mcpCliSteps/,
      v.tag + ': 还必须挡住失败态/进度态残留的 CLI 骨架（含 #mcpCliSteps），不能重绘成详情页');

    // ③ cliKindIndex 绝不能在外层 catch 里被清空。
    const ri = mk.match(/async function refreshInstalled\(\) \{[\s\S]*?\n  \}/);
    assert.ok(ri, v.tag + ': 无法定位 refreshInstalled 函数体');
    const outerCatch = ri[0].slice(ri[0].lastIndexOf('} catch (_) {'));
    assert.ok(outerCatch.includes('state.installedIndex = {}'),
      v.tag + ': 外层 catch 仍应清空 installedIndex（降级为全部未安装）');
    assert.ok(!outerCatch.includes('state.cliKindIndex'),
      v.tag + ': 外层 catch 绝不许清 cliKindIndex —— 它是 isCliItem() 的唯一分流依据，' +
      '清空后 CLI 卡片会走 MCP 管线并报「请通过连接按钮扫码授权」（用户点的就是连接按钮）');
  });
});

/* ===== ㊶ 代际号自增语义（2026-12-10 真机报障：弹框永远停在初始骨架）=====
 *
 * 用户报障：「连接器一直卡在『正在连接连接器』弹框」。内核侧完全正常
 * （直接打运行中内核的 /web/settings/mcp/cli/status，2 秒就出扫码 URL），
 * 前端却连**一轮** status 轮询都没发 —— 只发出 connect 就静默退出了。
 *
 * 真因（真实页面 + 真实内核实测，非代码推测）：
 *   `var mySeq = ++cliFlowSeq[id]` 首次点击时桶里是 undefined →
 *   `++undefined` === **NaN**（并把 NaN 写回桶里）；
 *   而 `cliSeqOf(id)` 是 `cliFlowSeq[id] || 0`，NaN 是 falsy → 恒返回 **0**。
 *   于是第一轮作废检查 `NaN !== 0` **恒为真** → 流在 1 秒后静默 `return false`，
 *   finally 的 `NaN === 0` 也恒假，连收口都不做 → 弹框永远停在初始骨架。
 *
 * ⚠ 上一轮契约测试**钉的是手段**（断言源码里有 `++cliFlowSeq[id]`），而那个手段
 * 恰恰就是故障本身 —— 这正是「光跑单测发现不了问题」的教科书案例：字符串断言
 * 永远为真，语义从未被执行过。本组测试改为**真正执行**代际号语义。
 */
test('㊶ 代际号自增绝不产生 NaN（真实执行语义，非源码字符串断言）', () => {
  // 与 app-mcp-market.js 的实现同构（被测语义，而非被测写法）。
  const src = read(path.join(UI, 'js', 'app-mcp-market.js'));
  assert.match(src, /function nextCliSeq\(id\)/,
    '必须存在 nextCliSeq(id) —— 代际自增的唯一入口');
  /* ⚠ 只查**可执行代码**：注释里保留着旧写法 `++cliFlowSeq[id]` 作为事故记录，
   * 那是给人看的、不是会被执行的行；把它算进断言会让本测试假红。 */
  const codeOnly = src.split('\n')
    .filter(l => !/^\s*(\/\*|\*|\/\/)/.test(l))
    .join('\n');
  assert.ok(!/\+\+cliFlowSeq\[/.test(codeOnly),
    '可执行代码里禁止对可能 undefined 的桶直接前缀自增：`++undefined` === NaN，会让首轮轮询把自己作废');

  // 把生产实现原样抽出来执行（不是复刻一份，是跑真代码）。
  const cliSeqOfSrc = src.match(/function cliSeqOf\(id\) \{[\s\S]*?\n  \}/)[0];
  const nextCliSeqSrc = src.match(/function nextCliSeq\(id\) \{[\s\S]*?\n  \}/)[0];
  const cliFlowSeq = {};
  // eslint-disable-next-line no-new-func
  const cliSeqOf = new Function('cliFlowSeq', cliSeqOfSrc + '; return cliSeqOf;')(cliFlowSeq);
  // eslint-disable-next-line no-new-func
  const nextCliSeq = new Function('cliFlowSeq', 'cliSeqOf',
    nextCliSeqSrc + '; return nextCliSeq;')(cliFlowSeq, cliSeqOf);

  // ① 首次开流：必须拿到有限正整数，且**不被自己作废**（这正是旧实现的故障点）。
  const mySeq = nextCliSeq('featured:wecom');
  assert.ok(Number.isInteger(mySeq) && mySeq > 0,
    '首次开流的代际号必须是有限正整数，实际 ' + mySeq + '（NaN 就是本轮报障的真因）');
  assert.strictEqual(mySeq, cliSeqOf('featured:wecom'),
    '首次开流后作废检查必须为假（自己不能作废自己）—— 旧实现这里恒为真，流立刻退出');

  // ② 取消作废：老一代必须被识别为作废，新一代必须仍有效。
  const cancelSeq = nextCliSeq('featured:wecom');
  assert.notStrictEqual(mySeq, cancelSeq, '取消必须推进代际（否则在途轮询不会被作废）');
  assert.ok(mySeq !== cliSeqOf('featured:wecom'), '被取消的旧流必须判为作废');
  assert.strictEqual(cancelSeq, cliSeqOf('featured:wecom'), '取消方自己不能被判为作废');

  // ③ 分桶隔离：取消企微不得作废正在进行的钉钉流。
  const dingSeq = nextCliSeq('featured:dingtalk');
  nextCliSeq('featured:wecom');
  assert.strictEqual(dingSeq, cliSeqOf('featured:dingtalk'),
    '代际号必须按 id 分桶 —— 取消企微不能连带作废钉钉流');

  // ④ 桶被污染成 NaN（历史脏数据）后也必须能自愈。
  cliFlowSeq['featured:feishu'] = NaN;
  const recovered = nextCliSeq('featured:feishu');
  assert.ok(Number.isInteger(recovered) && recovered > 0,
    '桶里残留 NaN 时必须自愈为正整数，实际 ' + recovered);
});
