/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { NativeImage } from 'electron'

import { nativeImage, nativeTheme } from 'electron'

type Point = [number, number]

/** Premultiplied BGRA, the byte order of a NativeImage bitmap */
type Color = [number, number, number, number]

const RED: Color = [37, 39, 219, 255]
const WHITE: Color = [255, 255, 255, 255]

const GLYPH_WIDTH = 6
const GLYPH_HEIGHT = 10
const GLYPH_SPACING = 1.6

/**
 * Glyphs as strokes in a 6×10 box, drawn with round caps.
 * A raster font would need a size per icon size, strokes scale to any.
 */
const GLYPHS: Record<string, Point[][]> = {
	0: [[[3, 0], [5, 1], [6, 3], [6, 7], [5, 9], [3, 10], [1, 9], [0, 7], [0, 3], [1, 1], [3, 0]]],
	1: [[[1.2, 2.2], [3.6, 0], [3.6, 10]]],
	2: [[[0.3, 2.5], [1.2, 0.7], [3, 0], [4.8, 0.7], [5.7, 2.5], [5.2, 4.3], [0, 10], [6, 10]]],
	3: [
		[[0.3, 1.2], [2, 0], [4, 0], [5.5, 1.2], [5.6, 3], [4.3, 4.5], [2.4, 4.8]],
		[[2.4, 4.8], [4.7, 5.2], [6, 7], [5.4, 9], [3.6, 10], [1.8, 10], [0.2, 8.8]],
	],
	4: [[[4.5, 10], [4.5, 0], [0, 7], [6, 7]]],
	5: [[[5.6, 0], [0.8, 0], [0.4, 4.5], [2, 3.8], [3.6, 3.8], [5.3, 4.6], [6, 6.8], [5.4, 9], [3.5, 10], [1.8, 10], [0.2, 8.8]]],
	6: [[[5.2, 0.8], [3.6, 0], [2, 0.3], [0.7, 1.8], [0, 4.5], [0, 7], [0.8, 9.2], [3, 10], [5.2, 9.2], [6, 7.2], [5.3, 5], [3, 4.2], [1.2, 4.8], [0, 6.5]]],
	7: [[[0, 0], [6, 0], [2.5, 10]]],
	8: [
		[[3, 0], [5, 0.8], [5.4, 2.4], [4.6, 4], [3, 4.6], [1.4, 4], [0.6, 2.4], [1, 0.8], [3, 0]],
		[[3, 4.6], [5.2, 5.4], [6, 7.4], [5.2, 9.3], [3, 10], [0.8, 9.3], [0, 7.4], [0.8, 5.4], [3, 4.6]],
	],
	'+': [[[3, 2.5], [3, 7.5]], [[0.5, 5], [5.5, 5]]],
}
// 9 is 6 turned upside down
GLYPHS[9] = GLYPHS[6]!.map((stroke) => stroke.map(([x, y]) => [GLYPH_WIDTH - x, GLYPH_HEIGHT - y]))

/**
 * Text of the unread counter: up to 99, then 99+
 *
 * @param count - Number of unread conversations
 */
export function formatUnreadCount(count: number) {
	return count > 99 ? '99+' : String(count)
}

/**
 * Draw a red counter in the bottom right corner of the image, separated from the icon by a transparent gap.
 * A template image (monochrome icon on macOS) is recoloured by the system as a whole, the red included,
 * so it is turned into a regular image in the menu bar colour of the current appearance.
 *
 * @param image - The icon
 * @param count - Number of unread conversations
 * @return A copy of the icon with the counter
 */
export function drawUnreadCount(image: NativeImage, count: number) {
	const text = formatUnreadCount(count)
	const tint: Color | null = process.platform === 'darwin' && image.isTemplateImage()
		? (nativeTheme.shouldUseDarkColors ? [255, 255, 255, 255] : [0, 0, 0, 180])
		: null

	return mapRepresentations(image, (bitmap, width, height) => {
		if (tint) {
			tintBitmap(bitmap, tint)
		}
		const size = Math.min(width, height)
		const badgeHeight = Math.round(size * 0.62)
		const badgeWidth = Math.min(width, Math.max(badgeHeight, Math.round(getTextWidth(text, badgeHeight * 0.6) + badgeHeight * 0.5)))
		drawBadge(bitmap, width, {
			x: width - badgeWidth,
			y: height - badgeHeight,
			width: badgeWidth,
			height: badgeHeight,
			gap: size * 0.06,
			color: RED,
			text,
		})
	})
}

/**
 * Create an overlay icon for the Windows taskbar button: a red counter filling the whole image
 *
 * @param count - Number of unread conversations
 * @param size - Size of the image in pixels
 */
export function createUnreadOverlay(count: number, size: number) {
	const bitmap = Buffer.alloc(size * size * 4)
	drawBadge(bitmap, size, {
		x: 0,
		y: 0,
		width: size,
		height: size,
		gap: 0,
		color: RED,
		text: formatUnreadCount(count),
	})
	return nativeImage.createFromBitmap(bitmap, { width: size, height: size })
}

/**
 * Apply a drawing to a copy of every representation (scale factor) of the image
 *
 * @param image - The image
 * @param draw - Drawing on the bitmap of one representation
 */
