/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The drawer's own strokes over the video. The video shows them after the round trip through
 * the presenter and the encoder; drawing without seeing the line is not possible, so the
 * newest part is painted over the video - and only that part: what the video shows already is
 * left to it, or the line would be there twice, one copy a little behind the other.
 *
 * What the video shows is found in its frames where it can be (a pen or laser line, see
 * VideoTap.follow), otherwise it is reckoned by the time of the video: how long it takes, from
 * the time of its newest frame. A video that stands still for seconds, as it does when the
 * presenter's computer cannot keep up, takes nothing over meanwhile.
 * See ANNOTATIONS.md, "Viewer side".
 */

import type { SceneEntry } from '../scene.ts'
import type { VideoTap } from './videoTap.ts'

import { COORD_MAX, LIMITS, PATH_TOOLS } from '../protocol.ts'
import { labelBox, paintStroke, strokeKey } from '../scene.ts'
import { hexToRgb } from './videoTap.ts'

/** How long the video takes, before anything is measured */
const DEFAULT_DELAY = 600
const MIN_DELAY = 100
const MAX_DELAY = 3000
/** Painted a bit longer than the video takes: a gap between the copies looks worse than an overlap */
const MARGIN = 200
/**
 * Probes of the delay are this far apart at least. They cost nothing here (see videoTap.ts), so
 * the delay follows the call closely.
 */
const PROBE_INTERVAL = 250
/** How many measurements the delay is taken from */
const MEASUREMENTS = 5
/** Copies drawn this long before the video's delay are still looked for in it */
const CUT_SLACK = 500
/** Whatever the video shows or not, the own copy of a change goes after this */
const ECHO_LIMIT = 10_000
/** The tools whose lines are followed in the video: the highlighter is translucent, its colour there is not its own */
export const FOLLOWED_TOOLS: ReadonlySet<string> = new Set(['pen', 'laser'])

/** When the video shows a change, reckoned by time */
export type VideoTime = {
	/** performance.now() */
	now: number
	/** performance.now() of the newest frame the video showed */
	clock: number
	/** How long the video takes, in ms */
	delay: number
}

/**
 * Whether the video may still not show a change made at a time
 *
 * @param at - performance.now() of the change
 * @param time - The time of the video
 */
export const isNewerThanVideo = (at: number, time: VideoTime) => Math.min(time.clock, time.now) - at <= time.delay + MARGIN && time.now - at < ECHO_LIMIT

/**
 * The part of an own stroke the video does not show yet, or null when it shows all of it
 *
 * @param entry - An own stroke
 * @param time - The time of the video
 * @param shown - How many points of a path the video shows, when they are followed in it
 */
export function echoPart(entry: SceneEntry, time: VideoTime, shown?: number): Pick<SceneEntry, 'stroke' | 'times'> | null {
	if (!PATH_TOOLS.has(entry.stroke.k) || !entry.times) {
		// A shape goes into the video when it is let go, text when it is placed
		return !entry.done || isNewerThanVideo(entry.changedAt, time) ? entry : null
	}
	const times = entry.times
	let first = times.length
	if (shown === undefined) {
		while (first > 0 && isNewerThanVideo(times[first - 1]!, time)) {
			first--
		}
	} else {
		first = Math.min(shown, times.length)
	}
	// Not waited for any longer: a laser's points are gone after their trail anyway
	const limit = entry.stroke.k === 'laser' ? LIMITS.LASER_TRAIL : ECHO_LIMIT
	while (first < times.length && time.now - times[first]! >= limit) {
		first++
	}
	if (first === times.length) {
		return null
	}
	// From the last point the video shows, so that the two parts join
	const from = Math.max(first - 1, 0)
	return from === 0 ? entry : { stroke: { ...entry.stroke, p: entry.stroke.p.slice(from * 2) }, times: times.slice(from) }
}

/**
 * Measures how long the video takes to show an own stroke: the colour of the video under a new
 * point of it is watched until it turns into the stroke's colour. The pixels are read by the
 * worker of the VideoTap, never here.
 */
export class VideoDelay {
	delay = DEFAULT_DELAY
	private probing = false
	/** The last measurements: the delay is the longest of them, see measured */
	private readonly measurements: number[] = []
	/** When the last probe started */
	private lastProbe = -Infinity
	/** The last shape offered: only its first corner is probed, when it starts */
	private lastShape: SceneEntry | null = null

	constructor(private readonly tap: VideoTap) {}

