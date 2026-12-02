/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The strokes over a shared screen and how they are painted. The same painting is used for the
 * video the presenter sends and for the drawer's own copy over the video it receives.
 */

import type { AnStroke } from './protocol.ts'

import { COORD_MAX, LIMITS, PATH_TOOLS } from './protocol.ts'

export type SceneEntry = {
	author: string
	stroke: AnStroke
	/** Whether the author finished drawing it */
	done: boolean
	/** performance.now() of the last change */
	changedAt: number
	/**
	 * Path strokes: performance.now() each point arrived at. The laser thins and fades by it,
	 * the drawer's own copy over the video shows only the points the video cannot show yet.
	 */
	times?: number[]
}

/**
 * Arrival times for new points of a laser line. Points come in parts every 50 ms: they are
 * spread over the time since the previous part, so that the tail fades smoothly, not in steps.
 *
 * @param times - Times of the points so far
 * @param count - New points
 * @param now - performance.now()
 */
function spreadTimes(times: number[], count: number, now: number) {
	const from = Math.max(times[times.length - 1] ?? now, now - LIMITS.SEND_INTERVAL * 2)
	const added = Array.from({ length: count }, (_, i) => from + (now - from) * (i + 1) / count)
	return times.concat(added)
}

/**
 * @param entry - A laser line
 * @return When its newest point arrived
 */
const lastTime = (entry: SceneEntry) => entry.times?.[entry.times.length - 1] ?? entry.changedAt

/**
 * @param author - Session id of the author
 * @param id - Stroke id of the author
 */
export const strokeKey = (author: string, id: number) => `${author}:${id}`

/**
 * Whether a stroke changes no more by itself: it can be painted once and kept, see
 * LayeredPainter. Strokes being drawn, lasers and names are painted again with every frame.
 *
 * @param entry - The stroke
 */
const isStatic = (entry: SceneEntry) => entry.done && entry.stroke.k !== 'laser'

/**
 * Strokes in the order they were started
 */
export class Scene {
	readonly entries = new Map<string, SceneEntry>()
	/** Display names of the authors, shown next to the strokes they draw */
	readonly names = new Map<string, string>()
	/** Whether each stroke shows its number, in the order they were drawn */
	numbers = false
	/** Grows with every change of the finished strokes, see isStatic: their painting is kept until then */
	staticVersion = 0

	/**
	 * @param entries - Strokes changed, before or after the change
	 */
	private touched(...entries: (SceneEntry | undefined)[]) {
		if (entries.some((entry) => entry && isStatic(entry))) {
			this.staticVersion++
		}
	}

	get size() {
		return this.entries.size
	}

	get(author: string, id: number) {
		return this.entries.get(strokeKey(author, id))
	}

	/**
	 * Add a stroke or replace the one with the same author and id
	 *
	 * @param author - Session id
	 * @param stroke - The stroke
	 * @param done - Whether it is finished
	 * @return Whether it was taken: the limits are kept
	 */
	put(author: string, stroke: AnStroke, done: boolean): boolean {
		const key = strokeKey(author, stroke.id)
		const existing = this.entries.get(key)
		if (!existing) {
			if (this.entries.size >= LIMITS.MAX_STROKES || this.countOf(author) >= LIMITS.MAX_STROKES_PER_AUTHOR) {
				return false
			}
		}
		const now = performance.now()
		const entry: SceneEntry = { author, stroke, done, changedAt: now }
		if (PATH_TOOLS.has(stroke.k)) {
			// The drawer's own copy grows by replacing the stroke: only the new points are new. Its
			// last point may have been replaced by a farther one on a straight stretch.
			const old = existing?.stroke.k === stroke.k ? existing : null
			const kept = old ? old.stroke.p.length - 2 : 0
			const grows = !!old?.times && stroke.p.length >= old.stroke.p.length && old.stroke.p.every((value, i) => i >= kept || stroke.p[i] === value)
			entry.times = grows
				? spreadTimes(old!.times!, (stroke.p.length - old!.stroke.p.length) / 2, now)
				: spreadTimes([], stroke.p.length / 2, now)
		}
		this.entries.set(key, entry)
		this.touched(existing, entry)
		return true
	}

	/**
	 * Add points to a path stroke in progress
	 *
	 * @param author - Session id
	 * @param id - Stroke id
	 * @param points - More points
	 * @param done - Whether the stroke is finished with them
	 * @return Whether the stroke exists and took them
	 */
	append(author: string, id: number, points: number[], done: boolean): boolean {
		const entry = this.get(author, id)
		if (!entry || entry.done || !PATH_TOOLS.has(entry.stroke.k) || entry.stroke.p.length + points.length > LIMITS.MAX_POINTS * 2) {
			return false
		}
		entry.stroke = { ...entry.stroke, p: entry.stroke.p.concat(points) }
		entry.changedAt = performance.now()
		if (entry.times) {
			entry.times = spreadTimes(entry.times, points.length / 2, entry.changedAt)
		}
		entry.done ||= done
		this.touched(entry)
		return true
	}

