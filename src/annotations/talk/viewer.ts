/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The side of a participant who draws on someone else's screen share. The presenter keeps the
 * strokes and paints them into the video; this side keeps a copy, to erase and to undo, and
 * shows its own strokes over the video until the video shows them too.
 */

import type { AnMessage, AnPayload, AnStroke, AnTool } from '../protocol.ts'
import type { AnChannel } from './channel.ts'

import { reactive, shallowRef, triggerRef } from 'vue'
import { COORD_MAX, LIMITS, PATH_TOOLS } from '../protocol.ts'
import { Scene, strokeKey } from '../scene.ts'

/** What the presenter's client announced */
export type AnPeer = { host: boolean }

/** A stroke as one of the own changes sent left it on the presenter's screen */
export type SentVersion = {
	/** The change, see AnFrames */
	n: number
	stroke: AnStroke
	/** Whether the stroke is finished with it */
	done: boolean
	/** performance.now() it was sent */
	at: number
}

/** Something undoable: own strokes added, or strokes of anyone erased */
type Action
	= { kind: 'add' | 'erase', strokes: AnStroke[] }
		| { kind: 'move', key: [string, number], dx: number, dy: number }
		| { kind: 'style', key: [string, number], c: string, w: number }

/** A stroke being dragged */
type Moving = {
	key: [string, number]
	/** Distance not sent yet */
	dx: number
	dy: number
	/** Distance moved in all */
	totalX: number
	totalY: number
	timer: number | null
}

/** A stroke being drawn */
type Drawing = {
	stroke: AnStroke
	/** Points not sent yet */
	pending: number[]
	timer: number | null
	/** Whether the presenter has the stroke at all */
	sent: boolean
}

/**
 * @param value - 0…1
 */
const toCoord = (value: number) => Math.round(Math.min(Math.max(value, 0), 1) * COORD_MAX)

/**
 * The drawing side of one call signaling connection
 */
export class Viewer {
	/** Whose screen is shown big and whether the drawing mode is on for it */
	readonly view = reactive({ presenter: null as string | null, drawing: false, canUndo: false, canRedo: false, numbers: false })
	/** The strokes on the presenter's screen, as far as this side knows */
	readonly scene = shallowRef(new Scene())
	private subscribedTo: string | null = null
	private nextId = 1
	private drawing: Drawing | null = null
	private undoStack: Action[] = []
	private redoStack: Action[] = []
	private readonly stopListening: () => void
	/** The number of the last own change sent, see AnFrames */
	private lastN = 0
	/**
	 * The strokes as the own changes sent left them, oldest first, per stroke key: which of them
	 * the video shows is told by the frames, see videoSync.ts. A moved or restyled stroke starts
	 * with how it was before.
	 */
	readonly sent = new Map<string, SentVersion[]>()
	private readonly frameListeners = new Set<(f: number[]) => void>()

	constructor(
		private readonly channel: AnChannel,
		private readonly peers: Map<string, AnPeer>,
	) {
		this.stopListening = channel.listen((from, message) => this.handle(from, message))
	}

	destroy() {
		this.setDrawing(false)
		this.stopListening()
		this.frameListeners.clear()
	}

	/**
	 * @param listener - Called with what the presenter tells about the frames, see AnFrames
	 * @return Unsubscribe
	 */
	onFrames(listener: (f: number[]) => void) {
		this.frameListeners.add(listener)
		return () => this.frameListeners.delete(listener)
	}

	/**
	 * Send an own change to the presenter, numbered
	 *
	 * @param payload - The change
	 * @return Its number, or null when it could not be sent
	 */
	private sendChange(payload: AnPayload): number | null {
		if (!this.subscribedTo) {
			return null
		}
		const n = this.lastN + 1
		if (!this.channel.send(this.subscribedTo, { ...payload, n } as AnPayload)) {
			return null
		}
		this.lastN = n
		return n
	}

	/**
	 * Remember how a change sent leaves a stroke
	 *
	 * @param n - The change, or null when it was not sent
	 * @param key - Author and id of the stroke
	 * @param done - Whether the stroke is finished
	 * @param stroke - How the change leaves it, when not as the own copy has it now
	 */
	private recordSent(n: number | null, key: [string, number], done = true, stroke = this.scene.value.get(key[0], key[1])?.stroke) {
		if (n === null || !stroke) {
			return
		}
		const id = strokeKey(key[0], key[1])
		const list = this.sent.get(id) ?? []
		list.push({ n, stroke, done, at: performance.now() })
		this.sent.set(id, list)
	}

