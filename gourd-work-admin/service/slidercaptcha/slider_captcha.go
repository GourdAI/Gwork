package slidercaptcha

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	imagesv2 "github.com/wenlng/go-captcha-assets/resources/imagesv2"
	"github.com/wenlng/go-captcha-assets/resources/tiles"
	"github.com/wenlng/go-captcha/v2/slide"
)

// 自建拼图滑块人机校验（github.com/wenlng/go-captcha/v2 + 内嵌素材）。
//
// 流程：
//  1. Generate → 主图(base64 JPEG)+滑块图(base64 PNG)+展示坐标；目标坐标 X/Y 只存服务端
//     （Redis 优先，无 Redis 时单机内存兜底），key captcha:slide:<id>，TTL 2 分钟。
//  2. VerifyAndIssueTicket → 校验坐标；成功后原子删除挑战并签发一次性 ticket，
//     key captcha:ticket:<ticket>，TTL 5 分钟，绑定客户端 IP。
//  3. CaptchaCheck 中间件消费请求里的 captcha_ticket（一次性，防重放）。

const (
	challengeTTL    = 2 * time.Minute
	ticketTTL       = 5 * time.Minute
	challengePrefix = "captcha:slide:"
	ticketPrefix    = "captcha:ticket:"
	padding         = 6 // 像素容差
	masterWidth     = 300
	masterHeight    = 220
	memStoreMax     = 5000
)

var (
	ErrInvalid     = errors.New("captcha verification failed")
	ErrExpired     = errors.New("captcha expired")
	ErrUnavailable = errors.New("captcha service unavailable")
)

type challenge struct {
	X  int    `json:"x"`
	Y  int    `json:"y"`
	IP string `json:"ip"`
}