	/**
	 * The drawer's own path being drawn grew where it is: points were pushed to its points, or
	 * its last point moved further along a straight stretch
	 *
	 * @param author - Session id
	 * @param id - Stroke id
	 * @param added - How many points were pushed
	 */
	grew(author: string, id: number, added: number) {
		const entry = this.get(author, id)
		if (!entry) {
			return
		}
		entry.changedAt = performance.now()
		if (entry.times && added > 0) {
			entry.times = spreadTimes(entry.times, added, entry.changedAt)
		}
	}

	/**
	 * Mark the strokes an author is drawing as finished: the author stopped drawing or left, and
	 * their name must not stay next to them
	 *
	 * @param author - Session id
	 * @return The strokes finished
	 */
	finish(author: string): SceneEntry[] {
		const finished: SceneEntry[] = []
		for (const entry of this.entries.values()) {
			if (entry.author === author && !entry.done) {
				entry.done = true
				entry.changedAt = performance.now()
				finished.push(entry)
			}
		}
		this.touched(...finished)
		return finished
	}

	/**
	 * Move a stroke, as far as it stays inside the frame
	 *
	 * @param author - Session id of its author
	 * @param id - Its id
	 * @param dx - Distance, in frame units
	 * @param dy - Distance, in frame units
	 * @return The distance it moved, or null when there is no such stroke
	 */
	translate(author: string, id: number, dx: number, dy: number): { dx: number, dy: number } | null {
		const entry = this.get(author, id)
		if (!entry) {
			return null
		}
		const p = entry.stroke.p
		let minX = COORD_MAX
		let minY = COORD_MAX
		let maxX = 0
		let maxY = 0
		for (let i = 0; i + 1 < p.length; i += 2) {
			minX = Math.min(minX, p[i]!)
			maxX = Math.max(maxX, p[i]!)
			minY = Math.min(minY, p[i + 1]!)
			maxY = Math.max(maxY, p[i + 1]!)
		}
		// The same clamping on every side, so that all copies of the scene agree
		const moveX = Math.min(Math.max(dx, -minX), COORD_MAX - maxX)
		const moveY = Math.min(Math.max(dy, -minY), COORD_MAX - maxY)
		if (moveX || moveY) {
			entry.stroke = { ...entry.stroke, p: p.map((value, i) => value + (i % 2 ? moveY : moveX)) }
			entry.changedAt = performance.now()
			this.touched(entry)
		}
		return { dx: moveX, dy: moveY }
	}

	/**
	 * Change the colour or the width of a stroke
	 *
	 * @param author - Session id of its author
	 * @param id - Its id
	 * @param style - What to change
	 * @param style.c - Colour
	 * @param style.w - Width
	 * @return How it was before, or null when there is no such stroke or it is a laser
	 */
	restyle(author: string, id: number, style: { c?: string, w?: number }): { c: string, w: number } | null {
		const entry = this.get(author, id)
		if (!entry || entry.stroke.k === 'laser') {
			return null
		}
		const before = { c: entry.stroke.c, w: entry.stroke.w }
		entry.stroke = { ...entry.stroke, ...(style.c ? { c: style.c } : {}), ...(style.w ? { w: style.w } : {}) }
		entry.changedAt = performance.now()
		this.touched(entry)
		return before
	}

	delete(author: string, id: number) {
		const key = strokeKey(author, id)
		this.touched(this.entries.get(key))
		return this.entries.delete(key)
	}

	/**
	 * @param author - Remove the strokes of this author only, or all when omitted
	 * @return Whether anything was removed
	 */
	clear(author?: string) {
		if (author === undefined) {
			const had = this.entries.size > 0
			this.entries.clear()
			this.staticVersion++
			return had
		}
		let removed = false
		for (const [key, entry] of this.entries) {
			if (entry.author === author) {
				this.touched(entry)
				this.entries.delete(key)
				removed = true
			}
		}
		return removed
	}

	countOf(author: string) {
		let count = 0
		for (const entry of this.entries.values()) {
			if (entry.author === author) {
				count++
			}
		}
		return count
	}

	/**
	 * Drop the laser lines that have faded out to their last point, and those that got no
	 * points for long without being finished: the message finishing them was lost
	 *
	 * @param now - performance.now()
	 * @return Whether anything was dropped
	 */
	expire(now: number) {
		let removed = false
		for (const [key, entry] of this.entries) {
			if (entry.stroke.k === 'laser' && now - lastTime(entry) > (entry.done ? LIMITS.LASER_TRAIL : LIMITS.LASER_STALL)) {
				this.entries.delete(key)
				removed = true
			}
		}
		return removed
	}

