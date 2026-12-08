/**
 * SPDX-FileCopyrightText: 2023 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const { app, Tray, Menu, nativeImage, screen } = require('electron')
const path = require('node:path')
const { getTrayIcon } = require('../shared/icons.utils.js')
const { isLinux } = require('./system.utils.ts')
const { createUnreadOverlay, drawUnreadCount, drawUnreadDot, formatUnreadCount } = require('./unreadBadge.ts')

let isAppQuitting = false

/** @type {import('electron').Tray | null} */
let tray = null
/** @type {import('electron').NativeImage | null} */
let trayIcon = null
let unreadCount = 0

/**
 * Allow quitting the app if requested. It minimizes to a tray otherwise.
 */
app.on('before-quit', () => {
	isAppQuitting = true
})

/**
 * Setup tray with an icon that provides a context menu.
 *
 * @param {import('electron').BrowserWindow} browserWindow Browser window, associated with the tray
 * @return {import('electron').Tray} Tray instance
 */
function setupTray(browserWindow) {
	trayIcon = nativeImage.createFromPath(path.resolve(__dirname, getTrayIcon()))
	tray = new Tray(getTrayIconWithBadge())
	tray.setToolTip(app.name)
	tray.setContextMenu(Menu.buildFromTemplate([
		{
			label: 'Open',
			click: () => browserWindow.show(),
		},
		{
			role: 'quit',
		},
	]))
	tray.on('click', () => browserWindow.show())

	browserWindow.on('close', (event) => {
		if (!isAppQuitting) {
			event.preventDefault()
			browserWindow.hide()
		}
	})

	const windowTray = tray
	browserWindow.on('closed', () => {
		windowTray.destroy()
		if (tray === windowTray) {
			tray = null
		}
	})

	return tray
}

/**
 * Show the unread badge on the tray icon
 *
 * @param {number} count - Number of conversations with unread messages
 */
function setTrayUnreadCount(count) {
	if (count === unreadCount) {
		return
	}
	unreadCount = count
	tray?.setImage(getTrayIconWithBadge())
}

/**
 * Get the tray icon with the unread badge:
 * a counter on Linux, where the launcher often has no badge of its own,
 * a dot elsewhere, where the Dock or the taskbar button shows the counter
 *
 * @return {import('electron').NativeImage}
 */
function getTrayIconWithBadge() {
	if (unreadCount <= 0) {
		return trayIcon
	}
	if (isLinux) {
		return drawUnreadCount(trayIcon, unreadCount)
	}
	return drawUnreadDot(trayIcon)
}

/**
 * Show the unread counter over the window's taskbar button on Windows
 *
 * @param {import('electron').BrowserWindow | null} browserWindow - The window
 * @param {number} count - Number of conversations with unread messages
 */
function setTaskbarUnreadCount(browserWindow, count) {
	if (!browserWindow || browserWindow.isDestroyed()) {
		return
	}
	if (count <= 0) {
		browserWindow.setOverlayIcon(null, '')
		return
	}
	// The overlay is a small icon: 16 px at 100% scaling
	const { scaleFactor } = screen.getDisplayMatching(browserWindow.getBounds())
	browserWindow.setOverlayIcon(createUnreadOverlay(count, Math.round(16 * scaleFactor)), formatUnreadCount(count))
}

module.exports = {
	setupTray,
	setTrayUnreadCount,
	setTaskbarUnreadCount,
}
