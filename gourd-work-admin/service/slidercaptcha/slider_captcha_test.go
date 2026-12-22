package slidercaptcha

import (
	"encoding/json"
	"strconv"
	"testing"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/wenlng/go-captcha/v2/slide"
)

func withMemoryStore(t *testing.T) {
	t.Helper()
	prev := common.RedisEnabled
	common.RedisEnabled = false // 强制走内存兜底
	memMu.Lock()
	memItems = map[string]memItem{}
	memMu.Unlock()
	resetFailuresForTest()
	// 行为校验里的「下发 → 提交」最短耗时用服务端时钟衡量，单测不该为此 sleep。
	// 这条阈值本身由 TestVerifyRejectsTooFastSolve 单独锁住。
	prevElapsed := BehaviorPolicy.MinSolveElapsedMS
	BehaviorPolicy.MinSolveElapsedMS = 0
	t.Cleanup(func() {
		common.RedisEnabled = prev
		BehaviorPolicy.MinSolveElapsedMS = prevElapsed
		memMu.Lock()
		memItems = map[string]memItem{}
		memMu.Unlock()
		resetFailuresForTest()
	})
}

// humanTrail 构造一条符合行为校验的真人轨迹：累计位移最终停在 offset，
// 步长与耗时都在人类范围内。用于坐标校验相关的用例（行为校验本身另有专门用例）。
func humanTrail(offset int) Trail {
	points := 12
	trail := Trail{T: make([]int64, 0, points), X: make([]int, 0, points)}
	for i := 0; i < points; i++ {
		ratio := float64(i) / float64(points-1)
		// 16ms 一个采样点（≈60Hz），总耗时约 176ms + 起始补足到 200ms 以上
		trail.T = append(trail.T, int64(i*20))
		trail.X = append(trail.X, int(float64(offset)*ratio))
	}
	return trail
}

func TestGenerateDoesNotLeakAnswer(t *testing.T) {
	withMemoryStore(t)
	pub, err := Generate("1.2.3.4")
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	if pub.ID == "" || pub.MasterImage == "" || pub.TileImage == "" {
		t.Fatalf("incomplete public data: %+v", pub)
	}
	// 答案必须只存在于服务端存储中
	raw, ok := storeTake(challengePrefix + pub.ID)
	if !ok {
		t.Fatal("challenge not stored")
	}
	if raw == "" {
		t.Fatal("empty challenge")
	}
}

func TestVerifySuccessIssuesSingleUseTicket(t *testing.T) {
	withMemoryStore(t)
	pub, err := Generate("1.2.3.4")
	if err != nil {
		t.Fatalf("generate: %v", err)
	}
	// 取出真实答案（测试专用：直接读存储）
	raw, _ := storePeek(challengePrefix + pub.ID)
	ch := decodeChallenge(t, raw)

	ticket, err := VerifyAndIssueTicket(pub.ID, ch.X, ch.Y, "1.2.3.4", PurposeLogin, humanTrail(ch.X-pub.TileX))
	if err != nil {
		t.Fatalf("verify: %v", err)
	}
	if ticket == "" {
		t.Fatal("empty ticket")
	}
	// 挑战已被消费：重放必须失败
	if _, err := VerifyAndIssueTicket(pub.ID, ch.X, ch.Y, "1.2.3.4", PurposeLogin, humanTrail(ch.X-pub.TileX)); err == nil {
		t.Fatal("challenge replay should fail")
	}
	// ticket 一次性
	if !ConsumeTicket(ticket, "1.2.3.4", PurposeLogin) {
		t.Fatal("valid ticket rejected")
	}
	if ConsumeTicket(ticket, "1.2.3.4", PurposeLogin) {
		t.Fatal("ticket replay should fail")
	}
}