	/**
	 * When the painting changes next by itself: a laser fades with every frame, a name stays and
	 * then fades
	 *
	 * @param now - performance.now()
	 * @return In how many ms (0: with the next frame), or null when it stays as it is
	 */
	nextChange(now: number): number | null {
		let next: number | null = null
		for (const entry of this.entries.values()) {
			let wait: number | null = null
			if (entry.stroke.k === 'laser') {
				wait = 0
			} else if (this.names.has(entry.author) && entry.done) {
				const fadeAt = entry.changedAt + LIMITS.LABEL_HOLD
				wait = now < fadeAt ? fadeAt - now : now < fadeAt + LIMITS.LABEL_FADE ? 0 : null
			}
			if (wait !== null && (next === null || wait < next)) {
				next = wait
				if (wait === 0) {
					return 0
				}
			}
		}
		return next
	}

	/**
	 * Whether something on it still changes by itself: a laser fading, a name fading
	 *
	 * @param now - performance.now()
	 */
	isAnimated(now: number) {
		return this.nextChange(now) !== null
	}

	/**
	 * The strokes under a point, topmost first
	 *
	 * @param x - Frame position, 0…1
	 * @param y - Frame position, 0…1
	 * @param aspect - Frame width / height
	 * @param tolerance - Extra distance, in frame heights
	 */
	hitTest(x: number, y: number, aspect: number, tolerance: number): SceneEntry[] {
		const hits: SceneEntry[] = []
		for (const entry of this.entries.values()) {
			if (entry.stroke.k !== 'laser' && nearBounds(entry.stroke, x, y, aspect, tolerance) && hitsStroke(entry.stroke, x, y, aspect, tolerance)) {
				hits.unshift(entry)
			}
		}
		return hits
	}

	/**
	 * The topmost stroke anywhere along a segment the pointer went: a fast eraser skips no thin
	 * line between two pointer events
	 *
	 * @param from - The previous position, 0…1
	 * @param from.x - 0…1
	 * @param from.y - 0…1
	 * @param x - The position now, 0…1
	 * @param y - 0…1
	 * @param aspect - Frame width / height
	 * @param tolerance - Extra distance, in frame heights
	 */
	hitTestAlong(from: { x: number, y: number }, x: number, y: number, aspect: number, tolerance: number): SceneEntry | null {
		const length = Math.hypot((x - from.x) * aspect, y - from.y)
		const steps = Math.min(Math.ceil(length / Math.max(tolerance, 1e-4)), 200)
		for (let i = steps; i >= 0; i--) {
			const t = steps ? i / steps : 0
			const [hit] = this.hitTest(from.x + (x - from.x) * t, from.y + (y - from.y) * t, aspect, tolerance)
			if (hit) {
				return hit
			}
		}
		return null
	}
}

const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", sans-serif'
/** Text lines are this many font sizes apart, in the video and in the text field */
export const TEXT_LINE_HEIGHT = 1.25

let measureContext: OffscreenCanvasRenderingContext2D | null | undefined

/**
 * The width of a line of text as it is painted
 *
 * @param line - The text
 * @param size - Font size, in any unit
 * @return The width, in the unit of the size
 */
function measureLine(line: string, size: number) {
	if (measureContext === undefined) {
		measureContext = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(1, 1).getContext('2d')
		if (measureContext) {
			measureContext.font = `600 100px ${FONT_FAMILY}`
		}
	}
	return measureContext ? measureContext.measureText(line).width / 100 * size : line.length * size * 0.6
}

/**
 * The size of a text stroke, in frame heights
 *
 * @param stroke - A text stroke
 */
function textSize(stroke: AnStroke) {
	const size = stroke.w / 1000
	const lines = stroke.t!.split('\n')
	return { width: Math.max(...lines.map((line) => measureLine(line, size))), height: lines.length * size * TEXT_LINE_HEIGHT }
}

/**
 * The size of an arrow's head, in frame heights, as painted
 *
 * @param stroke - An arrow
 */
const arrowHead = (stroke: AnStroke) => Math.max(stroke.w / 1000 * 4, 0.012)

/**
 * The top of a triangle drawn from one corner of its rectangle to the other: in the middle of the
 * side where the drag started, so that dragging up draws it upside down
 *
 * @param ax - Where the drag started
 * @param ay - Where the drag started
 * @param bx - Where it is now
 */
const triangleTop = (ax: number, ay: number, bx: number) => [(ax + bx) / 2, ay] as const

/**
 * Whether a point is near enough to a stroke's rectangle to be on it, checked before the
 * exact test
 *
 * @param stroke - The stroke
 * @param x - 0…1
 * @param y - 0…1
 * @param aspect - Frame width / height
 * @param tolerance - In frame heights
 */
function nearBounds(stroke: AnStroke, x: number, y: number, aspect: number, tolerance: number) {
	const box = strokeBounds(stroke, aspect)
	const pad = stroke.w / 1000 + (stroke.k === 'arrow' ? arrowHead(stroke) : 0) + tolerance
	return x * aspect >= box.x0 * aspect - pad && x * aspect <= box.x1 * aspect + pad && y >= box.y0 - pad && y <= box.y1 + pad
}

