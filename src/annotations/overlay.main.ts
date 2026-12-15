/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter sees the strokes on the real screen: a transparent click-through window over
 * the shared screen or window, painting the same strokes the video carries. The presenter
 * draws in it too: then it takes the mouse where a tool is used and shows the toolbar.
 * See ANNOTATIONS.md, "The presenter's screen".
 */

import type { Rectangle, WebContents } from 'electron'
import type * as Koffi from 'koffi'
import type { OsRect } from '../remote-control/injector.types.ts'
import type { SceneChange } from './scene.ts'

import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { appendFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getNativeWindowId, passThroughWindowIds } from '../app/passThroughWindows.ts'
import { captureExclusionHidesWindow, excludeFromCaptureOnWindows } from '../app/screenshareIndicator.window.ts'
import { isMac, isWindows } from '../app/system.utils.ts'
import { getWindowUrl } from '../app/utils.ts'
import { getSourceRectGetter } from '../remote-control/session.main.ts'
import { canOverlayOnLinux, getLinuxSourceRectGetter, isLinux } from './linux.main.ts'
import { applyChange, Scene } from './scene.ts'

/** How often the place of a shared window is checked: it follows the window this late */
const WINDOW_POLL = 50
/** Screens move only when the displays change, checked now and then anyway */
const SCREEN_POLL = 1000

/** The strokes, as the Talk window that shares has them */
const scene = new Scene()
let overlay: BrowserWindow | null = null
let overlayReady = false
let sharedSourceId: string | null = null
let getRect: (() => OsRect | null) | null = null
let pollTimer: NodeJS.Timeout | null = null
let lastBounds: Rectangle | null = null
/** Logged once per window: should Windows keep fitting it, the poll puts it back every time */
let fitLogged = false
let owner: WebContents | null = null
/** The own session id while the presenter draws in the window, else null */
let ownDrawing: string | null = null
/** Whether the window takes the mouse now, while the presenter draws */
let pointerWanted = false
/** Where the toolbar and its menus are in the window, while the presenter draws */
let controls: { x: number, y: number, width: number, height: number }[] = []
/** Linux: whether the pointer is over them, looked up by the main process */
let overControls = false
let pointerTimer: NodeJS.Timeout | null = null
/** How often the pointer is looked up on Linux */
const POINTER_POLL = 50

/**
 * Whether the window can be shown. On Linux only as an X11 client with a compositor, see
 * linux.main.ts: without one a screen-sized transparent window turns black, covering the screen.
 */
const supported = () => isWindows || isMac || canOverlayOnLinux()

/** Whether there is a window over the shared source now, for the presenter to draw in */
let available = false

/**
 * @param rect - In OS coordinates: physical pixels on Windows, points on macOS
 * @return In Electron's DIP
 */
function toDip(rect: OsRect): Rectangle {
	const dip = isWindows ? screen.screenToDipRect(null, rect) : rect
	return { x: Math.round(dip.x), y: Math.round(dip.y), width: Math.round(dip.width), height: Math.round(dip.height) }
}

/**
 * Create the window over the shared source
 *
 * @param bounds - Where
 */
function createOverlay(bounds: Rectangle) {
	const window = new BrowserWindow({
		...bounds,
		acceptFirstMouse: false,
		alwaysOnTop: true,
		backgroundColor: '#00000000',
		closable: false,
		enableLargerThanScreen: true,
		focusable: false,
		frame: false,
		fullscreenable: false,
		hasShadow: false,
		maximizable: false,
		minimizable: false,
		minHeight: 1,
		minWidth: 1,
		movable: false,
		resizable: false,
		show: false,
		skipTaskbar: true,
		thickFrame: false,
		transparent: true,
		type: isWindows ? 'toolbar' : isMac ? 'panel' : 'normal',
		webPreferences: {
			preload: TALK_DESKTOP__WINDOW_ANNOTATIONS_PRELOAD_WEBPACK_ENTRY,
		},
	})
	window.removeMenu()
	// Kept out of the capture from the start, see applyCaptureExclusion
	window.setContentProtection(!ownDrawing && !captureExclusionHidesWindow())
	window.setIgnoreMouseEvents(true)
	window.setAlwaysOnTop(true, 'screen-saver')
	window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
	if (isWindows) {
		// WindowFromPoint skips a disabled window: the remote control's hit test looks through it
		window.setEnabled(false)
	}
	const nativeId = getNativeWindowId(window)
	if (nativeId) {
		passThroughWindowIds.add(nativeId)
	}
	window.on('closed', () => nativeId && passThroughWindowIds.delete(nativeId))
	window.webContents.on('did-finish-load', () => {
		overlayReady = true
		sendAll()
		if (ownDrawing) {
			sendToOverlay('draw', true, ownDrawing)
		}
		applyPointer()
	})
	// Shown before taking the display affinity, the same way as the border
	window.once('ready-to-show', () => {
		window.showInactive()
		applyCaptureExclusion()
		if (isLinux) {
			// An X11 window manager may take "above" only from a window it shows already
			window.setAlwaysOnTop(true, 'screen-saver')
		}
		updateVisibility()
	})
	window.loadURL(getWindowUrl('annotations'))
	return window
}

