//! 帧注册表：把「模型看到的截图」与「动作落点」绑定起来。
//!
//! # 为什么必须有它
//!
//! 视觉路线的根本问题是**模型给的坐标属于它看过的那张图**。中间只要发生下面
//! 任何一件事，旧坐标就点不到它当时看到的那个东西：
//!
//! - 截图被淘汰（LLU）或过期；
//! - 显示器拓扑变了（改分辨率 / 缩放 / 插拔 / 换主副屏）；
//! - 截图换了一块区域（zoom 之后坐标空间仍然是全屏，但截图本身变了）；
//! - 会话切换（另一个会话的帧不能被本会话消费）。
//!
//! ZCode 的做法就是「frame registry + 坐标合同」：每个 MCP session 最多 16 帧、
//! TTL 约 10 分钟；被淘汰 / 过期 / 跨 session / 截图为空 / 显示器拓扑变化 /
//! 捕获 surface 变化时**拒绝动作**。本模块照抄这条设计——**拒绝动作并要求重新
//! 截图**，永远不做「尽力猜」。
//!
//! # 为什么不做像素比对防陈旧
//!
//! Claude Code 有一个 `pixelValidation`：点击前裁一小块当前截图与帧同一相对位置
//! 比对，不一致就返回「界面已变化，请重新截图」。它防的是「界面自己在动」。
//! 本实现第一版不做：一次额外全屏截图的开销（4K 屏上 GDI BitBlt + PNG 编码
//! 约百毫秒级）对每个点击都要付，而收益只在「界面动画恰好在点击瞬间变化」时
//! 才出现。留着接口位，等真实观察到「点到了已经变了的东西」再加。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use super::geometry::DisplayGeometry;

/// 一帧的存活时长：10 分钟。
///
/// 依据 ZCode 的 TTL（约 10 分钟）。太长会让「一张老图 + 一个老坐标」组合在
/// 用户早就切走窗口之后仍然可执行；太短会让一次正常的「截图 → 思考 → 点击」
/// （模型思考可达数十秒，长思考模式更久）频繁失效。10 分钟覆盖了深度思考，
/// 又不至于让旧帧长期可用。
pub const FRAME_TTL_MS: u64 = 10 * 60 * 1000;

/// 每会话最多保留的帧数。
///
/// 依据 ZCode 的 16。截图留在对话历史里会被反复重发（成本），所以注册表本身
/// 也要有上限；超出后按 FIFO 淘汰最老的。
pub const MAX_FRAMES_PER_SESSION: usize = 16;

/// 一次截图捕获的记录。
#[derive(Debug, Clone)]
pub struct Frame {
    /// 本会话内唯一、单调递增的帧号。模型看到的是 `frame 12` 这样的编号。
    pub id: u64,
    /// 所属会话。跨会话消费一律拒绝。
    pub session_id: String,
    /// 返回给模型的图片尺寸（像素）。
    pub image_w: u32,
    pub image_h: u32,
    /// 捕获那一刻冻结的屏幕几何。坐标换算**只用它**，不用当前几何。
    ///
    /// 窗口截图时这是**窗口区域**，不是整块虚拟桌面。拓扑校验不能拿它和当前
    /// 整屏比，否则窗口一移动就被误判成「分辨率变了」。整屏拓扑另存在
    /// [`Self::desktop`]。
    pub geometry: DisplayGeometry,
    /// 捕获那一刻的整块虚拟桌面。只用于判断分辨率 / 排列是否变了。
    pub desktop: DisplayGeometry,
    /// 捕获时刻（Unix 毫秒）。
    pub created_at_ms: u64,
    /// 图片内容的 SHA-256（十六进制）。
    ///
    /// 审计用：把「模型看到的图」与「实际执行的坐标」串成可复核的一对。ZCode 的
    /// frame registry 同样对最终返回的 raster 重算 SHA-256 才签发可执行 frame。
    pub sha256: String,
}

impl Frame {
    /// 帧是否已过期。
    pub fn expired(&self, now_ms: u64) -> bool {
        now_ms.saturating_sub(self.created_at_ms) > FRAME_TTL_MS
    }
}