	/**
	 * A point was just drawn: watch for it, unless a point is watched already
	 *
	 * @param entry - The own stroke it belongs to
	 */
	offer(entry: SceneEntry) {
		const { stroke } = entry
		let x: number
		let y: number
		if (stroke.k === 'pen' || stroke.k === 'laser') {
			// The highlighter is translucent: its colour in the video is not its own. The head of a
			// laser is at full colour.
			if (stroke.p.length < 2) {
				return
			}
			x = stroke.p[stroke.p.length - 2]!
			y = stroke.p[stroke.p.length - 1]!
		} else if (stroke.k === 'rect' || stroke.k === 'line' || stroke.k === 'arrow') {
			// The corner a shape is dragged from stays where it is: the video has it from the
			// first part of the shape on
			const first = this.lastShape?.author !== entry.author || this.lastShape.stroke.id !== stroke.id
			this.lastShape = entry
			if (!first) {
				return
			}
			x = stroke.p[0]!
			y = stroke.p[1]!
		} else {
			return
		}
		const now = performance.now()
		if (this.probing || now - this.lastProbe < PROBE_INTERVAL) {
			return
		}
		this.probing = true
		this.lastProbe = now
		this.tap.probe(x / COORD_MAX, y / COORD_MAX, hexToRgb(stroke.c), now).then((at) => {
			this.probing = false
			if (at !== null) {
				this.measured(at - now)
			}
		})
	}

	/**
	 * @param delay - How long the video took to show a point
	 */
	private measured(delay: number) {
		this.measurements.push(Math.min(Math.max(delay, MIN_DELAY), MAX_DELAY))
		this.measurements.splice(0, this.measurements.length - MEASUREMENTS)
		// The longest of the last ones: a delay taken too long only lets the own copy and the
		// video overlap where they are the same; too short, it leaves a gap between them, and the
		// video fills it in later - a piece of line appearing on its own
		this.delay = Math.max(...this.measurements)
	}
}

/**
 * Whether two positions of a stroke are the same. A shape gets a new array on every pointer
 * move, also when it lands on the same spot.
 *
 * @param a - Points
 * @param b - Other points
 */
function samePoints(a: number[], b: number[]) {
	return a === b || (a.length === b.length && a.length <= 4 && a.every((value, i) => value === b[i]))
}

/** Extra width of the cut-out around a copy of the shape, in pixels of the video: the codec blurs edges */
const CUT_MARGIN = 8
/** The name next to a copy is cut out this much wider: the presenter's system may have another font */
const LABEL_SLACK = 1.15

type Canvases = {
	/** The video without the shape: kept up to date wherever no copy of the shape is */
	background: HTMLCanvasElement
	mask: HTMLCanvasElement
	scratch: HTMLCanvasElement
}

