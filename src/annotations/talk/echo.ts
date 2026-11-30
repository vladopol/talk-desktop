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
 * What the video shows is known from the presenter: it tells which own changes each frame
 * carries, and the frame shown is found by its RTP timestamp (videoSync.ts). Until the frames are
 * matched, or with a presenter that does not tell, it is reckoned by the time of the video.
 * See ANNOTATIONS.md, "Viewer side".
 */

import type { AnStroke } from '../protocol.ts'
import type { SceneEntry } from '../scene.ts'
import type { SentVersion } from './viewer.ts'

import { LIMITS, PATH_TOOLS } from '../protocol.ts'
import { labelBox, paintStroke, strokeBounds, strokeKey } from '../scene.ts'

/** How long the video takes, reckoned while its frames are not matched */
export const FALLBACK_DELAY = 800
/** Painted a bit longer than the video takes: a gap between the copies looks worse than an overlap */
const MARGIN = 200
/** Whatever the video shows or not, the own copy of a change goes after this */
export const ECHO_LIMIT = 10_000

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
 * @param shown - How many points of a path the video shows, when that is known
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
 * @param versions - How the own changes sent left a stroke, oldest first
 * @param shownN - The last own change the video shows
 * @return The index of the version the video shows, or -1 when it shows none of them yet
 */
export function shownIndex(versions: SentVersion[], shownN: number) {
	for (let i = versions.length - 1; i >= 0; i--) {
		if (versions[i]!.n <= shownN) {
			return i
		}
	}
	return -1
}

/**
 * @param a - A stroke
 * @param b - Another one
 */
export function sameStroke(a: AnStroke, b: AnStroke) {
	return a === b || (a.c === b.c && a.w === b.w && a.t === b.t && a.p.length === b.p.length && a.p.every((value, i) => value === b.p[i]))
}

/** Extra width of the cut-out around a copy of the shape, in pixels of the video: the codec blurs edges */
const CUT_MARGIN = 8
/** The name next to a copy is cut out this much wider: the presenter's system may have another font */
const LABEL_SLACK = 1.15
/** Without the frames matched, copies drawn this close to when the video should show them are cut out */
const FALLBACK_WINDOW = 250

type Canvases = {
	/** The video without the shape: kept up to date wherever no copy of the shape is */
	background: HTMLCanvasElement
	mask: HTMLCanvasElement
	scratch: HTMLCanvasElement
}

type Rect = { x: number, y: number, width: number, height: number }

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
 * pointer: one rectangle following the other. The copies the video shows are known exactly -
 * they were sent from here, and the presenter tells which of them each frame carries - so only
 * they are cut out: thin bands along their lines, filled with the video as it was there
 * without the shape. Everything else stays live video, movement under the shape included. The
 * shape as it is now goes on top. Once the video shows the shape where it was let go, the
 * cut-out goes and the video takes over.
 *
 * The author's name the presenter paints next to a stroke being drawn lags behind just the
 * same, so it is cut out with each copy. Otherwise the background would keep it, and the bands
 * would show old names along the way the shape took.
 *
 * Nothing here reads pixels: the canvases stay on the GPU, and only the area around the copies
 * is redrawn.
 */
export class ShapeCovers {
	private readonly covers = new Map<string, Canvases>()
	/** The canvases of the last cover, for the next one: they are as large as the video */
	private spare: Canvases | null = null

	constructor(
		private readonly video: HTMLVideoElement,
		/** The name of an author as the presenter shows it, or '' */
		private readonly nameOf: (author: string) => string,
	) {}

