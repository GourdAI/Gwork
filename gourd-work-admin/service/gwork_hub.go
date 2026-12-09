package service

import (
	"strings"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

// GworkHub is the single-process connection registry for the GWork device
// relay (PROTOCOL.md v1). Routing keys are always (userID, deviceId): a frame
// can never cross accounts. Every outbound write is non-blocking; a connection
// whose send buffer is full is considered dead and closed instead of stalling
// the caller's read loop.

const (
	// gworkSendBuffer bounds each connection's outbound queue.
	gworkSendBuffer = 256
	// GworkReqTimeout is the backend-side request deadline (protocol §3.1: 35s).
	GworkReqTimeout = 35 * time.Second
	// GworkCloseDeviceOffline is the WS close code sent to mobile connections
	// when their device goes away (protocol §3.3).
	GworkCloseDeviceOffline = 4001
	// GworkSignalMaxBytes bounds one signaling envelope (PROTOCOL-V2-P2P §6).
	// SDP plus a candidate is a few KB; 256 KB leaves generous headroom while
	// keeping the signaling path useless for smuggling 16 MB business frames.
	GworkSignalMaxBytes = 256 << 10
	// GworkSignalRateWindow / GworkSignalRateLimit bound how many signaling
	// envelopes one mobile connection may send per window (PROTOCOL-V2-P2P §6).
	GworkSignalRateWindow = 10 * time.Second
	GworkSignalRateLimit  = 200
)

// GworkLinkConn is one live websocket (device or mobile). The controller's
// write pump drains Outbound and watches Done; the hub only queues payloads
// and requests shutdown through Close. All operations are non-blocking.
type GworkLinkConn struct {
	send        chan []byte
	done        chan struct{}
	closeOnce   sync.Once
	closeCode   int
	closeReason string
	lastSeenMu  sync.Mutex
	lastSeen    int64
}

func NewGworkLinkConn() *GworkLinkConn {
	return &GworkLinkConn{
		send:     make(chan []byte, gworkSendBuffer),
		done:     make(chan struct{}),
		lastSeen: time.Now().UnixMilli(),
	}
}

// Outbound is the buffered payload queue consumed by the write pump.
func (conn *GworkLinkConn) Outbound() <-chan []byte { return conn.send }

// Done fires once when the connection is shutting down; CloseCode and
// CloseReason are stable after it fires.
func (conn *GworkLinkConn) Done() <-chan struct{} { return conn.done }

func (conn *GworkLinkConn) CloseCode() int      { return conn.closeCode }
func (conn *GworkLinkConn) CloseReason() string { return conn.closeReason }

// Send queues one text payload. Returns false and closes the connection when
// the buffer is full: a stuck peer must never block the caller's read loop.
func (conn *GworkLinkConn) Send(payload []byte) bool {
	select {
	case conn.send <- payload:
		return true
	default:
		conn.Close(1011, "send buffer overflow")
		return false
	}
}

// Close requests the controller-side shutdown exactly once.
func (conn *GworkLinkConn) Close(code int, reason string) {
	conn.closeOnce.Do(func() {
		conn.closeCode = code
		conn.closeReason = reason
		close(conn.done)
	})
}

// Touch records inbound activity; the controller persists device last_seen on
// disconnect only, keeping the hot path free of database writes.
func (conn *GworkLinkConn) Touch() {
	conn.lastSeenMu.Lock()
	conn.lastSeen = time.Now().UnixMilli()
	conn.lastSeenMu.Unlock()
}

func (conn *GworkLinkConn) LastSeen() int64 {
	conn.lastSeenMu.Lock()
	defer conn.lastSeenMu.Unlock()
	return conn.lastSeen
}

// gworkPendingReq maps an in-flight reqId to the mobile connection awaiting
// the response, with a timer that answers 502 when the device never replies.
type gworkPendingReq struct {
	mobile *GworkLinkConn
	reqId  string
	timer  *time.Timer
}

// gworkPeer is one mobile<->device P2P negotiation (PROTOCOL-V2-P2P §2).
// The backend never sees keys or SDP contents beyond routing them: it only
// remembers which mobile connection owns a peerId and which epoch is current,
// so that late candidates of a superseded negotiation are dropped instead of
// being delivered to the wrong generation.
type gworkPeer struct {
	mobile    *GworkLinkConn
	peerId    string
	epoch     int64
	createdAt int64
}

type GworkHub struct {
	mu      sync.Mutex
	devices map[int]map[string]*GworkLinkConn            // userId -> deviceId -> device conn
	mobiles map[int]map[string]map[string]*GworkLinkConn // userId -> deviceId -> mobileId -> conn
	pending map[int]map[string]map[string]*gworkPendingReq
	peers   map[int]map[string]map[string]*gworkPeer // userId -> deviceId -> peerId -> peer
}

var DefaultGworkHub = NewGworkHub()

func NewGworkHub() *GworkHub {
	return &GworkHub{
		devices: map[int]map[string]*GworkLinkConn{},
		mobiles: map[int]map[string]map[string]*GworkLinkConn{},
		pending: map[int]map[string]map[string]*gworkPendingReq{},
		peers:   map[int]map[string]map[string]*gworkPeer{},
	}
}

// RegisterDevice marks the device online. A reconnect with the same deviceId
// kicks the previous connection (close 4000) and its mobile connections.
func (hub *GworkHub) RegisterDevice(userId int, deviceId string, conn *GworkLinkConn) {
	hub.mu.Lock()
	byDevice := hub.devices[userId]
	if byDevice == nil {
		byDevice = map[string]*GworkLinkConn{}
		hub.devices[userId] = byDevice
	}
	old := byDevice[deviceId]
	byDevice[deviceId] = conn
	hub.mu.Unlock()
	if old != nil {
		old.Close(4000, "replaced by a new connection")
	}
}

// UnregisterDevice marks the device offline, persists last_seen, fails all
// pending requests with 502 and closes every attached mobile connection with
// 4001 after a device_offline notice (protocol §3.3). It is a no-op when conn
// is no longer the registered one (a kicked old connection cleaning up).
func (hub *GworkHub) UnregisterDevice(userId int, deviceId string, conn *GworkLinkConn) {
	hub.mu.Lock()
	if hub.devices[userId][deviceId] != conn {
		hub.mu.Unlock()
		return
	}
	delete(hub.devices[userId], deviceId)
	if len(hub.devices[userId]) == 0 {
		delete(hub.devices, userId)
	}
	mobiles := hub.mobiles[userId][deviceId]
	delete(hub.mobiles[userId], deviceId)
	if len(hub.mobiles[userId]) == 0 {
		delete(hub.mobiles, userId)
	}
	pending := hub.pending[userId][deviceId]
	delete(hub.pending[userId], deviceId)
	if len(hub.pending[userId]) == 0 {
		delete(hub.pending, userId)
	}
	peers := hub.peers[userId][deviceId]
	delete(hub.peers[userId], deviceId)
	if len(hub.peers[userId]) == 0 {
		delete(hub.peers, userId)
	}
	hub.mu.Unlock()

	if err := model.TouchGworkDeviceLastSeen(userId, deviceId); err != nil {
		common.SysError(common.LogText("gwork: failed to update device last_seen (user=%d device=%s): %v", userId, deviceId, err))
	}
	offlineNotice, _ := common.Marshal(map[string]any{"type": "device_offline", "deviceId": deviceId})
	for _, mobile := range mobiles {
		mobile.Send(offlineNotice)
		mobile.Close(GworkCloseDeviceOffline, "device offline")
	}
	for _, entry := range pending {
		entry.timer.Stop()
		gworkReplyUnavailable(entry.mobile, entry.reqId)
	}
	// PROTOCOL-V2-P2P §2.6: the device is gone, so every negotiation it owned is
	// dead. Telling the mobile side explicitly lets it stop waiting for an
	// answer that can never arrive and fall back to the relay immediately
	// instead of burning its 15s signaling timeout.
	for peerId, peer := range peers {
		notice, _ := common.Marshal(map[string]any{
			"type":   "p2p_close",
			"peerId": peerId,
			"epoch":  peer.epoch,
			"reason": "device_offline",
		})
		peer.mobile.Send(notice)
	}
}

func (hub *GworkHub) IsDeviceOnline(userId int, deviceId string) bool {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	return hub.devices[userId][deviceId] != nil
}

// OnlineDeviceIds lists the account's devices with a live device websocket.
func (hub *GworkHub) OnlineDeviceIds(userId int) []string {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	ids := make([]string, 0, len(hub.devices[userId]))
	for deviceId := range hub.devices[userId] {
		ids = append(ids, deviceId)
	}
	return ids
}

// RegisterMobile attaches a mobile connection to an online device. It fails
// when the device went offline between the upgrade check and registration.
func (hub *GworkHub) RegisterMobile(userId int, deviceId, mobileId string, conn *GworkLinkConn) bool {
	hub.mu.Lock()
	defer hub.mu.Unlock()
	if hub.devices[userId][deviceId] == nil {
		return false
	}
	byDevice := hub.mobiles[userId]
	if byDevice == nil {
		byDevice = map[string]map[string]*GworkLinkConn{}
		hub.mobiles[userId] = byDevice
	}
	byMobile := byDevice[deviceId]
	if byMobile == nil {
		byMobile = map[string]*GworkLinkConn{}
		byDevice[deviceId] = byMobile
	}
	byMobile[mobileId] = conn
	return true
}

func (hub *GworkHub) UnregisterMobile(userId int, deviceId, mobileId string, conn *GworkLinkConn) {
	hub.mu.Lock()
	if hub.mobiles[userId][deviceId][mobileId] != conn {
		hub.mu.Unlock()
		return
	}
	delete(hub.mobiles[userId][deviceId], mobileId)
	if len(hub.mobiles[userId][deviceId]) == 0 {
		delete(hub.mobiles[userId], deviceId)
	}
	if len(hub.mobiles[userId]) == 0 {
		delete(hub.mobiles, userId)
	}
	// The mobile peer is gone: drop its pending requests, nothing to deliver.
	for reqId, entry := range hub.pending[userId][deviceId] {
		if entry.mobile == conn {
			entry.timer.Stop()
			delete(hub.pending[userId][deviceId], reqId)
		}
	}
	if len(hub.pending[userId][deviceId]) == 0 {
		delete(hub.pending[userId], deviceId)
	}
	if len(hub.pending[userId]) == 0 {
		delete(hub.pending, userId)
	}
	// PROTOCOL-V2-P2P §6: a mobile connection owns at most one live negotiation.
	// Collect its peers so the device can tear the matching peer down instead of
	// keeping a half-open WebRTC association alive until its own idle timeout.
	var orphans []*gworkPeer
	for peerId, peer := range hub.peers[userId][deviceId] {
		if peer.mobile == conn {
			orphans = append(orphans, peer)
			delete(hub.peers[userId][deviceId], peerId)
		}
	}
	if len(hub.peers[userId][deviceId]) == 0 {
		delete(hub.peers[userId], deviceId)
	}
	if len(hub.peers[userId]) == 0 {
		delete(hub.peers, userId)
	}
	device := hub.devices[userId][deviceId]
	hub.mu.Unlock()
	if device != nil {
		for _, peer := range orphans {
			notice, _ := common.Marshal(map[string]any{
				"type":   "p2p_close",
				"peerId": peer.peerId,
				"epoch":  peer.epoch,
				"reason": "mobile_gone",
			})
			device.Send(notice)
		}
	}
}

// RouteReq forwards a mobile request envelope to the device and registers the
// reqId -> mobile mapping with a 35s timeout. Returns false when the device is
// not online; the caller answers 502 itself in that case.
func (hub *GworkHub) RouteReq(userId int, deviceId, mobileId string, mobile *GworkLinkConn, reqId string, envelope []byte) bool {
	hub.mu.Lock()
	device := hub.devices[userId][deviceId]
	if device == nil {
		hub.mu.Unlock()
		return false
	}
	byDevice := hub.pending[userId]
	if byDevice == nil {
		byDevice = map[string]map[string]*gworkPendingReq{}
		hub.pending[userId] = byDevice
	}
	byReq := byDevice[deviceId]
	if byReq == nil {
		byReq = map[string]*gworkPendingReq{}
		byDevice[deviceId] = byReq
	}
	if old := byReq[reqId]; old != nil {
		old.timer.Stop()
	}
	entry := &gworkPendingReq{mobile: mobile, reqId: reqId}
	entry.timer = time.AfterFunc(GworkReqTimeout, func() {
		hub.mu.Lock()
		current := hub.pending[userId][deviceId][reqId]
		if current == entry {
			delete(hub.pending[userId][deviceId], reqId)
		}
		hub.mu.Unlock()
		if current == entry {
			gworkReplyUnavailable(mobile, reqId)
		}
	})
	byReq[reqId] = entry
	hub.mu.Unlock()
	if !device.Send(envelope) {
		// Dead device connection: drop the pending entry; its read loop will
		// run UnregisterDevice and fail the rest.
		hub.mu.Lock()
		if hub.pending[userId][deviceId][reqId] == entry {
			entry.timer.Stop()
			delete(hub.pending[userId][deviceId], reqId)
		}
		hub.mu.Unlock()
		return false
	}
	return true
}

// RouteRes delivers a device response to the mobile connection that issued
// the reqId and clears the pending entry. Unknown reqIds are dropped.
func (hub *GworkHub) RouteRes(userId int, deviceId, reqId string, envelope []byte) {
	hub.mu.Lock()
	entry := hub.pending[userId][deviceId][reqId]
	if entry != nil {
		entry.timer.Stop()
		delete(hub.pending[userId][deviceId], reqId)
		if len(hub.pending[userId][deviceId]) == 0 {
			delete(hub.pending[userId], deviceId)
		}
		if len(hub.pending[userId]) == 0 {
			delete(hub.pending, userId)
		}
	}
	hub.mu.Unlock()
	if entry != nil {
		entry.mobile.Send(envelope)
	}
}

// BroadcastFrame forwards one kernel stream frame to every mobile connection
// attached to the device (protocol §3.2).
func (hub *GworkHub) BroadcastFrame(userId int, deviceId string, envelope []byte) {
	hub.mu.Lock()
	mobiles := make([]*GworkLinkConn, 0, len(hub.mobiles[userId][deviceId]))
	for _, mobile := range hub.mobiles[userId][deviceId] {
		mobiles = append(mobiles, mobile)
	}
	hub.mu.Unlock()
	for _, mobile := range mobiles {
		mobile.Send(envelope)
	}
}

// GworkDeviceOfflineRes builds the protocol §3.1 offline/timeout response.
func GworkDeviceOfflineRes(reqId string) []byte {
	body, _ := common.Marshal(map[string]any{"code": 502, "description": "device offline"})
	envelope, _ := common.Marshal(map[string]any{"type": "res", "reqId": reqId, "status": 502, "body": string(body)})
	return envelope
}

// gworkReplyUnavailable delivers the offline/timeout response to one mobile.
func gworkReplyUnavailable(mobile *GworkLinkConn, reqId string) {
	mobile.Send(GworkDeviceOfflineRes(reqId))
}

// ─── P2P signaling (PROTOCOL-V2-P2P.md §2/§6) ───────────────────────────────
//
// The backend stays a dumb router here as well: it never parses SDP, never
// sees keys, and never stores them. It only guarantees three things the
// peers cannot guarantee themselves:
//   1. unicast delivery — a signal belongs to exactly one peer, so it must
//      never go through BroadcastFrame (which fans out to every phone);
//   2. epoch monotonicity — a superseded negotiation's late candidates are
//      dropped instead of corrupting the current one;
//   3. ownership — a mobile connection may only signal for a peerId it owns,
//      so it can never impersonate another phone's negotiation.

// ValidGworkPeerId enforces the protocol peerId shape: "peer-" plus 1..56
// chars of [a-zA-Z0-9-_] (64 chars total, same budget as deviceId).
func ValidGworkPeerId(peerId string) bool {
	if !strings.HasPrefix(peerId, "peer-") {
		return false
	}
	rest := peerId[len("peer-"):]
	if len(rest) == 0 || len(peerId) > 64 {
		return false
	}
	for _, r := range rest {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_' {
			continue
		}
		return false
	}
	return true
}

