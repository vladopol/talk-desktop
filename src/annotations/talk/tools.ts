/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AnTool } from '../protocol.ts'

/** A tool of the toolbar: cursor passes the mouse to Talk, move drags strokes, eraser removes them */
export type ToolbarTool = AnTool | 'cursor' | 'move' | 'eraser'

export const COLORS = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#000000', '#ffffff']

/** The laser is always red, as in Excalidraw: it points, it does not mark */
export const LASER_COLOR = '#ff0000'

/** Each tool keeps a colour and a thickness of its own; these are the first ones */
export const DEFAULT_COLORS: Partial<Record<AnTool, string>> = {
	pen: '#e53935',
	marker: '#fdd835',
	arrow: '#e53935',
	line: '#e53935',
	dashed: '#e53935',
	rect: '#e53935',
	triangle: '#e53935',
	diamond: '#e53935',
	ellipse: '#e53935',
	text: '#e53935',
}

/**
 * @param tool - A tool
 * @return Whether its colour can be picked
 */
export const hasColor = (tool: ToolbarTool): tool is Exclude<AnTool, 'laser'> => tool in DEFAULT_COLORS

/**
 * A letter for each tool, picked by the key's place (event.code), so they work in any keyboard
 * layout. Mostly as in Excalidraw (Nextcloud Whiteboard). Talk's own keys in a call, M, V, F, C
 * and Space, are left to Talk; R is taken from raising the hand while drawing, as in Excalidraw.
 */
export const TOOL_KEYS: Partial<Record<ToolbarTool, string>> = {
	move: 'S',
	pen: 'P',
	marker: 'H',
	arrow: 'A',
	line: 'L',
	rect: 'R',
	diamond: 'D',
	ellipse: 'O',
	text: 'T',
	eraser: 'E',
	laser: 'K',
}

/**
 * @param code - KeyboardEvent.code
 * @return The tool of that key, if any
 */
export function toolOfKey(code: string): ToolbarTool | undefined {
	const letter = /^Key([A-Z])$/.exec(code)?.[1]
	return letter ? (Object.keys(TOOL_KEYS) as ToolbarTool[]).find((tool) => TOOL_KEYS[tool] === letter) : undefined
}

/** Width of a line, in thousandths of the frame height, for thin, medium and thick */
export const LINE_WIDTHS = [3, 6, 12]
/** The laser is thin, as in Excalidraw: the medium one is its width in a window as high as the video */
export const LASER_WIDTHS = [3, 5, 8]
/** The highlighter is wider than the pen */
export const MARKER_WIDTHS = [12, 22, 36]
/** Font size, in thousandths of the frame height */
export const TEXT_SIZES = [25, 38, 56]
