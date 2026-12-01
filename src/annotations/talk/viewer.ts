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
export type AnPeer = {
	host: boolean
	/** It takes adds and tells the next stroke id, see AnHello */
	batch?: boolean
}

/** A stroke as one of the own changes sent left it on the presenter's screen */
export type SentVersion = {
	/** The change, see AnFrames */
	n: number
	/**
	 * The stroke. A path being drawn grows in place: only its first len points are what was
	 * sent with this change.
	 */
	stroke: AnStroke
	/** How many numbers of the stroke's points were sent with this change */
	len: number
	/** Whether the stroke is finished with it */
	done: boolean
	/** performance.now() it was sent */
	at: number
}

/** A stroke with its author: what the history keeps of strokes that went or come back */
type StrokeRef = { author: string, stroke: AnStroke }

/**
 * Something undoable: strokes added or erased, of anyone, a stroke moved or restyled. A stroke
 * keeps its author and id through undo and redo, so that the actions around it still find it.
 */
type Action
	= { kind: 'add' | 'erase', items: StrokeRef[] }
		| { kind: 'move', key: [string, number], dx: number, dy: number }
		| { kind: 'style', key: [string, number], c?: string, w?: number }

/** A stroke being dragged */
type Moving = {
	key: [string, number]
	/** Distance not moved yet, less than a unit */
	dx: number
	dy: number
	/** Distance moved here and not sent yet */
	unsentX: number
	unsentY: number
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
	/** The parts of a long line already finished: it goes on in a new stroke, undone as one */
	parts: AnStroke[]
	/** The points left out since the last one kept on a straight stretch, x and y */
	skipped: number[]
}

/** A message waiting to be sent, see MAX_SEND_PER_SECOND */
type Queued = { to: string, payload: AnPayload }

/**
 * @param value - 0…1
 */
const toCoord = (value: number) => Math.round(Math.min(Math.max(value, 0), 1) * COORD_MAX)

const encoder = new TextEncoder()

/** How far a point left out on a straight stretch may be from the line kept, in frame units */
const STRAIGHT = 3
/** Points left out in a row at most: the check of each new point goes through all of them */
const MAX_SKIPPED = 64

/**
 * Whether the middle point lies on the line between the others, within a frame unit or two:
 * on a straight stretch only the farthest point is kept
 *
 * @param ax - First point
 * @param ay - First point
 * @param bx - Middle point
 * @param by - Middle point
 * @param cx - Last point
 * @param cy - Last point
 */
function isStraight(ax: number, ay: number, bx: number, by: number, cx: number, cy: number) {
	const dx = cx - ax
	const dy = cy - ay
	const length = Math.hypot(dx, dy)
	// Ahead of the first point, not behind it, and not farther than the last one
	const along = (bx - ax) * dx + (by - ay) * dy
	if (!length || along <= 0 || along >= length * length) {
		return false
	}
	return Math.abs((bx - ax) * dy - (by - ay) * dx) / length <= STRAIGHT
}

/**
 * The drawing side of one call signaling connection
 */
export class Viewer {
	/** Whose screen is shown big and whether the drawing mode is on for it */
	readonly view = reactive({ presenter: null as string | null, drawing: false, canUndo: false, canRedo: false, numbers: false })
	/** The strokes on the presenter's screen, as far as this side knows */
	readonly scene = shallowRef(new Scene())
	private subscribedTo: string | null = null
	private drawing: Drawing | null = null
	private moving: Moving | null = null
	private undoStack: Action[] = []
	private redoStack: Action[] = []
	private readonly stopListening: () => void
	/** The number of the last own change sent, see AnFrames */
	private lastN = 0
	/** Messages not sent yet: sent as fast as MAX_SEND_PER_SECOND allows, in order */
	private queue: Queued[] = []
	private queueTimer: number | null = null
	private rate = { second: 0, count: 0 }
	/**
	 * The strokes as the own changes sent left them, oldest first, per stroke key: which of them
	 * the video shows is told by the frames, see videoSync.ts. A moved or restyled stroke starts
	 * with how it was before.
	 */
	readonly sent = new Map<string, SentVersion[]>()
	/**
	 * When each stroke was last moved here: the drawer's copy shows it where it is now until the
	 * video does too
	 */
	readonly movedAt = new Map<string, number>()
	private readonly frameListeners = new Set<(f: number[]) => void>()

