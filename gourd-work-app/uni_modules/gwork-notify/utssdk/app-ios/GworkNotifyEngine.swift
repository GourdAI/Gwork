import Foundation
import UserNotifications

/// iOS 端系统本地通知：UNUserNotificationCenter。
///
/// 为什么放 Swift 侧：UNUserNotificationCenter 的 requestAuthorization / add 都是带
/// completion 的异步 API，UTS→Swift 翻译层对闭包类型推导不稳定（与 GworkSpeechEngine 同理），
/// 这里直写原生，UTS 侧只做 Promise 包装与转发。
///
/// 点击通知：不注册 UNUserNotificationCenterDelegate 做跳转——本轮只做提醒，用户点通知
/// 拉起 App 后由业务层按既有路径进入会话。
public class GworkNotifyEngine {

	public static let shared = GworkNotifyEngine()

	private init() {}

	private static func normalize(_ status: UNAuthorizationStatus) -> String {
		switch status {
		case .authorized, .provisional, .ephemeral:
			return "granted"
		case .denied:
			return "denied"
		default:
			return "notDetermined"
		}
	}

	/// 最近一次拿到的真实授权状态（UNUserNotificationCenter 查询结果）。
	/// `getNotificationSettings` 的回调在后台 XPC 队列派发，主线程同步等它最多卡 UI 2s；
	/// 改为：内存缓存 + 每次 show 时后台刷新。`nil` 表示尚无真实值（冷启动首调）。
	private var cachedStatus: String? = nil

	/// 同步读取授权状态（接口契约 IsNotifyEnabled 是同步的）。
	///
	/// 只读缓存，**不阻塞**：`getNotificationSettings` 回调走后台 XPC，冷启动首调时缓存为空
	/// 返回 notDetermined（业务层随后会走 requestPermission，系统会给出真实结果，之后缓存有值）。
	/// 每次 `show` 前后台刷一次缓存，所以「用户在系统设置里关掉通知」最迟下一次收尾就能如实降级。
	public func syncPermissionStatus() -> String {
		if let cached = cachedStatus, !cached.isEmpty {
			return cached
	 }
		// 冷启动首调：极短超时（200ms）兜底，只用于首次拿真实值。
		let center = UNUserNotificationCenter.current()
		let semaphore = DispatchSemaphore(value: 0)
		var status = "notDetermined"
		center.getNotificationSettings { settings in
			status = GworkNotifyEngine.normalize(settings.authorizationStatus)
			semaphore.signal()
		}
		_ = semaphore.wait(timeout: .now() + 0.2)
		cachedStatus = status
		return status
	}

	/// 后台刷新授权缓存（不阻塞调用线程）。
	public func refreshPermissionStatus() {
		let center = UNUserNotificationCenter.current()
		center.getNotificationSettings { settings in
			self.cachedStatus = GworkNotifyEngine.normalize(settings.authorizationStatus)
		}
	}

	/// 申请授权（弹系统框）。已拒绝后再调不会重复弹，直接回调 denied。
	public func requestPermission(_ completion: @escaping (String) => Void) {
		let center = UNUserNotificationCenter.current()
		center.requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
			self.cachedStatus = granted ? "granted" : "denied"
			DispatchQueue.main.async {
				completion(granted ? "granted" : "denied")
			}
		}
	}

	/// 立即发一条本地通知。id 由调用方指定（同 identifier 覆盖）。
	/// 触发器用 0.1s 而非 nil：nil trigger 在部分 iOS 版本上会立刻投递但被静默吞掉（无横幅）。
	/// 异步回调，**不在调用线程等信号量**：uni-app x 的 UTS 同步调用默认在主线程，
	/// 每条通知最多卡 UI 2s（首次授权路径连卡两次）。结果经 completion 回主线程。
	public func show(id: Int32, title: String, content: String, completion: @escaping (Bool) -> Void) {
		let center = UNUserNotificationCenter.current()
		let uniContent = UNMutableNotificationContent()
		uniContent.title = title
		uniContent.body = content
		uniContent.sound = .default
		let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 0.1, repeats: false)
		let request = UNNotificationRequest(identifier: "gwork-\(id)", content: uniContent, trigger: trigger)
		center.add(request) { error in
			let ok = (error == nil)
			if !ok, let err = error {
				NSLog("GworkNotifyEngine add failed: %@", err.localizedDescription)
			}
			DispatchQueue.main.async {
				completion(ok)
			}
		}
	}
}
