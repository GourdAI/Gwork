package middleware

import (
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service/slidercaptcha"

	"github.com/gin-gonic/gin"
)

// CaptchaTicketParam 受保护接口读取一次性滑块票据的参数名（query 或 JSON body）。
const CaptchaTicketParam = "captcha_ticket"

// turnstileClient 对齐上游 rc.53 加固：10s 超时、不跟随重定向，
// 避免 Cloudflare 端点异常时挂死请求或被重定向带偏。
var turnstileClient = &http.Client{
	Timeout: 10 * time.Second,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

// CaptchaCheck 统一人机校验入口：按 common.CaptchaProvider 分派。
//   - turnstile：沿用 Cloudflare Turnstile（query turnstile=<token>）
//   - slider：  自建拼图滑块，消费一次性 captcha_ticket
//   - close：   放行
//
// purpose 声明本路由接受的票据用途，slider 模式下与票据签发时写入的用途精确比对：
// 一张为「发验证码」换来的票不能拿去打登录或注册。**每个挂载点都必须显式传入**，
// 不提供无参默认值 —— 漏传就等于退回「通用票」，而通用票正是本次要堵的漏洞。
//
// 所有模式均在成功/失败后写 X-Captcha-Provider 头，便于客户端识别当前模式。
func CaptchaCheck(purpose slidercaptcha.TicketPurpose) gin.HandlerFunc {
	return func(c *gin.Context) {
		provider := common.CaptchaProvider
		if provider == common.CaptchaProviderSlider {
			c.Header("X-Captcha-Provider", provider)
			ticket := c.Query(CaptchaTicketParam)
			if ticket == "" {
				// POST JSON：从 body 读取后再放回（body 已由 BodyStorage 中间件缓冲）
				ticket = captchaTicketFromBody(c)
			}
			if ticket == "" {
				captchaRequired(c, "Captcha ticket is empty")
				return
			}
			if !slidercaptcha.ConsumeTicket(ticket, c.ClientIP(), purpose) {
				captchaRequired(c, "Captcha verification failed, please verify again")
				return
			}
			c.Next()
			return
		}
		common.OptionMapRWMutex.RLock()
		enabled := common.TurnstileCheckEnabled
		common.OptionMapRWMutex.RUnlock()
		if enabled {
			c.Header("X-Captcha-Provider", common.CaptchaProviderTurnstile)
			turnstileVerify(c)
			return
		}
		c.Next()
	}
}

// TurnstileCheck 仅校验 Cloudflare Turnstile 的精简入口（上游 rc.53 形态）。
// 业务路由一律使用 CaptchaCheck；此入口保留给只支持 Turnstile 的调用方与测试。
func TurnstileCheck() gin.HandlerFunc {
	return func(c *gin.Context) {
		common.OptionMapRWMutex.RLock()
		enabled := common.TurnstileCheckEnabled
		common.OptionMapRWMutex.RUnlock()
		if !enabled {
			c.Next()
			return
		}
		turnstileVerify(c)
	}
}

func captchaRequired(c *gin.Context, msg string) {
	c.Header("X-Captcha-Provider", common.CaptchaProviderSlider)
	c.JSON(http.StatusOK, gin.H{
		"success": false,
		"code":    "CAPTCHA_REQUIRED",
		"message": msg,
	})
	c.Abort()
}

// captchaTicketFromBody 从可重放 JSON body 读取 captcha_ticket（UnmarshalBodyReusable 会回放 body，
// 之后的 controller 仍可正常解码）。
func captchaTicketFromBody(c *gin.Context) string {
	var probe struct {
		Ticket string `json:"captcha_ticket"`
	}
	if err := common.UnmarshalBodyReusable(c, &probe); err != nil {
		return ""
	}
	return probe.Ticket
}

func turnstileVerify(c *gin.Context) {
	common.OptionMapRWMutex.RLock()
	secret := common.TurnstileSecretKey
	common.OptionMapRWMutex.RUnlock()
	token := strings.TrimSpace(c.Query("turnstile"))
	if token == "" {
		common.ApiErrorT(c, "Turnstile token is empty")
		c.Abort()
		return
	}
	if !verifyTurnstile(c, secret, token) {
		common.ApiErrorT(c, "Turnstile verification failed, please refresh and try again!")
		c.Abort()
		return
	}
	c.Next()
}

// verifyTurnstile 对齐上游 rc.53：空密钥/超长 token 直接拒绝；带请求上下文、
// 限流响应体大小；网络细节只进系统日志，不回给客户端。
func verifyTurnstile(c *gin.Context, secret, token string) bool {
	if strings.TrimSpace(secret) == "" || len(token) > 2048 {
		return false
	}
	form := url.Values{
		"secret":   {secret},
		"response": {token},
		"remoteip": {c.ClientIP()},
	}
	req, err := http.NewRequestWithContext(c.Request.Context(), http.MethodPost,
		"https://challenges.cloudflare.com/turnstile/v0/siteverify", strings.NewReader(form.Encode()))
	if err != nil {
		return false
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := turnstileClient.Do(req)
	if err != nil {
		common.SysError(common.LogText("Turnstile verification request failed"))
		return false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		common.SysError(common.LogText("Turnstile verification returned HTTP %d", resp.StatusCode))
		return false
	}
	var result struct {
		Success bool `json:"success"`
	}
	return common.DecodeJsonBody(io.LimitReader(resp.Body, 64<<10), &result) == nil && result.Success
}
