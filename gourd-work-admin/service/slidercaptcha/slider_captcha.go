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
	// TileX 下发给客户端的滑块起始横坐标。行为校验要用它把「提交坐标」换算成
	// 「实际拖动位移」，再与轨迹终点比对。
	TileX int `json:"tile_x"`
	// IssuedAt 下发挑战的 Unix 毫秒时刻。服务端用它算「看图 → 瞄准 → 拖动」的
	// 最短耗时；客户端上报的轨迹时间戳不可信（攻击者可以随意伪造），只有这个是权威的。
	IssuedAt int64 `json:"issued_at"`
}

// TicketPurpose 一次性 ticket 的用途。签发时写入、消费时比对，
// 避免一张票被跨接口挪用（例如用发码接口换来的票去打登录）。
type TicketPurpose string

const (
	// PurposeLogin 登录（POST /api/user/login）
	PurposeLogin TicketPurpose = "login"
	// PurposeRegister 注册（POST /api/user/register）
	PurposeRegister TicketPurpose = "register"
	// PurposeEmail 发注册验证码（GET /api/verification）
	PurposeEmail TicketPurpose = "email"
	// PurposeReset 找回密码发信（GET /api/reset_password）
	PurposeReset TicketPurpose = "reset"
	// PurposeCheckin 签到（POST /api/user/checkin）
	PurposeCheckin TicketPurpose = "checkin"
	// PurposeAny 不限用途。**只允许**内部签发的票据使用
	// （注册成功附带的自动登录票、单元测试），滑块校验签发的票必须带具体用途。
	PurposeAny TicketPurpose = ""
)

// ticketRecord 存入存储的票据内容。旧格式是裸 IP 字符串，
// 兼容读取见 readTicketRecord。
type ticketRecord struct {
	IP      string        `json:"ip"`
	Purpose TicketPurpose `json:"purpose"`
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
	raw, _ := json.Marshal(challenge{
		X:        block.X,
		Y:        block.Y,
		IP:       clientIP,
		TileX:    block.DX,
		IssuedAt: time.Now().UnixMilli(),
	})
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

// VerifyAndIssueTicket 校验滑动坐标与拖动行为；成功则原子消费挑战并签发
// 一次性 ticket（绑定 IP 与用途）。
//
// purpose 不能是 PurposeAny：滑块换来的票必须声明它将被用于哪个接口，
// 由 CaptchaCheck 在消费时比对，防止跨接口挪用。
func VerifyAndIssueTicket(id string, x, y int, clientIP string, purpose TicketPurpose, trail Trail) (string, error) {
	if id == "" {
		return "", ErrInvalid
	}
	if purpose == PurposeAny {
		return "", fmt.Errorf("%w: ticket purpose is required", ErrInvalid)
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
	// 行为校验先于坐标校验：攻击者不带轨迹时，坐标是否猜对都不该泄漏任何信号
	// （否则「行为校验失败」与「坐标错误」的区别会变成调参预言机）。
	solveElapsed := time.Now().UnixMilli() - ch.IssuedAt
	if ch.IssuedAt > 0 {
		if err := BehaviorPolicy.Validate(trail, x-ch.TileX, solveElapsed); err != nil {
			return "", err
		}
	}
	if !slide.Validate(x, y, ch.X, ch.Y, padding) {
		return "", ErrInvalid
	}
	ticket, err := common.GenerateRandomCharsKey(40)
	if err != nil {
		return "", ErrUnavailable
	}
	if err := storeSetTicket(ticket, clientIP, purpose, ticketTTL); err != nil {
		return "", ErrUnavailable
	}
	return ticket, nil
}

// ConsumeTicket 原子消费 ticket；true = 有效。
//
// IP 不一致或用途不匹配都拒绝。用途不匹配同样会消费掉这张票（storeTake 先删后判），
// 避免攻击者拿着偷来的票反复试各个接口。
func ConsumeTicket(ticket string, clientIP string, purpose TicketPurpose) bool {
	if ticket == "" {
		return false
	}
	raw, ok := storeTake(ticketPrefix + ticket)
	if !ok {
		return false
	}
	rec := readTicketRecord(raw)
	if rec.IP != "" && clientIP != "" && rec.IP != clientIP {
		return false
	}
	// PurposeAny（内部签发的票）放行；其余必须精确匹配。
	if rec.Purpose != PurposeAny && rec.Purpose != purpose {
		return false
	}
	return true
}

// readTicketRecord 解析存储里的票据内容。
// 兼容旧格式（裸 IP 字符串）：升级前签发的票没有用途字段，按 PurposeAny 处理，
// 否则滚动发布期间会出现「刚过完滑块就全部被拒」。
func readTicketRecord(raw string) ticketRecord {
	var rec ticketRecord
	if json.Unmarshal([]byte(raw), &rec) == nil {
		return rec
	}
	return ticketRecord{IP: raw}
}

// IssueTicketForTest 直接签发一张不限用途的有效 ticket，仅供其他包的单元测试
// 构造中间件用例。生产代码禁止调用。
func IssueTicketForTest(clientIP string) string {
	return issueTicket(clientIP, PurposeAny, ticketTTL)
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
// 【为什么用途必须是 PurposeLogin 而不是 PurposeAny】这张票只会被用于紧随其后的
// 那一次自动登录。绑成 login 后，它无法被挪去发码/签到；即使从响应体里被截获，
// 攻击面也只有「替该 IP 登录一次」，而不是通用的人机校验通行证。
//
// 失败一律返回空串：签发失败不能影响注册本身（用户账号已经建好），
// 客户端拿到空串时仍按「旧后台无该字段」处理，由后续流程决定是否放行。
func IssueRegisterLoginTicket(clientIP string) string {
	return issueTicket(clientIP, PurposeLogin, registerLoginTicketTTL)
}

func issueTicket(clientIP string, purpose TicketPurpose, ttl time.Duration) string {
	ticket, err := common.GenerateRandomCharsKey(40)
	if err != nil {
		return ""
	}
	if storeSetTicket(ticket, clientIP, purpose, ttl) != nil {
		return ""
	}
	return ticket
}

// storeSetTicket 写入一张绑定 IP 与用途的票据。
func storeSetTicket(ticket, clientIP string, purpose TicketPurpose, ttl time.Duration) error {
	raw, err := json.Marshal(ticketRecord{IP: clientIP, Purpose: purpose})
	if err != nil {
		return err
	}
	return storeSet(ticketPrefix+ticket, string(raw), ttl)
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
