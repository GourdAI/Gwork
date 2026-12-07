package slidercaptcha

import (
	"testing"

	"github.com/QuantumNous/new-api/common"
)

// 【回归锁】桌面端 / 移动端「注册成功后自动登录」依赖注册响应里的 captcha_ticket。
// 登录路由挂了 CaptchaCheck，滑块模式下没有这张票自动登录必被 CAPTCHA_REQUIRED
// 拒绝。此测试锁住签发出口的行为：可被消费、一次性、绑 IP。
//
// 背景：controller.Register 曾只回 {success,message}，导致客户端读到空串，
// 滑块模式下「注册成功却登不进」。IssueRegisterLoginTicket 就是为此补的出口。

func withMemoryStoreForRegisterTicket(t *testing.T) {
	t.Helper()
	prevRedis := common.RedisEnabled
	prevRDB := common.RDB
	common.RedisEnabled = false
	common.RDB = nil
	t.Cleanup(func() {
		common.RedisEnabled = prevRedis
		common.RDB = prevRDB
	})
}

func TestIssueRegisterLoginTicketIsConsumable(t *testing.T) {
	withMemoryStoreForRegisterTicket(t)
	ticket := IssueRegisterLoginTicket("203.0.113.7")
	if ticket == "" {
		t.Fatal("register-login ticket must be issued")
	}
	if !ConsumeTicket(ticket, "203.0.113.7") {
		t.Fatal("register-login ticket must be consumable by the registering IP")
	}
}

func TestIssueRegisterLoginTicketIsOneShot(t *testing.T) {
	withMemoryStoreForRegisterTicket(t)
	ticket := IssueRegisterLoginTicket("203.0.113.8")
	if !ConsumeTicket(ticket, "203.0.113.8") {
		t.Fatal("first consume must succeed")
	}
	if ConsumeTicket(ticket, "203.0.113.8") {
		t.Fatal("register-login ticket must be single-use (replay rejected)")
	}
}

func TestIssueRegisterLoginTicketRejectsOtherIP(t *testing.T) {
	withMemoryStoreForRegisterTicket(t)
	ticket := IssueRegisterLoginTicket("203.0.113.9")
	if ConsumeTicket(ticket, "198.51.100.1") {
		t.Fatal("register-login ticket must be IP-bound; other IP must be rejected")
	}
	// 被拒绝的尝试同样消费掉这张票（storeTake 先删后判），不可再用
	if ConsumeTicket(ticket, "203.0.113.9") {
		t.Fatal("ticket must already be consumed after a foreign-IP attempt")
	}
}

func TestIssueRegisterLoginTicketUnique(t *testing.T) {
	withMemoryStoreForRegisterTicket(t)
	seen := map[string]bool{}
	for i := 0; i < 16; i++ {
		ticket := IssueRegisterLoginTicket("203.0.113.10")
		if ticket == "" {
			t.Fatal("ticket must not be empty")
		}
		if seen[ticket] {
			t.Fatalf("duplicate ticket issued: %s", ticket)
		}
		seen[ticket] = true
	}
}
