/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { BrowserWindow } from 'electron'

/**
 * Native ids (CGWindowID on macOS, HWND on Windows) of Talk's own click-through windows over the
 * shared screen. The hit tests of the remote control look through them: a click there reaches
 * whatever is below.
 */
export const passThroughWindowIds = new Set<number>()

/**
 * @param window - A window of Talk
 * @return Its native id, from its media source id "window:<id>:0"
 */
export function getNativeWindowId(window: BrowserWindow): number | null {
	const id = Number(window.getMediaSourceId().split(':')[1])
	return Number.isSafeInteger(id) && id > 0 ? id : null
}