func TestVerifyRejectsWrongCoordinatesAndIP(t *testing.T) {
	withMemoryStore(t)
	pub, _ := Generate("1.2.3.4")
	raw, _ := storePeek(challengePrefix + pub.ID)
	ch := decodeChallenge(t, raw)

	if _, err := VerifyAndIssueTicket(pub.ID, ch.X-50, ch.Y, "1.2.3.4", PurposeLogin, humanTrail(ch.X-50-pub.TileX)); err == nil {
		t.Fatal("wrong x should fail")
	}
	pub2, _ := Generate("1.2.3.4")
	raw2, _ := storePeek(challengePrefix + pub2.ID)
	ch2 := decodeChallenge(t, raw2)
	if _, err := VerifyAndIssueTicket(pub2.ID, ch2.X, ch2.Y, "5.6.7.8", PurposeLogin, humanTrail(ch2.X-pub2.TileX)); err == nil {
		t.Fatal("ip mismatch should fail")
	}
	if ConsumeTicket("", "1.2.3.4", PurposeLogin) {
		t.Fatal("empty ticket accepted")
	}
}

func TestMemoryStoreExpiry(t *testing.T) {
	withMemoryStore(t)
	if err := storeSet("k", "v", 10*time.Millisecond); err != nil {
		t.Fatalf("set: %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	if _, ok := storeTake("k"); ok {
		t.Fatal("expired item should not be returned")
	}
}

// 【codereview 修复】内存兜底满时必须淘汰最旧项继续服务，绝不能返回 ErrUnavailable：
// 否则攻击者批量 Generate 即可让所有登录/注册/发码的 storeSet 失败（无鉴权 DoS）。
func TestMemoryStoreEvictsInsteadOfRefusing(t *testing.T) {
	withMemoryStore(t)
	for i := 0; i < memStoreMax; i++ {
		if err := storeSet("fill:"+strconv.Itoa(i), "v", time.Minute); err != nil {
			t.Fatalf("fill %d: %v", i, err)
		}
	}
	if err := storeSet("late", "v", time.Minute); err != nil {
		t.Fatalf("store must evict instead of refusing: %v", err)
	}
	if v, ok := storeTake("late"); !ok || v != "v" {
		t.Fatal("entry written after eviction must be readable")
	}
	// 淘汰的是最旧项：早期写入的条目应已被清掉
	memMu.Lock()
	remaining := len(memItems)
	memMu.Unlock()
	if remaining > memStoreMax {
		t.Fatalf("store exceeded cap: %d", remaining)
	}
}

// 【契约锁】三端统一按「拼图只沿横轴滑」提交：x = tile_x + 横向拖动量、y = tile_y，
// 服务端用 slide.Validate(x, y, ch.X, ch.Y) 校验目标坐标。这要求下发的 tile_y
// 必须等于目标 Y —— 只有 Make()（ModeBasic）满足（slide.go:153-159 强制 DY = Y）。
// 一旦有人改成 MakeDragDrop()（ModeDrag），tile_y 会变成死区起始位，与目标 Y 无关，
// 三端会「怎么拖都验证不过」。此测试直接锁住这个不变量。
func TestGenerateTileYMatchesTargetY(t *testing.T) {
	withMemoryStore(t)
	for i := 0; i < 20; i++ {
		pub, err := Generate("1.2.3.4")
		if err != nil {
			t.Fatalf("generate %d: %v", i, err)
		}
		raw, ok := storePeek(challengePrefix + pub.ID)
		if !ok {
			t.Fatalf("challenge %d not stored", i)
		}
		ch := decodeChallenge(t, raw)
		if pub.TileY != ch.Y {
			t.Fatalf("tile_y (%d) must equal target Y (%d): ModeBasic (Make) is required",
				pub.TileY, ch.Y)
		}
		// 反向证明：客户端按「x = 目标 X、y = tile_y」提交必须通过校验，
		// 否则上面的等式只是摆设（真正决定成败的是 slide.Validate 用目标坐标比对）。
		if !slide.Validate(ch.X, pub.TileY, ch.X, ch.Y, padding) {
			t.Fatalf("round %d: submitting y=tile_y must pass validation "+
				"(tile_y=%d, target=(%d,%d))", i, pub.TileY, ch.X, ch.Y)
		}
	}
}

// --- test helpers ---
func storePeek(key string) (string, bool) {
	memMu.Lock()
	defer memMu.Unlock()
	item, ok := memItems[key]
	return item.value, ok
}

func decodeChallenge(t *testing.T, raw string) challenge {
	t.Helper()
	var ch challenge
	if err := json.Unmarshal([]byte(raw), &ch); err != nil {
		t.Fatalf("decode challenge: %v", err)
	}
	return ch
}
