package service

import (
	"encoding/json"
	"errors"
	"strconv"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGworkRTCRoutingIsolationAndMobileDisconnectCleanup(t *testing.T) {
	hub := NewGworkHub()
	deviceA, deviceB := NewGworkLinkConn(), NewGworkLinkConn()
	mobileA, mobileB := NewGworkLinkConn(), NewGworkLinkConn()
	hub.RegisterDevice(1, "desk", deviceA)
	hub.RegisterDevice(2, "desk", deviceB)
	require.True(t, hub.RegisterMobile(1, "desk", "mob-a", mobileA))
	require.True(t, hub.RegisterMobile(2, "desk", "mob-b", mobileB))
	now := time.Unix(1700000000, 0)

	require.NoError(t, hub.RouteGworkRTCFromMobile(1, "desk", "mob-a", mobileA, "rtc-a", "offer", []byte(`{"type":"rtc","peerId":"mob-a","sessionId":"rtc-a","kind":"offer"}`), now))
	assert.Equal(t, `{"type":"rtc","peerId":"mob-a","sessionId":"rtc-a","kind":"offer"}`, string(<-deviceA.Outbound()))
	assert.Empty(t, deviceB.Outbound())
	assert.ErrorIs(t, hub.RouteGworkRTCFromDevice(2, "desk", "mob-a", "rtc-a", "answer", []byte(`{}`), now), ErrGworkRTCInvalidSession)
	require.NoError(t, hub.RouteGworkRTCFromDevice(1, "desk", "mob-a", "rtc-a", "answer", []byte(`{"type":"rtc","peerId":"mob-a","sessionId":"rtc-a","kind":"answer"}`), now))
	assert.Contains(t, string(<-mobileA.Outbound()), `"kind":"answer"`)
	assert.Empty(t, mobileB.Outbound())

	hub.CloseRTCForMobile(1, "desk", "mob-a", mobileA)
	closeNotice := <-deviceA.Outbound()
	var notice map[string]any
	require.NoError(t, json.Unmarshal(closeNotice, &notice))
	assert.Equal(t, "close", notice["kind"])
	assert.Equal(t, "mob-a", notice["peerId"])
	assert.Empty(t, hub.rtcSessions[mobileA])

	hub.UnregisterMobile(1, "desk", "mob-a", mobileA)
	err := hub.RouteGworkRTCFromDevice(1, "desk", "mob-a", "rtc-a", "answer", []byte(`{}`), now)
	assert.True(t, errors.Is(err, ErrGworkRTCInvalidSession))
}

func TestGworkRTCSessionLifecycleExpiryAndClose(t *testing.T) {
	hub := NewGworkHub()
	device, mobile := NewGworkLinkConn(), NewGworkLinkConn()
	hub.RegisterDevice(1, "desk", device)
	require.True(t, hub.RegisterMobile(1, "desk", "mob-a", mobile))
	start := time.Unix(1700000000, 0)
	forward := []byte(`{"type":"rtc","peerId":"mob-a","sessionId":"rtc-1","kind":"offer"}`)
	require.NoError(t, hub.RouteGworkRTCFromMobile(1, "desk", "mob-a", mobile, "rtc-1", "offer", forward, start))
	<-device.Outbound()
	assert.ErrorIs(t, hub.RouteGworkRTCFromDevice(1, "desk", "mob-a", "rtc-1", "answer", []byte(`{}`), start.Add(gworkRTCSessionTTL+time.Second)), ErrGworkRTCInvalidSession)
	assert.ErrorIs(t, hub.RouteGworkRTCFromMobile(1, "desk", "mob-a", mobile, "rtc-1", "candidate", []byte(`{}`), start.Add(gworkRTCSessionTTL+time.Second)), ErrGworkRTCInvalidSession)

	closeOffer := []byte(`{"type":"rtc","peerId":"mob-a","sessionId":"rtc-close","kind":"offer"}`)
	require.NoError(t, hub.RouteGworkRTCFromMobile(1, "desk", "mob-a", mobile, "rtc-close", "offer", closeOffer, start.Add(2*time.Minute)))
	<-device.Outbound()
	closeEnvelope := []byte(`{"type":"rtc","peerId":"mob-a","sessionId":"rtc-close","kind":"close"}`)
	require.NoError(t, hub.RouteGworkRTCFromMobile(1, "desk", "mob-a", mobile, "rtc-close", "close", closeEnvelope, start.Add(2*time.Minute+time.Second)))
	<-device.Outbound()
	assert.ErrorIs(t, hub.RouteGworkRTCFromDevice(1, "desk", "mob-a", "rtc-close", "answer", []byte(`{}`), start.Add(2*time.Minute+2*time.Second)), ErrGworkRTCInvalidSession)
}

func TestGworkRTCRouteReqResCompatibility(t *testing.T) {
	hub := NewGworkHub()
	device, mobile := NewGworkLinkConn(), NewGworkLinkConn()
	hub.RegisterDevice(11, "desk", device)
	require.True(t, hub.RegisterMobile(11, "desk", "mob", mobile))
	require.True(t, hub.RouteReq(11, "desk", "mob", mobile, "req-a", []byte(`{"type":"req","reqId":"req-a"}`)))
	assert.Contains(t, string(<-device.Outbound()), `"reqId":"req-a"`)
	hub.RouteRes(11, "desk", "req-a", []byte(`{"type":"res","reqId":"req-a","status":200}`))
	assert.Contains(t, string(<-mobile.Outbound()), `"status":200`)
}

func TestGworkRTCMessageRateAndMobileCapacity(t *testing.T) {
	hub := NewGworkHub()
	device := NewGworkLinkConn()
	hub.RegisterDevice(3, "desk", device)
	first := NewGworkLinkConn()
	require.True(t, hub.RegisterMobile(3, "desk", "mob-a", first))
	base := time.Unix(1700000000, 0)
	for i := range gworkMaxRTCPerMinute {
		session := "s" + strconv.Itoa(i)
		if err := hub.RouteGworkRTCFromMobile(3, "desk", "mob-a", first, session, "offer", []byte(`{}`), base); err == nil {
			<-device.Outbound()
			if err := hub.RouteGworkRTCFromMobile(3, "desk", "mob-a", first, session, "close", []byte(`{}`), base); err == nil {
				<-device.Outbound()
			}
		}
	}
	assert.ErrorIs(t, hub.RouteGworkRTCFromMobile(3, "desk", "mob-a", first, "overflow-last", "offer", []byte(`{}`), base), ErrGworkRTCRateLimited)

	for i := 1; i < gworkMaxMobilesPerDevice; i++ {
		require.True(t, hub.RegisterMobile(3, "desk", "mob-"+string(rune('a'+i)), NewGworkLinkConn()))
	}
	assert.False(t, hub.RegisterMobile(3, "desk", "mob-over", NewGworkLinkConn()))
}
