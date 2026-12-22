package middleware

import (
	"bytes"
	"io"
	"net/http/httptest"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/service/slidercaptcha"

	"github.com/gin-gonic/gin"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func withProvider(t *testing.T, provider string) {
	t.Helper()
	prev := common.CaptchaProvider
	prevRedis := common.RedisEnabled
	common.SetCaptchaProvider(provider)
	common.RedisEnabled = false // 走内存兜底
	t.Cleanup(func() {
		common.SetCaptchaProvider(prev)
		common.RedisEnabled = prevRedis
	})
}

func newCaptchaContext(method, path string, body []byte) (*gin.Context, *httptest.ResponseRecorder) {
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	var req = httptest.NewRequest(method, path, nil)
	if body != nil {
		req = httptest.NewRequest(method, path, io.NopCloser(bytes.NewReader(body)))
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	return c, w
}

func TestCaptchaCheckClosePasses(t *testing.T) {
	withProvider(t, common.CaptchaProviderClose)
	c, w := newCaptchaContext("POST", "/api/user/login", []byte(`{"username":"a"}`))
	CaptchaCheck(slidercaptcha.PurposeLogin)(c)
	if c.IsAborted() {
		t.Fatalf("close provider should pass, got %s", w.Body.String())
	}
}

func TestCaptchaCheckSliderMissingTicketAborts(t *testing.T) {
	withProvider(t, common.CaptchaProviderSlider)
	c, w := newCaptchaContext("POST", "/api/user/login", []byte(`{"username":"a"}`))
	CaptchaCheck(slidercaptcha.PurposeLogin)(c)
	if !c.IsAborted() {
		t.Fatal("missing ticket should abort")
	}
	if w.Header().Get("X-Captcha-Provider") != "slider" {
		t.Fatal("provider header missing")
	}
}

func TestCaptchaCheckSliderQueryTicketAndReplay(t *testing.T) {
	withProvider(t, common.CaptchaProviderSlider)
	ticket := slidercaptcha.IssueTicketForTest("")

	c, _ := newCaptchaContext("GET", "/api/verification?captcha_ticket="+ticket, nil)
	CaptchaCheck(slidercaptcha.PurposeLogin)(c)
	if c.IsAborted() {
		t.Fatal("valid query ticket should pass")
	}

	c2, _ := newCaptchaContext("GET", "/api/verification?captcha_ticket="+ticket, nil)
	CaptchaCheck(slidercaptcha.PurposeLogin)(c2)
	if !c2.IsAborted() {
		t.Fatal("replayed ticket should be rejected")
	}
}

func TestCaptchaCheckSliderBodyTicket(t *testing.T) {
	withProvider(t, common.CaptchaProviderSlider)
	ticket := slidercaptcha.IssueTicketForTest("")
	body := []byte(`{"captcha_ticket":"` + ticket + `","username":"a"}`)
	c, _ := newCaptchaContext("POST", "/api/user/login", body)
	CaptchaCheck(slidercaptcha.PurposeLogin)(c)
	if c.IsAborted() {
		t.Fatal("valid body ticket should pass")
	}
}

func TestCaptchaCheckSliderIPMismatchRejected(t *testing.T) {
	withProvider(t, common.CaptchaProviderSlider)
	ticket := slidercaptcha.IssueTicketForTest("10.0.0.1")
	// httptest 默认 RemoteAddr 为 192.0.2.1:1234，与 ticket 绑定 IP 不一致
	c, _ := newCaptchaContext("GET", "/api/verification?captcha_ticket="+ticket, nil)
	CaptchaCheck(slidercaptcha.PurposeLogin)(c)
	if !c.IsAborted() {
		t.Fatal("ip mismatch should be rejected")
	}
}

func TestCaptchaCheckTurnstileWhenEnabled(t *testing.T) {
	withProvider(t, common.CaptchaProviderTurnstile)
	c, w := newCaptchaContext("POST", "/api/user/login", []byte(`{}`))
	CaptchaCheck(slidercaptcha.PurposeLogin)(c)
	if !c.IsAborted() {
		t.Fatal("turnstile without token should abort")
	}
	if w.Header().Get("X-Captcha-Provider") != "turnstile" {
		t.Fatal("provider header should be turnstile")
	}
}
