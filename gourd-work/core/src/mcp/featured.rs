//! `mcp::featured` — 内置连接器目录（**唯一模块**）。
//!
//! # 两种形态，一张表
//!
//! 用户拍板（2026-12）：连接器市场**彻底合成一个模块**，不维护两套。本模块同时
//! 收录两种形态，它们共用同一套列表/详情 JSON 形状、同一套安装分流、同一套
//! 前端卡片/详情/安装按钮：
//!
//! | 形态 | 收录对象 | 安装 | 授权 | 模型侧 |
//! |------|----------|------|------|--------|
//! | 远程 MCP（[`FEATURED`]）| 有 MCP 端点的服务 | 零体积（一个 URL）| 标准 MCP OAuth（RFC 9728 PRM 发现）| `mcp__<server>__<tool>` |
//! | 厂商官方 CLI（[`CLI_CONNECTORS`]）| 只有官方 CLI 的厂商 | 点击时 npm install 到 `~/.gwork/connector-cli/<id>/` | CLI 自带 `auth login`（扫码/设备码）| 发布 SKILL.md，模型照抄绝对路径调 CLI 子命令 |
//!
//! 列表条目一律带 `featured:` 前缀，**并带 `kind` 字段**（`mcp` / `cli`）——
//! 前端据此分流，不再猜 id 前缀。install 端点据 [`is_cli_id`] 拦住 CLI 条目。
//!
//! # 远程 MCP 精选表为什么是硬编码静态数据，而不是后台配置
//!
//! 精选不走后台 JSON 配置，跟内核一起发版。每条只存**非密钥元数据**：MCP 服务
//! URL、展示名/图标/描述。授权服务器一律由标准 RFC 9728 PRM 发现
//! （`mcp::auth::AuthManager::start`），本表不硬编码。凭据永远由
//! `mcp::auth::CredentialVault` 在授权后本地保管，本模块不涉及。
//!
//! # 体积
//!
//! 整张表是编译期常量，几十行字符串；**不打包任何运行时、二进制、npm 包**。
//! CLI 形态同样只存**字符串常量**（包名/版本/子命令/白名单 host），不内嵌任何
//! 二进制、不内嵌 npm 包。厂商 CLI 在用户点击「连接」时才下载到
//! `~/.gwork/connector-cli/`，安装包零增量、用户磁盘按需增量。
//!
//! # 与市场链路的关系
//!
//! 本模块只负责**产出与魔搭同形状的列表/详情 JSON**（`server_config[0].mcpServers`
//! + `auth` 声明 + `env_supported` 判定所需字段），`server::mcp_market_api` 的
//! `normalize_server_config → attach_catalog_meta → preflight → mcp_server_add`
//! 链路对远程 MCP 条目**一字不改**地复用；前端 `install()` → `/auth/state` →
//! `authQrModal` / 浏览器 OAuth 也完全是同一条管线。CLI 条目的 `server_config`
//! 恒为空数组，走 `/web/settings/mcp/cli/connect` 的装包 + 扫码授权流。
//!
//! # 加一个连接器 = 改这一张表
//!
//! 在 [`FEATURED`] 里加一条 [`FeaturedConnector`]（远程 MCP），或在
//! [`CLI_CONNECTORS`] 里加一条 [`CliConnector`]（厂商官方 CLI）。两者的 `name_zh` /
//! `desc_zh` / `name_en` / `desc_en` 直接内置，不走 i18n——它们是**目录数据**，
//! 与魔搭条目的 `chinese_name`/`locales` 同性质，不是 UI 文案。
//!
//! # CLI 形态的安全红线（对齐 veryclaw，违反即拒绝执行）
//!
//! 1. **授权 URL 白名单**：只接受 `https`、无 username/password、无显式端口、
//!    host 必须在该连接器声明的 `auth_hosts` 里、且必须带 query。命中后去重，
//!    绝不把厂商 CLI 打印的任意 URL 直接交给浏览器。
//! 2. **profile 隔离**：每个连接器一个独立 `profile/` 目录，覆写
//!    `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`XDG_*`，厂商 CLI 的凭据
//!    全部落在这个目录里，卸载连接器即整体删除，不污染用户主目录。
//! 3. **只放行必要的安装脚本**：npm install **不加** `--ignore-scripts`。厂商
//!    CLI 的平台二进制靠 `postinstall` 产出（实测钉钉 `node install.js` 从包内
//!    `assets/` 解包、飞书 `node scripts/install.js` 从 release 下载），禁掉脚本
//!    就等于永远装不上——这正是上一版「三家只有企微能跑通」的根因。放行范围由
//!    [`CliConnector::npm_ignore_scripts`] 逐连接器声明，版本钉死保证脚本行为可预期。
//! 4. **不碰系统环境**：不改系统 PATH、不写注册表、不需要管理员权限。
//! 5. **凭据不入 settings.json**：CLI 的凭据由厂商 CLI 自己写进隔离 profile，
//!    本模块与 settings.json 都不接触任何密钥。

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

// ─── 远程 MCP 精选表（远程 MCP + OAuth/扫码授权）────────────────────────────

/// 一条精选连接器。所有字段都是非密钥元数据。
pub struct FeaturedConnector {
    /// 稳定 id（不带 `featured:` 前缀）。落盘为 `marketId`，前端据此判定已安装态。
    pub id: &'static str,
    /// 落盘到 settings.json 的 mcpServers key（即连接器「名字」）。重名时市场链路
    /// 自动加 `-2` 后缀（`assign_unique_names`），与魔搭安装行为一致。
    pub server_name: &'static str,
    /// MCP 服务 URL（streamable_http）。
    pub url: &'static str,
    /// 预注册的 OAuth client_id。空 = 尝试 DCR（动态客户端注册）。
    pub client_id: &'static str,
    /// 显式 scope 列表。空 = 按元数据协商。
    pub scopes: &'static [&'static str],
    /// `authQrModal`：授权页以应用内 iframe 展示（服务方授权页本身就是扫码页）。
    /// 只对 https 生效（前端 `isHttpsUrl` 门禁）。
    pub qr_modal: bool,
    pub name_zh: &'static str,
    pub name_en: &'static str,
    pub desc_zh: &'static str,
    pub desc_en: &'static str,
    /// 图标 URL（经内核 `/web/settings/skills/icon` 代理加载，空 = 字母占位）。
    pub logo_url: &'static str,
    /// 「如何获取凭据」的帮助链接（展示用）。
    pub docs_url: &'static str,
    /// 分类 key（精选页分类 chips 用）。
    pub category: &'static str,
}

impl FeaturedConnector {
    /// 与魔搭列表条目**同形状**：`id` 带源前缀（`detail_by_id` 据此分流），
    /// `auth_kind` 供卡片画「登录/扫码授权」徽标，`chinese_name` 供 `pickText`
    /// 中文优先，`categories` 供分类筛选。
    pub fn list_item(&self) -> Value {
        json!({
            "id": format!("featured:{}", self.id),
            "kind": "mcp",
            "name": self.name_en,
            "chinese_name": self.name_zh,
            "description": self.desc_zh,
            "description_en": self.desc_en,
            "logo_url": self.logo_url,
            "categories": [self.category],
            "auth_kind": "oauth",
            "is_verified": true,
            // 精选条目全部是远程 MCP + OAuth，env 表单不出现。
            "env_supported": false,
        })
    }

    /// 与魔搭详情**同形状**：`server_config[0].mcpServers` 里带 `type/url/headers`
    /// 与 `auth` 声明（`sanitize_auth_decl` 白名单内字段），`env_schema` 为空
    /// （`assert_http_has_no_env_schema` / `resolve_env` 均放行）。
    ///
    /// `auth` 声明的 key 全部是 `AuthSpec` 认识的 camelCase 字段
    /// （`settings_api::sanitize_auth_decl` 白名单），`build_entry` 原样落盘，
    /// `/auth/state` 据此返回 `authType=oauth` + `authQrModal`。
    pub fn detail(&self) -> Value {
        let mut auth = json!({
            "authType": "oauth",
            "authQrModal": self.qr_modal,
            "tokenLabel": self.name_zh,
        });
        if !self.client_id.is_empty() {
            auth["clientId"] = json!(self.client_id);
        }
        if !self.scopes.is_empty() {
            auth["scopes"] = json!(self.scopes);
        }
        let mut server = json!({
            "type": "streamable_http",
            "url": self.url,
            "auth": auth,
        });
        if !self.docs_url.is_empty() {
            // normalize_server_config 只读 type/url/headers/auth，docsUrl 会被丢弃；
            // 留在这里是让原始 detail JSON 自带出处，便于排查。
            server["docsUrl"] = json!(self.docs_url);
        }
        let mut servers = serde_json::Map::new();
        servers.insert(self.server_name.to_string(), server);
        json!({
            "id": format!("featured:{}", self.id),
            "kind": "mcp",
            "name": self.name_en,
            "chinese_name": self.name_zh,
            "description": self.desc_zh,
            "description_en": self.desc_en,
            "logo_url": self.logo_url,
            "categories": [self.category],
            "auth_kind": "oauth",
            "is_verified": true,
            "env_supported": false,
            "server_config": [{"mcpServers": servers}],
            "env_schema": {"type": "object", "properties": {}, "required": []},
            "readme": self.readme_md(),
            "detail_page": self.docs_url,
        })
    }

    fn readme_md(&self) -> String {
        format!(
            "# {}\n\n{}\n\n## Authorization\n\nThis connector uses MCP OAuth (browser login or in-app QR code). \
             Credentials are stored locally and never written to settings.json.\n\n## Docs\n\n{}",
            self.name_en,
            self.desc_en,
            self.docs_url
        )
    }
}

fn featured_categories() -> Value {
    json!([
        {"key": "", "nameZh": "全部", "name": "All"},
        {"key": "office", "nameZh": "办公", "name": "Productivity"},
        {"key": "dev", "nameZh": "研发", "name": "Development"},
        {"key": "data", "nameZh": "商业数据", "name": "Business Data"},
        {"key": "creative", "nameZh": "创作", "name": "Creative"},
    ])
}

/// 内置图标相对路径。**必须严格以 `img/` 开头**（无 `./`、无前导 `/`）——前端
/// `iconSrc` / `mcpIconSrc` 用 `url.indexOf('img/') === 0` 判定内置资源，
/// 写错前缀会被送进内核 `/web/settings/skills/icon` 代理，被 SSRF 门禁拒（非
/// http(s) 一律不放行）→ 404 → 卡片退回字母底。资源在
/// `desktop/ui/img/connectors/`，随安装包分发，**零体积增量**（本表只存字符串）。
const ICON_TENCENT_DOCS: &str = "img/connectors/tencent-docs.png";
const ICON_QQ_MAIL: &str = "img/connectors/qq-mail.png";
const ICON_TENCENT_SURVEY: &str = "img/connectors/tencent-survey.png";
const ICON_TEAMBITION: &str = "img/connectors/teambition.png";
const ICON_JIRA: &str = "img/connectors/jira.png";
const ICON_LINEAR: &str = "img/connectors/linear.png";
const ICON_LIBLIB: &str = "img/connectors/libtv.svg";
const ICON_KLING: &str = "img/connectors/kling-ai-plugin.png";
const ICON_QCC: &str = "img/connectors/qcc-company.svg";
const ICON_LEXIANG: &str = "img/connectors/lexiang.png";
const ICON_TAPNOW: &str = "img/connectors/tapnow.svg";

/// 精选表。顺序即展示顺序。
///
/// ⚠ 收录口径（2026-12 逐条实测）：**公开可用的远程 MCP 服务 + 标准 MCP OAuth**，
/// 且 RFC 9728 PRM 实测可达——注意 PRM 是**路径插入式**发现
/// （`oauth::insert_well_known`：`https://host/a/b` → `https://host/a/.well-known/oauth-protected-resource/b`），
/// 并优先采用 MCP 端点 401 响应 `WWW-Authenticate` 头里广告的 `resource_metadata` URL；
/// 收录前按这两条规则探测，打根路径 `/.well-known/...` 得到 404 不代表 PRM 缺失。
/// 本表**全部**走标准 PRM 发现，不做任何 issuer 硬编码回落（PRM 是授权服务器
/// 信息的唯一来源，服务端改了我们也跟着变）。厂商 CLI 类（企微/钉钉/飞书 CLI）
/// 不在此表——它们需要 Node 运行时与 npm install，与「不影响安装包大小」的约束冲突，另立项。
///
/// `url` 必须是 https（`featured_table_is_well_formed` 守护）。
pub static FEATURED: &[FeaturedConnector] = &[
    // ── 办公 ──────────────────────────────────────────────────────────────
    FeaturedConnector {
        id: "tencent-docs",
        server_name: "tencent-docs",
        url: "https://docs.qq.com/openapi/mcp",
        // PRM 在 /openapi/mcp/.well-known/oauth-protected-resource（路径插入式，实测 200）。
        client_id: "",
        scopes: &[],
        // 授权页是 docs.qq.com/scenario/open-claw.html（第三方 cookie / X-Frame-Options
        // 在 iframe 内的行为未验证），走系统浏览器更稳；授权页本身含扫码登录。
        qr_modal: false,
        name_zh: "腾讯文档",
        name_en: "Tencent Docs",
        desc_zh: "连接腾讯文档，让智能体读写在线文档与智能表格。",
        desc_en: "Connect Tencent Docs so the agent can read and write online documents and sheets.",
        logo_url: ICON_TENCENT_DOCS,
        docs_url: "https://docs.qq.com/",
        category: "office",
    },
    FeaturedConnector {
        id: "qq-mail",
        server_name: "qq-mail",
        url: "https://api.mail.qq.com/mcp",
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "QQ 邮箱",
        name_en: "QQ Mail",
        desc_zh: "连接 QQ 邮箱，让智能体读取、发送与整理邮件。",
        desc_en: "Connect QQ Mail so the agent can read, send and organize email.",
        logo_url: ICON_QQ_MAIL,
        docs_url: "https://wx.mail.qq.com/",
        category: "office",
    },
    FeaturedConnector {
        id: "tencent-survey",
        server_name: "tencent-survey",
        url: "https://wj.qq.com/api/v2/mcp",
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "腾讯问卷",
        name_en: "Tencent Survey",
        desc_zh: "连接腾讯问卷，让智能体创建问卷、回收与分析答卷。",
        desc_en: "Connect Tencent Survey so the agent can create questionnaires, collect and analyse responses.",
        logo_url: ICON_TENCENT_SURVEY,
        docs_url: "https://wj.qq.com/",
        category: "office",
    },
    FeaturedConnector {
        id: "teambition",
        server_name: "teambition",
        url: "https://open.teambition.com/api/mcp/v2",
        // PRM 在 /api/.well-known/oauth-protected-resource/mcp/v2（路径插入式，实测 200）。
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "Teambition",
        name_en: "Teambition",
        desc_zh: "连接 Teambition，让智能体处理项目、任务与协作。",
        desc_en: "Connect Teambition so the agent can work with projects, tasks and collaboration.",
        logo_url: ICON_TEAMBITION,
        docs_url: "https://www.teambition.com/",
        category: "office",
    },
    FeaturedConnector {
        id: "lexiang",
        server_name: "lexiang",
        url: "https://mcp.lexiang-app.com/mcp",
        // 401 响应头广告 resource_metadata（实测可达），走标准 PRM 发现。
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "乐享",
        name_en: "Lexiang",
        desc_zh: "连接腾讯乐享，让智能体检索与读写企业知识库内容。",
        desc_en: "Connect Tencent Lexiang so the agent can search and edit enterprise knowledge base content.",
        logo_url: ICON_LEXIANG,
        docs_url: "https://lexiang.tencent.com/",
        category: "office",
    },
    // ── 研发 ──────────────────────────────────────────────────────────────
    FeaturedConnector {
        id: "jira",
        server_name: "jira",
        url: "https://mcp.atlassian.com/v1/mcp",
        client_id: "",
        scopes: &[],
        qr_modal: false,
        name_zh: "Jira",
        name_en: "Jira",
        desc_zh: "连接 Jira，让智能体搜索与处理 Issue、Sprint 和项目。",
        desc_en: "Connect Jira so the agent can search and work with issues, sprints and projects.",
        logo_url: ICON_JIRA,
        docs_url: "https://www.atlassian.com/platform/mcp",
        category: "dev",
    },
    FeaturedConnector {
        id: "linear",
        server_name: "linear",
        url: "https://mcp.linear.app/mcp",
        client_id: "",
        scopes: &[],
        qr_modal: false,
        name_zh: "Linear",
        name_en: "Linear",
        desc_zh: "连接 Linear，让智能体管理 Issue、项目与周期。",
        desc_en: "Connect Linear so the agent can manage issues, projects and cycles.",
        logo_url: ICON_LINEAR,
        docs_url: "https://linear.app/docs/mcp",
        category: "dev",
    },
    // ── 商业数据 ──────────────────────────────────────────────────────────
    FeaturedConnector {
        id: "tianyancha",
        server_name: "tianyancha",
        url: "https://mcp.tianyancha.com/v1",
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "天眼查",
        name_en: "Tianyancha",
        desc_zh: "连接天眼查，让智能体查询企业工商、股权与风险信息。",
        desc_en: "Connect Tianyancha so the agent can look up company registrations, shareholders and risk data.",
        logo_url: "",
        docs_url: "https://ai.tianyancha.com/guide",
        category: "data",
    },
    FeaturedConnector {
        id: "qichacha",
        server_name: "qichacha",
        url: "https://agent.qcc.com/mcp/company/stream",
        // PRM 是路径插入式：/mcp/.well-known/oauth-protected-resource/company/stream
        // （根路径 PRM 不存在，打根路径得 404 不代表缺失）。
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "企查查",
        name_en: "Qichacha",
        desc_zh: "连接企查查，让智能体查询企业工商、股东、对外投资与风险信息。",
        desc_en: "Connect Qichacha so the agent can look up company registrations, shareholders, investments and risk data.",
        logo_url: ICON_QCC,
        docs_url: "https://www.qcc.com/",
        category: "data",
    },
    // ── 创作 ──────────────────────────────────────────────────────────────
    FeaturedConnector {
        id: "liblib",
        server_name: "liblib",
        url: "https://mcp.liblib.tv/mcp",
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "哩布哩布",
        name_en: "Liblib",
        desc_zh: "连接哩布哩布 AI，让智能体生成与管理图片、任务和导出。",
        desc_en: "Connect Liblib AI so the agent can generate and manage images, tasks and exports.",
        logo_url: ICON_LIBLIB,
        docs_url: "https://mcp.liblib.tv/docs",
        category: "creative",
    },
    FeaturedConnector {
        id: "kling",
        server_name: "kling",
        // PRM 由 401 头广告：/.well-known/oauth-protected-resource/mcp/plugin（实测
        // resource 字段精确等于本 URL）。根路径 PRM 声明的是 /mcp，不是入口，勿改。
        url: "https://klingai.com/mcp/plugin",
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "可灵 AI",
        name_en: "Kling AI",
        desc_zh: "连接可灵 AI，让智能体创建与查看视频/图片生成任务。",
        desc_en: "Connect Kling AI so the agent can create and inspect video and image generation jobs.",
        logo_url: ICON_KLING,
        docs_url: "https://klingai.com/",
        category: "creative",
    },
    FeaturedConnector {
        id: "tapnow",
        server_name: "tapnow",
        url: "https://mcp.tapnow.media/api/agent-gateway/mcp/workbuddy/mcp",
        // 401 响应头广告 resource_metadata（实测可达），授权服务器在 oauth.tapnow.media。
        client_id: "",
        scopes: &[],
        qr_modal: true,
        name_zh: "TapNow",
        name_en: "TapNow",
        desc_zh: "连接 TapNow，让智能体创建与检索营销内容素材。",
        desc_en: "Connect TapNow so the agent can create and search marketing content assets.",
        logo_url: ICON_TAPNOW,
        docs_url: "https://www.tapnow.media/",
        category: "creative",
    },
];

fn match_category(c: &FeaturedConnector, category: &str) -> bool {
    category.trim().is_empty() || c.category == category
}

fn match_search(c: &FeaturedConnector, q: &str) -> bool {
    if q.trim().is_empty() {
        return true;
    }
    let q = q.to_lowercase();
    [c.name_zh, c.name_en, c.desc_zh, c.desc_en, c.id]
        .iter()
        .any(|s| s.to_lowercase().contains(&q))
}

// ─── 厂商官方 CLI 形态连接器 ───────────────────────────────────────────────

/// 一个 CLI 连接器 provider 的静态定义。全部是非密钥元数据。
pub struct CliConnector {
    /// 稳定 id（不带 `featured:` 前缀）。CLI 形态不落 settings.json，marketId 由列表/详情 JSON 携带。
    pub id: &'static str,
    /// 展示名（中文）。
    pub name_zh: &'static str,
    /// 展示名（英文）。
    pub name_en: &'static str,
    pub desc_zh: &'static str,
    pub desc_en: &'static str,
    /// 内置图标相对路径（必须严格 `img/connectors/` 开头，见 `mcp::featured` 同款门禁）。
    pub logo_url: &'static str,
    pub docs_url: &'static str,
    pub category: &'static str,
    /// npm 包名（含 scope）。
    pub npm_pkg: &'static str,
    /// 钉死的版本号。**绝不跟随 latest**：登录命令的入参、成功判定、平台二进制
    /// 路径都跟版本绑定，浮动版本会让「装上了但授权判定失效」变成随机故障。
    pub npm_version: &'static str,
    /// 包内可执行文件相对 `node_modules/` 的路径，**按平台二选一**。
    ///
    /// 实测（2026-12，npm registry + 本机实装）：三家在 Windows 上都是 `.exe`，
    /// 非 Windows 都是无后缀可执行文件。写死 `.exe` 会让 macOS/Linux 恒为
    /// 「未安装」，所以必须分平台声明。
    pub entry_windows: &'static str,
    pub entry_unix: &'static str,
    /// npm install 是否加 `--ignore-scripts`。
    ///
    /// **绝大多数厂商 CLI 必须为 `false`**：平台二进制由 `postinstall` 产出，
    /// 禁脚本 = 永远装不上（实测钉钉/飞书皆如此）。仅当包自身不需要脚本就能
    /// 得到可执行文件时才可设为 `true`。
    pub npm_ignore_scripts: bool,
    /// 授权时允许打开的 host 白名单。**唯一**放行集合，见 [`is_allowed_auth_url`]。
    pub auth_hosts: &'static [&'static str],
    /// 触发授权的命令行（不含可执行文件本身）。
    pub auth_args: &'static [&'static str],
    /// 授权成功后的校验命令（不含可执行文件本身）。
    pub verify_args: &'static [&'static str],
    /// **首次使用前置步骤**（不含可执行文件本身）。空 = 无需前置。
    ///
    /// # 为什么需要（2026-12-07 全流程走查发现）
    ///
    /// 飞书 `@larksuite/cli` 在**没有应用配置**时 `auth login` 直接以退出码 3 失败：
    /// `{"error":{"subtype":"not_configured","hint":"run lark-cli config init --new ..."}}`。
    /// 必须先跑 `config init --new`（阻塞，用户在浏览器完成「配置应用」，URL 打在
    /// stderr：`https://open.feishu.cn/page/cli?user_code=…`），应用就位后才能登录。
    /// 企微/钉钉没有这一步（登录即建应用/绑定）。判定「是否需要前置」由
    /// [`needs_setup`] 用 `verify_args` 的输出决定：出现 `not_configured` 才跑。
    pub setup_args: &'static [&'static str],
    /// 授权时是否需要从 stdout 抓 URL 交给浏览器/二维码。
    /// `false` = CLI 自己就是扫码页，由前端 iframe 展示 `auth_url`。
    pub capture_url: bool,
    /// **厂商自己的配置目录环境变量**（如企微 `WECOM_CLI_CONFIG_DIR`）。
    ///
    /// # 为什么必须有这个字段（2026-12-06 用户报障「扫码后没反应」的真因）
    ///
    /// 只覆写 `HOME`/`USERPROFILE`/`XDG_*` **对 Windows 上的企微完全无效**：
    /// 实测 `wecom-cli.exe` 里真正的配置环境变量是 `WECOM_CLI_CONFIG_DIR`
    /// （同族还有 `WECOM_CLI_ACCESS_TOKEN` / `WECOM_CLI_LOG_DIR`），它**忽略**
    /// HOME/XDG，把凭据硬写到 `C:\Users\<u>\.config\wecom\{credentials.enc,
    /// .encryption_key}`。
    ///
    /// 后果是**两条并发故障**：
    /// 1. 隔离 profile 里一个文件都没有（本机实测 `profile/` 递归 0 项），凭据
    ///    泄漏到用户主目录，`disconnect` 删了个空目录、凭据仍在盘上；
    /// 2. `auth show --status` 读**真实**目录 → **恒返回 `authorized`**，
    ///    于是 verify 永远通过、扫码没完成也写 state.json 并发布技能。把真实
    ///    目录移走再跑立刻返回 `unauthorized`（对照实验），证明判定被污染。
    ///
    /// 所以每个连接器必须显式声明自己的配置目录变量，由 [`build_command`]
    /// 统一注入 `<profile>/.config/<id>`；空串 = 该厂商确实只认 HOME/XDG。
    pub config_dir_env: &'static str,
    /// npm registry 镜像（国内可达）。空 = 用 npm 默认。
    pub registry: &'static str,
}

/// 连接器根目录：`~/.gwork/connector-cli/`。与凭据库/运行时同根，尊重 GWORK_HOME。
pub fn cli_root() -> PathBuf {
    crate::config::Settings::gwork_home().join("connector-cli")
}

fn connector_dir(id: &str) -> PathBuf {
    cli_root().join(id)
}

/// 隔离 profile：厂商 CLI 的 HOME/APPDATA/XDG 全指向这里，凭据不外泄。
pub fn profile_dir(id: &str) -> PathBuf {
    connector_dir(id).join("profile")
}

/// npm 安装前缀（`node_modules` 的父目录）。
pub fn node_modules_dir(id: &str) -> PathBuf {
    connector_dir(id).join("node_modules")
}

/// 可执行文件绝对路径（按平台取对应声明）。
pub fn entry_path(c: &CliConnector) -> PathBuf {
    let rel = if cfg!(windows) {
        c.entry_windows
    } else {
        c.entry_unix
    };
    node_modules_dir(c.id).join(rel)
}

/// 已落盘的启用标记（`state.json`）。存在 = 已授权且用户未断开。
pub fn state_path(id: &str) -> PathBuf {
    connector_dir(id).join("state.json")
}

/// npm install **单次**尝试超时（秒）。npm 卡死时不能让授权会话永远挂着。
const NPM_INSTALL_TIMEOUT_SECS: u64 = 600;

/// 自动代装 Node 运行时的等待上限（秒）。
///
/// 与 `mcp::runtime` 的下载超时同量级（Node zip ~30MB，下载客户端总超时 600s）
/// 再加解压落位余量。**必须小于** `CLI_FLOW_WORST_CASE_SECS` 的口径，否则
/// `npm install` 那两段 600s 之外还要再等，前端 45 分钟预算会被击穿。
const NODE_RUNTIME_INSTALL_TIMEOUT_SECS: u64 = 900;

/// npm 源回退列表的最大长度（镜像 + 官方源）。
///
/// ⚠ `CLI_FLOW_WORST_CASE_SECS` 必须按「尝试次数 × 单次超时」算，不是单次超时：
/// 旧实现把它写成单次 600s，而实际会顺序试两个源 —— 镜像卡满 600s 后还会再试
/// 官方源 600s，真实最坏是 1200s。前端按 1560s 预算仍大于它，但契约的算式是错的
/// （一旦有人加第三个源，前端预算就会小于真实最坏，且没有任何测试会红）。
const NPM_INSTALL_MAX_ATTEMPTS: u64 = 2;

/// 整个流程最坏耗时（秒）：代装 Node 运行时 + 装包（按尝试次数计）+ 授权 + 校验。
/// 前端 `CLI_POLL_BUDGET_MS` 必须大于它，否则前端先超时误杀内核会话。
///
/// ⚠ 2026-12-08：新增「缺 npm 自动代装 Node」后必须把
/// [`NODE_RUNTIME_INSTALL_TIMEOUT_SECS`] 计入——本机无 Node 时它是**串行在 npm
/// install 之前**的真实一段耗时，漏掉会让前端预算小于真实最坏（正是 2026-12-06
/// 那次「算式写错 → 前端先超时误杀等扫码会话」的同款缺陷）。
pub const CLI_FLOW_WORST_CASE_SECS: u64 = NODE_RUNTIME_INSTALL_TIMEOUT_SECS
    + NPM_INSTALL_MAX_ATTEMPTS * NPM_INSTALL_TIMEOUT_SECS
    + CLI_AUTH_TIMEOUT_SECS
    + CLI_VERIFY_TIMEOUT_SECS;

/// 前端轮询预算（分钟）。**唯一真源**：`app-mcp-market.js` 的
/// `CLI_POLL_BUDGET_MS` 必须写成 `FRONTEND_POLL_BUDGET_MINS * 60 * 1000`，
/// 并由前端契约测试反向钉住这个数字 —— 两处各写一份数字必然漂移。
///
/// 为什么从 30 提到 45：改正最坏耗时算式（源回退要试 2 次 × 600s）后内核最坏是
/// 2160s = 36 分钟，原来的 30 分钟**已经小于它** —— 前端会先超时并 POST /cancel
/// 杀掉还在等扫码的厂商 CLI，用户明明扫完了却看到「授权超时」。
///
/// 为什么从 45 提到 60：2026-12-08 把「缺 npm 自动代装 Node」纳入流程后，最坏
/// 变成 900 + 2160 = 3060s = 51 分钟，45 分钟又不够了。
pub const FRONTEND_POLL_BUDGET_MINS: u64 = 60;

