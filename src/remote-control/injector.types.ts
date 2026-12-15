/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { NativeKey } from './keymap.ts'
import type { RcOs, RcSourceKind } from './protocol.ts'

/**
 * A point in the OS's own global coordinates: physical pixels of the virtual desktop on
 * Windows, points of the global display space on macOS.
 */
export type OsPoint = { x: number, y: number }

/**
 * A rectangle in the same coordinates as OsPoint
 */
export type OsRect = { x: number, y: number, width: number, height: number }

/**
 * The shared source, resolved once when control is granted
 */
export type ControlledSource = {
	kind: RcSourceKind
	sourceId: string
	/** Native window id for a window share: HWND on Windows, CGWindowID on macOS */
	windowId: number | null
	/** Electron display id for a screen share */
	displayId: string | null
}

/**
 * Where a pointer event would land. 'elevated': a window of a process with a higher integrity
 * level than Talk, which the OS does not let injected input reach (Windows UIPI).
 */
export type HitResult = 'ok' | 'own-window' | 'window-occluded' | 'outside' | 'elevated'

/** Where a key would go */
export type KeyTargetResult = 'ok' | 'own-window' | 'focus-elsewhere' | 'elevated'

/** What leaving an elevated foreground window did */
export type LeaveElevatedResult = 'not-elevated' | 'switched' | 'minimized' | 'failed'

/** State of a shared window */
export type WindowStateResult = 'normal' | 'hidden' | 'gone'

/** A mouse button as in the protocol: 0 left, 1 middle, 2 right, 3 back, 4 forward */
export type MouseButton = 0 | 1 | 2 | 3 | 4

/** Which modifiers are held on this machine's keyboard, by KeyboardEvent.code prefix */
export type ModifierState = Record<'Control' | 'Alt' | 'Shift' | 'Meta', boolean>

/**
 * Injects input into the OS. Only the main process has one.
 * Every method is synchronous and never throws: a failed call is reported by the return value.
 */
export interface Injector {
	readonly os: RcOs
	/** Whether injection is possible at all, and why not */
	availability(): { ok: true } | { ok: false, why: 'unsupported' | 'permission' | 'bindings' }
	/** Show the OS prompt for the permission, where there is one */
	requestPermission(): void
	/** The rectangle the frame of the source maps onto, or null if it cannot be resolved */
	sourceRect(source: ControlledSource): OsRect | null
	/** Whether a point is on any monitor (holes between monitors of different sizes are not) */
	isOnScreen(point: OsPoint): boolean
	/** Where a click at this point would land */
	hitTest(point: OsPoint, source: ControlledSource): HitResult
	/** Where a key press would go */
	keyTarget(source: ControlledSource): KeyTargetResult
	/** Whether a shared window is visible, hidden (minimised, another desktop) or closed */
	windowState(source: ControlledSource): WindowStateResult
	/**
	 * A shared window with its title bar, and the windows stacked over it, in OS coordinates, for the
	 * border around it: the border is drawn only where those leave it uncovered. Talk's own
	 * click-through windows are left out. null: the window is not on the screen or cannot be resolved.
	 */
	windowFrame(source: ControlledSource): { rect: OsRect, occluders: OsRect[] } | null
	/** Restore and raise the shared window; only works while Talk is the foreground app */
	bringToFront(source: ControlledSource): void
	/** Whether the foreground window is elevated, so that neither keys nor clicks into it get through */
	foregroundElevated(): boolean
	/**
	 * Get an elevated foreground window out of the way without injected input, which it does not
	 * receive: raise an ordinary window (the shared one for a window share), or minimise it
	 */
	leaveElevated(source: ControlledSource): Promise<LeaveElevatedResult>
	/** The current cursor position */
	cursor(): OsPoint | null
	/** The modifiers held on this machine's keyboard now, used on the controller's side */
	modifiers(): ModifierState | null
	move(point: OsPoint): void
	button(button: MouseButton, down: boolean, point: OsPoint, clickCount: number): void
	/** Scroll by dx, dy in 1/120 of a notch */
	wheel(dx: number, dy: number, point: OsPoint): void
	key(key: NativeKey, down: boolean): void
	/** Release every key and button this injector pressed and has not released yet */
	releaseAll(): void
	/** A number that changes whenever the clipboard changes, or null when unknown */
	clipboardSequence(): number | null
	/** Whether the clipboard holds content marked as sensitive by a password manager */
	clipboardIsSensitive(): Promise<boolean>
}
