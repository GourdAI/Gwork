package controller

import (
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service"
)

type validatedGworkRTCSignal struct {
	PeerID    string
	SessionID string
	Kind      string
	Payload   any
	Envelope  []byte
}

// decodeGworkRTCSignal enforces direction, bounded payload shape and canonical
// re-encoding before signaling reaches another authenticated peer. peerId from
// a mobile is intentionally ignored and replaced by the relay-issued mobileId.
func decodeGworkRTCSignal(data []byte, fromDevice bool, serverPeerID string) (validatedGworkRTCSignal, bool) {
	var input struct {
		Type      string            `json:"type"`
		PeerID    string            `json:"peerId"`
		SessionID string            `json:"sessionId"`
		Kind      string            `json:"kind"`
		Payload   common.RawMessage `json:"payload"`
	}
	if len(data) > service.GworkRTCMaxSDPBytes+1024 || common.Unmarshal(data, &input) != nil || input.Type != "rtc" || !validGworkRTCSessionID(input.SessionID) || !validGworkRTCEnvelopeKeys(data) {
		return validatedGworkRTCSignal{}, false
	}
	if fromDevice {
		if !validGworkPeerID(input.PeerID) || input.Kind != "answer" && input.Kind != "candidate" && input.Kind != "close" {
			return validatedGworkRTCSignal{}, false
		}
	} else if input.Kind != "offer" && input.Kind != "candidate" && input.Kind != "close" {
		return validatedGworkRTCSignal{}, false
	}

	var payload any
	switch input.Kind {
	case "offer", "answer":
		if len(input.Payload) == 0 || len(input.Payload) > service.GworkRTCMaxSDPBytes {
			return validatedGworkRTCSignal{}, false
		}
		fields, ok := decodeGworkRTCPayloadFields(input.Payload, "sdp")
		if !ok || common.GetJsonType(fields["sdp"]) != "string" {
			return validatedGworkRTCSignal{}, false
		}
		var sdp string
		if common.Unmarshal(fields["sdp"], &sdp) != nil || sdp == "" || len(sdp) > service.GworkRTCMaxSDPBytes || !utf8.ValidString(sdp) {
			return validatedGworkRTCSignal{}, false
		}
		payload = map[string]any{"sdp": sdp}
	case "candidate":
		if len(input.Payload) == 0 || len(input.Payload) > service.GworkRTCMaxCandidateBytes {
			return validatedGworkRTCSignal{}, false
		}
		fields, ok := decodeGworkRTCPayloadFields(input.Payload, "candidate", "sdpMid", "sdpMLineIndex", "usernameFragment")
		if !ok || common.GetJsonType(fields["candidate"]) != "string" {
			return validatedGworkRTCSignal{}, false
		}
		var candidate string
		if common.Unmarshal(fields["candidate"], &candidate) != nil || candidate == "" || len(candidate) > service.GworkRTCMaxCandidateBytes || !utf8.ValidString(candidate) || !(strings.HasPrefix(candidate, "candidate:") || candidate == "end-of-candidates") {
			return validatedGworkRTCSignal{}, false
		}
		canonical := map[string]any{"candidate": candidate}
		if raw, exists := fields["sdpMid"]; exists {
			if string(raw) == "null" {
				canonical["sdpMid"] = nil
			} else {
				var value string
				if common.Unmarshal(raw, &value) != nil || len(value) > 256 || !utf8.ValidString(value) {
					return validatedGworkRTCSignal{}, false
				}
				canonical["sdpMid"] = value
			}
		}
		if raw, exists := fields["sdpMLineIndex"]; exists {
			if string(raw) == "null" {
				canonical["sdpMLineIndex"] = nil
			} else {
				var value int
				if common.Unmarshal(raw, &value) != nil || value < 0 || value > 65535 {
					return validatedGworkRTCSignal{}, false
				}
				canonical["sdpMLineIndex"] = value
			}
		}
		if raw, exists := fields["usernameFragment"]; exists {
			if string(raw) == "null" {
				canonical["usernameFragment"] = nil
			} else {
				var value string
				if common.Unmarshal(raw, &value) != nil || len(value) > 256 || !utf8.ValidString(value) {
					return validatedGworkRTCSignal{}, false
				}
				canonical["usernameFragment"] = value
			}
		}
		mid, hasMid := canonical["sdpMid"].(string)
		_, hasMLine := canonical["sdpMLineIndex"].(int)
		if (!hasMid || mid == "") && !hasMLine {
			return validatedGworkRTCSignal{}, false
		}
		payload = canonical
	case "close":
		if len(input.Payload) != 0 {
			if len(input.Payload) > 2 {
				return validatedGworkRTCSignal{}, false
			}
			fields, ok := decodeGworkRTCPayloadFields(input.Payload)
			if !ok || len(fields) != 0 {
				return validatedGworkRTCSignal{}, false
			}
		}
	}

	peerID := serverPeerID
	if fromDevice {
		peerID = input.PeerID
	}
	canonical := map[string]any{
		"type": "rtc", "peerId": peerID, "sessionId": input.SessionID, "kind": input.Kind,
	}
	if payload != nil {
		canonical["payload"] = payload
	}
	envelope, err := common.Marshal(canonical)
	if err != nil {
		return validatedGworkRTCSignal{}, false
	}
	return validatedGworkRTCSignal{PeerID: peerID, SessionID: input.SessionID, Kind: input.Kind, Payload: payload, Envelope: envelope}, true
}

