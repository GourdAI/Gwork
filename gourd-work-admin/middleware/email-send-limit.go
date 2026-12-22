package middleware

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"

	"github.com/gin-gonic/gin"
)

// 发信总量上限：压制「代理池 + 无限量邮箱地址」的横向扩展。
//
// 【为什么现有的两道限流挡不住】EmailVerificationRateLimit 是双维度的：
//   - IP 维度 30s ≤ 2 次：代理池每次换 IP 就重置；
//   - 邮箱维度 1h ≤ 10 封：攻击者每次换一个**全新地址**就不占额度。
//
// 两个维度都只约束「单一主体」，而发码攻击的形态恰恰是「N 个 IP × M 个地址」，
// 乘积可以无限增长（1000 个代理 IP ≈ 6 万封/小时）。这里的总量维度与主体无关，
// 直接给全站发信量设一个硬顶，把 SMTP 账号被封、域名进黑名单的风险框住。
const (
	// EmailSendTotalMark 全站发信计数（注册验证码 + 找回密码共用）
	EmailSendTotalMark = "EST"
	// EmailSendTotalMaxRequests 每小时全站最多发信数。
	// 正常站点峰值远低于此值；被攻击时在触及 SMTP 服务商阈值前就先被这里拦住。
	EmailSendTotalMaxRequests = 300
	EmailSendTotalDuration    = 60 * 60
)

// PasswordResetEmailRateLimit 找回密码发信的**邮箱维度**限流。
//
// 【为什么必须补】/api/verification 有邮箱维度限流（每地址 1h ≤ 10 封），
// /api/reset_password 此前只有 IP 维度 + 滑块，邮箱维度完全缺失。
// 攻击者用代理池换 IP 就能对**任意邮箱库**无限触发重置信投递。
// 这里与注册验证码用同一套口径（同标记、同额度），语义一致便于运维理解。
const (
	PasswordResetTargetMark        = EmailVerificationTargetMark
	PasswordResetTargetMaxRequests = EmailVerificationTargetMaxRequests
	PasswordResetTargetDuration    = EmailVerificationTargetDuration
)

// EmailSendTotalLimit 全站发信总量限流。始终生效，不受 CriticalRateLimitEnable 影响。
func EmailSendTotalLimit() gin.HandlerFunc {
	inMemoryRateLimiter.Init(common.RateLimitKeyExpirationDuration)
	return func(c *gin.Context) {
		if common.RedisEnabled {
			allowed, _, ttlSeconds, err := redisFixedWindowTake(
				c.Request.Context(),
				redisGlobalRateLimitKey(EmailSendTotalMark),
				EmailSendTotalMaxRequests,
				EmailSendTotalDuration,
			)
			if err == nil {
				if !allowed {
					writeEmailTotalLimited(c, ttlSeconds)
				}
				return
			}
			// Redis 故障：退化为内存口径，保证限流不因故障失效
		}
		if !inMemoryRateLimiter.Request(EmailSendTotalMark+":global", EmailSendTotalMaxRequests, EmailSendTotalDuration) {
			writeEmailTotalLimited(c, EmailSendTotalDuration)
			return
		}
	}
}

func writeEmailTotalLimited(c *gin.Context, ttlSeconds int64) {
	if ttlSeconds <= 0 {
		ttlSeconds = EmailSendTotalDuration
	}
	c.Header("Retry-After", strconv.FormatInt(ttlSeconds, 10))
	common.ApiErrorStatus(c, http.StatusTooManyRequests, common.NewMessage("Email service is busy, please try again later."))
	c.Abort()
}