/**
 * Show the window while the shared source is on the screen. It stays shown while there are no
 * strokes: a hidden window does not paint, and when shown again it showed for a moment the strokes
 * it had before it was hidden.
 */
function updateVisibility() {
	if (!overlay || overlay.isDestroyed()) {
		return
	}
	const visible = lastBounds !== null
	if (visible && !overlay.isVisible()) {
		overlay.showInactive()
	} else if (!visible && overlay.isVisible()) {
		overlay.hide()
	}
}

/**
 * Follow the shared source on the screen
 */
function poll() {
	const rect = getRect?.() ?? null
	const bounds = rect && rect.width > 0 && rect.height > 0 ? toDip(rect) : null
	const changed = JSON.stringify(bounds) !== JSON.stringify(lastBounds)
	lastBounds = bounds
	if (!bounds) {
		updateVisibility()
		return
	}
	if (!overlay || overlay.isDestroyed()) {
		overlayReady = false
		fitLogged = false
		overlay = createOverlay(bounds)
	} else if (changed || !sameBounds(overlay.getBounds(), bounds)) {
		fitOverlay(overlay, rect!, bounds)
	}
	updateVisibility()
}

/**
 * @param a - Bounds
 * @param b - Bounds
 * @return Whether they are the same, but for a pixel of rounding
 */
function sameBounds(a: Rectangle, b: Rectangle) {
	return Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1
}

type SetWindowPos = (hwnd: bigint, after: bigint, x: number, y: number, cx: number, cy: number, flags: number) => boolean
let setWindowPos: SetWindowPos | null | undefined
const SWP_NOZORDER = 0x4
const SWP_NOACTIVATE = 0x10
const SWP_NOOWNERZORDER = 0x200

/**
 * Put the window over the shared source. Windows fits a window into the work area of its
 * screen, leaving out the taskbar: the strokes in it were squeezed by the taskbar's height
 * against the same strokes in the video (seen in build-an-11, where the window is in the video
 * while the presenter draws). SetWindowPos takes the size as it is.
 *
 * @param window - The window over the source
 * @param rect - The source, in OS coordinates
 * @param bounds - The same in DIP
 */
function fitOverlay(window: BrowserWindow, rect: OsRect, bounds: Rectangle) {
	window.setBounds(bounds)
	if (!isWindows || sameBounds(window.getBounds(), bounds)) {
		return
	}
	if (setWindowPos === undefined) {
		setWindowPos = null
		try {
			// eslint-disable-next-line @typescript-eslint/no-require-imports -- koffi is a native module kept external from the bundle
			const koffi = require('koffi') as typeof Koffi
			setWindowPos = koffi.load('user32.dll').func('bool __stdcall SetWindowPos(uintptr_t hwnd, uintptr_t after, int x, int y, int cx, int cy, uint32_t flags)') as SetWindowPos
		} catch (error) {
			console.error('[annotations] Failed to bind SetWindowPos:', error)
		}
	}
	const fitted = window.getBounds()
	const hwnd = window.getNativeWindowHandle().readBigUInt64LE()
	setWindowPos?.(hwnd, 0n, rect.x, rect.y, rect.width, rect.height, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER)
	if (!fitLogged) {
		fitLogged = true
		logLine({ event: 'overlay-fitted', wanted: bounds, fitted, now: window.getBounds() })
	}
}

/**
 * The viewers get the strokes in the video already: the window is kept out of the capture where
 * the OS allows it, as the border of the screenshare indicator. While the presenter draws it is
 * in the capture, toolbar and all, as on Linux, where it cannot be kept out: the viewers see
 * the toolbar where the presenter does. Its strokes are then on the same pixels as the painted
 * ones (the highlighter comes out darker).
 */
function applyCaptureExclusion() {
	if (!overlay || overlay.isDestroyed()) {
		return
	}
	// Windows 11 before 24H2 hides an excluded window from the presenter too (§19.209): the strokes of the
	// viewers are kept in the capture there, as on Linux
	const exclude = !ownDrawing && !captureExclusionHidesWindow()
	overlay.setContentProtection(exclude)
	if (exclude) {
		// Takes the mouse away, applyPointer gives it back as needed
		excludeFromCaptureOnWindows(overlay)
	}
}

