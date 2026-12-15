/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The window over the presenter's screen on Linux. See ANNOTATIONS.md, "The presenter's screen".
 *
 * A Wayland client cannot put a window at a place of the screen nor keep it on top. So in a
 * Wayland session the app runs as an X11 client of XWayland, as Kontur.Talk does: X11 windows
 * can be placed and kept on top there. The screen is captured through the portal and PipeWire
 * all the same, Chromium picks that by the session, not by its own platform.
 */

import type * as Koffi from 'koffi'
import type { OsRect } from '../remote-control/injector.types.ts'

import { app, desktopCapturer, screen } from 'electron'
import { getSourceRectGetter } from '../remote-control/session.main.ts'

/** Set to keep the app a Wayland client: no window over the screen then */
const NATIVE_WAYLAND_ENV = 'TALK_DESKTOP_NATIVE_WAYLAND'

export const isLinux = process.platform === 'linux'

/**
 * Whether the session is Wayland, whatever the app runs as
 */
export function isWaylandSession() {
	return process.env.XDG_SESSION_TYPE === 'wayland' || !!process.env.WAYLAND_DISPLAY
}

/**
 * In a Wayland session, run as an X11 client of XWayland. To be called before the app is ready.
 */
export function preferXWayland() {
	if (!isLinux || !isWaylandSession() || !process.env.DISPLAY || process.env[NATIVE_WAYLAND_ENV]) {
		return
	}
	if (app.commandLine.hasSwitch('ozone-platform')) {
		return
	}
	app.commandLine.appendSwitch('ozone-platform', 'x11')
	// The screen is still captured through the portal
	if (!app.commandLine.hasSwitch('enable-features')) {
		app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer')
	}
}

/**
 * Whether the app is an X11 client now
 */
function runsOnX11() {
	return isLinux && !!process.env.DISPLAY && (!isWaylandSession() || app.commandLine.getSwitchValue('ozone-platform') === 'x11')
}

let compositor: boolean | null = null

/**
 * Whether a transparent window stays transparent: a compositing manager runs. Without one, a
 * screen-sized transparent window turns black. Under XWayland the Wayland compositor composes.
 */
function hasCompositor() {
	if (compositor !== null) {
		return compositor
	}
	compositor = false
	if (isWaylandSession()) {
		compositor = true
		return compositor
	}
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports -- koffi is a native module kept external from the bundle
		const koffi = require('koffi') as typeof Koffi
		const x11 = koffi.load('libX11.so.6')
		const XOpenDisplay = x11.func('void *XOpenDisplay(const char *name)')
		const XCloseDisplay = x11.func('int XCloseDisplay(void *display)')
		const XDefaultScreen = x11.func('int XDefaultScreen(void *display)')
		const XInternAtom = x11.func('unsigned long XInternAtom(void *display, const char *name, bool onlyIfExists)')
		const XGetSelectionOwner = x11.func('unsigned long XGetSelectionOwner(void *display, unsigned long selection)')
		const display = XOpenDisplay(null)
		if (display) {
			const atom = XInternAtom(display, `_NET_WM_CM_S${XDefaultScreen(display)}`, false)
			compositor = Number(XGetSelectionOwner(display, atom)) !== 0
			XCloseDisplay(display)
		}
	} catch (error) {
		console.error('[annotations] Cannot tell whether a compositor runs:', error)
	}
	return compositor
}

/**
 * Whether there can be a window over the shared screen on Linux now
 */
export function canOverlayOnLinux() {
	return runsOnX11() && hasCompositor()
}

/**
 * @param rect - In X11's physical pixels
 * @return In Electron's DIP
 */
export function physicalToDip(rect: OsRect): OsRect {
	const center = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
	const display = screen.getAllDisplays().find((candidate) => {
		const { x, y, width, height } = candidate.bounds
		const scale = candidate.scaleFactor
		return center.x >= x * scale && center.x < (x + width) * scale && center.y >= y * scale && center.y < (y + height) * scale
	}) ?? screen.getPrimaryDisplay()
	const scale = display.scaleFactor
	return { x: rect.x / scale, y: rect.y / scale, width: rect.width / scale, height: rect.height / scale }
}

/**
 * Where a shared source is on the screen, in DIP
 *
 * @param sourceId - The sourceId being shared
 * @param size - The size of the captured frames, to find the screen the portal gave
 * @param size.width - Pixels
 * @param size.height - Pixels
 * @return Get the rectangle, or null when it cannot be found: a window shared through the
 *   portal, a screen among several of the same size
 */
export async function getLinuxSourceRectGetter(sourceId: string, size: { width: number, height: number } | null): Promise<(() => OsRect | null) | null> {
	const kind = sourceId.split(':')[0]
	if (kind === 'window') {
		// The portal tells nothing about where a window is; X11 does
		if (isWaylandSession()) {
			return null
		}
		const getter = await getSourceRectGetter(sourceId).catch(() => null)
		if (!getter) {
			return null
		}
		return () => {
			const rect = getter()
			return rect && physicalToDip(rect)
		}
	}
	if (kind !== 'screen') {
		return null
	}
	const displays = screen.getAllDisplays()
	const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } }).catch(() => [])
	const displayId = sources.find((source) => source.id === sourceId)?.display_id
	let display = displayId ? displays.find((candidate) => String(candidate.id) === displayId) : undefined
	if (!display && displays.length === 1) {
		display = displays[0]
	}
	if (!display && size) {
		// The one screen whose size the frames have
		const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(a, b) * 0.02
		const matching = displays.filter((candidate) => {
			const scale = candidate.scaleFactor
			return near(candidate.bounds.width * scale, size.width) && near(candidate.bounds.height * scale, size.height)
		})
		display = matching.length === 1 ? matching[0] : undefined
	}
	if (!display) {
		return null
	}
	const id = display.id
	return () => {
		const bounds = screen.getAllDisplays().find((candidate) => candidate.id === id)?.bounds
		return bounds ? { ...bounds } : null
	}
}
