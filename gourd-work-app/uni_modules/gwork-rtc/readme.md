# gwork-rtc

P2P 直连（PROTOCOL-V2-P2P §8.1）用的 WebRTC PeerConnection + DataChannel 插件。
**三端同一组接口**，因此 `gwork-p2p-session` 一份逻辑三端复用。

## 接口

| 方法 | 说明 |
|---|---|
| `create(configJson, dcProtocol)` | 建会话 + DataChannel + 返回 offerer 的 SDP → `{sessionId, sdp}` |
| `setAnswer(sessionId, sdp)` | 接受桌面回传的 answer |
| `addCandidate(sessionId, candidate)` | 加桌面 trickle 来的候选（空串=end-of-candidates） |
| `send(sessionId, text)` | 发一条字符串（≤64KB，分片由 TS 层负责） |
| `bufferedAmount(sessionId)` | 背压查询 |
| `close(sessionId)` | 关闭并释放 |
| `available()` | 能力探测（设置页诊断） |

事件统一经 `globalThis.__gworkRtcEmit(kind, sessionId, payload)` 派发，
`kind ∈ candidate / open / message / close / error`。

## 各端实现

| 端 | 依赖 | 引擎文件 |
|---|---|---|
| Android | `org.webrtc:google-webrtc`（app-android/config.json） | `GworkRtcEngine.kt`（UTS 原生混编） |
| iOS | `WebRTC.framework`（app-ios/config.json） | `GworkRtcEngine.swift`（UTS 原生混编） |
| 鸿蒙 | `@ohos/webrtc`（app-harmony/oh-package.json5） | `index.uts`（纯 ArkTS） |

## 降级纪律

任何失败（插件未打进包 / 依赖缺失 / 建连失败 / 鉴权失败）都只是让
`P2pSession` 回到 `relay_only` —— **业务功能不受损**，P2P 是优化不是前提。

## 为什么鸿蒙不是「固定走中继」

原协议文档写「鸿蒙 ArkTS 侧 WebRTC 能力未核实，按不实现处理」，该结论已作废：
鸿蒙有 `@ohos/webrtc`（Google WebRTC 的 OpenHarmony 移植，ohpm 仓库
`CPF-ApplicationTPC/ohos_webrtc`），与 Android/iOS 同构。
