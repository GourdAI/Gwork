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
//
// 【收紧说明】原配额（Generate 20 / Verify 40 每 20 分钟）按「坐标盲猜单次命中约
// 8.5%」算是宽容的：40 次 verify 能撞出约 3 张票。加入行为校验后盲猜已不可行，
// 但配额同时承担「AI 识图 + 合成轨迹」这类高成本攻击的兜底，故一并收紧。
const (
	sliderGenerateLimitNum      = 10 // 每 IP 每 20 分钟最多取 10 次挑战
	sliderGenerateLimitDuration = int64(20 * 60)
	sliderVerifyLimitNum        = 15 // 每 IP 每 20 分钟最多提交 15 次校验
	sliderVerifyLimitDuration   = int64(20 * 60)

	// 校验失败惩罚窗口：同一 IP 在窗口内失败达到阈值后，后续提交直接被拒。
	// 行为校验失败的请求本来就不该来自真人，不惩罚就等于没有行为校验。
	sliderFailureLimitNum      = 8 // 每 IP 每 20 分钟最多失败 8 次
	sliderFailureLimitDuration = int64(20 * 60)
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

// sliderFailureBlocked 该 IP 是否已因连续失败被惩罚窗口拦住。
// 失败计数由 slidercaptcha 维护（Redis 优先、内存兜底），这里只读不写：
// 若在提交路径上用「计数即递增」的方式检查，正常提交也会把惩罚额度耗光。
func sliderFailureBlocked(c *gin.Context) (bool, int64) {
	return slidercaptcha.VerifyFailureBlocked(c.ClientIP())
}

// recordSliderFailure 记一次校验失败。
//
// 【为什么只罚失败、不罚成功】成功意味着真人通过（或是攻击者真的过了行为校验），
// 惩罚成功会把正常用户的连续操作（登录后紧接发码）误伤。
func recordSliderFailure(c *gin.Context) {
	slidercaptcha.RecordVerifyFailure(c.ClientIP())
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
	// Purpose 声明这张票将被用于哪个接口，由 CaptchaCheck 在消费时比对。
	// 缺失即视为非法：一张用途不明的票等价于通用通行证。
	Purpose string `json:"purpose"`
	// 拖动轨迹。T 为相对拖动起点的毫秒偏移，X 为累计横向位移（原图像素）。
	// 缺轨迹的请求会被行为校验拒绝（见 slidercaptcha.BehaviorPolicy）。
	TrailT []int64 `json:"trail_t"`
	TrailX []int   `json:"trail_x"`
}

// VerifySliderCaptcha 校验滑动坐标与拖动行为并签发一次性 captcha_ticket
// （POST /api/captcha/slider/verify）。
// 挑战无论成功失败都被消费；失败需重新获取挑战，并计入该 IP 的失败惩罚窗口。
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
	if blocked, ttl := sliderFailureBlocked(c); blocked {
		sliderRateLimited(c, ttl, sliderFailureLimitDuration)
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
	purpose, ok := parseTicketPurpose(req.Purpose)
	if !ok {
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"code":    "CAPTCHA_INVALID",
			"message": "Invalid parameters",
		})
		return
	}
	ticket, err := slidercaptcha.VerifyAndIssueTicket(
		req.ID, req.X, req.Y, c.ClientIP(), purpose,
		slidercaptcha.Trail{T: req.TrailT, X: req.TrailX},
	)
	if err != nil {
		// 行为校验失败必须计入惩罚窗口，且不能把具体原因回给客户端
		// （否则校验规则会变成攻击者的调参预言机）。
		if errors.Is(err, slidercaptcha.ErrBehavior) || errors.Is(err, slidercaptcha.ErrInvalid) {
			recordSliderFailure(c)
			common.SysLog(common.LogText("slider captcha rejected (ip=%s): %s", c.ClientIP(), err.Error()))
		}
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

// parseTicketPurpose 只接受受保护接口的具体用途；PurposeAny（空串）不是合法输入，
// 因为它会让一张票变成可跨接口挪用的通用通行证。
func parseTicketPurpose(raw string) (slidercaptcha.TicketPurpose, bool) {
	switch slidercaptcha.TicketPurpose(raw) {
	case slidercaptcha.PurposeLogin:
		return slidercaptcha.PurposeLogin, true
	case slidercaptcha.PurposeRegister:
		return slidercaptcha.PurposeRegister, true
	case slidercaptcha.PurposeEmail:
		return slidercaptcha.PurposeEmail, true
	case slidercaptcha.PurposeReset:
		return slidercaptcha.PurposeReset, true
	case slidercaptcha.PurposeCheckin:
		return slidercaptcha.PurposeCheckin, true
	default:
		return slidercaptcha.PurposeAny, false
	}
}
