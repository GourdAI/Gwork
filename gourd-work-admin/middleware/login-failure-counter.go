package middleware

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/go-redis/redis/v8"
)

// 登录失败计数器：Redis 优先，进程内存兜底。
//
// 【为什么不复用 InMemoryRateLimiter】限流器的 Request() 是「检查即递增」。
// 登录链路需要两件事：提交前**只读**判断账号是否已锁（否则正常提交也会被计数，
// 相当于把「尝试次数」和「失败次数」混为一谈，10 次正常登录就被锁），
// 以及密码错误后**递增**。两者必须分离，所以自带一个计数器。
//
// 【Redis 故障时怎么办】一律退化为进程内存计数（与其它限流器口径一致：
// 故障时降低防护强度而不是拒绝服务）。多实例部署下此时各节点独立计数，
// 锁定阈值会被放大到 N 倍 —— 这是有意的取舍，优先保证可用性。

var (
	loginFailureMu    sync.Mutex
	loginFailureItems = map[string]loginFailureEntry{}
)

type loginFailureEntry struct {
	count   int
	expires time.Time
}

const loginFailurePrefix = redisRateLimitNamespace + ":loginfail:"

func redisReady() bool { return common.RedisEnabled && common.RDB != nil }

func recordLoginFailure(key string) (bool, int64) {
	if redisReady() {
		ctx := context.Background()
		script := "local c = redis.call('INCR', KEYS[1]) " +
			"if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end " +
			"local ttl = redis.call('TTL', KEYS[1]) return {c, ttl}"
		values, err := common.RDB.Eval(ctx, script, []string{loginFailurePrefix + key}, LoginAttemptDuration).Slice()
		if err == nil && len(values) == 2 {
			count, countErr := redisReplyInteger(values[0])
			ttl, ttlErr := redisReplyInteger(values[1])
			if countErr == nil && ttlErr == nil {
				return count >= LoginAttemptMaxFailures, ttl
			}
		}
		// Redis 故障：退化为内存口径
	}

	loginFailureMu.Lock()
	defer loginFailureMu.Unlock()
	sweepLoginFailuresLocked()
	entry := loginFailureItems[key]
	entry.count++
	entry.expires = time.Now().Add(LoginAttemptDuration * time.Second)
	loginFailureItems[key] = entry
	return entry.count >= LoginAttemptMaxFailures, LoginAttemptDuration
}

func loginFailureBlocked(key string) (bool, int64) {
	if redisReady() {
		ctx := context.Background()
		count, err := common.RDB.Get(ctx, loginFailurePrefix+key).Int64()
		if err == nil {
			ttl, ttlErr := common.RDB.TTL(ctx, loginFailurePrefix+key).Result()
			if ttlErr != nil || ttl < 0 {
				ttl = LoginAttemptDuration
			}
			return count >= LoginAttemptMaxFailures, int64(ttl)
		}
		if errors.Is(err, redis.Nil) {
			// 没有记录 = 从未失败过
			return false, 0
		}
		// 其它 Redis 故障：退化为内存口径
	}

	loginFailureMu.Lock()
	defer loginFailureMu.Unlock()
	sweepLoginFailuresLocked()
	entry, ok := loginFailureItems[key]
	if !ok || entry.count < LoginAttemptMaxFailures {
		return false, 0
	}
	remaining := int64(time.Until(entry.expires).Seconds())
	if remaining < 0 {
		remaining = 0
	}
	return true, remaining
}

func clearLoginFailure(key string) {
	if redisReady() {
		if err := common.RDB.Del(context.Background(), loginFailurePrefix+key).Err(); err == nil {
			return
		}
	}
	loginFailureMu.Lock()
	delete(loginFailureItems, key)
	loginFailureMu.Unlock()
}

func sweepLoginFailuresLocked() {
	now := time.Now()
	for k, v := range loginFailureItems {
		if now.After(v.expires) {
			delete(loginFailureItems, k)
		}
	}
}

// resetLoginFailuresForTest 清空内存失败计数（仅测试用）。
func resetLoginFailuresForTest() {
	loginFailureMu.Lock()
	loginFailureItems = map[string]loginFailureEntry{}
	loginFailureMu.Unlock()
}
