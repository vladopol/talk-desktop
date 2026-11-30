/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The drawer's own strokes over the video. The video shows them after the round trip through
 * the presenter and the encoder; drawing without seeing the line is not possible, so the
 * newest part is painted over the video - and only that part: what the video shows already is
 * left to it, or the line would be there twice, one copy a little behind the other.
 * See ANNOTATIONS.md, "Viewer side".
 */

import type { SceneEntry } from '../scene.ts'

import { COORD_MAX, PATH_TOOLS } from '../protocol.ts'
import { hitsStroke, paintStroke, strokeKey } from '../scene.ts'

/** How long the video takes, before anything is measured */
const DEFAULT_DELAY = 600
const MIN_DELAY = 100
const MAX_DELAY = 3000
/** Painted a bit longer than the video takes: a gap between the copies looks worse than an overlap */
const MARGIN = 200
/** Probes of the delay are this far apart at least: each one reads pixels of the video */
const PROBE_INTERVAL = 2000
/** How many measurements the delay is taken from */
const MEASUREMENTS = 5
/** A probe the video never confirms is given up after this */
const PROBE_TIMEOUT = 3000
/** Copies drawn this long before the video's delay are still looked for in it */
const CUT_SLACK = 500
/** Width of the small copy of the video the copies are looked for in */
const DETECT_WIDTH = 640
/** Points looked at along a copy */
const DETECT_POINTS = 16
/** Colour distance under which a pixel of the video counts as the stroke */
const MATCH_DISTANCE = 80
/** The background under a probe must differ this much from the stroke, or it proves nothing */
const CONTRAST_DISTANCE = 140

/**
 * Whether the video may still show a change made at a time
 *
 * @param at - performance.now() of the change
 * @param now - performance.now()
 * @param delay - How long the video takes, in ms
 */
export const isNewerThanVideo = (at: number, now: number, delay: number) => now - at <= delay + MARGIN

/**
 * The part of an own stroke the video does not show yet, or null when it shows all of it
 *
 * @param entry - An own stroke
 * @param now - performance.now()
 * @param delay - How long the video takes, in ms
 */
export function echoPart(entry: SceneEntry, now: number, delay: number): Pick<SceneEntry, 'stroke' | 'times'> | null {
	const shownBefore = now - delay - MARGIN
	if (!PATH_TOOLS.has(entry.stroke.k) || !entry.times) {
		// A shape goes into the video when it is let go, text when it is placed
		return !entry.done || entry.changedAt > shownBefore ? entry : null
	}
	const times = entry.times
	let first = times.length
	while (first > 0 && times[first - 1]! > shownBefore) {
		first--
	}
	if (first === times.length) {
		return null
	}
	// From the last point the video shows, so that the two parts join
	const from = Math.max(first - 1, 0)
	return from === 0 ? entry : { stroke: { ...entry.stroke, p: entry.stroke.p.slice(from * 2) }, times: times.slice(from) }
}

type Probe = { x: number, y: number, color: [number, number, number], at: number }

/**
 * Measures how long the video takes to show an own stroke: the colour of the video under a new
 * point of it is watched until it turns into the stroke's colour
 */
export class VideoDelay {
	delay = DEFAULT_DELAY
	private probe: Probe | null = null
	/** The last measurements: the delay is the longest of them, see check */
	private readonly measured: number[] = []
	/** When the last probe started: one at a time, and not more often than PROBE_INTERVAL */
	private lastProbe = -Infinity
	private readonly canvas = document.createElement('canvas')
	private readonly ctx: CanvasRenderingContext2D | null
	private frameCallback: number | null = null

	constructor(private readonly video: HTMLVideoElement) {
		this.canvas.width = 3
		this.canvas.height = 3
		// Not willReadFrequently: such a canvas lives in memory, and drawing the video into it
		// copies the whole frame out of the GPU on every read. Here only 3×3 pixels come back.
		this.ctx = this.canvas.getContext('2d')
	}

