//! 虚拟桌面几何与坐标换算。
//!
//! # 坐标契约（全模块唯一真源）
//!
//! **对外**：模型看到的坐标永远是「你返回给它的这张截图的像素空间」，原点左上，
//! `(0,0)` 是截图左上角那个像素。工具描述里**绝不出现任何缩放比例数字**——
//! 这是 Claude Code 内部 `COORDINATES.md` 的核心原则（「Never give the model a
//! number that invites rescaling」），也是 Anthropic GA 工具集移除
//! `display_width_px / display_height_px` 的原因：给模型一个可用来做算术的数，
//! 它就会自己换算，而它的换算永远不如服务端准。
//!
//! **对内**：换算用**截图捕获那一刻存下的几何**，不是当前几何。
//! `screen_x = round(model_x * frame.screen_w / frame.image_w) + frame.origin_x`。
//! 用户中途改显示设置 / 拖动窗口 / 插拔显示器都不会让已发的坐标点偏。
//!
//! # 归一化到 65535 的原因
//!
//! `SendInput` 的绝对坐标不是像素，而是 0..65535 的归一化值，且默认归一化范围
//! 是**主显示器**。多显示器（副屏在主屏左侧时虚拟桌面原点为负）必须加
//! `MOUSEEVENTF_VIRTUALDESK`，否则坐标会被算到主屏上。经典公式：
//!
//! ```text
//! norm = ((pixel - origin) * 65535) / (size - 1)
//! ```
//!
//! 分母用 `size - 1` 而不是 `size`：65535 对应最后一个像素而不是右边界之外。

/// 虚拟桌面（所有显示器拼成的那个大画布）的几何。
///
/// 原点可以是负数（副屏在主屏左侧 / 上方时），这正是必须用
/// `MOUSEEVENTF_VIRTUALDESK` 的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct VirtualDesktop {
    pub origin_x: i32,
    pub origin_y: i32,
    pub width: i32,
    pub height: i32,
}

impl VirtualDesktop {
    /// 把**截图像素**坐标换算成**虚拟桌面像素**坐标。
    ///
    /// `scale_x` / `scale_y` 是「截图被降采样后，1 个截图像素等于多少个屏幕像素」。
    /// 截图未缩放时为 1.0。
    ///
    /// 返回 `None` 表示坐标落在该截图覆盖范围之外——调用方必须拒绝动作并要求
    /// 重新截图，而不是 clamp 到边缘（clamp 会点在用户没看到的位置上）。
    pub fn image_to_screen(
        &self,
        image_x: f64,
        image_y: f64,
        image_w: u32,
        image_h: u32,
        capture_origin_x: i32,
        capture_origin_y: i32,
        capture_w: i32,
        capture_h: i32,
    ) -> Option<(i32, i32)> {
        if image_w == 0 || image_h == 0 || capture_w <= 0 || capture_h <= 0 {
            return None;
        }
        // 越界判定用截图自身尺寸：模型偶尔会给出贴边坐标（= image_w 本身），
        // 那是「右边界之外一像素」，属于模型读图时的正常误差，放行。
        // 真正的越界是明显超出范围的数（负数、超出很多），必须拒绝。
        if image_x < 0.0 || image_y < 0.0 || image_x > image_w as f64 || image_y > image_h as f64 {
            return None;
        }
        let sx = capture_origin_x as f64 + image_x * (capture_w as f64 / image_w as f64);
        let sy = capture_origin_y as f64 + image_y * (capture_h as f64 / image_h as f64);
        let sx = sx.round() as i32;
        let sy = sy.round() as i32;
        // 最终必须落在虚拟桌面内：换算结果超出范围说明几何已经漂移
        // （用户改了显示设置），拒绝比点偏更安全。
        //
        // 例外是**贴边坐标**：截图与虚拟桌面等大时（单显示器——最常见的形态），
        // 模型读到右下角的那个像素会换算出 `origin + width`，正好落在右边界之外
        // 一像素。上一版在这里直接拒绝，于是**屏幕最右/最下一行的按钮永远点不到**，
        // 而这恰恰是「关闭」「确定」这类按钮住的地方。所以贴边一像素 clamp 回
        // 最后一个真实像素；真正的漂移（超出一像素以上）仍然拒绝。
        let last_x = self.origin_x + self.width - 1;
        let last_y = self.origin_y + self.height - 1;
        if sx < self.origin_x || sy < self.origin_y || sx > last_x + 1 || sy > last_y + 1 {
            return None;
        }
        Some((
            sx.clamp(self.origin_x, last_x),
            sy.clamp(self.origin_y, last_y),
        ))
    }

    /// 把虚拟桌面像素坐标归一化成 `SendInput` 要的 0..65535。
    pub fn to_normalized(&self, screen_x: i32, screen_y: i32) -> (i32, i32) {
        let nx = if self.width > 1 {
            ((screen_x - self.origin_x) as i64 * 65535) / (self.width as i64 - 1)
        } else {
            0
        };
        let ny = if self.height > 1 {
            ((screen_y - self.origin_y) as i64 * 65535) / (self.height as i64 - 1)
        } else {
            0
        };
        (nx.clamp(0, 65535) as i32, ny.clamp(0, 65535) as i32)
    }
}

