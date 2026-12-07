package controller

import (
	"errors"
	"net/http"
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/service/slidercaptcha"

	"github.com/gin-gonic/gin"
)

// 滑块接口的独立限流：**始终生效**，不受 CriticalRateLimitEnable 开关影响。
// CriticalRateLimit 默认关闭；若只依赖它，攻击者可无限刷 Generate（把存储灌满）
// 和 Verify（暴力枚举坐标），人机校验形同虚设。
const (
	sliderGenerateLimitNum      = 20 // 每 IP 每 20 分钟最多取 20 次挑战
	sliderGenerateLimitDuration = int64(20 * 60)
	sliderVerifyLimitNum        = 40 // 每 IP 每 20 分钟最多提交 40 次校验
	sliderVerifyLimitDuration   = int64(20 * 60)
)

var (
	sliderGenerateLimiter common.InMemoryRateLimiter
	sliderVerifyLimiter   common.InMemoryRateLimiter
)

func init() {
	sliderGenerateLimiter.Init(common.RateLimitKeyExpirationDuration)
	sliderVerifyLimiter.Init(common.RateLimitKeyExpirationDuration)
}

// sliderRateLimited Redis 路径带真实 TTL；内存兜底不返回剩余窗口，按整个窗口
// 作为保守上限（与 middleware.writeRateLimit 口径一致）。
func sliderRateLimited(c *gin.Context, ttl, fallback int64) {
	if ttl <= 0 {
		ttl = fallback
	}
	c.Header("Retry-After", strconv.FormatInt(ttl, 10))
	c.JSON(http.StatusOK, gin.H{
		"success": false,
		"code":    "CAPTCHA_RATE_LIMITED",
		"message": "Too many captcha requests, please try again later",
	})
	c.Abort()
}

// sliderRateLimitTake 滑块接口限流：Redis 固定窗口优先（多实例共享计数器），
// Redis 未启用/故障时回退进程内存限流（与其它限流器口径一致，故障不拒服）。
func sliderRateLimitTake(c *gin.Context, mark string, limiter *common.InMemoryRateLimiter, max int, duration int64) (bool, int64) {
	ip := c.ClientIP()
	if common.RedisEnabled {
		allowed, ttl, err := middleware.FixedWindowTake(c.Request.Context(), mark, ip, max, duration)
		if err == nil {
			return allowed, ttl
		}
		common.SysLog("slider captcha rate limit fallback to memory: " + err.Error())
	}
	return limiter.Request(mark+":"+ip, max, duration), 0
}

// GetSliderCaptcha 生成一次拼图滑块挑战（GET /api/captcha/slider）。
// 仅在 common.CaptchaProvider == slider 时可用；返回数据不含答案坐标。
func GetSliderCaptcha(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if allowed, ttl := sliderRateLimitTake(c, "CG", &sliderGenerateLimiter, sliderGenerateLimitNum, sliderGenerateLimitDuration); !allowed {
		sliderRateLimited(c, ttl, sliderGenerateLimitDuration)
		return
	}
	if !common.SliderCaptchaEnabled() {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"code":    "CAPTCHA_DISABLED",
			"message": "Slider captcha is not enabled",
		})
		return
	}
	data, err := slidercaptcha.Generate(c.ClientIP())
	if err != nil {
		common.SysError("generate slider captcha: " + err.Error())
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"code":    "CAPTCHA_UNAVAILABLE",
			"message": "Failed to generate captcha, please try again later",
		})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": data})
}

type sliderCaptchaVerifyRequest struct {
	ID string `json:"id"`
	X  int    `json:"x"`
	Y  int    `json:"y"`
}

// VerifySliderCaptcha 校验滑动坐标并签发一次性 captcha_ticket（POST /api/captcha/slider/verify）。
// 挑战无论成功失败都被消费；失败需重新获取挑战。
func VerifySliderCaptcha(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if allowed, ttl := sliderRateLimitTake(c, "CV", &sliderVerifyLimiter, sliderVerifyLimitNum, sliderVerifyLimitDuration); !allowed {
		sliderRateLimited(c, ttl, sliderVerifyLimitDuration)
		return
	}
	if !common.SliderCaptchaEnabled() {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"code":    "CAPTCHA_DISABLED",
			"message": "Slider captcha is not enabled",
		})
		return
	}
	var req sliderCaptchaVerifyRequest
	if err := common.DecodeJson(c.Request.Body, &req); err != nil || req.ID == "" {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"code":    "CAPTCHA_INVALID",
			"message": "Invalid parameters",
		})
		return
	}
	ticket, err := slidercaptcha.VerifyAndIssueTicket(req.ID, req.X, req.Y, c.ClientIP())
	if err != nil {
		code := "CAPTCHA_FAILED"
		msg := "Verification failed, please try again"
		if errors.Is(err, slidercaptcha.ErrExpired) {
			code = "CAPTCHA_EXPIRED"
			msg = "Captcha expired, please try again"
		} else if errors.Is(err, slidercaptcha.ErrUnavailable) {
			code = "CAPTCHA_UNAVAILABLE"
			msg = "Failed to verify captcha, please try again later"
		}
		c.JSON(http.StatusOK, gin.H{"success": false, "code": code, "message": msg})
		return
	}
	c.JSON(http.StatusOK, gin.H{"success": true, "data": gin.H{"captcha_ticket": ticket}})
}