/**
 * The rectangle a stroke covers, in 0…1 of the frame
 *
 * @param stroke - The stroke
 * @param aspect - Frame width / height
 */
export function strokeBounds(stroke: AnStroke, aspect: number) {
	const p = stroke.p
	let x0 = 1
	let y0 = 1
	let x1 = 0
	let y1 = 0
	for (let i = 0; i + 1 < p.length; i += 2) {
		x0 = Math.min(x0, p[i]! / COORD_MAX)
		x1 = Math.max(x1, p[i]! / COORD_MAX)
		y0 = Math.min(y0, p[i + 1]! / COORD_MAX)
		y1 = Math.max(y1, p[i + 1]! / COORD_MAX)
	}
	if (stroke.k === 'text') {
		const size = textSize(stroke)
		x1 = x0 + size.width / aspect
		y1 = y0 + size.height
	}
	return { x0, y0, x1, y1 }
}

/**
 * Distance from a point to a segment, in the same units
 *
 * @param px - Point x
 * @param py - Point y
 * @param ax - Segment start x
 * @param ay - Segment start y
 * @param bx - Segment end x
 * @param by - Segment end y
 */
function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
	const dx = bx - ax
	const dy = by - ay
	const lengthSquared = dx * dx + dy * dy
	const t = lengthSquared ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared)) : 0
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

/**
 * Whether a point is on a stroke. Computed in frame heights, so that the distance is the same
 * horizontally and vertically.
 *
 * @param stroke - The stroke
 * @param x - 0…1
 * @param y - 0…1
 * @param aspect - Frame width / height
 * @param tolerance - In frame heights
 */
export function hitsStroke(stroke: AnStroke, x: number, y: number, aspect: number, tolerance: number): boolean {
	const px = x * aspect
	const py = y
	const point = (i: number) => [stroke.p[i]! / COORD_MAX * aspect, stroke.p[i + 1]! / COORD_MAX] as const
	const reach = stroke.w / 1000 / 2 + tolerance

	switch (stroke.k) {
		case 'text': {
			const [tx, ty] = point(0)
			const { width, height } = textSize(stroke)
			return px >= tx - tolerance && px <= tx + width + tolerance && py >= ty - tolerance && py <= ty + height + tolerance
		}
		case 'arrow': {
			const [ax, ay] = point(0)
			const [bx, by] = point(2)
			if (segmentDistance(px, py, ax, ay, bx, by) <= reach) {
				return true
			}
			// The head, as painted: a triangle back from the tip
			const length = Math.hypot(bx - ax, by - ay)
			if (!length) {
				return false
			}
			const head = arrowHead(stroke)
			const ux = (bx - ax) / length
			const uy = (by - ay) / length
			const along = (bx - px) * ux + (by - py) * uy
			const across = Math.abs((px - bx) * uy - (py - by) * ux)
			const back = head * Math.cos(Math.PI / 7)
			return along >= -tolerance && along <= back + tolerance && across <= along * Math.tan(Math.PI / 7) + tolerance
		}
		case 'rect': {
			const [ax, ay] = point(0)
			const [bx, by] = point(2)
			return segmentDistance(px, py, ax, ay, bx, ay) <= reach || segmentDistance(px, py, bx, ay, bx, by) <= reach
				|| segmentDistance(px, py, bx, by, ax, by) <= reach || segmentDistance(px, py, ax, by, ax, ay) <= reach
		}
		case 'triangle': {
			const [ax, ay] = point(0)
			const [bx, by] = point(2)
			const [tx, ty] = triangleTop(ax, ay, bx)
			return segmentDistance(px, py, tx, ty, bx, by) <= reach || segmentDistance(px, py, bx, by, ax, by) <= reach
				|| segmentDistance(px, py, ax, by, tx, ty) <= reach
		}
		case 'diamond': {
			const [ax, ay] = point(0)
			const [bx, by] = point(2)
			const cx = (ax + bx) / 2
			const cy = (ay + by) / 2
			return segmentDistance(px, py, cx, ay, bx, cy) <= reach || segmentDistance(px, py, bx, cy, cx, by) <= reach
				|| segmentDistance(px, py, cx, by, ax, cy) <= reach || segmentDistance(px, py, ax, cy, cx, ay) <= reach
		}
		case 'ellipse': {
			const [ax, ay] = point(0)
			const [bx, by] = point(2)
			const rx = Math.abs(bx - ax) / 2
			const ry = Math.abs(by - ay) / 2
			if (rx < 1e-6 || ry < 1e-6) {
				return segmentDistance(px, py, ax, ay, bx, by) <= reach
			}
			// Distance to the outline, approximated along the ray from the centre
			const cx = (ax + bx) / 2
			const cy = (ay + by) / 2
			const angle = Math.atan2((py - cy) / ry, (px - cx) / rx)
			return Math.hypot(px - (cx + rx * Math.cos(angle)), py - (cy + ry * Math.sin(angle))) <= reach
		}
		default: {
			if (stroke.p.length === 2) {
				const [ax, ay] = point(0)
				return Math.hypot(px - ax, py - ay) <= reach
			}
			for (let i = 0; i + 3 < stroke.p.length; i += 2) {
				const [ax, ay] = point(i)
				const [bx, by] = point(i + 2)
				if (segmentDistance(px, py, ax, ay, bx, by) <= reach) {
					return true
				}
			}
			return false
		}
	}
}

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