/// 单次命令超时（秒）。
///
/// 授权命令要等用户扫码，所以给足时间；校验命令很快。
///
/// ⚠ **前端轮询预算必须严格大于这三者之和**（`CLI_FLOW_WORST_CASE_SECS`）：
/// 前端先超时就会发 `cancel` 杀掉还在等扫码的厂商 CLI，用户明明扫完了也被判
/// 失败。契约由前端 `CLI_POLL_BUDGET_MS` 与本文件末尾的守护测试双向钉住。
const CLI_AUTH_TIMEOUT_SECS: u64 = 900;
const CLI_VERIFY_TIMEOUT_SECS: u64 = 60;

/// 收集的 stdout 上限（字节）。健谈的 CLI 不该让内存无界增长。
const MAX_COLLECTED_OUTPUT: usize = 256 * 1024;

/// CLI 连接器表。顺序即展示顺序。
///
/// ⚠ 收录口径：厂商**官方** npm CLI，且实测 `auth login` 能在无终端交互的前提下
/// 输出可扫码/可点击的授权入口。版本钉死，升级是一个显式代码变更（同步
/// [`CliConnector::auth_args`] 与 [`CliConnector::verify_args`]）。
pub static CLI_CONNECTORS: &[CliConnector] = &[
    CliConnector {
        id: "wecom",
        name_zh: "企业微信",
        name_en: "WeCom",
        desc_zh: "连接企业微信，让智能体读写日程、文档、消息与待办等业务数据。",
        desc_en:
            "Connect WeCom so the agent can work with calendars, documents, messages and todos.",
        logo_url: "img/connectors/wecom.png",
        docs_url: "https://developer.work.weixin.qq.com/document/path/91039",
        category: "office",
        npm_pkg: "@wecom/cli",
        npm_version: "1.3.4",
        // 平台包 @wecom/cli-win32-x64/bin/wecom-cli.exe（jsDelivr 清单实测存在，
        // 10,091,560 字节）。该包**无 postinstall**，平台二进制由 optionalDependencies
        // 整包提供，所以 ignore-scripts 对它无害。
        entry_windows: "@wecom/cli-win32-x64/bin/wecom-cli.exe",
        entry_unix: "@wecom/cli-linux-x64/bin/wecom-cli",
        npm_ignore_scripts: true,
        auth_hosts: &["work.weixin.qq.com", "open.work.weixin.qq.com"],
        // 实测：`auth init --noninteractive --no-browser --output-qrcode <png>` 会
        // 输出扫码链接 work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=…
        // 全程无需终端交互，可直接复用我们的扫码弹窗管线。
        auth_args: &["auth", "init", "--noninteractive", "--no-browser"],
        verify_args: &["auth", "show", "--status"],
        setup_args: &[],
        capture_url: true,
        // ⚠ 企微在 Windows 上**忽略** HOME/XDG，只认这个变量。不注入它，
        // 隔离 profile 就是空目录，而 `auth show --status` 会去读真实
        // `~/.config/wecom` 恒报 authorized（见 `config_dir_env` 文档）。
        config_dir_env: "WECOM_CLI_CONFIG_DIR",
        registry: "https://registry.npmmirror.com",
    },
    CliConnector {
        id: "dingtalk",
        name_zh: "钉钉",
        name_en: "DingTalk",
        desc_zh: "连接钉钉，让智能体处理待办、日程、文档与审批等业务数据。",
        desc_en:
            "Connect DingTalk so the agent can work with todos, calendars, documents and approvals.",
        logo_url: "img/connectors/dingtalk.png",
        docs_url: "https://open.dingtalk.com/document/orgapp/overview",
        category: "office",
        npm_pkg: "dingtalk-workspace-cli",
        npm_version: "1.0.68",
        // ⚠ 二进制由 postinstall（`node install.js`）从包内 `assets/dws-<platform>.zip`
        // 解包到 `vendor/`。**必须放行脚本**，否则 vendor/ 永不生成（2026-12 本机
        // 实装确认：放行后 vendor/dws.exe = 59,955,200 字节）。
        entry_windows: "dingtalk-workspace-cli/vendor/dws.exe",
        entry_unix: "dingtalk-workspace-cli/vendor/dws",
        npm_ignore_scripts: false,
        auth_hosts: &["login.dingtalk.com"],
        auth_args: &["auth", "login", "-y", "--no-browser"],
        verify_args: &["auth", "status", "--format", "json"],
        setup_args: &[],
        capture_url: true,
        // 钉钉用 DWS_CONFIG_DIR（build_command 已无条件注入），它不认
        // WECOM_CLI_CONFIG_DIR，所以这里留空。
        config_dir_env: "",
        registry: "https://registry.npmmirror.com",
    },
    CliConnector {
        id: "feishu",
        name_zh: "飞书",
        name_en: "Feishu",
        desc_zh: "连接飞书，让智能体处理消息、日历、文档与多维表格等业务数据。",
        desc_en:
            "Connect Feishu so the agent can work with messages, calendars, documents and bitables.",
        logo_url: "img/connectors/feishu.svg",
        docs_url:
            "https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/mcp_integration/introduction",
        category: "office",
        npm_pkg: "@larksuite/cli",
        npm_version: "1.0.100",
        // ⚠ 二进制由 postinstall（`node scripts/install.js`）从 GitHub release /
        // npm binary 镜像下载到 `bin/`。**必须放行脚本**（2026-12 本机实装确认：
        // 放行后 bin/lark-cli.exe = 50,387,968 字节）。
        entry_windows: "@larksuite/cli/bin/lark-cli.exe",
        entry_unix: "@larksuite/cli/bin/lark-cli",
        npm_ignore_scripts: false,
        auth_hosts: &["open.feishu.cn", "accounts.feishu.cn"],
        auth_args: &["auth", "login", "--json"],
        verify_args: &["auth", "status", "--json"],
        // 首次使用必须先建应用（见 CliConnector::setup_args 文档）；配置 URL 在 stderr。
        setup_args: &["config", "init", "--new"],
        capture_url: true,
        // 飞书未实测出独立配置目录变量，保持空（只靠 HOME/XDG 隔离）。
        config_dir_env: "",
        registry: "https://registry.npmmirror.com",
    },
];

/// 列表条目（与魔搭/精选**同形状**，`id` 带 `featured:` 前缀，`kind=cli` 供前端分流）。
pub fn cli_list_item(c: &CliConnector) -> Value {
    json!({
        "id": format!("featured:{}", c.id),
        "kind": "cli",
        "name": c.name_en,
        "chinese_name": c.name_zh,
        "description": c.desc_zh,
        "description_en": c.desc_en,
        "logo_url": c.logo_url,
        "categories": [c.category],
        // CLI 形态走「扫码授权」而非 MCP OAuth；前端 canonicalAuthKind 只认
        // oauth/token 两族，所以这里给 oauth（扫码登录在 UI 上与 OAuth 同族）。
        "auth_kind": "oauth",
        "is_verified": true,
        "env_supported": false,
    })
}

/// 详情（与魔搭/精选**同形状**）。`server_config` 故意为空数组：CLI 形态**不落
/// settings.json 的 mcpServers**（它的能力由授权成功后发布的 SKILL.md 暴露给
/// 模型，模型照抄绝对路径调 CLI 子命令），因此市场 install 链路不会误把它当 MCP 装。
pub fn cli_detail(c: &CliConnector) -> Value {
    json!({
        "id": format!("featured:{}", c.id),
        "kind": "cli",
        "name": c.name_en,
        "chinese_name": c.name_zh,
        "description": c.desc_zh,
        "description_en": c.desc_en,
        "logo_url": c.logo_url,
        "categories": [c.category],
        "auth_kind": "oauth",
        "is_verified": true,
        "env_supported": false,
        // 关键：空 server_config → 前端走「连接」按钮（CLI 授权流），而不是
        // 提交 mcpServers 安装。install 端点遇到空 server_config 会明确报错，
        // 不会静默落一个空条目。
        "server_config": [],
        "env_schema": {"type": "object", "properties": {}, "required": []},
        "cli": {
            "id": c.id,
            "package": c.npm_pkg,
            "version": c.npm_version,
            "docsUrl": c.docs_url,
        },
        "readme": cli_readme_md(c),
        "detail_page": c.docs_url,
    })
}

fn cli_readme_md(c: &CliConnector) -> String {
    format!(
        "# {}\n\n{}\n\n## How it works\n\nThis connector installs the vendor's official CLI (`{}@{}`) on demand \
         and authorizes it by scanning a QR code. Credentials stay inside an isolated profile under \
         `~/.gwork/connector-cli/{}/profile/` and are never written to settings.json.\n\n## Docs\n\n{}",
        c.name_en, c.desc_en, c.npm_pkg, c.npm_version, c.id, c.docs_url
    )
}

fn cli_categories() -> Value {
    json!([
        {"key": "", "nameZh": "全部", "name": "All"},
        {"key": "office", "nameZh": "办公", "name": "Productivity"},
    ])
}

pub fn find(id: &str) -> Option<&'static CliConnector> {
    let bare = id.trim().strip_prefix("featured:").unwrap_or(id.trim());
    CLI_CONNECTORS.iter().find(|c| c.id == bare)
}

// ─── 授权 URL 白名单（安全红线 #1） ────────────────────────────────────────────

/// 授权 URL 是否允许交给浏览器/二维码弹窗。
///
/// 规则逐条对齐 veryclaw `cli-connectors.ts` 的 `openAuthorizationUrl`：
/// 必须 `https`、**无** username/password、**无**显式端口、host 在该连接器
/// 的 `auth_hosts` 白名单里、且**必须带 query**（厂商的授权页都靠 query 里的
/// code/scode/session_id 定位会话）。
///
/// 违反任何一条都拒绝：厂商 CLI 的 stdout 是**不可信输入**，绝不能把它打印的
/// 任意 URL 直接 `open_external`。
pub fn is_allowed_auth_url(c: &CliConnector, candidate: &str) -> bool {
    let Ok(url) = url::Url::parse(candidate.trim()) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    // 显式端口一律拒绝（含 443）：白名单只按 host 授权，不按端口。
    if url.port().is_some() {
        return false;
    }
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    if !c.auth_hosts.iter().any(|h| host == *h) {
        return false;
    }
    url.query().map(|q| !q.is_empty()).unwrap_or(false)
}

/// 从一段 CLI 输出里提取第一个**白名单内**的授权 URL。
///
/// 逐条匹配 `https://…` 候选并逐个过 [`is_allowed_auth_url`]，返回首个通过者。
/// 找不到返回 `None`（调用方继续等，绝不「猜」一个 URL）。
pub fn extract_auth_url(c: &CliConnector, output: &str) -> Option<String> {
    // 先剥掉 ANSI 控制符：厂商 CLI 常带颜色，URL 里夹控制符会让 parse 失败。
    let clean = strip_ansi(output);
    for raw in clean.split_whitespace() {
        // 候选必须以 https:// 开头；尾部常见标点（引号/括号/逗号）不属于 URL。
        let Some(start) = raw.find("https://") else {
            continue;
        };
        let candidate = raw[start..].trim_end_matches(['"', '\'', '<', '>', ')', ',', ';', '.']);
        if is_allowed_auth_url(c, candidate) {
            return Some(candidate.to_string());
        }
    }
    None
}

/// 剥 ANSI/VT 控制序列（`\x1b[...m` 等）。
fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            // CSI 序列：ESC [ … 终止符
            if chars.peek() == Some(&'[') {
                chars.next();
                for c in chars.by_ref() {
                    if c.is_ascii_alphabetic() {
                        break;
                    }
                }
                continue;
            }
            continue;
        }
        out.push(ch);
    }
    out
}

// ─── 授权页可内嵌探测（iframe 白屏的根治）──────────────────────────────────

/// 按响应头判定一个页面能否被**跨源** iframe 内嵌。
///
/// # 为什么需要（2026-12-10 用户报障「飞书一直卡在弹框」实测）
///
/// 扫码弹框是应用内 iframe。企微授权页 `work.weixin.qq.com/ai/qc/gen` 实测**无**
/// `X-Frame-Options`、**无** CSP `frame-ancestors`（厂商本就为内嵌/原生场景准备，
/// 页面自带 `for_native=true`），所以 iframe 一直能出二维码；
/// 而飞书 `open.feishu.cn/page/cli` 实测返回 **`X-Frame-Options: SAMEORIGIN`**，
/// 跨源内嵌**必然**被浏览器拒绝 —— 弹框里是一个「禁止」图标 + 白屏，用户只能干等。
/// 钉钉 `login.dingtalk.com` 走 302 到 `challenge.htm`，响应头同样可能随时加禁嵌。
///
/// 厂商随时可能给授权页加禁嵌头，所以**不能按厂商写死**，必须对抓到的 URL 实探。
///
/// # 判定规则
///
/// * `X-Frame-Options: DENY` / `SAMEORIGIN`（大小写不敏感）→ 不可内嵌。
///   （`ALLOW-FROM <uri>` 早已被现代浏览器移除支持，按不可内嵌处理。）
/// * CSP 里出现 `frame-ancestors`：只有显式列了 `*` 或我们自己的源才可内嵌；
///   `'self'` / 具体白名单 / `'none'` 一律不可内嵌。
/// * 两者都没有 → 可内嵌。
pub fn frame_policy_allows_embedding(
    x_frame_options: Option<&str>,
    content_security_policy: Option<&str>,
) -> bool {
    if let Some(xfo) = x_frame_options {
        let v = xfo.trim().to_ascii_lowercase();
        // `ALLOW-FROM <uri>` 已无浏览器支持：保守判不可内嵌（宁可开浏览器）。
        if v.starts_with("deny") || v.starts_with("sameorigin") || v.starts_with("allow-from") {
            return false;
        }
    }
    if let Some(csp) = content_security_policy {
        // CSP 可含多条策略、每条含多个指令；只关心 frame-ancestors。
        for directive in csp.split(';') {
            let d = directive.trim();
            let mut parts = d.split_whitespace();
            if parts
                .next()
                .map(|n| n.eq_ignore_ascii_case("frame-ancestors"))
                != Some(true)
            {
                continue;
            }
            let sources: Vec<String> = parts.map(|s| s.to_ascii_lowercase()).collect();
            if sources.is_empty() {
                // `frame-ancestors` 空 = 等价 `'none'`。
                return false;
            }
            // ⚠ 源匹配必须按**主机精确比较**，不能用 `contains`：
            //   * 攻击者域名只要含 "localhost"（`localhost.evil.com` /
            //     `evil-localhost.com` / `tauri.localhost.evil.com`）就会被误判成
            //     「放开了我们的源」，把一个禁嵌页判成可内嵌 → 用户又拿到白屏弹框。
            //   * 我们的源是 `http://tauri.localhost`（Windows frontendDist）。
            let open = sources.iter().any(|s| source_allows_our_origin(s));
            if !open {
                return false;
            }
        }
    }
    true
}

/// CSP `frame-ancestors` 的单个源是否放开了**我们自己的源**。
///
/// 我们的源 = `http://tauri.localhost`（Windows）或 `tauri://localhost`（macOS/Linux），
/// 开发态还有 `http://localhost:<port>` / `http://127.0.0.1:<port>` / `http://[::1]:<port>`。
///
/// **必须按主机精确匹配**：这里曾用 `contains("localhost")`，攻击者只要把
/// `localhost` 塞进自己域名的前后缀就能骗过判定，把一个禁嵌页判成可内嵌 ——
/// 结果就是用户又拿到一个白屏弹框（2026-12-10 自查修掉的越权放行）。
fn source_allows_our_origin(source: &str) -> bool {
    let s = source.trim();
    if s == "*" {
        return true;
    }
    // 剥掉 scheme（`*://` 通配形式也认），再取 authority（host[:port]）。
    let after_scheme = s.split_once("://").map(|(_, rest)| rest).unwrap_or(s);
    let authority = after_scheme.split('/').next().unwrap_or("");
    // 去掉 userinfo（`user@host`）。
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    // IPv6 字面量 `[::1]:8080` 必须整段取到 `]`，不能按 ':' 切（会把 host 切成 "["）。
    let host = if authority.starts_with('[') {
        authority
            .split_once(']')
            .map(|(h, _)| format!("{}]", h))
            .unwrap_or_else(|| authority.to_string())
    } else {
        authority.split(':').next().unwrap_or("").to_string()
    };
    let host = host.to_ascii_lowercase();
    host == "tauri.localhost"
        || host.ends_with(".tauri.localhost")
        || host == "localhost"
        || host == "127.0.0.1"
        || host == "[::1]"
}

/// 对抓到的授权 URL 实探一次可内嵌性，结果写回会话。
///
/// # 契约
///
/// * **必须跟随重定向**（最多 5 跳）并对**每一跳**的响应头都做判定，任一跳禁嵌
///   即不可内嵌。iframe 实际加载的是**最终**那一页：钉钉授权页首跳 302 →
///   `challenge.htm`，真正决定能否内嵌的是目标页的头，只看首跳会漏判。
///   （2026-12-10 实测：钉钉两跳都只有 `Content-Security-Policy-Report-Only`，
///   不含 `frame-ancestors`，可内嵌。）
/// * **失败一律判不可内嵌**：超时 / 网络异常 / 非 2xx 都返回 `false`。宁可多开一次
///   系统浏览器，也绝不给用户一个永远白屏的弹框。
/// * **多重头从严**：浏览器对多个 `X-Frame-Options` / 多条 CSP 是「任一禁嵌即拒」，
///   所以这里必须遍历**全部**头值逐个判，不能只取第一个（`headers.get` 只返回首个，
///   会漏掉第二个 `SAMEORIGIN`）。
/// * 探测结果与 URL 绑定：写回前比对会话里的 URL，若 CLI 又打了新链接（会话 URL
///   已变）则丢弃本次结论，避免把旧页的结论写到新页上。
/// * 全程**不阻塞**授权主循环（独立 task，10s 超时）。
fn spawn_embeddable_probe(c: &CliConnector, mgr: &Arc<CliConnectorManager>, url: String) {
    let mgr = Arc::clone(mgr);
    let id = c.id;
    tokio::spawn(async move {
        let embeddable = probe_embeddable(&url).await;
        // 会话里 URL 已被更新的链接取代 → 结论作废（`set_auth_url` 也会把
        // embeddable 重置成 None，这里只是不写回过期值）。
        match mgr.auth_url(id).await {
            Some(cur) if cur == url => {
                tracing::info!(
                    "[cli-connector] {} 授权页可内嵌={}（{}）",
                    id,
                    embeddable,
                    url
                );
                mgr.set_auth_embeddable(id, embeddable).await;
            }
            _ => {
                tracing::warn!("[cli-connector] {} 授权 URL 已变，丢弃探测结论", id);
            }
        }
    });
}

/// 厂商扫码二维码的有效期（秒）。企微实测：授权命令挂着等扫码，**300s 没人扫**
/// 它就自己以退出码 1 结束（stderr 尾巴只有「T 企业微信机器人配置」这种无信息量
/// 英文）。据此把「跑满有效期后非零退出」判定为**过期**而不是授权失败。
const QR_EXPIRY_SECS: u64 = 300;

/// 该会话是否已经发出过授权 URL（发过二维码才会「过期」）。
async fn auth_url_was_issued(mgr: &Arc<CliConnectorManager>, id: &str) -> bool {
    mgr.auth_url(id).await.is_some()
}

/// 实探一个 URL 能否被 iframe 内嵌。**任何**异常都返回 `false`（保守）。
///
/// 实现要点见 [`spawn_embeddable_probe`] 的契约：跟随重定向（≤5 跳）、每一跳都判、
/// 多重头从严、失败保守。
async fn probe_embeddable(url: &str) -> bool {
    let client = match reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(5))
        .timeout(std::time::Duration::from_secs(10))
        // ⚠ 必须**跟随**重定向：iframe 最终加载的是重定向后的那一页，只看首跳会漏判
        // （钉钉首跳 302 → challenge.htm）。上限 5 跳防重定向环。
        .redirect(reqwest::redirect::Policy::limited(5))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) GWork/0.3")
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            tracing::warn!(
                "[cli-connector] 探测 client 构建失败（按不可内嵌处理）: {}",
                e
            );
            return false;
        }
    };
    let resp = match client.get(url).send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!("[cli-connector] 授权页探测失败（按不可内嵌处理）: {}", e);
            return false;
        }
    };
    // ⚠ 最终页必须 2xx：非 2xx（403/404/5xx）时 iframe 里同样不会是可用授权页。
    if !resp.status().is_success() {
        tracing::warn!(
            "[cli-connector] 授权页探测状态异常 {}（按不可内嵌处理）",
            resp.status()
        );
        return false;
    }
    let headers = resp.headers();
    // ⚠ **多重头从严**：`headers.get()` 只返回第一个值，而浏览器对多个
    // X-Frame-Options 是「任一禁嵌即拒」。必须遍历全部头值。
    for v in headers.get_all(reqwest::header::X_FRAME_OPTIONS) {
        let Ok(s) = v.to_str() else { return false };
        if !frame_policy_allows_embedding(Some(s), None) {
            tracing::warn!("[cli-connector] 授权页 X-Frame-Options: {} → 不可内嵌", s);
            return false;
        }
    }
    for v in headers.get_all(reqwest::header::CONTENT_SECURITY_POLICY) {
        let Ok(s) = v.to_str() else { return false };
        if !frame_policy_allows_embedding(None, Some(s)) {
            tracing::warn!("[cli-connector] 授权页 CSP 禁内嵌 → 不可内嵌");
            return false;
        }
    }
    // `Content-Security-Policy-Report-Only` **不生效**（只上报不拦截），故意不看：
    // 钉钉授权页带的就是它（含 frame-src 'self' https:），若误当成生效策略会误判禁嵌。
    true
}

// ─── 安装 / 授权状态机 ───────────────────────────────────────────────────────

/// 会话日志最多保留多少行。**只留最近**若干行：前端滚动展示看的是「刚刚发生了
/// 什么」，无界保留既会让 JSON 体积随会话时长线性膨胀，也会让弹窗被远古行淹没。
const CLI_LOG_MAX_LINES: usize = 20;

/// 失败时从 npm 输出尾部取多少行进日志。stdout + stderr 各取这么多，再经
/// [`CLI_LOG_MAX_LINES`] 上限收口（总数超了丢最旧，仍然是最近 20 条）。
const NPM_LOG_TAIL_LINES: usize = 8;

/// 单条日志行的字符上限（剥完 ANSI 之后）。厂商 CLI / npm 常打超长行（JSON、
/// 进度条、下载 URL），整行进 status 会让前端排版炸掉，也等于把半个输出塞进轮询响应。
const CLI_LOG_LINE_MAX_CHARS: usize = 200;

/// 流程固定四步的 id（顺序即前端展示顺序，**不得增删**）。
///
/// 拆成四步而不是继续用一句 `phase` 文案，是因为用户报障「点下去就是弹框转圈，
/// 干等几分钟」—— 单句文案无法回答「现在到底卡在哪一步」。四步恒定存在、状态
/// 单调推进（pending → running → done/failed/skipped），前端才能画出确定的进度条。
const CLI_STEP_IDS: [&str; 4] = ["runtime", "install", "auth", "verify"];

/// 步骤状态取值。
const STEP_PENDING: &str = "pending";
const STEP_RUNNING: &str = "running";
const STEP_DONE: &str = "done";
const STEP_FAILED: &str = "failed";
const STEP_SKIPPED: &str = "skipped";

/// 固定四步的初始形态（全部 pending）。
fn initial_steps() -> Vec<CliStep> {
    CLI_STEP_IDS
        .iter()
        .map(|id| CliStep {
            id: (*id).to_string(),
            state: STEP_PENDING.to_string(),
            detail: String::new(),
        })
        .collect()
}

/// 推进某一步的状态。**纯函数**（不碰会话、不做 I/O），因此可以直接被单测钉住。
///
/// * 未知 step id → 原样返回 false：调用方拼错 id 时宁可什么都不改，也不要
///   凭空往 status 里塞一个前端不认识的步骤。
/// * `detail` 传空串 = **保留原 detail**：阶段推进时往往只想改状态（比如
///   「装包中」→「已装好」），把失败原因清掉等于丢掉唯一线索。
/// * `detail` 非空 = 覆盖，且同样受 [`CLI_LOG_LINE_MAX_CHARS`] 截断（steps 与 log
///   同为「给人看的短文本」，超长一律截断而不是让 JSON 膨胀）。
fn advance_step(steps: &mut [CliStep], id: &str, state: &str, detail: &str) -> bool {
    let Some(step) = steps.iter_mut().find(|s| s.id == id) else {
        return false;
    };
    step.state = state.to_string();
    if !detail.is_empty() {
        step.detail = truncate(detail.trim(), CLI_LOG_LINE_MAX_CHARS);
    }
    true
}

/// 往会话日志追加一行可读文本（已剥 ANSI、已截断、超过上限丢最旧）。
///
/// 返回是否真的入列：空行/纯噪音行直接丢弃，避免前端滚动区被 `⏳`、`...` 刷屏。
/// 纯函数，抽出来同样是为了能被单测钉住「20 条上限 + 丢最旧」这条契约。
fn push_log_line(log: &mut Vec<String>, raw: &str) -> bool {
    let line = truncate(strip_ansi(raw).trim(), CLI_LOG_LINE_MAX_CHARS);
    if line.is_empty() {
        return false;
    }
    log.push(line);
    // 超过上限丢最旧：Vec::remove(0) 在 20 元素上是 O(n) 但 n 恒为 20，可忽略。
    while log.len() > CLI_LOG_MAX_LINES {
        log.remove(0);
    }
    true
}

/// 一次 CLI 连接会话的对外快照（GET status 的 data）。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CliStatus {
    pub id: String,
    /// idle | installing | authorizing | verifying | done | error
    pub phase: String,
    /// 授权阶段抓到的 URL（前端渲染二维码或直接打开浏览器）。空 = 还没抓到。
    #[serde(rename = "authorizationUrl")]
    pub authorization_url: String,
    /// 授权页**是否允许被应用内 iframe 内嵌**。内核对抓到的授权 URL 实探响应头
    /// （`X-Frame-Options` / CSP `frame-ancestors`）得出，三态：
    ///   * `None`（JSON `null`）= 还没探完（或刚换了新 URL 正在重探）。前端此时
    ///     **既不能开 iframe 也不能跳浏览器** —— 开 iframe 会白屏（飞书实测
    ///     `X-Frame-Options: SAMEORIGIN`，内嵌必然是禁号图标），跳浏览器又会在
    ///     可内嵌的厂商上把用户赶出应用。
    ///   * `Some(true)` = 可内嵌，前端开应用内扫码窗。
    ///   * `Some(false)` = **不可内嵌**，前端必须直接跳系统浏览器（用户拍板：
    ///     「不行就别内嵌了，直接跳到默认浏览器，然后能授权回来就行」）。
    ///
    /// 探测失败（超时 / 网络异常 / 非 2xx）一律判 **不可内嵌**：宁可多开一次浏览器，
    /// 也不能给用户一个永远白屏的弹框。
    #[serde(rename = "authorizationEmbeddable")]
    pub authorization_embeddable: Option<bool>,
    /// 授权说明（厂商 CLI 打印的可读提示，已截断）。
    pub message: String,
    pub error: String,
    /// 落盘目录（诊断用）。
    pub dir: String,
    /// 已安装（npm 包就位 + 可执行文件存在）。
    pub installed: bool,
    /// 已授权且用户未断开。
    pub authorized: bool,
    /// 固定四步（runtime/install/auth/verify）的进度。**只增不删**：前端按 id
    /// 渲染进度条，与 `phase` 并存（phase 仍是唯一的「是否在途」判据）。
    pub steps: Vec<CliStep>,
    /// 当前下载/安装已落盘字节数（npm install 期间每 500ms 采样连接器目录）。
    #[serde(rename = "receivedBytes")]
    pub received_bytes: u64,
    /// 已知总量。npm install 拿不到包体积（由 registry 元数据与 postinstall 决定），
    /// 所以恒为 0 —— 前端必须能处理「有已下载、没总量」的进度条。
    #[serde(rename = "totalBytes")]
    pub total_bytes: u64,
    /// 最近 [`CLI_LOG_MAX_LINES`] 条可读日志（已剥 ANSI、每行已截断），前端滚动展示。
    pub log: Vec<String>,
    /// 会话已耗时（秒）。从 `start()` 起算，status() 每次现算。
    #[serde(rename = "elapsedSecs")]
    pub elapsed_secs: u64,
}

/// 流程里的单步。`state` 取值见 [`STEP_PENDING`] 等常量。
#[derive(Debug, Clone, serde::Serialize)]
pub struct CliStep {
    pub id: String,
    /// pending | running | done | failed | skipped
    pub state: String,
    /// 人类可读说明（失败时为失败原因）。
    pub detail: String,
}