	/**
	 * A shape starts being drawn or a stroke being moved: the video has no copy of it there yet
	 *
	 * @param key - The stroke, see strokeKey
	 * @param stroke - A stroke being moved, as the video shows it now
	 */
	start(key: string, stroke?: AnStroke) {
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
			ctx.globalCompositeOperation = 'source-over'
			ctx.clearRect(0, 0, videoWidth, videoHeight)
			ctx.drawImage(this.video, 0, 0, videoWidth, videoHeight)
			if (stroke) {
				this.inpaint(canvases, stroke)
			}
		} catch {
			return
		}
		this.covers.set(key, canvases)
	}

	/**
	 * The video never showed what is under a stroke being moved: its band in the background is
	 * filled from beside it, else the cut-out would show the stroke itself where it was
	 *
	 * @param canvases - The background, and a canvas to work in
	 * @param stroke - The stroke where it is in the background
	 */
	private inpaint(canvases: Canvases, stroke: AnStroke) {
		const { background, scratch } = canvases
		const w = background.width
		const h = background.height
		const band = stroke.w / 1000 * h + CUT_MARGIN * 2
		const ctx = background.getContext('2d')!
		ctx.globalCompositeOperation = 'destination-out'
		paintStroke(ctx, { stroke: { ...stroke, w: stroke.w + CUT_MARGIN * 2 / h * 1000, c: '#000000' } }, w, h, performance.now())
		// The holes take the background shifted across them, nearest first
		const scratchCtx = scratch.getContext('2d')!
		scratchCtx.globalCompositeOperation = 'source-over'
		scratchCtx.clearRect(0, 0, w, h)
		scratchCtx.drawImage(background, 0, 0)
		ctx.globalCompositeOperation = 'destination-over'
		for (const distance of [band, band * 2]) {
			for (const [dx, dy] of [[distance, 0], [-distance, 0], [0, distance], [0, -distance]]) {
				ctx.drawImage(scratch, dx!, dy!)
			}
		}
		ctx.globalCompositeOperation = 'source-over'
	}

	/**
	 * Cut the copies of a shape the video shows out of the video
	 *
	 * @param ctx - Context of the layer, translated to the frame
	 * @param entry - The shape, as it is now
	 * @param width - Frame width on the screen
	 * @param height - Frame height on the screen
	 * @param versions - Its copies the video may still show, oldest first
	 * @param shown - The index of the one it shows (-1: none yet, it shows the first one or no
	 *                copy at all), or null when that is not known: then it is reckoned by time
	 * @param time - The time of the video, for the reckoning
	 */
	paint(ctx: CanvasRenderingContext2D, entry: SceneEntry, width: number, height: number, versions: SentVersion[], shown: number | null, time: VideoTime) {
		const cover = this.covers.get(strokeKey(entry.author, entry.stroke.id))
		if (!cover || !versions.length) {
			return
		}
		const { background, mask, scratch } = cover
		const w = mask.width
		const h = mask.height
		const now = time.now
		// The compositor may show the next frame before the video element tells about it: the
		// next copy is cut out too
		const cut = shown === null ? this.reckonShown(versions, time) : versions.slice(Math.max(shown, 0), Math.max(shown, 0) + 2)
		const name = this.nameOf(entry.author)
		const maskCtx = mask.getContext('2d')!
		const wider = (stroke: AnStroke) => ({ stroke: { ...stroke, w: stroke.w + CUT_MARGIN / h * 1000, c: '#000000' } })
		const labelOf = (stroke: AnStroke): Rect | null => {
			if (!name) {
				return null
			}
			const box = labelBox(maskCtx, name, stroke, w, h)
			return { x: box.x - CUT_MARGIN, y: box.y - CUT_MARGIN, width: box.width * LABEL_SLACK + CUT_MARGIN * 2, height: box.height + CUT_MARGIN * 2 }
		}

		// Only the area of the copies and of the shape now is redrawn
		const region = this.regionOf([...versions.map((version) => version.stroke), entry.stroke], w, h, labelOf)
		if (!region) {
			return
		}
		const { x, y, width: rw, height: rh } = region

		maskCtx.clearRect(x, y, rw, rh)
		maskCtx.fillStyle = '#000000'
		for (const version of cut) {
			paintStroke(maskCtx, wider(version.stroke), w, h, now)
			const label = labelOf(version.stroke)
			if (label) {
				maskCtx.fillRect(label.x, label.y, label.width, label.height)
			}
		}
		// Where the shape is now, the copy in the video lies under it anyway, painted on top: no
		// need to cut there. The sides a rectangle keeps while dragged stay live video.
		maskCtx.globalCompositeOperation = 'destination-out'
		paintStroke(maskCtx, wider(entry.stroke), w, h, now)
		maskCtx.globalCompositeOperation = 'source-over'

		// The background takes the video wherever no copy can be: none of those kept, with their
		// names. A copy that went into the background would show in the bands later, as stripes
		// along the way the shape took.
		const scratchCtx = scratch.getContext('2d')!
		scratchCtx.globalCompositeOperation = 'source-over'
		scratchCtx.clearRect(x, y, rw, rh)
		try {
			scratchCtx.drawImage(this.video, x, y, rw, rh, x, y, rw, rh)
		} catch {
			return
		}
		scratchCtx.globalCompositeOperation = 'destination-out'
		scratchCtx.drawImage(mask, x, y, rw, rh, x, y, rw, rh)
		scratchCtx.fillStyle = '#000000'
		for (const version of versions) {
			paintStroke(scratchCtx, wider(version.stroke), w, h, now)
			const label = labelOf(version.stroke)
			if (label) {
				scratchCtx.fillRect(label.x, label.y, label.width, label.height)
			}
		}
		background.getContext('2d')!.drawImage(scratch, x, y, rw, rh, x, y, rw, rh)

		// The bands along the copies, from the background
		scratchCtx.globalCompositeOperation = 'source-over'
		scratchCtx.clearRect(x, y, rw, rh)
		scratchCtx.drawImage(background, x, y, rw, rh, x, y, rw, rh)
		scratchCtx.globalCompositeOperation = 'destination-in'
		scratchCtx.drawImage(mask, x, y, rw, rh, x, y, rw, rh)
		scratchCtx.globalCompositeOperation = 'source-over'
		ctx.drawImage(scratch, x, y, rw, rh, x * width / w, y * height / h, rw * width / w, rh * height / h)
	}

	/**
	 * The area of some strokes with their cut margins and names, in pixels of the video
	 *
	 * @param strokes - The strokes
	 * @param w - Video width
	 * @param h - Video height
	 * @param labelOf - The cut-out of a stroke's name
	 */
	private regionOf(strokes: AnStroke[], w: number, h: number, labelOf: (stroke: AnStroke) => Rect | null): Rect | null {
		let x0 = Infinity
		let y0 = Infinity
		let x1 = -Infinity
		let y1 = -Infinity
		for (const stroke of strokes) {
			const box = strokeBounds(stroke, w / h)
			const pad = stroke.w / 1000 * h + CUT_MARGIN + 2
			x0 = Math.min(x0, box.x0 * w - pad)
			y0 = Math.min(y0, box.y0 * h - pad)
			x1 = Math.max(x1, box.x1 * w + pad)
			y1 = Math.max(y1, box.y1 * h + pad)
			const label = labelOf(stroke)
			if (label) {
				x0 = Math.min(x0, label.x)
				y0 = Math.min(y0, label.y)
				x1 = Math.max(x1, label.x + label.width)
				y1 = Math.max(y1, label.y + label.height)
			}
		}
		const x = Math.max(Math.floor(x0), 0)
		const y = Math.max(Math.floor(y0), 0)
		const width = Math.min(Math.ceil(x1), w) - x
		const height = Math.min(Math.ceil(y1), h) - y
		return width > 0 && height > 0 ? { x, y, width, height } : null
	}

	/**
	 * The copies the video should be showing, by time, with their neighbours: the next frame
	 * may already show the next copy
	 *
	 * @param versions - The copies
	 * @param time - The time of the video
	 */
	private reckonShown(versions: SentVersion[], time: VideoTime) {
		const expected = Math.min(time.clock, time.now) - time.delay
		const found = new Set<number>()
		versions.forEach((version, index) => {
			if (Math.abs(version.at - expected) <= FALLBACK_WINDOW) {
				found.add(index)
			}
		})
		// The one the video showed while the pointer stood still
		const before = versions.findLastIndex((version) => version.at <= expected)
		found.add(Math.max(before, 0))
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
		this.spare = cover
	}

	clear() {
		this.covers.clear()
		this.spare = null
	}
}
