/**
 * SPDX-FileCopyrightText: 2023 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

const { app, Tray, Menu, nativeImage } = require('electron')
const path = require('node:path')
const { getTrayIcon } = require('../shared/icons.utils.js')

let isAppQuitting = false

/** @type {import('electron').Tray | null} */
let tray = null
/** @type {import('electron').NativeImage | null} */
let trayIcon = null
/** @type {import('electron').NativeImage | null} */
let trayIconUnread = null
let hasUnread = false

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
	trayIconUnread = null
	tray = new Tray(hasUnread ? getTrayIconUnread() : trayIcon)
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
 * Show or hide the unread dot on the tray icon
 *
 * @param {number} count - Number of conversations with unread messages
 */
function setTrayUnreadCount(count) {
	hasUnread = count > 0
	tray?.setImage(hasUnread ? getTrayIconUnread() : trayIcon)
}

/**
 * Get the tray icon with the unread dot, drawn once per tray
 *
 * @return {import('electron').NativeImage}
 */
function getTrayIconUnread() {
	trayIconUnread ??= drawUnreadDot(trayIcon)
	return trayIconUnread
}

/**
 * Draw a dot in the top right corner of the image, separated from the icon by a transparent gap.
 * A template image (monochrome icon on macOS) gets a dot of its own color, others a red one.
 *
 * @param {import('electron').NativeImage} image - The icon
 * @return {import('electron').NativeImage} A copy of the icon with the dot
 */
function drawUnreadDot(image) {
	const isTemplate = process.platform === 'darwin' && image.isTemplateImage()
	// Premultiplied BGRA, the byte order of a NativeImage bitmap
	const color = isTemplate ? [0, 0, 0, 255] : [37, 39, 219, 255]
	const result = nativeImage.createEmpty()

	const imageSize = image.getSize()

	for (const scaleFactor of image.getScaleFactors()) {
		const width = Math.round(imageSize.width * scaleFactor)
		const height = Math.round(imageSize.height * scaleFactor)
		const bitmap = Buffer.from(image.toBitmap({ scaleFactor }))
		const size = Math.min(width, height)
		const radius = size * 0.2
		const gap = size * 0.08
		const centerX = width - radius
		const centerY = radius

		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) {
				const distance = Math.hypot(x + 0.5 - centerX, y + 0.5 - centerY)
				const hole = Math.min(Math.max(radius + gap + 0.5 - distance, 0), 1)
				if (hole === 0) {
					continue
				}
				const dot = Math.min(Math.max(radius + 0.5 - distance, 0), 1)
				const offset = (y * width + x) * 4
				for (let channel = 0; channel < 4; channel++) {
					bitmap[offset + channel] = Math.round(bitmap[offset + channel] * (1 - hole) + color[channel] * dot)
				}
			}
		}

		result.addRepresentation({ scaleFactor, width, height, buffer: bitmap })
	}

	if (isTemplate) {
		result.setTemplateImage(true)
	}

	return result
}

module.exports = {
	setupTray,
	setTrayUnreadCount,
}