/// 帧不可用的原因。每一条都要变成模型能照着做的拒绝文案。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameError {
    /// 该会话一帧都没有：模型从没截过图就发坐标。
    NoFrame,
    /// 帧号不存在（模型编了一个号 / 帧已被淘汰）。
    UnknownFrame(u64),
    /// 帧过期。
    Expired(u64),
    /// 帧属于另一个会话。
    CrossSession { frame_session: String },
    /// 显示器拓扑变了，帧的像素与屏幕像素不再一一对应。
    GeometryChanged,
}

impl std::fmt::Display for FrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoFrame => write!(
                f,
                "No screenshot is on record for this conversation, so coordinates cannot be \
                 mapped to the screen. Call `screenshot` first, then issue the action against \
                 the frame it returns."
            ),
            Self::UnknownFrame(id) => write!(
                f,
                "Frame {id} is not in the registry (it was never issued or has been evicted). \
                 Call `screenshot` again and use the frame id it returns."
            ),
            Self::Expired(id) => write!(
                f,
                "Frame {id} expired (frames live {mins} minutes). The screen may look different \
                 now, so call `screenshot` again before acting.",
                mins = FRAME_TTL_MS / 60_000
            ),
            Self::CrossSession { frame_session } => write!(
                f,
                "Frame belongs to another conversation ({frame_session}) and cannot be used \
                 here. Call `screenshot` in this conversation first."
            ),
            Self::GeometryChanged => write!(
                f,
                "The display layout changed after that screenshot (resolution, scaling or \
                 monitor arrangement), so its coordinates no longer map to the screen. Call \
                 `screenshot` again."
            ),
        }
    }
}

/// 进程级帧注册表（按会话分桶）。
#[derive(Debug, Default)]
pub struct FrameRegistry {
    inner: Mutex<RegistryInner>,
}

#[derive(Debug, Default)]
struct RegistryInner {
    /// session_id → 该会话的帧（按捕获顺序，末尾最新）。
    sessions: HashMap<String, Vec<Frame>>,
    /// 全局帧号计数器。单进程单内核，无需跨进程协调。
    next_id: u64,
}

