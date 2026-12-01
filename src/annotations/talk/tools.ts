/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AnTool } from '../protocol.ts'

/** A tool of the toolbar: cursor passes the mouse to Talk, move drags strokes, eraser removes them */
export type ToolbarTool = AnTool | 'cursor' | 'move' | 'eraser'

export const COLORS = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#000000', '#ffffff']

/** The laser is always red: it points, it does not mark */
export const LASER_COLOR = '#ff1a1a'

/** Each tool keeps a colour and a thickness of its own; these are the first ones */
export const DEFAULT_COLORS: Partial<Record<AnTool, string>> = {
	pen: '#e53935',
	marker: '#fdd835',
	arrow: '#e53935',
	line: '#e53935',
	dashed: '#e53935',
	rect: '#e53935',
	triangle: '#e53935',
	ellipse: '#e53935',
	text: '#e53935',
}

/**
 * @param tool - A tool
 * @return Whether its colour can be picked
 */
export const hasColor = (tool: ToolbarTool): tool is Exclude<AnTool, 'laser'> => tool in DEFAULT_COLORS

/** Width of a line, in thousandths of the frame height, for thin, medium and thick */
export const LINE_WIDTHS = [3, 6, 12]
/** The highlighter is wider than the pen */
export const MARKER_WIDTHS = [12, 22, 36]
/** Font size, in thousandths of the frame height */
export const TEXT_SIZES = [25, 38, 56]
