package service

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestGworkTURNRESTCredentialDeterministicAndExpiry(t *testing.T) {
	username, credential, err := GworkTURNRESTCredential("shared-secret", 42, 1700003600, "random_1")
	require.NoError(t, err)
	assert.Equal(t, "1700003600:42:random_1", username)
	mac := hmac.New(sha1.New, []byte("shared-secret"))
	_, err = mac.Write([]byte(username))
	require.NoError(t, err)
	assert.Equal(t, base64.StdEncoding.EncodeToString(mac.Sum(nil)), credential)
	_, expiredCredential, err := GworkTURNRESTCredential("shared-secret", 42, 1700003601, "random_1")
	require.NoError(t, err)
	assert.NotEqual(t, credential, expiredCredential)
	_, _, err = GworkTURNRESTCredential("", 42, 1700003600, "random_1")
	require.Error(t, err)
}

func TestBuildGworkICEConfigDefaultsAndFailClosedTurn(t *testing.T) {
	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = make(map[string]string)
	}
	for _, key := range []string{"GworkP2PEnabled", "GworkSTUNURLs", "GworkTURNURLs", "GworkTURNSharedSecret", "GworkTURNTTLSeconds"} {
		delete(common.OptionMap, key)
	}
	common.OptionMapRWMutex.Unlock()
	t.Setenv("GWORK_P2P_ENABLED", "")
	t.Setenv("GWORK_STUN_URLS", "")
	t.Setenv("GWORK_TURN_URLS", "turn:relay.example:3478?transport=udp")
	t.Setenv("GWORK_TURN_SECRET", "")
	t.Setenv("GWORK_TURN_TTL_SECONDS", "3600")
	start := time.Unix(1700000000, 0)
	config, err := BuildGworkICEConfig(9, start)
	require.NoError(t, err)
	assert.True(t, config.Enabled)
	assert.Equal(t, int64(1700003600), config.ExpiresAt)
	require.Len(t, config.ICEServers, 1)
	assert.Equal(t, []string{"stun:stun.l.google.com:19302"}, config.ICEServers[0].URLs)
	assert.Empty(t, config.ICEServers[0].Username, "TURN URL without shared secret must not be advertised anonymously")

	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = make(map[string]string)
	}
	common.OptionMap["GworkSTUNURLs"] = "stun:stun.example:3478,https://not-stun.example"
	common.OptionMap["GworkTURNURLs"] = "turn:relay.example:3478?transport=udp"
	common.OptionMap["GworkTURNSharedSecret"] = "server-only"
	common.OptionMapRWMutex.Unlock()
	t.Setenv("GWORK_STUN_URLS", "")
	t.Setenv("GWORK_TURN_SECRET", "")
	config, err = BuildGworkICEConfig(9, start)
	require.NoError(t, err)
	require.Len(t, config.ICEServers, 2)
	assert.Equal(t, []string{"stun:stun.example:3478"}, config.ICEServers[0].URLs)
	assert.Equal(t, []string{"turn:relay.example:3478?transport=udp"}, config.ICEServers[1].URLs)
	assert.Contains(t, config.ICEServers[1].Username, "1700003600:9:")
	assert.NotContains(t, config.ICEServers[1].Credential, "server-only")
}

func TestBuildGworkICEConfigTTLBoundsAndDisable(t *testing.T) {
	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = make(map[string]string)
	}
	common.OptionMap["GworkP2PEnabled"] = "false"
	common.OptionMap["GworkTURNTTLSeconds"] = "1"
	common.OptionMap["GworkTURNURLs"] = "turns:relay.example:5349"
	common.OptionMap["GworkTURNSharedSecret"] = "secret"
	common.OptionMapRWMutex.Unlock()
	t.Setenv("GWORK_P2P_ENABLED", "")
	t.Setenv("GWORK_TURN_TTL_SECONDS", "")
	t.Setenv("GWORK_TURN_URLS", "")
	t.Setenv("GWORK_TURN_SECRET", "")
	start := time.Unix(1700000000, 0)
	config, err := BuildGworkICEConfig(1, start)
	require.NoError(t, err)
	assert.False(t, config.Enabled)
	assert.Empty(t, config.ICEServers)
	assert.Equal(t, int64(0), config.ExpiresAt)

	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = make(map[string]string)
	}
	common.OptionMap["GworkP2PEnabled"] = "true"
	common.OptionMap["GworkTURNTTLSeconds"] = "999999"
	common.OptionMapRWMutex.Unlock()
	config, err = BuildGworkICEConfig(1, start)
	require.NoError(t, err)
	assert.Equal(t, int64(1700086400), config.ExpiresAt)
}

func TestGworkICEServerURLsRejectUnexpectedSchemes(t *testing.T) {
	assert.Equal(t, []string{"stun:relay.example"}, gworkICEURLsFrom("stun:relay.example,turn:relay.example,https://relay.example", "stun", "stuns"))
	assert.Equal(t, []string{"turns:relay.example:5349"}, gworkICEURLsFrom("turns:relay.example:5349,stun:relay.example,turn:user@relay.example", "turn", "turns"))
}

func TestGworkICEConfigJSONContainsNoSharedSecret(t *testing.T) {
	common.OptionMapRWMutex.Lock()
	if common.OptionMap == nil {
		common.OptionMap = make(map[string]string)
	}
	common.OptionMap["GworkTURNSharedSecret"] = "never-export-this"
	common.OptionMap["GworkTURNURLs"] = "turn:relay.example"
	common.OptionMap["GworkSTUNURLs"] = ""
	common.OptionMapRWMutex.Unlock()
	t.Setenv("GWORK_TURN_SECRET", "")
	t.Setenv("GWORK_TURN_URLS", "")
	t.Setenv("GWORK_STUN_URLS", "")
	t.Setenv("GWORK_TURN_TTL_SECONDS", "3600")
	config, err := BuildGworkICEConfig(7, time.Unix(1700000000, 0))
	require.NoError(t, err)
	encoded, err := json.Marshal(config)
	require.NoError(t, err)
	assert.NotContains(t, string(encoded), "never-export-this")
	assert.Equal(t, int64(1700003600), config.ExpiresAt)
	require.Len(t, config.ICEServers, 1)
	assert.NotEmpty(t, config.ICEServers[0].Username)
	assert.NotEmpty(t, config.ICEServers[0].Credential)
}


