import { ref } from 'vue'
import type { Ref } from 'vue'

/**
 * 「软键盘此刻真的弹着」的唯一判定源（模块级单例）。
 *
 * 【2026-12-15 用户报障「首页、对话详情页的输入框是展开形态时，底部导航栏就被挤下去」】
 * 页面根节点 `.home` 的底部安全区留白只有键盘顶起时才该撤（撤的理由见 pages/home/index.uvue
 * 模板头注释：键盘顶边贴屏幕底，留白会变成输入框与键盘之间的一条空白带）。
 * 旧实现拿「输入盒是否展开」(expanded / chatExpanded) 当代理，而展开态在键盘收起后依旧保持
 * —— 于是键盘收起的瞬间安全区也一起没了，底栏导航掉到 Home Indicator 底下被压掉/裁掉。
 *
 * 【codereview 2026-12-15】改用「输入框焦点」当唯一判据也不够：
 *   ① 系统返回键/手势收起键盘时输入框**并不失焦**（IME 隐藏不清焦点）→ 仍会卡在撤销态；
 *   ② 收起是 textarea 随 v-if 卸载，blur 不保证派发 → 必须由组件显式复位（见 app-composer
 *      的收起分支与 onUnmounted）。
 * 现在判据是 app-composer 内的 publishKeyboardUp()：聚焦后按「弹着」算（键盘帧可能晚到，
 * 先不让安全区回来才不会露空白带），收到过 keyboardheightchange 后一律以帧为准
 * （高度 0 = 键盘真的收起了）；失焦 / 收起 / 卸载 一律归零。
 *
 * 单例安全性：窄屏/宽屏同一时刻只有一个在屏输入盒（home__main 与 app-chat 互斥渲染），
 * 组件卸载时也会复位，不会残留 true 卡住安全区。
 */
const composerFocused: Ref<boolean> = ref<boolean>(false)

/** app-composer 的 onFocus / onBlur / keyboardheightchange / 收起 / onUnmounted 调用 */
export function setComposerFocused(value: boolean): void {
	composerFocused.value = value
}

export function useComposerFocused(): Ref<boolean> {
	return composerFocused
}