/**
 * Paint one stroke
 *
 * @param ctx - Canvas context, its size is the frame's
 * @param entry - The stroke
 * @param width - Frame width in pixels
 * @param height - Frame height in pixels
 * @param now - performance.now(), for the laser to fade
 */
export function paintStroke(ctx: Context2D, entry: Pick<SceneEntry, 'stroke' | 'times'>, width: number, height: number, now: number) {
	const { stroke } = entry
	const sx = width / COORD_MAX
	const sy = height / COORD_MAX
	const lineWidth = Math.max(stroke.w / 1000 * height, 1)
	const p = stroke.p

	ctx.save()
	ctx.strokeStyle = stroke.c
	ctx.fillStyle = stroke.c
	ctx.lineWidth = lineWidth
	ctx.lineCap = 'round'
	ctx.lineJoin = 'round'

	switch (stroke.k) {
		case 'marker':
			ctx.globalAlpha = 0.4
			ctx.lineCap = 'butt'
			break
		case 'laser':
			paintLaser(ctx, p, entry.times ?? [], sx, sy, lineWidth, now)
			ctx.restore()
			return
	}

	switch (stroke.k) {
		case 'pen':
		case 'marker': {
			ctx.beginPath()
			if (p.length === 2) {
				// A dot
				ctx.arc(p[0]! * sx, p[1]! * sy, lineWidth / 2, 0, Math.PI * 2)
				ctx.fill()
				break
			}
			ctx.moveTo(p[0]! * sx, p[1]! * sy)
			// Through the midpoints, with the points as control points: smooth without overshooting
			for (let i = 2; i + 3 < p.length; i += 2) {
				const mx = (p[i]! + p[i + 2]!) / 2
				const my = (p[i + 1]! + p[i + 3]!) / 2
				ctx.quadraticCurveTo(p[i]! * sx, p[i + 1]! * sy, mx * sx, my * sy)
			}
			ctx.lineTo(p[p.length - 2]! * sx, p[p.length - 1]! * sy)
			ctx.stroke()
			break
		}
		case 'dashed': {
			// Dashes as long as the line is thick, rounded: they show at any thickness
			ctx.setLineDash([lineWidth * 1.5, lineWidth * 2.5])
			ctx.beginPath()
			ctx.moveTo(p[0]! * sx, p[1]! * sy)
			ctx.lineTo(p[2]! * sx, p[3]! * sy)
			ctx.stroke()
			break
		}
		case 'triangle': {
			const [tx, ty] = triangleTop(p[0]! * sx, p[1]! * sy, p[2]! * sx)
			ctx.beginPath()
			ctx.moveTo(tx, ty)
			ctx.lineTo(p[2]! * sx, p[3]! * sy)
			ctx.lineTo(p[0]! * sx, p[3]! * sy)
			ctx.closePath()
			ctx.stroke()
			break
		}
		case 'line':
		case 'arrow': {
			const ax = p[0]! * sx
			const ay = p[1]! * sy
			const bx = p[2]! * sx
			const by = p[3]! * sy
			const angle = Math.atan2(by - ay, bx - ax)
			const head = Math.max(lineWidth * 4, height * 0.012)
			const length = Math.hypot(bx - ax, by - ay)
			const isArrow = stroke.k === 'arrow' && length > 0
			// The shaft ends inside the head, so that its round cap does not stick out of the tip
			const shaft = isArrow ? Math.max(length - head * 0.6, 0) / (length || 1) : 1
			ctx.beginPath()
			ctx.moveTo(ax, ay)
			ctx.lineTo(ax + (bx - ax) * shaft, ay + (by - ay) * shaft)
			ctx.stroke()
			if (isArrow) {
				ctx.beginPath()
				ctx.moveTo(bx, by)
				ctx.lineTo(bx - head * Math.cos(angle - Math.PI / 7), by - head * Math.sin(angle - Math.PI / 7))
				ctx.lineTo(bx - head * Math.cos(angle + Math.PI / 7), by - head * Math.sin(angle + Math.PI / 7))
				ctx.closePath()
				ctx.fill()
			}
			break
		}
		case 'rect': {
			const x = Math.min(p[0]!, p[2]!) * sx
			const y = Math.min(p[1]!, p[3]!) * sy
			ctx.strokeRect(x, y, Math.abs(p[2]! - p[0]!) * sx, Math.abs(p[3]! - p[1]!) * sy)
			break
		}
		case 'diamond': {
			// The corners in the middle of the sides of the rectangle dragged
			const ax = p[0]! * sx
			const ay = p[1]! * sy
			const bx = p[2]! * sx
			const by = p[3]! * sy
			ctx.beginPath()
			ctx.moveTo((ax + bx) / 2, ay)
			ctx.lineTo(bx, (ay + by) / 2)
			ctx.lineTo((ax + bx) / 2, by)
			ctx.lineTo(ax, (ay + by) / 2)
			ctx.closePath()
			ctx.stroke()
			break
		}
		case 'ellipse': {
			const rx = Math.abs(p[2]! - p[0]!) / 2 * sx
			const ry = Math.abs(p[3]! - p[1]!) / 2 * sy
			ctx.beginPath()
			ctx.ellipse((p[0]! + p[2]!) / 2 * sx, (p[1]! + p[3]!) / 2 * sy, rx, ry, 0, 0, Math.PI * 2)
			ctx.stroke()
			break
		}
		case 'text': {
			const size = Math.max(stroke.w / 1000 * height, 6)
			ctx.font = `600 ${size}px ${FONT_FAMILY}`
			ctx.textBaseline = 'top'
			// A halo in the opposite brightness keeps the text readable on any background
			ctx.lineWidth = Math.max(size / 8, 2)
			ctx.strokeStyle = isDark(stroke.c) ? 'rgba(255, 255, 255, 0.85)' : 'rgba(0, 0, 0, 0.75)'
			stroke.t!.split('\n').forEach((line, index) => {
				const y = p[1]! * sy + index * size * TEXT_LINE_HEIGHT
				ctx.strokeText(line, p[0]! * sx, y)
				ctx.fillText(line, p[0]! * sx, y)
			})
			break
		}
	}
	ctx.restore()
}