	destroy() {
		this.stopWatching()
		this.probe = null
	}

	/**
	 * A point was just drawn: watch for it, unless a point is watched already
	 *
	 * @param entry - The own stroke it belongs to
	 */
	offer(entry: SceneEntry) {
		const { stroke } = entry
		// The highlighter is translucent: its colour in the video is not its own. The head of a
		// laser is at full colour.
		if (this.probe || (stroke.k !== 'pen' && stroke.k !== 'laser') || stroke.p.length < 2) {
			return
		}
		const now = performance.now()
		if (now - this.lastProbe < PROBE_INTERVAL) {
			return
		}
		this.lastProbe = now
		const x = stroke.p[stroke.p.length - 2]! / COORD_MAX
		const y = stroke.p[stroke.p.length - 1]! / COORD_MAX
		const color = hexToRgb(stroke.c)
		const background = this.sample(x, y, color)
		if (!background || distance(background, color) < CONTRAST_DISTANCE) {
			return
		}
		this.probe = { x, y, color, at: performance.now() }
		this.watch()
	}

	private watch() {
		if (this.frameCallback !== null) {
			return
		}
		this.frameCallback = this.video.requestVideoFrameCallback(() => {
			this.frameCallback = null
			this.check()
		})
	}

	private stopWatching() {
		if (this.frameCallback !== null) {
			this.video.cancelVideoFrameCallback(this.frameCallback)
			this.frameCallback = null
		}
	}

	/**
	 * A new frame of the video is shown: is the probe in it?
	 */
	private check() {
		const probe = this.probe
		if (!probe) {
			return
		}
		const now = performance.now()
		const pixel = this.sample(probe.x, probe.y, probe.color)
		if (pixel && distance(pixel, probe.color) < MATCH_DISTANCE) {
			this.measured.push(Math.min(Math.max(now - probe.at, MIN_DELAY), MAX_DELAY))
			this.measured.splice(0, this.measured.length - MEASUREMENTS)
			// The longest of the last ones: a delay taken too long only lets the own copy and the
			// video overlap where they are the same; too short, it leaves a gap between them, and
			// the video fills it in later - a piece of line appearing on its own
			this.delay = Math.max(...this.measured)
			this.probe = null
			return
		}
		if (now - probe.at > PROBE_TIMEOUT) {
			this.probe = null
			return
		}
		this.watch()
	}

	/**
	 * The pixel of the video around a point that is closest to a colour: a thin line may fall
	 * between pixels of a scaled frame
	 *
	 * @param x - 0…1 across the frame
	 * @param y - 0…1 down the frame
	 * @param color - The colour looked for
	 */
	private sample(x: number, y: number, color: [number, number, number]): [number, number, number] | null {
		const { videoWidth, videoHeight } = this.video
		if (!this.ctx || !videoWidth || !videoHeight) {
			return null
		}
		try {
			this.ctx.drawImage(this.video, Math.round(x * videoWidth) - 1, Math.round(y * videoHeight) - 1, 3, 3, 0, 0, 3, 3)
			const data = this.ctx.getImageData(0, 0, 3, 3).data
			let best: [number, number, number] | null = null
			for (let i = 0; i < data.length; i += 4) {
				const pixel: [number, number, number] = [data[i]!, data[i + 1]!, data[i + 2]!]
				if (!best || distance(pixel, color) < distance(best, color)) {
					best = pixel
				}
			}
			return best
		} catch {
			return null
		}
	}
}

/**
 * Points along the line of a shape, in 0…1 of the frame
 *
 * @param p - Its two points
 * @param tool - Its tool
 */
