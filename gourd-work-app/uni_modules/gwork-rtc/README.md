# gwork-rtc

GWork 的原生 WebRTC DataChannel 适配层，供移动端以 **P2P 优先、WSS 中继兜底** 的方式连接桌面端。

## 平台依赖

- Android：UTS 插件通过 `utssdk/app-android/config.json` 声明 `io.github.webrtc-sdk:android:125.6422.07`。
- iOS：通过 `utssdk/app-ios/config.json` 声明 `WebRTC-SDK` Pod `125.6422.07`。
- 鸿蒙：通过 `utssdk/app-harmony/config.json` 声明 `@ohos/webrtc` `1.0.5`。

请使用与项目当前 uni-app-x/HBuilderX 版本匹配的构建工具，并在首次构建时允许 Android Gradle、CocoaPods 与 OHPM 下载依赖。仓库已提供声明，但本地仓库不携带三端原生 SDK 二进制，因此必须在各平台构建环境中实际解析依赖后才能完成原生编译验证。

## 连接契约

插件只负责可靠、有序的 `gwork-v1` DataChannel，不创建音视频轨道。业务层从 `/api/gwork/ice` 或 WSS `ready.rtc` 获取短期 ICE 配置；TURN shared secret 永远不会下发到客户端。信令帧为：

```json
{"type":"rtc","peerId":"…","sessionId":"…","kind":"offer|answer|candidate|close","payload":{}}
```

桌面端当前使用 str0m 的 host/STUN（UDP）路径；str0m 不实现 TURN Allocate/Refresh/ChannelBind。因此 TURN 仅由移动端 WebRTC 原生栈使用，桌面无法建立直连时自动回退到已有 WSS 设备中继，不把一个“伪 relay candidate”当作可用 TURN。