	constructor(
		private readonly channel: AnChannel,
		private readonly peers: Map<string, AnPeer>,
		/** The next own stroke id; may be shared with an earlier Viewer of the same drawer */
		private readonly ids = { next: 1 },
	) {
		this.stopListening = channel.listen((from, message) => this.handle(from, message))
	}

	destroy() {
		this.setDrawing(false)
		this.drain(true)
		this.stopListening()
		this.frameListeners.clear()
		if (this.queueTimer !== null) {
			window.clearTimeout(this.queueTimer)
			this.queueTimer = null
		}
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
	 * Send a message, after those waiting
	 *
	 * @param to - Session id
	 * @param payload - The message
	 * @return Whether it can be sent: the signaling is connected
	 */
	private post(to: string, payload: AnPayload) {
		if (!this.channel.connected) {
			return false
		}
		this.queue.push({ to, payload })
		this.drain()
		return true
	}

	/**
	 * Send what waits, as fast as the presenter takes it: what is over its limit is dropped there
	 *
	 * @param all - Everything now, whatever the rate: the last messages before going away
	 */
	private drain(all = false) {
		while (this.queue.length) {
			const second = Math.floor(performance.now() / 1000)
			if (this.rate.second !== second) {
				this.rate = { second, count: 0 }
			}
			if (!all && this.rate.count >= LIMITS.MAX_SEND_PER_SECOND) {
				this.queueTimer ??= window.setTimeout(() => {
					this.queueTimer = null
					this.drain()
				}, (second + 1) * 1000 - performance.now() + 1)
				return
			}
			const { to, payload } = this.queue.shift()!
			this.rate.count++
			if (!this.channel.send(to, payload)) {
				// Gone: after reconnecting the presenter sends the scene again
				this.queue = []
				return
			}
		}
	}

	/**
	 * Send an own change to the presenter, numbered
	 *
	 * @param payload - The change
	 * @return Its number, or null when it could not be sent
	 */
	private sendChange(payload: AnPayload): number | null {
		if (!this.subscribedTo || !this.post(this.subscribedTo, { ...payload, n: this.lastN + 1 } as AnPayload)) {
			return null
		}
		return ++this.lastN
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
		list.push({ n, stroke, len: stroke.p.length, done, at: performance.now() })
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
			this.sent.set(id, [{ n: this.lastN, stroke: entry.stroke, len: entry.stroke.p.length, done: true, at: performance.now() }])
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
		if (this.subscribedTo) {
			// The presenter is still there: what is being drawn or dragged is kept as it is now
			this.endGestures(true)
			this.post(this.subscribedTo, { op: 'sub', on: false })
		}
		this.subscribedTo = presenter
		this.reset()
		if (presenter) {
			this.post(presenter, { op: 'sub', on: true })
		}
		this.view.drawing = !!presenter
	}

	/**
	 * Forget everything of the screen drawn on: a new one starts empty, its strokes come from its
	 * presenter
	 */
	private reset() {
		this.undoStack = []
		this.redoStack = []
		this.sent.clear()
		this.movedAt.clear()
		this.scene.value = new Scene()
		this.view.numbers = false
		this.updateHistory()
	}

	/**
	 * Finish what the pointer is doing
	 *
	 * @param keep - Send it as it is now; otherwise drop it, there is nobody to send it to
	 */
	private endGestures(keep: boolean) {
		if (keep) {
			this.cancelStroke()
			this.endMove()
			return
		}
		for (const timer of [this.drawing?.timer, this.moving?.timer]) {
			if (timer !== null && timer !== undefined) {
				window.clearTimeout(timer)
			}
		}
		this.drawing = null
		this.moving = null
	}

	/**
	 * The presenter stopped sharing, left, or its client went away
	 *
	 * @param presenter - Session id
	 */
	presenterGone(presenter: string) {
		this.queue = this.queue.filter((item) => item.to !== presenter)
		if (this.subscribedTo !== presenter) {
			return
		}
		this.endGestures(false)
		this.subscribedTo = null
		this.reset()
		this.view.drawing = false
	}

	/**
	 * Subscribe again after the signaling reconnected: the presenter may have lost us. The scene
	 * comes again; strokes keep their ids, so the history still finds them.
	 */
	resubscribe() {
		if (this.subscribedTo) {
			this.endGestures(true)
			this.post(this.subscribedTo, { op: 'sub', on: true })
		}
	}

	/**
	 * A stroke of the own author arrived: new strokes take later ids
	 *
	 * @param author - Its author
	 * @param id - Its id
	 */
	private seenId(author: string, id: number) {
		if (author === this.me && id >= this.ids.next) {
			this.ids.next = id + 1
		}
	}

	/**
	 * Drop the laser lines gone, with what is kept about them
	 *
	 * @param now - performance.now()
	 * @return Whether any went
	 */
	expire(now = performance.now()) {
		const scene = this.scene.value
		if (!scene.expire(now)) {
			return false
		}
		for (const key of [...this.sent.keys(), ...this.movedAt.keys()]) {
			if (!scene.entries.has(key)) {
				this.sent.delete(key)
				this.movedAt.delete(key)
			}
		}
		return true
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
		this.expire()
		switch (message.op) {
			case 'add':
				if (message.a) {
					scene.put(message.a, message.s, message.done ?? false)
					this.seenId(message.a, message.s.id)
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
					if (message.next && message.next > this.ids.next) {
						this.ids.next = message.next
					}
				}
				for (const item of message.list) {
					scene.put(item.a, item.s, item.done ?? false)
					this.seenId(item.a, item.s.id)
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
	 * Remove strokes here and on the presenter's screen
	 *
	 * @param keys - Author and id of each stroke
	 * @return The strokes removed, as they were
	 */
	private erase(keys: [string, number][]): StrokeRef[] {
		const scene = this.scene.value
		const items: StrokeRef[] = []
		for (const [author, id] of keys) {
			const entry = scene.get(author, id)
			if (entry) {
				items.push({ author, stroke: entry.stroke })
			}
		}
		if (!this.subscribedTo || !items.length) {
			return []
		}
		for (const { author, stroke } of items) {
			scene.delete(author, stroke.id)
			this.sent.delete(strokeKey(author, stroke.id))
			this.movedAt.delete(strokeKey(author, stroke.id))
		}
		this.sendChange({ op: 'del', ids: items.map(({ author, stroke }) => [author, stroke.id]) })
		triggerRef(this.scene)
		return items
	}

	/**
	 * Put strokes back here and on the presenter's screen, under their authors and ids. A
	 * presenter of an older version takes strokes only from their author: there they come back
	 * as own ones, and the history is told their new ids.
	 *
	 * @param items - The strokes as they were
	 * @return The strokes put back
	 */
	private restore(items: StrokeRef[]): StrokeRef[] {
		if (!this.subscribedTo) {
			return []
		}
		const scene = this.scene.value
		const batch = !!this.peers.get(this.subscribedTo)?.batch
		const restored: StrokeRef[] = []
		for (const item of items) {
			let { author, stroke } = item
			if (!batch && author !== this.me) {
				stroke = { ...stroke, id: this.ids.next++ }
				this.remap([author, item.stroke.id], [this.me, stroke.id])
				author = this.me
			}
			if (!scene.get(author, stroke.id) && scene.put(author, stroke, true)) {
				restored.push({ author, stroke })
			}
		}
		const sendOne = (part: StrokeRef[]) => {
			const n = batch
				? this.sendChange({ op: 'adds', list: part.map(({ author, stroke }) => ({ ...(author !== this.me ? { a: author } : {}), s: stroke })) })
				: this.sendChange({ op: 'add', s: part[0]!.stroke, done: true })
			for (const { author, stroke } of part) {
				this.recordSent(n, [author, stroke.id])
				if (author !== this.me) {
					// Shown here until the video shows it, as a moved stroke of anyone
					this.movedAt.set(strokeKey(author, stroke.id), performance.now())
				}
			}
		}
		if (batch) {
			// As many as fit in a message, see MAX_SCENE_BYTES
			let part: StrokeRef[] = []
			let bytes = 256
			for (const item of restored) {
				const size = encoder.encode(JSON.stringify(item)).length + 1
				if (bytes + size > LIMITS.MAX_SCENE_BYTES && part.length) {
					sendOne(part)
					part = []
					bytes = 256
				}
				part.push(item)
				bytes += size
			}
			if (part.length) {
				sendOne(part)
			}
		} else {
			for (const item of restored) {
				sendOne([item])
			}
		}
		triggerRef(this.scene)
		return restored
	}

	/**
	 * A stroke came back under another key: the actions in the history follow it
	 *
	 * @param from - Its key before
	 * @param to - Its key now
	 */
	private remap(from: [string, number], to: [string, number]) {
		const same = (key: [string, number]) => key[0] === from[0] && key[1] === from[1]
		for (const action of [...this.undoStack, ...this.redoStack]) {
			if (action.kind === 'move' || action.kind === 'style') {
				if (same(action.key)) {
					action.key = [...to]
				}
			} else {
				for (const item of action.items) {
					if (same([item.author, item.stroke.id])) {
						item.author = to[0]
						item.stroke = { ...item.stroke, id: to[1] }
					}
				}
			}
		}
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
		this.endMove()
		const point = [toCoord(x), toCoord(y)]
		const stroke: AnStroke = { id: this.ids.next++, k: tool, c: color, w: width, p: PATH_TOOLS.has(tool) ? point : [...point, ...point] }
		this.drawing = { stroke, pending: [], timer: null, sent: false, parts: [], skipped: [] }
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
		this.moveThrough([{ x, y }])
	}

	/**
	 * Continue the stroke through several points at once: those the browser merged into one
	 * pointer event
	 *
	 * @param points - Positions, 0…1, oldest first
	 */
	moveThrough(points: { x: number, y: number }[]) {
		let drawing = this.drawing
		if (!drawing || !points.length) {
			return
		}
		const scene = this.scene.value
		if (!PATH_TOOLS.has(drawing.stroke.k)) {
			const { x, y } = points[points.length - 1]!
			const p = drawing.stroke.p
			drawing.stroke = { ...drawing.stroke, p: [p[0]!, p[1]!, toCoord(x), toCoord(y)] }
			scene.put(this.me, drawing.stroke, false)
			triggerRef(this.scene)
			this.flushSoon()
			return
		}
		// A path grows in place: the own copy shares its points with the stroke being drawn, and
		// what was sent is told by its length, see SentVersion
		let added = 0
		for (const { x, y } of points) {
			const px = toCoord(x)
			const py = toCoord(y)
			let p = drawing.stroke.p
			// Skip points closer than a pixel or so to the last one
			if (Math.abs(p[p.length - 2]! - px) + Math.abs(p[p.length - 1]! - py) < 4) {
				continue
			}
			if (p.length >= LIMITS.MAX_POINTS * 2) {
				// The line goes on as a new stroke from where it is: no sudden end
				scene.grew(this.me, drawing.stroke.id, added)
				added = 0
				drawing = this.continueStroke(drawing)
				p = drawing.stroke.p
			}
			const pending = drawing.pending
			// On a straight stretch the farthest point is enough, as long as the last one is not
			// sent yet and every point left out stays on the line
			if (drawing.stroke.k !== 'laser' && pending.length >= 2 && p.length >= 4 && drawing.skipped.length < MAX_SKIPPED * 2) {
				const ax = p[p.length - 4]!
				const ay = p[p.length - 3]!
				const skipped = [...drawing.skipped, p[p.length - 2]!, p[p.length - 1]!]
				let straight = true
				for (let i = 0; straight && i < skipped.length; i += 2) {
					straight = isStraight(ax, ay, skipped[i]!, skipped[i + 1]!, px, py)
				}
				if (straight) {
					drawing.skipped = skipped
					p[p.length - 2] = px
					p[p.length - 1] = py
					pending[pending.length - 2] = px
					pending[pending.length - 1] = py
					continue
				}
			}
			drawing.skipped = []
			p.push(px, py)
			pending.push(px, py)
			added++
		}
		scene.grew(this.me, drawing.stroke.id, added)
		triggerRef(this.scene)
		this.flushSoon()
	}

	/**
	 * A line has as many points as a stroke may: finish it, and go on in a new stroke from its
	 * last point
	 *
	 * @param drawing - The line
	 * @return The new stroke being drawn
	 */
	private continueStroke(drawing: Drawing): Drawing {
		if (drawing.timer !== null) {
			window.clearTimeout(drawing.timer)
		}
		this.flush(drawing, true)
		this.scene.value.put(this.me, drawing.stroke, true)
		const p = drawing.stroke.p
		const stroke: AnStroke = { ...drawing.stroke, id: this.ids.next++, p: p.slice(-2) }
		const next: Drawing = { stroke, pending: [], timer: null, sent: false, parts: [...drawing.parts, drawing.stroke], skipped: [] }
		this.drawing = next
		this.scene.value.put(this.me, stroke, false)
		return next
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
			this.record({ kind: 'add', items: [...drawing.parts, drawing.stroke].map((stroke) => ({ author: this.me, stroke })) })
		}
	}

	/**
	 * Finish the stroke in progress as it is, e.g. when the pointer is lost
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
		if (!this.subscribedTo || (this.drawing !== drawing && !done)) {
			return
		}
		const stroke = drawing.stroke
		const key: [string, number] = [this.me, stroke.id]
		// The first part and every change of a shape send the whole stroke; a path sends what is
		// new. The points are copied: a path goes on growing while the message waits.
		if (!drawing.sent || !PATH_TOOLS.has(stroke.k)) {
			const n = this.sendChange({ op: 'add', s: { ...stroke, p: stroke.p.slice() }, ...(done ? { done: true } : {}) })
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
		if (!value || !this.subscribedTo) {
			return
		}
		const stroke: AnStroke = { id: this.ids.next++, k: 'text', c: color, w: size, p: [toCoord(x), toCoord(y)], t: value }
		if (!this.scene.value.put(this.me, stroke, true)) {
			return
		}
		this.recordSent(this.sendChange({ op: 'add', s: stroke, done: true }), [this.me, stroke.id])
		triggerRef(this.scene)
		this.record({ kind: 'add', items: [{ author: this.me, stroke }] })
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

	/**
	 * Start dragging a stroke
	 *
	 * @param key - Author and id, from pick
	 */
	beginMove(key: [string, number]) {
		this.cancelStroke()
		this.endMove()
		if (!this.scene.value.get(key[0], key[1])) {
			return
		}
		this.recordBefore(key)
		this.moving = { key, dx: 0, dy: 0, unsentX: 0, unsentY: 0, totalX: 0, totalY: 0, timer: null }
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
			// Erased by someone meanwhile
			this.endMove()
			return
		}
		moving.dx -= whole.dx
		moving.dy -= whole.dy
		moving.totalX += moved.dx
		moving.totalY += moved.dy
		moving.unsentX += moved.dx
		moving.unsentY += moved.dy
		this.movedAt.set(strokeKey(moving.key[0], moving.key[1]), performance.now())
		triggerRef(this.scene)
		moving.timer ??= window.setTimeout(() => {
			moving.timer = null
			this.flushMove(moving)
		}, LIMITS.SEND_INTERVAL)
	}

	/**
	 * Send the distance moved here and not sent yet
	 *
	 * @param moving - The stroke dragged
	 */
	private flushMove(moving: Moving) {
		const dx = moving.unsentX
		const dy = moving.unsentY
		moving.unsentX = 0
		moving.unsentY = 0
		if ((dx || dy) && this.subscribedTo) {
			// Everything moved here is sent: the own copy is where the presenter's will be
			this.recordSent(this.sendChange({ op: 'move', key: moving.key, dx, dy }), moving.key)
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
		this.flushMove(moving)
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
	 * @return How what changed was before, or null
	 */
	private sendStyle(key: [string, number], style: { c?: string, w?: number }) {
		this.recordBefore(key)
		const before = this.scene.value.restyle(key[0], key[1], style)
		if (!before) {
			return null
		}
		if (this.subscribedTo) {
			this.recordSent(this.sendChange({ op: 'style', key, ...style }), key)
			// The video shows the old look for a moment: the new one goes over it here
			this.movedAt.set(strokeKey(key[0], key[1]), performance.now())
			triggerRef(this.scene)
		}
		// Only what this change touches: undoing a new colour keeps a width someone else set since
		return { ...(style.c ? { c: before.c } : {}), ...(style.w ? { w: before.w } : {}) }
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
		const items = this.erase([key])
		if (items.length) {
			this.record({ kind: 'erase', items })
		}
	}

	/**
	 * Erase the topmost stroke under the pointer, of anyone
	 *
	 * @param x - 0…1
	 * @param y - 0…1
	 * @param aspect - Frame width / height
	 * @param tolerance - In frame heights
	 * @param from - Where the pointer was before: everything along the way is under it
	 * @param from.x - 0…1
	 * @param from.y - 0…1
	 * @return Whether something was erased
	 */
	eraseAt(x: number, y: number, aspect: number, tolerance: number, from?: { x: number, y: number }) {
		const scene = this.scene.value
		const hit = from ? scene.hitTestAlong(from, x, y, aspect, tolerance) : scene.hitTest(x, y, aspect, tolerance)[0]
		if (!hit) {
			return false
		}
		this.remove([hit.author, hit.stroke.id])
		return true
	}

	/**
	 * Erase everything on the presenter's screen
	 */
	clearAll() {
		const keys = [...this.scene.value.entries.values()]
			.filter((entry) => entry.stroke.k !== 'laser')
			.map((entry): [string, number] => [entry.author, entry.stroke.id])
		const items = this.erase(keys)
		if (items.length) {
			this.record({ kind: 'erase', items })
		}
	}

	undo() {
		this.endGestures(true)
		const action = this.undoStack.pop()
		if (!action) {
			return
		}
		this.redoStack.push(this.revert(action))
		this.updateHistory()
	}

	redo() {
		this.endGestures(true)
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
		switch (action.kind) {
			case 'style': {
				const before = this.sendStyle(action.key, { c: action.c, w: action.w })
				return before ? { kind: 'style', key: action.key, ...before } : action
			}
			case 'move': {
				const moved = this.sendMove(action.key, -action.dx, -action.dy)
				return { kind: 'move', key: action.key, dx: moved.dx, dy: moved.dy }
			}
			case 'add':
				// As they are now: moved or restyled since, they come back so
				return { kind: 'erase', items: this.erase(action.items.map(({ author, stroke }) => [author, stroke.id])) }
			case 'erase':
				return { kind: 'add', items: this.restore(action.items) }
		}
	}
}