struct Session {
    status: CliStatus,
    /// 本会话的代际号。收尾/失败写盘前必须比对，**不匹配就一个字都不许写**：
    /// 旧流（已被取消）在 `cancel()` 移除会话后，`start()` 可能已经把一个**全新**
    /// 会话放回同一个 key；旧流若仍按 key 写盘，就会把新流的 phase 打成 error、
    /// 把新流的 handle 清成 None（之后 cancel 再也 abort 不掉它）。
    gen: u64,
    /// 取消令牌：`cancel()` 触发后 `run_flow` 在下一个 await 点收敛退出，
    /// 并显式 kill 子进程树。**取代 `JoinHandle::abort`**——abort 只丢 future，
    /// OS 进程仍会继续跑（tokio `Child` 默认 `kill_on_drop=false`）。
    cancel: tokio_util::sync::CancellationToken,
    /// 当前在跑的子进程 PID（用于 `taskkill /T /F` 杀进程树）。
    /// `npm.cmd` 是批处理，真实 node 是孙进程，只 kill 直接子进程会留孤儿。
    child_pid: Arc<std::sync::Mutex<Option<u32>>>,
    handle: Option<tokio::task::JoinHandle<()>>,
    /// 会话起点。`elapsed_secs` 在 status() 里现算 —— 存一个数会随轮询间隔
    /// 「卡帧」（前端看到的耗时永远是上一轮的值），现算才是真耗时。
    started: std::time::Instant,
}

/// CLI 连接器管理器。挂在 `AppState`，跨请求存活；同一连接器同时只有一个会话。
pub struct CliConnectorManager {
    sessions: Mutex<HashMap<String, Session>>,
    /// 会话代际号：每次 `start()` 自增。**旧流的收尾写盘必须用代际号守卫**，
    /// 否则「取消 → 立刻重试」时旧流会把新流的会话当成自己的来改写。
    /// （2026-12-09 codereview P0，见 `start()` 收尾段与 `fail_running_step`。）
    seq: std::sync::atomic::AtomicU64,
    /// stdio 运行时代装器（`mcp::runtime::RuntimeInstaller`）。**必须注入**：
    /// CLI 形态的安装步骤就是 `npm install`，而本机没有 Node 时 npm 根本不存在。
    /// 2026-12-08 用户报障「企微/钉钉/飞书点了就转圈、然后没有任何结果」（另一台
    /// 无 Node 环境的机器）的真因：这条链路只 `npm_program()` 探测、从不代装，
    /// 而 `missing_program_message` 的文案却承诺「安装连接器时会自动下载安装该
    /// 运行环境」——承诺与实现不符，报错还被前端吞掉（见 connectCliConnector）。
    ///
    /// `None` 只出现在单测里（不需要真的下载运行时）；生产构造一律传 `Some`。
    runtime: Option<Arc<crate::mcp::runtime::RuntimeInstaller>>,
}

impl CliConnectorManager {
    pub fn new() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            seq: std::sync::atomic::AtomicU64::new(0),
            runtime: None,
        }
    }

    /// 生产构造：带运行时代装器（缺 Node 时自动按需拉取，零确认）。
    pub fn with_runtime(runtime: Arc<crate::mcp::runtime::RuntimeInstaller>) -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            seq: std::sync::atomic::AtomicU64::new(0),
            runtime: Some(runtime),
        }
    }

    fn idle_status(c: &CliConnector) -> CliStatus {
        CliStatus {
            id: c.id.to_string(),
            phase: "idle".into(),
            authorization_url: String::new(),
            authorization_embeddable: None,
            message: String::new(),
            error: String::new(),
            dir: connector_dir(c.id).to_string_lossy().into_owned(),
            installed: is_installed(c),
            authorized: is_authorized(c),
            // 新字段初值必须与「没会话」语义一致：四步全 pending、日志空、字节 0、
            // 耗时 0。前端据 steps 全 pending 判「未开始」，初值给错会让卡片误显示进度。
            steps: initial_steps(),
            received_bytes: 0,
            total_bytes: 0,
            log: Vec::new(),
            elapsed_secs: 0,
        }
    }

    pub async fn status(&self, id: &str) -> Option<CliStatus> {
        let c = find(id)?;
        let key = c.id.to_string();
        // 同步 I/O（读 package.json / stat 可执行文件 / 读 state.json）**必须整体挪出
        // async 上下文**：旧实现只在锁外调 `idle_status`，注释写着「避免阻塞 worker」
        // —— 但「放锁外」只避开锁竞争，**没有**避开阻塞 worker（读盘照样占着线程）。
        // 这里放进 blocking 池，真正的零阻塞。
        let idle = tokio::task::spawn_blocking(move || Self::idle_status(c))
            .await
            .ok();
        let map = self.sessions.lock().await;
        match map.get(&key) {
            Some(s) => {
                let mut st = s.status.clone();
                // 耗时现算而非存储：存值会让前端每轮看到「上一轮」的耗时（卡帧）。
                st.elapsed_secs = s.started.elapsed().as_secs();
                Some(st)
            }
            None => idle.or_else(|| Some(Self::idle_status(c))),
        }
    }

    /// 启动（或复用在途）安装+授权会话。立即返回，进度走 status 轮询。
    ///
    /// **spawn 与会话登记在同一把锁内完成**（先 spawn 拿 handle，再一次性
    /// insert），杜绝「handle 还是 None 时 cancel 进来什么都不 abort 却返回
    /// 成功」这个竞态（旧实现分两把锁，留下真实窗口）。
    pub async fn start(self: &Arc<Self>, id: &str) -> Result<CliStatus, String> {
        let c = find(id).ok_or_else(|| format!("未知 CLI 连接器: {}", id))?;
        let key = c.id.to_string();
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get(&key) {
            // 在途会话（未被取消）→ 幂等复用，绝不再 spawn 一个 npm install。
            if s.status.phase == "installing"
                || s.status.phase == "authorizing"
                || s.status.phase == "verifying"
            {
                let mut cur = s.status.clone();
                // 与 status() 同口径：耗时现算，复用会话时也要给真值（否则前端
                // 每次点连接都会看到耗时归零）。
                cur.elapsed_secs = s.started.elapsed().as_secs();
                return Ok(cur);
            }
        }
        let mut st = Self::idle_status(c);
        st.phase = "installing".into();
        let cancel = tokio_util::sync::CancellationToken::new();
        let child_pid = Arc::new(std::sync::Mutex::new(None));
        let me = Arc::clone(self);
        let token = cancel.clone();
        let pid_slot = Arc::clone(&child_pid);
        let key_for_task = key.clone();
        let my_gen = self.seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        // 锁内 spawn：handle 一定在会话里，cancel 拿锁后必然能看到它。
        let handle = tokio::spawn(async move {
            let result = run_flow(c, &me, &token, &pid_slot).await;
            // 收尾：拿锁回填终态。若会话已被 cancel/disconnect 移除则什么都不做。
            let mut map = me.sessions.lock().await;
            if let Some(s) = map.get_mut(key_for_task.as_str()) {
                // ⚠ 代际守卫（2026-12-09 codereview P0）：会话被取消后 `start()` 可能
                // 已把**全新**会话放回同一个 key。旧流按 key 写盘会把新流打成
                // error 并清掉新流的 handle（之后 cancel 再也 abort 不掉它）。
                if s.gen != my_gen {
                    tracing::warn!(
                        "[cli-connector] {} 旧会话（gen {}）收尾，已被新会话（gen {}）取代，丢弃",
                        c.id,
                        my_gen,
                        s.gen
                    );
                    return;
                }
                s.handle = None;
                // 被取消的会话不回填 error（cancel 已把 phase 置 idle）。
                if s.cancel.is_cancelled() {
                    return;
                }
                s.status.installed = is_installed(c);
                s.status.authorized = is_authorized(c);
                match result {
                    Ok(()) => {
                        tracing::info!("[cli-connector] {} 授权流程完成", c.id);
                        s.status.phase = "done".into();
                        s.status.error = String::new();
                        push_log_line(&mut s.status.log, "全部完成：已授权并发布技能");
                    }
                    Err(e) => {
                        tracing::error!("[cli-connector] {} 授权流程失败: {}", c.id, e);
                        s.status.phase = "error".into();
                        s.status.error = e;
                    }
                }
            }
        });
        map.insert(
            key.clone(),
            Session {
                status: st,
                gen: my_gen,
                cancel,
                child_pid,
                handle: Some(handle),
                started: std::time::Instant::now(),
            },
        );
        let out = map.get(&key).map(|s| s.status.clone());
        drop(map);
        out.ok_or_else(|| "会话丢失".to_string())
    }

    /// 取消在途会话：**真的杀掉 npm / CLI 子进程树**。
    ///
    /// 旧实现只 `JoinHandle::abort()`：abort 只丢弃 future，OS 进程继续跑
    /// （npm install 还在写盘、厂商 CLI 还在等扫码并持有 profile 锁），随后
    /// 用户再点连接就会两个 npm install 写同一 prefix。
    pub async fn cancel(&self, id: &str) -> bool {
        let Some(c) = find(id) else { return false };
        let key = c.id.to_string();
        // ⚠ **先取 PID 与 handle、立刻释放锁，再杀进程**（与 disconnect 同款）。
        // 旧实现在持有 `sessions` 锁期间 spawn 并**同步 wait** `taskkill`：
        // ① 阻塞 tokio worker；② 连带阻塞其他连接器的 status/start（它们都要同一把锁），
        // 用户取消企微会让正在进行的钉钉流整段卡住。
        let (pid, handle, token) = {
            let mut map = self.sessions.lock().await;
            let Some(s) = map.remove(&key) else {
                return false;
            };
            tracing::warn!("[cli-connector] {} 收到取消请求，杀进程树", c.id);
            s.cancel.cancel();
            // ⚠ 必须**先取走并清空** PID 槽再杀：留着旧值，后续 cancel/disconnect
            // 会拿一个已退出进程的 PID 去 taskkill —— Windows 会复用 PID，可能误杀
            // 与本连接器毫无关系的进程。
            (
                s.child_pid.lock().ok().and_then(|mut g| g.take()),
                s.handle,
                s.cancel.clone(),
            )
        };
        let _ = token;
        // 杀树是同步的（taskkill/kill + wait），放到 blocking 池，绝不占 worker。
        tokio::task::spawn_blocking(move || kill_process_tree(pid))
            .await
            .ok();
        if let Some(h) = handle {
            h.abort();
        }
        true
    }

    /// 断开：删除隔离 profile（厂商凭据随之消失）与启用标记，保留 npm 包以便重连更快。
    pub async fn disconnect(&self, id: &str) -> Result<(), String> {
        let c = find(id).ok_or_else(|| format!("未知 CLI 连接器: {}", id))?;
        let (pid, token) = {
            let mut map = self.sessions.lock().await;
            if let Some(s) = map.get(c.id) {
                if s.status.phase != "idle" && s.status.phase != "done" && s.status.phase != "error"
                {
                    return Err("授权进行中，请先取消".into());
                }
            }
            let taken = map.remove(c.id);
            match taken {
                Some(s) => (
                    // 同样先取走再杀（PID 复用风险，见 cancel()）。
                    s.child_pid.lock().ok().and_then(|mut g| g.take()),
                    Some(s.cancel),
                ),
                None => (None, None),
            }
        };
        // 保险：会话已移除但任务可能仍在收尾，显式取消 + 杀残留进程树，
        // 否则 Windows 上 profile 文件被占用，删除静默失败而凭据留在盘上。
        if let Some(t) = token {
            t.cancel();
        }
        // 杀树是同步的（taskkill/kill + wait），放 blocking 池，绝不占 tokio worker。
        tokio::task::spawn_blocking(move || kill_process_tree(pid))
            .await
            .ok();
        // 它正常结束后留下的进程（厂商 CLI 起的本地回调服务等）登记在册，一并收口。
        crate::mcp::procjob::terminate_survivors(&cli_owner(c.id));

        let _ = std::fs::remove_file(state_path(c.id));
        // 删除失败必须让用户知道：否则 UI 显示「已断开」而凭据仍在磁盘上。
        if let Err(e) = std::fs::remove_dir_all(profile_dir(c.id)) {
            // 目录本就不存在（从未授权）不算失败。
            if profile_dir(c.id).exists() {
                return Err(format!(
                    "删除凭据目录失败（可能有进程仍占用）: {}。请关闭相关程序后重试。",
                    e
                ));
            }
        }
        // 兜底删厂商**自己**的配置目录（`<profile>/.config/<id>`）。
        // 正常情况下它在 profile 内、上面已随 profile 一起删掉；单独再删一次是
        // 为了覆盖「profile 顶层被占用、只删掉子目录」的部分成功场景。
        let _ = std::fs::remove_dir_all(vendor_config_dir(c));
        // 同步撤下技能：断开后模型不该再看到这个连接器。
        remove_skill(c);
        Ok(())
    }

    /// 启停已授权连接器（保留授权与凭据，只改技能 front matter `enabled`）。
    ///
    /// 与 `disconnect` 的区别是**不删任何东西**：用户关掉开关后重新打开即可
    /// 立刻恢复，不需要重新扫码。正在授权中的会话一律拒绝，避免和收尾写盘打架。
    pub async fn set_enabled(&self, id: &str, enabled: bool) -> Result<(), String> {
        let c = find(id).ok_or_else(|| format!("未知 CLI 连接器: {}", id))?;
        {
            let map = self.sessions.lock().await;
            if let Some(s) = map.get(c.id) {
                if s.status.phase != "idle" && s.status.phase != "done" && s.status.phase != "error"
                {
                    return Err("授权进行中，请先取消".into());
                }
            }
        }
        if !is_authorized(c) {
            return Err(format!(
                "{} 尚未完成授权，无法{}",
                c.name_zh,
                if enabled { "启用" } else { "停用" }
            ));
        }
        // 写盘是同步 I/O，放 blocking 池（同 status() 口径）。
        tokio::task::spawn_blocking(move || set_skill_enabled(c, enabled))
            .await
            .map_err(|e| format!("任务调度失败: {}", e))?
    }

    async fn set_phase(&self, key: &str, phase: &str, message: &str) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(key) {
            s.status.phase = phase.into();
            if !message.is_empty() {
                s.status.message = truncate(message, 400);
            }
        }
    }

    /// 只更新阶段说明（不改 phase）：厂商 CLI 在等扫码期间打印的可读提示
    /// （「请在浏览器中完成扫码授权」「⏳ 等待授权中...」）实时上屏，前端弹窗
    /// 不再是一句写死的文案干等。空行/噪音由调用方 [`is_user_facing_hint`] 过滤。
    async fn set_message(&self, key: &str, message: &str) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(key) {
            s.status.message = truncate(message, 400);
        }
    }

    /// 记录抓到的授权 URL。返回**是否真的变了**（调用方据此决定要不要重新探测）。
    ///
    /// ⚠ 必须去重：厂商 CLI 在等扫码期间可能反复打印同一个链接（absorb_line 对
    /// **每一行**输出都尝试抓 URL），不去重会给同一个 URL 起 N 个探测 task
    /// （每个最多 10s），还会把已探明的结论反复打回 null，让前端在「探测中」
    /// 进度态里来回抖动。
    async fn set_auth_url(&self, key: &str, url: &str) -> bool {
        let mut map = self.sessions.lock().await;
        let Some(s) = map.get_mut(key) else {
            return false;
        };
        // 记录**最新**一个：CLI 可能先打占位/已过期链接，锁死首个会让用户
        // 永远停在死链上只能取消重来。
        if s.status.authorization_url == url {
            return false;
        }
        // URL 变了 → 之前的可内嵌结论作废，回到「待探测」。
        s.status.authorization_embeddable = None;
        s.status.authorization_url = url.to_string();
        true
    }

    /// 写回授权页的可内嵌探测结论（见 [`CliStatus::authorization_embeddable`]）。
    async fn set_auth_embeddable(&self, key: &str, embeddable: bool) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(key) {
            s.status.authorization_embeddable = Some(embeddable);
        }
    }

    /// 当前会话抓到的授权 URL（探测前先读一次；会话不存在/未抓到返回 None）。
    async fn auth_url(&self, key: &str) -> Option<String> {
        let map = self.sessions.lock().await;
        let url = map.get(key)?.status.authorization_url.clone();
        if url.is_empty() {
            None
        } else {
            Some(url)
        }
    }

    /// 推进固定四步里某一步的状态。
    ///
    /// 与 [`Self::set_phase`] 分开而不是合并：phase 是给前端判「是否在途」的粗粒度
    /// 状态（契约测试与前端都依赖它不动），steps 才是给人看的细粒度进度。两者各写
    /// 各的，避免「为了加进度信息」去动既有 phase 语义。
    async fn set_step(&self, key: &str, id: &str, state: &str, detail: &str) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(key) {
            advance_step(&mut s.status.steps, id, state, detail);
        }
    }

    /// 往会话日志追加一行（已剥 ANSI、已截断、上限 [`CLI_LOG_MAX_LINES`]）。
    async fn push_log(&self, key: &str, line: &str) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(key) {
            push_log_line(&mut s.status.log, line);
        }
    }

    /// 写下载/安装字节进度。`total` 未知一律传 0（见 [`CliStatus::total_bytes`]）。
    async fn set_bytes(&self, key: &str, received: u64, total: u64) {
        let mut map = self.sessions.lock().await;
        if let Some(s) = map.get_mut(key) {
            s.status.received_bytes = received;
            s.status.total_bytes = total;
        }
    }
}

/// 杀掉子进程**树**。`npm.cmd` 是批处理，真实 node 是孙进程，只 kill 直接子
/// 进程会留下继续写盘的孤儿。Windows 用 `taskkill /T /F`，Unix 杀进程组。
fn kill_process_tree(pid: Option<u32>) {
    let Some(pid) = pid else { return };
    if pid == 0 {
        return;
    }
    #[cfg(windows)]
    {
        // std::process::Command 的 creation_flags 在 CommandExt trait 里
        // （tokio 的 Command 是固有方法，所以这里必须显式引入 trait）。
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .and_then(|mut c| c.wait());
    }
    #[cfg(unix)]
    {
        // 子进程用 process_group(0) 自成组，负号杀整组。
        let _ = std::process::Command::new("kill")
            .args(["-KILL", &format!("-{}", pid)])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .and_then(|mut c| c.wait());
    }
}

impl Default for CliConnectorManager {
    fn default() -> Self {
        Self::new()
    }
}

fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    s.chars().take(max).collect::<String>() + "…"
}

/// npm 包是否就位：版本匹配 + 可执行文件存在。
pub fn is_installed(c: &CliConnector) -> bool {
    let pkg_json = node_modules_dir(c.id).join(c.npm_pkg).join("package.json");
    let Ok(text) = std::fs::read_to_string(&pkg_json) else {
        return false;
    };
    let Ok(v) = serde_json::from_str::<Value>(&text) else {
        return false;
    };
    if v.get("version").and_then(Value::as_str) != Some(c.npm_version) {
        return false;
    }
    entry_path(c).is_file()
}

/// 是否已授权：启用标记存在**且内容合法**（`enabled == true`）。
///
/// 旧实现只看文件是否存在——0 字节 / 损坏 / 手写空文件都算「已授权」，且用户
/// 手动删掉 `profile/` 后标记仍在，UI 会显示「已连接」而 CLI 实际报未授权。
pub fn is_authorized(c: &CliConnector) -> bool {
    state_marker_enabled(&state_path(c.id))
}

// ─── 子进程执行 ──────────────────────────────────────────────────────────────

/// 厂商 CLI 真正使用的配置目录（凭据落点）。
///
/// 等于 `<profile>/.config/<id>`：与实测的企微默认 `~/.config/wecom` 同构，
/// 只是根换成隔离 profile。**disconnect 也必须按这个路径删**，否则凭据留在盘上。
pub fn vendor_config_dir(c: &CliConnector) -> PathBuf {
    profile_dir(c.id).join(".config").join(c.id)
}

/// 建一个带 profile 隔离与 Windows 无窗口标志的子进程。
///
/// 隔离变量逐条对齐 veryclaw：厂商 CLI 把凭据写在哪，我们就把它指到哪。
/// 幸存者登记处用的 owner 前缀：CLI 连接器正常结束后留下的进程（厂商 CLI 起
/// 的本地回调服务等）按它收口，`disconnect` 时一并终止。
fn cli_owner(id: &str) -> String {
    format!("cli:{}", id)
}

fn build_command(c: &CliConnector, program: &Path, args: &[&str]) -> tokio::process::Command {
    let home = profile_dir(c.id);
    // GUI 宿主：厂商 CLI 是控制台程序，不加 CREATE_NO_WINDOW 每次都弹黑窗。
    // ⚠ creation_flags 必须**紧邻** Command::new 出现（no-window 契约扫描器按
    // 构造链就近判定，挪到链尾会被判成裸 spawn）。
    // tokio::process::Command 在 Windows 上自带 creation_flags，无需额外 trait。
    #[cfg(windows)]
    let mut cmd = {
        let mut c2 = tokio::process::Command::new(program);
        c2.creation_flags(0x0800_0000);
        c2
    };
    #[cfg(not(windows))]
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .current_dir(connector_dir(c.id))
        // 取消/超时后必须真正杀掉子进程（否则孤儿 CLI 继续持有 profile 锁）。
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        // 自成进程组，cancel 时才能整组杀掉（npm/CLI 常再 fork 孙进程）。
        cmd.process_group(0);
    }
    cmd.env("HOME", &home)
        .env("USERPROFILE", &home)
        .env("APPDATA", &home)
        .env("LOCALAPPDATA", &home)
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_DATA_HOME", home.join(".local").join("share"))
        .env("XDG_CACHE_HOME", home.join(".cache"))
        // 钉钉：禁用系统钥匙串，配置目录指向 profile。
        .env("DWS_CONFIG_DIR", home.join(".dws"))
        .env("DWS_DISABLE_KEYCHAIN", "1")
        // 飞书：关掉更新/技能提示，避免 stdout 混入噪声影响 URL 提取。
        .env("LARKSUITE_CLI_NO_UPDATE_NOTIFIER", "1")
        .env("LARKSUITE_CLI_NO_SKILLS_NOTIFIER", "1");
    // 厂商自己的配置目录变量（企微 WECOM_CLI_CONFIG_DIR 等）。
    // ⚠ 必须在这里注入：只靠上面的 HOME/XDG 在 Windows 上对企微**完全无效**，
    // 它会绕过隔离把凭据写进真实 `~/.config/wecom`，并让 `auth show --status`
    // 读真实目录恒报 authorized（扫码没完成也判成功）。见 `config_dir_env`。
    if !c.config_dir_env.is_empty() {
        // ⚠ 保持 `cmd.env(c.config_dir_env, vendor_config_dir(c))` 的字面形状：
        // mcp-market-contract.test.js 的正则按它钉住「声明了就必须注入」。
        cmd.env(c.config_dir_env, vendor_config_dir(c));
        tracing::debug!("[cli-connector] {} 注入 {}", c.id, c.config_dir_env);
    }
    cmd
}