	/**
	 * Remember how a stroke is before an own change moves or restyles it
	 *
	 * @param key - Author and id
	 */
	private recordBefore(key: [string, number]) {
		const id = strokeKey(key[0], key[1])
		const entry = this.scene.value.get(key[0], key[1])
		if (entry && !this.sent.get(id)?.length) {
			this.sent.set(id, [{ n: this.lastN, stroke: entry.stroke, done: true, at: performance.now() }])
		}
	}

	/** Own session id: the author of own strokes */
	get sessionId() {
		return this.channel.sessionId
	}

	private get me() {
		return this.channel.sessionId
	}

	/**
	 * Whether the screen of this participant can be drawn on
	 *
	 * @param presenter - Session id
	 */
	canDraw(presenter: string | null) {
		return !!presenter && !!this.peers.get(presenter)?.host
	}

	/**
	 * The screen shown big changed
	 *
	 * @param presenter - Session id of the presenter, or null
	 */
	setPresenter(presenter: string | null) {
		if (this.view.presenter === presenter) {
			return
		}
		this.setDrawing(false)
		this.view.presenter = presenter
	}

	/**
	 * Turn the drawing mode on or off for the screen shown big
	 *
	 * @param drawing - On or off
	 */
	setDrawing(drawing: boolean) {
		const presenter = drawing && this.canDraw(this.view.presenter) ? this.view.presenter : null
		if (presenter === this.subscribedTo) {
			this.view.drawing = !!presenter
			return
		}
		this.cancelStroke()
		if (this.subscribedTo) {
			this.channel.send(this.subscribedTo, { op: 'sub', on: false })
		}
		this.subscribedTo = presenter
		this.undoStack = []
		this.redoStack = []
		this.sent.clear()
		this.movedAt.clear()
		this.scene.value = new Scene()
		if (presenter) {
			this.channel.send(presenter, { op: 'sub', on: true })
		}
		this.view.drawing = !!presenter
		this.updateHistory()
	}

	/**
	 * The presenter stopped sharing, left, or its client went away
	 *
	 * @param presenter - Session id
	 */
	presenterGone(presenter: string) {
		if (this.subscribedTo === presenter) {
			this.subscribedTo = null
			this.setDrawing(false)
		}
	}

	/**
	 * Subscribe again after the signaling reconnected: the presenter may have lost us
	 */
	resubscribe() {
		if (this.subscribedTo) {
			this.cancelStroke()
			this.channel.send(this.subscribedTo, { op: 'sub', on: true })
		}
	}

	/**
	 * @param from - Server-set session id
	 * @param message - A valid message
	 */
	private handle(from: string, message: AnMessage) {
		// Strokes come from the presenter whose screen is drawn on, nobody else
		if (from !== this.subscribedTo) {
			return
		}
		const scene = this.scene.value
		switch (message.op) {
			case 'add':
				if (message.a) {
					scene.put(message.a, message.s, message.done ?? false)
				}
				break
			case 'pts':
				if (message.a) {
					scene.append(message.a, message.id, message.p, message.done ?? false)
				}
				break
			case 'del':
				for (const [author, id] of message.ids) {
					scene.delete(author, id)
				}
				break
			case 'clear':
				scene.clear()
				this.undoStack = []
				this.redoStack = []
				this.updateHistory()
				break
			case 'move':
				scene.translate(message.key[0], message.key[1], message.dx, message.dy)
				break
			case 'style':
				scene.restyle(message.key[0], message.key[1], { c: message.c, w: message.w })
				break
			case 'opt':
				this.view.numbers = message.numbers
				return
			case 'fr':
				for (const listener of this.frameListeners) {
					listener(message.f)
				}
				return
			case 'scene':
				if (message.first) {
					scene.clear()
				}
				for (const item of message.list) {
					scene.put(item.a, item.s, item.done ?? false)
				}
				break
			default:
				return
		}
		triggerRef(this.scene)
	}

	private updateHistory() {
		this.view.canUndo = this.undoStack.length > 0
		this.view.canRedo = this.redoStack.length > 0
	}

	private record(action: Action) {
		this.undoStack.push(action)
		this.redoStack = []
		this.updateHistory()
	}

	/**
	 * Put a stroke on the presenter's screen and into the own copy
	 *
	 * @param stroke - A finished stroke
	 */
	private addStroke(stroke: AnStroke) {
		if (!this.subscribedTo) {
			return
		}
		this.scene.value.put(this.me, stroke, true)
		this.recordSent(this.sendChange({ op: 'add', s: stroke, done: true }), [this.me, stroke.id])
		triggerRef(this.scene)
	}

