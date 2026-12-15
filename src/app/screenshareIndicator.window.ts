/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { Display, Rectangle, WebContents } from 'electron'
import type * as Koffi from 'koffi'

import { app, BrowserWindow, desktopCapturer, screen } from 'electron'
import { readFileSync } from 'node:fs'
import { release } from 'node:os'
import { join } from 'node:path'
import { rcLog } from '../remote-control/log.main.ts'
import { isMac, isWindows, windowsBuild } from './system.utils.ts'

/**
 * Thickness of the indicator border in pixels (DIP).
 */
const BORDER_WIDTH = 1

/*
 * Diagnostics of the border on Windows 11 (§19.209): userData/indicator-debug.json switches the
 * factors one by one. Without the file the defaults are the normal behaviour.
 *   exclude      - keep the strips out of the capture (WDA_EXCLUDEFROMCAPTURE)
 *   clickThrough - let the clicks through (setIgnoreMouseEvents, makes the window layered)
 *   transparent  - a transparent window painted by its page (Windows only)
 *   region       - clip the window to the strip with a window region (setShape)
 *   thickness    - border thickness in DIP
 *   blackout     - instead of leaving the strips out of the capture, paint them black there (WDA_MONITOR)
 *   exclusionHides - override captureExclusionHidesWindow() (Windows 11 before 24H2 by default)
 *   ownBorder    - true: the custom strips always, false: never, absent: where the system draws no border
 * Read on every share, logged with every strip.
 */
type IndicatorDebug = { exclude: boolean, clickThrough: boolean, transparent: boolean, region: boolean | null, thickness: number, ownBorder: boolean | null, blackout: boolean, exclusionHides: boolean | null }
/**
 *
 */
function readIndicatorDebug(): IndicatorDebug {
	const defaults: IndicatorDebug = { exclude: true, clickThrough: true, transparent: isWindows, region: null, thickness: BORDER_WIDTH, ownBorder: null, blackout: false, exclusionHides: null }
	try {
		const raw = JSON.parse(readFileSync(join(app.getPath('userData'), 'indicator-debug.json'), 'utf8')) as Record<string, unknown>
		return {
			exclude: typeof raw.exclude === 'boolean' ? raw.exclude : defaults.exclude,
			clickThrough: typeof raw.clickThrough === 'boolean' ? raw.clickThrough : defaults.clickThrough,
			transparent: isWindows && (typeof raw.transparent === 'boolean' ? raw.transparent : defaults.transparent),
			region: typeof raw.region === 'boolean' ? raw.region : null,
			thickness: typeof raw.thickness === 'number' && Number.isInteger(raw.thickness) && raw.thickness > 0 && raw.thickness <= 20 ? raw.thickness : defaults.thickness,
			ownBorder: typeof raw.ownBorder === 'boolean' ? raw.ownBorder : null,
			blackout: raw.blackout === true,
			exclusionHides: typeof raw.exclusionHides === 'boolean' ? raw.exclusionHides : null,
		}
	} catch {
		return defaults
	}
}
let indicatorDebug: IndicatorDebug = readIndicatorDebug()

/**
 * Color of the indicator border. The same yellow Chromium draws around a captured window,
 * so that sharing a window and sharing a screen look alike.
 */
const BORDER_COLOR = '#ffd500'

/**
 * The custom sourceId for capturing all the screens at once, see the screensharing dialog.
 */
const ENTIRE_DESKTOP_SOURCE_ID = 'entire-desktop:0:0'

/** SetWindowDisplayAffinity: shown on the monitor only, left out of every capture (Windows 10 2004+) */
const WDA_EXCLUDEFROMCAPTURE = 0x11
/** SetWindowDisplayAffinity: shown on the monitor, painted black in every capture */
const WDA_MONITOR = 0x1
const GWL_EXSTYLE = -20
const WS_EX_TRANSPARENT = 0x20
const WS_EX_LAYERED = 0x80000
const LWA_ALPHA = 0x2
const SWP_NOZORDER = 0x4
const SWP_NOACTIVATE = 0x10
const SWP_FRAMECHANGED = 0x20
const SWP_NOOWNERZORDER = 0x200

type WinRect = { left: number, top: number, right: number, bottom: number }