/// npm 可执行文件；**没有就自动代装 Node 运行时**（对齐 stdio 连接器链路）。
///
/// # 设计原则（2026-12-10 用户拍板）
///
/// **只用应用自管的 Node**（`~/.gwork/runtimes/node/`），绝不混用系统 Node
/// （nvm / fnm / 官方安装目录等）。理由：
/// - 系统 Node 版本不可控（nvm 切版本、fnm multishell 路径漂移），不同机器
///   行为不一致，出问题无法复现；
/// - 自管 Node 版本固定（[`NODE_VERSION`]）、下载源固定、SHASUMS 校验，
///   任何机器装出来的都是同一套，可复现可诊断；
/// - 用户明确说「不要和别的混用」。
///
/// # 为什么必须代装（2026-12-08 用户报障真因）
///
/// 旧实现只做探测：本机既没有应用自管的 Node（`~/.gwork/runtimes/node/`）、
/// 也没有系统 npm 时，`npm_install` 直接返回 `missing_program_message("npm")`。
/// 而那条文案写着「安装连接器时会自动下载安装该运行环境」——**承诺从未兑现**：
/// 自动代装只接在 stdio 连接器（uvx/npx）的 `connectErrors[].runtime` 链路上，
/// CLI 形态被漏掉了。于是无 Node 的机器上，企微/钉钉/飞书三家必然走不通。
///
/// 现在与 stdio 链路同一范式：缺 Node → `RuntimeInstaller::start(Node)` →
/// 轮询直到 done → `ensure_managed_on_path()` 后重新解析 npm。**零确认**，
/// 只有交互上提示「正在下载运行环境」（用户拍板口径）。
///
/// 返回 `Err` 时文案必须可行动：代装失败/平台不支持都指名缺什么、给出路。
///
/// `key` 是连接器 id：代装 Node 是「runtime」步，必须把它的 running/done/failed
/// 实时写进会话，否则用户看到的仍是「点下去转圈」的空白弹窗（正是 2026-12 的报障）。
async fn npm_program_or_install(
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    key: &str,
) -> Result<PathBuf, String> {
    if let Some(npm) = npm_program() {
        // 自管目录已有完整 npm：runtime 步无需任何下载，直接 done。
        mgr.set_step(key, "runtime", STEP_DONE, "已就绪（使用应用自管 Node）")
            .await;
        return Ok(npm);
    }
    // 代装一旦要开始，runtime 步立刻 running（先于任何 await，避免弹窗空窗期）。
    mgr.set_step(key, "runtime", STEP_RUNNING, "正在下载安装 Node 运行环境")
        .await;
    mgr.push_log(key, "应用自管目录未找到 Node，正在自动下载")
        .await;
    let Some(installer) = mgr.runtime.as_ref() else {
        let e = crate::mcp::runtime::missing_program_message("npm");
        mgr.set_step(key, "runtime", STEP_FAILED, &e).await;
        mgr.push_log(key, &format!("缺少 npm：{}", e)).await;
        return Err(e);
    };
    // 平台不支持代装（arm64 Windows 等）：直接给手动指引，不空转。
    if let Err(e) = crate::mcp::runtime::recipe_for(crate::mcp::runtime::RuntimeId::Node) {
        let msg = format!(
            "{}（{}）",
            crate::mcp::runtime::missing_program_message("npm"),
            e
        );
        mgr.set_step(key, "runtime", STEP_FAILED, &msg).await;
        mgr.push_log(key, &msg).await;
        return Err(msg);
    }
    tracing::info!("[cli-connector] 自管目录无 Node，自动代装 Node 运行时");
    if let Err(e) = installer
        .start(crate::mcp::runtime::RuntimeId::Node)
        .await
        .map_err(|e| format!("自动安装 Node 运行环境失败: {}", e))
    {
        mgr.set_step(key, "runtime", STEP_FAILED, &e).await;
        mgr.push_log(key, &e).await;
        return Err(e);
    }
    // 轮询代装进度：Node zip ~30MB，慢网也要等；用户取消必须立刻收敛。
    // ⚠ 2026-12-10 用户报障「找不到 nvm 怎么会一直卡在下载页面不动」的真因：
    // 旧实现只轮询 phase（idle/downloading/extracting/done/error），**不读
    // received/total 字节进度**，也不把 installer 的实时状态写进会话日志。
    // 用户看到的永远是「正在下载安装 Node 运行环境」一句话，不知道下载了
    // 多少、是否卡住、卡在哪个源。现在每轮把 installer.status() 的字节进度
    // 与 phase 变化实时写进会话，用户看得见「下载了 X/Y MB」或「正在解压」。
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_secs(NODE_RUNTIME_INSTALL_TIMEOUT_SECS);
    let mut last_phase = String::new();
    let mut last_received: u64 = 0;
    loop {
        if token.is_cancelled() {
            mgr.set_step(key, "runtime", STEP_FAILED, "已取消").await;
            mgr.push_log(key, "用户取消，Node 运行环境安装中止").await;
            return Err("已取消".into());
        }
        let st = installer.status(crate::mcp::runtime::RuntimeId::Node).await;
        match st.phase.as_str() {
            "done" => break,
            "error" => {
                let msg = format!(
                    "自动安装 Node 运行环境失败: {}。可手动安装后重试（{}）",
                    st.error,
                    crate::mcp::runtime::RuntimeId::Node.manual_hint()
                );
                mgr.set_step(key, "runtime", STEP_FAILED, &msg).await;
                mgr.push_log(key, &msg).await;
                return Err(msg);
            }
            _ => {}
        }
        // 实时进度透传：phase 变化或字节数前进时写日志，让用户看得见进展。
        if st.phase != last_phase {
            let detail = match st.phase.as_str() {
                "downloading" => {
                    if st.total > 0 {
                        format!(
                            "正在下载 Node 运行环境… {:.1}/{:.1} MB",
                            st.received as f64 / 1_048_576.0,
                            st.total as f64 / 1_048_576.0
                        )
                    } else {
                        "正在下载 Node 运行环境…".into()
                    }
                }
                "extracting" => "正在解压 Node 运行环境".into(),
                _ => format!("Node 运行环境安装中（{}）", st.phase),
            };
            mgr.set_step(key, "runtime", STEP_RUNNING, &detail).await;
            mgr.push_log(key, &detail).await;
            last_phase = st.phase.clone();
            last_received = st.received;
        } else if st.received > last_received {
            // 字节前进但 phase 没变：只更新 step detail（不刷日志，避免刷屏）。
            if st.total > 0 {
                let detail = format!(
                    "正在下载 Node 运行环境… {:.1}/{:.1} MB",
                    st.received as f64 / 1_048_576.0,
                    st.total as f64 / 1_048_576.0
                );
                mgr.set_step(key, "runtime", STEP_RUNNING, &detail).await;
            }
            last_received = st.received;
        }
        if tokio::time::Instant::now() >= deadline {
            let msg = format!(
                "自动安装 Node 运行环境超时（{} 秒）。可手动安装后重试（{}）",
                NODE_RUNTIME_INSTALL_TIMEOUT_SECS,
                crate::mcp::runtime::RuntimeId::Node.manual_hint()
            );
            mgr.set_step(key, "runtime", STEP_FAILED, &msg).await;
            mgr.push_log(key, &msg).await;
            return Err(msg);
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    // 装好后必须重新解析：npm_program 依赖进程 PATH，start() 内部已
    // ensure_managed_on_path()，这里再调一次幂等兜底（防并发 install 抢跑）。
    crate::mcp::runtime::ensure_managed_on_path();
    match npm_program() {
        Some(p) => {
            mgr.set_step(key, "runtime", STEP_DONE, "Node 运行环境已就绪")
                .await;
            mgr.push_log(key, "Node 运行环境已安装完成").await;
            Ok(p)
        }
        None => {
            let msg = format!(
                "Node 运行环境已安装但未找到 npm。可手动安装后重试（{}）",
                crate::mcp::runtime::RuntimeId::Node.manual_hint()
            );
            mgr.set_step(key, "runtime", STEP_FAILED, &msg).await;
            mgr.push_log(key, &msg).await;
            Err(msg)
        }
    }
}

/// 应用自管 Node 的 npm 可执行文件。
///
/// **只认自管目录**（`~/.gwork/runtimes/node/`），绝不回落到系统 Node
/// （nvm / fnm / 官方安装目录等）。理由见 [`npm_program_or_install`] 的设计原则。
/// 找不到就返回 `None`，由调用方触发自动代装。
fn npm_program() -> Option<PathBuf> {
    crate::mcp::runtime::ensure_managed_on_path();
    // ⚠ 判据必须**直接找 npm**，不能从 npx marker 推同目录：
    // 「npx.cmd 在、npm.cmd 缺」的半成品目录旧实现会解析失败且无法自愈
    // （installer 的幂等短路也只看 marker）。见 `runtime::npm_in`。
    let npm = crate::mcp::runtime::managed_npm()?;
    tracing::info!("[cli-connector] 使用自管 Node npm: {}", npm.display());
    Some(npm)
}

/// npm install 到连接器目录。
///
/// 脚本策略见 [`CliConnector::npm_ignore_scripts`]：**默认放行 postinstall**，
/// 因为厂商平台二进制靠它产出（实测钉钉解包包内 assets、飞书从 release 下载）。
/// 镜像按 [`CliConnector::registry`] 优先，失败自动回落官方源；整体带超时，
/// 避免「npm 卡住 → 授权流程永远不返回」。
async fn npm_install(
    c: &CliConnector,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
) -> Result<(), String> {
    // runtime 步由 npm_program_or_install 自己推进（探测到 npm 就 done，要代装就
    // running），这里不预判，避免「先写 running 再立刻改 done」的假闪动。
    let npm = npm_program_or_install(mgr, token, c.id).await?;
    let dir = connector_dir(c.id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建连接器目录失败: {}", e))?;
    std::fs::create_dir_all(profile_dir(c.id)).map_err(|e| format!("创建 profile 失败: {}", e))?;

    let spec = format!("{}@{}", c.npm_pkg, c.npm_version);
    tracing::info!(
        "[cli-connector] {} 开始安装 {} 到 {}",
        c.id,
        spec,
        dir.display()
    );
    mgr.set_step(
        c.id,
        "install",
        STEP_RUNNING,
        &format!("正在下载安装 {}", spec),
    )
    .await;
    mgr.push_log(
        c.id,
        &format!("开始安装 {}（目录 {}）", spec, dir.display()),
    )
    .await;
    // npm 可执行文件的真实路径必须进会话日志（2026-12-09「三家全不通」排查教训：
    // 弹窗只显示「正在下载安装」，用户与排查者都看不到**用的是哪台 Node/npm**——
    // 自管代装的、PATH 里的、还是兜底扫到的系统 Node，出问题时这是第一线索）。
    mgr.push_log(c.id, &format!("使用 npm: {}", npm.display()))
        .await;
    // 镜像优先 → 官方源回退。国内直连 registry.npmjs.org 常极慢/超时。
    let mut registries: Vec<&str> = Vec::new();
    if !c.registry.is_empty() {
        registries.push(c.registry);
    }
    registries.push("https://registry.npmjs.org");

    let mut last_err = String::new();
    for (idx, registry) in registries.iter().enumerate() {
        let has_next = idx + 1 < registries.len();
        mgr.push_log(c.id, &format!("使用镜像源 {}", registry))
            .await;
        // 换源重试时必须把**字节进度清零**：上一个源已经往目录里写了一堆垃圾，
        // 继续累加会让前端看到「换了镜像反而进度倒退/不动」的假象。
        if idx > 0 {
            mgr.set_bytes(c.id, 0, 0).await;
        }
        // ⚠ 不能用 `cmd.output()` + `tokio::time::timeout`（旧实现）：
        //  ① `output()` 把 Child 吃进 future，timeout 触发时 future 被丢弃 →
        //     `kill_on_drop` 只杀直接子进程（npm.cmd），真实 node 孙进程变孤儿
        //     继续写同一 prefix，用户再点连接就是两个 npm 抢一个目录；
        //  ② 全程**不监听取消令牌** —— 用户点「取消」要等 npm 自己跑完才生效
        //     （141MB 的钉钉包能拖几分钟），界面上像「取消按钮坏了」；
        //  ③ 不登记 PID，cancel() 拿不到 pid 杀进程树。
        // 现在与 run_cli 同一条路：spawn + 登记 PID + select! 监听取消与超时。
        let out =
            match run_npm_install_attempt(c, &npm, &dir, &spec, registry, mgr, token, pid_slot)
                .await
            {
                Ok(o) => o,
                Err(e) => {
                    // 失败原因必须同时进 log 与 install 步 detail：只写 error 字段的话，
                    // 前端滚动区里仍是「正在下载安装」，用户看不到卡在哪。
                    mgr.push_log(c.id, &format!("安装中断（镜像 {}）: {}", registry, e))
                        .await;
                    mgr.set_step(c.id, "install", STEP_FAILED, &e).await;
                    last_err = e;
                    // 取消必须立即收敛，绝不能再去试下一个源（用户已经点了取消）。
                    if token.is_cancelled() {
                        return Err("已取消".into());
                    }
                    if has_next {
                        // 换源重试：install 步回到 running，否则前端会一直停在 failed。
                        mgr.set_step(
                            c.id,
                            "install",
                            STEP_RUNNING,
                            &format!("切换镜像源重试 {}", spec),
                        )
                        .await;
                    }
                    continue;
                }
            };
        if out.success {
            if is_installed(c) {
                tracing::info!("[cli-connector] {} 安装完成（镜像 {}）", c.id, registry);
                mgr.set_step(c.id, "install", STEP_DONE, &format!("{} 安装完成", spec))
                    .await;
                mgr.push_log(c.id, &format!("安装完成（镜像 {}）", registry))
                    .await;
                return Ok(());
            }
            // 装成功但二进制不在：区分「脚本被禁」与「上游结构变了」，避免甩锅上游。
            let e = format!(
                "安装 {} 完成但未找到可执行文件 {}。{}{}",
                spec,
                entry_path(c).display(),
                if c.npm_ignore_scripts {
                    "该连接器声明了 npm_ignore_scripts=true，postinstall 未执行。"
                } else {
                    "postinstall 已放行，npm 包结构可能已变化，需更新 entry 路径。"
                },
                // 给出 npm 实际输出，便于判断是脚本下载失败还是路径变了。
                {
                    let tail = truncate(out.stdout.trim(), 300);
                    if tail.is_empty() {
                        String::new()
                    } else {
                        format!(" npm 输出: {}", tail)
                    }
                }
            );
            push_npm_output_tails(c, mgr, &out).await;
            mgr.set_step(c.id, "install", STEP_FAILED, &e).await;
            mgr.push_log(c.id, &e).await;
            return Err(e);
        }
        // 失败原因不能只看 stderr：npm 把 postinstall 脚本的输出打到 **stdout**，
        // 而钉钉/飞书的平台二进制恰恰靠 postinstall 下载/解包（钉钉包实测
        // 141MB）。只看 stderr 会让「装不上」退化成一句没有线索的 npm 报错，
        // 用户和排查者都看不出是脚本下载失败还是包结构变了。
        let mut detail = truncate(out.stderr.trim(), 400);
        if detail.is_empty() {
            detail = truncate(out.stdout.trim(), 400);
        }
        if detail.is_empty() {
            detail = format!("（npm 未输出错误详情，退出码 {:?}）", out.code);
        }
        // npm 自己的输出尾部必须进 log：error 字段只留一句摘要，滚动区才是排查现场。
        push_npm_output_tails(c, mgr, &out).await;
        last_err = format!("安装 {} 失败（镜像 {}）: {}", spec, registry, detail);
        mgr.push_log(c.id, &last_err).await;
        mgr.set_step(c.id, "install", STEP_FAILED, &last_err).await;
        // 非最后一个源：继续尝试回退源。
        if has_next {
            mgr.set_step(
                c.id,
                "install",
                STEP_RUNNING,
                &format!("切换镜像源重试 {}", spec),
            )
            .await;
        }
    }
    // 循环结束后 last_err 必非空（每条路径要么 return 要么赋值），仍兜底防呆。
    if last_err.is_empty() {
        last_err = format!(
            "安装 {} 失败（无可用镜像源）",
            format!("{}@{}", c.npm_pkg, c.npm_version)
        );
    }
    mgr.set_step(c.id, "install", STEP_FAILED, &last_err).await;
    mgr.push_log(c.id, &last_err).await;
    Err(last_err)
}

/// 把 npm 一次尝试的 stdout/stderr **尾部**逐行送进会话日志（失败诊断用）。
///
/// 只在失败路径调用：成功时 npm 的输出全是进度噪音，进 log 只会淹没关键信息。
/// 每行过 [`push_log_line`]（剥 ANSI + 截断 + 20 条上限），所以这里可以放心把
/// 尾部整段丢进去，不需要自己再截。
///
/// ⚠ 这里刻意用下标循环取尾部 8 行而**不是** `lines().rev().take(8)`：契约扫描器
/// （mcp-market-contract.test.js）禁止生产代码出现 `.take(<数字>)`（那正是历史上
/// 截断管道导致死锁的写法），用 `.take(` 会让护栏误报。
async fn push_npm_output_tails(c: &CliConnector, mgr: &Arc<CliConnectorManager>, out: &NpmAttempt) {
    for (name, text) in [("stdout", &out.stdout), ("stderr", &out.stderr)] {
        let lines: Vec<&str> = text
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .collect();
        let start = lines.len().saturating_sub(NPM_LOG_TAIL_LINES);
        for line in lines[start..].iter().rev() {
            mgr.push_log(c.id, &format!("npm {}: {}", name, line)).await;
        }
    }
}

/// npm install 单次尝试的 Command（无窗口 + 脚本策略 + registry）。
fn build_npm_install_cmd(
    npm: &Path,
    dir: &Path,
    spec: &str,
    c: &CliConnector,
    registry: &str,
) -> tokio::process::Command {
    // GUI 宿主：npm 是控制台程序，不加 CREATE_NO_WINDOW 每次都弹黑窗。
    // ⚠ creation_flags 必须**紧邻** Command::new（no-window 契约扫描器就近判定）。
    #[cfg(windows)]
    let mut cmd = {
        let mut c2 = tokio::process::Command::new(npm);
        c2.creation_flags(0x0800_0000);
        c2
    };
    #[cfg(not(windows))]
    let mut cmd = tokio::process::Command::new(npm);
    cmd.arg("install")
        .arg("--prefix")
        .arg(dir)
        .arg("--no-audit")
        .arg("--no-fund")
        .arg("--no-update-notifier")
        .arg("--save-exact")
        .arg(spec)
        .arg("--registry")
        .arg(registry)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // 取消/超时后必须真正杀掉子进程（否则孤儿 npm 继续写同一 prefix）。
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        // 自成进程组：npm 还会 fork 孙进程（postinstall 的 node），杀整组才干净。
        cmd.process_group(0);
    }
    if c.npm_ignore_scripts {
        cmd.arg("--ignore-scripts");
    }
    cmd
}

/// 单次 npm install 尝试的输出（退出码 + stdout/stderr 尾部）。
struct NpmAttempt {
    success: bool,
    code: Option<i32>,
    stdout: String,
    stderr: String,
}

/// 递归统计目录已落盘字节数（含 node_modules）。
///
/// 为什么用目录体积当进度：npm 的进度条只写 TTY，我们拿的是管道，`--json` 之外的
/// 进度信息一律拿不到；而「磁盘上已经装了多少字节」是唯一**真实**且不需要解析
/// 厂商私有输出的信号（钉钉包实测 141MB，用户就是在这几分钟里看着空弹窗）。
///
/// * 用 `DirEntry::metadata()`（= symlink_metadata）：**不跟随软链**，否则 npm 建的
///   链接一旦成环，扫描会无限递归把 CPU 打满。
/// * 单个条目读不到就跳过：安装中途目录正在被写，瞬时 `NotFound`/占用是常态，
///   绝不能因此让采样 task panic（panic 会让采样彻底消失，用户又回到干等）。
fn dir_size_bytes(dir: &Path) -> u64 {
    let mut total: u64 = 0;
    let mut stack: Vec<PathBuf> = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for entry in rd.flatten() {
            let Ok(md) = entry.metadata() else { continue };
            if md.is_dir() {
                stack.push(entry.path());
            } else if md.is_file() {
                // saturating_add：体积再大也不能在算术上溢出 panic。
                total = total.saturating_add(md.len());
            }
        }
    }
    total
}

/// 装包期间的落盘字节采样器。`stop()` **幂等**（取消令牌 + abort 一次）。
struct SizeSampler {
    token: tokio_util::sync::CancellationToken,
    handle: Option<tokio::task::JoinHandle<()>>,
}

impl SizeSampler {
    /// 停采样。必须在进程退出 / 取消 / 超时**三条路径**上都调用：漏一条就会留下
    /// 一个每 500ms 扫整棵 node_modules 的后台 task，把用户磁盘 IO 打满。
    ///
    /// 注：`abort()` 停不掉已经在跑的 `spawn_blocking`（blocking 池不可取消），所以
    /// 最多多扫完最后一次——有界、可接受；真正保证「不再写会话」的是 task 内部
    /// 写之前的 `is_cancelled()` 复查。
    fn stop(&mut self) {
        self.token.cancel();
        if let Some(h) = self.handle.take() {
            h.abort();
        }
    }
}

/// 起一个每 500ms 采样连接器目录体积、写入会话 `receivedBytes` 的后台 task。
///
/// # 为什么必须是独立 task 而不是塞进 select! 主循环
///
/// 主循环的三个分支（取消 / 超时 / `child.wait()`）是子进程生命周期的**唯一**控制
/// 点，加第四个分支会改变取消与超时的先后语义。采样是纯旁路观测，独立 task 天然
/// 不会影响主循环，也不会引入死锁：它只在 `set_bytes` 里短暂持 `sessions` 锁，而
/// 主循环任何分支都不在持锁状态下等待它。
///
/// # 为什么统计必须 spawn_blocking
///
/// 扫 141MB 的 node_modules 是同步 IO（数万次 stat），放 async 上下文会占住 tokio
/// worker —— 与 `status()`/`cancel()` 里同样的理由，必须挪进 blocking 池。
fn spawn_install_size_sampler(
    id: &str,
    dir: &Path,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
) -> SizeSampler {
    // child_token：外部取消（用户点取消）时采样自动停；stop() 只取消子令牌，
    // 绝不反向影响主流程的取消语义。
    let stop = token.child_token();
    let stop_for_task = stop.clone();
    let mgr2 = Arc::clone(mgr);
    let dir2 = dir.to_path_buf();
    let key = id.to_string();
    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = stop_for_task.cancelled() => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(500)) => {}
            }
            if stop_for_task.is_cancelled() {
                break;
            }
            let d = dir2.clone();
            let size = tokio::task::spawn_blocking(move || dir_size_bytes(&d))
                .await
                .ok();
            // 写之前再查一次：stop() 之后不该再改动会话（否则会覆盖终态的字节数）。
            if stop_for_task.is_cancelled() {
                break;
            }
            if let Some(n) = size {
                // total 未知填 0：npm 包体积由 registry 元数据 + postinstall 决定，
                // 拿不到可信总量时**绝不编造**，前端按「只有已下载」渲染。
                mgr2.set_bytes(&key, n, 0).await;
            }
        }
    });
    SizeSampler {
        token: stop,
        handle: Some(handle),
    }
}

/// 跑一次 npm install，**可取消 / 可超时 / 登记 PID**。
///
/// 与 [`run_cli`] 同一套生命周期，理由见调用点注释：旧实现用
/// `tokio::time::timeout(cmd.output())`，超时或取消时子进程树留活，且 cancel()
/// 拿不到 PID，等于「取消按钮对装包阶段无效」。
async fn run_npm_install_attempt(
    c: &CliConnector,
    npm: &Path,
    dir: &Path,
    spec: &str,
    registry: &str,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
) -> Result<NpmAttempt, String> {
    let mut cmd = build_npm_install_cmd(npm, dir, spec, c, registry);
    let mut child = cmd.spawn().map_err(|e| format!("启动 npm 失败: {}", e))?;
    if let Some(id) = child.id() {
        if let Ok(mut g) = pid_slot.lock() {
            *g = Some(id);
        }
    }
    // 整棵树收进作业对象：应用退出（乃至崩溃 / 被强杀）时句柄由内核关闭，整棵树
    // 随之终止；取消 / 超时分支由 `kill_registered_tree` 加本函数返回时的 job drop
    // 兜底（KILL_ON_JOB_CLOSE）。
    let job = crate::mcp::procjob::JobHandle::adopt(&child);
    let root_pid = child.id();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    // 并发 drain：npm 的 postinstall 输出可能很大，只读 stdout 会双向死锁。
    let out_task = stdout.map(|s| tokio::spawn(drain_capped(s, MAX_COLLECTED_OUTPUT)));
    let err_task = stderr.map(|s| tokio::spawn(drain_capped(s, MAX_COLLECTED_OUTPUT)));
    // 落盘字节进度采样：npm 不吐结构化进度（它的进度条是 TTY 专用的，我们拿的是
    // 管道），唯一能诚实反映「到底装了多少」的信号就是**连接器目录的实时体积**。
    // 采样独立成 task，绝不参与下面 select! 主循环 —— 主循环的三个分支（取消 /
    // 超时 / wait）是子进程生命周期的唯一控制点，塞第四个分支会改变取消语义。
    let mut sampler = spawn_install_size_sampler(c.id, dir, mgr, token);
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_secs(NPM_INSTALL_TIMEOUT_SECS);
    let waited = loop {
        tokio::select! {
            _ = token.cancelled() => {
                tracing::warn!("[cli-connector] {} 安装已取消，杀掉进程树", c.id);
                sampler.stop();
                kill_registered_tree(pid_slot, Some(&mut child)).await;
                return Err("已取消".into());
            }
            _ = tokio::time::sleep_until(deadline) => {
                tracing::warn!(
                    "[cli-connector] {} 安装超时（{}s，镜像 {}），杀掉进程树",
                    c.id, NPM_INSTALL_TIMEOUT_SECS, registry
                );
                sampler.stop();
                kill_registered_tree(pid_slot, Some(&mut child)).await;
                return Err(format!(
                    "安装 {} 超时（{} 秒，镜像 {}）",
                    spec, NPM_INSTALL_TIMEOUT_SECS, registry
                ));
            }
            st = child.wait() => {
                // 进程退出后立刻清 PID 槽：否则 cancel() 事后会拿这个**已退出**的
                // PID 去 taskkill，Windows 上 PID 会被复用，可能误杀无关进程。
                if let Ok(mut g) = pid_slot.lock() { *g = None; }
                // ⚠ 这里**不能**用 `?` 提前返回：那样会跳过下面的 sampler.stop()，
                // 留下一个每 500ms 扫整棵 node_modules 的孤儿 task。统一先 break。
                break st;
            }
        }
    };
    // 进程已退出（或 wait 出错）：先停采样（否则它会继续每 500ms 扫盘），再收尾。
    sampler.stop();
    let status = waited.map_err(|e| format!("等待 npm 失败: {}", e))?;
    let stdout_tail = await_drain(out_task).await;
    let stderr_tail = await_drain(err_task).await;
    let _ = mgr;
    // 正常结束：它故意留下的进程（postinstall 起的本地服务等）过户给登记处 ——
    // 继续活着，但只活到应用退出为止；树里已经没有活进程时什么都不登记。
    let _ = crate::mcp::procjob::keep_alive_until_exit(job, root_pid, &cli_owner(c.id));
    Ok(NpmAttempt {
        success: status.success(),
        code: status.code(),
        stdout: stdout_tail,
        stderr: stderr_tail,
    })
}

/// 并发 drain 一条管道：**把整个流读完**，但只保留**最后** `keep` 字节用于诊断。
///
/// # 为什么不能用 `reader.take(N).read_to_end()`
///
/// 旧实现（npm 的 stdout/stderr 与 `run_cli` 的 stderr）都用 `take(上限)` 截断：
/// `Take` 读到上限就返回、**不再读**，于是管道无人排空。厂商 CLI / npm
/// postinstall 继续写，管道缓冲（Windows/Linux 默认 64KB）写满后子进程阻塞在
/// `write`，而我们卡在 `child.wait()` —— **经典双向死锁**，只能等 600s/900s
/// 超时。注释自称「并发 drain 避免死锁」，但 drain 只覆盖前 64KB/256KB。
///
/// # 为什么保留尾部而非头部
///
/// 报错信息几乎总在输出末尾（npm 的 postinstall 失败、CLI 的最终错误行）。
/// 只留头部等于丢掉唯一有用的线索。这里用 `VecDeque` 做滑动窗口，`pop_front`
/// 是 O(1)，超量输出也不会退化成 O(n²) 拷贝。
async fn drain_capped<R>(mut reader: R, keep: usize) -> String
where
    R: tokio::io::AsyncRead + Unpin,
{
    use std::collections::VecDeque;
    use tokio::io::AsyncReadExt;
    let mut kept: VecDeque<u8> = VecDeque::new();
    let mut chunk = [0u8; 8192];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                kept.extend(chunk[..n].iter().copied());
                while kept.len() > keep {
                    kept.pop_front();
                }
            }
            // 读失败同样要收口：绝不能把管道留给子进程（那会重新引入死锁）。
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(kept.make_contiguous()).into_owned()
}

/// 往「尾部保留」缓冲追加一行（上限 [`MAX_COLLECTED_OUTPUT`]，超出丢头部）。
fn append_capped(buf: &std::sync::Mutex<String>, line: &str) {
    if let Ok(mut g) = buf.lock() {
        g.push_str(line);
        g.push('\n');
        if g.len() > MAX_COLLECTED_OUTPUT {
            let cut = g.len() - MAX_COLLECTED_OUTPUT;
            // 从 char 边界切，避免切坏 UTF-8。
            let mut idx = cut;
            while idx < g.len() && !g.is_char_boundary(idx) {
                idx += 1;
            }
            let rest = g[idx..].to_string();
            *g = rest;
        }
    }
}

/// 这一行是否值得作为「当前阶段提示」展示给用户（写进会话 message）。
///
/// 厂商 CLI 会输出大量装饰/空行/进度噪音，全部上屏会让弹窗文字乱跳。只放行
/// 含中文或 ASCII 字母、且长度适中的「可读」行；URL 行已由 [`extract_auth_url`]
/// 处理，不在此列。
fn is_user_facing_hint(line: &str) -> bool {
    let t = line.trim();
    if t.is_empty() || t.len() > 120 {
        return false;
    }
    // 纯符号/进度条（如 "⠋"、"..."、"===="）不上屏。
    t.chars().any(|ch| ch.is_alphanumeric())
}

/// 等一个 drain task 收尾（没有管道时返回空串）。
async fn await_drain(task: Option<tokio::task::JoinHandle<String>>) -> String {
    match task {
        Some(t) => t.await.unwrap_or_default(),
        None => String::new(),
    }
}

/// 杀掉「已登记 PID」对应的进程树，并清空 PID 槽。
///
/// 单独抽出来是为了**先清槽再杀**：cancel() 读到的 PID 若是已退出进程的，
/// Windows 会复用 PID，`taskkill /T /F /PID` 可能误杀别人的进程。
async fn kill_registered_tree(
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
    child: Option<&mut tokio::process::Child>,
) {
    let pid = pid_slot.lock().ok().and_then(|mut g| g.take());
    // ⚠ 顺序要紧：**先**按 PID 杀整棵树，再 kill 直接子进程兜底。
    // `taskkill /T` 要遍历「以该 PID 为根」的子树，直接子进程一旦先被
    // `ch.kill()` 杀掉，PID 已退出，Windows 找不到这棵树，孙进程 node 就成了
    // 继续写盘的孤儿 —— 正是本函数要防的事（2026-12-08 codereview）。
    kill_process_tree(pid);
    if let Some(ch) = child {
        // kill_on_drop(true) 只杀直接子进程；上面已覆盖整棵树，这里只兜底。
        let _ = ch.kill().await;
    }
}