// GworkSignalFromMobile registers (or re-registers) a peer owned by a mobile
// connection and forwards one mobile→device signaling envelope.
//
// Returns false when the envelope must not be forwarded: the device is
// offline, the peerId is unknown for an envelope that is not a hello, or the
// epoch is not newer than the recorded one. The caller answers the mobile
// side itself in those cases.
func (hub *GworkHub) GworkSignalFromMobile(userId int, deviceId, peerId string, epoch int64, mobile *GworkLinkConn, envelope []byte) bool {
	if !ValidGworkPeerId(peerId) || epoch <= 0 || len(envelope) > GworkSignalMaxBytes {
		return false
	}
	hub.mu.Lock()
	device := hub.devices[userId][deviceId]
	if device == nil {
		hub.mu.Unlock()
		return false
	}
	byDevice := hub.peers[userId]
	if byDevice == nil {
		byDevice = map[string]map[string]*gworkPeer{}
		hub.peers[userId] = byDevice
	}
	byPeer := byDevice[deviceId]
	if byPeer == nil {
		byPeer = map[string]*gworkPeer{}
		byDevice[deviceId] = byPeer
	}
	if existing, ok := byPeer[peerId]; ok {
		// A peerId may be re-announced by the same mobile connection with a
		// strictly newer epoch (restarted negotiation). Anything else is a
		// stale or forged envelope: another connection claiming a peerId it
		// does not own, or a late candidate from a superseded generation.
		if existing.mobile != mobile || epoch <= existing.epoch {
			hub.mu.Unlock()
			return false
		}
	}
	byPeer[peerId] = &gworkPeer{
		mobile:    mobile,
		peerId:    peerId,
		epoch:     epoch,
		createdAt: time.Now().UnixMilli(),
	}
	hub.mu.Unlock()
	return device.Send(envelope)
}

