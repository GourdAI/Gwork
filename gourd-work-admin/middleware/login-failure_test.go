package middleware

import (
	"bytes"
	"io"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"

	"github.com/gin-gonic/gin"
)

func withMemoryLoginFailures(t *testing.T) {
	t.Helper()
	prev := common.RedisEnabled
	prevRDB := common.RDB
	common.RedisEnabled = false
	common.RDB = nil
	resetLoginFailuresForTest()
	t.Cleanup(func() {
		common.RedisEnabled = prev
		common.RDB = prevRDB
		resetLoginFailuresForTest()
	})
}

// 【登录失败锁定】修复前 Login 没有任何失败计数：ValidateAndFill 只比对密码，
// 唯一防线是 IP 限流 + 滑块。滑块被绕过 + 代理池轮换 IP 后，撞库没有任何阻力。
// 账号维度计数把成本从「换 IP 即可无限重试」压到「每账号 10 次 / 15 分钟」。

func TestLoginFailureLocksAccountAfterThreshold(t *testing.T) {
	withMemoryLoginFailures(t)
	const user = "alice"

	for i := 0; i < LoginAttemptMaxFailures-1; i++ {
		locked, _ := RecordLoginFailure(user)
		if locked {
			t.Fatalf("must not lock after %d failures (threshold %d)", i+1, LoginAttemptMaxFailures)
		}
		if blocked, _ := loginAttemptBlocked(user); blocked {
			t.Fatalf("must not block after %d failures", i+1)
		}
	}

	locked, retryAfter := RecordLoginFailure(user) // 第 LoginAttemptMaxFailures 次
	if !locked {
		t.Fatalf("must lock after %d failures", LoginAttemptMaxFailures)
	}
	if retryAfter <= 0 {
		t.Fatal("lock response must carry a positive retry-after")
	}
	if blocked, _ := loginAttemptBlocked(user); !blocked {
		t.Fatal("locked account must be reported as blocked")
	}
}

// 只读检查不得改变计数。否则「尝试次数」和「失败次数」混为一谈，
// 正常登录 10 次就被锁 —— 这正是不能用限流器 Request() 做检查的原因。
func TestLoginBlockedCheckIsReadOnly(t *testing.T) {
	withMemoryLoginFailures(t)
	const user = "bob"
	for i := 0; i < LoginAttemptMaxFailures; i++ {
		RecordLoginFailure(user)
	}
	for i := 0; i < 20; i++ {
		if blocked, _ := loginAttemptBlocked(user); !blocked {
			t.Fatal("repeated reads must keep the account locked")
		}
	}
}

func TestLoginFailureIsPerAccount(t *testing.T) {
	withMemoryLoginFailures(t)
	for i := 0; i < LoginAttemptMaxFailures; i++ {
		RecordLoginFailure("victim")
	}
	if blocked, _ := loginAttemptBlocked("victim"); !blocked {
		t.Fatal("penalized account must be blocked")
	}
	if blocked, _ := loginAttemptBlocked("bystander"); blocked {
		t.Fatal("unrelated account must not be blocked")
	}
}

// 账号名大小写不同不应成为绕过手段。
func TestLoginFailureIsCaseInsensitive(t *testing.T) {
	withMemoryLoginFailures(t)
	for i := 0; i < LoginAttemptMaxFailures; i++ {
		RecordLoginFailure("Carol")
	}
	if blocked, _ := loginAttemptBlocked("carol"); !blocked {
		t.Fatal("account key must be case-insensitive")
	}
	if blocked, _ := loginAttemptBlocked("CAROL"); !blocked {
		t.Fatal("account key must be case-insensitive")
	}
}

// 登录成功后必须清空计数，否则历史失败会把后续正常登录误锁。
func TestClearLoginFailuresUnlocks(t *testing.T) {
	withMemoryLoginFailures(t)
	const user = "dave"
	for i := 0; i < LoginAttemptMaxFailures; i++ {
		RecordLoginFailure(user)
	}
	if blocked, _ := loginAttemptBlocked(user); !blocked {
		t.Fatal("account must be locked before clearing")
	}
	ClearLoginFailures(user)
	if blocked, _ := loginAttemptBlocked(user); blocked {
		t.Fatal("successful login must clear the failure count")
	}
}

