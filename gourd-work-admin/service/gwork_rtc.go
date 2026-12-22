package service

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

const (
	gworkTURNDefaultTTL = 3600
	gworkTURNMinTTL     = 60
	gworkTURNMaxTTL     = 86400
	gworkMaxICEServers  = 16

	GworkP2PEnabledOptionKey       = "GworkP2PEnabled"
	GworkSTUNURLsOptionKey         = "GworkSTUNURLs"
	GworkTURNURLsOptionKey         = "GworkTURNURLs"
	GworkTURNSharedSecretOptionKey = "GworkTURNSharedSecret"
	GworkTURNTTLSecondsOptionKey   = "GworkTURNTTLSeconds"
)

var (
	errInvalidGworkTURNCredential = errors.New("invalid GWork TURN credential input")
	ErrGworkRTCRateLimited        = errors.New("GWork RTC rate limit exceeded")
	ErrGworkRTCInvalidSession     = errors.New("invalid GWork RTC session")
)

const (
	GworkRTCMaxSDPBytes       = 128 << 10
	GworkRTCMaxCandidateBytes = 4 << 10
	gworkRTCMaxSessions       = 8
	gworkRTCSessionTTL        = 10 * time.Minute
)

// GworkICEConfig is safe to return to an authenticated client. The TURN shared
// secret is deliberately never represented in this structure.
type GworkICEConfig struct {
	Enabled    bool             `json:"enabled"`
	ICEServers []GworkICEServer `json:"iceServers"`
	ExpiresAt  int64            `json:"expiresAt"`
}

type GworkICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username,omitempty"`
	Credential string   `json:"credential,omitempty"`
}

// GworkRTCSignal is the normalized signal envelope used for server-generated
// notices. Client signals are validated by the WebSocket controller.
type GworkRTCSignal struct {
	Type      string `json:"type"`
	PeerID    string `json:"peerId"`
	SessionID string `json:"sessionId"`
	Kind      string `json:"kind"`
	Payload   any    `json:"payload"`
}

// BuildGworkICEConfig constructs the effective runtime config from deployment
// environment first, then persisted Admin options, then built-in defaults.
// Environment-owned secrets must match coturn's deployment secret and must not
// be silently shadowed by a stale database option. The TURN shared secret is
// intentionally excluded from output.
func BuildGworkICEConfig(userID int, now time.Time) (GworkICEConfig, error) {
	p2pEnabled := gworkEnvOrOption("GworkP2PEnabled", "GWORK_P2P_ENABLED", "true")
	stunRaw := gworkEnvOrOption("GworkSTUNURLs", "GWORK_STUN_URLS", "stun:stun.l.google.com:19302")
	turnRaw := gworkEnvOrOption("GworkTURNURLs", "GWORK_TURN_URLS", "")
	ttlRaw := gworkEnvOrOption("GworkTURNTTLSeconds", "GWORK_TURN_TTL_SECONDS", strconv.Itoa(gworkTURNDefaultTTL))
	secret := gworkEnvOrOption("GworkTURNSharedSecret", "GWORK_TURN_SECRET", "")
	return buildGworkICEConfig(userID, now, p2pEnabled, stunRaw, turnRaw, secret, ttlRaw)
}

func gworkEnvOrOption(optionKey, envKey, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(envKey)); value != "" {
		return value
	}
	if value, exists := persistedOptionValue(optionKey); exists {
		return strings.TrimSpace(value)
	}
	return fallback
}

func persistedOptionValue(key string) (string, bool) {
	if !model.IsGworkRTCOption(key) {
		return "", false
	}
	common.OptionMapRWMutex.RLock()
	defer common.OptionMapRWMutex.RUnlock()
	if common.OptionMap == nil {
		return "", false
	}
	value, exists := common.OptionMap[key]
	return value, exists
}