/**
 * Let the mouse through to the screen, or take it: while the presenter draws, where a tool is
 * used and over the toolbar
 */
function applyPointer() {
	if (!overlay || overlay.isDestroyed()) {
		return
	}
	const takes = !!ownDrawing && (pointerWanted || overControls)
	// While drawing, the moves come through anyway: the window finds out where the toolbar is
	overlay.setIgnoreMouseEvents(!takes, { forward: !!ownDrawing })
	overlay.setFocusable(!!ownDrawing)
	if (isWindows) {
		// Disabled, it takes no input at all; enabled, the remote control's hit test stops at it
		overlay.setEnabled(!!ownDrawing)
	}
	if (takes && !overlay.isFocused()) {
		overlay.focus()
	}
}

/**
 * Linux: is the pointer over the toolbar or its menus?
 */
function pollPointer() {
	if (!overlay || overlay.isDestroyed()) {
		return
	}
	const point = screen.getCursorScreenPoint()
	const bounds = overlay.getContentBounds()
	const x = point.x - bounds.x
	const y = point.y - bounds.y
	const over = controls.some((rect) => x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height)
	if (over !== overControls) {
		overControls = over
		applyPointer()
	}
}

/**
 * The presenter starts or stops drawing in the window over the own screen
 *
 * @param sessionId - The own session id, or null to stop
 */
function setOwnDrawing(sessionId: string | null) {
	if (ownDrawing === sessionId) {
		return
	}
	ownDrawing = sessionId
	pointerWanted = false
	overControls = false
	controls = []
	if (pointerTimer) {
		clearInterval(pointerTimer)
		pointerTimer = null
	}
	// A window that lets the mouse through gets no mouse moves on Linux: where the pointer is
	// is looked up here, to give the toolbar the mouse
	if (sessionId && isLinux) {
		pointerTimer = setInterval(pollPointer, POINTER_POLL)
	}
	sendToOverlay('draw', !!sessionId, sessionId)
	applyCaptureExclusion()
	applyPointer()
	if (owner && !owner.isDestroyed()) {
		owner.send('annotations:ownDrawing', !!sessionId)
	}
}

/**
 *
 */
function destroyOverlay() {
	if (pollTimer) {
		clearInterval(pollTimer)
		pollTimer = null
	}
	overlay?.destroy()
	overlay = null
	overlayReady = false
	lastBounds = null
	getRect = null
}

/**
 * @param channel - The overlay's event
 * @param args - Its arguments
 */
function sendToOverlay(channel: string, ...args: unknown[]) {
	if (overlay && overlayReady && !overlay.isDestroyed()) {
		overlay.webContents.send('annotations:' + channel, ...args)
	}
}

/**
 * The whole scene, to a window that just loaded
 */
function sendAll() {
	sendToOverlay('scene', [...scene.entries.values()].map((entry) => ({ a: entry.author, s: entry.stroke, done: entry.done, name: scene.names.get(entry.author) })))
	sendToOverlay('change', { t: 'numbers', on: scene.numbers })
}

/**
 * Record in annotations.log, in the app's log directory, where the presenter draws and why: on
 * Linux the graphics session decides it, and nothing else tells it afterwards (the server only
 * sees "X11; Linux" in the user agent, also under Wayland)
 *
 * @param sourceId - What is shared
 * @param size - The size of the captured frames
 * @param overlayShown - Whether there is a window over the screen
 */
function logShare(sourceId: string, size: { width: number, height: number } | null, overlayShown: boolean) {
	const env = process.env
	const line = JSON.stringify({
		time: new Date().toISOString(),
		event: 'share',
		kind: sourceId.split(':')[0],
		size,
		platform: process.platform,
		drawOn: overlayShown ? 'window over the screen' : 'preview in the Talk window',
		...(process.platform === 'linux'
			? {
					session: env.XDG_SESSION_TYPE ?? null,
					wayland: !!env.WAYLAND_DISPLAY,
					x11: !!env.DISPLAY,
					desktop: env.XDG_CURRENT_DESKTOP ?? null,
					ozone: app.commandLine.getSwitchValue('ozone-platform') || null,
					flatpak: !!env.FLATPAK_ID,
				}
			: {}),
	}) + '\n'
	console.info('[annotations]', line.trim())
	appendFile(join(app.getPath('logs'), 'annotations.log'), line).catch(() => {})
}

/**
 * Record an event in annotations.log
 *
 * @param data - What happened
 */
