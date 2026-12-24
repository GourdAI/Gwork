package controller

import (
	"compress/flate"
	"io"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/service"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

// GWork device relay (see .gwork/mobile-link/PROTOCOL.md v1). REST endpoints
// sit behind middleware.UserAuth; both websocket endpoints authenticate the
// query access token before upgrading, because H5 clients cannot set headers.

const (
	gworkReadTimeout  = 60 * time.Second // §2.4: no frame for 60s means dead
	gworkPingInterval = 25 * time.Second // §2.4: protocol-level ping every 25s
	gworkWriteTimeout = 10 * time.Second
	// Upper bound for the size-scaled write deadline (see
	// gworkWriteDeadlineFor): a stuck peer must still be cut, just not after
	// 10s when the frame it is waiting for is legitimately several MB.
	gworkMaxWriteTimeout = 90 * time.Second
	// v1.1: /web/chat/input carries inline base64 attachments (<=12MB encoded),
	// so the frame cap moved from 4MB to 16MB. Keep in sync with the desktop
	// device_link read limit and PROTOCOL.md §2.1.
	gworkMaxFrameSize = 16 << 20
)

// gworkPathWhitelist is the exact-match kernel path allowlist of protocol
// §2.1. Query strings are carried separately and never part of the match.
var gworkPathWhitelist = []string{
	"/web/chat/meta",
	"/web/chat/sessions",
	"/web/chat/messages",
	"/web/chat/replay",
	"/web/chat/input",
	"/web/chat/interrupt",
	// v1.3: 后台任务面板的行级「终止」按钮。与 interrupt（取消整轮 run）不同，
	// 它只取消单个 bg-xxxx / task-xxxx 的子 token；内核侧按 owner 会话校验归属，
	// 这里的 sessionId 就是转发上下文里的那个，移动端无法替别的会话杀任务。
	"/web/chat/bg/kill",
	"/web/chat/models",
	"/web/chat/models/select",
	"/web/chat/thinking/select",
	"/web/chat/context/select",
	"/web/chat/access/select",
	"/web/chat/todos",
	"/web/chat/pendingQuestion",
	"/web/chat/sessions/delete",
	"/web/chat/sessions/rename",
	"/web/chat/projects",
	// v1.1: skills / connectors pickers and attachment thumbnail echo.
	// attachment/upload is deliberately absent: multipart cannot cross the
	// string envelope; mobile attachments ride inline in /web/chat/input.
	"/web/chat/mcp/select",
	"/web/chat/attachment/meta",
	// 电脑控制（Computer Use）会话级开关。内核侧路由早已存在
	// （POST /web/chat/computer/select），此前不在白名单里 → 移动端请求在后台就被 403，
	// 表现为「手机上根本选不了电脑控制」。与 access/select 同级：账号 token 即授权凭据，
	// 放行的只有「开关」本身，没有任何能直接驱动键鼠的端点（截图/输入注入只能由
	// 内核工具调用发起，且受 ToolGate::computer_allowed 双端门控）。
	// 设备侧 device_link.rs 的 ALLOWED_PATHS 必须同步增删。
	"/web/chat/computer/select",
	// v1.2: 会话产物流（对话「全部产物」弹层 = 桌面任务监控「产出」区同源）。
	// changes/session 跨该会话全部 run 合并出「至今改过哪些文件」，是只读查询；
	// 移动端不再使用演示数据，必须能真取到 PC 端的产物账本。
	// 刻意不含 changes/undo/* 与 changes/reapply/*（写操作，移动端不提供入口）。
	// 也刻意不含 filer/raw：字节流端点过不了字符串信封，且上限 50MB，放行只有风险；
	// 移动端详情对图片走「请在桌面端查看」。
	// 注意：filer/read 与 changes/session 的 `root` 参数在**设备侧**另有一道注册校验
	// （device_link.rs 的 ROOT_SCOPED_PATHS），后台看不到 PC 的 projects.json，
	// 无法在此判断，故这里是「放行 + 设备侧收口」而非唯一防线。
	"/web/chat/changes/session",
	"/web/chat/filer/read",
	"/web/settings/skills/installed",
	"/web/settings/mcp/servers",
	// ── 定时任务（Scheduled）────────────────────────────────────────────────────
	// 任务本身是全局的，sessionId 仅作内核合法性校验。设备侧（device_link.rs 的
	// ALLOWED_PATHS）另有一道同名单闸门，两端必须同步增删。
	// 2026-12-13：移动端「新建定时任务」上线，放行 scheduled/add。
	// 2026-12-20：移动端定时任务卡片菜单补齐「编辑 / 启用·停用」，编辑走 scheduled/update。
	// 与设备侧 ALLOWED_PATHS 同步增删（两端名单必须一致，否则 403 在任一端都拦）。
	//
	// 【2026-12 改名契约】内核路由已从 /web/chat/loop/* 改成 /web/chat/scheduled/*。
	// 这份白名单曾漏改：内核已无 loop 路由、这里又仍只放行 loop → 网页端定时任务
	// 每一个请求都先被这里 403 拦掉，整块功能在网页端不可用。改路由名时必须同步这里。
	"/web/chat/scheduled/list",
	"/web/chat/scheduled/add",
	"/web/chat/scheduled/update",
	"/web/chat/scheduled/toggle",
	"/web/chat/scheduled/remove",
	"/web/chat/scheduled/trigger",
	// 2026-12-17：移动端定时任务页的「运行记录」（历史索引 + 本次执行详情）。
	// 与设备侧 ALLOWED_PATHS 同步增删：均为只读 JSON，taskId 由内核校验存在性、
	// runId 经净化，无写操作、无任意路径读取。
	"/web/chat/scheduled/history",
	"/web/chat/scheduled/run",
	// ── 技能市场（发现页 → 技能页）──────────────────────────────────────────
	// 市场类 GET 都是只读代理（内核代抓上游，移动端不直连外网市场）；
	// 安装/卸载/启停语义与桌面端「技能管理」一致（装到全局 ~/.gwork/skills）。
	"/web/settings/skills/markets",
	"/web/settings/skills/proxy",
	"/web/settings/skills/detail",
	"/web/settings/skills/categories",
	"/web/settings/skills/install",
	"/web/settings/skills/uninstall",
	"/web/settings/skills/toggle",
	// icon 是字节流端点，转发链路只回字符串信封（图片字节经 UTS 字符串会乱码），
	// 但语义是无副作用的只读代理（内核 fetch_icon 逐跳校验非私网地址），
	// 与设备侧 device_link.rs 的放行口径保持一致。
	"/web/settings/skills/icon",
	// ── 连接器市场（发现页 → 连接器页）──────────────────────────────────────
	// CLI 形态（企微/钉钉/飞书）刻意不含 connect/auth/*：扫码授权是桌面端原生流程。
	"/web/settings/mcp/market/servers",
	"/web/settings/mcp/market/detail",
	"/web/settings/mcp/market/categories",
	"/web/settings/mcp/market/install",
	"/web/settings/mcp/cli/list",
	"/web/settings/mcp/cli/toggle",
	"/web/settings/mcp/servers/toggle",
	"/web/settings/mcp/servers/remove",
	// ── 连接器授权配置（移动端「连接器详情 → 授权」）────────────────────────
	// 与设备侧 device_link.rs 逐条同步：token 型连接器填接口令牌、OAuth 型
	// 起授权会话并轮询、清除凭据。凭据只落桌面端本机凭据库，响应不含 token 值。
	"/web/settings/mcp/auth/state",
	"/web/settings/mcp/auth/start",
	"/web/settings/mcp/auth/device/start",
	"/web/settings/mcp/auth/status",
	"/web/settings/mcp/auth/cancel",
	"/web/settings/mcp/auth/token",
	"/web/settings/mcp/auth/clear",
}

// gworkUpgrader upgrades both relay websockets (desktop device link, mobile
// link). Compression is negotiated per RFC 7692 (permessage-deflate): a client
// that does not offer the extension gets a plain connection, so this is a
// transparent win for the mobile leg, which is the weak-network bottleneck.
// The replay answer of a long session is a multi-MB JSON envelope of
// repetitive `sessionId`/`eventSeq`/`phase` keys and compresses very well
// (a synthetic 40-round stream: rounds=4 page 161 KB -> 3 KB at level 1;
// real streams are less repetitive — expect roughly 5-10x, measure in
// production). tokio-tungstenite 0.24 `connect_async` does not offer the
// extension, so the desktop leg stays uncompressed — it is a server-grade
// link and not the bottleneck. Whether uni-app's native connectSocket
// negotiates the extension must be confirmed on a real device.
//
// BestSpeed rather than DefaultCompression: the relay is per-connection and
// a 16 MB frame must not pin a server core for hundreds of milliseconds
// when a mobile client is already waiting on a slow link. On the same
// fixture level 1 vs level 6 differ by ~1.6x in output but ~4x in CPU.
//
// ── Inbound bound (code review 2026-11-30) ──
// gorilla's SetReadLimit is enforced on the *compressed* payload
// (`advanceFrame` sums frame-header lengths into readLength); the inflater
// then streams into ReadMessage's buffer with no ceiling, so a small
// compressed frame could inflate without bound. Both read loops therefore
// go through readGworkMessage, which caps the *decompressed* message at
// gworkMaxFrameSize + 1 bytes (the +1 lets us tell "exactly at the cap"
// from "over the cap"). The 16 MB frame cap and the 12 MB attachment
// budget keep their meaning: an attachment that fitted in 16 MB of JSON
// before still fits, because the device leg negotiates no compression.
var gworkUpgrader = websocket.Upgrader{
	HandshakeTimeout:  15 * time.Second,
	CheckOrigin:       validGworkOrigin,
	EnableCompression: true,
}

// setGworkCompressionLevel applies the BestSpeed policy to an upgraded
// connection. It must be called after Upgrade: gorilla/websocket v1.5.3 has no
// Upgrader.CompressionLevel field, the level is per-connection.
func setGworkCompressionLevel(ws *websocket.Conn) {
	_ = ws.SetCompressionLevel(flate.BestSpeed)
}

type gworkDeviceView struct {
	DeviceId   string `json:"deviceId"`
	Name       string `json:"name"`
	Platform   string `json:"platform"`
	Online     bool   `json:"online"`
	LastSeen   int64  `json:"lastSeen"`
	AppVersion string `json:"appVersion"`
}

func GetGworkDevices(c *gin.Context) {
	userId := c.GetInt("id")
	devices, err := model.ListGworkDevices(userId)
	if err != nil {
		common.SysError(common.LogText("gwork: failed to list devices (user=%d): %v", userId, err))
		common.ApiErrorMsg(c, "failed to list devices")
		return
	}
	views := make([]gworkDeviceView, 0, len(devices))
	for _, device := range devices {
		views = append(views, gworkDeviceView{
			DeviceId:   device.DeviceId,
			Name:       device.Name,
			Platform:   device.Platform,
			Online:     service.DefaultGworkHub.IsDeviceOnline(userId, device.DeviceId),
			LastSeen:   device.LastSeen,
			AppVersion: device.AppVersion,
		})
	}
	common.ApiSuccess(c, views)
}

func DeleteGworkDevice(c *gin.Context) {
	userId := c.GetInt("id")
	deviceId := c.Param("deviceId")
	if !validGworkDeviceId(deviceId) {
		common.ApiErrorMsg(c, "invalid deviceId")
		return
	}
	if service.DefaultGworkHub.IsDeviceOnline(userId, deviceId) {
		common.ApiErrorStatus(c, http.StatusOK, common.NewMessage("The device is online; disconnect it before deleting"), gin.H{"code": "DEVICE_ONLINE"})
		return
	}
	if err := model.DeleteGworkDevice(userId, deviceId); err != nil {
		common.SysError(common.LogText("gwork: failed to delete device (user=%d device=%s): %v", userId, deviceId, err))
		common.ApiErrorMsg(c, "failed to delete device")
		return
	}
	common.ApiSuccess(c, nil)
}

// validGworkDeviceId enforces the protocol deviceId shape: 1..64 chars of
// [a-zA-Z0-9-_].
func validGworkDeviceId(deviceId string) bool {
	if deviceId == "" || len(deviceId) > 64 {
		return false
	}
	for _, r := range deviceId {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

// authenticateGworkWs validates the query access token exactly like the
// dashboard middleware (ParseDashboardAccessToken + ValidateLoginSession).
// Only internal session JWTs are accepted; PATs and relay keys are refused.
// On failure it has already written the 401 JSON envelope.
func authenticateGworkWs(c *gin.Context) (int, bool) {
	raw := strings.TrimSpace(c.Query("token"))
	identity, internal, err := service.ParseDashboardAccessToken(raw)
	if !internal || err != nil {
		common.ApiErrorStatus(c, http.StatusUnauthorized, common.NewMessage("Unauthorized, invalid access token"), gin.H{"code": "AUTH_UNAUTHORIZED"})
		return 0, false
	}
	if _, _, err := service.ValidateLoginSession(identity); err != nil {
		common.ApiErrorStatus(c, http.StatusUnauthorized, common.NewMessage("Unauthorized, not logged in and no access token provided"), gin.H{"code": "AUTH_SESSION_REVOKED"})
		return 0, false
	}
	return identity.UserID, true
}

// gworkWriteDeadlineFor scales the per-frame write deadline with the payload
// size. A flat 10s is fine for control frames but not for a multi-MB replay
// answer: on a weak mobile link a 7MB res legitimately needs longer than 10s,
// and missing the deadline tore the whole link down (every in-flight request
// rejected, 15s of reconnect backoff on the phone, first screen re-fetched).
// The floor stays 10s for small frames; large frames get one extra second per
// 64KB (≈64KB/s floor) and are capped at gworkMaxWriteTimeout so a dead peer
// still gets cut.
func gworkWriteDeadlineFor(size int) time.Time {
	deadline := gworkWriteTimeout + time.Duration(size/65536)*time.Second
	if deadline > gworkMaxWriteTimeout {
		deadline = gworkMaxWriteTimeout
	}
	return time.Now().Add(deadline)
}

// gworkWritePump is the sole writer goroutine of one websocket: queued text
// frames plus a 25s protocol-level ping, honoring gorilla's single-writer
// rule. When conn is closed (hub kick, device offline, buffer overflow) it
// flushes what is already queued, sends the requested close frame and closes
// the socket, which unblocks the read loop.
func gworkWritePump(ws *websocket.Conn, conn *service.GworkLinkConn) {
	ticker := time.NewTicker(gworkPingInterval)
	defer ticker.Stop()
	defer ws.Close()
	writeText := func(payload []byte) bool {
		_ = ws.SetWriteDeadline(gworkWriteDeadlineFor(len(payload)))
		return ws.WriteMessage(websocket.TextMessage, payload) == nil
	}
	for {
		select {
		case payload := <-conn.Outbound():
			if !writeText(payload) {
				return
			}
		case <-ticker.C:
			_ = ws.SetWriteDeadline(time.Now().Add(gworkWriteTimeout))
			if err := ws.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		case <-conn.Done():
			// Give queued payloads (e.g. the device_offline notice sent right
			// before Close) a brief drain window so they precede the close
			// frame. The window only bounds idle waiting: as long as payloads
			// keep flowing we keep writing; a stuck peer is cut off by the
			// write deadline anyway.
			drainIdle := time.NewTimer(200 * time.Millisecond)
			defer drainIdle.Stop()
			for {
				select {
				case payload := <-conn.Outbound():
					if !writeText(payload) {
						return
					}
				case <-drainIdle.C:
					_ = ws.SetWriteDeadline(time.Now().Add(gworkWriteTimeout))
					_ = ws.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(conn.CloseCode(), conn.CloseReason()))
					return
				}
			}
		}
	}
}

// gworkEnvelopeHead is the only part of an inbound envelope the relay needs to
// route it. Decoding into it lets the JSON engine skip `body` / `bodyGz` /
// `payload` instead of materialising them: a replay `res` is several MB and is
// forwarded byte-for-byte, so decoding it into a map[string]any just to read
// `type` / `reqId` was pure CPU + GC on the read loop (and it head-of-line
// blocked every frame queued behind it).
type gworkEnvelopeHead struct {
	Type  string `json:"type"`
	ReqId string `json:"reqId"`
	Path  string `json:"path"`
	From  string `json:"from"`
	// hasFrom is not decoded from JSON: the fallback below sets it when the
	// frame carries a `from` member of a non-string type, so the caller can
	// still take the overwrite path instead of injecting a duplicate key.
	hasFrom bool
}

// decodeGworkHead reads the routing fields of one envelope.
//
// 【为什么不能只解结构体】结构体解码在字段类型不匹配时整帧报错（实测：
// `{"type":"frame","reqId":{"a":1}}` → "cannot unmarshal object into Go struct
// field"），而旧实现解 map[string]any 对任何合法 JSON 对象都成功。直接 `continue`
// 会把这类帧**静默丢弃**：设备的 frame 不再广播（手机缺帧），手机的 req 不再回 403
// 而是干等 36s 超时——正是「打开会话一直转圈」的形态。因此结构体失败时回落到
// map 解码 + 类型断言，行为与优化前逐字节一致；只有两条路都失败（根本不是 JSON）
// 才丢弃。
func decodeGworkHead(data []byte) (gworkEnvelopeHead, bool) {
	var head gworkEnvelopeHead
	if common.Unmarshal(data, &head) == nil {
		return head, true
	}
	var envelope map[string]any
	if common.Unmarshal(data, &envelope) != nil {
		return head, false
	}
	head.Type, _ = envelope["type"].(string)
	head.ReqId, _ = envelope["reqId"].(string)
	head.Path, _ = envelope["path"].(string)
	head.From, _ = envelope["from"].(string)
	_, head.hasFrom = envelope["from"]
	return head, true
}

// injectGworkFrom returns data with a `"from":"<mobileId>"` member added,
// without decoding and re-encoding the envelope. /web/chat/input carries up to
// 12MB of inline base64 attachments, and the old decode → set → encode round
// trip held three copies of that body on the read loop. The head decode has
// already proven the frame is JSON; only an object can take a member, and an
// empty object needs no trailing comma.
func injectGworkFrom(data []byte, mobileId string) ([]byte, bool) {
	start := 0
	for start < len(data) && isGworkJSONSpace(data[start]) {
		start++
	}
	if start >= len(data) || data[start] != '{' {
		return nil, false
	}
	rest := start + 1
	for rest < len(data) && isGworkJSONSpace(data[rest]) {
		rest++
	}
	quoted := strconv.Quote(mobileId)
	if rest < len(data) && data[rest] == '}' {
		// `{}` (or `{ }`): a member with no comma.
		out := make([]byte, 0, len(data)+len(quoted)+8)
		out = append(out, data[:start+1]...)
		out = append(out, `"from":`...)
		out = append(out, quoted...)
		out = append(out, data[rest:]...)
		return out, true
	}
	out := make([]byte, 0, len(data)+len(quoted)+9)
	out = append(out, data[:start+1]...)
	out = append(out, `"from":`...)
	out = append(out, quoted...)
	out = append(out, ',')
	out = append(out, data[start+1:]...)
	return out, true
}

func isGworkJSONSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r'
}

// readGworkMessage reads one inbound message with a hard bound on the
// *decompressed* size. SetReadLimit only sees compressed frame bytes once
// permessage-deflate is negotiated (see gworkUpgrader), so the bound is
// re-applied here on the inflated stream. Over the cap the connection is
// cut by the caller (any read error terminates the read loop), which also
// stops a peer that keeps streaming into an inflater.
func readGworkMessage(ws *websocket.Conn) ([]byte, error) {
	_, r, err := ws.NextReader()
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(io.LimitReader(r, gworkMaxFrameSize+1))
	if err != nil {
		return nil, err
	}
	if len(data) > gworkMaxFrameSize {
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseMessageTooBig, ""), time.Now().Add(gworkWriteTimeout))
		return nil, websocket.ErrReadLimit
	}
	return data, nil
}

