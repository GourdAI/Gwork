package slidercaptcha

import (
	"errors"
	"fmt"
)

// ErrBehavior 表示提交的拖动行为数据不像真人操作。
//
// 【为什么需要行为校验】滑块原本只校验终点坐标（slide.Validate 的纯区间比较）。
// 目标 X 只有约 150 个取值、容差 ±6px，攻击者要么盲猜（单次命中约 8.5%），
// 要么用 CV/打码平台识别缺口后【直接 POST 坐标】——后者几乎 100% 命中。
// 行为校验要求请求必须附带一条与终点坐标自洽的拖动轨迹，把「识图 + 直接提交」
// 这条零成本路径堵死。
//
// 【它挡得住什么、挡不住什么】挡得住：不带轨迹、轨迹点数不足、耗时过短
// （脚本没有「看图 + 瞄准」的时间）、终点与轨迹不自洽。挡不住：用真实浏览器
// 按人类曲线合成轨迹的定向攻击——那类攻击的成本由限流、失败惩罚与发码总量
// 上限承担（见 controller/captcha.go 与 middleware/email-send-limit.go）。
// 因此行为校验不是单独一道防线，而是抬高成本的一环。
var ErrBehavior = errors.New("captcha behavior check failed")

// 行为校验阈值。取值为「宁可放过，不可误伤真人」：
// 真人在 300px 宽的拼图上拖 100+px，浏览器至少产生 20~60 个 pointermove；
// 阈值只卡明显不可能的下限，不做速度曲线这类高误伤率的判断。
const (
	// MinTrailPoints 轨迹最少采样点。真人拖动不可能只有 2~4 个 move 事件，
	// 而「识图后直接 POST 坐标」一条都没有。
	MinTrailPoints = 5
	// MaxTrailPoints 轨迹最多采样点，防止攻击者用超长数组打内存/CPU。
	MaxTrailPoints = 400
	// MinTrailDurationMS 拖动最短耗时。真人要「看图 → 定位缺口 → 瞄准 → 拖动」，
	// 200ms 是物理下限；脚本拿到答案后可以立刻提交。
	MinTrailDurationMS = 200
	// MaxTrailDurationMS 拖动最长耗时。挑战 TTL 2 分钟，超过 60s 视为挂机。
	MaxTrailDurationMS = 60 * 1000
	// MaxTrailStepPX 相邻两次采样的最大位移（原始图像素）。
	// 60Hz 指针事件拖 150px 约 2~10px/步；单步 60px 只可能来自合成轨迹。
	MaxTrailStepPX = 60
	// MaxTrailBacktrackPX 允许的最大回退幅度（相对历史最大值）。
	// 真人会拖过头再往回找，40px 足够宽松；只拦锯齿状的合成轨迹。
	MaxTrailBacktrackPX = 40
	// TrailEndTolerancePX 轨迹终点与提交坐标的允许偏差（原图像素）。
	// 客户端每个采样点各自四舍五入，3px 足以吸收累积误差。
	TrailEndTolerancePX = 3
	// MinSolveElapsedMS 从下发挑战到提交校验的最短间隔。
	// 攻击者即使伪造轨迹，也必须为每个挑战真实等待这段时间，
	// 直接压低单位时间的尝试次数。真人不可能在 600ms 内看完图并完成瞄准。
	MinSolveElapsedMS = 600
)

// Policy 行为校验策略。导出为变量以便单元测试调整阈值，生产不修改。
type Policy struct {
	Enabled           bool
	MinPoints         int
	MaxPoints         int
	MinDurationMS     int64
	MaxDurationMS     int64
	MaxStepPX         int
	MaxBacktrackPX    int
	EndTolerancePX    int
	MinSolveElapsedMS int64
}

// BehaviorPolicy 当前生效的策略。
var BehaviorPolicy = Policy{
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

// Trail 一次拖动的采样序列。
//
// T 为相对拖动起点的毫秒偏移（严格递增）；X 为累计横向位移，单位是**原图像素**
// （客户端用 显示像素 / scale 换算后取整）。三端统一用扁平数组而非嵌套结构：
// 移动端 UTS 对嵌套对象字面量的序列化有已知陷阱（见 gourd-auth.ts 的说明）。
type Trail struct {
	T []int64 `json:"trail_t"`
	X []int   `json:"trail_x"`
}

// Validate 校验一次拖动轨迹是否像真人操作。
//
// expectedOffset 是「提交坐标 - 滑块起始横坐标」，即客户端实际拖动的原图位移；
// 轨迹终点必须与它一致，否则就是「轨迹是假的、坐标是另外算出来的」。
// solveElapsedMS 是服务端测得的「下发挑战 → 提交校验」间隔，攻击者无法伪造。
//
// 返回的错误一律包装 ErrBehavior，细节只进服务端日志，不回给客户端
// （避免把校验规则变成攻击者的调参预言机）。
func (p Policy) Validate(trail Trail, expectedOffset int, solveElapsedMS int64) error {
	if !p.Enabled {
		return nil
	}

	if solveElapsedMS < p.MinSolveElapsedMS {
		return fmt.Errorf("%w: solve elapsed %dms below minimum %dms",
			ErrBehavior, solveElapsedMS, p.MinSolveElapsedMS)
	}

	n := len(trail.T)
	if n != len(trail.X) {
		return fmt.Errorf("%w: trail length mismatch (t=%d, x=%d)", ErrBehavior, n, len(trail.X))
	}
	if n < p.MinPoints {
		return fmt.Errorf("%w: trail has %d points, minimum %d", ErrBehavior, n, p.MinPoints)
	}
	if n > p.MaxPoints {
		return fmt.Errorf("%w: trail has %d points, maximum %d", ErrBehavior, n, p.MaxPoints)
	}

	if trail.T[0] < 0 {
		return fmt.Errorf("%w: negative start timestamp %d", ErrBehavior, trail.T[0])
	}
	if trail.X[0] < 0 || trail.X[0] > p.EndTolerancePX {
		return fmt.Errorf("%w: drag must start at offset 0, got %d", ErrBehavior, trail.X[0])
	}

	duration := trail.T[n-1] - trail.T[0]
	if duration < p.MinDurationMS {
		return fmt.Errorf("%w: drag took %dms, minimum %dms", ErrBehavior, duration, p.MinDurationMS)
	}
	if duration > p.MaxDurationMS {
		return fmt.Errorf("%w: drag took %dms, maximum %dms", ErrBehavior, duration, p.MaxDurationMS)
	}

	runningMax := trail.X[0]
	for i := 1; i < n; i++ {
		if trail.T[i] <= trail.T[i-1] {
			return fmt.Errorf("%w: timestamps not strictly increasing at index %d", ErrBehavior, i)
		}
		dx := trail.X[i] - trail.X[i-1]
		if dx > p.MaxStepPX || dx < -p.MaxStepPX {
			return fmt.Errorf("%w: step of %dpx at index %d exceeds %dpx",
				ErrBehavior, dx, i, p.MaxStepPX)
		}
		if trail.X[i] < runningMax-p.MaxBacktrackPX {
			return fmt.Errorf("%w: backtrack to %dpx below peak %dpx at index %d",
				ErrBehavior, trail.X[i], runningMax, i)
		}
		if trail.X[i] > runningMax {
			runningMax = trail.X[i]
		}
	}

	end := trail.X[n-1]
	if end-expectedOffset > p.EndTolerancePX || expectedOffset-end > p.EndTolerancePX {
		return fmt.Errorf("%w: trail ends at %dpx but submitted offset is %dpx",
			ErrBehavior, end, expectedOffset)
	}

	return nil
}