// PublicData 下发给客户端的挑战数据，绝不含目标坐标。
type PublicData struct {
	ID          string `json:"id"`
	MasterImage string `json:"master_image"`
	TileImage   string `json:"tile_image"`
	TileX       int    `json:"tile_x"`
	TileY       int    `json:"tile_y"`
	TileWidth   int    `json:"tile_width"`
	TileHeight  int    `json:"tile_height"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
}

var (
	initOnce sync.Once
	capt     slide.Captcha
	initErr  error

	memMu    sync.Mutex
	memItems = map[string]memItem{}
)

type memItem struct {
	value   string
	expires time.Time
}

// Init 惰性初始化 go-captcha（内嵌素材，无外部文件依赖）。
func Init() error {
	initOnce.Do(func() {
		imgs, err := imagesv2.GetImages()
		if err != nil {
			initErr = fmt.Errorf("load captcha backgrounds: %w", err)
			return
		}
		graphs, err := tiles.GetTiles()
		if err != nil {
			initErr = fmt.Errorf("load captcha tiles: %w", err)
			return
		}
		newGraphs := make([]*slide.GraphImage, 0, len(graphs))
		for _, g := range graphs {
			newGraphs = append(newGraphs, &slide.GraphImage{
				OverlayImage: g.OverlayImage,
				MaskImage:    g.MaskImage,
				ShadowImage:  g.ShadowImage,
			})
		}
		builder := slide.NewBuilder(
			slide.WithGenGraphNumber(1),
			slide.WithEnableGraphVerticalRandom(true),
		)
		builder.SetResources(
			slide.WithGraphImages(newGraphs),
			slide.WithBackgrounds(imgs),
		)
		// 【契约锁·勿改】必须用 Make()（ModeBasic），不能用 MakeDragDrop()（ModeDrag）。
		//
		// 三端（web / 桌面 / 移动）统一按「拼图只沿横轴滑」实现：客户端提交
		//   x = tile_x + 横向拖动量，y = tile_y
		// 而服务端校验 slide.Validate(x, y, ch.X, ch.Y, padding) 用的是**目标**坐标。
		// 这要求下发的 tile_y 必须等于目标 Y。go-captcha v2.0.5 的 slide.go:153-159：
		//   ModeBasic → block.DY = block.Y（tile_y 即目标 Y）✔
		//   ModeDrag  → block.DY = tilePoint.Y（死区起始位，与目标 Y 无关）✘
		// 一旦改成 MakeDragDrop()，tile_y 就不再是目标 Y，三端校验会**全部失败**，
		// 且症状是「滑块永远验证不通过」，极难定位。Generate() 里有运行时守卫，
		// slider_captcha_test.go 有回归锁，改这里前请先看那两处。
		capt = builder.Make()
	})
	return initErr
}

// Generate 生成一次挑战并落库，返回可下发给客户端的数据。
func Generate(clientIP string) (*PublicData, error) {
	if err := Init(); err != nil {
		return nil, err
	}
	data, err := capt.Generate()
	if err != nil {
		return nil, fmt.Errorf("generate captcha: %w", err)
	}
	block := data.GetData()
	if block == nil {
		return nil, ErrUnavailable
	}
	// 【契约守卫】ModeBasic 下 DY 必须等于目标 Y（见 Init 的契约锁注释）。
	// 若将来有人把 Make() 换成 MakeDragDrop()，这里会立刻让请求失败，
	// 而不是让三端用户看到「滑块怎么拖都验证不过」。
	if block.DY != block.Y {
		return nil, fmt.Errorf("%w: slider tile_y must equal target Y (got tile_y=%d, target=%d); "+
			"ModeBasic (Make) is required", ErrUnavailable, block.DY, block.Y)
	}
	master, err := data.GetMasterImage().ToBase64()
	if err != nil {
		return nil, err
	}
	tile, err := data.GetTileImage().ToBase64()
	if err != nil {
		return nil, err
	}
	id := common.GetUUID()
	raw, _ := json.Marshal(challenge{X: block.X, Y: block.Y, IP: clientIP})
	if err := storeSet(challengePrefix+id, string(raw), challengeTTL); err != nil {
		return nil, ErrUnavailable
	}
	return &PublicData{
		ID:          id,
		MasterImage: master,
		TileImage:   tile,
		TileX:       block.DX,
		TileY:       block.DY,
		TileWidth:   block.Width,
		TileHeight:  block.Height,
		Width:       masterWidth,
		Height:      masterHeight,
	}, nil
}

// VerifyAndIssueTicket 校验滑动坐标；成功则原子消费挑战并签发一次性 ticket（绑定 IP）。
func VerifyAndIssueTicket(id string, x, y int, clientIP string) (string, error) {
	if id == "" {
		return "", ErrInvalid
	}
	raw, ok := storeTake(challengePrefix + id)
	if !ok {
		return "", ErrExpired
	}
	var ch challenge
	if json.Unmarshal([]byte(raw), &ch) != nil {
		return "", ErrUnavailable
	}
	if ch.IP != "" && clientIP != "" && ch.IP != clientIP {
		return "", ErrInvalid
	}
	if !slide.Validate(x, y, ch.X, ch.Y, padding) {
		return "", ErrInvalid
	}
	ticket, err := common.GenerateRandomCharsKey(40)
	if err != nil {
		return "", ErrUnavailable
	}
	if err := storeSet(ticketPrefix+ticket, clientIP, ticketTTL); err != nil {
		return "", ErrUnavailable
	}
	return ticket, nil
}

// ConsumeTicket 原子消费 ticket；true = 有效。IP 不一致拒绝。
func ConsumeTicket(ticket string, clientIP string) bool {
	if ticket == "" {
		return false
	}
	ip, ok := storeTake(ticketPrefix + ticket)
	if !ok {
		return false
	}
	return ip == "" || clientIP == "" || ip == clientIP
}

// IssueTicketForTest 直接签发一张有效 ticket，仅供其他包的单元测试构造中间件用例。
// 生产代码禁止调用。
func IssueTicketForTest(clientIP string) string {
	return issueTicket(clientIP, ticketTTL)
}

// registerLoginTicketTTL 注册成功响应附带的「注册即登录」票据寿命。
// 必须远短于普通 ticketTTL（5 分钟）：这张票是**自动**发到响应体里的，
// 客户端拿到后立刻用于自动登录，不需要长窗口。短 TTL 把泄露价值压到最低。
const registerLoginTicketTTL = 60 * time.Second

// IssueRegisterLoginTicket 注册成功后签发一张短寿命一次性 ticket，绑定发起注册的
// 客户端 IP。桌面端 / 移动端的注册流程是「注册成功后自动用同一组凭据登录」，而
// 登录路由挂了 CaptchaCheck —— 没有这张票，自动登录必然被 CAPTCHA_REQUIRED 拒绝，
// 用户看到的是「注册成功却登不进」。web 端注册后跳转登录页由用户手动过滑块，
// 因此这张票只在滑块模式且签发成功时返回。
//
// 【为什么 IP 绑定是必需的】注册是匿名接口，这张票等价于「免人机校验登录一次」的
// 通行证；不绑 IP 会变成可跨源转发的凭据。ConsumeTicket 在 IP 不一致时直接拒绝。
//
// 失败一律返回空串：签发失败不能影响注册本身（用户账号已经建好），
// 客户端拿到空串时仍按「旧后台无该字段」处理，由后续流程决定是否放行。
func IssueRegisterLoginTicket(clientIP string) string {
	return issueTicket(clientIP, registerLoginTicketTTL)
}

func issueTicket(clientIP string, ttl time.Duration) string {
	ticket, err := common.GenerateRandomCharsKey(40)
	if err != nil {
		return ""
	}
	if storeSet(ticketPrefix+ticket, clientIP, ttl) != nil {
		return ""
	}
	return ticket
}

// ---------- 存储：Redis 优先，内存兜底 ----------

func redisOn() bool { return common.RedisEnabled && common.RDB != nil }

// storeSet 写入；内存兜底满时淘汰最早过期项，绝不因容量拒绝服务。
// （否则攻击者批量 Generate 即可把 store 灌满，让所有登录/注册/发码的
// storeSet 返回 ErrUnavailable —— 一个无需鉴权的 DoS。）
func storeSet(key, value string, ttl time.Duration) error {
	if redisOn() {
		return common.RDB.Set(context.Background(), key, value, ttl).Err()
	}
	memMu.Lock()
	defer memMu.Unlock()
	memSweepLocked()
	if len(memItems) >= memStoreMax {
		evictOldestLocked()
	}
	memItems[key] = memItem{value: value, expires: time.Now().Add(ttl)}
	return nil
}

// evictOldestLocked 淘汰一个最快过期的条目（调用方持有 memMu）。
func evictOldestLocked() {
	var oldestKey string
	var oldest time.Time
	for k, v := range memItems {
		if oldestKey == "" || v.expires.Before(oldest) {
			oldestKey, oldest = k, v.expires
		}
	}
	if oldestKey != "" {
		delete(memItems, oldestKey)
	}
}

// storeTake 原子取出并删除；不存在/过期返回 false。
func storeTake(key string) (string, bool) {
	if redisOn() {
		// GETDEL 要求 Redis ≥6.2；用 Lua 兼容旧版本并保证原子性。
		script := "local v = redis.call('GET', KEYS[1]) if v then redis.call('DEL', KEYS[1]) end return v"
		v, err := common.RDB.Eval(context.Background(), script, []string{key}).Result()
		if err != nil || v == nil {
			return "", false
		}
		s, _ := v.(string)
		return s, s != ""
	}
	memMu.Lock()
	defer memMu.Unlock()
	item, ok := memItems[key]
	if !ok {
		return "", false
	}
	delete(memItems, key)
	if time.Now().After(item.expires) {
		return "", false
	}
	return item.value, true
}

func memSweepLocked() {
	now := time.Now()
	for k, v := range memItems {
		if now.After(v.expires) {
			delete(memItems, k)
		}
	}
}
