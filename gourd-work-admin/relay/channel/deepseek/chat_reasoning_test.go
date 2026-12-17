package deepseek

import (
	"testing"

	"github.com/QuantumNous/new-api/constant"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tidwall/gjson"
)

// DeepSeek's thinking mode rejects a tools request whose history holds an
// assistant turn without `reasoning_content`:
//
//	status_code=400, The `reasoning_content` in the thinking mode must be
//	passed back to the API.
//
// Reproduced in production on channel #5 / deepseek-v4.1-flash (logs
// oneapi-20261210163618.log and oneapi-20261211195744.log, 44 failing
// requests, every retry burning the same payload). The rule is documented at
// https://api-docs.deepseek.com/guides/thinking_mode: for requests carrying
// `tools`, reasoning_content "must be fully passed back to the API in all
// subsequent requests — even for turns where the model did not perform a tool
// call".
//
// Channel #5 was an OpenAI-type channel (Type 1 / ApiType 0) pointed straight
// at https://api.deepseek.com, so the repair cannot live in this package's
// Adaptor: it is keyed on the upstream host and runs on the final wire body.
func TestFinalizeChatRequest(t *testing.T) {
	const tool = `{"type":"function","function":{"name":"probe","parameters":{}}}`
	official := func() *relaycommon.RelayInfo {
		return &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ChannelBaseUrl: "https://api.deepseek.com"}}
	}
	finalize := func(t *testing.T, info *relaycommon.RelayInfo, body string) string {
		t.Helper()
		out, err := FinalizeChatRequest(info, []byte(body))
		require.NoError(t, err)
		return string(out)
	}
	// reasonings reads the wire body the way DeepSeek does: only
	// `reasoning_content` counts, and only when it is a non-empty string.
	reasonings := func(body string) []string {
		messages := gjson.Get(body, "messages").Array()
		out := make([]string, len(messages))
		for i, message := range messages {
			if !hasChatReasoning(message) {
				out[i] = "<none>"
				continue
			}
			out[i] = message.Get("reasoning_content").String()
		}
		return out
	}

	t.Run("assistant turns get a placeholder", func(t *testing.T) {
		body := finalize(t, official(), `{
			"model":"deepseek-flash",
			"tools":[`+tool+`],
			"messages":[
				{"role":"system","content":"sys"},
				{"role":"user","content":"q"},
				{"role":"assistant","content":"calling","tool_calls":[{"id":"c1","type":"function","function":{"name":"probe","arguments":"{}"}}]},
				{"role":"tool","tool_call_id":"c1","content":"7"},
				{"role":"assistant","content":"done"}
			]}`)
		assert.Equal(t,
			[]string{"<none>", "<none>", " ", "<none>", " "},
			reasonings(body),
			"every assistant turn must satisfy the check; non-assistant turns must stay untouched")
	})

	t.Run("real reasoning is preserved byte for byte", func(t *testing.T) {
		body := finalize(t, official(), `{
			"model":"deepseek-flash",
			"tools":[`+tool+`],
			"messages":[
				{"role":"user","content":"q"},
				{"role":"assistant","reasoning_content":"real CoT","content":"a"},
				{"role":"assistant","content":"c"}
			]}`)
		assert.Equal(t, []string{"<none>", "real CoT", " "}, reasonings(body))
		assert.Contains(t, body, `"reasoning_content":"real CoT"`,
			"a client that replays the real chain-of-thought must keep it")
	})

	// A proxy dialect's `reasoning` member is not read by DeepSeek, so it alone
	// still trips the 400. The client's own field must survive next to the
	// placeholder.
	t.Run("a proxy reasoning alias alone is not enough", func(t *testing.T) {
		body := finalize(t, official(), `{
			"model":"deepseek-flash",
			"tools":[`+tool+`],
			"messages":[{"role":"assistant","reasoning":"proxy CoT","content":"a"}]}`)
		assert.Equal(t, []string{" "}, reasonings(body))
		assert.Equal(t, "proxy CoT", gjson.Get(body, "messages.0.reasoning").String())
	})

	// Anything but a non-empty string is not a replay: the Responses path was
	// verified against the official endpoint to reject an empty reasoning text
	// while accepting a space, and DeepSeek reads this member as a string.
	for _, member := range []string{`""`, `null`, `0`, `false`, `{}`, `[]`} {
		t.Run("invalid reasoning_content "+member+" is repaired", func(t *testing.T) {
			body := finalize(t, official(), `{
				"model":"deepseek-flash",
				"tools":[`+tool+`],
				"messages":[{"role":"assistant","reasoning_content":`+member+`,"content":"a"}]}`)
			assert.Equal(t, []string{" "}, reasonings(body))
			assert.Equal(t, gjson.String, gjson.Get(body, "messages.0.reasoning_content").Type,
				"the placeholder must be a string DeepSeek can read")
		})
	}

	t.Run("without tools nothing is added", func(t *testing.T) {
		const raw = `{"model":"deepseek-flash","messages":[
			{"role":"user","content":"q"},
			{"role":"assistant","content":"a"}]}`
		assert.Equal(t, raw, finalize(t, official(), raw),
			"without tools DeepSeek ignores reasoning_content, so a plain chat body must not grow")
	})

	t.Run("empty tools array is not a tools request", func(t *testing.T) {
		const raw = `{"model":"deepseek-flash","tools":[],"messages":[{"role":"assistant","content":"a"}]}`
		assert.Equal(t, raw, finalize(t, official(), raw))
	})

	t.Run("thinking disabled skips the replay", func(t *testing.T) {
		const raw = `{"model":"deepseek-flash","thinking":{"type":"disabled"},"tools":[` + tool + `],
			"messages":[{"role":"assistant","content":"a"}]}`
		assert.Equal(t, raw, finalize(t, official(), raw))
	})

	t.Run("thinking enabled keeps the replay", func(t *testing.T) {
		body := finalize(t, official(), `{"model":"deepseek-flash","thinking":{"type":"enabled"},"tools":[`+tool+`],
			"messages":[{"role":"assistant","content":"a"}]}`)
		assert.Equal(t, []string{" "}, reasonings(body))
	})

	// The Responses toggle `reasoning.effort` is not the Chat toggle: a chat
	// body that happens to carry it must still be repaired.
	t.Run("responses effort member does not disable the replay", func(t *testing.T) {
		body := finalize(t, official(), `{"model":"deepseek-flash","reasoning":{"effort":"none"},"tools":[`+tool+`],
			"messages":[{"role":"assistant","content":"a"}]}`)
		assert.Equal(t, []string{" "}, reasonings(body))
	})

	for _, endpoint := range []string{
		"https://other.example", "https://api.deepseek.com.example", "http://api.deepseek.com",
		"https://API.DEEPSEEK.COM:8443", "https://api.deepseek.com:invalid",
	} {
		t.Run("unofficial "+endpoint, func(t *testing.T) {
			info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ChannelBaseUrl: endpoint}}
			const raw = `{"model":"deepseek-flash","tools":[` + tool + `],
				"messages":[{"role":"assistant","content":"a"}]}`
			assert.Equal(t, raw, finalize(t, info, raw),
				"a third-party gateway must keep its own wire shape")
		})
	}

	t.Run("official endpoint variants are repaired", func(t *testing.T) {
		for _, endpoint := range []string{
			"https://api.deepseek.com", "https://api.deepseek.com/v1", "https://api.deepseek.com:443",
			"https://API.DEEPSEEK.COM",
		} {
			info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ChannelBaseUrl: endpoint}}
			body := finalize(t, info, `{"model":"deepseek-flash","tools":[`+tool+`],
				"messages":[{"role":"assistant","content":"a"}]}`)
			assert.Equal(t, []string{" "}, reasonings(body), endpoint)
		}
	})

	// An empty base URL is resolved through the channel type's preset, exactly
	// as model.Channel.GetBaseURL does. Only DeepSeek's own preset is DeepSeek's
	// host; the OpenAI preset is api.openai.com and the AWS, Vertex, Azure,
	// Custom and PaLM presets are empty, so none of them may be rewritten.
	t.Run("an empty base URL follows the channel type preset", func(t *testing.T) {
		const raw = `{"model":"deepseek-flash","tools":[` + tool + `],
			"messages":[{"role":"assistant","content":"a"}]}`
		t.Run("deepseek preset is official", func(t *testing.T) {
			info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{
				ChannelType: constant.ChannelTypeDeepSeek,
			}}
			assert.Equal(t, []string{" "}, reasonings(finalize(t, info, raw)))
		})
		for _, channelType := range []int{
			constant.ChannelTypeOpenAI, constant.ChannelTypeAws, constant.ChannelTypeVertexAi,
			constant.ChannelTypeAzure, constant.ChannelTypeCustom, constant.ChannelTypePaLM,
			constant.ChannelTypeUnknown,
		} {
			t.Run(constant.ChannelTypeNames[channelType]+" preset is not", func(t *testing.T) {
				info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ChannelType: channelType}}
				assert.Equal(t, raw, finalize(t, info, raw),
					"a channel whose preset is not api.deepseek.com must keep its own wire shape")
			})
		}
	})

	// A missing channel meta carries no endpoint to key on, so nothing is
	// rewritten rather than defaulting to DeepSeek's host.
	t.Run("nil channel meta is left alone", func(t *testing.T) {
		const raw = `{"model":"deepseek-flash","tools":[` + tool + `],
			"messages":[{"role":"assistant","content":"a"}]}`
		assert.Equal(t, raw, finalize(t, &relaycommon.RelayInfo{}, raw))
		assert.Equal(t, raw, finalize(t, nil, raw))
	})

	// The channel type must not matter: channel #5 was Type 1 / ApiType 0.
	t.Run("openai channel type is repaired too", func(t *testing.T) {
		info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{
			ChannelType: 1, ChannelBaseUrl: "https://api.deepseek.com",
		}}
		body := finalize(t, info, `{"model":"deepseek-flash","tools":[`+tool+`],
			"messages":[{"role":"assistant","content":"a"}]}`)
		assert.Equal(t, []string{" "}, reasonings(body))
	})

	t.Run("placeholder is a space, never invented reasoning", func(t *testing.T) {
		body := finalize(t, official(), `{"model":"deepseek-flash","tools":[`+tool+`],
			"messages":[{"role":"assistant","content":"a"}]}`)
		assert.Equal(t, " ", gjson.Get(body, "messages.0.reasoning_content").String(),
			"the relay never held the real CoT, so it must not fabricate one")
	})

	t.Run("idempotent", func(t *testing.T) {
		const raw = `{"model":"deepseek-flash","tools":[` + tool + `],
			"messages":[{"role":"user","content":"q"},{"role":"assistant","content":"a"}]}`
		first := finalize(t, official(), raw)
		assert.Equal(t, first, finalize(t, official(), first),
			"a repaired body sent back through the finalizer must not change again")
	})

	t.Run("unrelated members keep their bytes", func(t *testing.T) {
		body := finalize(t, official(), `{"model":"deepseek-flash","vendor_extension":{"b":1,"a":2},
			"max_tokens":9007199254740993,"tools":[`+tool+`],
			"messages":[{"role":"assistant","content":"a","tool_calls":[{"id":"c1","type":"function","function":{"name":"probe","arguments":"{\"k\":1}"}}]}]}`)
		assert.Contains(t, body, `"vendor_extension":{"b":1,"a":2}`, "key order must survive")
		assert.Contains(t, body, `"max_tokens":9007199254740993`, "number precision must survive")
		assert.Contains(t, body, `"arguments":"{\"k\":1}"`, "tool call arguments must survive")
	})

	t.Run("non-object bodies are left to upstream validation", func(t *testing.T) {
		for _, raw := range []string{``, `null`, `[]`, `"text"`, `{"model":"x","messages":"not-an-array"}`, `{`} {
			assert.Equal(t, raw, finalize(t, official(), raw))
		}
	})
}