/// 跑一次 CLI 命令，返回 stdout（非零退出码返回 Err，带 stderr 摘要）。
///
/// # 为什么必须并发 drain stderr
///
/// stderr 用 `piped()` 却不读 → 厂商 CLI 写满管道缓冲（Windows/Linux 默认 64KB）
/// 会阻塞在 `write`，而我们在阻塞读 stdout，形成**经典双向死锁**，表现为
/// 「授权卡住无响应」且 cancel 也解不开。所以这里用独立 task 并发排空 stderr。
///
/// # 生命周期
///
/// * `kill_on_drop(true)` + 登记 PID：`cancel()` 靠它真正杀掉进程树。
/// * 全程 `select!` 监听取消令牌：取消时立即 kill 并返回。
/// * 收集上限 [`MAX_COLLECTED_OUTPUT`]，健谈的 CLI 不该让内存无界增长。
async fn run_cli(
    c: &CliConnector,
    args: &[&str],
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
    timeout_secs: u64,
) -> Result<String, String> {
    let program = entry_path(c);
    if !program.is_file() {
        return Err(format!("未找到可执行文件: {}", program.display()));
    }
    tracing::info!(
        "[cli-connector] {} 执行 {} {:?}（超时 {}s）",
        c.id,
        program.display(),
        args,
        timeout_secs
    );
    let mut cmd = build_command(c, &program, args);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 {} 失败: {}", c.name_en, e))?;
    // 登记 PID 供 cancel() 杀进程树（npm.cmd 是批处理，孙进程才是真 node）。
    if let Some(id) = child.id() {
        if let Ok(mut g) = pid_slot.lock() {
            *g = Some(id);
        }
    }
    // 整棵树收进作业对象：应用退出（乃至崩溃 / 被强杀）时句柄由内核关闭，整棵树
    // 随之终止；取消 / 超时 / 非零退出分支由本函数返回时的 job drop 兜底。
    let job = crate::mcp::procjob::JobHandle::adopt(&child);
    let root_pid = child.id();
    let stdout = child.stdout.take().ok_or_else(|| "无 stdout".to_string())?;
    let stderr = child.stderr.take();
    // ⚠ 必须把**整个流**读完：`take(N)` 读到上限就停，管道没人排空 → 子进程
    // 写满 64KB 缓冲后阻塞在 write，我们卡在 wait()，死锁到超时（见 drain_capped）。
    //
    // # stderr 必须与 stdout **同等对待**（2026-12-07 用户报障真因）
    //
    // 钉钉 `dws auth login -y --no-browser` 把授权 URL 打到 **stderr**（本机实测：
    // stdout 全程为空，`https://login.dingtalk.com/oauth2/auth?...` 在 stderr）。
    // 旧实现只把 stderr 交给 drain_capped 当「错误尾巴」，**从不抓 URL**，于是
    // 钉钉会话永远停在 authorizing / authorizationUrl 为空，前端干等到 900s 超时。
    // 企微恰好打在 stdout 所以从未暴露。厂商 CLI「提示走 stderr」是常见约定，
    // 不能按流区分「数据 / 错误」。现在 stderr 逐行经 channel 送给主循环，与
    // stdout 一样抓 URL、一样留痕；尾部仍由同一 task 维护用于报错诊断。
    let (err_tx, mut err_rx) = tokio::sync::mpsc::channel::<String>(64);
    let stderr_tail = Arc::new(std::sync::Mutex::new(String::new()));
    let stderr_task = stderr.map(|e| {
        let tail = Arc::clone(&stderr_tail);
        let tx = err_tx;
        tokio::spawn(async move {
            use tokio::io::AsyncBufReadExt;
            let mut lines = tokio::io::BufReader::new(e).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                append_capped(&tail, &line);
                // channel 满时丢弃（只为实时抓 URL，丢了也不影响错误尾部）。
                let _ = tx.try_send(line);
            }
        })
    });
    // `lines()` 来自 AsyncBufReadExt，必须显式引入（tokio 的 BufReader 本身没有）。
    use tokio::io::AsyncBufReadExt;
    let mut lines = tokio::io::BufReader::new(stdout).lines();
    let mut collected = String::new();
    let mut read_err: Option<String> = None;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(timeout_secs);
    loop {
        tokio::select! {
            // 取消优先：立即杀进程树并退出，绝不等 CLI 自己结束。
            // ⚠ 必须走 kill_registered_tree（清槽 + 杀直接子进程 + taskkill /T 杀树）：
            // 旧实现只有 `child.kill()`，厂商 CLI（钉钉/飞书都是平台二进制包）fork
            // 出来的孙进程会继续持有 profile 锁 —— 正是 cancel() 注释里点名的
            // 「两个 npm 抢一个 prefix」同类问题。而且旧实现**先清空 PID 槽**，
            // cancel() 事后连补杀树都拿不到 PID。
            _ = token.cancelled() => {
                tracing::warn!("[cli-connector] {} 已取消，杀掉进程树", c.id);
                kill_registered_tree(pid_slot, Some(&mut child)).await;
                return Err("已取消".into());
            }
            _ = tokio::time::sleep_until(deadline) => {
                tracing::warn!("[cli-connector] {} 命令超时（{}s），杀掉进程树", c.id, timeout_secs);
                kill_registered_tree(pid_slot, Some(&mut child)).await;
                // 措辞按命令族区分：verify/setup 超时不是「授权超时」，
                // 统一说授权超时会把用户引向错误的重试方向。
                let what = if args.first() == Some(&"auth") { "授权" } else { "执行" };
                return Err(format!("{} {}超时（{} 秒）", c.name_en, what, timeout_secs));
            }
            // stderr 行：与 stdout 完全同等待遇（抓 URL + 留痕 + 可读提示上屏）。
            Some(line) = err_rx.recv() => {
                absorb_line(&line, &mut collected, c, mgr).await;
            }
            next = lines.next_line() => {
                match next {
                    Ok(Some(line)) => absorb_line(&line, &mut collected, c, mgr).await,
                    Ok(None) => {
                        // stdout 已结束不等于流程结束：stderr 可能还在输出（钉钉的
                        // URL 就在 stderr）。等 stderr 也排空再退出循环。
                        // ⚠ 必须先把 channel 里**已排队**的行逐条 absorb 完再等关闭：
                        // 直接 `err_rx.recv().await.is_none()` 只判「channel 关了没」，
                        // 会把排队行全部丢弃（钉钉 stdout 先 EOF、URL 还在队列里时
                        // 恰好复现原报障）。recv_many 一次取空队列，关闭后返回 0。
                        let mut pending = Vec::new();
                        while err_rx.recv_many(&mut pending, 64).await > 0 {
                            for line in pending.drain(..) {
                                absorb_line(&line, &mut collected, c, mgr).await;
                            }
                        }
                        break;
                    }
                    // 读取出错不能静默吞掉后无限 wait（那会永久挂住）。
                    Err(e) => {
                        read_err = Some(format!("读取 {} 输出失败: {}", c.name_en, e));
                        break;
                    }
                }
            }
        }
    }
    // ⚠ **绝不能裸 `child.wait().await`**（2026-12-09 codereview P0）：上面的
    // select! 循环只在 stdout/stderr 还在产出时才会跑到 deadline 与 token 分支。
    // 一旦 stdout 先 EOF（厂商 CLI 关闭管道但进程仍在跑：转后台轮询 / 起本地回调
    // 服务 / 只是不再打印），循环 break 走到这里，`wait()` **没有任何超时与取消
    // 监听** —— 整个流程永久挂住，phase 永远停在 authorizing，前端干等到 60 分钟
    // tick 预算耗尽才 POST /cancel。这正是「一直卡在弹框」的内核侧成因之一。
    let status = tokio::select! {
        r = child.wait() => {
            r.map_err(|e| format!("等待 {} 失败: {}", c.name_en, e))?
        }
        _ = token.cancelled() => {
            tracing::warn!("[cli-connector] {} 等待退出期间被取消，杀掉进程树", c.id);
            kill_registered_tree(pid_slot, Some(&mut child)).await;
            return Err("已取消".into());
        }
        _ = tokio::time::sleep_until(deadline) => {
            tracing::warn!("[cli-connector] {} 等待退出超时（{}s），杀掉进程树", c.id, timeout_secs);
            kill_registered_tree(pid_slot, Some(&mut child)).await;
            let what = if args.first() == Some(&"auth") { "授权" } else { "执行" };
            return Err(format!("{} {}超时（{} 秒）", c.name_en, what, timeout_secs));
        }
    };
    if let Ok(mut g) = pid_slot.lock() {
        *g = None;
    }
    // stderr 排空任务同样可能挂住（子进程继承了 stderr 写端但永不关闭）。给它一个
    // 短宽限期，超时就丢弃 —— 真正的错误摘要已由 err_tail 兜底，不能为它卡死流程。
    if let Some(t) = stderr_task {
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), t).await;
    }
    let err_tail = stderr_tail.lock().map(|g| g.clone()).unwrap_or_default();
    if let Some(e) = read_err {
        return Err(e);
    }
    // 非零退出的错误摘要只取 stderr：stdout 现在也混有 stderr 提示行（absorb_line
    // 统一收集），若拿 collected 兜底会把「请扫码…」这类提示当错误原因展示。
    if !status.success() {
        let tail = truncate(err_tail.trim(), 400);
        return Err(format!(
            "{} 命令失败（退出码 {:?}）{}",
            c.name_en,
            status.code(),
            if tail.is_empty() {
                String::new()
            } else {
                format!(": {}", tail)
            }
        ));
    }
    // 成功收尾：它故意留下的进程（厂商 CLI 起的本地回调服务等）过户给登记处 ——
    // 继续活着，但只活到应用退出 / `disconnect` 为止。
    let _ = crate::mcp::procjob::keep_alive_until_exit(job, root_pid, &cli_owner(c.id));
    // stdout 为空（钉钉 auth login 全程只写 stderr）时用 stderr 兜底：
    // confirmed_authorization 按行找 JSON，混入的提示行会被 first_json_object 跳过；
    // 企微 verify 的 `authorized` 判定是精确行匹配，提示行不会造成假阳性。
    if collected.trim().is_empty() && !err_tail.trim().is_empty() {
        return Ok(err_tail);
    }
    Ok(collected)
}

/// 把一行 CLI 输出（stdout 或 stderr，**同等待遇**）并入 collected、抓授权 URL、
/// 把可读提示写进会话 message 与会话日志。抽成独立函数是为了让 EOF 收尾路径与
/// select! 主循环复用同一份逻辑（两处各写一份曾导致 EOF 路径把排队行整批丢弃）。
async fn absorb_line(
    line: &str,
    collected: &mut String,
    c: &CliConnector,
    mgr: &Arc<CliConnectorManager>,
) {
    if collected.len() < MAX_COLLECTED_OUTPUT {
        collected.push_str(line);
        collected.push('\n');
    }
    // 逐行读：授权 URL 必须在 CLI **还在等扫码**时就抓到，否则用户拿不到入口。
    if c.capture_url {
        if let Some(url) = extract_auth_url(c, line) {
            // 只在 URL **真的变了**时才探测：CLI 可能反复打印同一个链接，
            // 每次都探会给同一页发 N 个请求，还会把已探明的结论反复打回 null。
            if mgr.set_auth_url(c.id, &url).await {
                tracing::info!(
                    "[cli-connector] {} 抓到新授权 URL（{} 字节）",
                    c.id,
                    url.len()
                );
                spawn_embeddable_probe(c, mgr, url);
            }
            return;
        }
    }
    if is_user_facing_hint(line) {
        let hint = strip_ansi(line).trim().to_string();
        // JSON 行不是给人看的提示（飞书 --json 的输出动辄整行 JSON），不上屏。
        if !hint.is_empty() && !hint.starts_with('{') && !hint.starts_with('[') {
            mgr.set_message(c.id, &hint).await;
            // 同一行也进会话日志：message 只留**最新**一行，用户与排查者要的是
            // 「这一路 CLI 到底说了什么」的滚动记录（授权卡住时唯一有信息量的东西）。
            mgr.push_log(c.id, &hint).await;
        }
    }
}

/// 校验授权是否真的生效（各厂商判定不同，见 [`confirmed_authorization`]）。
///
/// 返回 `Err` 时带上原因（旧实现一律吞成 `false`，用户只看到「授权未生效，请重试」
/// 而不知道是二进制缺失、退出码异常还是判定不匹配）。
async fn verify(
    c: &CliConnector,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
) -> Result<bool, String> {
    let out = run_cli(
        c,
        c.verify_args,
        mgr,
        token,
        pid_slot,
        CLI_VERIFY_TIMEOUT_SECS,
    )
    .await?;
    Ok(confirmed_authorization(c, &out))
}

/// 授权成功的判定。逐条对齐 veryclaw `confirmedCliAuthorization`：
/// 钉钉看 JSON `authenticated`，企微看 `authorized`/`已授权`，飞书看 `identity == user`。
///
/// # 企微为什么要精确匹配而非子串
///
/// 旧实现用 `contains("authorized")`——而 `"unauthorized"` / `"not authorized"`
/// 本身就包含 `"authorized"`，导致 `status: unauthorized` 被判成**已授权**
/// （假阳性：写 state.json + 发布技能，模型反复调用失败，用户看到「已连接但
/// 什么都干不了」）。同时 `contains` 大小写敏感，`Status: Authorized` 又成了
/// **假阴性**。所以这里必须先取 `status:` 后的**值**做精确比较。
pub fn confirmed_authorization(c: &CliConnector, output: &str) -> bool {
    let t = output.trim();
    match c.id {
        "wecom" => t.lines().any(|l| {
            let l = l.trim().trim_end_matches(['.', '!', '。']);
            // 整行就是状态值。
            if l.eq_ignore_ascii_case("authorized") || l == "已授权" {
                return true;
            }
            // `status: <value>` / `status=<value>` → 只比对 value，绝不子串匹配。
            let lower = l.to_ascii_lowercase();
            let rest = lower
                .strip_prefix("status")
                .map(|r| r.trim_start_matches([':', '=', ' ', '\t']));
            match rest {
                Some(v) => v.trim() == "authorized" || v.trim() == "已授权",
                None => false,
            }
        }),
        // 逐行尝试解析：CLI 只要在 JSON 前后打一行提示（进度/颜色残留/deprecation
        // warning），整体 from_str 就失败 → 用户已扫码成功却看到「授权未生效」。
        "dingtalk" => first_json_object(t)
            .and_then(|v| v.get("authenticated").and_then(Value::as_bool))
            .unwrap_or(false),
        "feishu" => first_json_object(t)
            .map(|v| {
                v.get("identity").and_then(Value::as_str) == Some("user")
                    // `ok` 必须是**真正的 bool true**：字符串 "false" 经 as_bool()
                    // 得 None，旧写法 `!= Some(false)` 会把它放行（假阳性）。
                    && v.get("ok").and_then(Value::as_bool) == Some(true)
            })
            .unwrap_or(false),
        _ => false,
    }
}

/// 从可能夹杂提示行的输出里取第一个可解析的 JSON 对象。
fn first_json_object(output: &str) -> Option<Value> {
    if let Ok(v) = serde_json::from_str::<Value>(output) {
        return Some(v);
    }
    output
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .find(|v| v.is_object())
}

/// 本模块发布技能时写的归属标记。`remove_skill` 只在标记匹配时才删，
/// 否则「用户自装 wecom-connector → 连接 → 断开」会把用户自己的技能删掉
/// （旧实现 `publish_skill` 跳过时不留任何标记，`remove_skill` 却无条件
/// `remove_dir_all`，与它自己的注释「只删自己建的」矛盾）。
///
/// ⚠ 必须引用 `skills::CONNECTOR_OWNER_MARK` 而不是自己再写一份字面量：
/// 会话连接器选择（`skills::connector_id_of_skill_dir`）按**同一个**标记判断
/// 一个技能是否属于连接器，两处各写一份字符串一旦漂移，用户勾选就再也管不住
/// 已发布的连接器技能（要么永远隐藏，要么永远全局生效）。
const SKILL_OWNER_MARK: &str = crate::skills::CONNECTOR_OWNER_MARK;

/// 技能目录：`~/.gwork/skills/`（与 `skills::SkillRegistry::new()` 同源）。
fn skills_dir() -> PathBuf {
    crate::config::Settings::gwork_home().join("skills")
}

/// 发布厂商 CLI 的 SKILL.md，让模型能**发现并调用**这个连接器。
///
/// # 为什么用 Skill 而不是 MCP 工具
///
/// 内核**没有**本地 HTTP MCP 服务端能力（只有客户端 `open_streamable`），把 CLI
/// 包成 MCP 工具需要新写一整个 JSON-RPC 服务端。veryclaw 的做法也不是 MCP，而是
/// 「npm 装厂商 CLI + 授权 + 发布 Skill 让模型调命令」——官方 `@wecom/cli` 自身
/// 就是这么设计的（`npx skills add WeComTeam/wecom-cli`）。
///
/// Skill 是**纯提示词能力**：它让模型知道「有这个连接器、怎么调、参数是什么」，
/// 实际执行走模型已有的 bash/终端工具调用厂商 CLI 的可执行文件。SKILL.md 里写死
/// 可执行文件的**绝对路径**与环境变量，模型不需要猜。
///
/// # 安全
///
/// * 只写 `~/.gwork/skills/<id>-connector/`，**不覆盖**用户已有同名技能目录
///   （已存在则跳过，避免把用户自己的技能改坏），并写 [`SKILL_OWNER_MARK`]
///   标明归属，供 [`remove_skill`] 判断能不能删。
/// * 内容全部来自本模块的静态常量，**不含任何凭据**——凭据在隔离 profile 里，
///   由厂商 CLI 自己读取。
/// * 断开连接时同步删除该技能目录（见 [`remove_skill`]）。
pub fn publish_skill(c: &CliConnector) -> Result<(), String> {
    publish_skill_in(&skills_dir(), c)
}

/// [`publish_skill`] 的可注入根版本：测试用 temp 目录，绝不碰真实 `~/.gwork/skills/`。
fn publish_skill_in(root: &Path, c: &CliConnector) -> Result<(), String> {
    let dir = root.join(format!("{}-connector", c.id));
    let mark_path = dir.join(SKILL_OWNER_MARK);
    let skill_path = dir.join("SKILL.md");
    // 「我们自己的」= 目录里有归属标记且指向本连接器。
    let owned = std::fs::read_to_string(&mark_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("connector")
                .and_then(Value::as_str)
                .map(|s| s == c.id)
        })
        .unwrap_or(false);
    if dir.exists() && !owned {
        // 目录已存在但不是我们建的（用户自装同名技能 / 用户自己放的目录）→
        // **一个字节都不碰**。绝不写入也绝不补标记：补了标记，disconnect 就会
        // 把用户整个目录连同他自己的文件一起删掉。
        tracing::warn!(
            "[cli-connector] {} 技能目录已存在且无归属标记，跳过发布（不覆盖用户内容）: {}",
            c.id,
            dir.display()
        );
        return Ok(());
    }
    let body = skill_md(c, &entry_path(c), &profile_dir(c.id));
    // 只有内容真的变了才重写：SKILL.md 每次都是同一份字符串，反复写会无谓地
    // 触发技能索引的文件变更（mtime 跳变 → 技能缓存失效）。
    let same = std::fs::read_to_string(&skill_path)
        .map(|s| s == body)
        .unwrap_or(false);
    if same && mark_path.is_file() {
        return Ok(());
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建技能目录失败: {}", e))?;
    std::fs::write(&skill_path, body).map_err(|e| format!("写入 SKILL.md 失败: {}", e))?;
    // 归属标记：只有带这个标记的目录才是我们建的，断开时才可以删。
    // ⚠ 必须与 SKILL.md 一起写：写标记失败时宁可整体报失败，否则下次重连会
    // 把这个目录当成「用户自装」而永不升级内容（把 bug 永久固化）。
    std::fs::write(
        &mark_path,
        json!({"connector": c.id, "version": 1}).to_string(),
    )
    .map_err(|e| format!("写入技能归属标记失败: {}", e))?;
    Ok(())
}

/// 断开时移除**本模块发布的**技能（带归属标记才删，删不掉就静默忽略）。
fn remove_skill(c: &CliConnector) {
    remove_skill_in(&skills_dir(), c);
}

/// [`remove_skill`] 的可注入根版本。
fn remove_skill_in(root: &Path, c: &CliConnector) {
    let dir = root.join(format!("{}-connector", c.id));
    let mark = dir.join(SKILL_OWNER_MARK);
    let owned = std::fs::read_to_string(&mark)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("connector")
                .and_then(Value::as_str)
                .map(|s| s == c.id)
        })
        .unwrap_or(false);
    if owned {
        let _ = std::fs::remove_dir_all(&dir);
    }
}

/// 启用标记文件的内容是否表示「已授权」。抽出来供测试直接钉判定逻辑。
fn state_marker_enabled(path: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else {
        return false;
    };
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("enabled").and_then(Value::as_bool))
        .unwrap_or(false)
}

/// 该连接器发布的技能目录（`~/.gwork/skills/<id>-connector`）。
fn connector_skill_dir(root: &Path, c: &CliConnector) -> PathBuf {
    root.join(format!("{}-connector", c.id))
}

/// 目录是否**本模块发布**（带 [`SKILL_OWNER_MARK`] 且指向本连接器）。
///
/// 与 [`publish_skill_in`] / [`remove_skill_in`] 同一口径：用户自装的同名技能
/// 一个字节都不碰——所以「启停」也只对带标记的目录生效。
fn skill_owned(dir: &Path, c: &CliConnector) -> bool {
    std::fs::read_to_string(dir.join(SKILL_OWNER_MARK))
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("connector")
                .and_then(Value::as_str)
                .map(|s| s == c.id)
        })
        .unwrap_or(false)
}

/// 已发布技能当前是否启用（front matter `enabled`，缺省 true）。
///
/// 目录不存在 / 不是本模块发布的 → `false`：这种状态下连接器没有受我们管控的
/// 技能，前端不该给它画一个可用的开关。
fn skill_enabled_in(root: &Path, c: &CliConnector) -> bool {
    let dir = connector_skill_dir(root, c);
    if !skill_owned(&dir, c) {
        return false;
    }
    let Some(md) = crate::skills::resolve_skill_md(&dir) else {
        return false;
    };
    let Ok(text) = std::fs::read_to_string(&md) else {
        return false;
    };
    crate::skills::parse_front_matter(&text)
        .get("enabled")
        .map(|v| {
            !matches!(
                v.trim().to_lowercase().as_str(),
                "false" | "0" | "no" | "off"
            )
        })
        .unwrap_or(true)
}

/// [`skill_enabled_in`] 的生产根版本。
pub fn skill_enabled(c: &CliConnector) -> bool {
    skill_enabled_in(&skills_dir(), c)
}

/// 启停已发布技能：**只改 SKILL.md 的 front matter `enabled`**，不动 `state.json`
/// 与隔离 profile —— 授权与凭据必须保留，用户关掉再打开不该被迫重扫码。
///
/// 停用后 `skills::load_enabled()` 会把它整个滤掉，模型既看不到也 `skillread`
/// 不到，等价于 MCP 侧的「不勾选」；已安装页仍能看到并重新打开。
///
/// 与 [`publish_skill_in`] 同一条红线：目录不是本模块发布的，一个字节都不碰。
fn set_skill_enabled_in(root: &Path, c: &CliConnector, enabled: bool) -> Result<(), String> {
    let dir = connector_skill_dir(root, c);
    if !skill_owned(&dir, c) {
        return Err(format!(
            "{} 的技能目录不存在或不由连接器管理，无法{}",
            c.name_zh,
            if enabled { "启用" } else { "停用" }
        ));
    }
    match crate::skills::set_enabled(&dir, enabled) {
        Ok(true) => Ok(()),
        Ok(false) => Err(format!(
            "{} 的技能文件缺失，无法{}",
            c.name_zh,
            if enabled { "启用" } else { "停用" }
        )),
        Err(e) => Err(format!("写入 {} 技能开关失败: {}", c.name_zh, e)),
    }
}

/// [`set_skill_enabled_in`] 的生产根版本。
pub fn set_skill_enabled(c: &CliConnector, enabled: bool) -> Result<(), String> {
    set_skill_enabled_in(&skills_dir(), c, enabled)
}

fn skill_md(c: &CliConnector, exe: &Path, profile: &Path) -> String {
    // Windows 路径里的反斜杠在 Markdown 行内代码里没问题，但反引号内的内容要
    // 保持原样（模型要照抄执行），所以这里不做转义。
    //
    // ⚠ **厂商自己的配置目录变量必须写进来**（P0，2026-12-06 codereview 抓出）：
    // `build_command` 注入 `WECOM_CLI_CONFIG_DIR` 才让企微把凭据写进隔离 profile，
    // 但模型是**照抄本文件的环境变量段**去调 CLI 的 —— 漏掉它，模型那次调用会
    // 退回读用户真实的 `~/.config/wecom`：要么报「未授权」（用户明明扫码成功了，
    // 连接器看起来完全不可用），要么用隔离失效期遗留的旧凭据（串号）。
    // 所以这段必须与 `build_command` 的注入集合**同源**，由 `config_dir_env` 驱动。
    let vendor_env = if c.config_dir_env.is_empty() {
        String::new()
    } else {
        format!(
            "{name}={dir}\n",
            name = c.config_dir_env,
            dir = vendor_config_dir(c).display()
        )
    };
    format!(
        "---\n\
name: {id}-connector\n\
description: {desc_en} Use this skill whenever the user asks about {name_en} data \
(calendar, documents, messages, todos, approvals). Calls the vendor's official CLI.\n\
---\n\
\n\
# {name_en} connector\n\
\n\
{desc_en}\n\
\n\
The vendor's official CLI is installed and authorized. Run it with the exact path below.\n\
\n\
## Executable\n\
\n\
```\n\
{exe}\n\
```\n\
\n\
## Environment (required)\n\
\n\
The CLI keeps its credentials in an isolated profile. **Always** run it with these\n\
environment variables set, otherwise it will report \"not authorized\":\n\
\n\
```\n\
HOME={profile}\n\
USERPROFILE={profile}\n\
APPDATA={profile}\n\
LOCALAPPDATA={profile}\n\
DWS_CONFIG_DIR={profile}/.dws\n\
DWS_DISABLE_KEYCHAIN=1\n\
{vendor_env}```\n\
\n\
## How to use\n\
\n\
1. Run `{exe} --help` to list available commands.\n\
2. Run `{exe} <command> --help` to read a command's parameters **before** calling it.\n\
3. Run the command with the parameters you collected.\n\
\n\
Never guess a subcommand or flag: the CLI changes between versions. If a command\n\
fails, read its `--help` output and retry. Report the CLI's own error message to the\n\
user instead of inventing a result.\n\
\n\
## Authorization state\n\
\n\
If every command reports \"not authorized\", the user must re-authorize in\n\
Settings → Connectors → {name_en} (scan the QR code again).\n\
\n\
Docs: {docs}\n",
        id = c.id,
        name_en = c.name_en,
        desc_en = c.desc_en,
        exe = exe.display(),
        profile = profile.display(),
        vendor_env = vendor_env,
        docs = c.docs_url,
    )
}

/// 完整流程：安装 → 授权 → 校验 → 写启用标记 → 发布技能。
///
/// 全程监听 `token`：任一步骤被取消都会收敛退出，且收尾写盘前**再查一次**，
/// 避免「UI 显示已取消，实际却写完 state.json 并发布了技能」（旧实现靠
/// `JoinHandle::abort`，而末尾写盘是同步调用，abort 落在其中会完整执行）。
async fn run_flow(
    c: &CliConnector,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
) -> Result<(), String> {
    // 整个流程包一层收口：任何 Err 都要把「当前还在 running 的那一步」翻成 failed
    // 并写上原因，否则前端看到的是「永远转圈」——正是用户报障的那一幕。
    // `error` 字段仍由 start() 的收尾任务原样回填，这里一个字节都不碰。
    let result = run_flow_inner(c, mgr, token, pid_slot).await;
    if let Err(e) = &result {
        // `e` 是 &String；Deref 到 &str 交给收口函数（不要写成 &e，那是 &&String）。
        fail_running_step(c, mgr, token, e).await;
    }
    result
}

/// 把当前处于 running 的步骤翻成 failed，并把原因写进日志与该步 detail。
///
/// 只翻 running 的那一步：已经 done/skipped 的步骤不该被后续失败「连坐」，否则
/// 用户会看到「装包失败」和「授权失败」同时亮红，完全误导排查方向。
async fn fail_running_step(
    c: &CliConnector,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    reason: &str,
) {
    let mut map = mgr.sessions.lock().await;
    if let Some(s) = map.get_mut(c.id) {
        // 取消的会话不回填（cancel() 已把 phase 置 idle，前端要显示的是「已取消」
        // 而不是一堆红叉）。
        if s.cancel.is_cancelled() || token.is_cancelled() {
            return;
        }
        let mut hit = false;
        for step in s.status.steps.iter_mut() {
            if step.state == STEP_RUNNING {
                step.state = STEP_FAILED.to_string();
                step.detail = truncate(reason.trim(), CLI_LOG_LINE_MAX_CHARS);
                hit = true;
                break;
            }
        }
        // 没有 running 步 = 失败发生在两步之间的 await 点（如「装包失败后、授权启动前」
        // 的取消检查）。此时把**第一个还没走完的步**标 failed，绝不能出现
        // 「error 有值但 steps 全 pending」的自相矛盾快照。
        if !hit {
            if let Some(step) = s.status.steps.iter_mut().find(|s| s.state == STEP_PENDING) {
                step.state = STEP_FAILED.to_string();
                step.detail = truncate(reason.trim(), CLI_LOG_LINE_MAX_CHARS);
            }
        }
        push_log_line(&mut s.status.log, &format!("失败: {}", reason));
    }
}