	/**
	 * @param keys - Author and id of each stroke
	 */
	private erase(keys: [string, number][]) {
		if (!this.subscribedTo || !keys.length) {
			return
		}
		for (const [author, id] of keys) {
			this.scene.value.delete(author, id)
			this.sent.delete(strokeKey(author, id))
			this.movedAt.delete(strokeKey(author, id))
		}
		this.sendChange({ op: 'del', ids: keys })
		triggerRef(this.scene)
	}

	/**
	 * Start a stroke
	 *
	 * @param tool - Any tool but text
	 * @param color - #rrggbb
	 * @param width - Thousandths of the frame height
	 * @param x - 0…1
	 * @param y - 0…1
	 * @return The id of the stroke, or null when nothing is drawn
	 */
	begin(tool: AnTool, color: string, width: number, x: number, y: number): number | null {
		if (!this.subscribedTo || tool === 'text') {
			return null
		}
		this.cancelStroke()
		const point = [toCoord(x), toCoord(y)]
		const stroke: AnStroke = { id: this.nextId++, k: tool, c: color, w: width, p: PATH_TOOLS.has(tool) ? point : [...point, ...point] }
		this.drawing = { stroke, pending: [], timer: null, sent: false }
		this.scene.value.put(this.me, stroke, false)
		triggerRef(this.scene)
		this.flushSoon()
		return stroke.id
	}

	/**
	 * Continue the stroke
	 *
	 * @param x - 0…1
	 * @param y - 0…1
	 */
	move(x: number, y: number) {
		const drawing = this.drawing
		if (!drawing) {
			return
		}
		const px = toCoord(x)
		const py = toCoord(y)
		const p = drawing.stroke.p
		if (PATH_TOOLS.has(drawing.stroke.k)) {
			// Skip points closer than a pixel or so to the last one
			if (Math.abs(p[p.length - 2]! - px) + Math.abs(p[p.length - 1]! - py) < 4 || p.length >= LIMITS.MAX_POINTS * 2) {
				return
			}
			drawing.stroke = { ...drawing.stroke, p: [...p, px, py] }
			drawing.pending.push(px, py)
		} else {
			drawing.stroke = { ...drawing.stroke, p: [p[0]!, p[1]!, px, py] }
		}
		this.scene.value.put(this.me, drawing.stroke, false)
		triggerRef(this.scene)
		this.flushSoon()
	}

	/**
	 * Finish the stroke
	 */
	end() {
		const drawing = this.drawing
		if (!drawing) {
			return
		}
		if (drawing.timer !== null) {
			window.clearTimeout(drawing.timer)
		}
		this.drawing = null
		this.flush(drawing, true)
		this.scene.value.put(this.me, drawing.stroke, true)
		triggerRef(this.scene)
		// The laser goes away by itself, nothing to undo
		if (drawing.stroke.k !== 'laser') {
			this.record({ kind: 'add', strokes: [drawing.stroke] })
		}
	}

	/**
	 * Drop the stroke in progress, e.g. when the pointer is lost
	 */
	cancelStroke() {
		if (this.drawing) {
			this.end()
		}
	}

	private flushSoon() {
		const drawing = this.drawing
		if (drawing && drawing.timer === null) {
			drawing.timer = window.setTimeout(() => {
				drawing.timer = null
				this.flush(drawing, false)
			}, drawing.sent ? LIMITS.SEND_INTERVAL : 0)
		}
	}

	/**
	 * Send what is new of a stroke
	 *
	 * @param drawing - The stroke
	 * @param done - Whether it is finished
	 */
	private flush(drawing: Drawing, done: boolean) {
		const to = this.subscribedTo
		if (!to) {
			return
		}
		const stroke = drawing.stroke
		const key: [string, number] = [this.me, stroke.id]
		// The first part and every change of a shape send the whole stroke; a path sends what is new
		if (!drawing.sent || !PATH_TOOLS.has(stroke.k)) {
			const n = this.sendChange({ op: 'add', s: stroke, ...(done ? { done: true } : {}) })
			drawing.sent = n !== null
			drawing.pending = []
			this.recordSent(n, key, done, stroke)
			return
		}
		let n: number | null = null
		while (drawing.pending.length > LIMITS.MAX_POINTS_PER_MESSAGE * 2) {
			n = this.sendChange({ op: 'pts', id: stroke.id, p: drawing.pending.splice(0, LIMITS.MAX_POINTS_PER_MESSAGE * 2) })
		}
		if (drawing.pending.length || done) {
			n = this.sendChange({ op: 'pts', id: stroke.id, p: drawing.pending, ...(done ? { done: true } : {}) })
			drawing.pending = []
		}
		this.recordSent(n, key, done, stroke)
	}

