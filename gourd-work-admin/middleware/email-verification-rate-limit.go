package middleware

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"

	"github.com/gin-gonic/gin"
)

const (
	EmailVerificationRateLimitMark = "EV"
	EmailVerificationMaxRequests   = 2  // 30秒内最多2次
	EmailVerificationDuration      = 30 // 30秒时间窗口

	// 邮箱维度限流：始终生效，防止攻击者换 IP 对同一未注册邮箱无限发信。
	// IP 维度（上面）每个 IP 30s ≤ 2 次，攻击者换地址即可绕过；
	// 邮箱维度把「每个目标地址」的发信频率独立压住。
	EmailVerificationTargetMark        = "EVT"
	EmailVerificationTargetMaxRequests = 10 // 每邮箱每小时最多 10 封
	EmailVerificationTargetDuration    = 60 * 60
)

// normalizeTargetEmail 与 model.NormalizeEmail 保持同一归一化规则（小写+去空白）。
func normalizeTargetEmail(email string) string {
	return strings.ToLower(strings.TrimSpace(email))
}

// emailVerificationTargetAllowed 目标邮箱维度的限流检查；空邮箱直接放行
// （交给 controller 的参数校验拒绝，不占限流名额）。
func emailVerificationTargetAllowed(c *gin.Context, redisEnabled bool) bool {
	email := normalizeTargetEmail(c.Query("email"))
	if email == "" {
		return true
	}
	if redisEnabled {
		allowed, _, ttlSeconds, err := redisFixedWindowTake(
			c.Request.Context(),
			redisIPRateLimitKey(EmailVerificationTargetMark, email),
			EmailVerificationTargetMaxRequests,
			EmailVerificationTargetDuration,
		)
		if err != nil {
			// Redis 故障：退化为内存口径，保证限流不因故障失效
			return inMemoryEmailTargetTake(email)
		}
		if !allowed {
			writeEmailTargetLimited(c, ttlSeconds)
			return false
		}
		return true
	}
	if !inMemoryEmailTargetTake(email) {
		writeEmailTargetLimited(c, EmailVerificationTargetDuration)
		return false
	}
	return true
}

func inMemoryEmailTargetTake(email string) bool {
	return inMemoryRateLimiter.Request(
		EmailVerificationTargetMark+":"+email,
		EmailVerificationTargetMaxRequests,
		EmailVerificationTargetDuration,
	)
}

func writeEmailTargetLimited(c *gin.Context, ttlSeconds int64) {
	if ttlSeconds > 0 {
		c.Header("Retry-After", strconv.FormatInt(ttlSeconds, 10))
	}
	common.ApiErrorStatus(c, http.StatusTooManyRequests, common.NewMessage("Too many verification emails for this address, please try again later."))
	c.Abort()
}

func redisEmailVerificationRateLimiter(c *gin.Context) {
	allowed, _, ttlSeconds, err := redisFixedWindowTake(
		c.Request.Context(),
		redisIPRateLimitKey(EmailVerificationRateLimitMark, c.ClientIP()),
		EmailVerificationMaxRequests,
		EmailVerificationDuration,
	)
	if err != nil {
		memoryEmailVerificationRateLimiter(c)
		return
	}
	if !allowed {
		waitSeconds := int64(EmailVerificationDuration)
		if ttlSeconds > 0 {
			waitSeconds = ttlSeconds
		}
		common.ApiErrorStatus(c, http.StatusTooManyRequests, common.NewMessage("Please wait {{seconds}} seconds before requesting another verification code.", map[string]any{"seconds": waitSeconds}))
		c.Abort()
		return
	}
	if !emailVerificationTargetAllowed(c, true) {
		return
	}
	c.Next()
}

func memoryEmailVerificationRateLimiter(c *gin.Context) {
	key := EmailVerificationRateLimitMark + ":" + c.ClientIP()

	if !inMemoryRateLimiter.Request(key, EmailVerificationMaxRequests, EmailVerificationDuration) {
		common.ApiErrorStatus(c, http.StatusTooManyRequests, common.NewMessage("Please wait before requesting another verification code."))
		c.Abort()
		return
	}
	if !emailVerificationTargetAllowed(c, false) {
		return
	}
	c.Next()
}

// EmailVerificationRateLimit 双维度限流：IP（30s ≤ 2 次）+ 目标邮箱（1h ≤ 10 封）。
// 两个维度均始终生效，不受 CriticalRateLimitEnable 开关影响。
// Redis 不可用时回退到进程内存限流（单实例口径，与其它限流器一致）。
func EmailVerificationRateLimit() gin.HandlerFunc {
	// Keep the fallback ready before requests arrive so a concurrent Redis
	// outage cannot race the in-memory limiter's first initialization.
	inMemoryRateLimiter.Init(common.RateLimitKeyExpirationDuration)
	return func(c *gin.Context) {
		if common.RedisEnabled {
			redisEmailVerificationRateLimiter(c)
		} else {
			memoryEmailVerificationRateLimiter(c)
		}
	}
}
