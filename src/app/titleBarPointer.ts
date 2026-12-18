/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserWindow } from 'electron'

import { screen } from 'electron'
import { TITLE_BAR_HEIGHT } from '../constants.js'

/** How often the cursor is read over the title bar */
const POLL_NEAR_MS = 33

/** How often it is read elsewhere: each wake-up of the process costs more than the reading itself */
const POLL_FAR_MS = 100

export type TitleBarPointer = { x: number, y: number } | null

/**
 * Report the mouse over the draggable part of the title bar to the page.
 * On Windows and Linux a draggable region (-webkit-app-region: drag) is the window frame for Chromium,
 * so the page gets no pointer events there. On macOS it does, nothing to do.
 * The cursor is read instead while the window is focused and the page has something in the title bar that
 * follows the mouse (see talk/renderer/titleBarPointer.ts). WM_NCMOUSEMOVE is no way out on Windows: it goes to
 * Chromium's child window (Chrome_RenderWidgetHostHWND), which calls its parent directly, past the window
 * procedure, so BrowserWindow.hookWindowMessage never sees it (build-44).
 *
 * @param window - The window with a custom title bar
 */
export function applyTitleBarPointer(window: BrowserWindow) {
	if (process.platform === 'win32' || process.platform === 'linux') {
		pollCursor(window)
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
 * Read the cursor while the window is focused and the page wants it, and send it when it moves over the title bar
 *
 * @param window - The window
 */
function pollCursor(window: BrowserWindow) {
	let timer: ReturnType<typeof setTimeout> | undefined
	let last = ''
	let inside = false
	let wanted = false

	const leave = () => {
		if (inside && !window.isDestroyed()) {
			window.webContents.send('app:titleBarPointer', null)
		}
		inside = false
		last = ''
	}

	const read = () => {
		const pointer = toPage(window, screen.getCursorScreenPoint())
		const { width } = window.getContentBounds()
		const zoom = window.webContents.getZoomFactor()
		if (pointer.x < 0 || pointer.x >= width / zoom || pointer.y < 0 || pointer.y >= TITLE_BAR_HEIGHT) {
			leave()
			return
		}
		inside = true
		const key = `${Math.round(pointer.x)}:${Math.round(pointer.y)}`
		// A still cursor is not a move
		if (key !== last) {
			last = key
			window.webContents.send('app:titleBarPointer', pointer)
		}
	}

	const tick = () => {
		timer = undefined
		if (window.isDestroyed()) {
			return
		}
		if (!window.isMinimized()) {
			read()
		}
		timer = setTimeout(tick, inside ? POLL_NEAR_MS : POLL_FAR_MS)
	}

	const stop = () => {
		clearTimeout(timer)
		timer = undefined
		leave()
	}
	const update = () => {
		if (!window.isDestroyed() && wanted && window.isFocused()) {
			timer ??= setTimeout(tick, 0)
		} else {
			stop()
		}
	}

	window.webContents.ipc.on('app:titleBarPointer:wanted', (_event, value: boolean) => {
		wanted = value === true
		update()
	})
	window.on('focus', update)
	window.on('blur', stop)
	window.on('closed', stop)
}