type AffinityApi = {
	SetWindowDisplayAffinity: (hwnd: number, affinity: number) => boolean
	GetWindowDisplayAffinity: (hwnd: number, affinity: number[]) => boolean
	GetWindowLongPtrW: (hwnd: number, index: number) => number | bigint
	SetWindowLongPtrW: (hwnd: number, index: number, value: number) => number | bigint
	SetLayeredWindowAttributes: (hwnd: number, key: number, alpha: number, flags: number) => boolean
	GetWindowRect: (hwnd: number, rect: WinRect) => boolean
	SetWindowPos: (hwnd: number, after: number, x: number, y: number, cx: number, cy: number, flags: number) => boolean
	GetLastError: () => number
}

let affinityApi: AffinityApi | null | undefined

/**
 * Bind the user32 functions to set the display affinity, Windows only
 */
function getAffinityApi(): AffinityApi | null {
	if (affinityApi !== undefined) {
		return affinityApi
	}
	affinityApi = null
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports -- koffi is a native module kept external from the bundle
		const koffi = require('koffi') as typeof Koffi
		const user32 = koffi.load('user32.dll')
		const kernel32 = koffi.load('kernel32.dll')
		koffi.struct('SI_RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' })
		affinityApi = {
			SetWindowDisplayAffinity: user32.func('bool __stdcall SetWindowDisplayAffinity(uintptr_t hwnd, uint32_t affinity)'),
			GetWindowDisplayAffinity: user32.func('bool __stdcall GetWindowDisplayAffinity(uintptr_t hwnd, _Out_ uint32_t *affinity)'),
			GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hwnd, int index)'),
			SetWindowLongPtrW: user32.func('intptr_t __stdcall SetWindowLongPtrW(uintptr_t hwnd, int index, intptr_t value)'),
			SetLayeredWindowAttributes: user32.func('bool __stdcall SetLayeredWindowAttributes(uintptr_t hwnd, uint32_t key, uint8_t alpha, uint32_t flags)'),
			GetWindowRect: user32.func('bool __stdcall GetWindowRect(uintptr_t hwnd, _Out_ SI_RECT *rect)'),
			SetWindowPos: user32.func('bool __stdcall SetWindowPos(uintptr_t hwnd, uintptr_t after, int x, int y, int cx, int cy, uint32_t flags)'),
			GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
		}
	} catch (error) {
		console.error('[screenshare-indicator] Failed to bind user32:', error)
	}
	return affinityApi
}

/**
 * Leave a strip out of the capture on Windows. Windows refuses WDA_EXCLUDEFROMCAPTURE for a
 * layered window (error 8, ERROR_NOT_ENOUGH_MEMORY), and the strips are layered for the
 * click-through - so setContentProtection fails there silently and the viewers saw the border.
 * Drop the layered style, set the affinity, then put the click-through back: the affinity stays.
 *
 * @param window - A border strip, shown
 * @param clickThrough - Put the click-through back (off only for the diagnostics)
 * @param affinity - WDA_EXCLUDEFROMCAPTURE (default) or WDA_MONITOR
 */
export function excludeFromCaptureOnWindows(window: BrowserWindow, clickThrough = true, affinity = WDA_EXCLUDEFROMCAPTURE) {
	const api = isWindows ? getAffinityApi() : null
	if (!api || window.isDestroyed()) {
		return
	}
	const hwnd = Number(window.getNativeWindowHandle().readBigUInt64LE())
	const style = Number(api.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
	api.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style & ~(WS_EX_LAYERED | WS_EX_TRANSPARENT))
	if (!api.SetWindowDisplayAffinity(hwnd, affinity)) {
		rcLog('indicator-not-excluded', { error: api.GetLastError(), exStyle: style.toString(16) })
	}
	if (clickThrough) {
		window.setIgnoreMouseEvents(true)
	}
}

/**
 * Read the window rectangle in physical pixels, or null
 *
 * @param api - Bound user32 functions
 * @param hwnd - The window
 */
function readWindowRect(api: AffinityApi, hwnd: number): WinRect | null {
	const rect = { left: 0, top: 0, right: 0, bottom: 0 }
	return api.GetWindowRect(hwnd, rect) ? rect : null
}

