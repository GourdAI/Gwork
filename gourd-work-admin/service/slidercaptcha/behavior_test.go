package slidercaptcha

import (
	"errors"
	"testing"

	"github.com/QuantumNous/new-api/common"
)

// 【本次修复的核心回归锁】
//
// 修复前：滑块只校验终点坐标（slide.Validate 的纯区间比较）。目标 X 只有约 150 个
// 取值、容差 ±6px，攻击者「AI 识图 + 直接 POST 坐标」几乎 100% 命中，
// 或纯盲猜单次命中约 8.5%（配合代理池换 IP 即接近 100%）。
//
// 修复后：请求必须附带一条与终点坐标自洽的拖动轨迹。下列每个用例都锁住一条
// 被堵死的绕过路径。任何一条被改松，攻击面就重新打开。

func testPolicy() Policy {
	return Policy{
		Enabled:           true,
		MinPoints:         MinTrailPoints,
		MaxPoints:         MaxTrailPoints,
		MinDurationMS:     MinTrailDurationMS,
		MaxDurationMS:     MaxTrailDurationMS,
		MaxStepPX:         MaxTrailStepPX,
		MaxBacktrackPX:    MaxTrailBacktrackPX,
		EndTolerancePX:    TrailEndTolerancePX,
		MinSolveElapsedMS: MinSolveElapsedMS,
	}
}

// linearTrail 匀速轨迹：n 个采样点，从 0 走到 offset，总耗时 durationMS。
func linearTrail(offset int, n int, durationMS int64) Trail {
	trail := Trail{T: make([]int64, 0, n), X: make([]int, 0, n)}
	for i := 0; i < n; i++ {
		ratio := float64(i) / float64(n-1)
		trail.T = append(trail.T, int64(float64(durationMS)*ratio))
		trail.X = append(trail.X, int(float64(offset)*ratio))
	}
	return trail
}

// --- 攻击路径 1：识图后直接 POST 坐标，不带轨迹 ---

func TestBehaviorRejectsMissingTrail(t *testing.T) {
	p := testPolicy()
	if err := p.Validate(Trail{}, 120, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("empty trail must be rejected, got %v", err)
	}
}

// --- 攻击路径 2：轨迹只有终点（脚本合成 2~4 个点） ---

func TestBehaviorRejectsTooFewPoints(t *testing.T) {
	p := testPolicy()
	for _, n := range []int{1, 2, 3, 4} {
		trail := linearTrail(120, n, 500)
		if err := p.Validate(trail, 120, 5000); !errors.Is(err, ErrBehavior) {
			t.Fatalf("trail with %d points must be rejected, got %v", n, err)
		}
	}
}

// --- 攻击路径 3：轨迹时长压缩到几毫秒（脚本不「瞄准」） ---

func TestBehaviorRejectsTooFastDrag(t *testing.T) {
	p := testPolicy()
	// 199ms < MinTrailDurationMS(200)
	trail := linearTrail(120, 20, 199)
	if err := p.Validate(trail, 120, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("drag faster than %dms must be rejected, got %v", MinTrailDurationMS, err)
	}
	// 边界：正好 200ms 必须通过（阈值是「不低于」，不是「严格大于」）
	trail = linearTrail(120, 20, 200)
	if err := p.Validate(trail, 120, 5000); err != nil {
		t.Fatalf("drag at exactly the minimum must pass, got %v", err)
	}
}

// --- 攻击路径 4：服务端测得的「下发 → 提交」间隔过短 ---
// 客户端可以伪造轨迹时间戳，但服务端时钟测出的间隔无法伪造。
// 这条把「拿到答案后立刻提交」的攻击速率直接压低。

func TestBehaviorRejectsTooFastSolve(t *testing.T) {
	p := testPolicy()
	trail := linearTrail(120, 20, 800)
	if err := p.Validate(trail, 120, MinSolveElapsedMS-1); !errors.Is(err, ErrBehavior) {
		t.Fatalf("solve faster than %dms must be rejected, got %v", MinSolveElapsedMS, err)
	}
	if err := p.Validate(trail, 120, MinSolveElapsedMS); err != nil {
		t.Fatalf("solve at exactly the minimum must pass, got %v", err)
	}
}

// --- 攻击路径 5：轨迹与提交的坐标不自洽（轨迹是随机生成的，坐标是识图得到的） ---

