package controller

import (
	"compress/flate"
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"os"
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
	HandshakeTimeout: 15 * time.Second,
	CheckOrigin:      func(r *http.Request) bool { return true }, // same precedent as controller/relay.go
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

// ─── TURN credentials (PROTOCOL-V2-P2P §2.8) ────────────────────────────────
//
// P2P needs a relay for the cases STUN cannot solve (symmetric NAT on both
// sides, strict corporate firewalls). coturn's `use-auth-secret` scheme lets
// the backend mint short-lived credentials without ever handing a long-lived
// password to a client: username = "<expiry-unix>:<userId>" and
// credential = base64(HMAC-SHA1(secret, username)). coturn validates both the
// expiry and the HMAC, so a leaked credential dies on its own.

const (
	// gworkTurnTtl is how long one minted credential stays valid. Short enough
	// that a leaked credential is not worth much, long enough that a single
	// P2P session does not have to refresh mid-flight.
	gworkTurnTtl = 3600
	// gworkTurnRefreshSkew is how early a client should refresh; kept in the
	// response so clients do not hardcode the number.
	gworkTurnRefreshSkew = 300
)

// gworkSplitUrls reads a comma separated env value into a trimmed list.
func gworkSplitUrls(raw string) []string {
	out := make([]string, 0, 4)
	for _, part := range strings.Split(raw, ",") {
		part = strings.TrimSpace(part)
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

type gworkIceServer struct {
	Urls       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// GetGworkTurnCredentials mints short-lived TURN credentials for the caller's
// own account. STUN URLs are returned unauthenticated; TURN URLs carry an
// HMAC credential that expires in gworkTurnTtl seconds.
//
// A deployment without TURN configured is **not** an error: it returns STUN
// only (or an empty list) so P2P still works on the networks where STUN alone
// succeeds, and the client simply falls back to the relay elsewhere.
func GetGworkTurnCredentials(c *gin.Context) {
	userId := c.GetInt("id")
	iceServers := make([]gworkIceServer, 0, 2)
	if stunUrls := gworkSplitUrls(os.Getenv("GWORK_STUN_URLS")); len(stunUrls) > 0 {
		iceServers = append(iceServers, gworkIceServer{Urls: stunUrls})
	}
	turnUrls := gworkSplitUrls(os.Getenv("GWORK_TURN_URLS"))
	secret := strings.TrimSpace(os.Getenv("GWORK_TURN_SECRET"))
	if len(turnUrls) > 0 && secret != "" {
		expiry := time.Now().Unix() + gworkTurnTtl
		username := strconv.FormatInt(expiry, 10) + ":" + strconv.Itoa(userId)
		mac := hmac.New(sha1.New, []byte(secret))
		mac.Write([]byte(username))
		credential := base64.StdEncoding.EncodeToString(mac.Sum(nil))
		iceServers = append(iceServers, gworkIceServer{
			Urls:       turnUrls,
			Username:   username,
			Credential: credential,
		})
	} else if len(turnUrls) > 0 {
		// Misconfiguration (URLs without a secret) must be loud: the client
		// would otherwise wait for TURN candidates that can never authenticate.
		common.SysError(common.LogText("gwork: GWORK_TURN_URLS is set but GWORK_TURN_SECRET is empty; TURN disabled"))
	}
	if len(iceServers) == 0 {
		common.SysError(common.LogText("gwork: neither GWORK_STUN_URLS nor GWORK_TURN_URLS configured; P2P will fall back to the relay"))
	}
	common.ApiSuccess(c, gin.H{
		"iceServers": iceServers,
		"ttl":        gworkTurnTtl,
		"expiresAt":  (time.Now().Unix() + gworkTurnTtl) * 1000,
		"refreshIn":  gworkTurnTtl - gworkTurnRefreshSkew,
	})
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
		_ = ws.SetWriteDeadline(time.Now().Add(gworkWriteTimeout))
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
	if err := model.UpsertGworkDevice(userId, deviceId, name, platform, appVersion); err != nil {
		common.SysError(common.LogText("gwork: failed to upsert device (user=%d device=%s): %v", userId, deviceId, err))
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1011, "database error"), time.Now().Add(gworkWriteTimeout))
		_ = ws.Close()
		return
	}

	conn := service.NewGworkLinkConn()
	hub := service.DefaultGworkHub
	hub.RegisterDevice(userId, deviceId, conn)
	defer hub.UnregisterDevice(userId, deviceId, conn)
	defer conn.Close(websocket.CloseNormalClosure, "")
	go gworkWritePump(ws, conn)
	armGworkReadSide(ws, conn)
	// PROTOCOL-V2-P2P §6: device→mobile signaling is rate limited per
	// connection, mirroring the mobile side.
	signalLimiter := service.NewGworkSignalLimiter()

	for {
		data, err := readGworkMessage(ws)
		if err != nil {
			return
		}
		conn.Touch()
		_ = ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
		var envelope map[string]any
		if common.Unmarshal(data, &envelope) != nil {
			continue
		}
		switch envelope["type"] {
		case "ping":
			conn.Send([]byte(`{"type":"pong"}`))
		case "res":
			reqId, _ := envelope["reqId"].(string)
			if reqId != "" {
				hub.RouteRes(userId, deviceId, reqId, data)
			}
		case "frame":
			hub.BroadcastFrame(userId, deviceId, data)
		case "p2p_accept", "p2p_reject", "p2p_answer", "p2p_candidate", "p2p_close":
			// PROTOCOL-V2-P2P §2: device→mobile signaling is unicast to the
			// mobile connection that owns the peerId. v1 clients never send
			// these, and v1 mobiles never receive them (they land in their
			// own default branch), so v1 behaviour is unchanged.
			if !signalLimiter.Allow() {
				continue
			}
			peerId, _ := envelope["peerId"].(string)
			kind, _ := envelope["type"].(string)
			if peerId == "" || len(data) > service.GworkSignalMaxBytes {
				continue
			}
			if kind == "p2p_close" {
				// A device-initiated close ends the negotiation on both
				// sides; the mobile side is notified by the forwarded frame.
				hub.GworkDropPeer(userId, deviceId, peerId)
				continue
			}
			hub.GworkSignalFromDevice(userId, deviceId, peerId, data)
		default:
			// Unknown device frames are dropped: the backend is a router,
			// not a business peer (protocol §0).
		}
	}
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
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(service.GworkCloseDeviceOffline, "device offline"), time.Now().Add(gworkWriteTimeout))
		_ = ws.Close()
		return
	}
	defer hub.UnregisterMobile(userId, deviceId, mobileId, conn)
	defer conn.Close(websocket.CloseNormalClosure, "")
	go gworkWritePump(ws, conn)
	armGworkReadSide(ws, conn)

	ready, _ := common.Marshal(map[string]any{"type": "ready", "deviceId": deviceId, "name": device.Name})
	conn.Send(ready)
	// PROTOCOL-V2-P2P §6: signaling is rate limited per mobile connection so
	// a phone cannot use this path to flood a device.
	signalLimiter := service.NewGworkSignalLimiter()

	for {
		data, err := readGworkMessage(ws)
		if err != nil {
			return
		}
		conn.Touch()
		_ = ws.SetReadDeadline(time.Now().Add(gworkReadTimeout))
		var envelope map[string]any
		if common.Unmarshal(data, &envelope) != nil {
			continue
		}
		switch envelope["type"] {
		case "ping":
			conn.Send([]byte(`{"type":"pong"}`))
		case "req":
			reqId, _ := envelope["reqId"].(string)
			if reqId == "" {
				continue
			}
			path, _ := envelope["path"].(string)
			if !slices.Contains(gworkPathWhitelist, path) {
				body, _ := common.Marshal(map[string]any{"code": 403, "description": "path not allowed"})
				res, _ := common.Marshal(map[string]any{"type": "res", "reqId": reqId, "status": 403, "body": string(body)})
				conn.Send(res)
				continue
			}
			envelope["from"] = mobileId
			forwarded, err := common.Marshal(envelope)
			if err != nil {
				continue
			}
			if !hub.RouteReq(userId, deviceId, mobileId, conn, reqId, forwarded) {
				conn.Send(service.GworkDeviceOfflineRes(reqId))
			}
		case "p2p_hello", "p2p_offer", "p2p_candidate":
			// PROTOCOL-V2-P2P §2: mobile→device signaling. The hub only
			// routes it; keys and SDP stay opaque to the backend.
			peerId, _ := envelope["peerId"].(string)
			epoch := gworkEpochOf(envelope["epoch"])
			if peerId == "" || epoch <= 0 || len(data) > service.GworkSignalMaxBytes {
				continue
			}
			if !signalLimiter.Allow() {
				service.GworkSignalReject(conn, peerId, epoch, "rate_limited")
				continue
			}
			if !hub.GworkSignalFromMobile(userId, deviceId, peerId, epoch, conn, data) {
				service.GworkSignalReject(conn, peerId, epoch, "device_offline")
			}
		default:
			// Mobile connections may only send req/ping (protocol §3.1),
			// plus the v2 signaling envelopes above.
		}
	}
}

// gworkEpochOf reads a signaling epoch, which JSON may carry as a number or a
// numeric string. Anything else is invalid (0) so the caller rejects it.
func gworkEpochOf(raw any) int64 {
	switch v := raw.(type) {
	case float64:
		if v > 0 && v == float64(int64(v)) {
			return int64(v)
		}
	case json.Number:
		if n, err := v.Int64(); err == nil && n > 0 {
			return n
		}
	case string:
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			return n
		}
	}
	return 0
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