function outlinePoints(p: number[], tool: SceneEntry['stroke']['k']): [number, number][] {
	if (tool === 'text') {
		// Where the glyphs are is not known here: found by time instead
		return []
	}
	if (PATH_TOOLS.has(tool)) {
		const count = p.length / 2
		return Array.from({ length: Math.min(DETECT_POINTS, count) }, (_, i) => {
			const index = Math.floor((i + 0.5) * count / Math.min(DETECT_POINTS, count))
			return [p[index * 2]! / COORD_MAX, p[index * 2 + 1]! / COORD_MAX] as [number, number]
		})
	}
	const [ax, ay, bx, by] = [p[0]! / COORD_MAX, p[1]! / COORD_MAX, p[2]! / COORD_MAX, p[3]! / COORD_MAX]
	const points: [number, number][] = []
	for (let i = 0; i < DETECT_POINTS; i++) {
		const t = (i + 0.5) / DETECT_POINTS
		if (tool === 'rect') {
			// Around the four sides
			const side = Math.floor(t * 4)
			const u = t * 4 - side
			points.push(side === 0 ? [ax + (bx - ax) * u, ay] : side === 1 ? [bx, ay + (by - ay) * u] : side === 2 ? [bx - (bx - ax) * u, by] : [ax, by - (by - ay) * u])
		} else if (tool === 'ellipse') {
			const angle = t * Math.PI * 2
			points.push([(ax + bx) / 2 + Math.cos(angle) * (bx - ax) / 2, (ay + by) / 2 + Math.sin(angle) * (by - ay) / 2])
		} else {
			// A line or an arrow, short of the head
			points.push([ax + (bx - ax) * t * 0.9, ay + (by - ay) * t * 0.9])
		}
	}
	return points
}

/**
 * Whether a pixel near a point of the small copy of the frame has a colour
 *
 * @param data - RGBA of the small copy
 * @param width - Its width
 * @param height - Its height
 * @param x - 0…1
 * @param y - 0…1
 * @param color - The colour
 */
function matchesAround(data: Uint8ClampedArray, width: number, height: number, x: number, y: number, color: [number, number, number]) {
	const cx = Math.round(x * width)
	const cy = Math.round(y * height)
	for (let dy = -1; dy <= 1; dy++) {
		for (let dx = -1; dx <= 1; dx++) {
			const px = cx + dx
			const py = cy + dy
			if (px < 0 || py < 0 || px >= width || py >= height) {
				continue
			}
			const i = (py * width + px) * 4
			if (distance([data[i]!, data[i + 1]!, data[i + 2]!], color) < MATCH_DISTANCE) {
				return true
			}
		}
	}
	return false
}

/**
 * @param color - #rrggbb
 */
function hexToRgb(color: string): [number, number, number] {
	const value = parseInt(color.slice(1), 16)
	return [value >> 16, (value >> 8) & 0xff, value & 0xff]
}

/**
 * @param a - A colour
 * @param b - Another one
 */
