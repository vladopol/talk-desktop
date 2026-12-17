/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserWindow } from 'electron'

import { screen } from 'electron'
import { TITLE_BAR_HEIGHT } from '../constants.js'

const WM_NCMOUSEMOVE = 0x00A0
const WM_NCMOUSELEAVE = 0x02A2

/** At most one message per frame: a mouse at 1000 Hz would otherwise flood the IPC */
const INTERVAL_MS = 16

/** Linux: how often the cursor is read while the window is focused */
const POLL_MS = 33

export type TitleBarPointer = { x: number, y: number } | null

/**
 * Report the mouse over the draggable part of the title bar to the page.
 * On Windows and Linux a draggable region (-webkit-app-region: drag) is the window frame for Chromium,
 * so the page gets no pointer events there. On macOS it does, nothing to do.
 * - Windows: the window gets WM_NCMOUSEMOVE instead
 * - Linux (checked on X11): no such message, the cursor is read while the window is focused
 *
 * @param window - The window with a custom title bar
 */
export function applyTitleBarPointer(window: BrowserWindow) {
	if (process.platform === 'win32') {
		hookWindows(window)
	} else if (process.platform === 'linux') {
		pollLinux(window)
	}
}

/**
 * Point on the screen in DIP to CSS pixels of the page
 *
 * @param window - The window
 * @param point - The point on the screen in DIP
 * @param point.x - X
 * @param point.y - Y
 */
function toPage(window: BrowserWindow, point: { x: number, y: number }): { x: number, y: number } {
	const content = window.getContentBounds()
	const zoom = window.webContents.getZoomFactor()
	return { x: (point.x - content.x) / zoom, y: (point.y - content.y) / zoom }
}

/**
 * Windows: forward WM_NCMOUSEMOVE, at most once per frame
 *
 * @param window - The window
 */
function hookWindows(window: BrowserWindow) {
	let pending: TitleBarPointer | undefined
	let timer: ReturnType<typeof setTimeout> | undefined

	const flush = () => {
		timer = undefined
		if (pending === undefined || window.isDestroyed()) {
			return
		}
		window.webContents.send('app:titleBarPointer', pending)
		pending = undefined
	}

	const post = (pointer: TitleBarPointer) => {
		pending = pointer
		if (pointer === null) {
			// Leaving is sent at once: a late leave after a new move would reset the swing
			clearTimeout(timer)
			flush()
			return
		}
		timer ??= setTimeout(flush, INTERVAL_MS)
	}

	window.hookWindowMessage(WM_NCMOUSEMOVE, (_wParam, lParam) => {
		// The point on the screen in physical pixels: signed x in the low word, signed y in the high word
		post(toPage(window, screen.screenToDipPoint({ x: lParam.readInt16LE(0), y: lParam.readInt16LE(2) })))
	})

	window.hookWindowMessage(WM_NCMOUSELEAVE, () => post(null))
}

/**
 * Linux: read the cursor while the window is focused and send it when it moves over the title bar
 *
 * @param window - The window
 */
function pollLinux(window: BrowserWindow) {
	let timer: ReturnType<typeof setInterval> | undefined
	let last = ''
	let inside = false

	const tick = () => {
		if (window.isDestroyed() || window.isMinimized()) {
			return
		}
		const pointer = toPage(window, screen.getCursorScreenPoint())
		const { width } = window.getContentBounds()
		const zoom = window.webContents.getZoomFactor()
		const over = pointer.x >= 0 && pointer.x < width / zoom && pointer.y >= 0 && pointer.y < TITLE_BAR_HEIGHT
		if (!over) {
			if (inside) {
				inside = false
				last = ''
				window.webContents.send('app:titleBarPointer', null)
			}
			return
		}
		const key = `${Math.round(pointer.x)}:${Math.round(pointer.y)}`
		if (key === last) {
			// A still cursor is not a move
			return
		}
		inside = true
		last = key
		window.webContents.send('app:titleBarPointer', pointer)
	}

	const start = () => {
		timer ??= setInterval(tick, POLL_MS)
	}
	const stop = () => {
		clearInterval(timer)
		timer = undefined
		if (inside && !window.isDestroyed()) {
			inside = false
			last = ''
			window.webContents.send('app:titleBarPointer', null)
		}
	}

	window.on('focus', start)
	window.on('blur', stop)
	window.on('closed', stop)
	if (window.isFocused()) {
		start()
	}
}
