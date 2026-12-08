/**
 * SPDX-FileCopyrightText: 2023 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const { app, Tray, Menu, nativeImage, nativeTheme, screen } = require('electron')
const path = require('node:path')
const { getTrayIcon } = require('../shared/icons.utils.js')
const { createUnreadOverlay, drawUnreadCount, formatUnreadCount } = require('./unreadBadge.ts')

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
 * Get the tray icon with the unread counter
 *
 * @return {import('electron').NativeImage}
 */
function getTrayIconWithBadge() {
	return unreadCount > 0 ? drawUnreadCount(trayIcon, unreadCount) : trayIcon
}

// The counter on the macOS menu bar icon is drawn in the colour of the current appearance
nativeTheme.on('updated', () => {
	if (unreadCount > 0) {
		tray?.setImage(getTrayIconWithBadge())
	}
})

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