function logLine(data: Record<string, unknown>) {
	const line = JSON.stringify({ time: new Date().toISOString(), ...data }) + '\n'
	console.info('[annotations]', line.trim())
	appendFile(join(app.getPath('logs'), 'annotations.log'), line).catch(() => {})
}

/**
 * Tell the Talk window that shares whether the presenter draws in the window over the screen,
 * or over a preview of the share
 *
 * @param value - Whether there is a window over the screen
 */
function setAvailable(value: boolean) {
	available = value
	if (owner && !owner.isDestroyed()) {
		owner.send('annotations:overlayAvailable', value)
	}
}

/**
 * A screen or a window started or stopped being shared
 *
 * @param sourceId - The sourceId, or null
 * @param size - The size of the captured frames
 */
async function share(sourceId: string | null, size: { width: number, height: number } | null = null) {
	if (sourceId === sharedSourceId) {
		return
	}
	sharedSourceId = sourceId
	setOwnDrawing(null)
	destroyOverlay()
	setAvailable(false)
	scene.clear()
	scene.numbers = false
	if (!sourceId || !supported()) {
		if (sourceId) {
			logShare(sourceId, size, false)
		}
		return
	}
	const getter = await (isLinux ? getLinuxSourceRectGetter(sourceId, size) : getSourceRectGetter(sourceId)).catch(() => null)
	// Replaced while it was being resolved
	if (sharedSourceId !== sourceId) {
		return
	}
	logShare(sourceId, size, !!getter)
	if (!getter) {
		return
	}
	setAvailable(true)
	getRect = getter
	const kind = sourceId.split(':')[0]
	pollTimer = setInterval(poll, kind === 'window' ? WINDOW_POLL : SCREEN_POLL)
	poll()
}

/**
 * Listen to the Talk window that shares
 */
export function setupAnnotationsOverlay() {
	ipcMain.on('annotations:share', (event, sourceId: unknown, size: unknown) => {
		if (sourceId !== null && typeof sourceId !== 'string') {
			return
		}
		const frame = size as { width?: unknown, height?: unknown } | null
		const frameSize = frame && typeof frame.width === 'number' && typeof frame.height === 'number' ? { width: frame.width, height: frame.height } : null
		if (sourceId) {
			owner = event.sender
			// A closed Talk window never says that sharing ended
			event.sender.once('destroyed', () => owner === event.sender && share(null))
		} else if (owner !== event.sender) {
			return
		}
		share(sourceId, frameSize)
	})
	ipcMain.on('annotations:drawOwn', (event, on: unknown, sessionId: unknown) => {
		if (event.sender !== owner || !sharedSourceId) {
			return
		}
		setOwnDrawing(on === true && typeof sessionId === 'string' && sessionId && available ? sessionId : null)
	})
	// The drawing in the window and the presenter's Host in the Talk window talk through here
	ipcMain.on('annotations:toOverlay', (event, payload: unknown) => {
		if (event.sender === owner && ownDrawing && payload && typeof payload === 'object') {
			sendToOverlay('message', payload)
		}
	})
	ipcMain.on('annotations:fromOverlay', (event, payload: unknown) => {
		if (overlay && event.sender === overlay.webContents && ownDrawing && owner && !owner.isDestroyed() && payload && typeof payload === 'object') {
			owner.send('annotations:fromOverlay', payload)
			// The toolbar closed
			if ((payload as { op?: unknown, on?: unknown }).op === 'sub' && (payload as { on?: unknown }).on === false) {
				setOwnDrawing(null)
			}
		}
	})
	ipcMain.on('annotations:pointer', (event, wanted: unknown) => {
		if (overlay && event.sender === overlay.webContents) {
			pointerWanted = wanted === true
			applyPointer()
		}
	})
	ipcMain.on('annotations:controls', (event, rects: unknown) => {
		if (overlay && event.sender === overlay.webContents && Array.isArray(rects)) {
			type Rect = { x: number, y: number, width: number, height: number }
			const isRect = (rect: unknown): rect is Rect => !!rect && typeof rect === 'object'
				&& (['x', 'y', 'width', 'height'] as const).every((key) => typeof (rect as Record<string, unknown>)[key] === 'number')
			controls = rects.filter(isRect).slice(0, 20)
		}
	})
	ipcMain.on('annotations:change', (event, change: SceneChange) => {
		if (event.sender !== owner || !sharedSourceId || typeof change?.t !== 'string') {
			return
		}
		applyChange(scene, change)
		sendToOverlay('change', change)
	})
	// The laser fades in the window by itself; the copy here only has to drop it
	setInterval(() => scene.expire(performance.now()), 1000)
}