func buildGworkICEConfig(userID int, now time.Time, p2pEnabled, stunRaw, turnRaw, secret, ttlRaw string) (GworkICEConfig, error) {
	if userID <= 0 {
		return GworkICEConfig{}, errInvalidGworkTURNCredential
	}
	enabled, err := strconv.ParseBool(strings.TrimSpace(p2pEnabled))
	if err != nil {
		enabled = false
	}
	config := GworkICEConfig{Enabled: enabled, ICEServers: make([]GworkICEServer, 0, 2)}
	if !config.Enabled {
		return config, nil
	}
	ttl := parseGworkTURNTTL(ttlRaw)
	config.ExpiresAt = now.Unix() + int64(ttl)
	stunURLs := gworkICEURLsFrom(stunRaw, "stun", "stuns")
	if len(stunURLs) > 0 {
		config.ICEServers = append(config.ICEServers, GworkICEServer{URLs: stunURLs})
	}
	turnURLs := gworkICEURLsFrom(turnRaw, "turn", "turns")
	if len(turnURLs) > 0 && strings.TrimSpace(secret) != "" {
		randomBytes := make([]byte, 18)
		if _, err := rand.Read(randomBytes); err != nil {
			return GworkICEConfig{}, fmt.Errorf("generate GWork TURN credential entropy: %w", err)
		}
		username, credential, err := GworkTURNRESTCredential(secret, userID, config.ExpiresAt, base64.RawURLEncoding.EncodeToString(randomBytes))
		if err != nil {
			return GworkICEConfig{}, err
		}
		config.ICEServers = append(config.ICEServers, GworkICEServer{URLs: turnURLs, Username: username, Credential: credential})
	}
	return config, nil
}

func parseGworkTURNTTL(raw string) int {
	ttl, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil {
		return gworkTURNDefaultTTL
	}
	return max(gworkTURNMinTTL, min(ttl, gworkTURNMaxTTL))
}

// GworkTURNRESTCredential implements coturn's TURN REST API credential format.
func GworkTURNRESTCredential(secret string, userID int, expiry int64, randomSuffix string) (username, credential string, err error) {
	if strings.TrimSpace(secret) == "" || userID <= 0 || expiry <= 0 || randomSuffix == "" || len(randomSuffix) > 64 {
		return "", "", errInvalidGworkTURNCredential
	}
	for _, r := range randomSuffix {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return "", "", errInvalidGworkTURNCredential
		}
	}
	username = fmt.Sprintf("%d:%d:%s", expiry, userID, randomSuffix)
	mac := hmac.New(sha1.New, []byte(secret))
	_, _ = mac.Write([]byte(username))
	credential = base64.StdEncoding.EncodeToString(mac.Sum(nil))
	return username, credential, nil
}

func gworkICEURLsFrom(raw string, allowedSchemes ...string) []string {
	var urls []string
	for candidate := range strings.SplitSeq(strings.ReplaceAll(raw, "\n", ","), ",") {
		candidate = strings.TrimSpace(candidate)
		if candidate == "" || len(urls) >= gworkMaxICEServers || !validGworkICEURL(candidate, allowedSchemes) {
			continue
		}
		urls = append(urls, candidate)
	}
	return urls
}

func validGworkICEURL(raw string, allowedSchemes []string) bool {
	if raw == "" || len(raw) > 2048 || strings.ContainsAny(raw, "\\\"'<> ") {
		return false
	}
	for _, r := range raw {
		if unicode.IsControl(r) {
			return false
		}
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.User != nil || parsed.Fragment != "" {
		return false
	}
	allowed := false
	for _, scheme := range allowedSchemes {
		if strings.EqualFold(parsed.Scheme, scheme) {
			allowed = true
			break
		}
	}
	if !allowed {
		return false
	}
	if parsed.Host != "" {
		return parsed.Hostname() != ""
	}
	authority := parsed.Opaque
	if authority == "" || strings.ContainsAny(authority, "/@#") {
		return false
	}
	return true
}

// NewGworkRTCSessionID returns a compact cryptographically random session ID
// for server-generated disconnect notices.
func NewGworkRTCSessionID() (string, error) {
	var randomBytes [18]byte
	if _, err := rand.Read(randomBytes[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(randomBytes[:]), nil
}