/**
 * How long before the newest point a laser line has tapered to nothing: Excalidraw tapers over
 * its last 50 points, which are 0.83 s of moving at 60 events a second. Counted in time here,
 * since the points here are many more (all the coalesced pointer events).
 */
const LASER_TAIL = 830
/** How much each point of a laser line is drawn towards the one before: smooths the jitter */
const LASER_STREAMLINE = 0.4

/**
 * Excalidraw's easing: the line keeps its width most of the way and narrows near its end
 *
 * @param x - 0…1
 */
const easeOut = (x: number) => 1 - (1 - x) ** 4

/**
 * A laser line as in Excalidraw (Nextcloud Whiteboard): solid, smoothed, thinning to a point
 * both with time, each point lives LASER_TRAIL, and towards its tail, like a comet.
 *
 * @param ctx - Canvas context, styled
 * @param p - Points
 * @param times - When each point arrived
 * @param sx - Pixels per coordinate unit, horizontally
 * @param sy - Pixels per coordinate unit, vertically
 * @param lineWidth - Full width, at the pointer
 * @param now - performance.now()
 */
function paintLaser(ctx: Context2D, p: number[], times: number[], sx: number, sy: number, lineWidth: number, now: number) {
	const life = (i: number) => Math.max(0, 1 - (now - (times[i] ?? now)) / LIMITS.LASER_TRAIL)
	const count = p.length / 2
	if (count === 0) {
		return
	}
	// Only the tail that is still alive: the older points are gone
	let first = count - 1
	while (first > 0 && life(first - 1) > 0) {
		first--
	}
	// Smoothed from the tail towards the pointer
	const xs: number[] = [p[first * 2]! * sx]
	const ys: number[] = [p[first * 2 + 1]! * sy]
	for (let i = first + 1; i < count; i++) {
		const last = xs.length - 1
		xs.push(xs[last]! + (p[i * 2]! * sx - xs[last]!) * (1 - LASER_STREAMLINE))
		ys.push(ys[last]! + (p[i * 2 + 1]! * sy - ys[last]!) * (1 - LASER_STREAMLINE))
	}
	// Radius of each point: the smaller of its age and how far back from the newest point it is
	const newest = times[count - 1] ?? now
	const radii = xs.map((_, j) => {
		const along = Math.max(0, 1 - (newest - (times[first + j] ?? newest)) / LASER_TAIL)
		return lineWidth / 2 * Math.min(easeOut(along), easeOut(life(first + j)))
	})
	// Opaque, so the round ends of the pieces overlap without showing
	ctx.lineCap = 'round'
	for (let j = 0; j + 1 < xs.length; j++) {
		const width = radii[j]! + radii[j + 1]!
		if (width < 0.5) {
			continue
		}
		ctx.lineWidth = width
		ctx.beginPath()
		ctx.moveTo(xs[j]!, ys[j]!)
		ctx.lineTo(xs[j + 1]!, ys[j + 1]!)
		ctx.stroke()
	}
	// A dot while the pointer holds still or the line has one point
	const head = radii[xs.length - 1]!
	if (head >= 0.25) {
		ctx.beginPath()
		ctx.arc(xs[xs.length - 1]!, ys[xs.length - 1]!, head, 0, Math.PI * 2)
		ctx.fill()
	}
}