/**
 * Make a border strip on Windows paint, at its size, after excludeFromCaptureOnWindows.
 *
 * setIgnoreMouseEvents puts WS_EX_LAYERED back with a bare SetWindowLong. A window that becomes
 * layered so is not drawn until SetLayeredWindowAttributes or UpdateLayeredWindow is called:
 * Windows 10 drew the strips anyway, on Windows 11 the border was gone, and the top strip was a
 * grey bar of a caption's height (§19.209). So the opacity is set explicitly, the frame is
 * recomputed for the changed styles, and the strip is put back on its exact rectangle in
 * physical pixels should Windows have grown it. Logged once per strip: what Windows reported.
 *
 * @param window - A border strip, shown and excluded from the capture
 * @param bounds - Where it was asked to be, in DIP
 * @param transparent - Whether the strip is a transparent window painted by its page
 */
function settleStripOnWindows(window: BrowserWindow, bounds: Rectangle, transparent: boolean) {
	const api = isWindows ? getAffinityApi() : null
	if (!api || window.isDestroyed()) {
		return
	}
	const hwnd = Number(window.getNativeWindowHandle().readBigUInt64LE())
	const wanted = screen.dipToScreenRect(null, bounds)
	const exStyle = Number(api.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
	const before = readWindowRect(api, hwnd)

	let alphaSet: boolean | null = null
	let alphaError = 0
	// A transparent strip is painted by Chromium through its own surface: a constant alpha would
	// take that over and leave the window empty
	if ((exStyle & WS_EX_LAYERED) && !transparent) {
		alphaSet = api.SetLayeredWindowAttributes(hwnd, 0, 255, LWA_ALPHA)
		alphaError = alphaSet ? 0 : api.GetLastError()
	}

	const flags = SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_FRAMECHANGED
	const placed = api.SetWindowPos(hwnd, 0, wanted.x, wanted.y, wanted.width, wanted.height, flags)
	// The region is relative to the window: set again in case the frame change dropped it.
	// Not for a transparent strip: its page paints only the strip, a region would empty it.
	if (indicatorDebug.region ?? !transparent) {
		window.setShape([{ x: 0, y: 0, width: bounds.width, height: bounds.height }])
	}

	const after = readWindowRect(api, hwnd)
	const affinity = [0]
	api.GetWindowDisplayAffinity(hwnd, affinity)
	rcLog('indicator-strip', {
		os: release(),
		transparent,
		debug: indicatorDebug,
		wanted,
		before,
		after,
		exStyle: exStyle.toString(16),
		alphaSet,
		alphaError,
		placed,
		affinity: affinity[0].toString(16),
	})
}

/**
 * Windows currently painting the border, four (one per screen edge) per indicated display.
 */
let indicatorWindows: BrowserWindow[] = []

/**
 * The source currently being shared, or null if nothing is shared.
 * Kept to rebuild the indicator when the display configuration changes.
 */
let indicatedSourceId: string | null = null

/**
 * The Talk window that started sharing, to drop the indicator if that window goes away.
 */
let indicatorOwner: WebContents | null = null

/**
 * Whether the display change listeners have already been registered.
 */
let displayListenersRegistered = false

/**
 * The four edges of a display, as the bounds of the windows painting them.
 *
 * A border is drawn as four thin opaque windows rather than as one screen-sized transparent
 * window on purpose: transparency needs a working compositor and an alpha visual, and where
 * that is missing (Linux with some drivers) a screen-sized transparent window turns into a
 * black one covering the entire screen.
 *
 * @param display - The display to outline
 */
function getBorderBounds(display: Display): Rectangle[] {
	const { x, y, width, height } = display.bounds
	const thickness = Math.min(indicatorDebug.thickness, Math.floor(Math.min(width, height) / 2))
	const innerHeight = Math.max(height - 2 * thickness, 1)

	return [
		{ x, y, width, height: thickness },
		{ x, y: y + height - thickness, width, height: thickness },
		{ x, y: y + thickness, width: thickness, height: innerHeight },
		{ x: x + width - thickness, y: y + thickness, width: thickness, height: innerHeight },
	]
}

/**
 * Create a click-through window painting one edge of the border.
 *
 * @param bounds - Where to place the window
 */
function createIndicatorWindow(bounds: Rectangle): BrowserWindow {
	/*
	 * On Windows the strip is a transparent window painted by its page. An opaque one is drawn by
	 * Chromium through DirectComposition, without a redirection surface (WS_EX_NOREDIRECTIONBITMAP);
	 * the click-through makes it layered, and Windows 11 shows nothing of a layered window without
	 * a surface - the border was gone (logged on 10.0.22631, §19.209). Chromium keeps a transparent
	 * window paintable when it is layered, as with the annotations overlay. Linux keeps opaque strips:
	 * there a transparent window may turn black, see getBorderBounds.
	 */
	const dbg = indicatorDebug
	const transparentStrip = dbg.transparent
	const window = new BrowserWindow({
		...bounds,
		acceptFirstMouse: false,
		alwaysOnTop: true,
		backgroundColor: transparentStrip ? '#00000000' : BORDER_COLOR,
		closable: false,
		// macOS otherwise pushes the window into the work area, which would move the border
		// off the screen edges and under the menu bar and the dock
		enableLargerThanScreen: true,
		focusable: false,
		frame: false,
		fullscreenable: false,
		hasShadow: false,
		maximizable: false,
		minimizable: false,
		// Electron clamps a window to its minimum size, which would make the border much
		// thicker than asked for
		minHeight: 1,
		minWidth: 1,
		movable: false,
		resizable: false,
		show: false,
		skipTaskbar: true,
		// Without the thick frame Windows also drops the caption style, which otherwise
		// imposes a minimum window height of a caption bar (some 30-40 px): the top strip
		// grew that much into the screen, the bottom one past its edge
		thickFrame: false,
		transparent: transparentStrip,
		// A floating window type that takes no focus and does not show up in the task switcher
		type: isWindows ? 'toolbar' : isMac ? 'panel' : 'normal',
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	})

	window.removeMenu()
	// Only for the presenter: kept out of the capture where the OS allows it. On Windows this
	// alone fails for a layered window, see excludeFromCaptureOnWindows. macOS honours it only
	// for captures without ScreenCaptureKit, which Chromium uses; Linux has no such thing.
	window.setContentProtection(dbg.exclude && !dbg.blackout) // blackout: the affinity is set by hand on ready
	// Should the OS still enforce a minimum size, only the requested strip is painted: by the window
	// region for an opaque strip; a transparent one paints only that rectangle of its page - on
	// Windows 11 a region left a layered window without a surface entirely empty (§19.209)
	if (!isMac && (dbg.region ?? !transparentStrip)) {
		window.setShape([{ x: 0, y: 0, width: bounds.width, height: bounds.height }])
	}
	// The border is decoration only - every click has to reach whatever is below it
	if (dbg.clickThrough) {
		window.setIgnoreMouseEvents(true)
	}
	// 'screen-saver' is the level that also floats above full-screen applications
	window.setAlwaysOnTop(true, 'screen-saver')
	window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
	// Opaque strips have no content: the background color is the border. A transparent strip
	// paints the border with its page.
	window.loadURL('data:text/html;charset=utf-8,' + (transparentStrip
		? encodeURIComponent('<style>html,body{margin:0;background:transparent;overflow:hidden}'
			+ `div{position:fixed;left:0;top:0;width:${bounds.width}px;height:${bounds.height}px;background:${BORDER_COLOR}}</style><div></div>`)
		: ''))
	// showInactive to never steal the focus from whatever the user is presenting
	window.once('ready-to-show', () => {
		window.showInactive()
		if (dbg.exclude) {
			excludeFromCaptureOnWindows(window, dbg.clickThrough, dbg.blackout ? WDA_MONITOR : WDA_EXCLUDEFROMCAPTURE)
		}
		settleStripOnWindows(window, bounds, transparentStrip)
	})

	return window
}

/**
 * Resolve the displays a shared source covers.
 *
 * `entire-desktop:0:0` captures every screen at once. A `screen:<id>:<index>` source captures
 * a single monitor, but its id maps to an Electron Display only through `display_id`, which is
 * empty on some platforms - there every display is outlined, which is still correct, only less
 * precise.
 *
 * @param sourceId - The screensharing sourceId being captured
 */
async function resolveIndicatedDisplays(sourceId: string): Promise<Display[]> {
	const displays = screen.getAllDisplays()

	if (sourceId === ENTIRE_DESKTOP_SOURCE_ID) {
		return displays
	}

	try {
		const sources = await desktopCapturer.getSources({
			types: ['screen'],
			thumbnailSize: { width: 0, height: 0 },
		})
		const displayId = sources.find((source) => source.id === sourceId)?.display_id
		const display = displayId && displays.find((display) => String(display.id) === displayId)
		if (display) {
			return [display]
		}
	} catch (error) {
		console.error('[main] Failed to resolve the shared display:', error)
	}

	return displays
}

/**
 * Destroy all the indicator windows, leaving the shared source as is.
 */
function destroyIndicatorWindows() {
	for (const window of indicatorWindows) {
		// closable: false - the window can only be destroyed
		window.destroy()
	}
	indicatorWindows = []
}

/**
 * Does leaving a window out of the capture hide it from the presenter as well? Seen on Windows 11 23H2 (build
 * 22631, §19.209): a WDA_EXCLUDEFROMCAPTURE window is not on the screen while a screen is shared, whatever the
 * window style. Assumed for every Windows 11 before 24H2 (they capture screens with DXGI); diagnostics override.
 */
export function captureExclusionHidesWindow(): boolean {
	return readIndicatorDebug().exclusionHides ?? (windowsBuild >= 22000 && windowsBuild < 26100)
}

/**
 * Does the system outline a shared screen itself? Only Windows 11 24H2+ (build 26100): from there on Chromium
 * captures screens with Windows.Graphics.Capture (IsWgcEnabledForScreenCapture in desktop_capture_device.cc),
 * whose border is enabled in main.js. Older Windows capture screens with DXGI, which draws no border.
 * Shared windows are always captured with Windows.Graphics.Capture on Windows: the system border covers them
 * there (on Windows 10 it cannot even be turned off), so the custom strips are only for screens.
 */
function systemBorderOnScreens(): boolean {
	return windowsBuild >= 26100
}

/**
 * Re-create the indicator windows for the currently shared source.
 */
async function renderIndicator() {
	const sourceId = indicatedSourceId

	const displays = sourceId ? await resolveIndicatedDisplays(sourceId) : []

	// The share may have been stopped or replaced while the displays were being resolved
	if (indicatedSourceId !== sourceId) {
		return
	}

	destroyIndicatorWindows()
	indicatorDebug = readIndicatorDebug() // the diagnostic switches are re-read on every share
	if (!(indicatorDebug.ownBorder ?? !systemBorderOnScreens())) {
		rcLog('indicator-system-border', { os: release(), sourceId, debug: indicatorDebug })
		return
	}
	indicatorWindows = displays.flatMap(getBorderBounds).map(createIndicatorWindow)
}

/**
 * Rebuild the indicator when monitors are plugged, unplugged, moved or resized, so that the
 * border does not stay behind on stale bounds.
 *
 * Registered lazily: the screen module must not be touched before the app is ready.
 */
function registerDisplayListeners() {
	if (displayListenersRegistered) {
		return
	}
	displayListenersRegistered = true

	const onDisplaysChanged = () => {
		if (indicatedSourceId) {
			renderIndicator()
		}
	}

	screen.on('display-added', onDisplaysChanged)
	screen.on('display-removed', onDisplaysChanged)
	screen.on('display-metrics-changed', onDisplaysChanged)
}

/**
 * Show or hide the screensharing indicator: a border along the edges of every shared screen.
 *
 * While the Talk window is minimized or covered, nothing else on the screen tells the user that
 * a screen is still being shared. Chromium draws such a border itself when a single window is
 * captured, but not when a screen is.
 *
 * @param sourceId - The screensharing sourceId being captured, or null when sharing stopped
 * @param owner - The Talk window that shares the screen
 */
export function setScreenshareIndicator(sourceId: string | null, owner: WebContents | null = null) {
	if (sourceId === indicatedSourceId) {
		return
	}

	indicatedSourceId = sourceId

	if (!sourceId) {
		indicatorOwner = null
		destroyIndicatorWindows()
		return
	}

	registerDisplayListeners()

	// A closed Talk window never reports the end of the share
	if (owner && owner !== indicatorOwner) {
		indicatorOwner = owner
		owner.once('destroyed', () => {
			if (indicatorOwner === owner) {
				setScreenshareIndicator(null)
			}
		})
	}

	renderIndicator()
}
