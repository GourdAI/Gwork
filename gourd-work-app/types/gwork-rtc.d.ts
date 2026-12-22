/**
 * gwork-rtc 插件的 TypeScript 类型声明。
 * 签名和 JSON 协议须与 uni_modules/gwork-rtc/utssdk/interface.uts 保持一致。
 */
declare module '@/uni_modules/gwork-rtc' {
	export type RtcIceServer = {
		urls: string[]
		username?: string
		credential?: string
	}

	export type RtcCreateOptions = {
		iceServers: RtcIceServer[]
	}

	export type RtcAnswerSignal = {
		kind: 'answer'
		payload: {
			sdp: string
		}
	}

	export type RtcCandidateSignal = {
		kind: 'candidate'
		candidate: string
		sdpMid?: string | null
		sdpMLineIndex?: number | null
		usernameFragment?: string | null
	}

	export type RtcSignalMessage = RtcAnswerSignal | RtcCandidateSignal

	export type RtcOfferEvent = {
		kind: 'offer'
		payload: {
			sdp: string
		}
	}

	export type RtcCandidateEvent = {
		kind: 'candidate'
		candidate: string
		sdpMid?: string | null
		sdpMLineIndex?: number | null
		usernameFragment?: string | null
	}

	export type RtcOpenEvent = {
		kind: 'open'
	}

	export type RtcMessageEvent = {
		kind: 'message'
		text: string
	}

	export type RtcCloseEvent = {
		kind: 'close'
		code?: number
		reason?: string
	}

	export type RtcErrorEvent = {
		kind: 'error'
		code: string
		detail: string
	}

	export type RtcEvent = RtcOfferEvent | RtcCandidateEvent | RtcOpenEvent | RtcMessageEvent | RtcCloseEvent | RtcErrorEvent

	export function rtcCreate(optionsJson: string, onEvent: (eventJson: string) => void): string
	export function rtcSignal(handle: string, signalJson: string): void
	export function rtcSend(handle: string, text: string): boolean
	export function rtcClose(handle: string): void
}