func TestBehaviorRejectsTrailNotMatchingSubmittedX(t *testing.T) {
	p := testPolicy()
	trail := linearTrail(120, 20, 800)
	// 轨迹走到 120，却提交 80（±6px 容差之外）
	if err := p.Validate(trail, 80, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("trail end must match submitted offset, got %v", err)
	}
	// 容差内（3px）必须通过：客户端每个采样点各自取整，会有累积误差
	if err := p.Validate(trail, 120+TrailEndTolerancePX, 5000); err != nil {
		t.Fatalf("offset within tolerance must pass, got %v", err)
	}
	if err := p.Validate(trail, 120-TrailEndTolerancePX, 5000); err != nil {
		t.Fatalf("offset within tolerance must pass, got %v", err)
	}
	if err := p.Validate(trail, 120+TrailEndTolerancePX+1, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("offset just outside tolerance must be rejected, got %v", err)
	}
}

// --- 攻击路径 6：瞬移轨迹（首尾两点直连，中间无采样） ---

func TestBehaviorRejectsTeleportingStep(t *testing.T) {
	p := testPolicy()
	trail := Trail{
		T: []int64{0, 20, 40, 60, 80, 100},
		X: []int{0, 0, 0, 200, 200, 200}, // 单步 200px 瞬移
	}
	if err := p.Validate(trail, 200, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("teleporting step must be rejected, got %v", err)
	}
}

// --- 攻击路径 7：锯齿轨迹（来回抖动，掩盖「直接知道答案」） ---

func TestBehaviorRejectsExcessiveBacktrack(t *testing.T) {
	p := testPolicy()
	trail := Trail{
		T: []int64{0, 40, 80, 120, 160, 200, 240, 280},
		X: []int{0, 100, 100, 10, 100, 100, 100, 100}, // 冲到 100 又退回 10
	}
	if err := p.Validate(trail, 100, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("backtrack beyond %dpx must be rejected, got %v", MaxTrailBacktrackPX, err)
	}
}

// --- 攻击路径 8：时间戳乱序 / 重复（合成轨迹的常见瑕疵） ---

func TestBehaviorRejectsNonIncreasingTimestamps(t *testing.T) {
	p := testPolicy()
	trail := Trail{
		T: []int64{0, 40, 40, 80, 120, 160},
		X: []int{0, 20, 40, 60, 80, 100},
	}
	if err := p.Validate(trail, 100, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("non-increasing timestamps must be rejected, got %v", err)
	}
}

// --- 攻击路径 9：拖动不从起点开始（轨迹与挑战不对应） ---

func TestBehaviorRejectsTrailNotStartingAtZero(t *testing.T) {
	p := testPolicy()
	trail := linearTrail(120, 20, 800)
	trail.X[0] = 30
	if err := p.Validate(trail, 120, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("trail not starting at offset 0 must be rejected, got %v", err)
	}
}

// --- 攻击路径 10：超长数组（内存/CPU 放大） ---

func TestBehaviorRejectsOversizedTrail(t *testing.T) {
	p := testPolicy()
	trail := linearTrail(120, MaxTrailPoints+1, 5000)
	if err := p.Validate(trail, 120, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("trail longer than %d points must be rejected, got %v", MaxTrailPoints, err)
	}
}

// --- 数组长度不一致（畸形请求） ---

func TestBehaviorRejectsLengthMismatch(t *testing.T) {
	p := testPolicy()
	trail := Trail{T: []int64{0, 20, 40}, X: []int{0, 10}}
	if err := p.Validate(trail, 10, 5000); !errors.Is(err, ErrBehavior) {
		t.Fatalf("length mismatch must be rejected, got %v", err)
	}
}

// --- 真人轨迹必须通过（误伤检查） ---

func TestBehaviorAcceptsHumanLikeTrail(t *testing.T) {
	p := testPolicy()
	// 真人：先快后慢，拖过头一点再往回找
	trail := Trail{
		T: []int64{0, 30, 60, 90, 120, 150, 180, 220, 260, 300, 340, 380, 420, 460, 500},
		X: []int{0, 8, 22, 45, 70, 92, 108, 118, 124, 128, 130, 129, 128, 127, 126},
	}
	if err := p.Validate(trail, 126, 3000); err != nil {
		t.Fatalf("human-like trail must pass, got %v", err)
	}
}

// --- 策略关闭时放行（逃生阀） ---

