package model

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
)

// withOptionMap 为用例初始化 OptionMap（updateOptionMap 会直接写入它）并复位
// 人机校验相关的进程内状态，避免用例间互相污染。
func withOptionMap(t *testing.T) {
	t.Helper()
	prevProvider := common.CaptchaProvider
	prevTurnstile := common.TurnstileCheckEnabled

	common.OptionMapRWMutex.Lock()
	prevMap := common.OptionMap
	common.OptionMap = make(map[string]string)
	common.OptionMapRWMutex.Unlock()

	t.Cleanup(func() {
		common.CaptchaProvider = prevProvider
		common.TurnstileCheckEnabled = prevTurnstile
		captchaProviderExplicit = false
		common.OptionMapRWMutex.Lock()
		common.OptionMap = prevMap
		common.OptionMapRWMutex.Unlock()
	})
}

// 【回归锁·加载顺序不确定】LoadOptionsFromDatabase 按 DB 返回顺序逐行应用配置，
// 没有排序。旧库同时存着兼容键 TurnstileCheckEnabled 和管理员显式选择的
// CaptchaProvider 时，谁后到谁赢 —— 管理员明明选了 slider，一次重启就可能被
// 旧兼容键静默翻成 turnstile（或反之）。显式选择必须永远优先。
//
// 本测试不依赖 DB：直接按两种顺序调用 updateOptionMap，锁住结果。
func TestExplicitCaptchaProviderSurvivesLegacyKeyInAnyOrder(t *testing.T) {
	withOptionMap(t)

	// 顺序 A：兼容键先到，显式配置后到（碰巧正确）
	captchaProviderExplicit = false
	common.SetCaptchaProvider(common.CaptchaProviderClose)
	if err := updateOptionMap("TurnstileCheckEnabled", "false"); err != nil {
		t.Fatalf("legacy key: %v", err)
	}
	if err := updateOptionMap("CaptchaProvider", common.CaptchaProviderSlider); err != nil {
		t.Fatalf("explicit: %v", err)
	}
	if common.CaptchaProvider != common.CaptchaProviderSlider {
		t.Fatalf("order A: want slider, got %s", common.CaptchaProvider)
	}

	// 顺序 B：显式配置先到，兼容键后到 —— 修复前会被静默覆盖成 close
	captchaProviderExplicit = false
	common.SetCaptchaProvider(common.CaptchaProviderClose)
	if err := updateOptionMap("CaptchaProvider", common.CaptchaProviderSlider); err != nil {
		t.Fatalf("explicit: %v", err)
	}
	if err := updateOptionMap("TurnstileCheckEnabled", "false"); err != nil {
		t.Fatalf("legacy key: %v", err)
	}
	if common.CaptchaProvider != common.CaptchaProviderSlider {
		t.Fatalf("order B: explicit slider must win over legacy key, got %s", common.CaptchaProvider)
	}

	// 顺序 B + 旧开关为 true：同样不得把显式 slider 翻成 turnstile
	captchaProviderExplicit = false
	common.SetCaptchaProvider(common.CaptchaProviderClose)
	if err := updateOptionMap("CaptchaProvider", common.CaptchaProviderSlider); err != nil {
		t.Fatalf("explicit: %v", err)
	}
	if err := updateOptionMap("TurnstileCheckEnabled", "true"); err != nil {
		t.Fatalf("legacy key: %v", err)
	}
	if common.CaptchaProvider != common.CaptchaProviderSlider {
		t.Fatalf("legacy true must not override explicit slider, got %s", common.CaptchaProvider)
	}
}

// 【回归锁·只有旧库】只有兼容键、没有 CaptchaProvider 行时，兼容键仍必须生效
// —— 否则老站点升级后 turnstile 会静默失效（安全降级）。
func TestLegacyTurnstileKeyStillAppliesWhenNoExplicitProvider(t *testing.T) {
	withOptionMap(t)

	captchaProviderExplicit = false
	common.SetCaptchaProvider(common.CaptchaProviderClose)
	if err := updateOptionMap("TurnstileCheckEnabled", "true"); err != nil {
		t.Fatalf("legacy key: %v", err)
	}
	if common.CaptchaProvider != common.CaptchaProviderTurnstile {
		t.Fatalf("legacy-only DB must still enable turnstile, got %s", common.CaptchaProvider)
	}
	if !common.TurnstileCheckEnabled {
		t.Fatal("derived TurnstileCheckEnabled must stay in sync")
	}
}

// 【回归锁·安全默认值】老库没有 CaptchaProvider 行时必须默认 close：
// 默认 slider 会让存量部署升级后自动开滑块，并把原本开着的 Turnstile 派生为
// false —— 一次无声的安全降级。
func TestCaptchaProviderDefaultIsClose(t *testing.T) {
	if common.CaptchaProviderClose != "close" {
		t.Fatalf("close constant changed: %s", common.CaptchaProviderClose)
	}
	if common.CaptchaProvider == common.CaptchaProviderSlider {
		t.Fatal("default CaptchaProvider must not be slider (silent security downgrade on upgrade)")
	}
}
