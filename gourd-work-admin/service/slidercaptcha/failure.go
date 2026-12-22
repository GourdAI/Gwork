package slidercaptcha

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/go-redis/redis/v8"
)

// 校验失败惩罚。
//
// 【为什么必须惩罚】行为校验只是把「识图 + 直接 POST 坐标」这条零成本路径堵死，
// 攻击者仍可用真实浏览器合成人类曲线轨迹来批量过滑块。这类请求单看一次与真人
// 无异，只有累计失败率能暴露它：真人偶尔会拖歪，脚本的失败率要么是 0（识图
// 成功率极高）、要么接近 100%（没做行为伪造）。惩罚窗口把「反复试错」的成本
// 压到不可接受。
//
// 【为什么失败计数要单独存储而不是复用限流器】限流器的 Request() 是
// 「检查即递增」，而惩罚逻辑需要「提交时只读检查、失败时才递增」——
// 用限流器查会把正常提交也算成一次失败。
const (
	failurePrefix       = "captcha:fail:"
	failureWindowSecond = 20 * 60
	// FailureMaxPerWindow 单 IP 在窗口内允许的失败次数。8 次对真人足够宽容
	// （真人连续拖歪 8 次才会被罚），对脚本则把试错空间压到 8 次/20 分钟。
	FailureMaxPerWindow = 8
)

var (
	failureMu    sync.Mutex
	failureItems = map[string]failureEntry{}
)

type failureEntry struct {
	count   int
	expires time.Time
}

// RecordVerifyFailure 记一次校验失败。
func RecordVerifyFailure(clientIP string) {
	if clientIP == "" {
		return
	}
	if redisOn() {
		key := failurePrefix + clientIP
		script := "local c = redis.call('INCR', KEYS[1]) if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return c"
		if err := common.RDB.Eval(context.Background(), script, []string{key}, failureWindowSecond).Err(); err == nil {
			return
		}
		// Redis 故障：退化为内存口径，保证惩罚不因故障失效
	}

	failureMu.Lock()
	defer failureMu.Unlock()
	sweepFailuresLocked()
	failureItems[clientIP] = failureEntry{
		count:   failureItems[clientIP].count + 1,
		expires: time.Now().Add(failureWindowSecond * time.Second),
	}
}

// VerifyFailureBlocked 该 IP 是否已超出失败额度。返回 (是否被拦, 建议重试秒数)。
// 只读，不改变计数。
func VerifyFailureBlocked(clientIP string) (bool, int64) {
	if clientIP == "" {
		return false, 0
	}
	if redisOn() {
		key := failurePrefix + clientIP
		count, err := common.RDB.Get(context.Background(), key).Int64()
		if err == nil {
			ttl, ttlErr := common.RDB.TTL(context.Background(), key).Result()
			if ttlErr != nil || ttl < 0 {
				ttl = failureWindowSecond
			}
			return count >= FailureMaxPerWindow, int64(ttl)
		}
		// key 不存在（redis.Nil）属于正常情况：没失败过就是没被拦
		if errors.Is(err, redis.Nil) {
			return false, 0
		}
		// 其它 Redis 故障：退化为内存口径
	}

	failureMu.Lock()
	defer failureMu.Unlock()
	sweepFailuresLocked()
	entry, ok := failureItems[clientIP]
	if !ok || entry.count < FailureMaxPerWindow {
		return false, 0
	}
	remaining := int64(time.Until(entry.expires).Seconds())
	if remaining < 0 {
		remaining = 0
	}
	return true, remaining
}

func sweepFailuresLocked() {
	now := time.Now()
	for k, v := range failureItems {
		if now.After(v.expires) {
			delete(failureItems, k)
		}
	}
}

// resetFailuresForTest 清空内存失败计数（仅测试用）。
func resetFailuresForTest() {
	failureMu.Lock()
	failureItems = map[string]failureEntry{}
	failureMu.Unlock()
}
