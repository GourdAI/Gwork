const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'utils', 'gwork-link.ts'), 'utf8');
const required = [
  'fetchIceCredentials',
  'createRtcAfterReady',
  'sendRtcSignal',
  'flushRemoteRtcSignals',
  'rtcFailure',
  'nativeRtcCreate',
  'nativeRtcSignal',
  'nativeRtcSend',
  'nativeRtcClose',
  "kind === 'rtc'",
  "kind === 'ready'",
];
for (const token of required) {
  if (!source.includes(token)) throw new Error(`missing RTC contract token: ${token}`);
}
if (!source.includes("type: 'rtc'")) throw new Error('RTC envelope is missing');
if (!source.includes('iceServers')) throw new Error('ICE configuration is missing');

// rtc_chunk 契约：必须与 desktop/src-tauri/src/p2p.rs 的 MAX_ID_BYTES、
// MAX_CHUNK_CHARS 和 MAX_MESSAGE_BYTES 保持一致。这里故意检查实现形状，
// 避免回归到 JS UTF-16 length 或只在建流时设置 TTL 的旧实现。
const chunkChecks = [
  ['MAX_ID_BYTES=64', /RTC_CHUNK_MAX_ID_BYTES: number = 64/],
  ['MAX_CHUNK_CHARS=2048', /RTC_CHUNK_MAX_DATA_CHARS: number = 2048/],
  ['id validation', /validRtcChunkId\(id\)/],
  ['invalid id/data triggers RTC fallback', /if \(!validRtcChunkId\(id\) \|\| data\.length === 0 \|\| rtcChunkCharCount\(data\) > RTC_CHUNK_MAX_DATA_CHARS\) \{\s*failRtcFromChunk\(sourceSocket, allowControl\)/],
  ['non-number/non-integer part metadata triggers RTC fallback', /typeof part !== 'number' \|\| typeof parts !== 'number' \|\| Math\.floor\(part\) !== part \|\| Math\.floor\(parts\) !== parts\) \{\s*failRtcFromChunk\(sourceSocket, allowControl\)/],
  ['Unicode scalar chunk count', /rtcChunkCharCount\(data\) > RTC_CHUNK_MAX_DATA_CHARS/],
  ['UTF-8 cumulative bytes', /buffer\.bytes \+= utf8ByteLength\(data\)/],
  ['refresh TTL after accepted chunk', /buffer\.at = now/],
  ['UTF-8 compatibility helper', /export function utf8ByteLength\(text: string\): number/],
];
for (const [label, pattern] of chunkChecks) {
  if (!pattern.test(source)) throw new Error(`missing rtc_chunk contract: ${label}`);
}
if (/buffer\.bytes \+= data\.length/.test(source)) {
  throw new Error('rtc_chunk cumulative bytes must not use JS UTF-16 length');
}

// RTC 健康门槛契约（2026-12）：DataChannel「能打开」≠「这条 P2P 路径可用」。
// 蜂窝网下 srflx 打洞常常成功但打通的是一条高 RTT 路径，旧实现一开通道就把请求
// 全投 P2P，直到 36s 超时/协商报错才 closeRtcSession 掉且**永不重试**（下一次
// ready 要等整条 WSS 重连）——表现为「时快时慢，慢一次就一直慢到重开应用」。
// 行为级模拟见 build/sim-link-liveness.cjs 的 S7–S10。
const gateChecks = [
  ['request gate checks healthy', /rtc\.dataChannelOpen && rtc\.healthy/],
  ['unknown quality = relay until first probe', /healthy: false,/],
  ['probe pings over the DataChannel', /nativeRtcSend\(session\.handle, '\{"type":"ping"\}'\)/],
  ['probe armed on DataChannel open', /rtcScheduleProbe\(session, RTC_PROBE_FIRST_MS\)/],
  ['probe RTT gate fn', /function rtcRttAccepted\(rttMs: number\): boolean/],
  ['probe outcome fn (promote/demote)', /function rtcProbeOutcome\(session: RtcSession, rttMs: number, answered: boolean\): void/],
  ['probe demote fn', /function rtcDemote\(session: RtcSession\): void/],
  ['rp latency 400ms floor', /RTC_SLOW_RTT_FLOOR_MS: number = 400/],
  ['relay RTT baseline ratio', /wsRttMs \* RTC_SLOW_RTT_RATIO/],
  ['probe only when channel idle', /rtcInflightCount\(session\)/],
  ['P2P pong settles probe', /rtcProbeAnswered\(session, Date\.now\(\) - session\.probeSentAt\)/],
  ['renegotiation scheduler fn', /function rtcScheduleRenegotiate\(\): void/],
  ['renegotiation fn reuses ready peerId/ice', /rtcAttemptSocket !== task \|\| rtcPeerId\.length === 0 \|\| rtcConfig == null/],
  ['negotiation state reset helper', /function resetRtcNegotiation\(\): void/],
];
for (const [label, pattern] of gateChecks) {
  if (!pattern.test(source)) throw new Error(`missing rtc health-gate contract: ${label}`);
}
if (/if \(stale\.owner\.kind === 'rtc'\) closeRtcSession\(/.test(source)) {
  throw new Error('RTC 请求超时只能降级（rtcDemote），不得 closeRtcSession：通道一拆就不会再协商');
}
if (!/if \(stale\.owner\.kind === 'rtc'\) rtcDemote\(/.test(source)) {
  throw new Error('RTC 请求超时必须走 rtcDemote（降级到中继 + 后台继续探活）');
}
// `rtcAttemptSocket = null` 只允许出现在 resetRtcNegotiation() 里一处：散落清空会让
// 重协商拿着上一条连接的 peerId/ICE 往新 socket 上发 offer（或反过来原清空点漏清退避）。
const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const rtcResetSites = (codeOnly.match(/rtcAttemptSocket = null/g) || []).length;
if (rtcResetSites !== 1) {
  throw new Error('rtcAttemptSocket 只能由 resetRtcNegotiation() 清空（当前 ' + rtcResetSites + ' 处赋值）');
}
console.log(`gwork RTC static contract OK (${required.length + chunkChecks.length + gateChecks.length + 3} checks)`);