	/**
	 * Place a text
	 *
	 * @param text - The text
	 * @param color - #rrggbb
	 * @param size - Font size in thousandths of the frame height
	 * @param x - 0…1, the top left corner
	 * @param y - 0…1
	 */
	text(text: string, color: string, size: number, x: number, y: number) {
		const value = text.trim().slice(0, LIMITS.MAX_TEXT)
		if (!value) {
			return
		}
		const stroke: AnStroke = { id: this.nextId++, k: 'text', c: color, w: size, p: [toCoord(x), toCoord(y)], t: value }
		this.addStroke(stroke)
		this.record({ kind: 'add', strokes: [stroke] })
	}

	/**
	 * The topmost stroke under a point, of anyone, that can be moved
	 *
	 * @param x - 0…1
	 * @param y - 0…1
	 * @param aspect - Frame width / height
	 * @param tolerance - In frame heights
	 * @return Its author and id
	 */
	pick(x: number, y: number, aspect: number, tolerance: number): [string, number] | null {
		const [hit] = this.scene.value.hitTest(x, y, aspect, tolerance)
		return hit ? [hit.author, hit.stroke.id] : null
	}

	/**
	 * When each stroke was last moved here: the drawer's copy shows it where it is now until the
	 * video does too
	 */
	readonly movedAt = new Map<string, number>()

	/**
	 * Move a stroke here and on the presenter's screen
	 *
	 * @param key - Author and id
	 * @param dx - In frame units
	 * @param dy - In frame units
	 * @return How far it moved
	 */
	private sendMove(key: [string, number], dx: number, dy: number) {
		this.recordBefore(key)
		const moved = this.scene.value.translate(key[0], key[1], dx, dy) ?? { dx: 0, dy: 0 }
		if ((moved.dx || moved.dy) && this.subscribedTo) {
			this.recordSent(this.sendChange({ op: 'move', key, ...moved }), key)
			this.movedAt.set(strokeKey(key[0], key[1]), performance.now())
			triggerRef(this.scene)
		}
		return moved
	}

	private moving: Moving | null = null

	/**
	 * Start dragging a stroke
	 *
	 * @param key - Author and id, from pick
	 */
	beginMove(key: [string, number]) {
		this.endMove()
		this.recordBefore(key)
		this.moving = { key, dx: 0, dy: 0, totalX: 0, totalY: 0, timer: null }
	}

	/**
	 * Drag it further
	 *
	 * @param dx - 0…1 of the frame width
	 * @param dy - 0…1 of the frame height
	 */
	moveBy(dx: number, dy: number) {
		const moving = this.moving
		if (!moving) {
			return
		}
		moving.dx += dx * COORD_MAX
		moving.dy += dy * COORD_MAX
		// Here at once, to the presenter every SEND_INTERVAL
		const whole = { dx: Math.trunc(moving.dx), dy: Math.trunc(moving.dy) }
		if (!whole.dx && !whole.dy) {
			return
		}
		const moved = this.scene.value.translate(moving.key[0], moving.key[1], whole.dx, whole.dy)
		if (!moved) {
			this.moving = null
			return
		}
		moving.dx -= whole.dx
		moving.dy -= whole.dy
		moving.totalX += moved.dx
		moving.totalY += moved.dy
		this.pendingMove.dx += moved.dx
		this.pendingMove.dy += moved.dy
		this.movedAt.set(strokeKey(moving.key[0], moving.key[1]), performance.now())
		triggerRef(this.scene)
		moving.timer ??= window.setTimeout(() => {
			moving.timer = null
			this.flushMove(moving.key)
		}, LIMITS.SEND_INTERVAL)
	}

	/** Distance moved here and not sent yet */
	private pendingMove = { dx: 0, dy: 0 }

	/**
	 * @param key - The stroke moved
	 */
	private flushMove(key: [string, number]) {
		const { dx, dy } = this.pendingMove
		this.pendingMove = { dx: 0, dy: 0 }
		if ((dx || dy) && this.subscribedTo) {
			// Everything moved here is sent: the own copy is where the presenter's will be
			this.recordSent(this.sendChange({ op: 'move', key, dx, dy }), key)
		}
	}