impl FrameRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    /// 登记一帧，返回它的帧号。
    ///
    /// 顺带淘汰该会话的过期帧与超量帧（最老先出）。
    pub fn issue(
        &self,
        session_id: &str,
        image_w: u32,
        image_h: u32,
        geometry: DisplayGeometry,
        desktop: DisplayGeometry,
        sha256: String,
    ) -> Frame {
        let now = Self::now_ms();
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        g.next_id += 1;
        let frame = Frame {
            id: g.next_id,
            session_id: session_id.to_string(),
            image_w,
            image_h,
            geometry,
            desktop,
            created_at_ms: now,
            sha256,
        };
        let bucket = g.sessions.entry(session_id.to_string()).or_default();
        bucket.retain(|f| !f.expired(now));
        bucket.push(frame.clone());
        while bucket.len() > MAX_FRAMES_PER_SESSION {
            bucket.remove(0);
        }
        frame
    }

    /// 取出可用于本次动作的帧。
    ///
    /// `live` 是**当前**显示器几何；与帧冻结的几何不一致就拒绝——这正是
    /// 「用捕获时几何换算」与「拓扑变化即拒」两条规则共同成立的地方。
    pub fn resolve(
        &self,
        session_id: &str,
        frame_id: Option<u64>,
        live: &DisplayGeometry,
    ) -> Result<Frame, FrameError> {
        let now = Self::now_ms();
        let g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        let bucket = g.sessions.get(session_id).ok_or(FrameError::NoFrame)?;
        let frame = match frame_id {
            Some(id) => bucket
                .iter()
                .find(|f| f.id == id)
                .ok_or(FrameError::UnknownFrame(id))?,
            // 不给帧号 = 用最近一张：模型绝大多数时候只想「点我刚看到的位置」。
            None => bucket.last().ok_or(FrameError::NoFrame)?,
        };
        if frame.session_id != session_id {
            return Err(FrameError::CrossSession {
                frame_session: frame.session_id.clone(),
            });
        }
        if frame.expired(now) {
            return Err(FrameError::Expired(frame.id));
        }
        if !frame.desktop.matches(live) {
            return Err(FrameError::GeometryChanged);
        }
        Ok(frame.clone())
    }

    /// 该会话最近一帧（不看几何 / 过期，只用于回显与诊断）。
    pub fn latest(&self, session_id: &str) -> Option<Frame> {
        let g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        g.sessions.get(session_id).and_then(|b| b.last().cloned())
    }

    /// 会话结束时清空它的帧。
    pub fn clear_session(&self, session_id: &str) {
        let mut g = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        g.sessions.remove(session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn geo() -> DisplayGeometry {
        DisplayGeometry {
            origin_x: 0,
            origin_y: 0,
            width: 1920,
            height: 1080,
        }
    }

    fn reg() -> FrameRegistry {
        FrameRegistry::new()
    }

    #[test]
    fn no_frame_is_an_executable_refusal() {
        let r = reg();
        let err = r.resolve("s1", None, &geo()).unwrap_err();
        assert_eq!(err, FrameError::NoFrame);
        let msg = err.to_string();
        assert!(
            msg.contains("screenshot"),
            "must tell the model what to do: {msg}"
        );
    }

    #[test]
    fn issued_frame_resolves_by_id_and_by_default() {
        let r = reg();
        let f = r.issue("s1", 1280, 720, geo(), geo(), "abc".into());
        assert_eq!(r.resolve("s1", Some(f.id), &geo()).unwrap().id, f.id);
        assert_eq!(r.resolve("s1", None, &geo()).unwrap().id, f.id);
    }

    #[test]
    fn unknown_frame_id_is_rejected_not_silently_replaced() {
        let r = reg();
        r.issue("s1", 1280, 720, geo(), geo(), "abc".into());
        let err = r.resolve("s1", Some(999), &geo()).unwrap_err();
        assert_eq!(err, FrameError::UnknownFrame(999));
    }

    #[test]
    fn another_sessions_frame_cannot_be_used() {
        let r = reg();
        let f = r.issue("s1", 1280, 720, geo(), geo(), "abc".into());
        // s2 自己没有帧：即便报出 s1 的帧号也必须拒绝。
        assert_eq!(
            r.resolve("s2", Some(f.id), &geo()).unwrap_err(),
            FrameError::NoFrame
        );
        r.issue("s2", 1280, 720, geo(), geo(), "def".into());
        let err = r.resolve("s2", Some(f.id), &geo()).unwrap_err();
        assert_eq!(err, FrameError::UnknownFrame(f.id));
    }

    #[test]
    fn geometry_change_invalidates_the_frame() {
        let r = reg();
        let f = r.issue("s1", 1280, 720, geo(), geo(), "abc".into());
        let changed = DisplayGeometry {
            origin_x: 0,
            origin_y: 0,
            width: 2560,
            height: 1440,
        };
        assert_eq!(
            r.resolve("s1", Some(f.id), &changed).unwrap_err(),
            FrameError::GeometryChanged
        );
    }

    #[test]
    fn expired_frame_is_rejected() {
        let r = reg();
        let f = r.issue("s1", 1280, 720, geo(), geo(), "abc".into());
        // 直接改写冻结时间：避免测试里真的睡 10 分钟。
        {
            let mut g = r.inner.lock().unwrap();
            let bucket = g.sessions.get_mut("s1").unwrap();
            bucket[0].created_at_ms = f.created_at_ms - FRAME_TTL_MS - 1;
        }
        assert_eq!(
            r.resolve("s1", Some(f.id), &geo()).unwrap_err(),
            FrameError::Expired(f.id)
        );
    }

    #[test]
    fn issuing_evicts_beyond_the_per_session_cap() {
        let r = reg();
        for _ in 0..(MAX_FRAMES_PER_SESSION + 4) {
            r.issue("s1", 1280, 720, geo(), geo(), "x".into());
        }
        let g = r.inner.lock().unwrap();
        assert_eq!(g.sessions["s1"].len(), MAX_FRAMES_PER_SESSION);
    }

    #[test]
    fn clear_session_drops_the_bucket() {
        let r = reg();
        r.issue("s1", 1280, 720, geo(), geo(), "x".into());
        r.clear_session("s1");
        assert_eq!(
            r.resolve("s1", None, &geo()).unwrap_err(),
            FrameError::NoFrame
        );
    }
}
