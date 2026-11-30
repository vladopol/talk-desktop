/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { AnTool } from '../protocol.ts'

/** A tool of the toolbar: cursor passes the mouse to Talk, eraser removes strokes */
export type ToolbarTool = AnTool | 'cursor' | 'eraser'

export const COLORS = ['#e53935', '#fb8c00', '#fdd835', '#43a047', '#1e88e5', '#8e24aa', '#000000', '#ffffff']

/** Width of a line, in thousandths of the frame height, for thin, medium and thick */
export const LINE_WIDTHS = [3, 6, 12]
/** The highlighter is wider than the pen */
export const MARKER_WIDTHS = [12, 22, 36]
/** Font size, in thousandths of the frame height */
export const TEXT_SIZES = [25, 38, 56]
