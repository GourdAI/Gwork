//! `mcp::featured` — 内置精选连接器目录（远程 MCP + OAuth/扫码授权）。
//!
//! # 为什么是硬编码静态表，而不是后台配置
//!
//! 用户拍板（2026-12）：精选不走后台 JSON 配置，跟内核一起发版。每条只存
//! **非密钥元数据**：MCP 服务 URL、展示名/图标/描述。授权服务器一律由
//! 标准 RFC 9728 PRM 发现（`mcp::auth::AuthManager::start`），本表不硬编码。
//! 凭据永远由 `mcp::auth::CredentialVault` 在授权后本地保管，本模块不涉及。
//!
//! # 体积
//!
//! 整张表是编译期常量，几十行字符串；**不打包任何运行时、二进制、npm 包**。
//! 与 veryclaw 的「厂商 CLI 连接器」（点击时 npm install 厂商 CLI）不同，
//! 这里全部是远程 MCP 服务，连接 = 一个 HTTPS URL + 标准 MCP OAuth，
//! 安装包零增量，用户磁盘零增量。
//!
//! # 与市场链路的关系
//!
//! 本模块只负责**产出与魔搭同形状的列表/详情 JSON**（`server_config[0].mcpServers`
//! + `auth` 声明 + `env_supported` 判定所需字段），`server::mcp_market_api` 的
//! `normalize_server_config → attach_catalog_meta → preflight → mcp_server_add`
//! 链路对精选条目**一字不改**地复用；前端 `install()` → `/auth/state` →
//! `authQrModal` / 浏览器 OAuth 也完全是同一条管线。
//!
//! # 加一个精选连接器 = 改这一张表
//!
//! 在 [`FEATURED`] 里加一条 [`FeaturedConnector`]，并在 i18n 语言包里加
//! `settings.mcp.market.source_featured` 之外的展示文案（本表的 `name_zh` /
//! `desc_zh` / `name_en` / `desc_en` 直接内置，不走 i18n——它们是**目录数据**，
//! 与魔搭条目的 `chinese_name`/`locales` 同性质，不是 UI 文案）。

use serde_json::{json, Value};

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

pub fn categories() -> Value {
    json!([
        {"key": "", "nameZh": "全部", "name": "All"},
        {"key": "office", "nameZh": "办公", "name": "Productivity"},
        {"key": "dev", "nameZh": "研发", "name": "Development"},
        {"key": "data", "nameZh": "商业数据", "name": "Business Data"},
        {"key": "creative", "nameZh": "创作", "name": "Creative"},
    ])
}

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
        logo_url: "",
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
        logo_url: "",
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
        logo_url: "",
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
        logo_url: "",
        docs_url: "https://www.teambition.com/",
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
        logo_url: "",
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
        logo_url: "",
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
        logo_url: "",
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
        logo_url: "",
        docs_url: "https://klingai.com/",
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

/// 列表（与魔搭 `servers()` 返回的 data 同形状）。精选条目总数很少，
/// 不分页上游：`page/pageSize` 只做切片，`total_count` 是过滤后的真实总数，
/// 前端 `hasMorePages()` 对非魔搭源按 `items.length < total` 判定。
pub fn servers(search: &str, category: &str, page: i64, page_size: i64) -> Value {
    let filtered: Vec<&FeaturedConnector> = FEATURED
        .iter()
        .filter(|c| match_category(c, category) && match_search(c, search))
        .collect();
    let total = filtered.len() as i64;
    let page = page.max(1);
    let page_size = if page_size <= 0 { 20 } else { page_size };
    let start = ((page - 1) * page_size) as usize;
    let items: Vec<Value> = filtered
        .iter()
        .skip(start)
        .take(page_size as usize)
        .map(|c| c.list_item())
        .collect();
    json!({"mcp_server_list": items, "total_count": total})
}

/// 详情。`id` 可以带 `featured:` 前缀（市场链路传入）或不带。
pub fn detail(id: &str) -> Option<Value> {
    let bare = id.trim().strip_prefix("featured:").unwrap_or(id.trim());
    FEATURED.iter().find(|c| c.id == bare).map(|c| c.detail())
}

#[cfg(test)]
mod tests {
    use super::*;


    #[test]
    fn list_and_detail_shapes_match_market_contract() {
        let list = servers("", "", 1, 20);
        assert_eq!(list["total_count"], json!(FEATURED.len() as i64));
        let first = &list["mcp_server_list"][0];
        // 前端 cards()/showDetail 读取的字段全部存在且类型正确。
        assert!(first["id"].as_str().unwrap().starts_with("featured:"));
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
        assert_eq!(p1["total_count"], json!(FEATURED.len() as i64));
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
        assert_eq!(servers("", "", 0, 0)["mcp_server_list"].as_array().unwrap().len(), FEATURED.len());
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
        assert_eq!(servers("no-such-connector", "", 1, 20)["total_count"], json!(0));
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
            assert!(names.insert(c.server_name), "duplicate server_name {}", c.server_name);
            assert!(c.url.starts_with("https://"), "{} url must be https", c.id);
            assert!(cat_keys.contains(&c.category), "{} unknown category {}", c.id, c.category);
            assert!(!c.name_zh.is_empty() && !c.name_en.is_empty(), "{} needs names", c.id);
            assert!(!c.desc_zh.is_empty() && !c.desc_en.is_empty(), "{} needs descriptions", c.id);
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
            assert!(auth.get("authorizationServerIssuer").is_none(), "{} 不得硬编码 issuer", c.id);
            assert!(auth.get("clientSecret").is_none(), "{} 不得携带密钥", c.id);
            for (k, v) in auth.as_object().unwrap() {
                assert!(
                    matches!(k.as_str(), "authType" | "authQrModal" | "tokenLabel" | "clientId" | "scopes"),
                    "{}: auth 声明出现未预期字段 {} = {}",
                    c.id,
                    k,
                    v
                );
            }
        }
    }

    /// 防死键：精选页复用市场页的 i18n 键；`source_featured` 是唯一新增键，
    /// 由 app-skills.js 的 `settings.mcp.market.source_` + src 拼出。
    #[test]
    fn source_featured_is_a_market_source_constant() {
        use crate::server::mcp_market_api as api;
        assert_eq!(api::SOURCE_FEATURED, "featured");
        assert_eq!(api::normalize_source(None), api::SOURCE_MODELSCOPE);
        assert_eq!(api::normalize_source(Some("nonsense")), api::SOURCE_MODELSCOPE);
        assert_eq!(api::normalize_source(Some(" featured ")), api::SOURCE_FEATURED);
        assert_eq!(api::source_of_id("featured:linear"), api::SOURCE_FEATURED);
        assert_eq!(api::source_of_id("linear"), api::SOURCE_MODELSCOPE);
        // 其他源的前缀判定不受影响。
        assert_eq!(api::source_of_id("tencent:1"), api::SOURCE_TENCENT);
        assert_eq!(api::source_of_id("smithery:x"), api::SOURCE_SMITHERY);
    }
}