func TestBehaviorDisabledPassesEverything(t *testing.T) {
	p := testPolicy()
	p.Enabled = false
	if err := p.Validate(Trail{}, 999, 0); err != nil {
		t.Fatalf("disabled policy must pass everything, got %v", err)
	}
}

// --- 端到端：完整链路上的行为拦截 ---
//
// 这两条锁住「滑块接口层」的语义：行为校验失败必须先于坐标校验发生，
// 且失败原因不能被坐标是否正确影响（否则就成了调参预言机）。

func TestVerifyRejectsMissingTrailEvenWithCorrectCoordinates(t *testing.T) {
	withMemoryStore(t)
	pub, _ := Generate("1.2.3.4")
	raw, _ := storePeek(challengePrefix + pub.ID)
	ch := decodeChallenge(t, raw)

	// 坐标完全正确（AI 识图场景），但不带轨迹：必须被行为校验拦下
	_, err := VerifyAndIssueTicket(pub.ID, ch.X, ch.Y, "1.2.3.4", PurposeLogin, Trail{})
	if !errors.Is(err, ErrBehavior) {
		t.Fatalf("correct coordinates without trail must be rejected by behavior check, got %v", err)
	}
}

func TestVerifyRejectsTooFastSolve(t *testing.T) {
	withMemoryStore(t)
	// 恢复真实阈值（本用例专门验证它）
	prev := BehaviorPolicy.MinSolveElapsedMS
	BehaviorPolicy.MinSolveElapsedMS = MinSolveElapsedMS
	t.Cleanup(func() { BehaviorPolicy.MinSolveElapsedMS = prev })

	pub, _ := Generate("1.2.3.4")
	raw, _ := storePeek(challengePrefix + pub.ID)
	ch := decodeChallenge(t, raw)

	// 轨迹本身合规，但挑战是「刚刚」下发的：服务端时钟测出的间隔不足
	_, err := VerifyAndIssueTicket(pub.ID, ch.X, ch.Y, "1.2.3.4", PurposeLogin, humanTrail(ch.X-pub.TileX))
	if !errors.Is(err, ErrBehavior) {
		t.Fatalf("solving faster than %dms must be rejected, got %v", MinSolveElapsedMS, err)
	}
}

// --- 用途绑定 ---

func TestVerifyRejectsAnyPurpose(t *testing.T) {
	withMemoryStore(t)
	pub, _ := Generate("1.2.3.4")
	raw, _ := storePeek(challengePrefix + pub.ID)
	ch := decodeChallenge(t, raw)

	_, err := VerifyAndIssueTicket(pub.ID, ch.X, ch.Y, "1.2.3.4", PurposeAny, humanTrail(ch.X-pub.TileX))
	if err == nil {
		t.Fatal("ticket with unrestricted purpose must be rejected")
	}
}

// 一张为「发验证码」换来的票不能拿去打登录。
func TestTicketPurposeIsEnforced(t *testing.T) {
	withMemoryStore(t)
	pub, _ := Generate("1.2.3.4")
	raw, _ := storePeek(challengePrefix + pub.ID)
	ch := decodeChallenge(t, raw)

	ticket, err := VerifyAndIssueTicket(pub.ID, ch.X, ch.Y, "1.2.3.4", PurposeEmail, humanTrail(ch.X-pub.TileX))
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	// 挪去打登录：必须被拒，且这张票就此作废
	if ConsumeTicket(ticket, "1.2.3.4", PurposeLogin) {
		t.Fatal("email ticket must not be usable for login")
	}
	if ConsumeTicket(ticket, "1.2.3.4", PurposeEmail) {
		t.Fatal("mismatched attempt must consume the ticket")
	}
}

// 滚动发布兼容：升级前签发的票是裸 IP 字符串，没有用途字段。
// 必须按「不限用途」放行，否则发布瞬间所有在途滑块全部失效。
func TestLegacyTicketFormatStillWorks(t *testing.T) {
	withMemoryStore(t)
	ticket, err := common.GenerateRandomCharsKey(40)
	if err != nil {
		t.Fatalf("issue legacy ticket: %v", err)
	}
	// 直接写旧格式（裸 IP），模拟升级前签发的票
	if err := storeSet(ticketPrefix+ticket, "1.2.3.4", ticketTTL); err != nil {
		t.Fatalf("store legacy ticket: %v", err)
	}
	if !ConsumeTicket(ticket, "1.2.3.4", PurposeLogin) {
		t.Fatal("legacy ticket must remain consumable during rollout")
	}
}
