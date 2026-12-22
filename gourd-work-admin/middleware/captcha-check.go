package middleware

import (
	"net/http"
	"net/url"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service/slidercaptcha"

	"github.com/gin-gonic/gin"
)

// CaptchaTicketParam 受保护接口读取一次性滑块票据的参数名（query 或 JSON body）。
const CaptchaTicketParam = "captcha_ticket"

type turnstileCheckResponse struct {
	Success bool `json:"success"`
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
		if common.TurnstileCheckEnabled {
			c.Header("X-Captcha-Provider", common.CaptchaProviderTurnstile)
			turnstileVerify(c)
			return
		}
		c.Next()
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
	response := c.Query("turnstile")
	if response == "" {
		common.ApiErrorT(c, "Turnstile token is empty")
		c.Abort()
		return
	}
	rawRes, err := http.PostForm("https://challenges.cloudflare.com/turnstile/v0/siteverify", url.Values{
		"secret":   {common.TurnstileSecretKey},
		"response": {response},
		"remoteip": {c.ClientIP()},
	})
	if err != nil {
		common.SysLog(err.Error())
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": err.Error(),
		})
		c.Abort()
		return
	}
	defer rawRes.Body.Close()
	var res turnstileCheckResponse
	err = common.DecodeJson(rawRes.Body, &res)
	if err != nil {
		common.SysLog(err.Error())
		c.JSON(http.StatusOK, gin.H{
			"success": false,
			"message": err.Error(),
		})
		c.Abort()
		return
	}
	if !res.Success {
		common.ApiErrorT(c, "Turnstile verification failed, please refresh and try again!")
		c.Abort()
		return
	}
	c.Next()
}