func validGworkPeerID(peerID string) bool {
	if peerID == "" || len(peerID) > 64 {
		return false
	}
	for _, r := range peerID {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

func validGworkRTCEnvelopeKeys(data []byte) bool {
	var fields map[string]common.RawMessage
	if common.Unmarshal(data, &fields) != nil || fields == nil {
		return false
	}
	for key := range fields {
		if key != "type" && key != "peerId" && key != "sessionId" && key != "kind" && key != "payload" {
			return false
		}
	}
	return true
}

func decodeGworkRTCPayloadFields(raw common.RawMessage, allowed ...string) (map[string]common.RawMessage, bool) {
	if common.GetJsonType(raw) != "object" {
		return nil, false
	}
	var fields map[string]common.RawMessage
	if common.Unmarshal(raw, &fields) != nil || fields == nil {
		return nil, false
	}
	allowedKeys := make(map[string]struct{}, len(allowed))
	for _, key := range allowed {
		allowedKeys[key] = struct{}{}
	}
	for key := range fields {
		if _, exists := allowedKeys[key]; !exists {
			return nil, false
		}
	}
	return fields, true
}

func validGworkOrigin(request *http.Request) bool {
	origins := request.Header.Values("Origin")
	if len(origins) == 0 {
		// Native peers need not set Origin. Browser callers must provide it.
		// 【不能按 User-Agent 判浏览器】移动端是 uni-app 原生 WebSocket，UA 就是
		// Android WebView 的 "Mozilla/5.0 (Linux; Android ...)"，但它压根不发
		// Origin 头；按 UA 拦会在握手阶段 403 Forbidden 把移动端整条 link 拒掉。
		// 浏览器发起的 WebSocket 握手规范上必带 Origin，所以「没有 Origin」本身
		// 就是非浏览器（原生端）的可靠信号，无需再看 UA。
		return true
	}
	if len(origins) != 1 || strings.Contains(origins[0], ",") {
		logRejectedGworkOrigin(request, origins)
		return false
	}
	origin, err := common.NormalizeOrigin(origins[0])
	if err != nil {
		logRejectedGworkOrigin(request, origins)
		return false
	}
	if isGworkNativeLoopbackOrigin(origin) {
		// 移动端 uni-app x / OkHttp 在 WebSocket 握手时盖一个固定的
		// Origin: http://localhost（UA=okhttp/3.12.12，实测 18:33 日志），
		// 它连的是公网站点，不是真的从 localhost 页面发起；这类回环 Origin
		// 不可能由远程网页伪造，按原生端（无 Origin）处理。
		return true
	}
	requestScheme := "http"
	if request.TLS != nil {
		requestScheme = "https"
	} else if strings.EqualFold(request.Header.Get("X-Forwarded-Proto"), "https") {
		// Reverse proxies set this header; it is used only to compare with the
		// supplied browser Origin, never as an authentication decision by itself.
		requestScheme = "https"
	}
	requestOrigin, err := common.NormalizeOrigin(requestScheme + "://" + request.Host)
	if err == nil && origin == requestOrigin {
		return true
	}
	for _, trustedOrigin := range common.SessionCookieTrustedURLs {
		if origin == trustedOrigin {
			return true
		}
	}
	logRejectedGworkOrigin(request, origins)
	return false
}

// logRejectedGworkOrigin records why a websocket handshake failed the origin
// check without logging the token (it lives in the query string).
func logRejectedGworkOrigin(request *http.Request, origins []string) {
	origin := strings.Join(origins, "|")
	if len(origin) > 160 {
		origin = origin[:160]
	}
	userAgent := request.Header.Get("User-Agent")
	if len(userAgent) > 160 {
		userAgent = userAgent[:160]
	}
	common.SysError(common.LogText("gwork: websocket origin rejected (origin=%q ua=%q host=%q)", origin, userAgent, request.Host))
}

// isGworkNativeLoopbackOrigin reports whether a normalized Origin points back
// at the peer device itself (localhost / 127.0.0.1 / ::1). The uni-app x
// Android runtime (OkHttp) stamps a fixed "http://localhost" Origin on its
// websocket handshake toward the public site; remote web pages cannot forge a
// loopback Origin, so it is treated like a native peer's absent Origin.
func isGworkNativeLoopbackOrigin(origin string) bool {
	parsed, err := url.Parse(origin)
	if err != nil {
		return false
	}
	host := strings.ToLower(parsed.Hostname())
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

func gworkRTCError(sessionID, code string) []byte {
	envelope, _ := common.Marshal(map[string]any{"type": "rtc_error", "sessionId": sessionID, "code": code})
	return envelope
}

func validGworkRTCSessionID(sessionID string) bool {
	if sessionID == "" || len(sessionID) > 64 {
		return false
	}
	for _, r := range sessionID {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}