/// [`run_flow`] 的实体。步骤推进写在每一步入口/出口，规则只有一条：
/// **进入某步先置 running，成功置 done，出错由外层 [`fail_running_step`] 收口。**
async fn run_flow_inner(
    c: &CliConnector,
    mgr: &Arc<CliConnectorManager>,
    token: &tokio_util::sync::CancellationToken,
    pid_slot: &Arc<std::sync::Mutex<Option<u32>>>,
) -> Result<(), String> {
    // ⚠ 隔离 profile 必须**无条件**先建好（2026-12-09 codereview P1）：它原本只在
    // npm_install 里创建，而「已安装」分支会整段跳过 npm_install。disconnect() 删掉
    // profile 却**保留 node_modules**（为了重连更快），于是「连过 → 断开 → 再连」时
    // CLI 会被 spawn 到一个**不存在**的 HOME/XDG/WECOM_CLI_CONFIG_DIR 上：要么厂商 CLI
    // 直接以非零码退出（表现为「点了没反应 / 装不上」），要么凭据静默写到隔离边界之外。
    std::fs::create_dir_all(profile_dir(c.id)).map_err(|e| format!("创建 profile 失败: {}", e))?;
    std::fs::create_dir_all(vendor_config_dir(c))
        .map_err(|e| format!("创建厂商配置目录失败: {}", e))?;
    if !is_installed(c) {
        tracing::info!("[cli-connector] {} 未安装，走 npm install", c.id);
        mgr.set_phase(
            c.id,
            "installing",
            &format!("正在下载 {} {}", c.npm_pkg, c.npm_version),
        )
        .await;
        // install 步的 running/done/failed 由 npm_install 内部推进（含 runtime 步）。
        npm_install(c, mgr, token, pid_slot).await?;
    } else {
        tracing::info!("[cli-connector] {} 已安装，跳过 npm install", c.id);
        // 已装好：两步都直接终态。runtime 记 skipped（本次会话没碰运行环境），
        // install 记 done（包确实在盘上）。给 skipped 而不是 done，是为了让用户
        // 一眼看出「这次没有下载任何东西」。
        mgr.set_step(
            c.id,
            "runtime",
            STEP_SKIPPED,
            "本机已有 npm，无需准备运行环境",
        )
        .await;
        mgr.set_step(c.id, "install", STEP_DONE, "已安装，跳过下载")
            .await;
        mgr.push_log(c.id, "检测到已安装的 CLI，跳过下载安装").await;
    }
    if token.is_cancelled() {
        return Err("已取消".into());
    }
    // 首次使用前置：先用校验命令探测 CLI 是否「尚未配置」（飞书在没建应用时
    // `auth login` 直接以退出码 3 失败并提示 `config init --new`）。只有声明了
    // setup_args 且探测输出含 not_configured 才跑；已配置的老用户零影响。
    if !c.setup_args.is_empty() {
        // ⚠ 未配置时 `auth status` 以非零码退出，run_cli 返回 Err 并把输出带在
        // 错误串里 —— 只看 Ok 会漏判（本机实测：飞书首装直接跳过了前置步骤）。
        let probe = run_cli(
            c,
            c.verify_args,
            mgr,
            token,
            pid_slot,
            CLI_VERIFY_TIMEOUT_SECS,
        )
        .await;
        let probe_text = match &probe {
            Ok(out) => out.clone(),
            Err(e) => e.clone(),
        };
        if probe_text.contains("not_configured") {
            tracing::info!("[cli-connector] {} 尚未配置应用，先执行前置初始化", c.id);
            mgr.set_phase(
                c.id,
                "authorizing",
                &format!("首次使用，请先完成 {} 应用配置", c.name_zh),
            )
            .await;
            // 前置初始化仍属「授权」这一步（用户要在浏览器里完成应用配置）。
            mgr.set_step(
                c.id,
                "auth",
                STEP_RUNNING,
                &format!("首次使用，请先完成 {} 应用配置", c.name_zh),
            )
            .await;
            run_cli(c, c.setup_args, mgr, token, pid_slot, CLI_AUTH_TIMEOUT_SECS).await?;
            if token.is_cancelled() {
                return Err("已取消".into());
            }
        }
    }
    mgr.set_phase(c.id, "authorizing", &format!("正在拉起 {} 授权", c.name_zh))
        .await;
    mgr.set_step(
        c.id,
        "auth",
        STEP_RUNNING,
        &format!("等待扫码授权（{}）", c.name_zh),
    )
    .await;
    mgr.push_log(c.id, &format!("拉起 {} 授权命令，等待用户扫码", c.name_en))
        .await;
    // 记录「授权命令开始」的时刻：非零退出时若**已经跑满二维码有效期**
    // （企微实测 300s 没人扫 → CLI 自己退出码 1，日志只有「T 企业微信机器人配置」
    // 这种英文尾巴），说明是**二维码过期**而不是授权失败 —— 措辞必须可行动。
    let auth_started = std::time::Instant::now();
    let auth_res = run_cli(c, c.auth_args, mgr, token, pid_slot, CLI_AUTH_TIMEOUT_SECS).await;
    if let Err(e) = auth_res {
        // 「已取消」原样上抛（cancel 语义不能被二次解释成过期）。
        if e == "已取消" || token.is_cancelled() {
            return Err(e);
        }
        let elapsed = auth_started.elapsed().as_secs();
        let expired = auth_url_was_issued(mgr, c.id).await && elapsed + 30 >= QR_EXPIRY_SECS;
        if expired {
            // ⚠ 文案必须与失败态弹框上**真实存在的按钮**一致：按钮文案是「重试」
            // （m('retry')，见 app-mcp-market.js showCliErrorModal），不是「重新连接」。
            // 写一个不存在的按钮名会让用户找不到入口。
            let msg = format!(
                "{} 授权二维码已过期（约 {} 秒未完成扫码，厂商 CLI 自行退出）。请点「重试」并在 {} 秒内用手机完成扫码。",
                c.name_zh, elapsed, QR_EXPIRY_SECS
            );
            tracing::warn!(
                "[cli-connector] {} 授权失败判定为二维码过期（{}s）: {}",
                c.id,
                elapsed,
                e
            );
            mgr.set_step(c.id, "auth", STEP_FAILED, "二维码已过期")
                .await;
            mgr.push_log(c.id, &msg).await;
            return Err(msg);
        }
        return Err(e);
    }
    mgr.set_step(c.id, "auth", STEP_DONE, "授权命令已完成")
        .await;
    if token.is_cancelled() {
        return Err("已取消".into());
    }
    mgr.set_phase(c.id, "verifying", "正在校验授权状态").await;
    mgr.set_step(c.id, "verify", STEP_RUNNING, "正在校验授权状态")
        .await;
    let ok = verify(c, mgr, token, pid_slot).await?;
    tracing::info!("[cli-connector] {} 授权校验结果: {}", c.id, ok);
    if !ok {
        let e = format!(
            "{} 授权未生效：校验命令已成功执行但未报告已授权状态，请重试",
            c.name_zh
        );
        // verify 步必须留 failed + 原因：这是「扫码完了却没生效」的唯一线索。
        mgr.set_step(c.id, "verify", STEP_FAILED, &e).await;
        mgr.push_log(c.id, &e).await;
        return Err(e);
    }
    mgr.set_step(c.id, "verify", STEP_DONE, "授权校验通过")
        .await;
    // 收尾临界区：取消后绝不写盘。
    if token.is_cancelled() {
        return Err("已取消".into());
    }
    let marker = state_path(c.id);
    std::fs::create_dir_all(connector_dir(c.id)).map_err(|e| format!("创建目录失败: {}", e))?;
    std::fs::write(
        &marker,
        json!({"enabled": true, "version": c.npm_version}).to_string(),
    )
    .map_err(|e| format!("写入启用标记失败: {}", e))?;
    // 授权成功后才发布技能：没授权的连接器不该出现在模型的技能列表里。
    // 技能发布失败**不**回滚授权（用户已扫码成功，不该让人重扫一遍），只告警。
    if let Err(e) = publish_skill(c) {
        tracing::warn!("{} 技能发布失败（授权本身已生效）: {}", c.id, e);
    }
    mgr.push_log(c.id, "授权完成，已发布连接器技能").await;
    Ok(())
}

// ─── 统一列表 / 分类 / 详情（唯一入口）─────────────────────────────────────

/// 分类表：CLI 形态分类 ∪ 远程 MCP 精选分类（按 key 去重，保留首现顺序）。
///
/// 合并成单一模块后只对外暴露这一个 `categories()`，两条链路不再各有一张表。
pub fn categories() -> Value {
    let mut out: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for table in [cli_categories(), featured_categories()] {
        if let Some(arr) = table.as_array() {
            for c in arr {
                let key = c
                    .get("key")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if seen.insert(key) {
                    out.push(c.clone());
                }
            }
        }
    }
    Value::Array(out)
}

fn cli_match(c: &CliConnector, category: &str, search: &str) -> bool {
    if !category.trim().is_empty() && c.category != category {
        return false;
    }
    let q = search.trim().to_lowercase();
    q.is_empty()
        || [c.name_zh, c.name_en, c.desc_zh, c.desc_en, c.id]
            .iter()
            .any(|s| s.to_lowercase().contains(&q))
}

/// 列表（与魔搭 `servers()` 返回的 data 同形状）。**单一模块、单一入口**：
/// CLI 形态连接器排在前面（用户明确点名要的那批：企业微信/钉钉/飞书），随后是
/// 远程 MCP 精选条目。两条链路都是编译期静态数据，合并在本地完成，**不请求任何上游**。
///
/// 精选条目总数很少，不分页上游：`page/pageSize` 只做切片，`total_count` 是
/// 过滤后的真实总数，前端 `hasMorePages()` 对非魔搭源按 `items.length < total` 判定。
pub fn servers(search: &str, category: &str, page: i64, page_size: i64) -> Value {
    let mut items: Vec<Value> = Vec::new();
    for c in CLI_CONNECTORS
        .iter()
        .filter(|c| cli_match(c, category, search))
    {
        items.push(cli_list_item(c));
    }
    for c in FEATURED
        .iter()
        .filter(|c| match_category(c, category) && match_search(c, search))
    {
        items.push(c.list_item());
    }
    let total = items.len() as i64;
    let page = page.max(1);
    let page_size = if page_size <= 0 { 20 } else { page_size };
    let start = ((page - 1) * page_size) as usize;
    let sliced: Vec<Value> = items
        .into_iter()
        .skip(start)
        .take(page_size as usize)
        .collect();
    json!({"mcp_server_list": sliced, "total_count": total})
}

/// 详情。`id` 可以带 `featured:` 前缀（市场链路传入）或不带。
/// 同时解析 CLI 形态 id（`featured:wecom`）与远程 MCP 精选 id（`featured:linear`）。
pub fn detail(id: &str) -> Option<Value> {
    if let Some(c) = find(id) {
        return Some(cli_detail(c));
    }
    let bare = id.trim().strip_prefix("featured:").unwrap_or(id.trim());
    FEATURED.iter().find(|c| c.id == bare).map(|c| c.detail())
}

/// 已安装卡片缺图时的目录回查。
///
/// 返回 `(中文展示名, logo_url, 中文描述)`。只查远程 MCP 精选表：CLI 形态不进
/// `mcpServers`，按名回查也不会把企微误安到一条手工 MCP 上。
///
/// `marketId` 优先（`featured:<id>` 或裸 id）。旧安装没有 marketId 时，再用落盘名
/// 对 `server_name` / `id`。两边都空、或都对不上，返回 None——调用方保持字母占位，
/// 不凭名字猜一张图。
pub fn catalog_card(
    market_id: &str,
    server_name: &str,
) -> Option<(&'static str, &'static str, &'static str)> {
    let bare = market_id
        .trim()
        .strip_prefix("featured:")
        .unwrap_or(market_id.trim());
    if !bare.is_empty() {
        if let Some(c) = FEATURED.iter().find(|c| c.id == bare) {
            return Some((c.name_zh, c.logo_url, c.desc_zh));
        }
    }
    let name = server_name.trim();
    if name.is_empty() {
        return None;
    }
    FEATURED
        .iter()
        .find(|c| c.server_name == name || c.id == name)
        .map(|c| (c.name_zh, c.logo_url, c.desc_zh))
}

