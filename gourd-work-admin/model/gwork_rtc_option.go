package model

import (
	"net/url"
	"os"
	"strings"
	"unicode"

	"github.com/QuantumNous/new-api/common"
)

// IsGworkRTCOption identifies options that control P2P and TURN behavior.
func IsGworkRTCOption(key string) bool {
	switch key {
	case "GworkP2PEnabled", "GworkSTUNURLs", "GworkTURNURLs", "GworkTURNSharedSecret", "GworkTURNTTLSeconds":
		return true
	default:
		return false
	}
}

// GetPersistedGworkRTCOption returns an explicitly loaded/saved RTC option.
func GetPersistedGworkRTCOption(key string) (string, bool) {
	if !IsGworkRTCOption(key) {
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

// GworkRTCOptionEnvKey returns the deployment override associated with an RTC
// option. Keep this mapping aligned with service.BuildGworkICEConfig.
func GworkRTCOptionEnvKey(key string) string {
	return map[string]string{
		"GworkP2PEnabled":       "GWORK_P2P_ENABLED",
		"GworkSTUNURLs":         "GWORK_STUN_URLS",
		"GworkTURNURLs":         "GWORK_TURN_URLS",
		"GworkTURNTTLSeconds":   "GWORK_TURN_TTL_SECONDS",
		"GworkTURNSharedSecret": "GWORK_TURN_SECRET",
	}[key]
}

// IsGworkRTCOptionEnvironmentManaged reports whether a deployment variable
// currently owns this option. Secrets are managed by environment the same way
// as non-sensitive options, but their values are never returned to callers.
func IsGworkRTCOptionEnvironmentManaged(key string) bool {
	envKey := GworkRTCOptionEnvKey(key)
	return envKey != "" && strings.TrimSpace(os.Getenv(envKey)) != ""
}

// GetGworkRTCOptionForAdmin returns only explicitly persisted values. RTC
// secrets are never returned by /api/option, even when set in the database.
func GetGworkRTCOptionForAdmin(key string) string {
	if key == "GworkTURNSharedSecret" {
		return ""
	}
	value, _ := GetPersistedGworkRTCOption(key)
	return value
}

// EffectiveGworkRTCOption resolves deployment environment before persisted
// options and built-in defaults. It is used for non-secret admin display only.
func EffectiveGworkRTCOption(key string) string {
	if envKey := GworkRTCOptionEnvKey(key); envKey != "" {
		if value := strings.TrimSpace(os.Getenv(envKey)); value != "" {
			return value
		}
	}
	if value, exists := GetPersistedGworkRTCOption(key); exists {
		return value
	}
	switch key {
	case "GworkP2PEnabled":
		return "true"
	case "GworkSTUNURLs":
		return "stun:stun.l.google.com:19302"
	case "GworkTURNTTLSeconds":
		return "3600"
	default:
		return ""
	}
}

// validGworkOptionICEURL validates URLs persisted through the generic option
// endpoint. Runtime validation in service/gwork_rtc.go intentionally remains
// independent so malformed legacy rows fail closed.
func validGworkOptionICEURL(raw string, stunOnly bool) bool {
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
	allowed := map[string]bool{"stun": true, "stuns": true}
	if !stunOnly {
		allowed = map[string]bool{"turn": true, "turns": true}
	}
	if !allowed[strings.ToLower(parsed.Scheme)] {
		return false
	}
	if parsed.Host != "" {
		return parsed.Hostname() != ""
	}
	return parsed.Opaque != "" && !strings.ContainsAny(parsed.Opaque, "/@#")
}
