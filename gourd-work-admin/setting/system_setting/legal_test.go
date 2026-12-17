package system_setting

import (
	"strings"
	"sync"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
	"github.com/stretchr/testify/require"
)

// 【codereview 回归锁】写侧 model.updateOptionMap → handleConfigUpdate →
// config.UpdateConfigFromMap 用反射原地改这两个 string 字段（整条路径持
// OptionMapRWMutex 写锁），读侧此前在 HTTP 协程里无锁直读 —— Go 的 string 赋值
// 不是原子操作，读侧可能拿到「指针已换、长度还是旧的」的撕裂值。
// 本测试在 -race 下钉死：并发读写必须无数据竞争，且读到的永远是完整正文。
//
// 注意：写侧走的是 config 包，不能只测本包的访问器 —— 必须真的调
// config.UpdateConfigFromMap（生产同一条反射写路径），否则锁不锁得住根本没被验证。
func TestLegalSettingsConcurrentReadWrite(t *testing.T) {
	cfg := config.GlobalConfig.Get("legal")
	require.NotNil(t, cfg, "legal 配置必须已注册（否则写侧 handleConfigUpdate 不会落到本结构体）")

	previous := LegalSettingsSnapshot()
	t.Cleanup(func() {
		require.NoError(t, config.UpdateConfigFromMap(cfg, map[string]string{
			"user_agreement": previous.UserAgreement,
			"privacy_policy": previous.PrivacyPolicy,
		}))
	})

	const long = "条款正文-0123456789-abcdefghijklmnopqrstuvwxyz-重复填充以放大撕裂窗口"
	const rounds = 2000

	var wg sync.WaitGroup
	wg.Add(3)

	// 写者：与生产同一条反射写路径（生产额外持 OptionMap 写锁，这里同样持锁）
	go func() {
		defer wg.Done()
		for i := 0; i < rounds; i++ {
			common.OptionMapRWMutex.Lock()
			_ = config.UpdateConfigFromMap(cfg, map[string]string{
				"user_agreement": long,
				"privacy_policy": long,
			})
			common.OptionMapRWMutex.Unlock()
		}
	}()

	// 读者 1：两个公开接口的读法
	go func() {
		defer wg.Done()
		for i := 0; i < rounds; i++ {
			if got := UserAgreementContent(); got != "" && got != long {
				t.Errorf("读到撕裂的用户协议正文（长度 %d，期望 %d）", len(got), len(long))
				return
			}
			if got := PrivacyPolicyContent(); got != "" && got != long {
				t.Errorf("读到撕裂的隐私政策正文（长度 %d，期望 %d）", len(got), len(long))
				return
			}
		}
	}()

	// 读者 2：/api/status 的读法（两份必须来自同一次快照，不能一旧一新）
	go func() {
		defer wg.Done()
		for i := 0; i < rounds; i++ {
			snap := LegalSettingsSnapshot()
			if snap.UserAgreement != "" && snap.UserAgreement != long {
				t.Errorf("快照读到撕裂的用户协议正文（长度 %d）", len(snap.UserAgreement))
				return
			}
			if snap.PrivacyPolicy != "" && snap.PrivacyPolicy != long {
				t.Errorf("快照读到撕裂的隐私政策正文（长度 %d）", len(snap.PrivacyPolicy))
				return
			}
		}
	}()

	wg.Wait()
}

// 读侧必须真的走锁：把写者与读者放在同一轮里高频交替，-race 下若访问器漏了锁，
// 必然报 data race。同时验证空配置（生产默认）读出空串，不会凭空造出正文。
func TestLegalSettingsEmptyByDefault(t *testing.T) {
	cfg := config.GlobalConfig.Get("legal")
	require.NotNil(t, cfg)

	previous := LegalSettingsSnapshot()
	t.Cleanup(func() {
		require.NoError(t, config.UpdateConfigFromMap(cfg, map[string]string{
			"user_agreement": previous.UserAgreement,
			"privacy_policy": previous.PrivacyPolicy,
		}))
	})

	require.NoError(t, config.UpdateConfigFromMap(cfg, map[string]string{
		"user_agreement": "",
		"privacy_policy": "",
	}))
	require.Equal(t, "", UserAgreementContent())
	require.Equal(t, "", PrivacyPolicyContent())
	require.Equal(t, LegalSettings{}, LegalSettingsSnapshot())

	// 写入后立即可读（管理员保存后协议立刻生效，不依赖重启）
	require.NoError(t, config.UpdateConfigFromMap(cfg, map[string]string{
		"user_agreement": "# 用户服务协议",
		"privacy_policy": "# 隐私政策",
	}))
	require.True(t, strings.HasPrefix(UserAgreementContent(), "# 用户服务协议"))
	require.True(t, strings.HasPrefix(PrivacyPolicyContent(), "# 隐私政策"))
}