type Cover = Canvases & {
	/** Every position of the shape while it was dragged, with when it was drawn */
	versions: { id: number, p: number[], at: number }[]
	nextId: number
	/** Whether the worker of the VideoTap looks for the copies */
	tapped: boolean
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
 * While a shape is drawn or any stroke is moved, the video shows it a moment behind the
 * pointer: one rectangle following the other. The copies the video may be showing are known
 * exactly - they were drawn here - so only they are cut out: thin bands along their lines,
 * filled with the video as it was there without the shape. Everything else stays live video,
 * movement under the shape included. The shape as it is now goes on top. Once the video shows
 * the shape where it was let go, the cut-out goes and the video takes over.
 *
 * The author's name the presenter paints next to a stroke being drawn lags behind just the
 * same, so it is cut out with each copy. Otherwise the background would keep it, and the bands
 * would show old names along the way the shape took.
 *
 * Nothing here reads pixels: the canvases stay on the GPU. Which copies a frame shows is found
 * by the worker of the VideoTap.
 */
export class ShapeCovers {
	private readonly covers = new Map<string, Cover>()
	/** The canvases of the last cover, for the next one: they are as large as the video */
	private spare: Canvases | null = null

	constructor(
		private readonly video: HTMLVideoElement,
		private readonly tap: VideoTap,
		/** The name of an author as the presenter shows it, or '' */
		private readonly nameOf: (author: string) => string,
	) {}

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
		this.drop(key)
		const spare = this.spare?.mask.width === videoWidth && this.spare.mask.height === videoHeight ? this.spare : null
		this.spare = null
		const canvases = spare ?? { background: makeCanvas(videoWidth, videoHeight), mask: makeCanvas(videoWidth, videoHeight), scratch: makeCanvas(videoWidth, videoHeight) }
		try {
			const ctx = canvases.background.getContext('2d')!
			ctx.clearRect(0, 0, videoWidth, videoHeight)
			ctx.drawImage(this.video, 0, 0, videoWidth, videoHeight)
		} catch {
			return
		}
		this.covers.set(key, { ...canvases, versions: [], nextId: 1, tapped: false })
	}

	/**
	 * Cut the copies of a shape the video may be showing out of the video
	 *
	 * @param ctx - Context of the layer, translated to the frame
	 * @param entry - The own shape
	 * @param width - Frame width on the screen
	 * @param height - Frame height on the screen
	 * @param time - The time of the video
	 */
	paint(ctx: CanvasRenderingContext2D, entry: SceneEntry, width: number, height: number, time: VideoTime) {
		const key = strokeKey(entry.author, entry.stroke.id)
		const cover = this.covers.get(key)
		if (!cover) {
			return
		}
		if (!cover.tapped) {
			cover.tapped = true
			this.tap.cover(key, hexToRgb(entry.stroke.c))
		}
		const { now, delay } = time
		// What the video shows is reckoned from its newest frame: while it stands still, the
		// copies it showed then are still there
		const clock = Math.min(time.clock, now)
		const last = cover.versions[cover.versions.length - 1]
		if (!last || !samePoints(last.p, entry.stroke.p)) {
			const id = cover.nextId++
			cover.versions.push({ id, p: entry.stroke.p, at: now })
			this.tap.version(key, id, entry.stroke)
		}

		// Copies older than the video's delay plus some slack are not in it any more
		const since = clock - delay - MARGIN - CUT_SLACK
		let first = cover.versions.findIndex((version) => version.at >= since)
		first = first === -1 ? cover.versions.length - 1 : Math.max(first - 1, 0)
		if (first > 0) {
			cover.versions.splice(0, first)
			this.tap.forget(key, cover.versions[0]!.id)
		}
		const shown = this.findShown(cover, key, clock - delay)

		const { background, mask, scratch } = cover
		const w = mask.width
		const h = mask.height
		const maskCtx = mask.getContext('2d')!
		maskCtx.clearRect(0, 0, w, h)
		const wider = entry.stroke.w + CUT_MARGIN / h * 1000
		const name = this.nameOf(entry.author)
		maskCtx.fillStyle = '#000000'
		for (const version of shown) {
			paintStroke(maskCtx, { stroke: { ...entry.stroke, p: version.p, w: wider, c: '#000000' } }, w, h, now)
			if (name) {
				const box = labelBox(maskCtx, name, { ...entry.stroke, p: version.p }, w, h)
				maskCtx.fillRect(box.x - CUT_MARGIN, box.y - CUT_MARGIN, box.width * LABEL_SLACK + CUT_MARGIN * 2, box.height + CUT_MARGIN * 2)
			}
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
		// Nor where any copy may be, with its name: the copies the video shows are not always
		// found, and it shows positions between the ones kept here too. A copy that went into the
		// background would show in the bands later, as stripes along the way it took.
		scratchCtx.fillStyle = '#000000'
		for (const version of cover.versions) {
			paintStroke(scratchCtx, { stroke: { ...entry.stroke, p: version.p, w: wider, c: '#000000' } }, w, h, now)
			if (name) {
				const box = labelBox(scratchCtx, name, { ...entry.stroke, p: version.p }, w, h)
				scratchCtx.fillRect(box.x - CUT_MARGIN, box.y - CUT_MARGIN, box.width * LABEL_SLACK + CUT_MARGIN * 2, box.height + CUT_MARGIN * 2)
			}
		}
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
	 * The copies of the shape the video shows now, as the worker found them in the newest frame.
	 * When it found none - the background has the shape's colour, the frame is too blurred, or
	 * no frame came yet - the copies around the time the video should be showing are taken.
	 *
	 * @param cover - The cover
	 * @param key - The stroke
	 * @param expected - When the copy the video should show was drawn
	 */
	private findShown(cover: Cover, key: string, expected: number) {
		const { versions } = cover
		const found = new Set<number>()
		const ids = this.tap.found.get(key)
		if (ids?.size) {
			versions.forEach((version, index) => {
				if (ids.has(version.id)) {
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
		const cover = this.covers.get(key)
		if (!cover) {
			return
		}
		this.covers.delete(key)
		this.spare = { background: cover.background, mask: cover.mask, scratch: cover.scratch }
		if (cover.tapped) {
			this.tap.uncover(key)
		}
	}

	clear() {
		for (const key of [...this.covers.keys()]) {
			this.drop(key)
		}
		this.spare = null
	}
}
