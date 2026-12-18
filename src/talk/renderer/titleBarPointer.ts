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

/** The garland of the seasonal decorations, a direct child of the title bar (talk_decor, themes/newyear) */
const FOLLOWS_MOUSE = ':scope > .tdc-icl'

/**
 * Have the main process read the cursor only while the title bar has something that follows the mouse:
 * not without a theme, with the theme turned off, or with animations turned off in the system
 */
function watchWanted() {
	let wanted = false

	const watch = (titleBar: Element) => {
		const update = () => {
			const value = !!titleBar.querySelector(FOLLOWS_MOUSE)
			if (value !== wanted) {
				wanted = value
				window.TALK_DESKTOP.setTitleBarPointerWanted(value)
			}
		}
		new MutationObserver(update).observe(titleBar, { childList: true })
		update()
	}

	// After a reload of the page the main process still has the old answer
	window.TALK_DESKTOP.setTitleBarPointerWanted(false)

	const titleBar = document.querySelector('.title-bar')
	if (titleBar) {
		watch(titleBar)
		return
	}
	// The app is not mounted yet; its title bar then stays for as long as the page
	const mounting = new MutationObserver(() => {
		const titleBar = document.querySelector('.title-bar')
		if (titleBar) {
			mounting.disconnect()
			watch(titleBar)
		}
	})
	mounting.observe(document.body, { childList: true, subtree: true })
}

/**
 * Turn the mouse over the draggable part of the title bar, reported by the main process on Windows and Linux,
 * into pointer events of the page, so that whatever listens on the title bar (the seasonal decorations) gets them.
 * The events are only dispatched, the browser does nothing by default for synthetic pointer events.
 */
export function setupTitleBarPointer() {
	let inside = false

	watchWanted()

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