/**
 * @param color - #rrggbb
 */
function isDark(color: string) {
	const value = parseInt(color.slice(1), 16)
	const luminance = 0.299 * (value >> 16) + 0.587 * ((value >> 8) & 0xff) + 0.114 * (value & 0xff)
	return luminance < 128
}

/**
 * Paint all the strokes of a scene, or a layer of them
 *
 * @param ctx - Canvas context, its size is the frame's
 * @param scene - The strokes
 * @param width - Frame width in pixels
 * @param height - Frame height in pixels
 * @param now - performance.now()
 * @param layer - 'static': the finished strokes only, see isStatic; 'live': all the rest, the
 *                numbers and the names
 */
export function paintScene(ctx: Context2D, scene: Scene, width: number, height: number, now: number, layer?: 'static' | 'live') {
	for (const entry of scene.entries.values()) {
		if (!layer || (layer === 'static') === isStatic(entry)) {
			paintStroke(ctx, entry, width, height, now)
		}
	}
	if (layer === 'static') {
		return
	}
	if (scene.numbers) {
		paintNumbers(ctx, scene, width, height)
	}
	// The names over all the strokes
	for (const entry of scene.entries.values()) {
		paintLabel(ctx, scene, entry, width, height, now)
	}
}

/**
 * Paints a scene again and again, the finished strokes kept in a canvas of their own: a laser,
 * a stroke being drawn or a name fading are painted again with every frame, the hundreds of
 * strokes under them only when they change
 */
export class LayeredPainter {
	private cache: OffscreenCanvas | null = null
	private cacheCtx: OffscreenCanvasRenderingContext2D | null = null
	private version = -1
	private empty = true

	/**
	 * @param ctx - Canvas context, its size is the frame's (in its own units)
	 * @param scene - The strokes
	 * @param width - Frame width, in the units of the context
	 * @param height - Frame height, in the units of the context
	 * @param now - performance.now()
	 * @param scale - Pixels per unit of the context, for a sharp cache
	 */
	paint(ctx: Context2D, scene: Scene, width: number, height: number, now: number, scale = 1) {
		const cacheWidth = Math.max(Math.round(width * scale), 1)
		const cacheHeight = Math.max(Math.round(height * scale), 1)
		if (!this.cache || this.cache.width !== cacheWidth || this.cache.height !== cacheHeight) {
			this.cache = new OffscreenCanvas(cacheWidth, cacheHeight)
			this.cacheCtx = this.cache.getContext('2d')
			this.version = -1
		}
		if (this.version !== scene.staticVersion && this.cacheCtx) {
			this.cacheCtx.clearRect(0, 0, cacheWidth, cacheHeight)
			paintScene(this.cacheCtx, scene, cacheWidth, cacheHeight, now, 'static')
			this.version = scene.staticVersion
			this.empty = ![...scene.entries.values()].some(isStatic)
		}
		if (!this.empty) {
			ctx.drawImage(this.cache, 0, 0, width, height)
		}
		paintScene(ctx, scene, width, height, now, 'live')
	}

	/** Let go of the cache, until the next paint */
	release() {
		this.cache = null
		this.cacheCtx = null
		this.version = -1
	}
}

/**
 * A number in a circle at the start of each stroke, in the order they were drawn: to point at
 * them by voice. The laser is not counted, it goes away by itself.
 *
 * @param ctx - Canvas context, its size is the frame's
 * @param scene - The scene
 * @param width - Frame width in pixels
 * @param height - Frame height in pixels
 */
function paintNumbers(ctx: Context2D, scene: Scene, width: number, height: number) {
	const radius = Math.max(Math.round(height * 0.018), 10)
	ctx.save()
	ctx.font = `700 ${Math.round(radius * 1.2)}px ${FONT_FAMILY}`
	ctx.textAlign = 'center'
	ctx.textBaseline = 'middle'
	let number = 0
	for (const entry of scene.entries.values()) {
		if (entry.stroke.k === 'laser') {
			continue
		}
		number++
		// Just outside the start of the stroke, up and to the left, kept in the frame
		const x = Math.min(Math.max(entry.stroke.p[0]! / COORD_MAX * width - radius * 1.2, radius), width - radius)
		const y = Math.min(Math.max(entry.stroke.p[1]! / COORD_MAX * height - radius * 1.2, radius), height - radius)
		ctx.beginPath()
		ctx.arc(x, y, radius, 0, Math.PI * 2)
		ctx.fillStyle = entry.stroke.c
		ctx.fill()
		ctx.lineWidth = Math.max(radius / 6, 1.5)
		ctx.strokeStyle = isDark(entry.stroke.c) ? '#ffffff' : '#000000'
		ctx.stroke()
		ctx.fillStyle = isDark(entry.stroke.c) ? '#ffffff' : '#000000'
		ctx.fillText(String(number), x, y + radius * 0.05)
	}
	ctx.restore()
}

