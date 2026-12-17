package controller

import (
	"encoding/json"
	"testing"

	"github.com/QuantumNous/new-api/common"
)

// 头部解码必须对「字段类型不匹配」的帧保持优化前的行为：结构体解码在这类帧上整帧
// 报错，而旧实现解 map 对任何合法 JSON 对象都成功。回落路径若被删掉，设备的 frame
// 会被静默丢弃（手机缺帧）、手机的 req 会干等 36s 超时而不是收到 403。
func TestDecodeGworkHeadFallsBackOnTypeMismatch(t *testing.T) {
	cases := []struct {
		name      string
		raw       string
		wantOK    bool
		wantType  string
		wantReqId string
		wantPath  string
		wantFrom  string
		wantHas   bool
	}{
		{name: "plain", raw: `{"type":"req","reqId":"m-1","path":"/web/chat/replay"}`, wantOK: true, wantType: "req", wantReqId: "m-1", wantPath: "/web/chat/replay"},
		{name: "numeric reqId", raw: `{"type":"res","reqId":123,"status":200}`, wantOK: true, wantType: "res"},
		{name: "object reqId on a frame", raw: `{"type":"frame","reqId":{"a":1},"payload":{"eventSeq":7}}`, wantOK: true, wantType: "frame"},
		{name: "numeric path", raw: `{"type":"req","reqId":"m-2","path":123}`, wantOK: true, wantType: "req", wantReqId: "m-2"},
		// `from: null` 解进 string 字段【不报错】，所以走不到回落分支、hasFrom 为 false：
		// 注入后会出现重复键（`"from":"mob-x", … "from":null`）。这是有意接受的：
		// 重复键是合法 JSON，设备侧 serde_json 先解成 Value（重复键后者覆盖前者）再
		// from_value::<ReqEnvelope>，而 ReqEnvelope 根本没有 from 字段（device_link.rs
		// 实测：未知字段忽略、无 deny_unknown_fields），因此多出来的键完全惰性。
		{name: "null from", raw: `{"type":"req","reqId":"m-3","path":"/web/chat/meta","from":null}`, wantOK: true, wantType: "req", wantReqId: "m-3", wantPath: "/web/chat/meta"},
		{name: "numeric from", raw: `{"type":"req","reqId":"m-4","path":"/web/chat/meta","from":7}`, wantOK: true, wantType: "req", wantReqId: "m-4", wantPath: "/web/chat/meta", wantHas: true},
		{name: "not an object", raw: `[1,2,3]`, wantOK: false},
		{name: "not json", raw: `{"type":"frame"} trailing`, wantOK: false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			head, ok := decodeGworkHead([]byte(tc.raw))
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v (head=%+v)", ok, tc.wantOK, head)
			}
			if !ok {
				return
			}
			if head.Type != tc.wantType || head.ReqId != tc.wantReqId || head.Path != tc.wantPath || head.From != tc.wantFrom {
				t.Fatalf("head = %+v, want type=%q reqId=%q path=%q from=%q", head, tc.wantType, tc.wantReqId, tc.wantPath, tc.wantFrom)
			}
			if head.hasFrom != tc.wantHas {
				t.Fatalf("hasFrom = %v, want %v", head.hasFrom, tc.wantHas)
			}
		})
	}
}

// 字节注入必须产出合法 JSON，且原字段逐字保留（不重排、不转义、不丢键）。
func TestInjectGworkFromKeepsPayloadVerbatim(t *testing.T) {
	cases := []string{
		`{"type":"req","reqId":"m-1","path":"/web/chat/input","body":"{\"text\":\"hi\"}"}`,
		`{}`,
		`{ }`,
		`   {"a":1}`,
		`{"body":"} \" tricky"}`,
		`{"a":1}   `,
	}
	for _, raw := range cases {
		out, ok := injectGworkFrom([]byte(raw), "mob-ab12")
		if !ok {
			t.Fatalf("injectGworkFrom(%q) refused", raw)
		}
		var got map[string]any
		if err := json.Unmarshal(out, &got); err != nil {
			t.Fatalf("injectGworkFrom(%q) produced invalid JSON %q: %v", raw, out, err)
		}
		if got["from"] != "mob-ab12" {
			t.Fatalf("injectGworkFrom(%q) from = %v", raw, got["from"])
		}
		var want map[string]any
		if err := json.Unmarshal([]byte(raw), &want); err != nil {
			t.Fatalf("bad fixture %q: %v", raw, err)
		}
		for k, v := range want {
			if got[k] != v {
				t.Fatalf("injectGworkFrom(%q) changed %q: got %v want %v", raw, k, got[k], v)
			}
		}
	}
	// 非对象一律拒绝：注入会在非对象上产出非法 JSON。
	for _, raw := range []string{`[1]`, `"str"`, `123`, ``, `null`} {
		if _, ok := injectGworkFrom([]byte(raw), "mob-ab12"); ok {
			t.Fatalf("injectGworkFrom(%q) must refuse", raw)
		}
	}
}

// 写超时按帧大小放宽，但必须有上限：卡死的对端不能无限期占住写协程。
func TestGworkWriteDeadlineScalesAndCaps(t *testing.T) {
	small := gworkWriteDeadlineFor(0)
	big := gworkWriteDeadlineFor(16 << 20)
	if !big.After(small) {
		t.Fatalf("a 16MB frame must get a later deadline than an empty one")
	}
	huge := gworkWriteDeadlineFor(1 << 40)
	if huge.Sub(small) > gworkMaxWriteTimeout {
		t.Fatalf("deadline must be capped at %v, got %v", gworkMaxWriteTimeout, huge.Sub(small))
	}
	_ = common.Marshal
}