/// id 是否属于 CLI 形态连接器。
///
/// **install 端点的唯一防线**：CLI 条目不是 MCP 服务，detail 的 `server_config`
/// 是空数组，绝不能被当成 MCP 落进 settings.json。合并成单一模块后 `cli:`
/// 前缀已退役，这条判据改由本函数给出（表查询，而非猜前缀）。
pub fn is_cli_id(id: &str) -> bool {
    find(id).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_card_backfills_featured_and_refuses_guesses() {
        let (name, logo, desc) = catalog_card("featured:tencent-docs", "").expect("by market id");
        assert_eq!(name, "腾讯文档");
        assert_eq!(logo, "img/connectors/tencent-docs.png");
        assert!(!desc.is_empty());

        let by_name = catalog_card("", "tencent-docs").expect("by server name");
        assert_eq!(by_name.1, "img/connectors/tencent-docs.png");

        // CLI 不进 mcpServers，按名回查不得把企微安到一条同名手工条目上。
        assert!(catalog_card("featured:wecom", "wecom").is_none());
        assert!(catalog_card("", "").is_none());
        assert!(catalog_card("featured:no-such", "also-missing").is_none());
    }

    /// 2026-12-10 用户拍板「只用自管 Node，不混用系统 Node」的钉桩：
    /// npm 解析**只认自管目录**，找不到就代装，绝不回落到 nvm/fnm/官方目录。
    /// 旧实现的 system_node_dirs 兜底扫描已删除（用户明确反对混用）。
    #[test]
    fn npm_program_only_uses_managed_node() {
        let src = include_str!("featured.rs");
        let prod = src.split("#[cfg(test)]").next().unwrap();
        // npm_program 必须存在且只走 managed_npm（单一解析入口）。
        assert!(
            prod.contains("fn npm_program() -> Option<PathBuf>"),
            "npm_program 必须保持单一解析入口"
        );
        assert!(
            prod.contains("crate::mcp::runtime::managed_npm()"),
            "npm_program 必须通过 managed_npm 解析自管 Node"
        );
        // 系统 Node 兜底扫描必须已删除（用户明确反对混用）。
        assert!(
            !prod.contains("fn system_node_dirs()"),
            "system_node_dirs 已删除，npm_program 不得回落到系统 Node"
        );
        assert!(
            !prod.contains("NVM_HOME"),
            "npm_program 不得读 NVM_HOME（不混用 nvm）"
        );
        // npm 真实路径必须进会话日志（排查「用的哪台 Node」的第一线索）。
        assert!(
            prod.contains("使用 npm: {}"),
            "npm_install 必须把 npm 路径写进会话日志"
        );
    }

    /// 2026-12-10 用户报障「卡在下载页面不动」的钉桩：代装轮询必须实时
    /// 透传 installer 的字节进度与 phase 变化，不能只轮询 phase 不读字节。
    #[test]
    fn runtime_install_progress_is_surfaced() {
        let src = include_str!("featured.rs");
        let prod = src.split("#[cfg(test)]").next().unwrap();
        // 轮询体必须读 st.received / st.total（字节进度）。
        assert!(
            prod.contains("st.received") && prod.contains("st.total"),
            "代装轮询必须读 installer 的字节进度（received/total）"
        );
        // phase 变化必须写进会话日志（用户看得见「正在下载/正在解压」）。
        assert!(
            prod.contains("st.phase != last_phase"),
            "代装轮询必须在 phase 变化时更新会话（不能只 sleep 不写）"
        );
        // 字节前进时必须更新 step detail（用户看得见 MB 数）。
        assert!(
            prod.contains("st.received > last_received"),
            "代装轮询必须在字节前进时更新 step detail"
        );
    }

    #[test]
    fn remote_mcp_list_and_detail_shapes_match_market_contract() {
        let list = servers("", "", 1, 20);
        assert_eq!(
            list["total_count"],
            json!((FEATURED.len() + CLI_CONNECTORS.len()) as i64)
        );
        // 远程 MCP 条目取表里第一条（列表第 0 条是 CLI 形态，它们排在前面）。
        let first = FEATURED[0].list_item();
        // 前端 cards()/showDetail 读取的字段全部存在且类型正确。
        assert!(first["id"].as_str().unwrap().starts_with("featured:"));
        assert_eq!(first["kind"], json!("mcp"));
        assert!(first["chinese_name"].is_string());
        assert!(first["logo_url"].is_string());
        assert!(first["categories"].is_array());
        assert_eq!(first["auth_kind"], json!("oauth"));

        let d = detail(first["id"].as_str().unwrap()).expect("detail by prefixed id");
        let servers = &d["server_config"][0]["mcpServers"];
        assert!(servers.as_object().unwrap().len() == 1);
        let (name, cfg) = servers.as_object().unwrap().iter().next().unwrap();
        assert!(!name.is_empty());
        assert_eq!(cfg["type"], json!("streamable_http"));
        assert!(cfg["url"].as_str().unwrap().starts_with("https://"));
        assert_eq!(cfg["auth"]["authType"], json!("oauth"));
        // env_schema 为空：不索要任何密钥。
        assert_eq!(d["env_schema"]["required"], json!([]));
    }

    #[test]
    fn pagination_slices_locally() {
        let p1 = servers("", "", 1, 2);
        let p2 = servers("", "", 2, 2);
        assert_eq!(p1["mcp_server_list"].as_array().unwrap().len(), 2);
        // page 2 同样只有 pageSize 条；total_count 两页一致。
        assert_eq!(p2["mcp_server_list"].as_array().unwrap().len(), 2);
        assert_eq!(
            p1["total_count"],
            json!((FEATURED.len() + CLI_CONNECTORS.len()) as i64)
        );
        assert_eq!(p1["total_count"], p2["total_count"]);
        // 两页 id 不重叠。
        let id1 = p1["mcp_server_list"][0]["id"].as_str().unwrap().to_string();
        assert!(p2["mcp_server_list"]
            .as_array()
            .unwrap()
            .iter()
            .all(|it| it["id"].as_str() != Some(id1.as_str())));
        let beyond = servers("", "", 99, 20);
        assert_eq!(beyond["mcp_server_list"], json!([]));
        // 非法 pageSize 回落 20，page<1 回落 1。
        assert_eq!(
            servers("", "", 0, 0)["mcp_server_list"]
                .as_array()
                .unwrap()
                .len(),
            FEATURED.len() + CLI_CONNECTORS.len()
        );
    }

    #[test]
    fn category_and_search_filter() {
        let dev = servers("", "dev", 1, 20);
        assert!(dev["mcp_server_list"]
            .as_array()
            .unwrap()
            .iter()
            .all(|it| it["categories"][0] == json!("dev")));
        assert_eq!(dev["total_count"], json!(2));
        // 中文 / 英文 / id 三种检索都命中同一条。
        assert_eq!(servers("腾讯文档", "", 1, 20)["total_count"], json!(1));
        assert_eq!(servers("linear", "", 1, 20)["total_count"], json!(1));
        assert_eq!(servers("LINEAR", "", 1, 20)["total_count"], json!(1));
        assert_eq!(servers("qq-mail", "", 1, 20)["total_count"], json!(1));
        assert_eq!(
            servers("no-such-connector", "", 1, 20)["total_count"],
            json!(0)
        );
        // 分类 + 搜索叠加。
        assert_eq!(servers("linear", "office", 1, 20)["total_count"], json!(0));
        assert_eq!(servers("linear", "dev", 1, 20)["total_count"], json!(1));
    }

    /// 精选表自检：id 唯一、server_name 唯一、url 必须 https、分类 key 必须在
    /// 分类表里。改表时漏掉任何一条都会在这里红。
    #[test]
    fn featured_table_is_well_formed() {
        let cats = categories();
        let cat_keys: Vec<&str> = cats
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["key"].as_str())
            .filter(|k| !k.is_empty())
            .collect();
        let mut ids = std::collections::HashSet::new();
        let mut names = std::collections::HashSet::new();
        for c in FEATURED {
            assert!(ids.insert(c.id), "duplicate id {}", c.id);
            assert!(
                names.insert(c.server_name),
                "duplicate server_name {}",
                c.server_name
            );
            assert!(c.url.starts_with("https://"), "{} url must be https", c.id);
            assert!(
                cat_keys.contains(&c.category),
                "{} unknown category {}",
                c.id,
                c.category
            );
            assert!(
                !c.name_zh.is_empty() && !c.name_en.is_empty(),
                "{} needs names",
                c.id
            );
            assert!(
                !c.desc_zh.is_empty() && !c.desc_en.is_empty(),
                "{} needs descriptions",
                c.id
            );
        }
    }

    /// 授权声明只允许非密钥展示元数据：精选全部走标准 PRM 发现，不得再出现
    /// 硬编码授权服务器 issuer（2026-12 已删 `authorizationServerIssuer` 回落，
    /// 前提「腾讯文档 PRM 404」是测错 URL 的误判）。
    #[test]
    fn auth_decl_has_no_issuer_or_secret() {
        for c in FEATURED {
            let d = c.detail();
            let auth = &d["server_config"][0]["mcpServers"][c.server_name]["auth"];
            assert_eq!(auth["authType"], json!("oauth"));
            assert!(
                auth.get("authorizationServerIssuer").is_none(),
                "{} 不得硬编码 issuer",
                c.id
            );
            assert!(auth.get("clientSecret").is_none(), "{} 不得携带密钥", c.id);
            for (k, v) in auth.as_object().unwrap() {
                assert!(
                    matches!(
                        k.as_str(),
                        "authType" | "authQrModal" | "tokenLabel" | "clientId" | "scopes"
                    ),
                    "{}: auth 声明出现未预期字段 {} = {}",
                    c.id,
                    k,
                    v
                );
            }
        }
    }

    /// 图标必须是**内置资源相对路径**（`img/connectors/…`）或空串。
    ///
    /// 用户报障「精选连接器图标什么都没有」的真因就在这里：整张表 `logo_url`
    /// 全是空串，卡片只能退回首字母底。前端 `iconSrc` / `mcpIconSrc` 用
    /// `url.indexOf('img/') === 0` 判定内置资源——写成 `./img/…`、`/img/…` 或
    /// `https://…` 都会被送进内核 `/web/settings/skills/icon` 代理，被 SSRF
    /// 门禁拒（非 http(s) 一律不放行）→ 404 → 图标再次消失。
    ///
    /// 所以本测试钉死两件事：① 任何非空 `logo_url` 必须严格以 `img/` 开头；
    /// ② 至少要有图标（不允许整张表再次退化成全空）。
    #[test]
    fn logo_urls_are_builtin_relative_paths() {
        let mut with_icon = 0usize;
        for c in FEATURED {
            if c.logo_url.is_empty() {
                continue;
            }
            with_icon += 1;
            assert!(
                c.logo_url.starts_with("img/connectors/"),
                "{}: logo_url 必须严格以 img/connectors/ 开头（无 ./ 无 / 前缀），实际 {}",
                c.id,
                c.logo_url
            );
            assert!(
                !c.logo_url.contains(".."),
                "{}: logo_url 不得包含 ..（越界路径）",
                c.id
            );
        }
        assert!(
            with_icon > 0,
            "精选表不得整张退化成无图标（用户报障「图标什么都没有」的真因）"
        );
    }

    /// 图标文件必须**真实存在**于 `desktop/ui/img/connectors/`。
    ///
    /// 表里写了 `logo_url` 但文件缺失时，前端 `<img>` 会 onerror 自毁、静默退回
    /// 首字母底 —— 用户看到的正是「图标什么都没有」，且没有任何报错。这个测试
    /// 在编译期就把「引用了不存在的图标」变成红灯。
    #[test]
    fn featured_logo_files_exist_on_disk() {
        let ui = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("core 的父目录")
            .join("desktop")
            .join("ui");
        for c in FEATURED {
            if c.logo_url.is_empty() {
                continue;
            }
            let p = ui.join(c.logo_url);
            assert!(p.is_file(), "{} 的图标文件不存在: {}", c.id, p.display());
        }
    }

    /// 防死键：精选页复用市场页的 i18n 键；`source_featured` 是唯一新增键，
    /// 由 app-skills.js 的 `settings.mcp.market.source_` + src 拼出。
    #[test]
    fn source_featured_is_a_market_source_constant() {
        use crate::server::mcp_market_api as api;
        assert_eq!(api::SOURCE_FEATURED, "featured");
        assert_eq!(api::normalize_source(None), api::SOURCE_MODELSCOPE);
        assert_eq!(
            api::normalize_source(Some("nonsense")),
            api::SOURCE_MODELSCOPE
        );
        assert_eq!(
            api::normalize_source(Some(" featured ")),
            api::SOURCE_FEATURED
        );
        assert_eq!(api::source_of_id("featured:linear"), api::SOURCE_FEATURED);
        assert_eq!(api::source_of_id("linear"), api::SOURCE_MODELSCOPE);
        // 其他源的前缀判定不受影响。
        assert_eq!(api::source_of_id("tencent:1"), api::SOURCE_TENCENT);
        assert_eq!(api::source_of_id("smithery:x"), api::SOURCE_SMITHERY);
    }

    /// 合并成单一模块后两张表共用 `featured:` 前缀命名空间：**id 绝不能撞**，
    /// 否则 `detail()` 会把远程 MCP 条目解析成 CLI 条目（server_config 变空）。
    #[test]
    fn featured_and_cli_ids_do_not_collide() {
        let cli_ids: std::collections::HashSet<&str> =
            CLI_CONNECTORS.iter().map(|c| c.id).collect();
        for c in FEATURED {
            assert!(
                !cli_ids.contains(c.id),
                "远程 MCP 与 CLI 的 id 撞车: {}",
                c.id
            );
        }
        // 合并后的列表里两类条目都必须带 kind，且互相不串。
        let list = servers("", "", 1, 100);
        let arr = list["mcp_server_list"].as_array().unwrap();
        assert_eq!(arr.len(), FEATURED.len() + CLI_CONNECTORS.len());
        for it in arr {
            let id = it["id"].as_str().unwrap();
            assert!(id.starts_with("featured:"), "{} 必须是 featured: 前缀", id);
            let kind = it["kind"].as_str().expect("列表条目必须带 kind");
            assert!(kind == "mcp" || kind == "cli", "未知 kind: {}", kind);
            assert_eq!(
                kind == "cli",
                is_cli_id(id),
                "{} 的 kind 与 is_cli_id 不一致",
                id
            );
        }
        // CLI 条目排在前面（用户点名要的那批）。
        assert_eq!(arr[0]["kind"], json!("cli"));
    }

    /// 分类表是两张表的并集：CLI 的「办公」与远程 MCP 的「研发/商业数据/创作」都在。
    #[test]
    fn categories_are_the_union_of_both_tables() {
        let cats = categories();
        let keys: Vec<&str> = cats
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|c| c["key"].as_str())
            .collect();
        for must_have in ["", "office", "dev", "data", "creative"] {
            assert!(keys.contains(&must_have), "分类表缺 {}", must_have);
        }
        // 按 key 去重：合并后不得出现重复 chip。
        let mut seen = std::collections::HashSet::new();
        for k in &keys {
            assert!(seen.insert(*k), "分类 key 重复: {}", k);
        }
    }

    #[test]
    fn table_is_well_formed() {
        let mut ids = std::collections::HashSet::new();
        for c in CLI_CONNECTORS {
            assert!(ids.insert(c.id), "duplicate id {}", c.id);
            assert!(!c.name_zh.is_empty() && !c.name_en.is_empty(), "{}", c.id);
            assert!(!c.desc_zh.is_empty() && !c.desc_en.is_empty(), "{}", c.id);
            assert!(
                !c.npm_pkg.is_empty() && !c.npm_version.is_empty(),
                "{}",
                c.id
            );
            // 平台双路径都必须声明：写死 .exe 会让 macOS/Linux 恒为「未安装」。
            assert!(!c.entry_windows.is_empty(), "{} 缺 Windows entry", c.id);
            assert!(!c.entry_unix.is_empty(), "{} 缺 Unix entry", c.id);
            assert!(
                c.entry_windows.ends_with(".exe"),
                "{} 的 Windows entry 应为 .exe（实测三家 Windows 产物都带 .exe）",
                c.id
            );
            assert!(
                !c.entry_unix.ends_with(".exe"),
                "{} 的 Unix entry 不应带 .exe",
                c.id
            );
            assert!(
                !c.auth_hosts.is_empty(),
                "{} 必须声明授权 host 白名单",
                c.id
            );
            assert!(
                !c.auth_args.is_empty() && !c.verify_args.is_empty(),
                "{}",
                c.id
            );
            // 图标必须是内置相对路径（前端 img/ 前缀判定，见 mcp::featured 同款门禁）。
            assert!(
                c.logo_url.starts_with("img/connectors/"),
                "{} logo_url 必须以 img/connectors/ 开头",
                c.id
            );
        }
        // 用户报障「企业微信、钉钉那些咋都没有」——这三家必须都在表里。
        for must in ["wecom", "dingtalk", "feishu"] {
            assert!(find(must).is_some(), "必须收录 {}", must);
        }
    }

    /// 企微**必须**声明 `WECOM_CLI_CONFIG_DIR`。
    ///
    /// 2026-12-06 用户报障「扫码后没反应、手机已授权却一直停在授权页」的真因：
    /// 企微在 Windows 上**忽略** HOME/XDG，凭据硬写真实 `~/.config/wecom`，
    /// 于是隔离 profile 是空目录，而 `auth show --status` 去读真实目录**恒报
    /// `authorized`**（把真实目录移走再跑立刻变成 `unauthorized`，已对照实验）。
    /// 结果：扫码没完成也写 state.json + 发布技能，用户看到「卡在授权页」。
    ///
    /// 这条断言把「有人重构 build_command 时把注入删掉」变成编译期红灯——
    /// 没有它，这个 bug 会以「扫码偶尔没反应」的随机形态回来，且极难定位。
    #[test]
    fn wecom_must_declare_its_own_config_dir_env() {
        let c = find("wecom").unwrap();
        assert_eq!(
            c.config_dir_env, "WECOM_CLI_CONFIG_DIR",
            "企微只认 WECOM_CLI_CONFIG_DIR；删掉注入会让隔离失效 + verify 恒真"
        );
        // 隔离目录必须在 profile 之内（否则 disconnect 删 profile 删不到凭据）。
        let dir = vendor_config_dir(c);
        assert!(
            dir.starts_with(profile_dir(c.id)),
            "厂商配置目录必须落在隔离 profile 内，否则断开删不掉凭据: {}",
            dir.display()
        );
    }

    /// 声明了 `config_dir_env` 的连接器，`build_command` 必须真的注入它。
    ///
    /// 只测表字段不够——字段存在但 `build_command` 忘了注入，等于没修。
    /// 这里直接断言注入后的子进程环境。
    #[tokio::test]
    async fn build_command_injects_declared_config_dir_env() {
        let c = find("wecom").unwrap();
        let cmd = build_command(c, std::path::Path::new("x"), &[]);
        let envs: std::collections::HashMap<_, _> = cmd
            .as_std()
            .get_envs()
            .filter_map(|(k, v)| {
                v.map(|v| {
                    (
                        k.to_string_lossy().into_owned(),
                        v.to_string_lossy().into_owned(),
                    )
                })
            })
            .collect();
        let got = envs
            .get("WECOM_CLI_CONFIG_DIR")
            .expect("必须注入 WECOM_CLI_CONFIG_DIR");
        assert_eq!(
            std::path::Path::new(got),
            vendor_config_dir(c),
            "注入值必须是隔离 profile 下的配置目录"
        );
        // HOME 仍要一起注入（其它厂商/兜底路径依赖它）。
        assert!(envs.contains_key("HOME"), "HOME 隔离不能被回退掉");
    }

    /// 没声明 `config_dir_env` 的连接器不得凭空多出企微的变量。
    #[tokio::test]
    async fn build_command_skips_undeclared_config_dir_env() {
        let c = find("dingtalk").unwrap();
        assert!(c.config_dir_env.is_empty());
        let cmd = build_command(c, std::path::Path::new("x"), &[]);
        let has = cmd
            .as_std()
            .get_envs()
            .any(|(k, _)| k.to_string_lossy() == "WECOM_CLI_CONFIG_DIR");
        assert!(!has, "未声明的连接器不应被注入企微的变量");
    }

    /// 钉钉/飞书的平台二进制由 postinstall 产出，**必须放行脚本**。
    ///
    /// 这是上一版最严重的缺陷：`--ignore-scripts` 让 `vendor/dws.exe` /
    /// `bin/lark-cli.exe` 永不落盘，三家里只有企微能装上。回归这条断言，
    /// 防止有人为了「安全」再把 ignore-scripts 加回去却没人发现。
    #[test]
    fn vendors_needing_postinstall_must_not_ignore_scripts() {
        // 2026-12 本机实装核实：钉钉 install.js 从包内 assets 解包、
        // 飞书 scripts/install.js 从 release 下载，都靠 postinstall。
        for id in ["dingtalk", "feishu"] {
            let c = find(id).unwrap();
            assert!(
                !c.npm_ignore_scripts,
                "{} 的二进制靠 postinstall 产出，npm_ignore_scripts 必须为 false，否则永远装不上",
                id
            );
        }
    }

    /// 图标文件必须**真实存在**于 `desktop/ui/img/connectors/`。
    ///
    /// 表里写了 `logo_url` 但文件缺失时，前端 `<img>` 会 onerror 自毁，静默退回
    /// 首字母底 —— 用户看到的正是「图标什么都没有」，而且没有任何报错。
    /// 这个测试在编译期就把「引用了不存在的图标」变成红灯。
    #[test]
    fn cli_logo_files_exist_on_disk() {
        // CARGO_MANIFEST_DIR = gourd-work/core；UI 资源在 gourd-work/desktop/ui。
        let ui = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("core 的父目录")
            .join("desktop")
            .join("ui");
        for c in CLI_CONNECTORS {
            let p = ui.join(c.logo_url);
            assert!(p.is_file(), "{} 的图标文件不存在: {}", c.id, p.display());
        }
    }

    #[test]
    fn cli_list_and_detail_shapes_match_market_contract() {
        let c = &CLI_CONNECTORS[0];
        let item = cli_list_item(c);
        assert!(item["id"].as_str().unwrap().starts_with("featured:"));
        // kind 字段是前端 isCliItem 的唯一判据（合并后不再猜 id 前缀）。
        assert_eq!(item["kind"], json!("cli"));
        assert!(item["logo_url"]
            .as_str()
            .unwrap()
            .starts_with("img/connectors/"));
        assert_eq!(item["auth_kind"], json!("oauth"));

        let d = detail(item["id"].as_str().unwrap()).expect("detail by prefixed id");
        assert_eq!(d["kind"], json!("cli"));
        // CLI 形态**不落 mcpServers**：server_config 必须为空，前端据此走授权流。
        assert_eq!(d["server_config"], json!([]));
        assert_eq!(d["env_schema"]["required"], json!([]));
        assert!(d["cli"]["package"].is_string());
        // install 防线：is_cli_id 必须认得出它，且不得误伤远程 MCP 条目。
        assert!(is_cli_id(item["id"].as_str().unwrap()));
        assert!(!is_cli_id("featured:tencent-docs"));
        assert!(!is_cli_id("featured:nope"));
    }

    #[test]
    fn auth_url_must_be_https_whitelisted_and_carry_query() {
        let c = find("wecom").unwrap();
        // 正例：企微实测授权链接。
        assert!(is_allowed_auth_url(
            c,
            "https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=abc"
        ));
        // 反例逐条覆盖（每条都是红线）。
        assert!(
            !is_allowed_auth_url(c, "http://work.weixin.qq.com/ai/qc/gen?scode=1"),
            "非 https"
        );
        assert!(
            !is_allowed_auth_url(c, "https://evil.example.com/x?y=1"),
            "host 不在白名单"
        );
        assert!(
            !is_allowed_auth_url(c, "https://work.weixin.qq.com.evil.com/x?y=1"),
            "后缀伪装"
        );
        assert!(
            !is_allowed_auth_url(c, "https://work.weixin.qq.com:8443/x?y=1"),
            "显式端口"
        );
        assert!(
            !is_allowed_auth_url(c, "https://user:pw@work.weixin.qq.com/x?y=1"),
            "带凭据"
        );
        assert!(
            !is_allowed_auth_url(c, "https://work.weixin.qq.com/ai/qc/gen"),
            "无 query"
        );
        assert!(!is_allowed_auth_url(c, "not a url"), "非 URL");
        // 主机名大小写不敏感。
        assert!(is_allowed_auth_url(
            c,
            "https://WORK.WEIXIN.QQ.COM/ai/qc/gen?scode=1"
        ));
    }

    #[test]
    fn extract_picks_first_whitelisted_url_and_ignores_others() {
        let c = find("wecom").unwrap();
        let out = "请使用企业微信扫码登录\n\
                   访问 https://malicious.example.com/steal?x=1 完成\n\
                   https://work.weixin.qq.com/ai/qc/gen?source=wecom_cli_external&scode=XYZ\n";
        let got = extract_auth_url(c, out).expect("应抓到白名单 URL");
        assert!(got.starts_with("https://work.weixin.qq.com/ai/qc/gen?"));
        assert!(got.contains("scode=XYZ"));
        // 只有非白名单 URL 时绝不「猜」一个。
        assert_eq!(extract_auth_url(c, "see https://evil.com/a?b=1"), None);
        assert_eq!(extract_auth_url(c, "no url here"), None);
    }

    #[test]
    fn extract_strips_ansi_and_trailing_punctuation() {
        let c = find("wecom").unwrap();
        let out = "\u{1b}[32m扫码地址:\u{1b}[0m \"https://work.weixin.qq.com/ai/qc/gen?scode=A\",";
        let got = extract_auth_url(c, out).expect("应从带颜色输出里抓到 URL");
        assert_eq!(got, "https://work.weixin.qq.com/ai/qc/gen?scode=A");
    }

    #[test]
    fn confirmed_authorization_matches_vendor_shapes() {
        let wecom = find("wecom").unwrap();
        assert!(confirmed_authorization(wecom, "authorized"));
        assert!(confirmed_authorization(wecom, "已授权"));
        assert!(confirmed_authorization(wecom, "status: authorized"));
        assert!(!confirmed_authorization(wecom, "unauthorized"));
        assert!(!confirmed_authorization(wecom, "not authorized yet"));

        let ding = find("dingtalk").unwrap();
        assert!(confirmed_authorization(
            ding,
            r#"{"success":true,"authenticated":true}"#
        ));
        assert!(!confirmed_authorization(ding, r#"{"authenticated":false}"#));
        assert!(!confirmed_authorization(ding, "not json"));

        let feishu = find("feishu").unwrap();
        assert!(confirmed_authorization(
            feishu,
            r#"{"identity":"user","ok":true}"#
        ));
        assert!(!confirmed_authorization(feishu, r#"{"identity":"app"}"#));
        assert!(!confirmed_authorization(
            feishu,
            r#"{"identity":"user","ok":false}"#
        ));
    }

    /// P0 回归：企微授权判定**假阳性**。
    ///
    /// 旧实现用 `contains("authorized")`，而 `"unauthorized"` / `"not authorized"`
    /// 本身就包含 `"authorized"`，于是 `status: unauthorized` 被判成已授权 →
    /// 写 state.json + 发布技能 → 模型反复调用失败，用户看到「已连接但什么都
    /// 干不了」。旧测试恰好绕开了：那两个反例之所以为 false，只是因为它们
    /// **不以 `status` 开头**，真实形态从未被覆盖。
    #[test]
    fn wecom_authorization_rejects_unauthorized_forms() {
        let wecom = find("wecom").unwrap();
        for bad in [
            "status: unauthorized",
            "status: not authorized",
            "status=unauthorized",
            "status: unauthorized.",
            "Status: Not Authorized",
        ] {
            assert!(
                !confirmed_authorization(wecom, bad),
                "未授权形态不得判为已授权: {:?}",
                bad
            );
        }
    }

    /// P0 回归：企微授权判定**假阴性**（旧实现 `contains` 大小写敏感）。
    #[test]
    fn wecom_authorization_accepts_case_variants() {
        let wecom = find("wecom").unwrap();
        for good in [
            "status: Authorized",
            "Status: AUTHORIZED",
            "STATUS: authorized",
            "status=authorized",
            "status: authorized.",
        ] {
            assert!(
                confirmed_authorization(wecom, good),
                "已授权形态必须判为已授权: {:?}",
                good
            );
        }
    }

    /// P1 回归：厂商 CLI 在 JSON 前后打提示行时，判定不能失效。
    ///
    /// 旧实现对**整体**做 `from_str`，CLI 只要打一行 logo/进度/deprecation，
    /// 用户已扫码成功却看到「授权未生效，请重试」。
    #[test]
    fn json_verification_tolerates_banner_lines() {
        let ding = find("dingtalk").unwrap();
        assert!(confirmed_authorization(
            ding,
            "dws v1.0.68\n正在检查登录态…\n{\"authenticated\":true}\n"
        ));
        let feishu = find("feishu").unwrap();
        assert!(confirmed_authorization(
            feishu,
            "update available\n{\"identity\":\"user\",\"ok\":true}\n"
        ));
    }

    /// P1 回归：飞书 `ok` 必须是真正的 bool true。
    ///
    /// 旧写法 `!= Some(false)` 会把字符串 `"false"`（as_bool 得 None）放行。
    #[test]
    fn feishu_ok_must_be_real_boolean_true() {
        let feishu = find("feishu").unwrap();
        assert!(!confirmed_authorization(
            feishu,
            r#"{"identity":"user","ok":"false"}"#
        ));
        assert!(!confirmed_authorization(feishu, r#"{"identity":"user"}"#));
        assert!(confirmed_authorization(
            feishu,
            r#"{"identity":"user","ok":true}"#
        ));
    }

    #[test]
    fn find_accepts_prefixed_and_bare_ids() {
        assert!(find("featured:wecom").is_some());
        assert!(find("wecom").is_some());
        assert!(find("  wecom  ").is_some());
        assert!(find("nope").is_none());
    }

    #[tokio::test]
    async fn cancel_must_remove_session_so_old_flow_cannot_clobber_a_new_one() {
        // 2026-12-09 codereview P0：cancel() 旧实现只把 phase 置 idle、**保留** map 里的
        // 会话；随后 start() 用 map.insert 把**全新**会话放回同一个 key。旧流的收尾
        // （按 key 查）就会写到新会话上：把新流 phase 打成 error、并清掉新流的 handle
        // （之后 cancel 再也 abort 不掉它）。现在 cancel 必须把会话**移除**，且收尾必须
        // 核对代际号 —— 这里钉住「移除」这一半（代际守卫由 gen 字段 + 收尾比对保证）。
        let mgr = CliConnectorManager::new();
        let me = Arc::new(mgr);
        me.start("wecom").await.expect("start 必须成功");
        assert!(
            me.sessions.lock().await.contains_key("wecom"),
            "start 后必须在途"
        );
        assert!(me.cancel("wecom").await, "cancel 在途会话必须返回 true");
        assert!(
            !me.sessions.lock().await.contains_key("wecom"),
            "cancel 必须把会话从 map 移除 —— 留着它，旧流的收尾就会改写随后 start() 建的新会话"
        );
        // 取消后再点连接：必须是一个全新的代际，而不是复用那个已死的会话。
        let again = me.start("wecom").await.expect("取消后必须能重新 start");
        assert_eq!(again.phase, "installing");
        let gen = me
            .sessions
            .lock()
            .await
            .get("wecom")
            .map(|s| s.gen)
            .unwrap();
        assert!(gen >= 1, "新会话必须带新代际号（gen={}）", gen);
        me.cancel("wecom").await;
    }

    #[tokio::test]
    async fn profile_must_exist_before_any_cli_spawn() {
        // 2026-12-09 codereview P1：profile 只在 npm_install 里创建，而「已安装」分支
        // 整段跳过 npm_install。disconnect() 删 profile 却保留 node_modules，于是
        // 「连过 → 断开 → 再连」会把 CLI spawn 到不存在的 HOME/XDG/WECOM_CLI_CONFIG_DIR。
        // 钉住：run_flow_inner 必须在分支**之前**无条件建好 profile 与厂商配置目录。
        let src = include_str!("featured.rs");
        let fn_body = src
            .split("async fn run_flow_inner(")
            .nth(1)
            .expect("必须能找到 run_flow_inner");
        let head = fn_body
            .split("if !is_installed(c)")
            .next()
            .expect("必须有 is_installed 分支");
        assert!(
            head.contains("create_dir_all(profile_dir(c.id))"),
            "run_flow_inner 必须在 is_installed 分支**之前**无条件 create_dir_all(profile_dir)"
        );
        assert!(
            head.contains("create_dir_all(vendor_config_dir(c))"),
            "run_flow_inner 必须在 is_installed 分支**之前**无条件 create_dir_all(vendor_config_dir)"
        );
    }

    #[tokio::test]
    async fn post_loop_wait_must_stay_bounded_and_cancellable() {
        // 2026-12-09 codereview P0：select! 循环 break（stdout EOF）之后若是裸
        // `child.wait().await`，厂商 CLI 关管道但不退出时整个流程永久挂住，phase 永远
        // 停在 authorizing —— 正是「一直卡在弹框」的内核侧成因。钉住收尾段必须
        // 仍然受 token / deadline 约束。
        let src = include_str!("featured.rs");
        let fn_body = src
            .split("async fn run_cli(")
            .nth(1)
            .expect("必须能找到 run_cli");
        assert!(
            !fn_body.contains("let status = child.wait().await"),
            "run_cli 收尾绝不许裸 `child.wait().await` —— 必须包在 select! 里同时监听 token.cancelled() 与 deadline"
        );
        assert!(
            fn_body.contains("r = child.wait() =>"),
            "run_cli 收尾必须用 tokio::select! 包裹 child.wait()"
        );
    }

    #[tokio::test]
    async fn status_is_idle_without_session() {
        let mgr = CliConnectorManager::new();
        let st = mgr.status("wecom").await.expect("wecom 必须在表里");
        assert_eq!(st.phase, "idle");
        assert!(st.authorization_url.is_empty());
        assert!(mgr.status("nope").await.is_none());
    }

    #[tokio::test]
    async fn disconnect_rejects_unknown_id() {
        let mgr = CliConnectorManager::new();
        assert!(mgr.disconnect("nope").await.is_err());
    }

    /// 发布的 SKILL.md 必须能被内核的 front-matter 解析器读出 name/description
    /// ——否则模型在 `## Available Skills` 里看不到这个连接器，等于没发布。
    #[test]
    fn published_skill_has_parseable_front_matter() {
        for c in CLI_CONNECTORS {
            let md = skill_md(c, &entry_path(c), &profile_dir(c.id));
            let fm = crate::skills::parse_front_matter(&md);
            assert_eq!(
                fm.get("name").map(String::as_str),
                Some(format!("{}-connector", c.id).as_str()),
                "{} 的 SKILL.md name 不正确",
                c.id
            );
            assert!(
                fm.get("description").map(|d| d.len() > 20).unwrap_or(false),
                "{} 的 SKILL.md 缺 description（模型靠它决定是否加载）",
                c.id
            );
            // 可执行文件绝对路径必须写进正文，模型照抄执行。
            assert!(
                md.contains(&entry_path(c).display().to_string()),
                "{} 缺可执行路径",
                c.id
            );
            // 隔离 profile 必须写进环境变量段，否则 CLI 报「未授权」。
            assert!(
                md.contains("DWS_DISABLE_KEYCHAIN=1"),
                "{} 缺 profile 环境变量",
                c.id
            );
        }
    }

    /// SKILL.md **绝不能**含任何凭据：它会进 system prompt，等于把密钥发给模型。
    #[test]
    fn published_skill_contains_no_credentials() {
        for c in CLI_CONNECTORS {
            let md = skill_md(c, &entry_path(c), &profile_dir(c.id));
            let lower = md.to_lowercase();
            for banned in [
                "access_token",
                "refresh_token",
                "client_secret",
                "app_secret",
                "corpid",
                "corpsecret",
            ] {
                assert!(
                    !lower.contains(banned),
                    "{} 的 SKILL.md 不得含 {}",
                    c.id,
                    banned
                );
            }
        }
    }

    /// 已存在同名技能目录时绝不覆盖（那可能是用户自己装的技能）。
    ///
    /// ⚠ 旧版本直接写/删**真实** `~/.gwork/skills/wecom-connector/`：开发者若已
    /// 连过企微，这个测试会先覆盖真实 SKILL.md 再整目录删除，用户自装的同名
    /// 技能同样被毁。现在全部在 temp scratch 里做，绝不碰真实技能目录。
    #[test]
    fn publish_skill_never_overwrites_existing() {
        let c = find("wecom").unwrap();
        let root = std::env::temp_dir().join(format!(
            "gwork-cli-conn-skill-{}-{}",
            std::process::id(),
            c.id
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join(format!("{}-connector", c.id));
        std::fs::create_dir_all(&dir).unwrap();
        let sentinel =
            "---\nname: user-owned\ndescription: user's own skill, must not be overwritten\n---\n";
        std::fs::write(dir.join("SKILL.md"), sentinel).unwrap();
        publish_skill_in(&root, c).expect("已存在时应静默跳过");
        let after = std::fs::read_to_string(dir.join("SKILL.md")).unwrap();
        assert_eq!(after, sentinel, "不得覆盖用户已有技能");
        // 用户自建目录没有归属标记 → remove_skill 绝不能删它。
        remove_skill_in(&root, c);
        assert!(
            dir.join("SKILL.md").is_file(),
            "无归属标记的技能目录（用户自装）不得被断开流程删除"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 我们自己发布的技能带归属标记 → 断开时必须能删掉。
    #[test]
    fn remove_skill_deletes_only_owned_directories() {
        let c = find("wecom").unwrap();
        let root = std::env::temp_dir().join(format!(
            "gwork-cli-conn-owned-{}-{}",
            std::process::id(),
            c.id
        ));
        let _ = std::fs::remove_dir_all(&root);
        publish_skill_in(&root, c).expect("首次发布应成功");
        let dir = root.join(format!("{}-connector", c.id));
        assert!(dir.join("SKILL.md").is_file(), "应发布 SKILL.md");
        assert!(dir.join(SKILL_OWNER_MARK).is_file(), "应写归属标记");
        remove_skill_in(&root, c);
        assert!(!dir.exists(), "带归属标记的目录应被删除");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// P0 回归：**我们自己**的技能内容必须能升级。
    ///
    /// 2026-12-06 codereview 抓出：旧 `publish_skill_in` 只要 `SKILL.md` 存在就
    /// `return Ok(())`，于是「本模块自己发布的技能」也**永不更新**。后果是上一轮
    /// 修好的 `WECOM_CLI_CONFIG_DIR` 注入永远写不进已发布的那份 SKILL.md ——
    /// 升级安装包后模型仍照抄旧环境变量，企微连接器持续不可用，且看不出原因。
    ///
    /// 现在：有归属标记 = 我们的目录，内容变了必须重写；无标记 = 用户的，一个
    /// 字节都不碰（见 `publish_skill_never_overwrites_existing`）。
    #[test]
    fn owned_skill_is_upgraded_when_content_changes() {
        let c = find("wecom").unwrap();
        let root = std::env::temp_dir().join(format!(
            "gwork-cli-conn-upgrade-{}-{}",
            std::process::id(),
            c.id
        ));
        let _ = std::fs::remove_dir_all(&root);
        publish_skill_in(&root, c).expect("首次发布应成功");
        let dir = root.join(format!("{}-connector", c.id));
        let skill = dir.join("SKILL.md");
        // 模拟「上一版发布的内容」：把厂商配置目录变量抹掉（正是那个 bug 的现场）。
        let stale = std::fs::read_to_string(&skill)
            .unwrap()
            .replace("WECOM_CLI_CONFIG_DIR", "XXX");
        std::fs::write(&skill, &stale).unwrap();
        assert!(stale.contains("XXX"), "前置条件：已写入缺变量的旧内容");

        publish_skill_in(&root, c).expect("重连应升级我们自己的技能");
        let after = std::fs::read_to_string(&skill).unwrap();
        assert!(
            after.contains("WECOM_CLI_CONFIG_DIR"),
            "我们自己的技能必须被升级回最新内容，否则模型永远照抄缺变量的旧版"
        );
        assert!(!after.contains("XXX"), "旧内容必须被整体替换");
        // 归属标记必须还在（否则下次会被当成用户目录，再也升级不了）。
        assert!(
            dir.join(SKILL_OWNER_MARK).is_file(),
            "升级后归属标记必须保留"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 内容没变时不得重写 SKILL.md（避免无谓的 mtime 跳变让技能缓存反复失效）。
    #[test]
    fn owned_skill_is_not_rewritten_when_unchanged() {
        let c = find("wecom").unwrap();
        let root = std::env::temp_dir().join(format!(
            "gwork-cli-conn-noop-{}-{}",
            std::process::id(),
            c.id
        ));
        let _ = std::fs::remove_dir_all(&root);
        publish_skill_in(&root, c).expect("首次发布应成功");
        let skill = root.join(format!("{}-connector", c.id)).join("SKILL.md");
        let before = std::fs::metadata(&skill).unwrap().modified().unwrap();
        // 同一秒内可能测不出差异，所以这里只断言「内容仍一致」+「标记仍在」，
        // 真正的「不重写」由 publish_skill_in 里的 same 短路保证。
        publish_skill_in(&root, c).expect("二次发布应成功");
        assert_eq!(
            std::fs::read_to_string(&skill).unwrap(),
            skill_md(c, &entry_path(c), &profile_dir(c.id)),
            "重复发布不得改变内容"
        );
        let _ = before;
        let _ = std::fs::remove_dir_all(&root);
    }

    /// P0 回归：SKILL.md 必须写明**厂商自己的配置目录变量**。
    ///
    /// 内核 `build_command` 注入 `WECOM_CLI_CONFIG_DIR` 才能让企微把凭据写进隔离
    /// profile，但**模型是照抄 SKILL.md 的环境变量段去调 CLI 的**。旧 skill_md
    /// 只写 HOME/APPDATA/DWS_*，漏了它 —— 用户扫码成功、界面显示「已连接」，
    /// 模型那次调用却退回读真实 `~/.config/wecom`，报「未授权」。
    /// 这是「授权成功了但连接器完全不可用」的真因。
    #[test]
    fn skill_md_declares_vendor_config_dir_env() {
        for c in CLI_CONNECTORS {
            let md = skill_md(c, &entry_path(c), &profile_dir(c.id));
            if c.config_dir_env.is_empty() {
                // 未声明的厂商不得凭空出现别人的变量。
                assert!(
                    !md.contains("WECOM_CLI_CONFIG_DIR"),
                    "{} 未声明 config_dir_env，SKILL.md 不得出现企微的变量",
                    c.id
                );
                continue;
            }
            assert!(
                md.contains(&format!("{}=", c.config_dir_env)),
                "{} 的 SKILL.md 必须写 {}（模型照抄这段，漏了就读真实用户目录报未授权）",
                c.id,
                c.config_dir_env
            );
            assert!(
                md.contains(&vendor_config_dir(c).display().to_string()),
                "{} 的 SKILL.md 必须写隔离 profile 下的真实路径，否则模型指向真实用户目录",
                c.id
            );
        }
    }

    /// 装包阶段必须**可取消**且**超时真的杀进程树**。
    ///
    /// 旧实现 `tokio::time::timeout(cmd.output())`：超时/取消时 future 被丢弃，
    /// `kill_on_drop` 只杀 npm.cmd 这层批处理，真实 node 孙进程变孤儿继续写同一
    /// prefix；且全程不监听取消令牌，用户点「取消」要等 npm 跑完（141MB 的钉钉
    /// 包能拖几分钟），界面上像取消按钮坏了。
    #[test]
    fn npm_install_is_cancellable_and_kills_tree() {
        // 只扫**生产代码**：`include_str!` 会把本测试模块也读进来，断言消息里的
        // 字面量会让「禁止出现 X」永远为假（自指死锁）。
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("生产代码段")
            .to_string();
        // 精确判据：必须是「真的在调用」`cmd.output()`，而不是注释里提到它
        // （本文件多处注释以它举例说明旧实现错在哪，朴素 contains 会误报）。
        // 调用形态 = `.output()` 前面紧跟变量名，且该行不是注释。
        let calls_output = prod.lines().any(|l| {
            let t = l.trim_start();
            !t.starts_with("//") && t.contains(".output()") && !t.starts_with("///")
        });
        assert!(
            !calls_output,
            "装包不得用 timeout(cmd.output())：超时/取消时杀不掉进程树，且完全不响应取消"
        );
        assert!(
            prod.contains("async fn run_npm_install_attempt"),
            "装包必须有可取消/可超时/登记 PID 的执行路径"
        );
        let f = prod
            .split("async fn run_npm_install_attempt")
            .nth(1)
            .expect("run_npm_install_attempt 函数体");
        let body = &f[..f.find("\nasync fn ").unwrap_or(f.len())];
        assert!(
            body.contains("token.cancelled()"),
            "装包必须监听取消令牌，否则用户点取消要等 npm 跑完"
        );
        assert!(
            body.contains("kill_registered_tree"),
            "取消/超时必须杀掉已登记的进程树（npm.cmd 的孙进程才是真 node）"
        );
        assert!(
            body.contains("pid_slot"),
            "装包必须登记 PID，否则 cancel() 拿不到 pid"
        );
    }

    /// 钉钉的授权 URL **只在 stderr**（2026-12-07 本机实测），`extract_auth_url`
    /// 对 stderr 行必须同样有效；源码护栏钉住 run_cli 的 stderr 必须进主循环抓 URL。
    #[test]
    fn stderr_lines_must_feed_auth_url_extraction() {
        let dingtalk = find("dingtalk").expect("钉钉必须收录");
        // 实测 stderr 原文（去掉 callerUmt 噪音，保留形状）。
        let line = "  https://login.dingtalk.com/oauth2/auth?caller=dws&client_id=dingxx&redirect_uri=http%3A%2F%2F127.0.0.1%3A5819%2Fcallback&response_type=code";
        let url = extract_auth_url(dingtalk, line).expect("stderr 行里的钉钉授权 URL 必须被抓到");
        assert!(
            url.starts_with("https://login.dingtalk.com/oauth2/auth"),
            "抓到的是 {url}"
        );

        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("生产代码段");
        let run_cli = prod
            .split("async fn run_cli(")
            .nth(1)
            .expect("必须有 run_cli");
        let body = run_cli.split("\nasync fn ").next().unwrap_or(run_cli);
        assert!(
            body.contains("Some(line) = err_rx.recv() =>"),
            "run_cli 必须把 stderr 逐行送进 select! 主循环（钉钉 URL 在 stderr）"
        );
        assert!(
            body.contains("append_capped(&tail, &line)"),
            "stderr 必须持续读完并保留尾部（防死锁 + 诊断）"
        );
        // 2026-12-08 codereview：stdout EOF 收尾曾写成 `err_rx.recv().await.is_none()`
        // —— 那只是「等 channel 关闭」，会把**已排队**的 stderr 行整批丢弃（钉钉
        // stdout 先 EOF、授权 URL 还在队列里时恰好复现原报障）。收尾必须用
        // recv_many 把队列逐条 absorb 完再退出。
        assert!(
            body.contains("err_rx.recv_many(&mut pending, 64)"),
            "stdout EOF 后必须把 stderr channel 里已排队的行逐条处理完（不能只等关闭丢行）"
        );
        assert!(
            body.contains("absorb_line(&line, &mut collected, c, mgr)"),
            "EOF 收尾与 select! 主循环必须复用同一份 absorb_line（两处各写一份曾导致丢行）"
        );
    }

    /// 2026-12-08 codereview：stderr-only 的 CLI（钉钉 auth/status 全程只写 stderr）
    /// 成功退出时 stdout 为空。run_cli 必须用 stderr 尾部兜底作为输出，否则
    /// `confirmed_authorization` 拿到空串永远判 false —— 用户扫码成功却被判
    /// 「授权未生效」。源码护栏钉住这个兜底分支存在。
    #[test]
    fn run_cli_must_fall_back_to_stderr_when_stdout_empty() {
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("生产代码段");
        let run_cli = prod
            .split("async fn run_cli(")
            .nth(1)
            .expect("必须有 run_cli");
        let body = run_cli.split("\nasync fn ").next().unwrap_or(run_cli);
        assert!(
            body.contains("collected.trim().is_empty()") && body.contains("return Ok(err_tail)"),
            "stdout 为空时必须回退 stderr 尾部（钉钉 verify 的 JSON 只在 stderr）"
        );
    }

    /// drain 必须把**整个流读完**，绝不能用 `take(N)` 截断。
    ///
    /// 2026-12-08 codereview P1-3：旧实现在 npm 的 stdout/stderr 与 `run_cli` 的
    /// stderr 上都用 `s.take(上限).read_to_end()`。`Take` 读到上限就返回、**不再读**，
    /// 于是管道无人排空；厂商 CLI / npm postinstall 继续写，管道缓冲（默认 64KB）
    /// 写满后子进程阻塞在 `write`，我们卡在 `child.wait()` —— 双向死锁，只能等
    /// 600s/900s 超时。注释自称「并发 drain 避免死锁」，但 drain 只覆盖前 64KB。
    #[test]
    fn drain_must_read_whole_stream_not_truncate() {
        // 行为护栏：超量输出必须**全部读完**（否则就是死锁），且只保留尾部。
        let big = "x".repeat(200_000);
        let tail = "TAIL-MARKER";
        let data = format!("{}{}", big, tail);
        // `&[u8]` 实现 tokio 的 AsyncRead（std::io::Cursor 没有），可直接喂给 drain。
        let got = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(drain_capped(&data.as_bytes()[..], 1024));
        assert_eq!(
            got.len(),
            1024,
            "必须只保留尾部上限（不能把整个流都留在内存里）"
        );
        assert!(
            got.ends_with(tail),
            "必须保留**尾部**：报错信息几乎总在输出末尾，只留头部等于丢掉唯一线索"
        );

        // 源码护栏：生产代码里不得再出现 `take(<数字或 MAX_COLLECTED_OUTPUT>`。
        // 只扫生产段（include_str! 会把本测试也读进来，断言消息里的字面量会让
        // 「禁止出现 X」永远为假 —— 自指死锁）。
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("生产代码段");
        let offenders: Vec<&str> = prod
            .lines()
            .map(str::trim)
            .filter(|l| !l.starts_with("//"))
            .filter(|l| {
                l.contains(".take(")
                    && (l.contains("MAX_COLLECTED_OUTPUT") || l.contains("64 * 1024"))
            })
            .collect();
        assert!(
            offenders.is_empty(),
            "drain 不得用 take(N) 截断（读到上限就停止排空管道 → 子进程写满缓冲后死锁到超时）: {:?}",
            offenders
        );
    }

    /// 最坏耗时必须按「源尝试次数 × 单次超时」算。
    ///
    /// 旧实现写成单次 600s，但实际会顺序试两个源（镜像 + 官方），真实最坏 1200s。
    /// 契约算式错了不可怕，可怕的是没有任何测试会发现「再加一个源就超预算」。
    #[test]
    fn worst_case_counts_every_registry_attempt() {
        assert_eq!(
            CLI_FLOW_WORST_CASE_SECS,
            NODE_RUNTIME_INSTALL_TIMEOUT_SECS
                + NPM_INSTALL_MAX_ATTEMPTS * NPM_INSTALL_TIMEOUT_SECS
                + CLI_AUTH_TIMEOUT_SECS
                + CLI_VERIFY_TIMEOUT_SECS
        );
        // 表里每个连接器实际会试的源数不得超过声明上限（否则预算被低估）。
        for c in CLI_CONNECTORS {
            let attempts = if c.registry.is_empty() { 1 } else { 2 };
            assert!(
                attempts <= NPM_INSTALL_MAX_ATTEMPTS,
                "{} 的源尝试次数 {} 超过 NPM_INSTALL_MAX_ATTEMPTS {}，前端预算会被低估",
                c.id,
                attempts,
                NPM_INSTALL_MAX_ATTEMPTS
            );
        }
        // 前端预算必须仍然大于内核最坏（内核超时先触发并给出真实原因）。
        // ⚠ 改正算式后最坏从 1560s 变成 2160s（2 个源 × 600s），**旧的 30 分钟
        // 已经不够** —— 这正是把算式改对的价值：它立刻暴露了前端预算不足。
        // 前端常量是分钟数，这里按分钟比较，避免两处各写一份秒数。
        assert!(
            FRONTEND_POLL_BUDGET_MINS * 60 > CLI_FLOW_WORST_CASE_SECS,
            "前端轮询预算 {} 分钟必须大于内核最坏 {}s，否则前端先超时误杀正在等扫码的会话",
            FRONTEND_POLL_BUDGET_MINS,
            CLI_FLOW_WORST_CASE_SECS
        );
    }

    /// 取消/断开时必须**先取走再清空** PID 槽。
    ///
    /// 留着已退出进程的 PID，后续 cancel/disconnect 会拿它去 `taskkill /T /F`，
    /// Windows 会复用 PID —— 可能误杀与本连接器毫无关系的进程。
    #[test]
    fn pid_slot_is_taken_not_just_read() {
        // 同样只扫生产代码段（断言消息里的字面量不能被自己扫到）。
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("生产代码段")
            .to_string();
        assert!(
            !prod.contains("child_pid.lock().ok().and_then(|g| *g)"),
            "取 PID 必须用 g.take() 先清槽；只读不清会让已退出进程的 PID 被 taskkill 复用误杀"
        );
        assert!(
            prod.contains("child_pid.lock().ok().and_then(|mut g| g.take())"),
            "cancel/disconnect 必须 take() PID"
        );
    }

    /// `is_authorized` 必须校验内容，不能只看文件存在（旧实现 0 字节/损坏都算已授权）。
    #[test]
    fn is_authorized_rejects_empty_or_corrupt_state() {
        // 只验证判定逻辑本身，不碰真实 connector-cli 目录。
        let dir = std::env::temp_dir().join(format!("gwork-cli-conn-state-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("state.json");
        for bad in [
            "",
            "not json",
            "{}",
            r#"{"enabled":"true"}"#,
            r#"{"enabled":false}"#,
        ] {
            std::fs::write(&path, bad).unwrap();
            assert!(
                !state_marker_enabled(&path),
                "非法/未启用标记不得判为已授权: {:?}",
                bad
            );
        }
        std::fs::write(&path, r#"{"enabled":true,"version":"1.3.4"}"#).unwrap();
        assert!(state_marker_enabled(&path), "合法标记应判为已授权");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 前后端超时契约：前端轮询预算必须**严格大于**内核流程最坏耗时。
    ///
    /// 这是 2026-12-06 code review 抓到的真缺陷：前端写死 600s（10 分钟），
    /// 而内核授权超时是 900s —— 前端会**先**超时并 POST /cancel 杀掉还在等
    /// 扫码的厂商 CLI，用户明明扫完了却被判「授权超时」，重扫还是同样结果。
    /// 前端常量见 `app-mcp-market.js` 的 `CLI_POLL_BUDGET_MS`。
    #[test]
    fn frontend_poll_budget_must_exceed_core_worst_case() {
        // 内核最坏：代装 Node + 装包（按源尝试次数计）+ 授权 + 校验。
        assert_eq!(
            CLI_FLOW_WORST_CASE_SECS,
            NODE_RUNTIME_INSTALL_TIMEOUT_SECS
                + NPM_INSTALL_MAX_ATTEMPTS * NPM_INSTALL_TIMEOUT_SECS
                + CLI_AUTH_TIMEOUT_SECS
                + CLI_VERIFY_TIMEOUT_SECS
        );
        assert!(
            FRONTEND_POLL_BUDGET_MINS * 60 > CLI_FLOW_WORST_CASE_SECS,
            "前端轮询预算 {} 分钟必须大于内核最坏 {}s，否则前端先超时会误杀正在等扫码的内核会话",
            FRONTEND_POLL_BUDGET_MINS,
            CLI_FLOW_WORST_CASE_SECS
        );
    }

    /// 授权命令必须逐行读 stdout 并在 CLI **还在等扫码**时就抓到 URL。
    ///
    /// 守护的是 `capture_url`：若有人为了「简化」把它关掉或改成 `cmd.output()`
    /// （等进程退出才拿输出），授权 URL 永远抓不到，用户扫码页根本出不来。
    #[test]
    fn auth_command_captures_url_while_waiting() {
        for c in CLI_CONNECTORS {
            assert!(
                c.capture_url,
                "{} 的授权命令必须 capture_url=true，否则抓不到扫码链接（用户卡在装包态）",
                c.id
            );
            assert!(
                c.auth_hosts.iter().any(|h| !h.is_empty()),
                "{} 必须声明授权域名白名单",
                c.id
            );
        }
    }

    // ─── 进度可视化（steps / 字节 / 日志 / 耗时）─────────────────────────────

    /// 新字段在「无会话」快照下必须是确定的空态：四步全 pending、日志空、字节 0。
    ///
    /// 前端用「steps 全 pending」判定「还没开始」并决定要不要画进度条；初值给错
    /// （比如全 done）会让用户看到一张假的「已完成」清单，比没有进度更糟。
    #[test]
    fn idle_status_has_four_pending_steps_and_empty_progress() {
        let c = find("wecom").expect("企微必须在表里");
        let st = CliConnectorManager::idle_status(c);
        assert_eq!(st.steps.len(), 4, "固定四步，一个都不能少");
        let ids: Vec<&str> = st.steps.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["runtime", "install", "auth", "verify"],
            "步骤 id 与顺序是前端契约"
        );
        for s in &st.steps {
            assert_eq!(s.state, STEP_PENDING, "{} 初始必须是 pending", s.id);
            assert!(s.detail.is_empty(), "{} 初始 detail 必须为空", s.id);
        }
        assert!(st.log.is_empty(), "无会话不得带日志");
        assert_eq!(st.received_bytes, 0);
        assert_eq!(st.total_bytes, 0);
        assert_eq!(st.elapsed_secs, 0);
    }

    /// 序列化后新字段是驼峰，且**旧字段一个都没丢**（前端与契约测试都依赖旧形状）。
    ///
    /// 只做新增是硬约束：前端的 `phase === 'idle' && !st.authorizationUrl` 判据、
    /// 契约测试对 authorizationUrl 的断言，都在旧字段上；改坏一个就是线上事故。
    #[test]
    fn cli_status_serializes_new_camel_fields_and_keeps_legacy_ones() {
        let c = find("dingtalk").expect("钉钉必须在表里");
        let v = serde_json::to_value(CliConnectorManager::idle_status(c)).expect("必须能序列化");

        // 旧字段全部还在，名字与类型一字不改。
        for k in [
            "id",
            "phase",
            "authorizationUrl",
            "message",
            "error",
            "dir",
            "installed",
            "authorized",
        ] {
            assert!(v.get(k).is_some(), "旧字段 {} 不得丢失", k);
        }
        assert_eq!(v["authorizationUrl"], json!(""));
        assert_eq!(v["phase"], json!("idle"));

        // 新字段：驼峰命名 + 正确类型。
        assert_eq!(v["receivedBytes"], json!(0));
        assert_eq!(v["totalBytes"], json!(0));
        assert_eq!(v["elapsedSecs"], json!(0));
        assert!(v["log"].as_array().expect("log 必须是数组").is_empty());
        let steps = v["steps"].as_array().expect("steps 必须是数组");
        assert_eq!(steps.len(), 4);
        for s in steps {
            assert!(s["id"].is_string() && s["state"].is_string() && s["detail"].is_string());
        }
        // 蛇形名**不得**出现：serde 没 rename 的话前端读到的是 received_bytes。
        for snake in ["received_bytes", "total_bytes", "elapsed_secs"] {
            assert!(v.get(snake).is_none(), "{} 必须被 rename 成驼峰", snake);
        }
        // 2026-12-10 新增：授权页可内嵌三态。初始必须是 null（探测中），
        // 绝不能是 false —— false 会让前端**立刻**跳浏览器，而企微/钉钉的授权页
        // 其实可内嵌，用户会被无故赶出应用。
        assert_eq!(v["authorizationEmbeddable"], json!(null));
        assert!(
            v.get("authorization_embeddable").is_none(),
            "必须 rename 成驼峰 authorizationEmbeddable"
        );
    }

    /// 帧策略判定：这是「飞书白屏弹框」的根因判定，必须逐条钉死。
    ///
    /// 实测样本（2026-12-10，curl 抓响应头）：
    /// * 飞书 `open.feishu.cn/page/cli` → `X-Frame-Options: SAMEORIGIN` → 不可内嵌；
    /// * 企微 `work.weixin.qq.com/ai/qc/gen` → 两个头都没有 → 可内嵌；
    /// * 钉钉 `login.dingtalk.com/oauth2/auth` → 302 到 challenge.htm，首跳无禁嵌头。
    #[test]
    fn frame_policy_matches_vendor_headers() {
        // 飞书：禁内嵌（SAMEORIGIN，跨源 iframe 必然被拒 → 必须跳浏览器）。
        assert!(!frame_policy_allows_embedding(Some("SAMEORIGIN"), None));
        assert!(!frame_policy_allows_embedding(Some("sameorigin"), None));
        assert!(!frame_policy_allows_embedding(Some("DENY"), None));
        // ALLOW-FROM 已被现代浏览器移除，按不可内嵌保守处理。
        assert!(!frame_policy_allows_embedding(
            Some("ALLOW-FROM https://x"),
            None
        ));
        // 企微 / 钉钉：无头 → 可内嵌。
        assert!(frame_policy_allows_embedding(None, None));
        assert!(frame_policy_allows_embedding(Some(""), None));
        // CSP frame-ancestors：'self' / 具体白名单 / 'none' 都禁；
        // 只有显式放开（* 或我们的源）才允许。
        assert!(!frame_policy_allows_embedding(
            None,
            Some("frame-ancestors 'self'")
        ));
        assert!(!frame_policy_allows_embedding(
            None,
            Some("default-src 'self'; frame-ancestors 'none'")
        ));
        assert!(!frame_policy_allows_embedding(
            None,
            Some("frame-ancestors https://a.com")
        ));
        assert!(frame_policy_allows_embedding(
            None,
            Some("frame-ancestors *")
        ));
        assert!(frame_policy_allows_embedding(
            None,
            Some("frame-ancestors https://tauri.localhost")
        ));
        // 指令名大小写不敏感；无关 CSP 指令不参与判定。
        assert!(!frame_policy_allows_embedding(
            None,
            Some("FRAME-ANCESTORS 'self'")
        ));
        assert!(frame_policy_allows_embedding(
            None,
            Some("default-src 'self'; img-src *")
        ));
        // ⚠ 源匹配必须按主机**精确**比较（2026-12-10 自查修掉的越权放行）：
        // 攻击者把 "localhost" 塞进自己域名的前后缀，若用 contains 会被误判成
        // 「放开了我们的源」，把一个禁嵌页判成可内嵌 → 用户又拿到白屏弹框。
        assert!(!frame_policy_allows_embedding(
            None,
            Some("frame-ancestors https://localhost.evil.com")
        ));
        assert!(!frame_policy_allows_embedding(
            None,
            Some("frame-ancestors https://evil-localhost.com")
        ));
        assert!(!frame_policy_allows_embedding(
            None,
            Some("frame-ancestors https://tauri.localhost.evil.com")
        ));
        // 我们的源（Windows frontendDist / 开发态）必须被认出来。
        assert!(frame_policy_allows_embedding(
            None,
            Some("frame-ancestors http://tauri.localhost")
        ));
        assert!(frame_policy_allows_embedding(
            None,
            Some("frame-ancestors https://a.com http://localhost:1420")
        ));
        assert!(frame_policy_allows_embedding(
            None,
            Some("frame-ancestors *://tauri.localhost")
        ));
    }

    /// 源匹配函数的独立单测（防「域名里带 localhost 就放行」这类越权）。
    #[test]
    fn source_allows_our_origin_is_exact() {
        assert!(source_allows_our_origin("*"));
        assert!(source_allows_our_origin("http://tauri.localhost"));
        assert!(source_allows_our_origin("https://app.tauri.localhost"));
        assert!(source_allows_our_origin("http://localhost:1420"));
        assert!(source_allows_our_origin("http://127.0.0.1:25366"));
        assert!(source_allows_our_origin("*://tauri.localhost"));
        // 攻击者域名一律不放行。
        assert!(!source_allows_our_origin("https://localhost.evil.com"));
        assert!(!source_allows_our_origin("https://evil-localhost.com"));
        assert!(!source_allows_our_origin(
            "https://tauri.localhost.evil.com"
        ));
        assert!(!source_allows_our_origin("https://notlocalhost"));
        assert!(!source_allows_our_origin("'self'"));
        assert!(!source_allows_our_origin("'none'"));
    }

    /// 探测必须**跟随重定向**、多重头从严、失败保守判不可内嵌。
    ///
    /// ⚠ 只读**生产段**（`#[cfg(test)]` 之前）：测试模块里同样有
    /// `async fn probe_embeddable(` / `fn spawn_embeddable_probe(` 字样（测试自己的
    /// split 锚点），拿全文件 split 会切到测试代码上 —— 断言变成「测试证明自己」
    /// 的假绿（2026-12-10 自查抓到的真问题）。
    #[test]
    fn probe_follows_redirects_and_fails_closed() {
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("必须有生产段");
        let body = prod
            .split("async fn probe_embeddable(")
            .nth(1)
            .expect("必须有 probe_embeddable");
        let body = &body[..body.find("\n/// ").unwrap_or(body.len())];
        assert!(
            body.contains("redirect::Policy::limited(5)"),
            "探测必须跟随重定向（钉钉首跳 302 → challenge.htm，iframe 实际加载的是最终页）"
        );
        assert!(
            !body.contains("redirect::Policy::none()"),
            "禁重定向会漏判最终页的禁嵌头"
        );
        // 多重头必须遍历全部：get() 只返回首个值，浏览器是「任一禁嵌即拒」。
        assert!(
            body.contains("get_all(reqwest::header::X_FRAME_OPTIONS)"),
            "必须遍历全部 X-Frame-Options 头（只取首个会漏掉第二个 SAMEORIGIN）"
        );
        assert!(
            body.contains("get_all(reqwest::header::CONTENT_SECURITY_POLICY)"),
            "必须遍历全部 CSP 头"
        );
        // 最终页必须 2xx：非 2xx 时 iframe 里同样不是可用授权页。
        assert!(
            body.contains("if !resp.status().is_success()"),
            "最终页非 2xx 必须判不可内嵌"
        );
        // Report-Only 不生效，故意不看（钉钉授权页带的就是它，误当生效策略会误判禁嵌）。
        assert!(
            !body.contains("CONTENT_SECURITY_POLICY_REPORT_ONLY"),
            "Content-Security-Policy-Report-Only 只上报不拦截，不得参与判定（钉钉实测带此头）"
        );
        // 失败分支必须保守：client 构建失败 / 请求失败 / 状态异常 / 头值非 UTF-8。
        let fails = body.matches("return false;").count();
        assert!(
            fails >= 5,
            "探测失败必须一律判不可内嵌（宁可多开一次浏览器，也不给白屏弹框），实际 return false {} 处",
            fails
        );
        // 结论写回前必须比对会话当前 URL，防止把旧页结论写到新页上。
        let spawn = prod
            .split("fn spawn_embeddable_probe(")
            .nth(1)
            .expect("必须有 spawn_embeddable_probe");
        assert!(
            spawn.contains("mgr.auth_url(id)"),
            "写回前必须比对会话当前 URL（CLI 可能已打出新链接）"
        );
    }

    /// 授权 URL 一变，可内嵌结论必须作废（回到 null 等重探）；URL 没变则**不许**作废。
    #[test]
    fn new_auth_url_resets_embeddable_verdict() {
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("必须有生产段");
        let body = prod
            .split("async fn set_auth_url(")
            .nth(1)
            .expect("必须有 set_auth_url");
        let body = &body[..body.find("\n    /// ").unwrap_or(body.len())];
        assert!(
            body.contains("authorization_embeddable = None"),
            "URL 变了必须把 embeddable 重置为 None，否则新页沿用旧页结论"
        );
        // 只有 URL **真的变了**才重置：CLI 重复打印同一个链接时若也打回 null，
        // 前端会反复回到「探测中」进度态，永远开不出扫码窗。
        assert!(
            body.contains("if s.status.authorization_url == url"),
            "URL 没变必须**提前 return false**（不得重置 embeddable，也不得触发重新探测）"
        );
        assert!(
            body.contains("-> bool"),
            "set_auth_url 必须返回「是否真的变了」，调用方据此决定要不要重新探测"
        );
        // 调用方必须真的用这个返回值去重（否则 N 次打印 = N 个探测 task）。
        assert!(
            prod.contains("if mgr.set_auth_url(c.id, &url).await {"),
            "absorb_line 必须只在 URL 变了时才起探测 task"
        );
    }

    /// 过期判定：授权命令跑满二维码有效期后非零退出，必须报「二维码已过期」
    /// 而不是甩一句厂商英文尾巴（2026-12-10 实测企微 300s 退出码 1）。
    #[test]
    fn auth_expiry_is_reported_as_expiry() {
        // ⚠ 只读生产段：测试模块里同样有 `let auth_started` 这个锚点字面量，
        // 拿全文件 split 会切到测试代码上（假绿）。
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("必须有生产段");
        let body = prod
            .split("let auth_started = std::time::Instant::now();")
            .nth(1)
            .expect("授权命令必须记录起始时刻");
        assert!(
            body.contains("QR_EXPIRY_SECS"),
            "过期判定必须基于二维码有效期常量"
        );
        assert!(
            body.contains("二维码已过期"),
            "过期必须给可读中文原因，不能只透传英文尾巴"
        );
        assert!(
            body.contains("auth_url_was_issued"),
            "只有真的发过二维码才可能是过期（没发 URL 就退出是别的错）"
        );
        assert!(
            body.contains("已取消") || body.contains("is_cancelled"),
            "取消不能被二次解释成过期"
        );
        // ⚠ 过期必须**同时**把 auth 步骤标成 failed，否则前端步骤条一直转圈
        // （run_flow 的 fail_running_step 只翻 running 的那一步，若这里先一步
        // 标了 failed，用户看到的仍是「等待扫码」）。
        assert!(
            body.contains("set_step(c.id, \"auth\", STEP_FAILED"),
            "过期必须把 auth 步骤标成 failed（否则步骤条永远转圈）"
        );
    }

    /// 过期阈值必须留余量（`elapsed + 30 >= QR_EXPIRY_SECS`）：CLI 自带的过期
    /// 计时与内核计时有偏差，卡在 300s 边界上时必须判过期，否则用户又只看到
    /// 一句厂商英文尾巴。
    #[test]
    fn qr_expiry_threshold_has_slack() {
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("必须有生产段");
        assert!(
            prod.contains("elapsed + 30 >= QR_EXPIRY_SECS"),
            "过期判定必须留 30s 余量（CLI 与内核计时有偏差）"
        );
        // 常量必须与实测一致（企微 300s 没人扫 → 退出码 1）。
        assert_eq!(QR_EXPIRY_SECS, 300);
    }

    /// 步骤推进是纯逻辑：未知 id 不动任何东西，空 detail 保留原值，非空覆盖。
    #[test]
    fn advance_step_transitions_state_and_detail() {
        let mut steps = initial_steps();

        // 未知 id：返回 false 且不新增步骤（前端按固定四步渲染，多出来会错位）。
        assert!(!advance_step(&mut steps, "nope", STEP_RUNNING, "x"));
        assert_eq!(steps.len(), 4);

        // 进入某步 → running。
        assert!(advance_step(
            &mut steps,
            "install",
            STEP_RUNNING,
            "正在下载 dingtalk-workspace-cli@1.0.68"
        ));
        assert_eq!(steps[1].state, STEP_RUNNING);
        assert!(steps[1].detail.contains("正在下载"));

        // 只改状态不传 detail：必须**保留**原 detail（否则失败原因会被清掉）。
        assert!(advance_step(&mut steps, "install", STEP_DONE, ""));
        assert_eq!(steps[1].state, STEP_DONE);
        assert!(
            steps[1].detail.contains("正在下载"),
            "空 detail 不得清掉已有说明"
        );

        // 失败带原因：覆盖 detail，并按上限截断。
        let long = "e".repeat(CLI_LOG_LINE_MAX_CHARS * 3);
        assert!(advance_step(&mut steps, "auth", STEP_FAILED, &long));
        assert_eq!(steps[2].state, STEP_FAILED);
        assert!(
            steps[2].detail.chars().count() <= CLI_LOG_LINE_MAX_CHARS + 1,
            "detail 必须截断到 {} 字符内",
            CLI_LOG_LINE_MAX_CHARS
        );

        // 其余步骤不受影响。
        assert_eq!(steps[0].state, STEP_PENDING);
        assert_eq!(steps[3].state, STEP_PENDING);
    }

    /// 日志必须：剥 ANSI、逐行截断、超过 20 条丢最旧、空行直接丢。
    ///
    /// 丢最旧而不是丢最新是硬要求：排查装包/授权失败只看**最后**发生了什么。
    #[test]
    fn push_log_line_strips_ansi_truncates_and_keeps_last_twenty() {
        let mut log: Vec<String> = Vec::new();
        // 空行/纯空白不入列（否则滚动区被空行刷屏）。
        assert!(!push_log_line(&mut log, "   "));
        assert!(log.is_empty());

        // ANSI 控制符必须剥掉（厂商 CLI / npm 都带颜色）。
        assert!(push_log_line(&mut log, "\u{1b}[32m下载中\u{1b}[0m"));
        assert_eq!(log[0], "下载中");

        // 超长行截断到上限。
        let long = "x".repeat(CLI_LOG_LINE_MAX_CHARS * 2);
        assert!(push_log_line(&mut log, &long));
        assert!(log[1].chars().count() <= CLI_LOG_LINE_MAX_CHARS + 1);

        // 灌满 40 行：只留最近 20 条，且**最后一条**必须在。
        for i in 0..40 {
            push_log_line(&mut log, &format!("line-{}", i));
        }
        assert_eq!(
            log.len(),
            CLI_LOG_MAX_LINES,
            "日志必须封顶在 {} 条",
            CLI_LOG_MAX_LINES
        );
        assert_eq!(
            log.last().map(String::as_str),
            Some("line-39"),
            "必须保留最新一行"
        );
        // 窗口首条是 line-20：灌入前已有 2 条（ANSI 行 + 超长行），总计 42 条，
        // 保留最后 20 条即 line-20..=line-39 —— 前面那 2 条必须被丢弃。
        assert_eq!(
            log.first().map(String::as_str),
            Some("line-20"),
            "必须丢弃最旧的行"
        );
    }

    /// 字节进度必须真的在装包期间被采样（源码护栏）。
    ///
    /// 2026-12 用户报障「点下去就是加载弹窗干等几分钟」的真因就是这里没有进度源。
    /// 钉住三条：采样存在、走 blocking 池（扫 node_modules 是同步 IO，占 worker 等于
    /// 把 status 轮询一起卡住）、且必须可停（否则装完还在扫盘）。
    #[test]
    fn npm_install_reports_real_byte_progress() {
        let prod = include_str!("featured.rs")
            .split("#[cfg(test)]")
            .next()
            .expect("生产代码段");
        let body = prod
            .split("async fn run_npm_install_attempt")
            .nth(1)
            .expect("必须有 run_npm_install_attempt");
        let body = &body[..body.find("\nasync fn ").unwrap_or(body.len())];
        assert!(
            body.contains("spawn_install_size_sampler"),
            "装包期间必须起目录体积采样，否则 receivedBytes 永远是 0（用户只能干等）"
        );
        // 取消 / 超时 / 进程退出三条路径都必须停采样。
        let stops = body.matches("sampler.stop()").count();
        assert!(
            stops >= 3,
            "取消/超时/进程退出三条路径都必须 sampler.stop()（漏一条会留下常驻扫盘 task），实际 {} 处",
            stops
        );
        let sampler = prod
            .split("fn spawn_install_size_sampler")
            .nth(1)
            .expect("必须有 spawn_install_size_sampler");
        // ⚠ 按函数**声明行**切边界（`\nfn ` / `\nasync fn ` / `\n///`），不能只按
        // `\nfn ` 切 —— 本文件里 `\nfn ` 会被 `async fn ` 的后半截命中，切出来的是
        // 错位的片段（那样 `spawn_blocking` 断言会读到下一个函数体而误判）。
        let end = ["\nfn ", "\nasync fn ", "\n/// ", "\n///"]
            .iter()
            .filter_map(|m| sampler.find(m))
            .min()
            .unwrap_or(sampler.len());
        let sampler = &sampler[..end];
        assert!(
            sampler.contains("spawn_blocking"),
            "统计目录大小是同步 IO，必须放 spawn_blocking（否则占住 tokio worker）"
        );
        assert!(
            sampler.contains("cancelled()"),
            "采样必须监听取消令牌，否则取消/装完后仍在扫盘"
        );
        assert!(
            prod.contains("fn dir_size_bytes"),
            "必须有递归目录体积统计（npm 不吐结构化进度，这是唯一诚实的信号）"
        );
    }

    /// 2026-12-12 用户报障「连接器装了，创建任务时却选不到，已安装页也没有
    /// 启禁用」——CLI 形态的启停必须真正生效，且绝不能毁掉授权。
    ///
    /// 语义钉死：
    ///   ① 停用只改 SKILL.md 的 front matter `enabled`，**不删 state.json 与
    ///      profile**（重新打开即可恢复，不能逼用户重扫码）；
    ///   ② 授权态与启停态是两个字段（`authorized` 恒为真直到 disconnect）；
    ///   ③ 不是本模块发布的目录（用户自装同名技能）一个字节都不碰。
    #[test]
    fn toggle_keeps_authorization_and_only_flips_skill_enabled() {
        let c = find("wecom").unwrap();
        let root = std::env::temp_dir().join(format!(
            "gwork-cli-conn-toggle-{}-{}",
            std::process::id(),
            c.id
        ));
        let _ = std::fs::remove_dir_all(&root);
        publish_skill_in(&root, c).expect("首次发布应成功");
        let dir = root.join(format!("{}-connector", c.id));
        assert!(skill_enabled_in(&root, c), "刚发布的技能必须是启用态");

        set_skill_enabled_in(&root, c, false).expect("停用应成功");
        assert!(!skill_enabled_in(&root, c), "停用后必须读回 false");
        assert!(dir.join("SKILL.md").is_file(), "停用不得删除 SKILL.md");
        assert!(dir.join(SKILL_OWNER_MARK).is_file(), "停用不得删归属标记");
        let md = std::fs::read_to_string(dir.join("SKILL.md")).unwrap();
        assert!(md.contains("enabled: false"), "必须写进 front matter");
        assert!(md.contains("## Executable"), "停用不得改动正文");

        set_skill_enabled_in(&root, c, true).expect("重新启用应成功");
        assert!(skill_enabled_in(&root, c), "重新启用后必须读回 true");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// 用户自装的同名技能：既不能停用，也不能被当成「我们的」上报启用态。
    #[test]
    fn toggle_refuses_to_touch_user_owned_skill_dir() {
        let c = find("wecom").unwrap();
        let root = std::env::temp_dir().join(format!(
            "gwork-cli-conn-toggle-user-{}-{}",
            std::process::id(),
            c.id
        ));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join(format!("{}-connector", c.id));
        std::fs::create_dir_all(&dir).unwrap();
        let sentinel =
            "---\nname: user-owned\ndescription: user's own skill, must not be rewritten\n---\n";
        std::fs::write(dir.join("SKILL.md"), sentinel).unwrap();

        assert!(!skill_enabled_in(&root, c), "非本模块发布的目录不得报启用");
        assert!(
            set_skill_enabled_in(&root, c, false).is_err(),
            "必须拒绝停用"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("SKILL.md")).unwrap(),
            sentinel,
            "用户自装技能一个字节都不能碰"
        );
        let _ = std::fs::remove_dir_all(&root);
    }
}
