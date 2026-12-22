package slidercaptcha

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
)

func withMemoryFailures(t *testing.T) {
	t.Helper()
	prev := common.RedisEnabled
	prevRDB := common.RDB
	common.RedisEnabled = false
	common.RDB = nil
	resetFailuresForTest()
	t.Cleanup(func() {
		common.RedisEnabled = prev
		common.RDB = prevRDB
		resetFailuresForTest()
	})
}

// 【失败惩罚】行为校验失败的请求不该来自真人。
// 不惩罚就等于没有行为校验：攻击者可以拿同一个 IP 无限次试错。

func TestFailurePenaltyBlocksAfterThreshold(t *testing.T) {
	withMemoryFailures(t)
	const ip = "203.0.113.20"

	for i := 0; i < FailureMaxPerWindow-1; i++ {
		RecordVerifyFailure(ip)
		if blocked, _ := VerifyFailureBlocked(ip); blocked {
			t.Fatalf("must not block after %d failures (threshold %d)", i+1, FailureMaxPerWindow)
		}
	}

	RecordVerifyFailure(ip) // 第 FailureMaxPerWindow 次
	blocked, retryAfter := VerifyFailureBlocked(ip)
	if !blocked {
		t.Fatalf("must block after %d failures", FailureMaxPerWindow)
	}
	if retryAfter <= 0 {
		t.Fatal("blocked response must carry a positive retry-after")
	}
}

// 惩罚必须按 IP 隔离：攻击者被罚不能连累同 NAT 出口下的其他用户之外的人，
// 更不能因为换一个 IP 就把已有的失败记录清掉。
func TestFailurePenaltyIsPerIP(t *testing.T) {
	withMemoryFailures(t)
	for i := 0; i < FailureMaxPerWindow; i++ {
		RecordVerifyFailure("203.0.113.21")
	}
	if blocked, _ := VerifyFailureBlocked("203.0.113.21"); !blocked {
		t.Fatal("penalized IP must be blocked")
	}
	if blocked, _ := VerifyFailureBlocked("203.0.113.22"); blocked {
		t.Fatal("unrelated IP must not be blocked")
	}
}

// 只读检查不得改变计数：否则正常提交也会消耗惩罚额度，
// 相当于把「提交次数」和「失败次数」混为一谈。
func TestFailureBlockedIsReadOnly(t *testing.T) {
	withMemoryFailures(t)
	const ip = "203.0.113.23"
	for i := 0; i < FailureMaxPerWindow; i++ {
		RecordVerifyFailure(ip)
	}
	for i := 0; i < 20; i++ {
		if blocked, _ := VerifyFailureBlocked(ip); !blocked {
			t.Fatal("repeated reads must keep the IP blocked")
		}
	}
	// 读 20 次之后额度不应被「刷新」——再记一次仍应保持锁定
	RecordVerifyFailure(ip)
	if blocked, _ := VerifyFailureBlocked(ip); !blocked {
		t.Fatal("reads must not reset the penalty window")
	}
}

func TestFailurePenaltyEmptyIPIgnored(t *testing.T) {
	withMemoryFailures(t)
	RecordVerifyFailure("")
	if blocked, _ := VerifyFailureBlocked(""); blocked {
		t.Fatal("empty IP must never be blocked")
	}
}
