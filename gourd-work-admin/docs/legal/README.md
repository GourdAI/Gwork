# 协议正文与上线指引

本目录存放两份协议的**定稿正文**，用于填入后台配置项并在移动端 / 网页端展示。

| 文件 | 后台配置项 | 落库键 | 匿名接口 |
| --- | --- | --- | --- |
| `user-agreement.md` | 系统设置 → 站点与品牌 → 系统信息 → **用户协议** | `legal.user_agreement` | `GET /api/user-agreement` |
| `privacy-policy.md` | 系统设置 → 站点与品牌 → 系统信息 → **隐私政策** | `legal.privacy_policy` | `GET /api/privacy-policy` |

## 上线步骤

1. 打开两份正文，**把全部 `【…】` 占位符替换为真实信息**（清单见下）。不得留空上线。
2. 全文用 Markdown 语法书写即可，**不要**在正文开头加 `>` 引用块说明、代码围栏或 HTML 注释——移动端会把它们当正文渲染出来。
3. 登录后台 → 系统管理 → 站点与品牌 → 系统信息，把正文**整段粘贴**进对应输入框 → 保存更改。
4. 等待后台配置同步（默认每 60 秒一次，`SYNC_FREQUENCY` 可调）后验证：

   ```bash
   curl https://www.gourdwork.com/api/user-agreement
   curl https://www.gourdwork.com/api/privacy-policy
   curl https://www.gourdwork.com/api/status   # user_agreement_enabled / privacy_policy_enabled 应为 true
   ```

5. 移动端：登录页底部两个协议名可点击，进入 `pages/legal` 页按 Markdown 渲染。

## 占位符清单（必须由运营/法务填写）

| 占位符 | 出现位置 | 说明 |
| --- | --- | --- |
| `【运营者姓名/名称】` | 两份协议主体条款、联系方式、结尾 | 个人运营，填你的姓名 |
| `【联系地址】` | 两份协议联系方式 | 联系地址 |
| `【运营者住所地有管辖权的人民法院】` | 两份协议争议解决 | 管辖法院 |
| `【2026 年 __ 月 __ 日】` | 两份协议版本行 | 生效日期 |

已填入的固定值：联系邮箱 `gourdai@163.com`（两份协议共 5 处）；日志可查询范围 365 天、权利请求答复 15 个工作日。

## 已按实测事实写准的内容（改动前请先核实现状）

- **中转内容不落库**：后台 `controller/gwork.go` + `service/gwork_hub.go` 的设备中转只在内存里转发信封（`RouteReq`/`RouteRes`/`BroadcastFrame`），无任何落库或写日志调用；会话数据存在用户自己的桌面设备上。中转只落库设备元数据（`model/gwork_device.go`：设备标识、名称、平台、版本、最后在线时间）。
- **文本类模型调用记录不含正文**：`model/log.go` 的 `Log` 结构与 `service/text_quota.go` 的 `extraContent` 只记模型名、token 数、耗时、渠道、IP 等元数据。
- **但有两处例外，正文已如实写入**：
  - 调试模式（`DEBUG=true`）下 `relay/compatible_handler.go`、`relay/channel/*/relay-*.go` 会把完整请求体与上游响应体写进日志文件；非调试模式出错时 `service/error.go` 会记录 ≤2048 字符的响应片段（`common/str.go` `LocalLogContentLimit`）。
  - 绘图任务（Midjourney）会把 prompt 落库（`model/midjourney.go` 的 `Prompt`/`PromptEn`，`Insert()` 写库）；生产 `enable_drawing=true`。
- **联网检索不走后台**：桌面内核 `core/src/tools/web.rs` 直接请求 bing / so360 / sogou / duckduckgo / `r.jina.ai` / `mcp.exa.ai`，检索词与目标网址会发给这些服务。
- **注销是软删除且范围有限**：`model/user.go` 的 `delete()` 事务只删 `users`（软删，`DeletedAt`）与 `user_access_tokens`（硬删），并撤销全部会话；`logs`/`audit_logs`/`topups`/`gwork_devices`/`tokens` 不删除。隐私政策第六章已按此写明。
- **日志无自动保留期**：`log_setting.max_range_days=365` 只是「用户可查询/导出的时间跨度上限」（`controller/log.go` `limitLogTimeRange`），不是保留期限；清理需 root 手动触发 `POST /api/system-task/log-cleanup`。审计日志明确独立保留、无 TTL（`model/audit_log.go`）。登录会话 revoked 行保留 7 天（`DefaultUserSessionRevokedRetentionDays`）。
- **权限**：移动端 `manifest.json` 声明 `RECORD_AUDIO`、`CAMERA`，`gwork-notify` 插件自带 `POST_NOTIFICATIONS`；相册走系统选择器，不申请存储权限。
- **语音识别**：走设备系统引擎（`uni_modules/gwork-speech`），无第三方语音 SDK，不自行采集上传音频。
- **额度**：生产 `quota_display_type=USD`，移动端「我的 → 积分」读 `quota_display`；移动端无充值入口，充值在网页端个人中心。
- **注销账号**：网页端「个人中心 → 安全设置」有自助注销（`DELETE /api/user/self`，需 `X-Security-Proof` 身份核验）；移动端与桌面端**均无**入口。
- **第三方统计**：当前未注入。`main.go` 的 `InjectUmamiAnalytics` / `InjectGoogleAnalytics` 仅在设置 `UMAMI_WEBSITE_ID` / `GOOGLE_ANALYTICS_ID` 环境变量时生效，生产前端产物中为注释占位。隐私政策 2.3 已按「当前不嵌入」表述。

## 已知合规缺口（需运营侧补齐，代码无法代替）

1. **ICP 备案与公安联网备案**：官网底部 `footer_html` 为空，页面未展示备案号；`gourdwork.com` 解析含中国大陆节点（阿里云杭州），境内提供服务需完成备案并在页面底部展示。个人主体可备案个人性质网站，但不得涉及经营性业务。
2. **跨境传输**：`gourdwork.com` 同时解析到中国大陆与香港（华为云、阿里云国际）节点；官方模型服务的上游供应商部分位于境外。隐私政策 3.3 已按「可能出境」表述，若大陆用户数据实际落在境外节点，需按《个人信息保护法》履行跨境合规程序。
3. **协议仅中文版**：产品支持 12 种语言，但协议正文只有中文，境外用户需自行翻译。
4. **移动端无注销入口**：隐私政策第六章已如实写明注销需在网页端办理。
5. **个人主体限制**：个人运营无法开具发票、无法签约企业客户；若后续有商业化计划，需先设立公司主体并同步更新两份协议。

## 变更要求

协议内容变更后必须同步更新**版本号**与**生效日期**，并重新取得用户同意（网页端 `legal-consent` 组件与移动端登录页勾选框均依据 `/api/status` 的 `*_enabled` 开关展示）。
