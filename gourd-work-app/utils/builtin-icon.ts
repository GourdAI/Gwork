/**
 * 内置连接器图标：桌面进程下发，移动端不打包。
 *
 * 内核精选表的 logo 是桌面 UI 相对路径 `img/connectors/xxx.png`。桌面壳用
 * asset 协议直接读包内文件；手机没有这份资源。以前把 PNG 复制进 APK 的
 * `/static/img/connectors/` 再把路径映射过去——安装包因此多背一份桌面资源，
 * 而且已安装 / 选择器如果没带上地址，映射也救不了。
 *
 * 现在：`img/connectors/*.png` 经设备链路向桌面进程要 base64
 * （`GET /web/settings/mcp/builtin-icon`），写入本地缓存后给 `<image>`。
 * 远程 http(s) 原样直连。SVG 与对不上的路径返回空串，卡片退回字母——
 * App 端 `<image>` 渲染不了 SVG，假装能显示只会得到破图。
 */
import { request, kernelOk } from '@/utils/gwork-link.ts'
import type { ApiBody } from '@/utils/request.ts'

const PREFIX: string = 'img/connectors/'

const mem = new Map<string, string>()
const inflight = new Map<string, Promise<string>>()

/** 这个地址现在就能拿去当 `<image>` 的 src。`img/` 还没换成本地路径时不算。 */
export function isDisplayableIcon(url: string): boolean {
	if (url.length === 0) return false
	if (url.indexOf('img/') === 0) return false
	return true
}

/**
 * 从 `img/connectors/wecom.png` 取出安全文件名。
 * 含斜杠、`..`、非 png、非 `[a-z0-9.-]` 一律拒绝，避免把用户字符串当成路径。
 */
export function builtinFileName(url: string): string {
	const trimmed: string = url.trim()
	if (trimmed.indexOf(PREFIX) !== 0) return ''
	const name: string = trimmed.substring(PREFIX.length)
	if (name.length === 0 || name.length > 64) return ''
	if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.indexOf('..') >= 0) return ''
	if (!name.endsWith('.png')) return ''
	for (let i = 0; i < name.length; i++) {
		const c: number = name.charCodeAt(i)
		const ok: boolean = (c >= 48 && c <= 57) || (c >= 97 && c <= 122) || c === 45 || c === 46
		if (!ok) return ''
	}
	return name
}

function userDataPath(): string {
	const bag = uni as unknown as { env?: { USER_DATA_PATH?: string } }
	const path: string | undefined = bag.env != null ? bag.env.USER_DATA_PATH : undefined
	return typeof path === 'string' ? path : ''
}

function writeCache(file: string, b64: string): Promise<string> {
	const base: string = userDataPath()
	if (base.length === 0) return Promise.resolve('')
	const dir: string = base + '/conn-icons'
	const path: string = dir + '/' + file
	return new Promise<string>((resolve): void => {
		const fs = uni.getFileSystemManager()
		const write = (): void => {
			fs.writeFile({
				filePath: path,
				data: b64,
				encoding: 'base64',
				success: (): void => { resolve(path) },
				fail: (): void => { resolve('') }
			})
		}
		fs.mkdir({
			dirPath: dir,
			recursive: true,
			success: (): void => { write() },
			fail: (): void => { write() }
		})
	})
}

function dataUri(mime: string, b64: string): string {
	if (b64.length === 0) return ''
	const type: string = mime.length > 0 ? mime : 'image/png'
	return 'data:' + type + ';base64,' + b64
}

async function fetchAndCache(file: string): Promise<string> {
	const body: ApiBody = await request('GET', '/web/settings/mcp/builtin-icon', 'file=' + encodeURIComponent(file))
	if (!kernelOk(body)) return ''
	const data = body['data'] as ApiBody
	if (data == null || typeof data !== 'object') return ''
	const b64: string = typeof data['b64'] === 'string' ? data['b64'] as string : ''
	if (b64.length === 0) return ''
	const mime: string = typeof data['mime'] === 'string' ? data['mime'] as string : 'image/png'
	const local: string = await writeCache(file, b64)
	if (local.length > 0) return local
	return dataUri(mime, b64)
}

/** 把一条内置相对路径换成手机能显示的地址。非内置 PNG 返回空串。 */
export function resolveBuiltinIcon(raw: string): Promise<string> {
	const file: string = builtinFileName(raw)
	if (file.length === 0) return Promise.resolve('')
	const hit: string | undefined = mem.get(file)
	if (hit != null && hit.length > 0) return Promise.resolve(hit)
	const pending: Promise<string> | undefined = inflight.get(file)
	if (pending != null) return pending
	const job: Promise<string> = fetchAndCache(file).then((url: string): string => {
		inflight.delete(file)
		if (url.length > 0) mem.set(file, url)
		return url
	}, (): string => {
		inflight.delete(file)
		return ''
	})
	inflight.set(file, job)
	return job
}

type IconCarrier = { iconUrl: string }
type LogoCarrier = { logoUrl: string }

function paint(raw: string, apply: (url: string) => void, touch?: () => void): void {
	if (builtinFileName(raw).length === 0) return
	resolveBuiltinIcon(raw).then((local: string): void => {
		if (local.length === 0) return
		apply(local)
		// uni-app x 不保证数组项字段的原地赋值会刷新 v-for。换好地址后由调用方换数组引用。
		if (touch != null) touch()
	}, (): void => {})
}

/** 列表赋值之后调用：就地把 `img/connectors/*.png` 换成可显示地址，不阻塞首屏。
 *  `touch` 在地址写回后调用，用来换数组引用，否则选择页会停在字母。 */
export function hydrateIconUrls(list: IconCarrier[], touch?: () => void): void {
	for (let i = 0; i < list.length; i++) {
		const item: IconCarrier = list[i]
		const raw: string = item.iconUrl
		paint(raw, (local: string): void => {
			if (item.iconUrl === raw) item.iconUrl = local
		}, touch)
	}
}

export function hydrateLogoUrls(list: LogoCarrier[], touch?: () => void): void {
	for (let i = 0; i < list.length; i++) {
		const item: LogoCarrier = list[i]
		const raw: string = item.logoUrl
		paint(raw, (local: string): void => {
			if (item.logoUrl === raw) item.logoUrl = local
		}, touch)
	}
}