function mapRepresentations(image: NativeImage, draw: (bitmap: Buffer, width: number, height: number) => void) {
	const result = nativeImage.createEmpty()
	const imageSize = image.getSize()

	for (const scaleFactor of image.getScaleFactors()) {
		const width = Math.round(imageSize.width * scaleFactor)
		const height = Math.round(imageSize.height * scaleFactor)
		const bitmap = Buffer.from(image.toBitmap({ scaleFactor }))
		draw(bitmap, width, height)
		result.addRepresentation({ scaleFactor, width, height, buffer: bitmap })
	}

	return result
}

/**
 * Paint every pixel of a premultiplied BGRA bitmap in the colour, keeping its coverage
 *
 * @param bitmap - The bitmap
 * @param color - The colour
 */
function tintBitmap(bitmap: Buffer, color: Color) {
	for (let offset = 0; offset < bitmap.length; offset += 4) {
		const alpha = bitmap[offset + 3]! / 255
		for (let channel = 0; channel < 4; channel++) {
			bitmap[offset + channel] = Math.round(color[channel]! * alpha * color[3] / 255)
		}
	}
}

/**
 * Width of the text drawn with the glyph height given
 *
 * @param text - The text
 * @param glyphHeight - Height of a glyph in pixels
 */
function getTextWidth(text: string, glyphHeight: number) {
	const scale = glyphHeight / GLYPH_HEIGHT
	return (text.length * GLYPH_WIDTH + (text.length - 1) * GLYPH_SPACING) * scale
}

/**
 * Draw a pill-shaped badge with optional text on a premultiplied BGRA bitmap, anti-aliased.
 * The icon under the badge and in the gap around it is cleared.
 *
 * @param bitmap - The bitmap to draw on
 * @param bitmapWidth - Width of the bitmap in pixels
 * @param badge - The badge
 * @param badge.x - Left edge
 * @param badge.y - Top edge
 * @param badge.width - Width, not less than the height
 * @param badge.height - Height
 * @param badge.gap - Width of the transparent gap around the badge
 * @param badge.color - Color of the badge
 * @param badge.text - Text in white
 */
function drawBadge(bitmap: Buffer, bitmapWidth: number, badge: { x: number, y: number, width: number, height: number, gap: number, color: Color, text?: string }) {
	const bitmapHeight = bitmap.length / 4 / bitmapWidth
	const radius = badge.height / 2
	const centerY = badge.y + radius
	const startX = badge.x + radius
	const endX = badge.x + badge.width - radius

	const { strokes, scale } = badge.text ? layoutText(badge.text, badge) : { strokes: [], scale: 0 }
	// Strokes 1.6 units wide, as a regular weight at this size
	const strokeRadius = 0.8 * scale

	for (let y = 0; y < bitmapHeight; y++) {
		for (let x = 0; x < bitmapWidth; x++) {
			const px = x + 0.5
			const py = y + 0.5
			const distance = Math.hypot(px - Math.min(Math.max(px, startX), endX), py - centerY) - radius
			const hole = clamp(badge.gap + 0.5 - distance)
			if (hole === 0) {
				continue
			}
			const fill = clamp(0.5 - distance)
			const text = strokes.length ? clamp(strokeRadius + 0.5 - distanceToStrokes(px, py, strokes)) : 0
			const offset = (y * bitmapWidth + x) * 4
			for (let channel = 0; channel < 4; channel++) {
				const color = badge.color[channel]! * (1 - text) + WHITE[channel]! * text
				bitmap[offset + channel] = Math.round(bitmap[offset + channel]! * (1 - hole) + color * fill)
			}
		}
	}
}

/**
 * Glyph strokes of the text, centered in the box and scaled to fit it
 *
 * @param text - The text
 * @param box - The box
 * @param box.x - Left edge
 * @param box.y - Top edge
 * @param box.width - Width
 * @param box.height - Height
 */
function layoutText(text: string, box: { x: number, y: number, width: number, height: number }) {
	// Smaller glyphs when the text does not fit the box with some padding
	const glyphHeight = Math.min(box.height * 0.6, box.height * 0.6 * (box.width - box.height * 0.3) / getTextWidth(text, box.height * 0.6))
	const scale = glyphHeight / GLYPH_HEIGHT
	let left = box.x + (box.width - getTextWidth(text, glyphHeight)) / 2
	const top = box.y + (box.height - glyphHeight) / 2

	const strokes: Point[][] = []
	for (const char of text) {
		for (const stroke of GLYPHS[char]!) {
			strokes.push(stroke.map(([x, y]) => [left + x * scale, top + y * scale]))
		}
		left += (GLYPH_WIDTH + GLYPH_SPACING) * scale
	}
	return { strokes, scale }
}

/**
 * Distance from the point to the nearest of the strokes
 *
 * @param px - X of the point
 * @param py - Y of the point
 * @param strokes - Polylines
 */
function distanceToStrokes(px: number, py: number, strokes: Point[][]) {
	let min = Infinity
	for (const stroke of strokes) {
		for (let i = 1; i < stroke.length; i++) {
			const [ax, ay] = stroke[i - 1]!
			const [bx, by] = stroke[i]!
			const dx = bx - ax
			const dy = by - ay
			const t = clamp(((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))
			min = Math.min(min, Math.hypot(px - ax - t * dx, py - ay - t * dy))
		}
	}
	return min
}

/**
 * Clamp the value to [0, 1]
 *
 * @param value - The value
 */
function clamp(value: number) {
	return Math.min(Math.max(value, 0), 1)
}