/// 一次截图捕获时**冻结**的显示器几何。
///
/// 存在每一帧上（见 [`super::frame::Frame`]），坐标换算只用它。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DisplayGeometry {
    /// 这次截图覆盖的屏幕区域（虚拟桌面坐标）。
    pub origin_x: i32,
    pub origin_y: i32,
    pub width: i32,
    pub height: i32,
}

impl DisplayGeometry {
    /// 与当前实时几何是否仍然一致。
    ///
    /// 显示器拓扑变了（改分辨率 / 缩放 / 插拔 / 改主副屏排列）就说明旧截图的
    /// 像素与屏幕像素不再一一对应，所有基于它的坐标都不可信。
    pub fn matches(&self, other: &DisplayGeometry) -> bool {
        self == other
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vd() -> VirtualDesktop {
        // 主屏 1920x1080 在 (0,0)，副屏 1280x720 在左侧 (-1280,0)
        VirtualDesktop {
            origin_x: -1280,
            origin_y: 0,
            width: 3200,
            height: 1080,
        }
    }

    #[test]
    fn identity_scale_maps_pixel_to_pixel_plus_origin() {
        let v = vd();
        let got = v.image_to_screen(100.0, 50.0, 1280, 720, -1280, 0, 1280, 720);
        assert_eq!(got, Some((-1180, 50)));
    }

    #[test]
    fn downsampled_image_scales_coordinates_up() {
        // 截图被降到 640x360，但屏幕区域是 1280x720：模型给的 (320,180)
        // 必须换算成区域中心，而不是 (320,180)。
        let v = vd();
        let got = v.image_to_screen(320.0, 180.0, 640, 360, 0, 0, 1280, 720);
        assert_eq!(got, Some((640, 360)));
    }

    #[test]
    fn out_of_range_coordinates_are_rejected_not_clamped() {
        let v = vd();
        assert_eq!(
            v.image_to_screen(-1.0, 10.0, 1280, 720, 0, 0, 1280, 720),
            None
        );
        assert_eq!(
            v.image_to_screen(10.0, 721.0, 1280, 720, 0, 0, 1280, 720),
            None
        );
        // 贴边坐标（= 尺寸本身）属于模型读图的正常误差，放行。
        assert!(v
            .image_to_screen(1280.0, 720.0, 1280, 720, 0, 0, 1280, 720)
            .is_some());
    }

    #[test]
    fn edge_coordinates_clamp_to_the_last_real_pixel() {
        // 截图的右边缘正好等于虚拟桌面的右边缘时（单显示器是最常见的形态），
        // 模型读到右下角那个像素会算出 `last_x + 1`，落在右边界之外一像素。
        // 必须 clamp 到最后一个真实像素，而不是拒绝——否则屏幕最右/最下一行的
        // 按钮（「关闭」「确定」住的地方）永远点不到。
        let v = VirtualDesktop {
            origin_x: 0,
            origin_y: 0,
            width: 1920,
            height: 1080,
        };
        assert_eq!(
            v.image_to_screen(1920.0, 1080.0, 1920, 1080, 0, 0, 1920, 1080),
            Some((1919, 1079))
        );
        // 负原点（副屏在左侧）同样成立：这块截图的右边缘贴着虚拟桌面右边缘。
        let v = vd(); // origin (-1280,0) 3200x1080 → last = (1919, 1079)
        assert_eq!(
            v.image_to_screen(1280.0, 720.0, 1280, 720, 640, 360, 1280, 720),
            Some((1919, 1079))
        );
        // 真正的漂移（超出不止一像素）仍然拒绝：这块截图声称覆盖到 last_x + 2。
        assert_eq!(
            v.image_to_screen(1280.0, 720.0, 1280, 720, 641, 360, 1280, 720),
            None
        );
        // 截图自身尺寸之外的坐标由第一道闸拒绝（模型明显读错图）。
        assert_eq!(
            v.image_to_screen(1281.0, 720.0, 1280, 720, 640, 360, 1280, 720),
            None
        );
    }

    #[test]
    fn drifted_geometry_outside_virtual_desktop_is_rejected() {
        let v = vd();
        // 捕获时几何声称覆盖 (0,0,4000,4000)，换算结果落在虚拟桌面之外
        assert_eq!(
            v.image_to_screen(3900.0, 3900.0, 4000, 4000, 0, 0, 4000, 4000),
            None
        );
    }

    #[test]
    fn normalized_covers_both_extremes() {
        let v = vd();
        assert_eq!(v.to_normalized(v.origin_x, v.origin_y), (0, 0));
        assert_eq!(
            v.to_normalized(v.origin_x + v.width - 1, v.origin_y + v.height - 1),
            (65535, 65535)
        );
        // 主屏左上角 (0,0) 在虚拟桌面里不是 0：副屏占了左边一段。
        // 精确值 = round(1280 * 65535 / 3199) = 26222。
        assert_eq!(v.to_normalized(0, 0), (26222, 0));
    }

    #[test]
    fn zero_sized_capture_is_rejected() {
        let v = vd();
        assert_eq!(v.image_to_screen(1.0, 1.0, 0, 0, 0, 0, 0, 0), None);
    }
}