// armGworkReadSide installs the 60s idle deadline, refreshed on any inbound
// frame, and answers protocol-level pings with a pong control frame.
func armGworkReadSide(ws *websocket.Conn, conn *service.GworkLinkConn) {
	ws.SetReadLimit(gworkMaxFrameSize)
	_ = ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
	ws.SetPongHandler(func(string) error {
		conn.Touch()
		return ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
	})
	ws.SetPingHandler(func(data string) error {
		conn.Touch()
		_ = ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
		return ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(gworkWriteTimeout))
	})
}

func GworkICE(c *gin.Context) {
	userId := c.GetInt("id")
	config, err := service.BuildGworkICEConfig(userId, time.Now())
	if err != nil {
		common.SysError(common.LogText("gwork: failed to create ICE configuration (user=%d): %v", userId, err))
		common.ApiErrorMsg(c, "failed to create ICE configuration")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.Header("Pragma", "no-cache")
	common.ApiSuccess(c, config)
}

func GworkDeviceLink(c *gin.Context) {
	userId, ok := authenticateGworkWs(c)
	if !ok {
		return
	}
	deviceId := c.Query("deviceId")
	if !validGworkDeviceId(deviceId) {
		common.ApiErrorStatus(c, http.StatusBadRequest, common.NewMessage("Invalid deviceId"), gin.H{"code": "INVALID_DEVICE_ID"})
		return
	}
	name := truncateGworkMeta(c.Query("name"), 128)
	platform := truncateGworkMeta(c.Query("platform"), 16)
	appVersion := truncateGworkMeta(c.Query("appVersion"), 64)

	ws, err := gworkUpgrader.Upgrade(c.Writer, c.Request, nil)
	if err != nil {
		return // Upgrade already answered the handshake failure
	}
	setGworkCompressionLevel(ws)
	conn := service.NewGworkLinkConn()
	hub := service.DefaultGworkHub
	// Register before the DB upsert: the upsert is a synchronous write, and
	// until it returns the device was invisible to the hub, so a phone that
	// connected inside that window got 404 DEVICE_OFFLINE and fell into its
	// reconnect backoff (1+2+4+8s). The DB row only carries name/platform for
	// the device list; routing has always been hub-memory.
	hub.RegisterDevice(userId, deviceId, conn)
	if err := model.UpsertGworkDevice(userId, deviceId, name, platform, appVersion); err != nil {
		// A DB hiccup must not take a healthy link down: the link is the
		// authoritative online state, and closing it here used to turn one
		// failed write into "device offline" + a phone-side reconnect storm.
		common.SysError(common.LogText("gwork: failed to upsert device (user=%d device=%s): %v", userId, deviceId, err))
	}
	defer hub.UnregisterDevice(userId, deviceId, conn)
	defer conn.Close(websocket.CloseNormalClosure, "")
	go gworkWritePump(ws, conn)
	armGworkReadSide(ws, conn)

	rtcConfig, err := service.BuildGworkICEConfig(userId, time.Now())
	if err != nil {
		common.SysError(common.LogText("gwork: failed to create device ICE configuration (user=%d device=%s): %v", userId, deviceId, err))
		rtcConfig = service.GworkICEConfig{ICEServers: []service.GworkICEServer{}}
	}
	rtcConfigMessage, marshalErr := common.Marshal(map[string]any{"type": "rtc_config", "config": rtcConfig})
	if marshalErr != nil || !conn.Send(rtcConfigMessage) {
		// TURN credentials are optional for a working STUN/WSS path. A full
		// outbound queue must not take down an otherwise authenticated device.
		common.SysError(common.LogText("gwork: failed to send device ICE configuration (user=%d device=%s)", userId, deviceId))
	}
	go func() {
		refreshAt := nextGworkICERefresh(rtcConfig, time.Now())
		if delay := time.Until(refreshAt); delay < time.Second {
			refreshAt = time.Now().Add(time.Second)
		}
		timer := time.NewTimer(time.Until(refreshAt))
		defer timer.Stop()
		for {
			select {
			case <-conn.Done():
				return
			case <-timer.C:
				refreshed, buildErr := service.BuildGworkICEConfig(userId, time.Now())
				if buildErr == nil {
					if message, marshalErr := common.Marshal(map[string]any{"type": "rtc_config", "config": refreshed}); marshalErr == nil && conn.Send(message) {
						refreshAt = nextGworkICERefresh(refreshed, time.Now())
					} else {
						refreshAt = time.Now().Add(time.Minute)
					}
				} else {
					common.SysError(common.LogText("gwork: failed to refresh device ICE configuration (user=%d device=%s): %v", userId, deviceId, buildErr))
					refreshAt = time.Now().Add(time.Minute)
				}
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				if delay := time.Until(refreshAt); delay < time.Second {
					refreshAt = time.Now().Add(time.Second)
				}
				timer.Reset(time.Until(refreshAt))
			}
		}
	}()

	for {
		data, err := readGworkMessage(ws)
		if err != nil {
			return
		}
		conn.Touch()
		_ = ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
		head, ok := decodeGworkHead(data)
		if !ok {
			continue
		}
		switch head.Type {
		case "ping":
			conn.Send([]byte(`{"type":"pong"}`))
		case "res":
			if head.ReqId != "" {
				hub.RouteRes(userId, deviceId, head.ReqId, data)
			}
		case "frame":
			hub.BroadcastFrame(userId, deviceId, data)
		case "rtc":
			signal, valid := decodeGworkRTCSignal(data, true, "")
			if !valid {
				conn.Close(websocket.ClosePolicyViolation, "invalid RTC signal")
				return
			}
			err := hub.RouteGworkRTCFromDevice(userId, deviceId, signal.PeerID, signal.SessionID, signal.Kind, signal.Envelope, time.Now())
			if err == service.ErrGworkRTCRateLimited {
				conn.Close(websocket.ClosePolicyViolation, "RTC signaling rate limit exceeded")
				return
			}
		default:
			// Unknown device frames are dropped: the backend is a router,
			// not a business peer (protocol §0).
		}
	}
}

func nextGworkICERefresh(config service.GworkICEConfig, now time.Time) time.Time {
	refreshAt := now.Add(30 * time.Minute)
	if config.ExpiresAt > 0 {
		refreshIn := time.Unix(config.ExpiresAt, 0).Sub(now) / 2
		if refreshIn > 0 && refreshIn < 30*time.Minute {
			refreshAt = now.Add(refreshIn)
		}
	}
	return refreshAt
}

func GworkLink(c *gin.Context) {
	userId, ok := authenticateGworkWs(c)
	if !ok {
		return
	}
	deviceId := c.Query("deviceId")
	if !validGworkDeviceId(deviceId) {
		common.ApiErrorStatus(c, http.StatusNotFound, common.NewMessage("Device not found"), gin.H{"code": "DEVICE_OFFLINE"})
		return
	}
	device, err := model.GetGworkDevice(userId, deviceId)
	if err != nil {
		common.SysError(common.LogText("gwork: failed to load device (user=%d device=%s): %v", userId, deviceId, err))
		common.ApiErrorMsg(c, "failed to load device")
		return
	}
	hub := service.DefaultGworkHub
	if device == nil || !hub.IsDeviceOnline(userId, deviceId) {
		common.ApiErrorStatus(c, http.StatusNotFound, common.NewMessage("Device is offline"), gin.H{"code": "DEVICE_OFFLINE"})
		return
	}

	ws, err := gworkUpgrader.Upgrade(c.Writer, c.Request, nil)
	if err != nil {
		return
	}
	setGworkCompressionLevel(ws)
	mobileId := "mob-" + uuid.NewString()[:8]
	conn := service.NewGworkLinkConn()
	if !hub.RegisterMobile(userId, deviceId, mobileId, conn) {
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseTryAgainLater, "mobile capacity exceeded or device offline"), time.Now().Add(gworkWriteTimeout))
		_ = ws.Close()
		return
	}
	defer hub.CloseRTCForMobile(userId, deviceId, mobileId, conn)
	defer hub.UnregisterMobile(userId, deviceId, mobileId, conn)
	defer conn.Close(websocket.CloseNormalClosure, "")
	go gworkWritePump(ws, conn)
	armGworkReadSide(ws, conn)

	rtcConfig, err := service.BuildGworkICEConfig(userId, time.Now())
	if err != nil {
		conn.Close(1011, "RTC configuration unavailable")
		return
	}
	ready, _ := common.Marshal(map[string]any{"type": "ready", "deviceId": deviceId, "name": device.Name, "peerId": mobileId, "rtc": rtcConfig})
	conn.Send(ready)

	for {
		data, err := readGworkMessage(ws)
		if err != nil {
			return
		}
		conn.Touch()
		_ = ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
		head, ok := decodeGworkHead(data)
		if !ok {
			continue
		}
		switch head.Type {
		case "ping":
			conn.Send([]byte(`{"type":"pong"}`))
		case "rtc":
			signal, valid := decodeGworkRTCSignal(data, false, mobileId)
			if !valid {
				continue
			}
			err := hub.RouteGworkRTCFromMobile(userId, deviceId, mobileId, conn, signal.SessionID, signal.Kind, signal.Envelope, time.Now())
			if err == service.ErrGworkRTCRateLimited {
				conn.Close(websocket.ClosePolicyViolation, "RTC signaling rate limit exceeded")
				return
			}
			if err != nil {
				conn.Send(gworkRTCError(signal.SessionID, "invalid_session"))
			}
		case "req":
			if head.ReqId == "" {
				continue
			}
			if !slices.Contains(gworkPathWhitelist, head.Path) {
				body, _ := common.Marshal(map[string]any{"code": 403, "description": "path not allowed"})
				res, _ := common.Marshal(map[string]any{"type": "res", "reqId": head.ReqId, "status": 403, "body": string(body)})
				conn.Send(res)
				continue
			}
			forwarded, injected := injectGworkFrom(data, mobileId)
			if head.From != "" || head.hasFrom {
				// The client must not choose its own routing id (protocol
				// §3.1: `from` is relay-assigned). Byte injection would leave
				// the client's key in place as a duplicate, so the rare frame
				// that carries one (any type, including null / "" / a number)
				// still takes the decode → overwrite → encode path, exactly as
				// before this optimisation.
				var envelope map[string]any
				if common.Unmarshal(data, &envelope) != nil {
					continue
				}
				envelope["from"] = mobileId
				var err error
				forwarded, err = common.Marshal(envelope)
				if err != nil {
					continue
				}
				injected = true
			}
			if !injected {
				continue
			}
			if !hub.RouteReq(userId, deviceId, mobileId, conn, head.ReqId, forwarded) {
				conn.Send(service.GworkDeviceOfflineRes(head.ReqId))
			}
		default:
			// Mobile connections may only send req/ping (protocol §3.1).
		}
	}
}

func truncateGworkMeta(value string, maxLen int) string {
	value = strings.TrimSpace(value)
	if len(value) <= maxLen {
		return value
	}
	// Cut on a rune boundary: a raw byte slice can split a multi-byte UTF-8
	// character (e.g. a Chinese device name), storing invalid UTF-8 in the DB.
	value = value[:maxLen]
	for len(value) > 0 && !utf8.ValidString(value) {
		value = value[:len(value)-1]
	}
	return value
}
