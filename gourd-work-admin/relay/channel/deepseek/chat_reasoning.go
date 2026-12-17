package deepseek

import (
	"net/url"
	"strings"

	"github.com/QuantumNous/new-api/constant"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/tidwall/gjson"
	"github.com/tidwall/sjson"
)

// isOfficialDeepSeekEndpoint reports whether a channel points at DeepSeek's own
// API — the only host whose thinking-mode history rules this package rewrites.
//
// A look-alike host (`api.deepseek.com.example`), a non-HTTPS scheme or a
// non-standard port is left untouched: a third-party gateway that happens to
// serve DeepSeek models may have its own, different rules, and rewriting its
// body would be a silent wire change for every chat turn.
//
// An **empty** base URL is resolved through the channel type's preset instead
// of being assumed official. Only DeepSeek's preset is DeepSeek's own host;
// the AWS, Vertex, Azure, Custom and PaLM presets are empty, so assuming
// `https://api.deepseek.com` for them would rewrite the body of every request
// those channels send.
func isOfficialDeepSeekEndpoint(info *relaycommon.RelayInfo) bool {
	baseURL := ""
	if info != nil && info.ChannelMeta != nil {
		baseURL = info.ChannelBaseUrl
		if baseURL == "" {
			baseURL = constant.GetChannelBaseURL(info.ChannelType)
		}
	}
	upstream, err := url.Parse(baseURL)
	return err == nil && upstream.Scheme == "https" &&
		strings.EqualFold(upstream.Hostname(), "api.deepseek.com") &&
		(upstream.Port() == "" || upstream.Port() == "443")
}

// chatReasoningPlaceholder satisfies DeepSeek's "reasoning_content must be
// passed back" check for an assistant turn whose real chain-of-thought this
// relay never held.
//
// A space is a **protocol placeholder, never reconstructed model reasoning** —
// exactly the shape the Responses path already sends (see
// `normalizeResponsesReasoningReplay`, verified against the official endpoint
// on 2026-10-28). Nothing is invented: the model sees an empty reasoning
// segment for that turn rather than a fabricated one.
//
// Why the relay has to do this at all: DeepSeek's thinking mode returns 400
// `The reasoning_content in the thinking mode must be passed back to the API.`
// when a request carries `tools` and any previous assistant turn omits
// `reasoning_content` — "even for turns where the model did not perform a tool
// call". Clients that keep their own history (they drop reasoning, or rebuild
// it from disk) therefore fail on every request after the first tool round,
// which is what channel #5 / deepseek-v4.1-flash reported in production.
const chatReasoningPlaceholder = " "

// FinalizeChatRequest repairs a Chat Completions wire body for DeepSeek's
// official endpoint.
//
// It is deliberately keyed on the **upstream host, not the channel type**: the
// production failures came from channel #5, an OpenAI-type channel (Type 1 /
// ApiType 0) pointed straight at https://api.deepseek.com, which never reaches
// this package's Adaptor. Every Chat body bound for that host must satisfy the
// rule, whatever adaptor produced it.
//
// It also runs on the final JSON — after the outbound request plugins and the
// channel param override — because either can add `tools`, and the 400 is
// raised against the bytes actually sent.
//
// The three guards are the API's own rules, not heuristics:
//
//   - **tools present.** DeepSeek: with `tools`, reasoning_content "should be
//     passed back and will be concatenated into the context"; without `tools`
//     it "does not need to be passed back; even if passed to the API, it will
//     be ignored". Sending it anyway would only inflate every plain chat body.
//   - **thinking not disabled.** With `thinking.type=disabled` there is no
//     thinking mode to satisfy.
//   - **official endpoint only** — see isOfficialDeepSeekEndpoint.
//
// Only the missing member is written: every other byte of the body, including
// unknown fields and number precision, is preserved. A turn that already
// carries a non-empty `reasoning_content` is left byte-for-byte alone, because
// overwriting it would destroy the context the model needs to continue its own
// reasoning.
func FinalizeChatRequest(info *relaycommon.RelayInfo, body []byte) ([]byte, error) {
	if !isOfficialDeepSeekEndpoint(info) || !gjson.ValidBytes(body) {
		return body, nil
	}
	// DeepSeek's Chat toggle is `thinking.type`; `reasoning.effort` belongs to
	// the Responses format and is read there instead.
	if gjson.GetBytes(body, "thinking.type").String() == "disabled" {
		return body, nil
	}
	tools := gjson.GetBytes(body, "tools")
	if !tools.IsArray() || len(tools.Array()) == 0 {
		return body, nil
	}
	messages := gjson.GetBytes(body, "messages")
	if !messages.IsArray() {
		return body, nil
	}
	// Each turn is patched on its own raw slice and the array is spliced once.
	// Writing into the whole body per turn would copy a long tool history once
	// per assistant turn; tool results dominate those bodies.
	values := messages.Array()
	items := make([]string, len(values))
	changed := false
	for i, message := range values {
		items[i] = message.Raw
		if message.Get("role").String() != "assistant" || hasChatReasoning(message) {
			continue
		}
		updated, err := sjson.Set(message.Raw, "reasoning_content", chatReasoningPlaceholder)
		if err != nil {
			return nil, err
		}
		items[i], changed = updated, true
	}
	if !changed {
		return body, nil
	}
	size := 2
	for _, item := range items {
		size += len(item) + 1
	}
	spliced := make([]byte, 0, size)
	spliced = append(spliced, '[')
	for i, item := range items {
		if i > 0 {
			spliced = append(spliced, ',')
		}
		spliced = append(spliced, item...)
	}
	spliced = append(spliced, ']')
	return sjson.SetRawBytes(body, "messages", spliced)
}

// hasChatReasoning reports whether DeepSeek will accept this assistant turn as
// replaying its chain-of-thought.
//
// Only a **non-empty string** `reasoning_content` counts. A proxy dialect's
// `reasoning` member is not read by DeepSeek, so a turn carrying just that
// still trips the 400 — the placeholder is added next to it and the client's
// own field is preserved. An empty string, null, or any non-string value
// (a number or an object from a proxy dialect) is treated as missing: the
// Responses path was verified against the official endpoint to reject an empty
// reasoning text while accepting a space, and DeepSeek reads this member as a
// string, so anything else cannot satisfy the check.
func hasChatReasoning(message gjson.Result) bool {
	reasoning := message.Get("reasoning_content")
	return reasoning.Type == gjson.String && reasoning.String() != ""
}
