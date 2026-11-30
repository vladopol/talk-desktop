/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter sees the strokes on the real screen: a transparent click-through window over
 * the shared screen or window, painting the same strokes the video carries.
 * See ANNOTATIONS.md, "The presenter's screen".
 */

import type { Rectangle, WebContents } from 'electron'
import type { OsRect } from '../remote-control/injector.types.ts'
import type { SceneChange } from './scene.ts'

import { BrowserWindow, ipcMain, screen } from 'electron'
import { getNativeWindowId, passThroughWindowIds } from '../app/passThroughWindows.ts'
import { excludeFromCaptureOnWindows } from '../app/screenshareIndicator.window.ts'
import { isMac, isWindows } from '../app/system.utils.ts'
import { getWindowUrl } from '../app/utils.ts'
import { getSourceRectGetter } from '../remote-control/session.main.ts'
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
let owner: WebContents | null = null

/**
 * Whether the window can be shown on this OS. On Linux a screen-sized transparent window turns
 * black where the compositor or the alpha visual is missing, covering the whole screen.
 */
const supported = isWindows || isMac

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
	// The viewers get the strokes in the video already: kept out of the capture where the OS
	// allows it, as the border of the screenshare indicator. Where it does not (macOS with
	// ScreenCaptureKit), the captured window paints the same strokes on the same pixels.
	window.setContentProtection(true)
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
	})
	// Shown before taking the display affinity, the same way as the border
	window.once('ready-to-show', () => {
		window.showInactive()
		excludeFromCaptureOnWindows(window)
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
		overlay = createOverlay(bounds)
	} else if (changed) {
		overlay.setBounds(bounds)
	}
	updateVisibility()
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
 * A screen or a window started or stopped being shared
 *
 * @param sourceId - The sourceId, or null
 */
async function share(sourceId: string | null) {
	if (sourceId === sharedSourceId) {
		return
	}
	sharedSourceId = sourceId
	destroyOverlay()
	scene.clear()
	scene.numbers = false
	if (!sourceId || !supported) {
		return
	}
	const getter = await getSourceRectGetter(sourceId).catch(() => null)
	// Replaced while it was being resolved
	if (sharedSourceId !== sourceId || !getter) {
		return
	}
	getRect = getter
	const kind = sourceId.split(':')[0]
	pollTimer = setInterval(poll, kind === 'window' ? WINDOW_POLL : SCREEN_POLL)
	poll()
}

/**
 * Listen to the Talk window that shares
 */
export function setupAnnotationsOverlay() {
	ipcMain.on('annotations:share', (event, sourceId: unknown) => {
		if (sourceId !== null && typeof sourceId !== 'string') {
			return
		}
		if (sourceId) {
			owner = event.sender
			// A closed Talk window never says that sharing ended
			event.sender.once('destroyed', () => owner === event.sender && share(null))
		} else if (owner !== event.sender) {
			return
		}
		share(sourceId)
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
