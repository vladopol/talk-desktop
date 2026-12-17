/*
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { TitleBarPointer } from '../../app/titleBarPointer.ts'

/**
 * Whether the element is in a draggable region: only there the page gets no pointer events of its own
 *
 * @param element - The element under the pointer
 */
function isDraggable(element: Element) {
	return getComputedStyle(element).getPropertyValue('-webkit-app-region') === 'drag'
}

/**
 * Turn the mouse over the draggable part of the title bar, reported by the main process on Windows and Linux,
 * into pointer events of the page, so that whatever listens on the title bar (the seasonal decorations) gets them.
 * The events are only dispatched, the browser does nothing by default for synthetic pointer events.
 */
export function setupTitleBarPointer() {
	let inside = false

	window.TALK_DESKTOP.onTitleBarPointer((pointer: TitleBarPointer) => {
		const titleBar = document.querySelector('.title-bar')
		if (!titleBar) {
			return
		}

		const target = pointer && document.elementFromPoint(pointer.x, pointer.y)
		// Only the draggable part: over the buttons the page gets real events, they must not come twice
		if (!pointer || !target || !titleBar.contains(target) || !isDraggable(target)) {
			if (inside) {
				inside = false
				titleBar.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'mouse', isPrimary: true }))
			}
			return
		}

		inside = true
		target.dispatchEvent(new PointerEvent('pointermove', {
			clientX: pointer.x,
			clientY: pointer.y,
			pointerType: 'mouse',
			isPrimary: true,
			bubbles: true,
			composed: true,
		}))
	})
}