function distance(a: [number, number, number], b: [number, number, number]) {
	return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/** Extra width of the cut-out around a copy of the shape, in pixels of the video: the codec blurs edges */
const CUT_MARGIN = 8

type Cover = {
	/** The video without the shape: kept up to date wherever no copy of the shape is */
	background: HTMLCanvasElement
	mask: HTMLCanvasElement
	scratch: HTMLCanvasElement
	/** A small copy of the video, read on the CPU */
	detect: HTMLCanvasElement
	/** Every position of the shape while it was dragged, with when it was drawn */
	versions: { p: number[], at: number }[]
}

/**
 * @param width - Pixels
 * @param height - Pixels
 */
function makeCanvas(width: number, height: number) {
	const canvas = document.createElement('canvas')
	canvas.width = width
	canvas.height = height
	return canvas
}

/**
 * While a shape is drawn or any stroke is moved, the video shows it a moment behind the pointer: one rectangle
 * following the other. The copies the video may be showing are known exactly - they were drawn
 * here - so only they are cut out: thin bands along their lines, filled with the video as it
 * was there without the shape. Everything else stays live video, movement under the shape
 * included. The shape as it is now goes on top. Once the video shows the shape where it was let
 * go, the cut-out goes and the video takes over.
 */
export class ShapeCovers {
	private readonly covers = new Map<string, Cover>()

	constructor(private readonly video: HTMLVideoElement) {}

	/**
	 * A shape starts being drawn or a stroke being moved: the video has no copy of it there yet
	 *
	 * @param key - The stroke, see strokeKey
	 */
	start(key: string) {
		const { videoWidth, videoHeight } = this.video
		if (!videoWidth || !videoHeight) {
			return
		}
		const background = makeCanvas(videoWidth, videoHeight)
		try {
			background.getContext('2d')!.drawImage(this.video, 0, 0, videoWidth, videoHeight)
		} catch {
			return
		}
		const detect = makeCanvas(DETECT_WIDTH, Math.round(DETECT_WIDTH * videoHeight / videoWidth))
		this.covers.set(key, { background, mask: makeCanvas(videoWidth, videoHeight), scratch: makeCanvas(videoWidth, videoHeight), detect, versions: [] })
	}

	/**
	 * Cut the copies of a shape the video may be showing out of the video
	 *
	 * @param ctx - Context of the layer, translated to the frame
	 * @param entry - The own shape
	 * @param width - Frame width on the screen
	 * @param height - Frame height on the screen
	 * @param delay - How long the video takes, in ms
	 */
	paint(ctx: CanvasRenderingContext2D, entry: SceneEntry, width: number, height: number, delay: number) {
		const cover = this.covers.get(strokeKey(entry.author, entry.stroke.id))
		if (!cover) {
			return
		}
		const now = performance.now()
		const last = cover.versions[cover.versions.length - 1]
		if (!last || last.p.join() !== entry.stroke.p.join()) {
			cover.versions.push({ p: entry.stroke.p, at: now })
		}

		// Copies older than the video's delay plus some slack are not in it any more
		const since = now - delay - MARGIN - CUT_SLACK
		let first = cover.versions.findIndex((version) => version.at >= since)
		first = first === -1 ? cover.versions.length - 1 : Math.max(first - 1, 0)
		cover.versions.splice(0, first)
		const shown = this.findShown(cover, entry, now - delay)

		const { background, mask, scratch } = cover
		const w = mask.width
		const h = mask.height
		const maskCtx = mask.getContext('2d')!
		maskCtx.clearRect(0, 0, w, h)
		const wider = entry.stroke.w + CUT_MARGIN / h * 1000
		for (const version of shown) {
			paintStroke(maskCtx, { stroke: { ...entry.stroke, p: version.p, w: wider, c: '#000000' } }, w, h, now)
		}
		// Where the shape is now, the copy in the video lies under it anyway, painted on top: no
		// need to cut there. The sides a rectangle keeps while dragged stay live video.
		// As wide as the cut: narrower, the sides kept while dragging would show stale slivers
		// along them; this way at most the end of another copy shows a pixel or two at a corner
		maskCtx.globalCompositeOperation = 'destination-out'
		paintStroke(maskCtx, { stroke: { ...entry.stroke, w: wider, c: '#000000' } }, w, h, now)
		maskCtx.globalCompositeOperation = 'source-over'

		// The background takes the video wherever no copy can be
		const scratchCtx = scratch.getContext('2d')!
		scratchCtx.globalCompositeOperation = 'source-over'
		scratchCtx.clearRect(0, 0, w, h)
		try {
			scratchCtx.drawImage(this.video, 0, 0, w, h)
		} catch {
			return
		}
		scratchCtx.globalCompositeOperation = 'destination-out'
		scratchCtx.drawImage(mask, 0, 0)
		background.getContext('2d')!.drawImage(scratch, 0, 0)

		// The bands along the copies, from the background
		scratchCtx.globalCompositeOperation = 'source-over'
		scratchCtx.clearRect(0, 0, w, h)
		scratchCtx.drawImage(background, 0, 0)
		scratchCtx.globalCompositeOperation = 'destination-in'
		scratchCtx.drawImage(mask, 0, 0)
		scratchCtx.globalCompositeOperation = 'source-over'
		ctx.drawImage(scratch, 0, 0, w, h, 0, 0, width, height)
	}

	/**
	 * The copies of the shape the video shows now. Each copy is looked for along its line, at
	 * points no other copy passes through, in a small copy of the current frame. When none is
	 * found - the background has the shape's colour, or the frame is too blurred - the copies
	 * around the time the video should be showing are taken.
	 *
	 * @param cover - The cover
	 * @param entry - The shape
	 * @param expected - When the copy the video should show was drawn
	 */
	private findShown(cover: Cover, entry: SceneEntry, expected: number) {
		const { versions, detect } = cover
		// Not willReadFrequently, see VideoDelay; and only the part of the frame the copies are in
		const ctx = detect.getContext('2d')!
		let data: Uint8ClampedArray | null = null
		const box = { x0: 1, y0: 1, x1: 0, y1: 0 }
		for (const version of versions) {
			for (let i = 0; i + 1 < version.p.length; i += 2) {
				box.x0 = Math.min(box.x0, version.p[i]! / COORD_MAX)
				box.x1 = Math.max(box.x1, version.p[i]! / COORD_MAX)
				box.y0 = Math.min(box.y0, version.p[i + 1]! / COORD_MAX)
				box.y1 = Math.max(box.y1, version.p[i + 1]! / COORD_MAX)
			}
		}
		try {
			ctx.drawImage(this.video, 0, 0, detect.width, detect.height)
			// The whole small frame is read as one array, but only rows and columns that can hold a
			// copy are filled from the GPU
			const left = Math.max(Math.floor(box.x0 * detect.width) - 4, 0)
			const top = Math.max(Math.floor(box.y0 * detect.height) - 4, 0)
			const right = Math.min(Math.ceil(box.x1 * detect.width) + 4, detect.width)
			const bottom = Math.min(Math.ceil(box.y1 * detect.height) + 4, detect.height)
			if (right > left && bottom > top) {
				const part = ctx.getImageData(left, top, right - left, bottom - top)
				data = new Uint8ClampedArray(detect.width * detect.height * 4)
				for (let row = 0; row < part.height; row++) {
					data.set(part.data.subarray(row * part.width * 4, (row + 1) * part.width * 4), ((top + row) * detect.width + left) * 4)
				}
			}
		} catch {
			// Taken by time below
		}
		const color = hexToRgb(entry.stroke.c)
		const aspect = detect.width / detect.height
		// Two pixels of the small copy around a line
		const tolerance = 2 / detect.height
		const found = new Set<number>()
		if (data) {
			versions.forEach((version, index) => {
				const stroke = { ...entry.stroke, p: version.p }
				let checked = 0
				let matched = 0
				for (const [x, y] of outlinePoints(stroke.p, stroke.k)) {
					const others = versions.some((other, i) => i !== index && hitsStroke({ ...entry.stroke, p: other.p }, x, y, aspect, tolerance * 2))
					if (others) {
						continue
					}
					checked++
					if (matchesAround(data!, detect.width, detect.height, x, y, color)) {
						matched++
					}
				}
				if (checked >= 3 && matched / checked >= 0.5) {
					found.add(index)
				}
			})
		}
		if (!found.size) {
			versions.forEach((version, index) => {
				if (Math.abs(version.at - expected) <= 250) {
					found.add(index)
				}
			})
			// The one the video showed while the pointer stood still
			const before = versions.findLastIndex((version) => version.at <= expected)
			if (before !== -1) {
				found.add(before)
			}
		}
		// And their neighbours: the next frame may already show the next copy
		const withNeighbours = new Set<number>()
		for (const index of found) {
			for (const i of [index - 1, index, index + 1]) {
				if (i >= 0 && i < versions.length) {
					withNeighbours.add(i)
				}
			}
		}
		return [...withNeighbours].map((index) => versions[index]!)
	}

	/**
	 * @param key - The stroke the video shows where it is now, see strokeKey
	 */
	drop(key: string) {
		this.covers.delete(key)
	}

	clear() {
		this.covers.clear()
	}
}