// PasswordResetEmailRateLimit 找回密码发信的邮箱维度限流（每地址 1h ≤ 10 封）。
// 始终生效。空邮箱放行，交给 controller 的参数校验拒绝（不占限流名额）。
func PasswordResetEmailRateLimit() gin.HandlerFunc {
	inMemoryRateLimiter.Init(common.RateLimitKeyExpirationDuration)
	return func(c *gin.Context) {
		email := normalizeTargetEmail(c.Query("email"))
		if email == "" {
			return
		}
		if common.RedisEnabled {
			allowed, _, ttlSeconds, err := redisFixedWindowTake(
				c.Request.Context(),
				redisIPRateLimitKey(PasswordResetTargetMark, email),
				PasswordResetTargetMaxRequests,
				PasswordResetTargetDuration,
			)
			if err == nil {
				if !allowed {
					writeEmailTargetLimited(c, ttlSeconds)
				}
				return
			}
			if !inMemoryEmailTargetTake(email) {
				writeEmailTargetLimited(c, PasswordResetTargetDuration)
			}
			return
		}
		if !inMemoryEmailTargetTake(email) {
			writeEmailTargetLimited(c, PasswordResetTargetDuration)
		}
	}
}

// redisGlobalRateLimitKey 与 redisIPRateLimitKey 同命名空间，但不绑定任何主体：
// 用于「全站总量」这类与 IP / 用户无关的限流。
func redisGlobalRateLimitKey(mark string) string {
	return redisRateLimitNamespace + ":global:" + mark
}

// LoginAttemptRateLimit 登录失败锁定。
//
// 【为什么必须有】Login 此前没有任何失败计数：ValidateAndFill 只比对密码，
// 唯一防线是 IP 限流 + 滑块。滑块被绕过 + 代理池轮换 IP 后，撞库没有任何阻力。
//
// 【为什么按账号维度而不是 IP】攻击者换 IP 是廉价的，换账号不是 —— 但撞库本身
// 就是「大量账号 × 少量密码」，按 IP 锁不住。这里对「同一账号」计数：连续失败
// 达到阈值后，该账号在窗口内拒绝一切密码登录。
//
// 【误伤控制】阈值取 10 次/15 分钟：真人输错密码 3~5 次很常见，10 次以上
// 极可能是机器。锁定只影响密码登录，不影响已登录会话，也不影响 OAuth/Passkey。
const (
	LoginAttemptMark        = "LA"
	LoginAttemptMaxFailures = 10
	LoginAttemptDuration    = 15 * 60
)

// LoginAttemptRateLimit 检查该账号是否已被失败计数锁定。只读，不改变计数。
func LoginAttemptRateLimit() gin.HandlerFunc {
	inMemoryRateLimiter.Init(common.RateLimitKeyExpirationDuration)
	return func(c *gin.Context) {
		username := loginUsernameFromBody(c)
		if username == "" {
			return
		}
		locked, retryAfter := loginAttemptBlocked(username)
		if !locked {
			return
		}
		if retryAfter <= 0 {
			retryAfter = LoginAttemptDuration
		}
		c.Header("Retry-After", strconv.FormatInt(retryAfter, 10))
		common.ApiErrorStatus(c, http.StatusTooManyRequests,
			common.NewMessage("Too many failed login attempts, please try again later."))
		c.Abort()
	}
}

// loginUsernameFromBody 从可重放 JSON body 里取登录名（不消费 body）。
func loginUsernameFromBody(c *gin.Context) string {
	var probe struct {
		Username string `json:"username"`
	}
	if err := common.UnmarshalBodyReusable(c, &probe); err != nil {
		return ""
	}
	return strings.TrimSpace(probe.Username)
}

func loginAttemptKey(username string) string {
	return strings.ToLower(strings.TrimSpace(username))
}

// loginAttemptBlocked 只读检查账号是否已锁定。
// 用自带的失败计数器而不是 InMemoryRateLimiter：限流器的 Request() 是
// 「检查即递增」，而这里需要「检查时只读、失败时才递增」。
func loginAttemptBlocked(username string) (bool, int64) {
	key := loginAttemptKey(username)
	if key == "" {
		return false, 0
	}
	return loginFailureBlocked(key)
}

// RecordLoginFailure 记一次密码登录失败；返回 (是否已锁定, 建议重试秒数)。
// 由 controller 在密码校验失败后调用。
func RecordLoginFailure(username string) (bool, int64) {
	key := loginAttemptKey(username)
	if key == "" {
		return false, 0
	}
	return recordLoginFailure(key)
}

// ClearLoginFailures 登录成功后清空该账号的失败计数。
func ClearLoginFailures(username string) {
	key := loginAttemptKey(username)
	if key == "" {
		return
	}
	clearLoginFailure(key)
}
