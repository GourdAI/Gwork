/* =============================================================================
 * app-mcp-market.js — 「连接器」页目录（四个内置源：精选 / 魔搭 / 腾讯云 / Smithery）
 *
 * 2026-11 集成 SolonCode v2026.11 连接器市场：新增腾讯云 MCP 广场（SolonCode
 * 默认源）与 Smithery 注册表两个目录源，魔搭保留为默认。源切换与技能页
 * 「已安装/各市场」同构：二级导航 = 已安装 / 精选 / 魔搭 / 腾讯云 / Smithery
 * （app-skills.js renderConnTabs），「广场」这个中间层概念退役。
 * 顶栏「+ 添加服务器」（自定义 MCP）在全部连接器视图可见（用户报障：
 * 广场视图找不到添加自定义 MCP 的入口）。
 *
 * 2026-12 新增 `featured` 精选源：内核 `mcp::featured` 编译期硬编码的
 * 「远程 MCP + OAuth 扫码授权」连接器（腾讯文档 / QQ 邮箱 / 腾讯问卷 /
 * Teambition / Jira / Linear / 天眼查 / 哩布哩布 / 可灵）。用户拍板：
 * * 「精选」概念在本轮**重新启用**，但语义与 2026-11 删除的那个完全不同——
 *   旧的是 admin 远程目录 + 厂商 CLI（要 Node 运行时、要 npm install）；
 *   新的只是一张本地静态表（id/url/issuer/文案），走本文件**一字不改**的
 *   卡片 → showDetail → install() → /auth/state → authQrModal 管线，
 *   安装包与用户磁盘零增量。
 * * 不做后台 JSON 配置，跟内核一起发版。
 * 仍不得复活：自建官方源（official）、厂商 CLI 连接器流程、registry_error 软失败空态。
 *
 * 后端：GET  /web/settings/mcp/market/servers?source=&search=&page=&pageSize=&category=
 *       GET  /web/settings/mcp/market/detail?id=   （源由 id 前缀分流：featured:/tencent:/smithery:）
 *       GET  /web/settings/mcp/market/categories?source=
 *       POST /web/settings/mcp/market/install  {id, env}
 *
 * 分页窗口按源：魔搭 100 条硬窗口；精选本地切片；腾讯云/Smithery 无窗口。
 * 不硬编码任何 Token。
 * ========================================================================== */