// The chat finalizer and the Responses finalizer must agree on which endpoints
// count as DeepSeek's own, or the two formats would disagree about the same
// channel.
func TestOfficialEndpointDetectionIsSharedByBothFormats(t *testing.T) {
	for _, endpoint := range []string{
		"https://api.deepseek.com", "https://api.deepseek.com/v1", "https://api.deepseek.com:443",
		"https://API.DEEPSEEK.COM", "https://Api.DeepSeek.Com:443/v1",
		"https://other.example", "https://api.deepseek.com.example", "http://api.deepseek.com",
		"https://API.DEEPSEEK.COM:8443", "https://api.deepseek.com:invalid",
	} {
		info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ChannelBaseUrl: endpoint}}
		chat := isOfficialDeepSeekEndpoint(info)
		// Responses applies the same predicate before normalizing `input`.
		body := []byte(`{"model":"deepseek-flash","input":[{"type":"function_call","call_id":"c1","name":"probe","arguments":"{}"}]}`)
		out, err := FinalizeResponsesBody(info, body)
		require.NoError(t, err)
		responses := string(out) != string(body)
		assert.Equal(t, chat, responses, endpoint)
		// The adaptor method is the same finalizer, so it must agree too.
		adaptorOut, err := (&Adaptor{}).FinalizeResponsesRequest(info, body)
		require.NoError(t, err)
		assert.Equal(t, string(out), string(adaptorOut), endpoint)
	}
	// An empty base URL is not assumed official: the endpoint is unknown, so
	// both formats leave the body alone rather than defaulting to DeepSeek's
	// host and rewriting an OpenAI, AWS or Vertex channel's request.
	for _, channelType := range []int{
		constant.ChannelTypeOpenAI, constant.ChannelTypeAws, constant.ChannelTypeVertexAi,
		constant.ChannelTypeDeepSeek, constant.ChannelTypeUnknown,
	} {
		info := &relaycommon.RelayInfo{ChannelMeta: &relaycommon.ChannelMeta{ChannelType: channelType}}
		chat := isOfficialDeepSeekEndpoint(info)
		assert.Equal(t, channelType == constant.ChannelTypeDeepSeek, chat, channelType)
		body := []byte(`{"model":"deepseek-flash","input":[{"type":"function_call","call_id":"c1","name":"probe","arguments":"{}"}]}`)
		out, err := FinalizeResponsesBody(info, body)
		require.NoError(t, err)
		assert.Equal(t, chat, string(out) != string(body), channelType)
	}
	assert.False(t, isOfficialDeepSeekEndpoint(nil), "no channel meta means no endpoint to key on")
	assert.False(t, isOfficialDeepSeekEndpoint(&relaycommon.RelayInfo{}))
}
