package system_setting

import (
	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
)

type LegalSettings struct {
	UserAgreement string `json:"user_agreement"`
	PrivacyPolicy string `json:"privacy_policy"`
}

var defaultLegalSettings = LegalSettings{
	UserAgreement: "",
	PrivacyPolicy: "",
}

func init() {
	config.GlobalConfig.Register("legal", &defaultLegalSettings)
}

// GetLegalSettings returns the live settings pointer for callers that only
// need the pointer identity (tests, config export). It must NOT be read field
// by field from an HTTP handler: the struct is mutated in place by the config
// loader without a lock of its own, so unsynchronized field reads race with an
// admin save. Use LegalSettingsSnapshot / UserAgreementContent /
// PrivacyPolicyContent instead.
func GetLegalSettings() *LegalSettings {
	return &defaultLegalSettings
}

// LegalSettingsSnapshot returns a value copy taken under the option read lock,
// so the caller can read both fields consistently without racing with a save.
//
// 【codereview 缺陷 · 无锁并发读写】写侧 model.updateOptionMap → handleConfigUpdate
// → config.UpdateConfigFromMap 用反射原地改这两个 string 字段，整条路径持有
// common.OptionMapRWMutex 写锁；而 GET /api/user-agreement、GET /api/privacy-policy
// 此前在 HTTP 协程里无锁直读同一份内存。Go 的 string 赋值不是原子操作，读侧可能
// 拿到「指针已换、长度还是旧的」的撕裂值 —— 轻则把半截协议当正文返回并被 ETag
// 缓存住，重则在 -race 下直接报数据竞争。此处补齐与 PasskeySettingsSnapshot /
// payment_setting 相同的口径（读侧复用同一把锁）。
func LegalSettingsSnapshot() LegalSettings {
	common.OptionMapRWMutex.RLock()
	defer common.OptionMapRWMutex.RUnlock()
	return defaultLegalSettings
}

// UserAgreementContent is the race-free read used by GET /api/user-agreement.
func UserAgreementContent() string {
	common.OptionMapRWMutex.RLock()
	defer common.OptionMapRWMutex.RUnlock()
	return defaultLegalSettings.UserAgreement
}

// PrivacyPolicyContent is the race-free read used by GET /api/privacy-policy.
func PrivacyPolicyContent() string {
	common.OptionMapRWMutex.RLock()
	defer common.OptionMapRWMutex.RUnlock()
	return defaultLegalSettings.PrivacyPolicy
}
