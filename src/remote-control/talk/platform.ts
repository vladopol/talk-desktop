/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * What the Talk side of the remote control needs from the platform it runs on.
 *
 * In Talk Desktop it is the preload API (window.TALK_DESKTOP.remoteControl): the main process
 * captures keys before the page sees them and injects input on the presenter's side.
 *
 * In a browser (the web build of Talk on the server) there is no main process. A browser can
 * only control, never give control, and it captures keys with ordinary key events: whatever
 * the page receives goes to the presenter (letters, Ctrl+C/V/Z/S, F5, arrows …). The shortcuts
 * of the browser and of the OS (Ctrl+W/T/N, Cmd+Q, Alt+Tab, Win) never reach a page, so they
 * stay local; the same in every browser, without the Keyboard Lock API.
 */

import type { RcOs } from '../protocol.ts'

import { KEYMAP } from '../keymap.ts'

type CaptureOptions = { presenterOs: RcOs, mapModifiers: boolean, clipboard: boolean }

export type RcPlatform = {
	capability: () => Promise<unknown>
	revoke: (why: string) => void
	capture: (options: CaptureOptions | null) => void
	writeClipboard: (text: string) => void
	on: (name: string, callback: (...args: never[]) => void) => () => void
}

/** Whether this runs in a browser rather than in Talk Desktop */
export const isBrowser = typeof window !== 'undefined' && !window.TALK_DESKTOP

/**
 * The OS of this browser, from the user agent
 */
function detectOs(): RcOs {
	const platform = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform
		|| navigator.platform
		|| navigator.userAgent
	if (/mac|iphone|ipad|ipod/i.test(platform)) {
		return 'mac'
	}
	if (/win/i.test(platform)) {
		return 'win'
	}
	return 'linux'
}

const MODIFIER_CODE = /^(Control|Alt|Shift|Meta)(Left|Right)$/
/** How long to wait for the paste event after a paste shortcut, ms */
const PASTE_TIMEOUT = 300

/**
 * Key capture and the clipboard of the controller in a browser
 */
function createBrowserPlatform(): RcPlatform {
	const ownOs = detectOs()
	const listeners = new Map<string, Set<(...args: never[]) => void>>()
	const emit = (name: string, ...args: unknown[]) => {
		for (const callback of listeners.get(name) ?? []) {
			(callback as (...args: unknown[]) => void)(...args)
		}
	}

	let options: CaptureOptions | null = null
	/** Modifiers held by the controller: mapped code → physical code */
	const held = new Map<string, string>()

	const mapModifier = (code: string) => {
		if (!options?.mapModifiers || (ownOs === 'mac') === (options.presenterOs === 'mac')) {
			return code
		}
		if (ownOs === 'mac') {
			return code.replace(/^Meta/, 'Control')
		}
		if (code.startsWith('Control')) {
			return code.replace(/^Control/, 'Meta')
		}
		return code.replace(/^Meta/, 'Control')
	}

	const isPasteShortcut = (code: string) => {
		const command = options!.presenterOs === 'mac' ? 'Meta' : 'Control'
		const commandHeld = held.has(command + 'Left') || held.has(command + 'Right')
		const shiftHeld = held.has('ShiftLeft') || held.has('ShiftRight')
		return (commandHeld && code === 'KeyV') || (shiftHeld && code === 'Insert')
	}

	/**
	 * Release the modifiers the browser no longer holds: a keyUp is lost when the focus moves
	 * away while a key is down, or when the OS swallows it (switching the keyboard layout)
	 *
	 * @param event - The key event being handled
	 */
	const releaseStale = (event: KeyboardEvent) => {
		for (const [code, physical] of held) {
			if (physical !== event.code && !event.getModifierState(physical.replace(/(Left|Right)$/, ''))) {
				held.delete(code)
				emit('capturedKey', code, false)
			}
		}
	}

	const releaseAll = () => {
		for (const code of held.keys()) {
			emit('capturedKey', code, false)
		}
		held.clear()
	}

	const onKey = (event: KeyboardEvent) => {
		if (!options || event.isComposing) {
			return
		}
		const down = event.type === 'keydown'
		releaseStale(event)
		const code = mapModifier(event.code)
		const known = Object.hasOwn(KEYMAP, code)

		if (down && known && options.clipboard && !event.repeat && isPasteShortcut(code)) {
			// The paste event brings the clipboard text, the key goes after it. The browser
			// fires it only if the key event is not cancelled; where it never comes (no
			// clipboard text, or a browser that fires it only in editable fields), the key
			// goes alone and the presenter pastes what they have
			event.stopPropagation()
			const pending = { done: false, timer: 0, onPaste: null as ((pasteEvent: ClipboardEvent) => void) | null }
			const finish = (text: string) => {
				if (pending.done) {
					return
				}
				pending.done = true
				window.removeEventListener('paste', pending.onPaste!, true)
				window.clearTimeout(pending.timer)
				if (text) {
					emit('capturedPaste', text)
				}
				emit('capturedKey', code, true)
			}
			pending.onPaste = (pasteEvent: ClipboardEvent) => {
				pasteEvent.preventDefault()
				pasteEvent.stopPropagation()
				finish(pasteEvent.clipboardData?.getData('text/plain') ?? '')
			}
			pending.timer = window.setTimeout(() => finish(''), PASTE_TIMEOUT)
			window.addEventListener('paste', pending.onPaste!, true)
			return
		}

		// Nothing of it for the page: Talk's call hotkeys (M, V, Space, R), Tab moving the
		// focus, F5 reloading, the arrows scrolling
		event.preventDefault()
		event.stopPropagation()
		if (down && event.repeat) {
			// The presenter's OS generates the auto-repeat itself
			return
		}
		if (!known) {
			return
		}
		if (MODIFIER_CODE.test(code)) {
			if (down) {
				held.set(code, event.code)
			} else {
				held.delete(code)
			}
		}
		emit('capturedKey', code, down)
	}

	const onBlur = () => releaseAll()

	return {
		async capability() {
			return { os: ownOs }
		},

		// Only a presenter has something to revoke, and a browser is never one
		revoke() {},

		capture(next) {
			if (!next) {
				if (options) {
					window.removeEventListener('keydown', onKey, true)
					window.removeEventListener('keyup', onKey, true)
					window.removeEventListener('blur', onBlur)
					releaseAll()
				}
				options = null
				return
			}
			if (!options) {
				window.addEventListener('keydown', onKey, true)
				window.addEventListener('keyup', onKey, true)
				window.addEventListener('blur', onBlur)
			}
			options = next
		},

		writeClipboard(text) {
			// Allowed while the page has the focus, which it has while the controller types
			navigator.clipboard?.writeText(text).catch((error) => {
				console.warn('[remote-control] could not write the clipboard', error)
			})
		},

		on(name, callback) {
			if (!listeners.has(name)) {
				listeners.set(name, new Set())
			}
			listeners.get(name)!.add(callback)
			return () => listeners.get(name)?.delete(callback)
		},
	}
}

let browserPlatform: RcPlatform | null = null

/**
 * The platform of the remote control: Talk Desktop's preload API, or the browser
 */
export function getRcPlatform(): RcPlatform {
	if (!isBrowser) {
		return window.TALK_DESKTOP.remoteControl
	}
	browserPlatform ??= createBrowserPlatform()
	return browserPlatform
}