func TestLoginFailureEmptyUsernameIgnored(t *testing.T) {
	withMemoryLoginFailures(t)
	if locked, _ := RecordLoginFailure("  "); locked {
		t.Fatal("empty username must never lock")
	}
	if blocked, _ := loginAttemptBlocked(""); blocked {
		t.Fatal("empty username must never be blocked")
	}
}

// 中间件层：锁定账号的登录请求必须被 429 拦下，且不能进入 controller。
func TestLoginAttemptRateLimitAbortsLockedAccount(t *testing.T) {
	withMemoryLoginFailures(t)
	gin.SetMode(gin.TestMode)
	const user = "erin"
	for i := 0; i < LoginAttemptMaxFailures; i++ {
		RecordLoginFailure(user)
	}

	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	req := httptest.NewRequest("POST", "/api/user/login",
		io.NopCloser(bytes.NewReader([]byte(`{"username":"`+user+`","password":"x"}`))))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req

	reached := false
	LoginAttemptRateLimit()(c)
	if !c.IsAborted() {
		t.Fatal("locked account must be aborted before reaching the controller")
	}
	if reached {
		t.Fatal("controller must not be reached")
	}
	if w.Code != 429 {
		t.Fatalf("expected 429, got %d", w.Code)
	}
}

// 未锁定的账号必须放行。
func TestLoginAttemptRateLimitPassesHealthyAccount(t *testing.T) {
	withMemoryLoginFailures(t)
	gin.SetMode(gin.TestMode)

	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	req := httptest.NewRequest("POST", "/api/user/login",
		io.NopCloser(bytes.NewReader([]byte(`{"username":"frank","password":"x"}`))))
	req.Header.Set("Content-Type", "application/json")
	c.Request = req

	LoginAttemptRateLimit()(c)
	if c.IsAborted() {
		t.Fatalf("healthy account must pass, got %s", w.Body.String())
	}
}

// 【重置密码邮箱维度限流】修复前 /api/reset_password 只有 IP 维度 + 滑块，
// 邮箱维度完全缺失：代理池换 IP 就能对任意邮箱库无限触发重置信投递。
func TestPasswordResetEmailRateLimitBlocksPerAddress(t *testing.T) {
	withMemoryLoginFailures(t)
	prev := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = prev })

	gin.SetMode(gin.TestMode)
	const email = "target@example.com"

	// 语义：每地址 1 小时【允许】PasswordResetTargetMaxRequests 次，第 N+1 次才拦。
	// （与 /api/verification 共用同一标记与额度，两个发信入口对同一地址的总量是共享的）
	for i := 0; i < PasswordResetTargetMaxRequests; i++ {
		c, w := newCaptchaContext("GET", "/api/reset_password?email="+email, nil)
		PasswordResetEmailRateLimit()(c)
		if c.IsAborted() {
			t.Fatalf("must allow request %d/%d, got %s", i+1, PasswordResetTargetMaxRequests, w.Body.String())
		}
	}

	c, _ := newCaptchaContext("GET", "/api/reset_password?email="+email, nil)
	PasswordResetEmailRateLimit()(c)
	if !c.IsAborted() {
		t.Fatalf("must block request %d to the same address", PasswordResetTargetMaxRequests+1)
	}
}

// 不同地址互相独立：不能因为一个地址被限流就误伤其他用户。
func TestPasswordResetEmailRateLimitIsPerAddress(t *testing.T) {
	prev := common.RedisEnabled
	common.RedisEnabled = false
	t.Cleanup(func() { common.RedisEnabled = prev })

	gin.SetMode(gin.TestMode)
	for i := 0; i < PasswordResetTargetMaxRequests; i++ {
		c, _ := newCaptchaContext("GET", "/api/reset_password?email=hot@example.com", nil)
		PasswordResetEmailRateLimit()(c)
	}
	c, _ := newCaptchaContext("GET", "/api/reset_password?email=other@example.com", nil)
	PasswordResetEmailRateLimit()(c)
	if c.IsAborted() {
		t.Fatal("unrelated address must not be limited")
	}
}