	/**
	 * Let go of the stroke
	 */
	endMove() {
		const moving = this.moving
		if (!moving) {
			return
		}
		this.moving = null
		if (moving.timer !== null) {
			window.clearTimeout(moving.timer)
		}
		this.flushMove(moving.key)
		if (moving.totalX || moving.totalY) {
			this.record({ kind: 'move', key: moving.key, dx: moving.totalX, dy: moving.totalY })
		}
	}

	/**
	 * Change a stroke here and on the presenter's screen
	 *
	 * @param key - Author and id
	 * @param style - What to change
	 * @param style.c - Colour
	 * @param style.w - Width
	 * @return How it was before, or null
	 */
	private sendStyle(key: [string, number], style: { c?: string, w?: number }) {
		this.recordBefore(key)
		const before = this.scene.value.restyle(key[0], key[1], style)
		if (before && this.subscribedTo) {
			this.recordSent(this.sendChange({ op: 'style', key, ...style }), key)
			// The video shows the old look for a moment: the new one goes over it here
			this.movedAt.set(strokeKey(key[0], key[1]), performance.now())
			triggerRef(this.scene)
		}
		return before
	}

	/**
	 * Change the colour or the width of a stroke, of anyone
	 *
	 * @param key - Author and id
	 * @param style - What to change
	 * @param style.c - Colour
	 * @param style.w - Width
	 */
	restyle(key: [string, number], style: { c?: string, w?: number }) {
		const before = this.sendStyle(key, style)
		if (before) {
			this.record({ kind: 'style', key, ...before })
		}
	}

	/**
	 * Show or hide the numbers of the strokes, for everyone
	 *
	 * @param on - Show them
	 */
	setNumbers(on: boolean) {
		if (this.sendChange({ op: 'opt', numbers: on }) !== null) {
			this.view.numbers = on
		}
	}

	/**
	 * Erase one stroke, of anyone
	 *
	 * @param key - Author and id
	 */
	remove(key: [string, number]) {
		const entry = this.scene.value.get(key[0], key[1])
		if (!entry) {
			return
		}
		this.erase([key])
		this.record({ kind: 'erase', strokes: [entry.stroke] })
	}

	/**
	 * Erase the topmost stroke under a point, of anyone
	 *
	 * @param x - 0…1
	 * @param y - 0…1
	 * @param aspect - Frame width / height
	 * @param tolerance - In frame heights
	 * @return Whether something was erased
	 */
	eraseAt(x: number, y: number, aspect: number, tolerance: number) {
		const [hit] = this.scene.value.hitTest(x, y, aspect, tolerance)
		if (!hit) {
			return false
		}
		this.erase([[hit.author, hit.stroke.id]])
		this.record({ kind: 'erase', strokes: [hit.stroke] })
		return true
	}

	/**
	 * Erase everything on the presenter's screen
	 */
	clearAll() {
		const entries = [...this.scene.value.entries.values()].filter((entry) => entry.stroke.k !== 'laser')
		if (!entries.length) {
			return
		}
		this.erase(entries.map((entry) => [entry.author, entry.stroke.id]))
		this.record({ kind: 'erase', strokes: entries.map((entry) => entry.stroke) })
	}

	undo() {
		const action = this.undoStack.pop()
		if (!action) {
			return
		}
		this.redoStack.push(this.revert(action))
		this.updateHistory()
	}

	redo() {
		const action = this.redoStack.pop()
		if (!action) {
			return
		}
		this.undoStack.push(this.revert(action))
		this.updateHistory()
	}

	/**
	 * Do the opposite of an action
	 *
	 * @param action - What was done
	 * @return The action that reverts the opposite
	 */
	private revert(action: Action): Action {
		if (action.kind === 'style') {
			const before = this.sendStyle(action.key, { c: action.c, w: action.w })
			return before ? { kind: 'style', key: action.key, ...before } : action
		}
		if (action.kind === 'move') {
			const moved = this.sendMove(action.key, -action.dx, -action.dy)
			return { kind: 'move', key: action.key, dx: moved.dx, dy: moved.dy }
		}
		if (action.kind === 'add') {
			this.erase(action.strokes.map((stroke) => [this.me, stroke.id]))
			return { kind: 'erase', strokes: action.strokes }
		}
		// Erased strokes come back as own ones: the presenter only takes strokes from their author
		const restored = action.strokes.map((stroke) => ({ ...stroke, id: this.nextId++ }))
		for (const stroke of restored) {
			this.addStroke(stroke)
		}
		return { kind: 'add', strokes: restored }
	}
}