/**
 * How visible the author's name next to a stroke is: while it is drawn or moved, and a moment
 * after
 *
 * @param scene - The scene, with the names
 * @param entry - The stroke
 * @param now - performance.now()
 */
function labelAlpha(scene: Scene, entry: SceneEntry, now: number) {
	if (!scene.names.has(entry.author)) {
		return 0
	}
	if (!entry.done) {
		return 1
	}
	// The name of a laser goes with the laser, not after it
	const age = now - entry.changedAt - (entry.stroke.k === 'laser' ? 0 : LIMITS.LABEL_HOLD)
	return age <= 0 ? 1 : Math.max(0, 1 - age / LIMITS.LABEL_FADE)
}

/**
 * Where the author's name goes next to a stroke: below right of where the pointer is, the end
 * of a path or the dragged corner of a shape, kept inside the frame. Sets the font of the
 * context.
 *
 * @param ctx - Canvas context, its size is the frame's
 * @param name - The author's name
 * @param stroke - The stroke
 * @param width - Frame width in pixels
 * @param height - Frame height in pixels
 */
export function labelBox(ctx: Context2D, name: string, stroke: AnStroke, width: number, height: number) {
	const p = stroke.p
	const index = PATH_TOOLS.has(stroke.k) ? p.length - 2 : stroke.k === 'text' ? 0 : 2
	const size = Math.max(Math.round(height * 0.016), 11)
	const padding = size * 0.4
	const text = name.slice(0, 40)
	ctx.font = `600 ${size}px ${FONT_FAMILY}`
	const boxWidth = ctx.measureText(text).width + padding * 2
	const boxHeight = size + padding * 2
	const offset = Math.max(stroke.w / 1000 * height, 4) + 6
	return {
		x: Math.min(Math.max(p[index]! / COORD_MAX * width + offset, 0), width - boxWidth),
		y: Math.min(Math.max(p[index + 1]! / COORD_MAX * height + offset, 0), height - boxHeight),
		width: boxWidth,
		height: boxHeight,
		text,
		padding,
	}
}

/**
 * The author's name next to the end of a stroke being drawn
 *
 * @param ctx - Canvas context, its size is the frame's
 * @param scene - The scene, with the names
 * @param entry - The stroke
 * @param width - Frame width in pixels
 * @param height - Frame height in pixels
 * @param now - performance.now()
 */
function paintLabel(ctx: Context2D, scene: Scene, entry: SceneEntry, width: number, height: number, now: number) {
	const alpha = labelAlpha(scene, entry, now)
	if (alpha <= 0) {
		return
	}
	const { stroke } = entry
	ctx.save()
	ctx.globalAlpha = alpha
	const box = labelBox(ctx, scene.names.get(entry.author)!, stroke, width, height)
	ctx.textBaseline = 'middle'
	ctx.fillStyle = stroke.c
	ctx.beginPath()
	ctx.roundRect(box.x, box.y, box.width, box.height, box.height / 3)
	ctx.fill()
	ctx.fillStyle = isDark(stroke.c) ? '#ffffff' : '#000000'
	ctx.fillText(box.text, box.x + box.padding, box.y + box.height / 2)
	ctx.restore()
}

/** A change of the scene, as the presenter's Talk window passes it to the window over the screen */
export type SceneChange
	= { t: 'put', a: string, s: AnStroke, done: boolean, name?: string }
		| { t: 'append', a: string, id: number, p: number[], done: boolean }
		| { t: 'delete', ids: [string, number][] }
		| { t: 'move', a: string, id: number, dx: number, dy: number }
		| { t: 'style', a: string, id: number, c?: string, w?: number }
		| { t: 'numbers', on: boolean }
		| { t: 'finish', a: string }
		| { t: 'clear' }

/**
 * @param scene - The scene to change
 * @param change - The change
 */
export function applyChange(scene: Scene, change: SceneChange) {
	switch (change.t) {
		case 'put':
			if (change.name) {
				scene.names.set(change.a, change.name)
			}
			scene.put(change.a, change.s, change.done)
			break
		case 'append':
			scene.append(change.a, change.id, change.p, change.done)
			break
		case 'delete':
			for (const [author, id] of change.ids) {
				scene.delete(author, id)
			}
			break
		case 'clear':
			scene.clear()
			break
		case 'finish':
			scene.finish(change.a)
			break
		case 'move':
			scene.translate(change.a, change.id, change.dx, change.dy)
			break
		case 'style':
			scene.restyle(change.a, change.id, { c: change.c, w: change.w })
			break
		case 'numbers':
			scene.numbers = change.on
			break
	}
}