(function () {
  'use strict';

  var API = {
    servers: '/web/settings/mcp/market/servers',
    detail: '/web/settings/mcp/market/detail',
    categories: '/web/settings/mcp/market/categories',
    install: '/web/settings/mcp/market/install',
    /* stdio 运行时（uv/Node）检测与代装（2026-11「program not found」报障轮；
     * 同日用户二次拍板「缺少环境就自动安装，交互上只提示正在下载运行环境，
     * 不要再让用户确认点击；运行环境装好并重连成功，整个连接器才算安装
     * 完成」）。链路：缺运行时 → 进度弹窗自动 POST install → status 轮询 →
     * done 后 toggle 重连，全部成功才报安装完成。失败才给重试/关闭。 */
    runtimeCheck: '/web/settings/mcp/runtime/check',
    runtimeInstall: '/web/settings/mcp/runtime/install',
    runtimeStatus: '/web/settings/mcp/runtime/status',
    /* 已落盘连接器名单（与 app-settings-mcp.js loadMcpList 同一端点）。
     * 响应 {code:200, data:[{name, marketId, ...}]}，data 是数组不是对象。 */
    installed: '/web/settings/mcp/servers',
  };

  /* CLI 形态连接器（企微/钉钉/飞书等厂商官方 CLI）：它们**不是 MCP 服务**，
   * detail 的 server_config 是空数组，所以不能走 install → mcpServers 落盘。
   * 走 /web/settings/mcp/cli/connect：内核 npm 装厂商 CLI → CLI 自带扫码授权 →
   * 校验；进度与授权 URL 经 status 轮询，授权 URL 交给用户（浏览器或二维码）。
   * 与运行时代装同一范式：零确认点击，交互上只提示进度。
   * list 供 refreshInstalled 并入「已授权」索引（CLI 不落 settings.json）。 */
  var CLI_API = {
    list: '/web/settings/mcp/cli/list',
    connect: '/web/settings/mcp/cli/connect',
    status: '/web/settings/mcp/cli/status',
    cancel: '/web/settings/mcp/cli/cancel',
    disconnect: '/web/settings/mcp/cli/disconnect',
  };
  /** 是否 CLI 形态条目。
   *
   * ⚠ 2026-12 合并成单一模块后**不得再猜 id 前缀**：CLI 条目与远程 MCP 条目都叫
   * `featured:<id>`，前缀已失去判别力。判据改为后端在列表/详情 JSON 里给出的
   * `kind` 字段（`cli` / `mcp`），与内核 `featured::is_cli_id` 同源。
   *
   * `kind` 从三个来源收集（任一命中即认）：
   *   ① 当前列表页的条目（`state.items`）；
   *   ② 已拉过的详情（`state.detailCache`，深链/重试路径不经过列表）；
   *   ③ `/mcp/cli/list` 的条目（`state.cliKindIndex`）。
   * 全部没有时按**非 CLI** 处理：宁可退回 MCP 安装管线让后端明确报错，也不让
   * 远程 MCP 条目被误当成 CLI 去 npm install。 */
  function isCliItem(id) {
    id = String(id || '');
    if (!id) return false;
    if (state.cliKindIndex && state.cliKindIndex[id]) return true;
    var items = state.items || [];
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      if (it && String(it.id) === id) return String(it.kind) === 'cli';
    }
    var d = state.detailCache && state.detailCache[id];
    if (d) return String(d.kind) === 'cli';
    return false;
  }
  /** CLI 条目的裸 id（后端 CLI 接口收裸 id，不带 `featured:` 前缀）。 */
  function bareCliId(id) {
    id = String(id || '');
    return id.indexOf('featured:') === 0 ? id.slice('featured:'.length) : id;
  }

  /** 卡片 `+` 号安装按钮的图标。与技能卡 .skill-card-add 的 SVG **逐字节一致**
   *  （skills.css:196 / app-skills.js syncInstalledBadges），保证同页两种卡片的
   *  安装入口视觉同源；改这里必须同步改那边，否则形态又开始割裂。 */
  var PLUS_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
    '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>';

  /** 已安装卡片右上角的对勾图标（替换 + 号，disabled 态）。 */
  var CHECK_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<polyline points="20 6 9 17 4 12"/></svg>';

  /** 安装中的圆弧 spinner（2026-11 用户报障「加号在转」）：旧实现直接旋转
   *  PLUS_SVG —— 加号转 45° 看起来是个 ×，且安装 POST 要同步等后端拉起
   *  npx/uvx 完成 MCP 握手（冷启动现下包可达分钟级），干转的加号像卡死。
   *  现改为真正的 loading 圆弧 + title「正在连接…」，语义不再歧义。 */
  var SPINNER_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" ' +
    'stroke="currentColor" stroke-width="2.4" stroke-linecap="round">' +
    '<path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>';

  /* 内置目录源白名单（与后端 normalize_source 同口径）。展示名走
   * settings.mcp.market.source_* 键；未知值一律回落魔搭。
   * `featured` = 内核编译期精选表（远程 MCP + OAuth 扫码授权，见 mcp::featured），
   * 不请求上游；列表/详情/安装全走下面同一套管线，零分叉。 */
  var SOURCES = ['featured', 'modelscope', 'tencent', 'smithery'];

  var state = {
    root: null,
    /* 当前目录源：modelscope（默认）/ tencent / smithery。
     * 列表与分类查询携带 source；详情/安装由 id 前缀分流（后端 source_of_id），
     * 因此 detailCache / installedIndex 的 key 天然跨源不撞。 */
    source: 'modelscope',
    search: '',
    category: '',
    page: 1,
    pageSize: 20,
    total: 0,
    items: [],
    /* 无限滚动（对齐技能市场）：appendSeq 是 loadMore 的代际号——筛选条件一变
     * 就 ++loadSeq，追加响应回来发现代际不符即丢弃。「还有没有下一页」由
     * hasMorePages() 依据 items/page/pageSize 现算，不另存布尔态（防两份状态漂移）。 */
    appendSeq: 0,
    categories: [],
    /* 代际序号：每次 load() 递增。绝不能用布尔锁 `if (loading) return` ——
     * 首屏请求在飞时用户搜索/翻页/切分类会被【静默吞掉】：请求不发出、不渲染、
     * 不报错，上游慢一点就表现为「搜索失效 + 内容加载不出来」。
     * 改为允许并发请求都发出，但只有最新一代（seq === loadSeq）的结果允许写入
     * state 与 render；旧响应（含失败）一律丢弃，避免慢的旧请求覆盖新搜索结果。 */
    loadSeq: 0,
    /* 详情弹窗的代际号。与 loadSeq 同理：showDetail 是异步的，用户连点两张卡
     * 时两个请求都在飞，【慢的旧响应会把弹窗内容改回上一个服务】（2026-11
     * codereview 实测：先点 A(300ms) 再点 B(10ms)，最终弹窗显示 NAME-A）。
     * 只有最新一代允许写 innerHTML / data-current，旧响应一律丢弃。 */
    detailSeq: 0,
    detailCache: {},
    /* 在途的 CLI 扫码授权会话 id（带 `featured:` 前缀，与列表条目同一条 id）；空 = 无。
     * 弹框的 ×/取消/点遮罩据此真的 POST /mcp/cli/cancel 杀进程树，
     * 否则关掉弹框后 npm install / 等扫码的厂商 CLI 仍在后台跑并持有 profile 锁。 */
    cliAuthId: '',
    /* 已安装索引：marketId → true。市场条目的落盘名来自详情 server_config 的
     * mcpServers keys（多为 fetch/time 等通用名，重名安装还会加 -2 后缀），
     * 按名字匹配必然误判；后端 install 落盘 marketId=目录条目 id（非密钥，
     * build_entry 透传、/web/settings/mcp/servers 回传），这里是唯一可靠口径。
     * 拉取失败时保持空索引 = 全部按未安装渲染（静默降级，不拖垮广场加载）。 */
    installedIndex: {},
    /* CLI 条目 kind 索引：marketId（带 `featured:` 前缀）→ true。
     * 由 /mcp/cli/list 填充，是 isCliItem 在「条目不在当前列表页、详情也没拉过」
     * （深链 / 断开后重连 / 重试）时的兜底判据。与 installedIndex 同一次请求拿到。 */
    cliKindIndex: {},
  };

  /** CLI 扫码轮询总预算（毫秒）。
   *
   * 必须**严格大于**内核侧的最坏耗时，否则前端先超时 → 发 cancel 杀掉还在等
   * 扫码的厂商 CLI，用户明明扫完了也不算成功（假失败）。
   * 内核最坏 = **代装 Node 运行时 900s**（本机无 Node 时串行在装包之前）
   * + 装包（**2 个 registry 回退** × `NPM_INSTALL_TIMEOUT_SECS` 600s）
   * + 授权 900s（`CLI_AUTH_TIMEOUT_SECS`）+ 校验 60s（`CLI_VERIFY_TIMEOUT_SECS`）
   * = 3060s（51 分钟）。
   *
   * ⚠ 旧实现写死 600s（10 分钟），比内核授权超时还短 300s；上一轮改成 30 分钟
   * **仍然不够** —— 内核会顺序试两个源（镜像 + 官方），真实最坏是 2160s 而不是
   * 1560s。现在取 60 分钟，与内核 `FRONTEND_POLL_BUDGET_MINS` 同一个数字
   * （内核契约测试反向钉住，两处漂移立刻红灯）。 */
  var CLI_POLL_BUDGET_MS = 60 * 60 * 1000;
  /** 轮询间隔（毫秒）。 */
  var CLI_POLL_TICK_MS = 1000;
  /* 轮询轮数 = 预算 / 间隔。超时判据用**轮数**而非墙钟（见 connectCliConnector
   * 的 P2-9 说明）：定时器在合盖/挂起时暂停而 Date.now() 照走，用墙钟会在唤醒后
   * 立刻误杀还在等扫码的内核会话。契约测试钉住「预算 = 轮数 × 间隔」，改一处
   * 必须同步另一处，否则超时契约静默失效。 */
  var CLI_POLL_TICKS = Math.floor(CLI_POLL_BUDGET_MS / CLI_POLL_TICK_MS);

  function t(key, fallback, params) {
    try {
      var v = (window.GourdI18n && window.GourdI18n.t) ? window.GourdI18n.t(key, params) : null;
      if (v && v !== key) return v;
    } catch (_) { /* 语言包未就绪时走兜底 */ }
    return fallback;
  }
  function m(key, fallback, params) {
    return t('settings.mcp.market.' + key, fallback, params);
  }

  /** 带 {占位符} 的错误文案。GourdI18n.t 支持第二参 params（app-i18n.js
   *  formatMessage：对象分支按 `{k}` 字面量切分替换，不拼正则）。
   *  i18n 未就绪 / 键缺失时回落 fallback，并把 {msg} 就地替换成真实错误，
   *  绝不让占位符字面量漏到界面上。 */
  function tMsg(key, fallback, msg) {
    try {
      var v = (window.GourdI18n && window.GourdI18n.t)
        ? window.GourdI18n.t('settings.mcp.market.' + key, { msg: msg }) : null;
      if (v && v.indexOf('settings.mcp.market.') !== 0 && v.indexOf('{msg}') < 0) return v;
    } catch (_) { /* 语言包未就绪走兜底 */ }
    return String(fallback).replace('{msg}', String(msg == null ? '' : msg));
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function toast(msg, type) {
    if (window.showToast) window.showToast(msg, type || 'info');
    else console.log('[mcp-market] ' + msg);
  }
  function shortNum(n) {
    n = Number(n) || 0;
    if (n >= 1000000) return (n / 1000000).toFixed(1) + 'm';
    if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
    return String(n);
  }
  /** 目录图标地址。两种来源，必须分开处理：
   *
   *  1. **内置图标**（精选连接器）：内核 `mcp::featured` 给的是 `img/connectors/…`
   *     这种**相对 UI 资源路径**。它随安装包分发，必须**直接**用页面相对地址加载——
   *     走内核 `/web/settings/skills/icon` 代理会被 SSRF 门禁拒（只放行 http(s)
   *     且逐跳校验 host），必然 404。
   *  2. **远程图标**（魔搭 / 腾讯云 / Smithery）：经内核代理加载。腾讯云 CDN 有
   *     Referer 防盗链、Smithery 图标在境外域名，WebView 直连 <img> 常 403/超时。
   *     内核 fetch_icon 逐跳校验 scheme/host 并带回 image/* Content-Type。
   *
   *  内置图标判定用前缀而非「是否 http 开头」：写错成 `https://img/connectors/x.png`
   *  这类半截地址时应当照常走代理（然后 404 露出字母底），而不是被误当成本地路径
   *  拼出错误 URL。 */
  function iconSrc(url) {
    if (!url) return '';
    if (url.indexOf('img/') === 0) return url;
    var path = '/web/settings/skills/icon?url=' + encodeURIComponent(url);
    return (typeof window.__gworkApiUrl === 'function') ? window.__gworkApiUrl(path) : path;
  }
  /** 兼容旧调用点（均为远程图标场景）。 */
  function proxyIcon(url) { return iconSrc(url); }
  function isZh() {
    return !!(window.GourdI18n && window.GourdI18n.getLocale &&
      /^zh/i.test(window.GourdI18n.getLocale() || ''));
  }
  // 上游 locales.zh / locales.en 优先级最高，中文界面优先中文。
  function pickText(item, field) {
    var loc = item && item.locales;
    if (loc) {
      var pick = isZh() ? (loc.zh || loc['zh-CN'] || loc.en) : (loc.en || loc.zh || loc['zh-CN']);
      if (pick && pick[field]) return pick[field];
    }
    if (!item) return '';
    return item['chinese_name'] && field === 'name' ? item['chinese_name'] : (item[field] || '');
  }

  /** readme 本地化选取：实测上游中文正文在 locales.zh.readme、英文在 locales.en.readme，
   *  顶层 readme 也有内容但不含语言选择。中文界面优先中文正文，缺省回退顶层。 */
  function pickReadme(d) {
    var loc = d && d.locales;
    if (loc) {
      var primary = isZh() ? (loc.zh || loc['zh-CN'] || loc.en) : (loc.en || loc.zh || loc['zh-CN']);
      if (primary && primary.readme) return String(primary.readme);
    }
    return String((d && d.readme) || '');
  }

  /**
   * 上游 readme 是 Markdown 原文，实测混有大量 HTML table（<table>/<col>/<span>）
   * 且近 5 万字符。旧版整段塞进 <pre> 且 slice(1200)，既显示一堆标签源码、
   * 又截出半截标签 —— 用户报「详情页面显示有问题」。
   *
   * 安全策略：先把 HTML 标签整体剥离（在 esc 之前），再对纯文本逐行做**轻量**
   * Markdown 渲染。所有文本都过 esc()，链接 URL 只放行 http(s)（防 javascript: 注入），
   * 图片行跳过（避免一堆外链/base64）。不做完整 Markdown，够用且无 XSS 面。
   */
  function renderReadme(raw) {
    var text = String(raw || '')
      .replace(/<[^>]*>/g, '')                 // 剥离上游 HTML 标签（表格等）
      .replace(/&nbsp;/gi, ' ')
      .replace(/\u00a0/g, ' ')                 // U+00A0 不换行空格 → 普通空格
      .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
      .replace(/\r\n/g, '\n');
    var lines = text.split('\n');
    var out = [];
    /* 当前打开的列表标签名（'ul' | 'ol' | null）。有序/无序必须分开闭合：
     * 若只用一个 inList 布尔，`- a` 后紧跟 `1. b` 会把 <li> 塞进同一个 <ul>，
     * 有序步骤丢掉编号语义。切换到另一种列表时先闭合旧的再开新的。 */
    var listTag = null;
    function closeList() { if (listTag) { out.push('</' + listTag + '>'); listTag = null; } }
    function openList(tag) {
      if (listTag === tag) return;
      closeList();
      out.push('<' + tag + '>');
      listTag = tag;
    }
    function inline(s) {
      var h = esc(s)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        // 链接：仅放行 http(s)，其余原样显示文本，杜绝 javascript:/data: 注入
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
          '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
      return h;
    }
    lines.forEach(function (line) {
      var ln = line.trim();
      if (!ln) { closeList(); return; }
      if (/^!\[.*\]\(.*\)$/.test(ln)) return;             // 图片行跳过
      var h = /^(#{1,4})\s+(.*)$/.exec(ln);
      if (h) { closeList(); out.push('<h' + h[1].length + '>' + inline(h[2]) + '</h' + h[1].length + '>'); return; }
      /* 有序列表 `1. xxx` / `1) xxx`。2026-11 codereview P2-3：此前不支持，
       * `1. first` 被渲染成 <p>1. first</p>（编号变正文、CSS 的 ol 规则永不可达）。
       * readme 里的安装步骤几乎都是有序列表，这是常态而非边角。 */
      var oli = /^\d{1,9}[.)]\s+(.*)$/.exec(ln);
      if (oli) { openList('ol'); out.push('<li>' + inline(oli[1]) + '</li>'); return; }
      var li = /^[-+*]\s+(.*)$/.exec(ln);
      if (li) { openList('ul'); out.push('<li>' + inline(li[1]) + '</li>'); return; }
      closeList();
      out.push('<p>' + inline(ln) + '</p>');
    });
    closeList();
    return out.join('');
  }

  async function api(url, opts) {
    var res = await fetch(url, opts);
    var json = await res.json();
    if (!res.ok || (json && json.code && json.code !== 200)) {
      throw new Error((json && (json.description || json.message)) || ('HTTP ' + res.status));
    }
    return json && json.data !== undefined ? json.data : json;
  }

  function query() {
    var p = new URLSearchParams();
    p.set('source', state.source);
    if (state.search) p.set('search', state.search);
    p.set('page', String(state.page));
    p.set('pageSize', String(state.pageSize));
    if (state.category) p.set('category', state.category);
    return p.toString();
  }

  // ─── 渲染 ────────────────────────────────────────────────────────────────
  function shell() {
    /* 分类 chip 与技能分类栏**同一类名**（.skills-category-chip）：用户拍板
     * 「分类切换的样式按照技能的统一」。旧 .skills-category-chip 是描边胶囊 +
     * accent 实底 active，与技能的「无描边 + bg-hover active」割裂。 */
    var cats = state.categories.map(function (c) {
      var name = (window.GourdI18n && /zh/i.test(window.GourdI18n.getLocale ? window.GourdI18n.getLocale() : '')) ? c.nameZh : (c.name || c.nameZh);
      return '<button type="button" class="skills-category-chip' + (state.category === c.key ? ' active' : '') +
        '" data-cat="' + esc(c.key) + '">' + esc(name || c.nameZh) + '</button>';
    }).join('');
    /* 排版对齐技能市场：壳内不再画标题/搜索/分页三件套。
     * 搜索唯一真源 = 顶栏 #skillsSearchInput（app-skills.js 分派）；
     * 分类 chips 上提到头部固定的 #mcpMarketCatBar（与技能分类栏同一位置、
     * 同一 hscroll 机制），宿主缺失时原地回退，独立嵌入仍可用；
     * 列表无限滚动，底部 #mcpMarketSentinel 交给 IntersectionObserver
     * 触发 loadMore。 */
    var catsBar = document.getElementById('mcpMarketCatBar');
    if (catsBar) catsBar.innerHTML = cats;
    return '' +
      '<div class="mcp-market">' +
      (catsBar ? '' : '  <div class="mcp-market-cats">' + cats + '</div>') +
      '  <div id="mcpMarketGrid" class="mcp-market-grid"></div>' +
      '  <div id="mcpMarketSentinel" class="mcp-market-sentinel"></div>' +
      '</div>';
    /* ⚠ 详情弹窗 #mcpMarketDetail 是 skills.html 里的【持久节点】（.skills-view 直接
     * 子元素、滚动区外），绝不能在这里生成：
     *   ① 生成在 root.innerHTML 内会被每次 render()（翻页/搜索/切分类/语言切换）
     *      整个冲掉 —— 用户「详情页面显示有问题」的直接根因；
     *   ② 会与持久节点形成双 ID；③ 在 overflow-y:auto 的滚动区内 position:fixed
     *      有被裁剪/定位错乱风险。这里只渲染目录，弹窗由 openDetail 单独填充。 */
  }

  /** 分类 key → 当前语言名。列表项的 categories 是真实返回的数组。 */
  function catName(key) {
    var zh = !!(window.GourdI18n && /zh/i.test(window.GourdI18n.getLocale ? window.GourdI18n.getLocale() : ''));
    var c = null;
    for (var i = 0; i < state.categories.length; i++) {
      if (state.categories[i].key === key) { c = state.categories[i]; break; }
    }
    if (!c) return key || '';
    return (zh ? (c.nameZh || c.name) : (c.name || c.nameZh)) || key;
  }

  /** 从详情的 server_config 读第一个 auth 声明的 authType（仅展示用，非密钥）。
   * 兼容扁平 `authType`（后端 normalize 明确支持该形态，只读嵌套会出现
   * 「卡片有徽标、详情无徽标」的不一致）。 */
  function detailAuthKind(d) {
    try {
      var sc = d && d.server_config;
      var servers = sc && sc[0] && sc[0].mcpServers;
      if (!servers) return '';
      for (var k in servers) {
        if (!Object.prototype.hasOwnProperty.call(servers, k)) continue;
        var cfg = servers[k] || {};
        var a = cfg.auth;
        if (a && a.authType) return String(a.authType);
        if (cfg.authType) return String(cfg.authType);
      }
    } catch (_) { /* 形状异常时不画徽标 */ }
    return '';
  }

  /** 后端 AuthKind::parse 的别名表（auth.rs）：目录条目若带别名拼写，
   * 后端按规范形态处理，卡片徽标必须同口径，否则「后端要授权、卡片无徽标」。
   * 注：qrcode_poll/qrcode/qr_poll/scan 一族已随自建官方源下线，后端 AuthKind
   * 把它们归入 None（= 无授权、直接连接），故此处不再识别、徽标也不画——同口径。 */
  function canonicalAuthKind(k) {
    k = String(k || '').trim().toLowerCase();
    if (k === 'oauth' || k === 'oauth2' || k === 'browser' || k === 'login') return 'oauth';
    if (k === 'token' || k === 'static' || k === 'apikey' || k === 'api_key') return 'token';
    return k;
  }

  function cards() {
    var grid = document.getElementById('mcpMarketGrid');
    if (!grid) return;
    if (!state.items.length) {
      grid.innerHTML = '<div class="mcp-market-empty">' + esc(m('empty', '未找到连接器')) + '</div>';
      return;
    }
    grid.innerHTML = state.items.map(function (it) {
      var id = esc(it.id || '');
      /* 默认图标与技能卡同款（用户拍板「连接器没图片要有默认的，和技能一样，
       * 显示名字图片」）：名字前两字母做底，代理 <img> 叠在上面，加载失败
       * onerror 自毁露出字母底——不再是硬编码 "M"，也不是失败后整块消失。 */
      var displayName = pickText(it, 'name') || it.id || 'M';
      var letter = esc(String(displayName).substring(0, 2).toUpperCase());
      var logo = '<div class="mcp-market-logo mcp-market-logo-ph"><span>' + letter + '</span>' +
        (it.logo_url
          ? '<img src="' + esc(proxyIcon(it.logo_url)) + '" alt="" loading="lazy" onerror="this.remove()">'
          : '') +
        '</div>';
      /* 列表接口（PUT /mcp/servers）实测只返回：
       *   id, publisher, name, chinese_name, description, tags, logo_url,
       *   view_count, locales, categories, auth_kind
       * **不含** is_hosted / is_verified —— 那两个字段只在详情接口里有。
       * 所以卡片不画认证 badge（否则永远不显示，是死代码），改画真实存在的
       * categories + 授权形态徽标；is_verified 在详情弹窗显示。 */
      var meta = [];
      if (Array.isArray(it.categories) && it.categories.length) meta.push(esc(catName(it.categories[0])));
      if (it.view_count != null) meta.push(esc(shortNum(it.view_count)));
      /* 授权形态徽标：oauth=登录/扫码授权；token=静态 Token。魔搭条目无 auth
       * 声明则不画。qrcode_poll 一族已随官方源下线（后端归 None），不再画扫码徽标。 */
      var badges = '';
      /* 连接器类型徽标（2026-12-07 用户明令：「连接器不仅仅是 MCP，连接器代表着
       * MCP、CLI 等等，这些都是连接器，别把连接器的定义成 MCP，搞得这么狭隘」）。
       *
       * `kind` 内核早已给出（featured.rs：CLI 条目 'cli'、远程 MCP 'mcp'），前端
       * 却只拿它做过 isCliItem 分流，**从未画到界面上** —— 于是用户看到一个把
       * 企微/钉钉/飞书（CLI）和 MCP 服务混在一起的市场，没有任何视觉区分。
       *
       * 口径：魔搭 / 腾讯云 / Smithery 三个上游源不返回 kind，但它们 100% 是 MCP
       * 服务（market.rs / smithery.rs / tencent.rs 只产 MCP 形态），因此缺 kind
       * 一律按 MCP 渲染，不留空 —— 留空等于默认「MCP」，正是用户抱怨的狭隘口径。 */
      var kind = String(it.kind || 'mcp');
      if (kind === 'cli') {
        badges += '<span class="mcp-market-badge mcp-market-badge-cli">' +
          esc(m('kind_cli', 'CLI')) + '</span>';
      } else {
        badges += '<span class="mcp-market-badge mcp-market-badge-mcp">' +
          esc(m('kind_mcp', 'MCP')) + '</span>';
      }
      var ak = canonicalAuthKind(it.auth_kind);
      if (ak === 'oauth') {
        badges += '<span class="mcp-market-badge mcp-market-badge-oauth">' + esc(m('oauth_badge', '登录/扫码授权')) + '</span>';
      } else if (ak === 'token') {
        badges += '<span class="mcp-market-badge mcp-market-badge-token">' + esc(m('token_badge', 'Token')) + '</span>';
      }
      /* 卡片安装入口与技能卡**同形态**（用户拍板：「和技能安装样式保持一致」）。
       * 技能卡是右上角一个 26px 的 `+` 号图标按钮（.skill-card-add，skills.css:196），
       * 不是文字按钮；此前 MCP 卡放了「详情 / 连接」两个文字按钮，与同页技能卡
       * 形态割裂，且「详情」与「点整卡」语义重复（整卡可点开弹窗）。
       * 现统一为：整卡可点开连接弹窗 + 右上角 `+` 号一键连接（语义等同技能安装）。
       * 图标 SVG 与 skills 的 .skill-card-add 完全一致（同 24 viewBox、同 stroke）。
       *
       * `+` 按钮走 install(id)（无 env）：有必填 env 时 install 会自动转弹窗补填，
       * 不会把空值直接提交给后端。
       *
       * 已安装条目（marketId 命中 installed 索引）：+ 号换成对勾 disabled 态
       * （title=已安装），卡片加 .mcp-market-card-installed 类与徽标（形态参考
       * 技能卡 .skill-card-installed）。整卡仍可点开详情弹窗查看（弹窗主按钮
       * 同为禁用「已安装」态——2026-11 用户拍板：不再放行重复安装出 name-2 副本）。
       *
       * 安装中（installing[id]，内存锁为唯一真源）：cards() 会因追加加载/
       * installed 索引回填反复重建 DOM，安装态必须在**生成时**就按锁渲染
       * （圆弧 spinner + disabled），否则重绘后新按钮丢 installing 态、
       * 界面与内存锁脱节。 */
      var installed = isInstalled(it.id);
      var busy = !!installing[it.id];
      var addLabel = busy ? m('connecting', '正在连接…')
        : installed ? m('installed_badge', '已安装') : m('connect', '连接');
      var addBtn = busy
        ? '<button type="button" class="mcp-market-card-add installing" disabled data-id="' + id +
          '" title="' + esc(addLabel) + '" aria-label="' + esc(addLabel) + '">' + SPINNER_SVG + '</button>'
        : installed
        ? '<button type="button" class="mcp-market-card-add mcp-market-card-installed-check" disabled' +
          ' title="' + esc(addLabel) + '" aria-label="' + esc(addLabel) + '">' + CHECK_SVG + '</button>'
        : '<button type="button" class="mcp-market-card-add" data-act="install" data-id="' + id +
          '" title="' + esc(addLabel) + '" aria-label="' + esc(addLabel) + '">' + PLUS_SVG + '</button>';
      if (installed) {
        badges += '<span class="mcp-market-badge mcp-market-installed-badge">' +
          esc(m('installed_badge', '已安装')) + '</span>';
      }
      return '' +
        '<div class="mcp-market-card' + (installed ? ' mcp-market-card-installed' : '') + '" data-id="' + id + '">' +
        '  <div class="mcp-market-card-top">' + logo +
        '    <div class="mcp-market-card-name">' + esc(pickText(it, 'name') || it.id) + '</div>' +
        '    ' + addBtn +
        '  </div>' +
        '  <div class="mcp-market-card-desc">' + esc(pickText(it, 'description')) + '</div>' +
        '  <div class="mcp-market-card-foot">' +
        '    <span class="mcp-market-meta">' + meta.join(' · ') + '</span>' + badges +
        '  </div>' +
        '</div>';
    }).join('');
  }

  /** 分页窗口按源：魔搭上游硬限制 page*pageSize≤100（钳制必须保留）；
   * 腾讯云（offset 换算跨上游页）与 Smithery（totalPages 250+）无窗口，
   * 以 total_count 驱动。本页不满一律视为无下一页。 */
  function hasMorePages() {
    if (!(state.items.length > 0 && state.items.length >= state.page * state.pageSize)) return false;
    if (state.source === 'modelscope') return state.page * state.pageSize < 100;
    return !state.total || state.items.length < state.total;
  }

  function syncChrome() {
    if (!state.root) return;
    /* 二级导航上的总数徽标已退役（用户拍板「连接器不要显示数量」）。
     * 宿主回调仍在（空实现），这里不再读 DOM、不再回填任何数字。 */
    if (typeof window._mcpMarketReportTotal === 'function') {
      window._mcpMarketReportTotal(state.total);
    }
    var sentinel = document.getElementById('mcpMarketSentinel');
    if (sentinel) {
      var st = state.appending ? 'loading'
        : (state.loadError ? 'error' : (!hasMorePages() && state.items.length ? 'end' : ''));
      sentinel.className = 'mcp-market-sentinel' + (st ? ' ' + st : '');
      sentinel.textContent = st === 'loading' ? t('settings.skills.loading', '加载中…')
        : st === 'error' ? t('settings.skills.load_failed_retry', '加载失败，点击重试')
        : st === 'end' ? t('settings.skills.no_more', '没有更多了') : '';
    }
    var bars = [state.root, document.getElementById('mcpMarketCatBar')];
    bars.forEach(function (bar) {
      if (!bar || !bar.querySelectorAll) return;
      /* 分类 chip 与技能分类栏同类名（.skills-category-chip），样式统一。 */
      bar.querySelectorAll('.skills-category-chip').forEach(function (b) {
        b.classList.toggle('active', b.getAttribute('data-cat') === state.category);
      });
    });
  }

  function render() {
    if (!state.root) return;
    /* 搜索框已迁到持久顶栏（#skillsSearchInput），render() 不再销毁输入框，
     * 「重建后恢复焦点/光标」的补偿逻辑随之退役——结构性消灭，而非继续打补丁。
     * 分类 chips 同理迁到头部持久宿主 #mcpMarketCatBar（shell 内回填）。 */
    state.root.innerHTML = shell();
    cards();
    syncChrome();
    bind();
    observeSentinel();
  }

  /**
   * 挂在宿主 root 上的**委托监听器只能绑一次**。
   *
   * root（#mcpMarketRoot）是 skills.html 里的持久节点，render() 只换它的 innerHTML；
   * innerHTML 替换不会移除 root 自身的监听器。若 bind() 每次 render 都 addEventListener，
   * 第 N 次 load() 后一次点击会命中 N 个监听器：install() 被调用 N 次，
   * 而 mcp_server_add 对重名直接返回 400，用户会看到「已安装」紧跟着
   * 「安装失败：Server name already exists」。
   *
   * 因此委托绑定用 boundRoot 记忆化；search/chip/pager 等**随 innerHTML 重建的节点**
   * 仍然每次重新绑定（旧节点连同旧监听器一起被丢弃，不会泄漏）。
   */
  var boundRoot = null;
  var boundModal = null;

  function bindDelegationOnce(root) {
    if (boundRoot === root) return;
    boundRoot = root;
    root.addEventListener('click', function (e) {
      /* 分类 chip / 底部哨兵与卡片同用一个委托（innerHTML 重建不丢监听）。
       * chips 正常在头部宿主，这里是宿主缺失时的原地回退路径。 */
      var chip = e.target.closest ? e.target.closest('.skills-category-chip') : null;
      if (chip) { setCategory(chip.getAttribute('data-cat') || ''); return; }
      var sentinel = e.target.closest ? e.target.closest('#mcpMarketSentinel') : null;
      if (sentinel) { if (state.loadError) { state.loadError = false; loadMore(); } return; }
      var btn = e.target.closest ? e.target.closest('[data-act]') : null;
      if (btn) {
        var id = btn.getAttribute('data-id');
        if (btn.getAttribute('data-act') === 'detail') showDetail(id);
        else if (btn.getAttribute('data-act') === 'install') install(id);
        return;
      }
      /* 整卡可点：与 WorkBuddy 一致，点卡片任意空白处打开「连接」弹窗。
       * 按钮已在上面 return，不会走到这里（不会误触发二次动作）。 */
      var card = e.target.closest ? e.target.closest('.mcp-market-card') : null;
      if (card) showDetail(card.getAttribute('data-id'));
    });
  }

  /** 弹窗同样是持久节点（skills.html），委托监听也只绑一次，避免 render() 反复累积。 */
  function bindModalOnce() {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal || boundModal === modal) return;
    boundModal = modal;
    modal.addEventListener('click', function (e) {
      /* ⚠ 顺序要紧：CLI 扫码弹框的取消/重试/断开必须**先于**通用 data-close 判定。
       * 旧实现把 `e.target === modal` 放在第一行直接 closeDetail()，于是点遮罩
       * 关闭扫码窗时**不发 cancel**：后台 npm / 等扫码的厂商 CLI 继续跑并持有
       * profile 锁，用户再点连接就是两个 npm 写同一 prefix（内核 cancel 注释里
       * 点名的场景）。现在先判 CLI 专属动作，命中即 return，不落到通用关窗。 */
      var cliCancel = e.target.closest ? e.target.closest('[data-cli-cancel]') : null;
      if (cliCancel) {
        if (state.cliAuthId) cancelCliConnector(state.cliAuthId);
        else closeCliQrModal(modal.getAttribute('data-current'));
        return;
      }
      /* 点遮罩 = 取消在途扫码会话（而不是只关窗）。
       * 无在途会话时（弹框已是失败态）退化成普通关窗。 */
      if (e.target === modal && state.cliAuthId) { cancelCliConnector(state.cliAuthId); return; }
      /* 失败态的「重试」：重开一轮连接流。
       * 走 install(id) 而不是直调 connectCliConnector：它带 installing 锁与
       * isInstalled 兜底，与卡片 `+` 号入口同一条路径，不会出现两条并发流。 */
      var cliRetry = e.target.closest ? e.target.closest('[data-cli-retry]') : null;
      if (cliRetry) {
        var retryId = cliRetry.getAttribute('data-id');
        if (retryId) install(retryId);
        return;
      }
      /* CLI 形态的「断开」：删隔离 profile + 撤下技能，然后刷新卡片。
       * 必须独立于 data-close（那会直接关弹窗而不发请求）。 */
      var disBtn = e.target.closest ? e.target.closest('[data-cli-disconnect]') : null;
      if (disBtn) {
        var did = disBtn.getAttribute('data-id');
        if (did) disconnectCliConnector(did);
        return;
      }
      if (e.target === modal || (e.target.closest && e.target.closest('[data-close]'))) closeDetail();
      if (e.target.closest && e.target.closest('[data-confirm]')) confirmInstall();
      /* 错误态的「重试」：清掉可能已污染的缓存条目后重新拉详情。
       * 必须走 showDetail 而不是直接 api()：它带代际守卫，重试期间用户点了
       * 别的卡片也不会被这次慢响应盖掉。 */
      var retryBtn = e.target.closest ? e.target.closest('[data-retry]') : null;
      if (retryBtn) {
        var rid = retryBtn.getAttribute('data-id');
        delete state.detailCache[rid];
        showDetail(rid);
      }
    });
  }

  function bind() {
    var root = state.root;
    if (!root) return;
    bindDelegationOnce(root);
    /* 弹窗 #mcpMarketDetail 是 skills.html 的持久节点，不再随 render() 重建，
     * 因此委托监听只绑一次（旧版每次 render addEventListener 会累积 N 个监听器）。 */
    bindModalOnce();
    bindHeadOnce();
  }

  /** 筛选统一入口：条件变化 → 重置到第一页重查（代际号自增，在途追加作废）。 */
  function setCategory(cat) {
    if (state.category === cat) return;
    state.category = cat;
    state.page = 1;
    load();
  }

  /* 头部筛选区是 skills.html 的持久节点，委托只绑一次（与 bindDelegationOnce 同口径）。
   * 宿主不在（独立嵌入/测试沙箱）时静默跳过。
   * 2026-11：「精选/已托管」勾选与「目录源 tabs」均已退役 —— 广场只剩魔搭
   * 一个目录源，头部只保留分类 chips。 */
  var boundHead = false;
  function bindHeadOnce() {
    if (boundHead) return;
    var bar = document.getElementById('mcpMarketCatBar');
    if (!bar) return;
    boundHead = true;
    bar.addEventListener('click', function (e) {
      var chip = e.target.closest ? e.target.closest('.skills-category-chip') : null;
      if (chip) setCategory(chip.getAttribute('data-cat') || '');
    });
  }

  /* ── 无限滚动 ──────────────────────────────────────────────────────────
   * 滚动容器是外层 #skillsScroll（技能页共用）。IntersectionObserver 盯
   * 底部哨兵，提前 200px 预取；宿主缺失时退回 scroll 监听。两者都只触发
   * loadMore()，由 appendSeq/loadSeq 双代际守卫兜并发。 */
  var sentinelIO = null;
  var boundScrollEl = null;
  function observeSentinel() {
    var sentinel = document.getElementById('mcpMarketSentinel');
    if (!sentinel) return;
    if (typeof IntersectionObserver === 'function') {
      if (sentinelIO) sentinelIO.disconnect();
      sentinelIO = new IntersectionObserver(function (entries) {
        for (var i = 0; i < entries.length; i++) if (entries[i].isIntersecting) loadMore();
      }, { rootMargin: '200px 0px' });
      sentinelIO.observe(sentinel);
      return;
    }
    var sc = document.getElementById('skillsScroll');
    if (!sc || boundScrollEl === sc || !sc.addEventListener) return;
    boundScrollEl = sc;
    sc.addEventListener('scroll', function () {
      if (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 200) loadMore();
    }, { passive: true });
  }

  async function loadMore() {
    if (!state.root || state.appending || state.loadError) return;
    if (!hasMorePages()) return;
    /* 首屏在飞时不追加：等 load() 渲染完，哨兵仍可见会再次触发。 */
    if (!state.items.length) return;
    state.appending = true;
    syncChrome();
    var seq = state.loadSeq;            // 追加属于当前筛选代际
    var ap = ++state.appendSeq;
    var nextPage = state.page + 1;
    var p = new URLSearchParams();
    p.set('source', state.source);
    if (state.search) p.set('search', state.search);
    p.set('page', String(nextPage));
    p.set('pageSize', String(state.pageSize));
    if (state.category) p.set('category', state.category);
    try {
      var data = await api(API.servers + '?' + p.toString());
      if (seq !== state.loadSeq || ap !== state.appendSeq) return;   // 筛选已变，丢弃
      var items = (data && (data.mcp_server_list || data.servers)) || [];
      state.page = nextPage;
      state.total = Number(data && data.total_count) || state.total;
      /* 去重追加：上游翻页偶有重叠条目，重复 data-id 会让整卡点击歧义。 */
      var seen = {};
      state.items.forEach(function (it) { seen[it.id] = true; });
      items.forEach(function (it) { if (!seen[it.id]) { seen[it.id] = true; state.items.push(it); } });
    } catch (e) {
      if (seq !== state.loadSeq || ap !== state.appendSeq) return;
      state.loadError = true;
      toast(tMsg('load_failed', '连接器目录加载失败：{msg}', e.message), 'error');
    } finally {
      if (seq === state.loadSeq && ap === state.appendSeq) state.appending = false;
    }
    if (seq !== state.loadSeq || ap !== state.appendSeq) return;
    /* 追加只重画卡片区，不整壳重建：分类 chips/头部/滚动位置全部保持。 */
    cards();
    syncChrome();
  }

  // ─── 数据 ────────────────────────────────────────────────────────────────
  /** 拉取已落盘连接器名单，重建 marketId 索引。
   *  失败静默降级（索引清空 = 全部按未安装渲染），绝不让广场加载失败：
   *  已安装态是增强信息，不是广场可用性的前置条件。 */
  async function refreshInstalled() {
    try {
      var data = await api(API.installed);
      var list = Array.isArray(data) ? data : ((data && data.servers) || []);
      var idx = {};
      list.forEach(function (s) {
        if (s && s.marketId) idx[String(s.marketId)] = true;
      });
      /* CLI 形态连接器**不落 settings.json**（厂商 CLI 不是 MCP 服务），所以
       * 上面那份 mcpServers 名单里永远没有它们。必须单独拉 /mcp/cli/list 把
       * 「已授权」的并进同一个索引，否则用户扫码连完卡片还是「连接」态，
       * 看起来像没生效。失败静默降级（按未安装渲染），不拖垮广场加载。
       *
       * ⚠ 合并后 /mcp/cli/list 的条目 id 是 `featured:<裸id>`（与列表同一条 id），
       * 所以这里直接当索引 key 用；同时顺手重建 cliKindIndex —— isCliItem 不再
       * 猜前缀，改读后端给的 kind（cli/list 的条目恒为 cli 形态）。 */
      var kinds = {};
      try {
        var cli = await api(CLI_API.list);
        var clis = (cli && cli.connectors) || [];
        clis.forEach(function (c) {
          if (!c || !c.id) return;
          var cid = String(c.id);
          kinds[cid] = true;
          if (c.authorized) idx[cid] = true;
        });
      } catch (_) { /* 老内核没有该端点：CLI 条目按未安装渲染 */ }
      state.installedIndex = idx;
      state.cliKindIndex = kinds;
    } catch (_) {
      /* ⚠ 只清 installedIndex，**绝不顺带清 cliKindIndex**（2026-12-09 codereview P2）：
       * cliKindIndex 决定 isCliItem()，是「这条走 CLI 扫码管线还是 MCP 安装管线」的
       * 唯一分流依据，与「是否已安装」完全无关。旧实现在这里把它一起清空，于是
       * /mcp/servers 一次抖动（内核重启/网络抖动/与 load() 并发）就让 CLI 卡片
       * isCliItem() 变 false → install() 走 MCP 管线 → 后端 400「该连接器是厂商
       * 官方 CLI 形态，请通过连接按钮扫码授权」→ 用户点的明明就是连接按钮，
       * 却看到「完全无法安装」。形态判据只在 /mcp/cli/list 成功时刷新，
       * 那条请求的失败本就有独立的静默降级分支。 */
      state.installedIndex = {};
    }
  }

  function isInstalled(id) {
    return !!(id && state.installedIndex[String(id)]);
  }

  /** 分类表按源缓存（三源都是内核静态表，运行期不变）：切源不再每次
   * 多发一个分类请求。失败不入缓存（下次进源重试），也不阻塞列表首屏。 */
  var catCache = {};
  async function ensureCategories(src) {
    if (catCache[src]) { state.categories = catCache[src]; return; }
    try {
      var data = await api(API.categories + '?source=' + encodeURIComponent(src));
      var cats = Array.isArray(data) ? data : (data.categories || []);
      /* 过期响应丢弃：请求期间用户又切了源，旧源分类不得盖掉新源的表
       * （三源分类 key 语义完全不同，盖掉 = 点分类得到空列表）。 */
      if (state.source !== src) return;
      catCache[src] = cats;
      state.categories = cats;
    } catch (e) {
      console.warn('[mcp-market] categories failed: ' + e.message);
      if (state.source === src && !state.categories.length) {
        state.categories = [{ key: '', nameZh: '全部', name: 'All' }];
      }
    }
  }

  /** 切换目录源（app-skills.js 二级导航分派）。重置筛选代际：分类/搜索/页码
   * 全部归零 —— 三个源的分类 key 语义完全不同（魔搭 kebab key / 腾讯数字 id /
   * Smithery 无分类），沿用旧 category 会得到空列表。搜索词也清空（各源检索
   * 能力不同：Smithery 是本地索引）。detailCache 不清（key=带前缀 id，跨源不撞）。
   *
   * ⚠ 先 load() 后补分类（2026-11 codereview）：旧实现 await loadCategories()
   * 再 load()，把列表首屏押在分类请求后面 —— 串行两跳；且 await 窗口里用户
   * 再切源/再进页会并发触发第二次 load()，旧源慢响应回来还会污染新源视图。
   * 现在列表立即发出（分类只是筛选增强），分类异步回填 + 代际校验。 */
  async function setSource(src) {
    src = String(src || 'modelscope');
    if (SOURCES.indexOf(src) < 0) src = 'modelscope';
    if (state.source === src) return;
    state.source = src;
    state.category = '';
    state.search = '';
    state.page = 1;
    state.items = [];
    state.total = 0;
    state.categories = [];
    state.detailId = null;
    state.loadError = false;
    var pending = load();
    ensureCategories(src).then(function () {
      if (state.source === src) { syncChrome(); refreshCatBar(); }
    });
    await pending;
  }

  /** 分类异步回填后只重画 chips（不整壳重建：列表/滚动位置保持）。 */
  function refreshCatBar() {
    var bar = document.getElementById('mcpMarketCatBar');
    if (!bar) return;
    bar.innerHTML = state.categories.map(function (c) {
      var name = (window.GourdI18n && /zh/i.test(window.GourdI18n.getLocale ? window.GourdI18n.getLocale() : '')) ? c.nameZh : (c.name || c.nameZh);
      return '<button type="button" class="skills-category-chip' + (state.category === c.key ? ' active' : '') +
        '" data-cat="' + esc(c.key) + '">' + esc(name || c.nameZh) + '</button>';
    }).join('');
  }

  async function load() {
    if (!state.root) return;
    /* 每次调用都领一个代际号并【真正发出请求】，不吞并发。
     * switchView 里 showPane() 可能先调 search(q)，随后又调 load()；
     * 旧版布尔锁会把其中一次静默丢弃，页面停在空白且无任何提示。 */
    var seq = ++state.loadSeq;
    /* 新筛选代际：在途追加作废，加载/错误态归零。 */
    state.appending = false;
    state.loadError = false;
    state.page = 1;
    /* 已安装索引与目录并行拉取（不阻塞目录首屏）；返回后只重画卡片区，
     * 不整壳重建。失败静默降级为全部未安装（refreshInstalled 内兜底）。 */
    refreshInstalled().then(function () {
      if (seq === state.loadSeq) cards();
    });
    try {
      var data = await api(API.servers + '?' + query());
      // 已有更新的请求发出：丢弃这个过期响应，绝不覆盖新结果
      if (seq !== state.loadSeq) return;
      state.items = (data && (data.mcp_server_list || data.servers)) || [];
      state.total = Number(data && data.total_count) || 0;
    } catch (e) {
      if (seq !== state.loadSeq) return;   // 过期失败也不许清掉新结果 / 弹旧错误
      state.items = [];
      state.total = 0;
      toast(tMsg('load_failed', '连接器目录加载失败：{msg}', e.message), 'error');
    }
    if (seq !== state.loadSeq) return;     // render 前再确认一次，双保险
    render();
  }

  /* ⚠ 这里【刻意没有】WorkBuddy 那种「试试这样用」示例区。
   *
   * 2026-11 曾实现过一版：从 readme 的 Markdown 列表项里提炼前 3 条当示例。
   * 用户 codereview 抓出它是 P0 —— 实测喂真实 readme 进去，渲染出来的是：
   *     💡 试试这样用
   *     · 需要 Python 3.10 或更高版本才能运行本服务
   *     · uv >= 0.1.30
   *     · 本项目采用 MIT 许可证开源
   * 根因：判据只有「是列表项 + 长度 ≥12 + 不以 http 开头」，这是**格式判据冒充
   * 语义判据**。而绝大多数 MCP 的 readme 开头几个列表项恰恰就是 Requirements /
   * Prerequisites / License，所以「提炼到环境要求」是常态路径而非边角案例。
   *
   * 用户拍板：**整块砍掉**。上游魔搭详情确实没有示例字段（实测只有
   * readme / env_schema / server_config / locales），WorkBuddy 的示例卡来自其
   * 自营精选目录的人工编排数据，我们没有这个数据基础。宁可不显示，不可显示假的。
   *
   * 因此 `try_it` i18n 键已一并移除（见 ⑥ 键集契约的反向断言，防死键复活）。
   * 若日后上游提供了真正的示例字段，再按真实字段渲染并补语料护栏。 */

  /**
   * WorkBuddy 式详情弹窗：
   *   hero —— 居中大 logo +「连接 {名称}」标题 + 认证/托管徽标 + 描述（纯信息区）；
   *   body —— 对接配置表单（env_schema，仅在字段可被持久化时出现）+ readme 全文；
   *   foot —— 取消 + 保存并连接（有配置表单时）/ 取消 + 连接（无表单时）。
   * ⚠ hero 里【不得】再放「连接」按钮：foot 已有唯一主操作（data-confirm），
   *   双按钮同语义重复（2026-11 用户报障「连接按钮重复了」），且 hero 按钮
   *   不感知表单文案（有必填 env 时仍写「连接」，与 foot「保存并连接」割裂）。
   *   回归护栏见 mcp-market-contract.test.js ㉑(e)。
   * 弹窗节点本身是 skills.html 的持久节点 #mcpMarketDetail，这里只填 innerHTML。
   *
   * ⚠ 代际守卫：本函数是异步的，用户连点两张卡时两个请求都在飞。没有守卫时
   * 【慢的旧响应会把弹窗内容改回上一个服务】（2026-11 codereview 实测：先点
   * A(300ms) 再点 B(10ms)，最终弹窗显示 NAME-A、data-current=A）。与 load() 的
   * loadSeq 同口径：只有最新一代允许写 DOM，旧响应（含失败）一律丢弃。
   */
  async function showDetail(id) {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal) return;
    /* 独立深链/外部直调 showDetail 时市场可能尚未 load()：委托监听幂等补绑，
     * 否则弹窗里的连接/关闭按钮全部失灵。 */
    bindModalOnce();
    var seq = ++state.detailSeq;
    modal.style.display = 'flex';
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box mcp-market-modal-loading">' +
      '<div class="mcp-market-loading-dot"></div></div>';
    var d;
    try {
      if (state.detailCache[id]) d = state.detailCache[id];
      else { d = await api(API.detail + '?id=' + encodeURIComponent(id)); state.detailCache[id] = d; }
    } catch (e) {
      if (seq !== state.detailSeq) return;      // 过期失败不许盖掉用户正在看的新详情
      renderDetailError(modal, id, e.message);
      return;
    }
    if (seq !== state.detailSeq) return;        // 过期成功响应同样丢弃
    var schema = (d && d.env_schema) || {};
    var props = schema.properties || {};
    var required = schema.required || [];
    /* ⚠ env 表单的可显示判据必须与后端【同源】，不能在前端复刻 http 别名表。
     *
     * 背景（2026-11 codereview 抓出的 P1）：http 家族（sse/streamable/…）在
     * build_entry 里只落 url/headers，**没有 env 字段**；后端 install 的冲突护栏
     * 又只在 `env_schema.required` 非空时才拦。于是「http 型 + 只有可选 env 项」
     * 会形成一条静默丢弃密钥的路径：前端照旧摆输入框索要值 → 后端 guard 放行 →
     * 用户填了 → normalize 的 http 分支无处可写 supplied_env → 提示安装成功、
     * 密钥丢失、服务连不上且无从排查。
     *
     * 修法：由内核在详情响应里注入 `env_supported`（Rust 走 mcp::is_http_type、
     * Java 走 McpTypeResolver.isHttpType，各自都是唯一的 http 判定真源），前端只读
     * 标志、不自己判类型。**缺字段时按 true 处理**：老内核不会注入它，
     * 此时行为与改造前一致（宁可退回旧形态，也不能让所有服务都失去 env 表单）。 */
    var envSupported = !(d && d.env_supported === false);
    var propKeys = Object.keys(props);
    var showEnvForm = envSupported && propKeys.length > 0;
    /* 配置表单：变量名 + 红星（必填）+ 描述行 + 输入框。旧版 label 只显示
     * description、placeholder 只显示变量名，用户看不出该填哪个键、填什么。 */
    var fields = showEnvForm ? propKeys.map(function (k) {
      var spec = props[k] || {};
      var rq = required.indexOf(k) >= 0;
      var hint = spec.description || spec['default'] || '';
      return '<label class="mcp-market-field">' +
        '<span class="mcp-market-field-key">' + esc(k) +
        (rq ? ' <b class="mcp-market-field-req" title="' + esc(m('required', '必填')) + '">*</b>' : '') +
        '</span>' +
        (hint ? '<span class="mcp-market-field-desc">' + esc(hint) + '</span>' : '') +
        '<input type="text" data-env="' + esc(k) + '" placeholder="' + esc(hint || k) + '"></label>';
    }).join('') : '';
    /* 详情徽标只保留「已认证」（厂商官方 verified 标记）。
     * 「精选」「已托管」概念已按用户拍板整体移除：魔搭 hosted 专属 URL
     * 未实现，展示「已托管」只会误导用户勾了连不上。 */
    var badges = '';
    /* 已安装徽标：弹窗顶部提示该条目已落盘。主按钮同步收口为禁用「已安装」
     * （2026-11 用户报障 + 拍板：旧实现放行重复安装，后端重名自动加后缀装成
     * name-2，用户看到两张一样的卡；现与卡片右上角 ✓ 禁用态同口径。重连
     * 入口在「已安装」页的开关，不在这里）。 */
    var alreadyInstalled = isInstalled(id);
    if (alreadyInstalled) {
      badges += '<span class="mcp-market-badge mcp-market-installed-badge">' +
        esc(m('installed_badge', '已安装')) + '</span>';
    }
    if (d && d.is_verified) badges += '<span class="mcp-market-verified" title="verified">✓ ' + esc(m('verified', '已认证')) + '</span>';
    /* 授权形态徽标：从 server_config 的 auth 声明读 authType（非密钥），
     * 让用户连接前就知道要做什么：oauth=浏览器登录/扫码，token=静态 Token。
     * qrcode_poll 一族已随官方源下线（后端归 None），不再画扫码徽标。 */
    /* 连接器类型徽标（与卡片同口径）：详情页必须能看出「这个连接器是 MCP 服务
     * 还是厂商 CLI」——CLI 走扫码授权 + 发布 SKILL.md，MCP 走工具门控，两者的
     * 排障方向完全不同。缺 kind 按 MCP（三个上游源恒为 MCP）。 */
    var detailKind = String((d && d.kind) || 'mcp');
    if (detailKind === 'cli') {
      badges += '<span class="mcp-market-badge mcp-market-badge-cli">' + esc(m('kind_cli', 'CLI')) + '</span>';
    } else {
      badges += '<span class="mcp-market-badge mcp-market-badge-mcp">' + esc(m('kind_mcp', 'MCP')) + '</span>';
    }
    var authKind = canonicalAuthKind(detailAuthKind(d));
    if (authKind === 'oauth') badges += '<span class="mcp-market-badge-oauth">' + esc(m('oauth_badge', '登录/扫码授权')) + '</span>';
    else if (authKind === 'token') badges += '<span class="mcp-market-token-badge">' + esc(m('token_badge', 'Token')) + '</span>';
    /* 详情弹窗默认图标与卡片同款：名字前两字母做底，代理 <img> 叠上面，
     * 失败自毁露出字母底（旧版 img 失败后整块消失，无图条目只有单字母）。 */
    var heroName = pickText(d, 'name') || id || 'M';
    var heroLetter = esc(String(heroName).substring(0, 2).toUpperCase());
    var logo = '<div class="mcp-market-hero-logo mcp-market-logo-ph"><span>' + heroLetter + '</span>' +
      ((d && d.logo_url)
        ? '<img src="' + esc(proxyIcon(d.logo_url)) + '" alt="" onerror="this.remove()">'
        : '') +
      '</div>';
    // 本地化 + 轻量安全 Markdown：不再 <pre> 原样输出上游 HTML table，也不再 slice(1200)
    var readmeHtml = renderReadme(pickReadme(d));
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box">' +
      '  <button type="button" class="mcp-market-modal-close" data-close aria-label="close">×</button>' +
      '  <div class="mcp-market-modal-body">' +
      '    <div class="mcp-market-hero">' + logo +
      '      <div class="mcp-market-hero-title">' + esc(m('connect_title', '连接')) + ' ' +
      esc(pickText(d, 'name') || id) + '</div>' +
      (badges ? '<div class="mcp-market-badges">' + badges + '</div>' : '') +
      '      <div class="mcp-market-hero-desc">' + esc(pickText(d, 'description')) + '</div>' +
      '    </div>' +
      (fields ? '<div class="mcp-market-env"><div class="mcp-market-env-title">' +
        esc(m('config', '对接配置')) + '</div>' + fields + '</div>' : '') +
      (readmeHtml ? '<div class="mcp-market-readme">' + readmeHtml + '</div>' : '') +
      '  </div>' +
      '  <div class="mcp-market-modal-foot">' +
      '    <button type="button" class="mcp-market-cancel-btn" data-close>' + esc(m('cancel', '取消')) + '</button>' +
      /* CLI 形态已授权：给出「断开」入口。旧版本前端完全没有断开路径，用户扫码
       * 连上后永久卡在「已安装」态，只能手工删 ~/.gwork/connector-cli/<id>/state.json。 */
      (alreadyInstalled && isCliItem(id)
        ? '    <button type="button" class="mcp-market-cancel-btn" data-cli-disconnect data-id="' + esc(id) + '">' +
          esc(m('cli_disconnect', '断开连接')) + '</button>'
        : '') +
      /* 已安装：主按钮禁用「已安装」，不再挂 data-confirm（DOM 层就没有提交
       * 入口，2026-11 用户拍板：不再放行重复安装出 name-2 副本）；
       * confirmInstall/install 里另有 isInstalled 兜底（防外部直调）。 */
      (alreadyInstalled
        ? '    <button type="button" class="mcp-market-install-btn mcp-market-installed-btn" disabled>' +
          esc(m('installed_badge', '已安装')) + '</button>'
        : '    <button type="button" class="mcp-market-install-btn" data-confirm data-id="' + esc(id) + '">' +
          esc(fields ? m('save_connect', '保存并连接') : m('connect', '连接')) + '</button>') +
      '  </div>' +
      '</div>';
    modal.setAttribute('data-current', id);
    /* 安装中打开/重绘详情（install 转必填 env 弹窗、i18n 重绘等路径）：
     * 按内存锁恢复主按钮 installing 态，与卡片 spinner 同口径。 */
    if (installing[id]) setInstalling(id, true);
  }

  /**
   * 详情加载失败的弹窗形态。
   *
   * 2026-11 codereview 抓出的 P2：旧实现把裸错误文字直接塞进
   * `<div class="mcp-market-modal-box">上游超时</div>` —— 无关闭按钮、无内边距、
   * 无排版，与正常态形态割裂（Esc 与点遮罩仍能关，所以不卡死，但看着像坏了）。
   * 现改为与正常态同骨架的错误卡：关闭 × + 图标 + 文案 + 取消/重试。
   */
  function renderDetailError(modal, id, message) {
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box">' +
      '  <button type="button" class="mcp-market-modal-close" data-close aria-label="close">×</button>' +
      '  <div class="mcp-market-modal-body mcp-market-err-body">' +
      '    <div class="mcp-market-err-icon" aria-hidden="true">!</div>' +
      '    <div class="mcp-market-err-text">' +
      esc(tMsg('detail_failed', '加载详情失败：{msg}', message)) + '</div>' +
      '  </div>' +
      '  <div class="mcp-market-modal-foot">' +
      '    <button type="button" class="mcp-market-cancel-btn" data-close>' + esc(m('cancel', '取消')) + '</button>' +
      '    <button type="button" class="mcp-market-install-btn" data-retry data-id="' + esc(id) + '">' +
      esc(m('retry', '重试')) + '</button>' +
      '  </div>' +
      '</div>';
    modal.setAttribute('data-current', id);
  }

  function closeDetail() {
    var modal = document.getElementById('mcpMarketDetail');
    if (modal) { modal.style.display = 'none'; modal.innerHTML = ''; }
  }

  function collectEnv(modal) {
    var env = {};
    modal.querySelectorAll('[data-env]').forEach(function (i) {
      env[i.getAttribute('data-env')] = i.value;
    });
    return env;
  }

  async function confirmInstall() {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal) return;
    var id = modal.getAttribute('data-current');
    await install(id, collectEnv(modal));
  }

  /* 安装在途锁（per-id）：install 是「取详情 → auth.state → POST」的异步链，
   * 连点 `+` 或弹窗「连接」会并发提交，第二个请求撞后端重名 400，用户看到
   * 「已安装」紧跟「安装失败」。
   *
   * ⚠ 这张内存表是安装态的**唯一真源**：cards() 会因追加加载 / installed
   * 索引回填反复重建卡片区，setInstalling 对旧 DOM 节点打的 class 随重建
   * 丢失 —— cards() 生成时必须按本表渲染 spinner（2026-11 用户报障轮），
   * 否则「界面可点、内存锁在」的脱节态又回来。 */
  var installing = {};
  function setInstalling(id, on) {
    if (on) installing[id] = true; else delete installing[id];
    var label = on ? m('connecting', '正在连接…') : m('connect', '连接');
    var root = state.root || document;
    root.querySelectorAll('.mcp-market-card-add[data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]')
      .forEach(function (b) {
        b.classList.toggle('installing', !!on); b.disabled = !!on;
        /* 图标随锁切换：安装中 = 圆弧 spinner（不再旋转加号——加号转 45°
         * 是个 ×，用户报障「加号在转」像卡死）；结束 = 还原 + 号。
         * 已安装对勾按钮没有 data-id，不会命中这里；安装成功后的对勾
         * 由 refreshInstalled → cards() 重绘接管。 */
        b.innerHTML = on ? SPINNER_SVG : PLUS_SVG;
        b.setAttribute('title', label); b.setAttribute('aria-label', label);
      });
    var modal = document.getElementById('mcpMarketDetail');
    if (modal) modal.querySelectorAll('[data-confirm],[data-retry]').forEach(function (b) {
      b.classList.toggle('installing', !!on); b.disabled = !!on;
      /* 弹窗主按钮同步给出文字进度：安装 POST 同步等后端拉起 npx/uvx 完成
       * MCP 握手，冷启动现下包可达分钟级，无文案的静默等待像卡死。 */
      if (b.getAttribute('data-confirm') !== null) {
        b.textContent = on ? m('connecting', '正在连接…')
          : (modal.querySelector('[data-env]') ? m('save_connect', '保存并连接') : m('connect', '连接'));
      }
    });
  }

  /**
   * CLI 扫码授权弹框（**应用内**，2026-12-06 用户明确要求改回应用内弹框）。
   *
   * # 为什么不能用 `McpAuth.showQrModal`
   *
   * 它内部会再起一套 MCP OAuth 的 `/auth/status` 轮询，而 CLI 授权的进度由
   * `connectCliConnector` 自己的 `/mcp/cli/status` 轮询负责 —— 两套轮询会互相
   * 干扰（各自的 generation/cancel 语义不同，会出现「弹框显示失败但内核仍在
   * 等扫码」）。所以这里**只借它的 iframe 形态**，进度仍由调用方驱动。
   *
   * # 能不能内嵌由**内核实探**说了算（2026-12-10 报障修复）
   *
   * 旧实现按厂商写死「一律应用内 iframe」，注释里还写着「企微授权页无
   * X-Frame-Options 所以可行」——那只对企微成立。2026-12-10 用户报「飞书一直
   * 卡在弹框」，实机取证：`open.feishu.cn/page/cli` 返回
   * **`X-Frame-Options: SAMEORIGIN`**，跨源 iframe 必然被浏览器拒绝，弹框里
   * 只有一个禁号图标 + 白屏，用户只能干等到二维码过期。
   *
   * 现在内核对抓到的授权 URL 实探响应头（`authorizationEmbeddable` 三态）：
   * `true` → 应用内 iframe（这里）；`false` → 走系统浏览器（`showCliBrowserModal`）；
   * `null`（探测中）→ 保持进度窗，**绝不开 iframe**，避免又出现白屏弹框。
   *
   * # 安全
   *
   * * src 只接受 https（`isHttpsUrl`），非 https 直接拒绝展示；
   * * `referrerpolicy="no-referrer"`：不把本页 URL 泄给厂商；
   * * sandbox 保留 `allow-same-origin` + `allow-scripts`（厂商页要读自身
   *   cookie/localStorage 才能出二维码并轮询扫码结果），理由同
   *   `app-settings-mcp.js` 的注释；跨源 iframe 本就与父窗口隔离。
   * * 仍保留「在浏览器中打开」兜底链接：iframe 在个别环境白屏时用户有出路。
   */
  function showCliQrModal(id, url, phaseText) {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal) return false;
    if (!isHttpsUrl(url)) {
      // 不用 iframe：非 https 页既不该内嵌也不该跳转。
      toast(tMsg('cli_scan_hint', '请在打开的页面完成扫码授权：{msg}', url), 'info');
      if (window.McpAuth && typeof window.McpAuth.openBrowser === 'function') {
        window.McpAuth.openBrowser(url);
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      return false;
    }
    modal.style.display = 'flex';
    modal.setAttribute('data-current', id);
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box mcp-cli-progress-box">' +
      '  <button type="button" class="mcp-market-modal-close" data-cli-cancel aria-label="close">×</button>' +
      '  <div class="mcp-market-modal-body">' +
      '    <div class="mcp-market-hero-title">' + esc(m('cli_scan_title', '扫码授权')) + '</div>' +
      '    <div class="mcp-auth-help-text">' +
      esc(m('cli_scan_body', '请用手机扫描下方二维码并确认授权，完成后本页会自动关闭。')) + '</div>' +
      /* 扫码窗带步骤条：用户扫完之后厂商 CLI 还要做「校验授权」等收尾，
       * 旧版这里只有一个二维码 + 一行字，扫完到自动关闭之间的等待完全无反馈，
       * 用户以为卡死（2026-12-07 报障「搞半天展示个加载弹窗」的另一半）。
       * ⚠ 只加**新节点**，绝不碰 #mcpCliQrFrame —— 重画 iframe 会打断正在进行的扫码。
       * ⚠ 2026-12-09 用户报障「时间和关闭的×都挤一起了，那个时间干嘛的，没用就去掉」：
       * 已耗时显示**整体移除**（进度窗与扫码窗都不再渲染 #mcpCliElapsed）。
       * 步骤条 + 阶段文案已足够表达「还在推进」，耗时与右上角悬浮 × 视觉重叠。 */
      '    <div class="mcp-cli-steps mcp-cli-steps-compact" id="mcpCliSteps"></div>' +
      '    <div class="mcp-auth-cli-phase" id="mcpCliPhase">' + esc(phaseText || '') + '</div>' +
      '    <iframe class="mcp-auth-qr-frame" id="mcpCliQrFrame" src="' + esc(url) + '" ' +
      'sandbox="allow-forms allow-scripts allow-same-origin allow-popups" ' +
      'referrerpolicy="no-referrer" title="authorization"></iframe>' +
      '    <div class="mcp-auth-cli-open-ext">' +
      '      <a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
      esc(m('cli_open_ext', '二维码打不开？在浏览器中打开')) + '</a>' +
      '    </div>' +
      '    <div class="mcp-cli-log mcp-cli-log-compact" id="mcpCliLog"></div>' +
      '  </div>' +
      '  <div class="mcp-market-modal-foot">' +
      '    <button type="button" class="mcp-market-cancel-btn" data-cli-cancel>' +
      esc(m('cancel', '取消')) + '</button>' +
      '  </div>' +
      '</div>';
    updateCliProgressModal(id, null, 0);
    return true;
  }

  /**
   * 授权页**不可内嵌**时的弹框：直接跳系统浏览器，窗内只留状态与入口。
   *
   * # 为什么必须有（2026-12-10 用户拍板）
   *
   * 用户原话：「不行就别内嵌了，直接跳到默认浏览器，然后能授权回来就行」。
   * 飞书授权页 `X-Frame-Options: SAMEORIGIN`，内嵌 iframe 必然白屏禁号；
   * 之前用户只能干等到二维码过期（企微实测 300s）后看一句英文尾巴。
   *
   * # 为什么授权能「回来」
   *
   * 内核的授权命令（`dws auth login` / `lark-cli` / `wecom-cli auth init`）此时
   * **仍在后台挂着等扫码**：它起本地回调服务（钉钉 `redirect_uri=http://127.0.0.1:
   * <port>/callback`）或直接轮询厂商接口。用户在系统浏览器里扫完，厂商把结果回给
   * 那个仍在运行的 CLI 进程 → 内核走到 verify → phase=done → 本弹框自动关闭并提示
   * 已连接。所以跳出去**不会丢授权**，真正不能做的是「跳出去就不管了」。
   *
   * # 幂等
   *
   * 只在**首次**判定不可内嵌时调用 `openCliBrowser`；之后 URL 变化（CLI 刷新
   * scode）只更新链接与文案，绝不反复 `window.open`（会弹一串浏览器标签）。
   */
  function showCliBrowserModal(id, url, phaseText, alreadyOpened) {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal) return false;
    modal.style.display = 'flex';
    modal.setAttribute('data-current', id);
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box mcp-cli-progress-box" data-cli-browser="1">' +
      '  <button type="button" class="mcp-market-modal-close" data-cli-cancel aria-label="close">×</button>' +
      '  <div class="mcp-market-modal-body">' +
      '    <div class="mcp-market-hero-title">' +
      esc(m('cli_browser_title', '已在浏览器中打开授权页')) + '</div>' +
      '    <div class="mcp-auth-help-text">' +
      esc(m('cli_browser_body', '该厂商的授权页不允许在应用内显示，已为你打开系统浏览器。请在浏览器里完成扫码或登录，授权成功后本页会自动关闭。')) +
      '</div>' +
      '    <div class="mcp-cli-steps mcp-cli-steps-compact" id="mcpCliSteps"></div>' +
      '    <div class="mcp-auth-cli-phase" id="mcpCliPhase">' + esc(phaseText || '') + '</div>' +
      '    <div class="mcp-auth-cli-open-ext">' +
      '      <a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' +
      esc(m('cli_browser_reopen', '没打开？点此重新打开授权页')) + '</a>' +
      '    </div>' +
      '    <div class="mcp-cli-log mcp-cli-log-compact" id="mcpCliLog"></div>' +
      '  </div>' +
      '  <div class="mcp-market-modal-foot">' +
      '    <button type="button" class="mcp-market-cancel-btn" data-cli-cancel>' +
      esc(m('cancel', '取消')) + '</button>' +
      '  </div>' +
      '</div>';
    updateCliProgressModal(id, null, 0);
    if (!alreadyOpened) openCliBrowser(url);
    return true;
  }

  /** 打开系统浏览器（桌面壳 `on_new_window` 把 `_blank` 转交系统浏览器）。 */
  function openCliBrowser(url) {
    if (!isHttpsUrl(url)) return false;
    if (window.McpAuth && typeof window.McpAuth.openBrowser === 'function') {
      window.McpAuth.openBrowser(url);
    } else {
      window.open(url, '_blank', 'noopener,noreferrer');
    }
    return true;
  }

  /** 只换 iframe 的 src（URL 变了但窗已开着）。**绝不重建 innerHTML**：
   *  重建会销毁 #mcpCliQrFrame，用户正在扫的二维码当场作废。
   *  节点不在（窗已被换成失败态/详情页/浏览器态）时静默跳过。 */
  function updateCliQrFrameUrl(url) {
    var frame = document.getElementById('mcpCliQrFrame');
    if (!frame) return false;
    if (!isHttpsUrl(url)) return false;
    if (frame.getAttribute('src') === url) return true;
    frame.setAttribute('src', url);
    var ext = document.querySelector('.mcp-auth-cli-open-ext a');
    if (ext) ext.setAttribute('href', url);
    return true;
  }

  /** 授权页不可内嵌时，只更新浏览器态弹框里的「重新打开」链接（不重开浏览器标签）。 */
  function updateCliBrowserLink(url) {
    if (!isHttpsUrl(url)) return false;
    var box = document.querySelector('[data-cli-browser]');
    if (!box) return false;
    var a = box.querySelector('.mcp-auth-cli-open-ext a');
    if (!a) return false;
    a.setAttribute('href', url);
    return true;
  }

  /** 更新弹框里的阶段文案（不改 iframe，避免重新加载打断扫码）。 */
  function setCliPhaseText(text) {
    var el = document.getElementById('mcpCliPhase');
    if (el) el.textContent = text || '';
  }

  /** 内核 message 为空时按 phase 给一句可读文案（与内核 phase 枚举同口径）。 */
  function cliPhaseFallbackText(phase) {
    switch (phase) {
      case 'installing': return m('cli_phase_installing', '正在下载安装连接器…');
      case 'authorizing': return m('cli_phase_authorizing', '正在等待扫码授权…');
      case 'verifying': return m('cli_phase_verifying', '正在校验授权状态…');
      case 'done': return m('cli_connected', '已连接');
      default: return m('cli_connecting', '正在连接…');
    }
  }

  /** https 判定（与 app-settings-mcp.js 同口径，前端不依赖内核的 URL 白名单）。 */
  function isHttpsUrl(url) {
    try { return new URL(String(url == null ? '' : url)).protocol === 'https:'; }
    catch (e) { return false; }
  }

  /**
   * CLI 连接器连接流：POST connect（幂等，立即返回）→ status 轮询 → 抓到
   * authorizationUrl 就在**应用内弹框**展示二维码 → done 才算成功。
   *
   * 授权 URL 必须**原样交给用户**（展示二维码），绝不在这里替用户自动访问：
   * 厂商授权页要用户自己扫码确认。白名单校验在内核侧
   * （`mcp::featured::is_allowed_auth_url`），前端不再复刻一份。
   *
   * # 2026-12-06 报障修复
   *
   * 用户报「扫码页面弹到默认浏览器，我记得之前是应用内弹框」。旧实现抓到 URL
   * 只调 `McpAuth.openBrowser`（= `window.open(_blank)`，被 external_link.rs 转
   * 系统浏览器），已改回应用内弹框，并保留「浏览器打开」兜底链接。
   *
   * # 2026-12-06 报障修复（第二轮，codereview 补）
   *
   * 用户报「手机上都授权了，却一直停留在授权页面」。真因是**所有非 done 出口都
   * 不关弹框**：error / 轮询超时 / `api()` 抛异常三条路径只是 throw 出本函数，
   * `install()` 的 catch 只弹一个 toast，弹框原样留在屏幕上；更致命的是这几条
   * 路径都把 `state.cliAuthId` 清空了，于是 ×/取消按钮因 `if (state.cliAuthId)`
   * 为假而**彻底失效**（连 closeDetail 都不走），用户点多少次都关不掉。
   * 现在所有出口统一走 `finally` 收口：弹框一定关、按钮一定复位。
   */
  /** CLI 连接流代际号（**按 id 分桶**）：每次开新流 +1。
   *
   * 旧实现只有一个 `state.cliAuthId`，**所有「这个流还在不在」的判断都靠它**，
   * 于是出现两类真实故障（2026-12-06 codereview 抓出）：
   *  1. `cancelCliConnector` 立即把 `cliAuthId` 清空，但它**没有中止**在途的
   *     `connectCliConnector` —— 那个 while 循环继续每秒轮询，用户取消后仍可能
   *     弹出「已连接」成功 toast（内核已经写完 state.json），界面与用户意图相反；
   *  2. 用户取消后立刻再点别的连接器，两个 while 循环同时写同一个弹框 DOM，
   *     旧流的慢响应会把新流的二维码盖掉。
   * 代际号让旧流的每一轮轮询都能识别「我已经作废」，直接收敛退出、不碰 DOM。
   *
   * ⚠ 必须**按 id 分桶**，不能全局一个号：全局号会让「取消企微」连带作废正在
   * 进行的钉钉流（用户只是关掉企微弹框，钉钉那边扫码扫到一半被判失败）。
   *
   * # 2026-12-10 真因修复：++undefined === NaN，第一轮就把自己作废
   *
   * 旧实现两处都直接写 `var mySeq = ++cliFlowSeq[id]`。**首次**点某连接器时
   * `cliFlowSeq[id]` 是 `undefined`，`++undefined` 得到 `NaN` 并把 NaN 写回桶里；
   * 而 `cliSeqOf(id)` 是 `cliFlowSeq[id] || 0`，NaN 是 falsy → 恒返回 `0`。
   * 于是第一轮轮询的作废检查 `NaN !== 0` **恒为真**，流在发出 connect 请求 1 秒后
   * 就静默 `return false`（finally 的 `NaN === 0` 也恒假，连收口都不做）。
   *
   * 用户看到的就是本轮报障：「弹框永远停在初始骨架（四步全 pending、日志空、
   * 文案停在『正在连接…』）」—— 内核侧完全正常（实测 2 秒就出扫码 URL），
   * 是前端自己把自己作废了。**单测/契约测试发现不了**：它们只做源码字符串断言，
   * 从不真正执行 `++undefined`。必须在真实页面里跑一遍才暴露。
   *
   * 修法：唯一入口 [`nextCliSeq`]，先按 [`cliSeqOf`] 归一成数字再 +1，绝不允许
   * 对可能 undefined 的桶直接做前缀自增。 */
  var cliFlowSeq = {};

  /** 当前代际（缺失 / 非法值一律归 0，**绝不**让 NaN 参与比较）。 */
  function cliSeqOf(id) {
    var n = Number(cliFlowSeq[id]);
    return (isFinite(n) && n > 0) ? n : 0;
  }

  /** 开启新一代并返回它。**所有**代际自增都必须走这里（连接流与取消流共 2 处）。 */
  function nextCliSeq(id) {
    var next = cliSeqOf(id) + 1;
    cliFlowSeq[id] = next;
    return next;
  }

  /** 用户主动取消（×/取消按钮/点遮罩）：关弹框 + **真的**杀内核进程树 + 作废在途轮询。
   *
   * 必须真的发 cancel：只 closeDetail() 会留下后台进程继续写盘并持有 profile 锁，
   * 用户再点「连接」时两个 npm install 写同一 prefix（与内核 cancel 注释一致）。
   * 必须作废轮询：否则内核稍后走到 done，旧循环会弹「已连接」（用户明明取消了）。
   */
  async function cancelCliConnector(id) {
    var bare = bareCliId(id);
    // 先作废在途轮询（+1），再清 id：顺序反了会让旧循环多跑一轮并写 DOM。
    var mySeq = nextCliSeq(id);
    state.cliAuthId = '';
    closeDetail();
    try {
      await api(CLI_API.cancel, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bare }),
      });
    } catch (_) { /* 取消失败不打扰用户：内核侧幂等，且进程最终会超时退出 */ }
    // ⚠ await 之后必须复查代际：用户可能已经「取消 → 立刻重试」，此时新一轮流
    // 已经上了 installing 锁，无条件 setInstalling(false) 会把它抹掉（锁脱节）。
    if (cliSeqOf(id) === mySeq) setInstalling(id, false);
  }

  /** 关掉 CLI 扫码弹框（**不**发 cancel 请求、**不**碰 installing 锁）。
   *
   * 必须与 `cancelCliConnector` 分开：内核会话已经自己结束（done / error /
   * 超时 / 轮询请求异常）时，弹框要收掉，但此时**没有在途会话可杀**，再发
   * cancel 只会多一次无谓请求（更糟的是 cancel 会把 phase 打成 idle，
   * 把刚出现的 error 原因抹掉）。
   *
   * ⚠ 这里**故意不调 setInstalling**：按钮转圈态的唯一复位点是 `install()` 的
   * finally（带 `myLock` 令牌守卫）。若本函数也复位，「取消 → 立刻重试」时旧流
   * 会把新一轮刚上的锁抹掉，界面可点而内存锁为空（installing 注释点名的脱节态）。
   *
   * ⚠ 参数是**调用方传入的 id**，不能读 `state.cliAuthId`：`connectCliConnector`
   * 的 finally 会先清空它，读它只会拿到空串。 */
  function closeCliQrModal(id) {
    void id;   // 仅为保持调用点形状（契约钉住「传 id 不读 state」），不参与逻辑
    closeDetail();
  }

  /** 轮询期间每轮都调一次：`api()` 抛异常（内核 500 / 网络断 / 会话丢失）时
   * 旧实现直接 throw 出 connectCliConnector，弹框留在屏幕上且 `state.cliAuthId`
   * 已清空 —— 此时 ×/取消按钮变成死按钮（bindModalOnce 里 `if (state.cliAuthId)`
   * 为假，连 closeDetail 都不执行），**用户被永久锁死在授权页**，只能重启应用。
   * 这就是 2026-12-06「手机已授权但一直停在授权页」的报障真因。 */
  async function pollCliOnce(bare) {
    var st = await api(CLI_API.status + '?id=' + encodeURIComponent(bare));
    // 内核会话可能被 disconnect 移除（map 里没有 → idle_status）：此时
    // authorizationUrl/phase 都是空，不能当成「还在进行中」继续空转。
    if (st && st.phase === 'idle' && !st.authorizationUrl) {
      throw new Error(m('cli_failed', '连接失败'));
    }
    return st;
  }

  /**
   * CLI 连接器连接流：POST connect（幂等，立即返回）→ status 轮询 → 抓到
   * authorizationUrl 就在**应用内弹框**展示二维码 → done 才算成功。
   *
   * 授权 URL 必须**原样交给用户**（展示二维码），绝不在这里替用户自动访问：
   * 厂商授权页要用户自己扫码确认。白名单校验在内核侧
   * （`mcp::featured::is_allowed_auth_url`），前端不再复刻一份。
   *
   * # 2026-12-06 报障修复
   *
   * 用户报「扫码页面弹到默认浏览器，我记得之前是应用内弹框」。旧实现抓到 URL
   * 只调 `McpAuth.openBrowser`（= `window.open(_blank)`，被 external_link.rs 转
   * 系统浏览器），已改回应用内弹框，并保留「浏览器打开」兜底链接。
   *
   * # 2026-12-06 报障修复（第二轮，codereview 补）
   *
   * 用户报「手机上都授权了，却一直停留在授权页面」。真因是**所有非 done 出口都
   * 不关弹框**：error / 轮询超时 / `api()` 抛异常三条路径只是 throw 出本函数，
   * `install()` 的 catch 只弹一个 toast，弹框原样留在屏幕上；更致命的是这几条
   * 路径都把 `state.cliAuthId` 清空了，于是 ×/取消按钮因 `if (state.cliAuthId)`
   * 为假而**彻底失效**（连 closeDetail 都不走），用户点多少次都关不掉。
   * 现在所有出口统一走 `finally` 收口：弹框一定关、按钮一定复位。
   *
   * # 2026-12-06 codereview 第三轮补的 4 个缺陷
   *
   * 1. **用户取消后仍会弹「已连接」**：旧实现取消只清 `cliAuthId`，不中止 while
   *    循环。现在每轮比对 `cliFlowSeq`，作废即收敛。
   * 2. **装包 toast 每秒刷屏**：旧实现 `if (!modalShown && phase === 'installing')`
   *    在没抓到 URL 的整段装包期里每秒弹一次（钉钉 141MB = 几分钟几百个 toast）。
   *    现在整段流程**只提示一次**。
   * 3. **用户取消被当成失败**：旧实现取消后旧循环继续轮询，随后撞上内核的 idle
   *    态而 `throw cli_failed`，用户取消后反而看到红色「连接失败」。现在作废后
   *    静默退出。
   * 4. **失败后无处重试**：失败只弹 toast，弹框已关，用户得自己再点一次卡片。
   *    失败时改为**保留弹框并显示原因 + 重试按钮**（可关可重试，与详情失败态
   *    同形态），避免「失败 → 关窗 → 找不到入口」的断层。
   */
  async function connectCliConnector(id) {
    var bare = bareCliId(id);
    var mySeq = nextCliSeq(id);
    var opened = '';
    var modalShown = false;
    var errorShown = false;
    // 授权页不可内嵌时是否已经跳过一次系统浏览器（只跳一次，URL 刷新只更新链接）。
    var browserOpened = false;
    // 当前窗体是按哪个可内嵌结论画的（iframe 态 / 浏览器态）。结论变化要重画窗体，
    // 否则「URL 没变但结论从 null 变 true」会卡在浏览器态永远不显示二维码。
    var shownEmbeddable;
    // 记下在途会话 id：弹框的 ×/取消/点遮罩要据此真的取消内核会话（见 bindModalOnce）。
    state.cliAuthId = id;
    /* 立即开进度窗：卡片 `+` 入口不经过 showDetail，弹框默认是隐藏的。
     * 不开窗的话整段装包期（+ 无 Node 时先下载运行时）界面上只有 `+` 号在转，
     * 失败时更是静默结束 —— 正是 2026-12-08「点了显示下加载、然后没有任何结果」。
     *
     * ⚠ 2026-12-07 用户报障「点了安装一直显示『正在下载连接器运行环境』，没进度，
     * 我本机明明有 Node」：旧实现在这里把文案**写死**成「正在下载连接器运行环境…」，
     * 而内核其实早已 npm 装完、正在等扫码 —— 文案与真实阶段完全脱节，用户自然
     * 以为「在装 Node」。现在初始文案只写「正在连接…」，真实阶段一律由下方轮询
     * 用内核 message 覆盖（内核给的是「正在下载 dingtalk-workspace-cli@1.0.68」
     * 「请在浏览器中完成扫码授权」等实况）。 */
    modalShown = showCliProgressModal(id, m('cli_connecting', '正在连接…'));
    try {
      await api(CLI_API.connect, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bare }),
      });
      // 轮询上限必须**大于**内核的 CLI_AUTH_TIMEOUT_SECS(900s)+装包 600s，
      // 否则前端先超时 → 把还在等扫码的内核会话 cancel 掉，用户扫完也不算数。
      //
      // ⚠ 必须按**累计 tick 计数**判超时，不能用 `Date.now()` 绝对墙钟
      // （2026-12-08 codereview P2-9）：笔记本合盖 / 页面被系统挂起时定时器**暂停**
      // 而墙钟照走，唤醒后第一轮就发现已过 deadline → 立刻 POST /cancel 杀掉还在
      // 等扫码的会话，用户明明扫完了却被判「授权超时」。按 tick 计只有真正跑满
      // CLI_POLL_TICK_MS × CLI_POLL_TICKS 才算超时。
      var ticks = 0;
      while (ticks < CLI_POLL_TICKS) {
        ticks++;
        await new Promise(function (r) { setTimeout(r, CLI_POLL_TICK_MS); });
        // 作废检查必须在**每一轮**（含 sleep 之后、写 DOM 之前）做。
        if (mySeq !== cliSeqOf(id)) return false;
        var st = await pollCliOnce(bare);
        if (mySeq !== cliSeqOf(id)) return false;
        var url = st && st.authorizationUrl;
        var phase = (st && st.phase) || '';
        /* 每轮都把内核的实况文案写进弹窗（装包 / 等扫码 / 校验各阶段内核都给
         * message，钉钉还会把 CLI 的「请在浏览器中完成扫码授权」透传上来）。
         * 进度窗与扫码窗共用 #mcpCliPhase，一处刷新两处生效。
         * 旧实现只在 installing 阶段弹**一次** toast，弹窗正文永远是开窗时那句
         * 写死的「正在下载连接器运行环境…」——这正是用户误以为「在装 Node」的原因。 */
        if (st && st.message) setCliPhaseText(st.message);
        // 兜底：内核 message 为空时按阶段给一句可读文案，绝不留空。
        if (!(st && st.message) && phase) {
          setCliPhaseText(cliPhaseFallbackText(phase));
        }
        /* 进度面板（步骤条/字节/日志/耗时）每轮原地刷新 —— 面板不在了（已换成
         * 扫码窗或失败态）就返回 false，什么都不写。 */
        updateCliProgressModal(id, st, ticks);
        /* 授权页能不能内嵌由**内核实探**说了算（`authorizationEmbeddable` 三态）：
         *   * true  → 应用内 iframe 扫码窗；
         *   * false → 跳系统浏览器（`showCliBrowserModal`）；
         *   * null  → 探测中，**什么都不开**：既不开 iframe（否则可能白屏禁号，
         *             正是 2026-12-10 飞书那个「一直卡在弹框」），也不跳浏览器
         *             （可内嵌的厂商上会把用户赶出应用）。保持进度窗等下一轮。
         * 老内核没有这个字段（undefined）→ 按旧行为走 iframe（向后兼容）。 */
        /* 授权页能不能内嵌由**内核实探**说了算（`authorizationEmbeddable` 三态）：
         *   * true  → 应用内 iframe 扫码窗；
         *   * false → 跳系统浏览器（`showCliBrowserModal`）；
         *   * null  → 探测中，**什么都不开**：既不开 iframe（否则可能白屏禁号，
         *             正是 2026-12-10 飞书那个「一直卡在弹框」），也不跳浏览器
         *             （可内嵌的厂商上会把用户赶出应用）。保持进度窗等下一轮。
         * 老内核没有这个字段（undefined）→ 按旧行为走 iframe（向后兼容）。
         *
         * ⚠ 分支条件必须带 `opened !== url`：URL 变了**必须**重新走形态判定 ——
         * 探测结论是与 URL 绑定的（内核 set_auth_url 在 URL 变化时把 embeddable
         * 打回 null 再重探）。若按「URL 变了才进分支」之外还要求 embeddable 非空，
         * 而形态已经开过窗，就会出现「第一个 URL 禁嵌 → 跳了浏览器；第二个 URL
         * 可内嵌 → 却进不了分支」的互斥死角（URL 相同但结论从 null 变 true 时
         * 同样卡住）。所以这里把「URL 变了」与「结论已定」都作为进入条件。 */
        var embeddable = st ? st.authorizationEmbeddable : undefined;
        if (url && embeddable !== null && (url !== opened || embeddable !== shownEmbeddable)) {
          /* ⚠ 扫码窗已开时**绝不能**再调 showCliQrModal：它会整块重写 modal.innerHTML，
           * 把 #mcpCliQrFrame 这个 iframe 销毁重建 —— 用户正在扫的二维码直接作废。
           *
           * 内核 `set_auth_url` 明确「记录**最新**一个」且 `absorb_line` 对**每一行**
           * CLI 输出都尝试抓 URL，所以厂商 CLI 在等扫码期间只要再打印一行含白名单
           * URL 的提示（重复打 scode / 刷新提示 / JSON 里带链接），URL 就会变。
           * 旧实现在这里 `showCliQrModal(...)` → iframe 每变一次就重载一次，
           * 表现就是「二维码一直闪、扫了没反应、反复要重扫」。
           *
           * 现在：**形态没变**时，URL 变了只原地改 src / 链接，窗体骨架 / 步骤条 /
           * 日志全部保留，不打断流程；**形态变了**（iframe ↔ 浏览器）才重画窗体 ——
           * 这时本来也没有正在扫的二维码可打断。 */
          var firstTime = !opened;
          opened = url;
          shownEmbeddable = embeddable;
          if (embeddable === false) {
            /* 不可内嵌：跳系统浏览器。形态已是浏览器态时只更新链接，
             * **绝不**再开一次浏览器标签（会弹一串）。 */
            if (!browserOpened) {
              browserOpened = true;
              modalShown = showCliBrowserModal(id, url, st && st.message, false) || modalShown;
            } else {
              updateCliBrowserLink(url);
            }
          } else if (!modalShown || firstTime || browserOpened) {
            // browserOpened 说明当前是浏览器态窗体，URL/结论变了要换回 iframe 态。
            modalShown = showCliQrModal(id, url, st && st.message) || modalShown;
          } else {
            updateCliQrFrameUrl(url);
          }
        } else if (modalShown) {
          // 进度窗与扫码窗共用 #mcpCliPhase 这个节点：装包/授权/校验各阶段
          // 内核都会给出 message，这里实时刷新，用户不会以为「点了没反应」。
          // ⚠ 内核 message 为空时不能写空串把上面的兜底文案抹掉（那会让弹窗
          // 正文瞬间变空白）；按 phase 兜底，与上面同一口径。
          setCliPhaseText((st && st.message) || cliPhaseFallbackText(phase));
        }
        if (phase === 'done') {
          /* 必须刷新已安装索引：CLI 不落 settings.json，卡片 `+` 靠 cli/list 的
           * authorized 判定。不刷新就会出现「toast 说已连接、卡片还是 + 号」——
           * 正是 refreshInstalled 注释里点名的「看起来像没生效」。 */
          await refreshInstalled();
          if (mySeq !== cliSeqOf(id)) return false;
          cards();
          toast(m('cli_connected', '已连接'), 'success');
          return true;
        }
        if (phase === 'error') {
          throw new Error((st && st.error) || m('cli_failed', '连接失败'));
        }
      }
      // 超时：先让内核杀进程树（否则 npm/CLI 仍在后台跑并持有 profile 锁）。
      await api(CLI_API.cancel, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bare }),
      }).catch(function () {});
      throw new Error(m('cli_timeout', '授权超时，请重试'));
    } catch (e) {
      // 作废的流（用户已取消）不再打扰用户：既不弹错误也不重画弹框。
      if (mySeq !== cliSeqOf(id)) return false;
      // 失败时**保留弹框**并显示原因 + 重试入口，而不是关窗后只剩一个 toast：
      // 扫码失败（过期/拒绝/网络）后用户需要的是「再来一次」，不是「去找卡片」。
      errorShown = true;
      showCliErrorModal(id, (e && e.message) || m('cli_failed', '连接失败'));
      return false;
    } finally {
      /* 收口：**任何**出口（成功 / error / 超时 / api 抛异常 / 用户取消）都
       * 必须复位在途标记，否则用户会被永久锁死在授权页。
       *
       * ⚠ 只有**仍持有当前代际**的流才允许收口：被用户取消作废的旧流若也跑
       * finally，会把新流的弹框关掉（两个流抢同一个弹框）。作废流什么都不碰。
       * ⚠ 失败态弹框已由 catch 画好，这里**不能**再 closeDetail()（会把它一起
       * 关掉）；按钮转圈态由 install() 的 finally 统一复位，这里不重复处理
       * （重复复位会在「取消→立刻重试」时抹掉新一轮的锁）。 */
      if (mySeq === cliSeqOf(id)) {
        if (modalShown && !errorShown) closeCliQrModal(id);
        /* ⚠ 只清**自己**的在途标记：cliAuthId 是全局单值，用户在 A 流收尾前
         * 又点了 B 时它已经是 'B'；无条件清空会让 B 的 ×/遮罩/Esc 因
         * `if (state.cliAuthId)` 判空而**不发 cancel**，B 的 npm/等扫码进程
         * 留在后台并持有 profile 锁（2026-12-08 codereview）。 */
        if (state.cliAuthId === id) state.cliAuthId = '';
      }
    }
  }

  /**
   * CLI 连接**进度**弹框（无二维码时用）。
   *
   * # 为什么必须有（2026-12-08 用户报障「点击后显示下加载，然后就没有任何结果了」）
   *
   * 卡片右上角 `+` 走 `install()` → `connectCliConnector()`，**全程不经过
   * `showDetail()`**，所以 `#mcpMarketDetail` 一直是隐藏的。整段装包期（钉钉包
   * 实测 141MB；本机无 Node 时还要先下载 Node 运行时）界面上只有一个 14px 的
   * `+` 号在转 —— 用户完全看不出发生了什么，失败时更是直接静默结束。
   *
   * 所以连接流一开始就必须把弹框显示出来并写明当前阶段，失败态由
   * `showCliErrorModal` 原地替换（同一个节点，用户不用去找卡片）。
   */
  /* ─── CLI 连接进度面板（2026-12-07 用户报障）───────────────────────────────
   *
   * 用户原话：「企微、钉钉、飞书这些 CLI 完全用不了，点击就是弹框，如果是在安装
   * 环境或者下载 CLI，需要显示具体进度，不要搞半天展示个加载弹窗，而且这弹窗
   * 也不好看，交互这么差」。
   *
   * 旧实现（`showCliProgressModal`）整个 body 只有一个转圈 + 一行文案，而钉钉包
   * 实测 141MB、飞书要额外下载平台二进制，装包期长达数分钟 —— 用户看到的永远是
   * 同一句话，既不知道在干什么，也不知道还要多久，更看不到 npm 到底报了什么。
   *
   * 现在的面板给出三件**真实**信息（全部来自内核 `GET /mcp/cli/status`）：
   *   1. 四步步骤条（准备运行环境 → 下载安装 CLI → 扫码授权 → 校验授权），
   *      当前步高亮、已完成打勾、失败的标红；
   *   2. 字节进度条（内核每 500ms 统计已落盘字节；总量未知时退化为不确定态
   *      +「已下载 X MB」，绝不伪造百分比）；
   *   3. 实时日志（内核透传的 CLI/npm 可读输出，最多保留 20 行，自动滚到底）。
   * 「已耗时」曾是被障点：2026-12-09 用户拍板「那个时间没用就去掉」（与关闭×
   * 重叠），已从进度窗与扫码窗整体移除；内核 elapsedSecs 字段保留（诊断用）。
   *
   * ⚠ 面板**必须原地更新**（按 id 改 DOM），绝不能每轮重画 innerHTML：
   * 一来日志区会失去滚动位置，二来扫码 iframe 会被重建打断正在进行的扫码。
   * 内核返回缺字段时（老内核 / 端点降级）一律按 phase 推算步骤，绝不留空。 */
  var CLI_STEP_DEFS = [
    { id: 'runtime', key: 'cli_step_runtime', label: '准备运行环境' },
    { id: 'install', key: 'cli_step_install', label: '下载安装 CLI' },
    { id: 'auth', key: 'cli_step_auth', label: '扫码授权' },
    { id: 'verify', key: 'cli_step_verify', label: '校验授权' },
  ];

  /** 字节数 → 人类可读（进度面板用；0 与负数一律显示 0 B，不显示 NaN）。 */
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (i === 0 ? String(Math.round(n)) : n.toFixed(1)) + ' ' + units[i];
  }

  /** 秒 → m:ss / h:mm:ss（已耗时；负数/NaN 归零）。 */
  function fmtDuration(sec) {
    sec = Math.max(0, Math.floor(Number(sec) || 0));
    var s = sec % 60;
    var m = Math.floor(sec / 60) % 60;
    var h = Math.floor(sec / 3600);
    var pad = function (v) { return (v < 10 ? '0' : '') + v; };
    return h > 0 ? h + ':' + pad(m) + ':' + pad(s) : m + ':' + pad(s);
  }

  /** 内核 steps 字段 → 可渲染的四步；缺字段时按 phase 推算（老内核兜底）。
   *
   * 内核 phase 枚举：idle | installing | authorizing | verifying | done | error。
   * `installing` 覆盖「代装 Node 运行时」与「npm install」两段，内核给的 steps
   * 会把它们拆成 runtime / install 两步；没有 steps 时我们只能把 installing
   * 归到 install 步（runtime 步显示为已完成：多数机器本机就有 Node）。 */
  function cliStepsFromStatus(st) {
    var phase = (st && st.phase) || '';
    var byId = {};
    if (st && Array.isArray(st.steps)) {
      st.steps.forEach(function (s) { if (s && s.id) byId[String(s.id)] = s; });
    }
    var cur = phase === 'installing' ? 1
      : phase === 'authorizing' ? 2
        : phase === 'verifying' ? 3 : -1;
    return CLI_STEP_DEFS.map(function (def, i) {
      var k = byId[def.id];
      var state = k && k.state ? String(k.state) : '';
      var detail = k && k.detail ? String(k.detail) : '';
      if (!state) {
        if (phase === 'done') state = 'done';
        else if (phase === 'error') state = i === 0 ? 'failed' : 'pending';
        else if (phase === 'idle' || cur < 0) state = 'pending';
        else state = i < cur ? 'done' : (i === cur ? 'running' : 'pending');
      }
      return { id: def.id, label: m(def.key, def.label), state: state, detail: detail };
    });
  }

  /** 原地刷新进度面板。返回 false = 面板已不在（已换成扫码窗 / 失败态 / 已关），
   *  调用方据此停止写 DOM。 */
  function updateCliProgressModal(id, st, ticks) {
    void id;
    var stepsEl = document.getElementById('mcpCliSteps');
    if (!stepsEl) return false;
    stepsEl.innerHTML = cliStepsFromStatus(st).map(function (s) {
      return '<div class="mcp-cli-step mcp-cli-step-' + esc(s.state) + '">' +
        '<span class="mcp-cli-step-dot"></span>' +
        '<span class="mcp-cli-step-label">' + esc(s.label) + '</span>' +
        (s.detail ? '<span class="mcp-cli-step-detail">' + esc(s.detail) + '</span>' : '') +
        '</div>';
    }).join('');

    /* 字节进度：只有内核真的报出已落盘字节才显示，绝不凭空画一个 0% 的空条。
     * total 未知（npm 不告诉我们包大小）时用不确定态 + 绝对值，百分比是假的。 */
    var bytesWrap = document.getElementById('mcpCliBytes');
    var got = Number(st && st.receivedBytes) || 0;
    var total = Number(st && st.totalBytes) || 0;
    if (bytesWrap) {
      if (got > 0) {
        bytesWrap.style.display = '';
        var pct = total > 0 ? Math.min(99, Math.round(got * 100 / total)) : 0;
        var fill = document.getElementById('mcpCliBarFill');
        if (fill) {
          fill.style.width = (total > 0 ? pct : 100) + '%';
          fill.classList.toggle('indeterminate', total <= 0);
        }
        var bt = document.getElementById('mcpCliBytesText');
        if (bt) {
          bt.textContent = total > 0
            ? fmtBytes(got) + ' / ' + fmtBytes(total) + '（' + pct + '%）'
            : tMsg('cli_progress_downloaded', '已下载 {msg}', fmtBytes(got));
        }
      } else {
        bytesWrap.style.display = 'none';
      }
    }

    /* 已耗时节点已按用户要求（2026-12-09「那个时间没用就去掉」）整体移除。
     * 这里保留防御性写法：万一未来有别的视图重新放了 #mcpCliElapsed，
     * 也按内核 elapsedSecs 刷新（缺字段时用累计 tick 推算，绝不用 Date.now()）。 */
    var el = document.getElementById('mcpCliElapsed');
    if (el) {
      var sec = (st && st.elapsedSecs != null)
        ? Number(st.elapsedSecs)
        : Math.round((Number(ticks) || 0) * CLI_POLL_TICK_MS / 1000);
      el.textContent = fmtDuration(sec);
    }

    var logEl = document.getElementById('mcpCliLog');
    if (logEl) {
      var lines = (st && Array.isArray(st.log)) ? st.log.slice(-20) : [];
      var html = lines.map(function (l) {
        return '<div class="mcp-cli-log-line">' + esc(l) + '</div>';
      }).join('');
      /* 只在内容真的变了才写 DOM 并滚到底：每轮重写会让用户无法往上翻日志。 */
      if (logEl._lastHtml !== html) {
        logEl.innerHTML = html;
        logEl._lastHtml = html;
        logEl.scrollTop = logEl.scrollHeight;
      }
    }
    return true;
  }

  function showCliProgressModal(id, text) {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal) return false;
    modal.style.display = 'flex';
    modal.setAttribute('data-current', id);
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box mcp-cli-progress-box">' +
      '  <button type="button" class="mcp-market-modal-close" data-cli-cancel aria-label="close">×</button>' +
      '  <div class="mcp-market-modal-body mcp-cli-progress-body">' +
      /* 2026-12-09：标题行不再放「已耗时」。它与右上角悬浮的 × 挤在一起
       * （用户报障原话），且对「还要等多久」没有真实指导意义——装包时长由
       * 网络与包体积决定，秒表只会让人误以为卡死。真实进度看步骤条、
       * 字节进度与实时日志。 */
      '    <div class="mcp-cli-progress-head">' +
      '      <div class="mcp-market-loading-dot"></div>' +
      '      <div class="mcp-cli-progress-title">' +
      esc(m('cli_progress_title', '正在连接连接器')) + '</div>' +
      '    </div>' +
      '    <div class="mcp-cli-steps" id="mcpCliSteps"></div>' +
      '    <div class="mcp-cli-bytes" id="mcpCliBytes" style="display:none">' +
      '      <div class="mcp-cli-bar"><div class="mcp-cli-bar-fill" id="mcpCliBarFill"></div></div>' +
      '      <div class="mcp-cli-bytes-text" id="mcpCliBytesText"></div>' +
      '    </div>' +
      '    <div class="mcp-market-err-text mcp-cli-phase" id="mcpCliPhase">' + esc(text || '') + '</div>' +
      '    <div class="mcp-cli-log-title">' + esc(m('cli_progress_log', '实时日志')) + '</div>' +
      '    <div class="mcp-cli-log" id="mcpCliLog"></div>' +
      '  </div>' +
      '  <div class="mcp-market-modal-foot">' +
      '    <button type="button" class="mcp-market-cancel-btn" data-cli-cancel>' +
      esc(m('cancel', '取消')) + '</button>' +
      '  </div>' +
      '</div>';
    /* 立刻画一次初始步骤条：不等第一次轮询（1s 后）才出骨架，
     * 否则开窗瞬间仍然是一个空壳，与旧版「只有转圈」观感无差别。 */
    updateCliProgressModal(id, null, 0);
    return true;
  }

  /** CLI 连接失败的弹框：与详情失败态同骨架（可关、可重试），并写明真实原因。
   *
   * 旧实现失败只弹一个 toast 就把弹框关了，用户看到「连接失败」却没有任何
   * 下一步入口，得自己回忆去哪张卡片重试。扫码类失败（二维码过期 / 手机上
   * 点了拒绝 / 网络抖动）绝大多数重扫一次就好，所以重试入口必须留在原地。
   *
   * # 2026-12-08 用户报障「点企微/钉钉/飞书转一会儿就什么都没了」
   *
   * 真因有两条，缺一不可：
   *  1. **弹窗从未打开过**。卡片右上角 `+` 走 `install()` → `connectCliConnector()`，
   *     全程不经过 `showDetail()`，`#mcpMarketDetail` 的 `display` 还是 `none` 且
   *     `innerHTML` 为空。此时 `showCliErrorModal` 画进一个隐藏节点，用户**什么都
   *     看不到**，只有 install() 兜底的一句 toast——而 CLI 分支的 catch 明确
   *     「不再叠红 toast」（`if (!isCliItem(id)) toast(...)`），于是失败被**完全
   *     静默吞掉**。这正是「转一会儿就没有任何结果」。
   *  2. 内核侧缺 npm 时不代装（已由 `npm_program_or_install` 修）。
   *
   * 所以这里必须**无条件**把弹窗显示出来（`style.display='flex'`），不能假设
   * 「调用方已经开过窗」。 */
  function showCliErrorModal(id, message) {
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal) { toast(tMsg('install_failed', '安装失败：{msg}', message), 'error'); return; }
    modal.style.display = 'flex';
    modal.setAttribute('data-current', id);
    modal.innerHTML = '' +
      '<div class="mcp-market-modal-box">' +
      '  <button type="button" class="mcp-market-modal-close" data-close aria-label="close">×</button>' +
      '  <div class="mcp-market-modal-body mcp-market-err-body">' +
      '    <div class="mcp-market-err-icon" aria-hidden="true">!</div>' +
      '    <div class="mcp-market-err-text">' +
      esc(tMsg('cli_failed_reason', '连接失败：{msg}', message)) + '</div>' +
      '  </div>' +
      '  <div class="mcp-market-modal-foot">' +
      '    <button type="button" class="mcp-market-cancel-btn" data-close>' + esc(m('cancel', '取消')) + '</button>' +
      '    <button type="button" class="mcp-market-install-btn" data-cli-retry data-id="' + esc(id) + '">' +
      esc(m('retry', '重试')) + '</button>' +
      '  </div>' +
      '</div>';
  }

  /** 断开 CLI 连接器：删隔离 profile（厂商凭据随之消失）+ 撤下技能。
   *
   * 旧版本前端完全没有这个入口（CLI_API 只有 4 个键），用户扫码连上后永久卡在
   * 「已安装」态，只能手工去删 `~/.gwork/connector-cli/<id>/state.json`。
   */
  async function disconnectCliConnector(id) {
    var bare = bareCliId(id);
    if (installing[id]) return;
    /* 令牌守卫（2026-12-08 codereview P2-8）：与 `install()` 同款 —— 断开期间用户
     * 可能已经点了「连接」开新一轮流，旧 finally 无条件 `setInstalling(false)`
     * 会把新一轮刚上的锁抹掉（界面可点、内存锁空的脱节态）。只有仍持有本令牌
     * 的那一次才复位。⚠ 令牌必须在 setInstalling(true) **之后**落（它会写 true）。 */
    var myLock = {};
    setInstalling(id, true);
    installing[id] = myLock;
    try {
      await api(CLI_API.disconnect, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: bare }),
      });
      await refreshInstalled();
      cards();
      toast(m('cli_disconnected', '已断开连接'), 'success');
      closeDetail();
    } catch (e) {
      toast((e && e.message) || m('cli_disconnect_failed', '断开失败'), 'error');
    } finally {
      if (installing[id] === myLock) setInstalling(id, false);
    }
  }

  async function install(id, env) {
    if (!id) return;
    if (installing[id]) return;            // 在途：连点直接忽略
    /* 已安装收口兜底（2026-11 用户拍板）：弹窗主按钮已按 isInstalled 渲染为
     * 禁用态，这里再挡一层外部直调 / 索引晚到导致的重复提交，绝不装出
     * name-2 副本。重连入口在「已安装」页的开关。 */
    if (isInstalled(id)) return;
    /* 本次 install 调用的代际标记。CLI 流程里用户可以「取消 → 立刻重试」：
     * 旧 install() 的 finally 若无条件 setInstalling(id,false)，会**把新一轮
     * 刚上的锁抹掉**（两个流抢同一个卡片按钮，出现「界面可点、内存锁空」的
     * 脱节态，正是 installing 注释里点名的故障）。只有仍持有锁的那一次才复位。 */
    var myLock = {};
    // ⚠ 顺序：先 setInstalling(true) 再放令牌。setInstalling 内部会把 installing[id]
    // 写成布尔 true，先放令牌会被它覆盖，finally 里 `=== myLock` 永远不成立，
    // 锁就永久卡住（卡片 `+` 号一直转）。令牌必须在 setInstalling 之后落。
    setInstalling(id, true);
    installing[id] = myLock;
    try {
      /* CLI 形态分流（2026-12）：厂商官方 CLI 不是 MCP 服务，装不进 mcpServers。
       * 必须先于下面的取详情/认证/提交整段逻辑。 */
      if (isCliItem(id)) { await connectCliConnector(id); return; }
      // 详情弹窗会带 env；卡片直装时先取详情，若存在必填 env 则弹出表单让用户补，
      // 而不是把空值直接提交给后端（后端会 400 提示缺哪些键）。
      if (!env) {
        var d = state.detailCache[id] || await api(API.detail + '?id=' + encodeURIComponent(id));
        state.detailCache[id] = d;
        var required = ((d && d.env_schema && d.env_schema.required) || []);
        if (required.length) { await showDetail(id); return; }
        env = {};
      }
      /* 认证分流：先用 /auth/state?name= 判断分支。
       * 后端 /auth/state|token|start 都要求连接器已落 settings.json，
       * 因此「新装」必须先 install 再弹认证框；已装（state.ok）则先弹框，
       * 认证成功后继续原安装流程。authType == 'none' 时原流程一字不改。 */
      var auth = window.McpAuth || {};
      var proceed = true;
      if (typeof auth.state === 'function') {
        var st = await auth.state(id).catch(function () { return null; });
        if (st && st.ok && st.authType && st.authType !== 'none' && st.needsAuth
            && typeof auth.openDialog === 'function') {
          proceed = await auth.openDialog(id, function () {
            if (window._settingsMcp && window._settingsMcp.load) window._settingsMcp.load();
          });
          if (!proceed) return;               // 弹窗已接管，认证未完成不提交
        }
      }
      var data = await submitInstall(id, env);
      /* 新装落盘后再查一次：此刻 /auth/state 才认识这个连接器。用后端返回的
       * 真实 installed 名称（不是市场 id）逐个判断；needsAuth 为真则弹出
       * token 模态框 / OAuth 等待框，成功后刷新列表（重新连接）。 */
      var names = (data && data.installed) || [];
      if (proceed && typeof auth.openDialog === 'function' && typeof auth.state === 'function') {
        names.forEach(function (name) {
          /* 只对确实需要认证的连接器弹框：已装且已有凭据时保持「已连接」安静态，
           * 不打断用户（重新连接 / 清除凭据入口在手动表单编辑时提供）。 */
          Promise.resolve(auth.state(name)).then(function (st) {
            if (!st || !st.ok || !st.needsAuth) return null;
            return auth.openDialog(name, function () {
              if (window._settingsMcp && window._settingsMcp.load) window._settingsMcp.load();
              if (window._skills && window._skills.refresh) window._skills.refresh();
            });
          }).catch(function () {});
        });
      }
    } catch (e) {
      // CLI 流程失败已在 connectCliConnector 里画了带「重试」的失败弹框，
      // 这里不再叠一个红 toast（两处报错信息重复，且用户真正需要的是重试按钮）。
      if (!isCliItem(id)) toast(tMsg('install_failed', '安装失败：{msg}', e.message), 'error');
    } finally {
      // 只有仍持有锁的那一次才复位：CLI「取消→立刻重试」时，旧 install() 的
      // finally 若无条件复位，会把新一轮刚上的锁抹掉（界面可点、内存锁空）。
      if (installing[id] === myLock) setInstalling(id, false);
    }
  }

  /** 原安装请求体（env_schema 输入与提示完全保持原样）。
   *
   *  修1：后端 install 现在透传 connectErrors（mcp_server_add 返回 code 200
   *  但 connected:false + connectError 的「已落盘但连不上」名单）。非空时
   *  必须弹 warning「已保存，但连接失败」，绝不弹绿色「已安装」假成功；
   *  全部连接成功才走原有 success toast。installed 语义仍是「已落盘名单」。 */
  async function submitInstall(id, env) {
    var data = await api(API.install, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: id, env: env }),
    });
    var names = (data && data.installed) || [];
    var errs = (data && data.connectErrors) || [];
    /* 缺运行时（后端 MissingProgram → connectErrors[].runtime）：不算报错，
     * 不弹错误 toast —— 直接进「正在下载运行环境」进度弹窗自动代装，装好
     * 自动重连，全部成功才报「安装完成」（offerRuntimeInstall 内负责成功
     * toast）。其余失败（网络/凭据/不可代装命令）如实 warning，绝不假成功。 */
    rtState.rounds = 0;                     // 新一轮安装：续装轮次清零
    var rtEntries = errs.filter(function (e) { return e && e.runtime && e.runtimeInstallable !== false; });
    var hardErrs = errs.filter(function (e) { return rtEntries.indexOf(e) < 0; });
    if (hardErrs.length) {
      var msg = hardErrs.map(function (e) {
        return (e && e.name ? e.name + ': ' : '') + ((e && e.error) || '');
      }).join('; ');
      toast(tMsg('saved_connect_failed', '已保存，但连接失败：{msg}', msg), 'warning');
    }
    if (rtEntries.length) {
      await offerRuntimeInstall(rtEntries);
    } else if (!errs.length) {
      toast(names.length
        ? tMsg('installed_names', '已安装：{msg}', names.join(', '))
        : m('installed', '已安装'), 'success');
    }
    closeDetail();
    /* 修4：安装落盘后刷新 installed 索引并只重画卡片区（不整页 reload）。
     * 连接失败的条目也已落盘，同样按已安装渲染（口径 = 已落盘）。 */
    refreshInstalled().then(function () { cards(); });
    if (window._settingsMcp && window._settingsMcp.load) window._settingsMcp.load();
    if (window._skills && window._skills.refresh) window._skills.refresh();
    return data;
  }

  // ─── 运行时（uv/Node）自动代装 ───────────────────────────────────────────
  //
  // 2026-11 报障「blender: 检测失败: program not found」：目录条目大量依赖
  // uvx/npx 启动器，本机没装对应运行时则 spawn 必败。用户二次拍板：
  // 「不要提示报错，缺少环境就静默安装，只是交互上提示用户在下载运行环境，
  //   不要再让用户确认点击；运行环境安装完成，整个连接器才安装完成」。链路：
  //   install 响应 connectErrors[].runtime（后端 MissingProgram 结构化透传）
  //   → 进度弹窗立即 POST runtime/install（零确认点击）→ status 轮询进度条
  //   → done 后自动 toggle 重连已落盘条目 → 全部重连成功才报「安装完成」；
  //   重连仍缺别的运行时则自动续装（有轮次上限防死循环）。
  //   失败才显示错误 + 重试/关闭按钮。
  // 弹窗骨架复用 mcp-auth.css（认证弹窗同源视觉），不新建样式文件。

  /* gen = 弹窗代际号：每次开新弹窗 +1。在途的轮询/重连回调只有仍持有当前
   * 代际才允许写 UI / 续装 / finish——否则关闭旧弹窗后立刻开新弹窗（或续装
   * 换运行时）时，旧回调会把错误写进新弹窗、甚至用旧名单误报「已安装」。 */
  var rtState = { gen: 0, pollTimer: null, cancelled: false, rounds: 0 };

  function rtName(id) {
    return id === 'uv' ? 'uv (astral)' : 'Node.js';
  }

  function closeRuntimeDialog() {
    if (rtState.pollTimer) { clearTimeout(rtState.pollTimer); rtState.pollTimer = null; }
    var el = document.getElementById('mcpRuntimeOverlay');
    if (el) el.remove();
  }

  /** 命令级入口（手动添加/编辑表单用）：check 探测命令 → 可代装则直接
   *  进自动代装进度弹窗（无需用户确认）。command 如 "uvx"；
   *  names = 装好后要重连的已落盘连接器名。 */
  async function offerRuntimeForCommand(command, names) {
    if (!command) return false;
    var st;
    try {
      st = await api(API.runtimeCheck + '?command=' + encodeURIComponent(command));
    } catch (_) { return false; }
    if (!st || st.resolved || !st.runtime || !st.installable) return false;
    rtState.rounds = 0;                     // 新一轮安装：续装轮次清零
    return offerRuntimeInstall([{ name: (names && names[0]) || '', runtime: st.runtime, runtimeInstallable: true }].concat(
      (names || []).slice(1).map(function (n) { return { name: n, runtime: st.runtime, runtimeInstallable: true }; })));
  }

  /** 缺运行时自动代装。entries = connectErrors 里带 runtime 字段的条目；
   *  carryFailed = 上一轮续装携带的硬失败（本弹窗最终失败时必须一并展示，
   *  成功时也必须如实提示这些条目没连上，绝不静默吞掉）。
   *  弹窗出现即自动开始下载（零确认点击），只展示「正在下载运行环境」进度。
   *  resolve(true) = 运行时装好且全部重连成功（此刻才报「安装完成」）；
   *  resolve(false) = 下载失败 / 重连仍失败 / 用户中途关闭。 */
  function offerRuntimeInstall(entries, carryFailed, carryOk) {
    var pick = null;
    for (var i = 0; i < entries.length; i++) {
      if (entries[i] && entries[i].runtime && entries[i].runtimeInstallable !== false) { pick = entries[i]; break; }
    }
    if (!pick) return Promise.resolve(false);
    var runtime = pick.runtime;
    var names = entries.filter(function (e) { return e && e.runtime === runtime; })
      .map(function (e) { return e.name; });
    closeRuntimeDialog();
    var gen = ++rtState.gen;                // 新弹窗代际：旧弹窗在途回调即刻失效
    /* 同一弹窗内混合运行时（如 uvx 条目 + npx 条目同装）：先装 pick 的运行时、
     * 只重连它的条目；其余运行时的条目并入续装名单，装完接着装下一个——
     * 否则它们被静默丢弃，永远停在「已落盘未连接」。 */
    var restEntries = entries.filter(function (e) {
      return e && e.runtime && e.runtimeInstallable !== false && e.runtime !== runtime;
    });
    var overlay = document.createElement('div');
    overlay.className = 'mcp-auth-overlay';
    overlay.id = 'mcpRuntimeOverlay';
    overlay.innerHTML =
      '<div class="mcp-auth-dialog" role="dialog" aria-modal="true">' +
      '  <div class="mcp-auth-header"><span class="mcp-auth-title">' +
      esc(m('rt_title', '正在安装运行环境')) + '</span></div>' +
      '  <div class="mcp-auth-body">' +
      '    <div class="mcp-auth-help-text">' +
      esc(tMsg('rt_need', '连接器需要 {msg} 运行环境，正在自动下载安装…', rtName(runtime))) + '</div>' +
      '    <div class="mcp-auth-help-text">' +
      esc(m('rt_source', '正在从官方渠道下载并安装到应用目录（不修改系统 PATH，无需管理员权限）。')) + '</div>' +
      '    <div class="mcp-auth-runtime-progress" id="mcpRuntimeProgress">' +
      '      <div class="mcp-auth-runtime-bar"><div class="mcp-auth-runtime-bar-fill" id="mcpRuntimeBarFill"></div></div>' +
      '      <div class="mcp-auth-help-text" id="mcpRuntimePhase">' +
      esc(tMsg('rt_downloading', '正在下载运行环境… {msg}', '0%')) + '</div>' +
      '    </div>' +
      '    <div class="mcp-auth-error" id="mcpRuntimeError" style="display:none"></div>' +
      '  </div>' +
      '  <div class="mcp-auth-footer" id="mcpRuntimeFooter" style="display:none">' +
      '    <button type="button" class="mcp-auth-btn mcp-auth-btn-ghost" data-rt-close>' +
      esc(m('cancel', '取消')) + '</button>' +
      '    <button type="button" class="mcp-auth-btn mcp-auth-btn-primary" id="mcpRuntimeRetry">' +
      esc(m('retry', '重试')) + '</button>' +
      '  </div>' +
      '</div>';
    document.body.appendChild(overlay);
    return new Promise(function (resolve) {
      var settled = false;
      function finish(ok) {
        if (settled) return;
        settled = true;
        closeRuntimeDialog();
        resolve(ok);
      }
      rtState.cancelled = false;
      overlay.querySelectorAll('[data-rt-close]').forEach(function (b) {
        b.addEventListener('click', function () { rtState.cancelled = true; finish(false); });
      });
      /* 失败后才出现的「重试」：重新走一遍自动安装（不是安装前的确认门）。
       * gen 失效（弹窗已被新安装取代）后不再响应，避免旧弹窗幽灵重连。 */
      overlay.querySelector('#mcpRuntimeRetry').addEventListener('click', function () {
        if (gen !== rtState.gen) return;
        rtState.cancelled = false;
        overlay.querySelector('#mcpRuntimeFooter').style.display = 'none';
        overlay.querySelector('#mcpRuntimeError').style.display = 'none';
        overlay.querySelector('#mcpRuntimeProgress').style.display = '';
        overlay.querySelector('#mcpRuntimeBarFill').style.width = '0%';
        startRuntimeInstall(runtime, names, restEntries, carryFailed || [], carryOk || [], gen, overlay, finish);
      });
      /* 用户拍板：不要确认点击 —— 弹窗挂载即自动开始下载安装。 */
      startRuntimeInstall(runtime, names, restEntries, carryFailed || [], carryOk || [], gen, overlay, finish);
    });
  }

  async function startRuntimeInstall(runtime, names, restEntries, carryFailed, carryOk, gen, overlay, finish) {
    if (gen !== rtState.gen) return;
    var errBox = overlay.querySelector('#mcpRuntimeError');
    var phaseEl = overlay.querySelector('#mcpRuntimePhase');
    var fill = overlay.querySelector('#mcpRuntimeBarFill');
    /* alive：本弹窗仍是当前弹窗且未被取消。所有 await 之后都必须重查——
     * 用户关闭 / 续装换弹窗发生在 await 期间时，旧回调不得再写 UI 或续装。
     * 判据用节点身份（=== 当前 overlay）而非仅存在性：换弹窗后旧节点已
     * remove，但新节点同 id 存在，只查存在性会把旧回调写进新弹窗。 */
    function alive() {
      return !rtState.cancelled && gen === rtState.gen
        && document.getElementById('mcpRuntimeOverlay') === overlay;
    }
    function showErr(msg) {
      if (!alive()) return;
      errBox.textContent = msg;
      errBox.style.display = '';
      overlay.querySelector('#mcpRuntimeProgress').style.display = 'none';
      overlay.querySelector('#mcpRuntimeFooter').style.display = '';
    }
    try {
      await api(API.runtimeInstall, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runtime: runtime }),
      });
    } catch (e) {
      showErr(tMsg('rt_failed', '运行环境安装失败：{msg}', e.message));
      return;
    }
    if (!alive()) return;
    function poll() {
      rtState.pollTimer = setTimeout(async function () {
        if (!alive()) return;
        var st;
        try {
          st = await api(API.runtimeStatus + '?runtime=' + encodeURIComponent(runtime));
        } catch (e) {
          showErr(tMsg('rt_failed', '运行环境安装失败：{msg}', e.message));
          return;
        }
        if (!alive()) return;               // 弹窗已关闭 / 已被新安装取代
        if (st.phase === 'downloading') {
          var pct = st.total > 0 ? Math.min(99, Math.round(st.received * 100 / st.total)) : 0;
          fill.style.width = pct + '%';
          phaseEl.textContent = tMsg('rt_downloading', '正在下载运行环境… {msg}',
            st.total > 0 ? pct + '%' : Math.round(st.received / 1024) + ' KB');
          poll();
        } else if (st.phase === 'extracting') {
          fill.style.width = '100%';
          phaseEl.textContent = m('rt_extracting', '正在解压安装…');
          poll();
        } else if (st.phase === 'done') {
          fill.style.width = '100%';
          phaseEl.textContent = m('rt_done', '运行环境安装完成，正在连接连接器…');
          /* 运行环境装好 ≠ 连接器装好：必须重连并核实结果，全部成功
           * 才报「安装完成」；仍缺别的运行时（含同批混合运行时的其余条目）
           * 则自动续装（上限 3 轮防死循环）。 */
          var results = await reconnectServers(names);
          if (!alive()) return;
          var again = results.filter(function (r) { return r && r.runtime && r.runtimeInstallable !== false; })
            .concat(restEntries);
          /* 硬失败 = 本轮非运行时失败 + 上一轮续装携带的失败（绝不吞掉）。 */
          var failed = results.filter(function (r) { return r && !r.ok && again.indexOf(r) < 0; })
            .concat(carryFailed || []);
          if (again.length && rtState.rounds < 3) {
            rtState.rounds += 1;
            /* 续装换弹窗会 ++gen，旧回调自此失效；硬失败带进新弹窗一并如实
             * 展示（否则 A 失败 + B 续装成功会把 A 的失败静默吞掉）；本轮
             * 已成功的名单同样携带，最终成功 toast 涵盖全部装好的条目。 */
            var okSoFar = results.filter(function (r) { return r && r.ok; })
              .map(function (r) { return r.name; }).concat(carryOk || []);
            var next = await offerRuntimeInstall(again, failed, okSoFar);
            finish(next);
            return;
          }
          if (!failed.length && !again.length) {
            /* 成功名单 = 本轮重连成功 + 前几轮已成功（续装携带）——混合
             * 运行时批次分轮完成，只报最后一轮会把先装好的条目漏掉。 */
            var okNames = results.filter(function (r) { return r && r.ok; })
              .map(function (r) { return r.name; }).concat(carryOk || []);
            toast(tMsg('installed_names', '已安装：{msg}', okNames.join(', ')), 'success');
            finish(true);
          } else {
            /* again 非空但轮次用尽：这些条目仍缺运行时，同样如实计入失败。 */
            var allFailed = failed.concat(again);
            var msg = allFailed.map(function (r) {
              return (r.name ? r.name + ': ' : '') + (r.error || '');
            }).join('; ') || tMsg('rt_conn_failed', '运行环境已安装，但连接器仍未连接成功：{msg}', names.join(', '));
            showErr(tMsg('rt_conn_failed', '运行环境已安装，但连接器仍未连接成功：{msg}', msg));
          }
        } else if (st.phase === 'error') {
          showErr(tMsg('rt_failed', '运行环境安装失败：{msg}', st.error || ''));
        } else {
          poll();
        }
      }, 600);
    }
    poll();
  }

  /** 代装完成后重连已落盘条目：toggle off→on 走后端 sync_engine 热插拔，
   *  与手动开关完全同链路（不新增重连端点）。返回逐条结果
   *  {name, ok, error, runtime, runtimeInstallable}——调用方据此判定
   *  「整个连接器是否安装完成」，不再失败静默。 */
  async function reconnectServers(names) {
    var out = [];
    for (var i = 0; i < names.length; i++) {
      var r = { name: names[i], ok: false, error: '' };
      try {
        await api('/web/settings/mcp/servers/toggle', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: names[i], enabled: false }),
        });
        var resp = await api('/web/settings/mcp/servers/toggle', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: names[i], enabled: true }),
        });
        r.ok = !!(resp && resp.connected !== false);
        if (!r.ok) {
          r.error = resp.connectError || resp.message || '';
          /* 重连仍缺运行时（后端 mcp_saved_outcome 透传 missingCommand）：
           * 查 check 拿结构化 runtime，交给上层自动续装。 */
          if (resp.missingCommand) {
            var st = await api(API.runtimeCheck + '?command=' + encodeURIComponent(resp.missingCommand)).catch(function () { return null; });
            if (st && st.runtime && st.installable) { r.runtime = st.runtime; r.runtimeInstallable = true; }
          }
        }
      } catch (e) { r.error = (e && e.message) || ''; }
      out.push(r);
    }
    if (window._settingsMcp && window._settingsMcp.load) window._settingsMcp.load();
    refreshInstalled().then(function () { cards(); });
    return out;
  }

  // ─── 对外 ────────────────────────────────────────────────────────────────
  window._mcpMarket = {
    /* 只登记宿主节点，不发请求：applyConnView 每次显隐都会调它；
     * 首次挂载的补载统一由 app-skills.js 的「grid 为空才 load」分支负责，
     * 加载入口唯一，不存在 setHost 与显式 load() 的双请求路径。 */
    setHost: function (selector) {
      state.root = typeof selector === 'string' ? document.querySelector(selector) : selector;
    },
    load: async function () {
      if (!state.root) return;
      /* 列表立即发出；分类缺失时异步回填（不阻塞首屏，见 setSource 注释）。 */
      var src = state.source;
      if (!state.categories.length && !catCache[src]) {
        ensureCategories(src).then(function () {
          if (state.source === src) { syncChrome(); refreshCatBar(); }
        });
      }
      await load();
    },
    search: function (kw) { state.search = kw || ''; state.page = 1; return load(); },
    /* 源切换（app-skills.js 二级导航「魔搭/腾讯云/Smithery」分派）。 */
    setSource: setSource,
    getSource: function () { return state.source; },
    sources: SOURCES.slice(),
    /* 只重置查询词、不发请求：主 tab / 二级视图切换时用来作废幽灵过滤，
     * 真正的重查由切换流程里那次 load() 统一发出（避免重复请求）。 */
    clearSearch: function () { state.search = ''; state.page = 1; },
    showDetail: showDetail,
    install: install,
    /* 手动添加/编辑表单的缺运行时自动代装（app-settings-mcp.js doSave 失败分支）。 */
    offerRuntime: offerRuntimeForCommand,
    refresh: function () { return load(); },
    /* 无限滚动对外面：技能页滚动分派与「没有更多」判定用。 */
    hasMore: function () { return hasMorePages(); },
    loadMore: loadMore,
  };

  /* Escape 关闭弹窗（与技能详情弹窗同体验）。持久节点一次性绑定，不随 render 累积。
   * ⚠ CLI 连接流在途时，Esc 必须与 ×/遮罩/取消按钮同样走 cancelCliConnector：
   * 直接 closeDetail 只会把窗口藏起来，内核的 npm install / 等扫码进程继续跑、
   * 轮询继续到超时，成功后还会弹「已连接」toast（2026-12-08 codereview）。 */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal || modal.style.display === 'none' || modal.style.display === '') return;
    if (state.cliAuthId) { cancelCliConnector(state.cliAuthId); return; }
    closeDetail();
  });

  window.addEventListener('i18n:localeChanged', function () {
    if (state.root) render();
    /* 弹窗已提升为持久节点，render() 不再重建它 —— 语言切换后若弹窗正开着，
     * 里面的名称/描述/readme 会停留在旧语言。用 detailCache 就地重绘（不重发请求）。
     *
     * ⚠ **CLI 弹框在途时必须整段跳过**（2026-12-09 codereview P2）：进度窗/扫码窗/
     * 失败窗同样是 display='flex' + data-current=<id>，无条件 showDetail(id) 会
     * ① 把 #mcpCliQrFrame 销毁 → 用户正在扫的二维码当场作废；
     * ② 把弹框换成详情页，而 state.cliAuthId 仍留着 → 详情页的 × 是 data-close，
     *    只关窗**不发 cancel**，内核的 npm/等扫码进程继续跑并持有 profile 锁。
     * CLI 窗里的文案本来就是内核实时给的 message，下一轮轮询会覆盖成新语言，
     * 这里不重绘没有任何语言滞留问题。 */
    if (state.cliAuthId) return;
    var modal = document.getElementById('mcpMarketDetail');
    if (!modal || modal.style.display !== 'flex') return;
    /* 失败态/进度态残留的 CLI 骨架（含 #mcpCliSteps）同样不能换成详情页：
     * 它们不是详情页，重绘会丢掉错误原因与重试入口。 */
    if (modal.querySelector('#mcpCliSteps, #mcpCliQrFrame')) return;
    var id = modal.getAttribute('data-current');
    if (id) showDetail(id);
  });
})();