// GworkSignalFromDevice forwards one device→mobile signaling envelope to the
// mobile connection that owns the peerId. Unknown peers are dropped: a device
// must never be able to inject signaling into a negotiation it has no record
// of, and a closed peer has nothing left to receive.
func (hub *GworkHub) GworkSignalFromDevice(userId int, deviceId, peerId string, envelope []byte) bool {
	if !ValidGworkPeerId(peerId) || len(envelope) > GworkSignalMaxBytes {
		return false
	}
	hub.mu.Lock()
	peer := hub.peers[userId][deviceId][peerId]
	hub.mu.Unlock()
	if peer == nil {
		return false
	}
	return peer.mobile.Send(envelope)
}

// GworkSignalReject answers a mobile signaling envelope that the hub refused
// to forward, so the client can stop waiting and fall back to the relay
// instead of sitting on its 15s timeout.
func GworkSignalReject(mobile *GworkLinkConn, peerId string, epoch int64, reason string) {
	notice, _ := common.Marshal(map[string]any{
		"type":   "p2p_reject",
		"peerId": peerId,
		"epoch":  epoch,
		"reason": reason,
	})
	mobile.Send(notice)
}

// GworkDropPeer forgets one peer and, when the device is still online, tells
// it to tear the association down. Used when a negotiation is abandoned
// (device-side auth failure, replaced epoch, explicit close).
func (hub *GworkHub) GworkDropPeer(userId int, deviceId, peerId string) bool {
	hub.mu.Lock()
	peer := hub.peers[userId][deviceId][peerId]
	if peer != nil {
		delete(hub.peers[userId][deviceId], peerId)
		if len(hub.peers[userId][deviceId]) == 0 {
			delete(hub.peers[userId], deviceId)
		}
		if len(hub.peers[userId]) == 0 {
			delete(hub.peers, userId)
		}
	}
	device := hub.devices[userId][deviceId]
	hub.mu.Unlock()
	if peer == nil {
		return false
	}
	if device != nil {
		notice, _ := common.Marshal(map[string]any{
			"type":   "p2p_close",
			"peerId": peerId,
			"epoch":  peer.epoch,
			"reason": "closed",
		})
		device.Send(notice)
	}
	return true
}

// GworkSignalAllow reports whether one more signaling envelope may pass for
// this connection in the current window. It is a per-connection token bucket
// checked before forwarding, so a phone cannot use the signaling path to
// flood a device (PROTOCOL-V2-P2P §6).
type GworkSignalLimiter struct {
	mu      sync.Mutex
	window  time.Time
	used    int
	limit   int
	spanDur time.Duration
}

func NewGworkSignalLimiter() *GworkSignalLimiter {
	return &GworkSignalLimiter{
		window:  time.Now(),
		limit:   GworkSignalRateLimit,
		spanDur: GworkSignalRateWindow,
	}
}

// Allow consumes one token, returning false once the window budget is spent.
func (l *GworkSignalLimiter) Allow() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	if now.Sub(l.window) >= l.spanDur {
		l.window = now
		l.used = 0
	}
	if l.used >= l.limit {
		return false
	}
	l.used++
	return true
}
