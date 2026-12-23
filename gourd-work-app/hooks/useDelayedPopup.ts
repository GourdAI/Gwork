import { ref, watch, onUnmounted } from 'vue'
import type { Ref } from 'vue'

/**
 * rice-popup / rice-dialog 关闭动画期内重开会被其内部状态机吞掉：
 * close() 靠定时器在动画结束后才落 realShow=false，期间 show 翻回 true 时 open()
 * 因 realShow 仍为 true 提前返回，之后 show 不再变化、watch 不再触发，弹层永久打不开。
 * 这里不把 visible 直传弹层：距上次关闭不足一个动画周期时延迟拉起，错开其内部关闭定时器。
 */
export function useDelayedPopup(visible: () => boolean, animMs: number): { popupShow: Ref<boolean> } {
	const popupShow: Ref<boolean> = ref<boolean>(false)
	// 只在真实弹层已显示后记录关闭时刻；组件初始 visible=false 不是一次 close，
	// 否则组件挂载后 300ms 内首次打开也会被误延迟一个完整动画周期。
	let closeAt: number = 0
	let openTimer: number = -1
	const CLOSE_TIMER_SAFETY_MS: number = 50

	watch(visible, (val: boolean): void => {
		if (openTimer !== -1) {
			clearTimeout(openTimer)
			openTimer = -1
		}
		if (!val) {
			// 若一次迟到的拉起尚未发生，popupShow 仍为 false；不要清掉旧 closeAt，
			// 因为底层 rice-popup 可能仍在上一轮 closeTimer 动画期内。
			if (popupShow.value) closeAt = Date.now()
			popupShow.value = false
			return
		}
		// rice-popup 在 Vue watcher 中才启动 closeTimer；closeAt 早于它数个微任务，
		// 仅等待 animMs 会在两个原生 timeout 同到期时仍可能先重开。留 50ms 余量，
		// 并在窗口内重复打开时按剩余余量等待；初次打开/动画结束后的打开不受影响。
		const totalWait: number = closeAt === 0 ? 0 : Math.max(0, animMs + CLOSE_TIMER_SAFETY_MS - (Date.now() - closeAt))
		if (totalWait === 0) {
			popupShow.value = true
			return
		}
		// 等待期间再次关闭时丢弃这次迟到的拉起
		openTimer = setTimeout((): void => {
			openTimer = -1
			if (visible()) popupShow.value = true
		}, totalWait)
	}, { immediate: true })

	onUnmounted((): void => {
		if (openTimer !== -1) clearTimeout(openTimer)
	})

	return { popupShow }
}
