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

/** How long the video takes, before anything is measured */
const DEFAULT_DELAY = 600
const MIN_DELAY = 100
const MAX_DELAY = 3000
/** Painted a bit longer than the video takes: a gap between the copies looks worse than an overlap */
const MARGIN = 120
/** A probe the video never confirms is given up after this */
const PROBE_TIMEOUT = 3000
/** Colour distance under which a pixel of the video counts as the stroke */
const MATCH_DISTANCE = 80
/** The background under a probe must differ this much from the stroke, or it proves nothing */
const CONTRAST_DISTANCE = 140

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
	private readonly canvas = document.createElement('canvas')
	private readonly ctx: CanvasRenderingContext2D | null
	private frameCallback: number | null = null

	constructor(private readonly video: HTMLVideoElement) {
		this.canvas.width = 3
		this.canvas.height = 3
		this.ctx = this.canvas.getContext('2d', { willReadFrequently: true })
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
		// The highlighter is translucent and the laser fades: their colour in the video is not theirs
		if (this.probe || stroke.k !== 'pen' || stroke.p.length < 2) {
			return
		}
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
			const measured = Math.min(Math.max(now - probe.at, MIN_DELAY), MAX_DELAY)
			// Follows a change within a few strokes, without jumping on a single late frame
			this.delay = Math.round(this.delay * 0.6 + measured * 0.4)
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

type Cover = { image: HTMLCanvasElement, x0: number, y0: number, x1: number, y1: number }

/**
 * While a shape is dragged, the video shows it a moment behind the pointer: one rectangle
 * following the other. The area the shape has covered so far is painted over with how the video
 * looked when the drag started, and the shape as it is now goes on top. Once the video shows the
 * shape where it was let go, the cover goes and the video takes over.
 */
export class ShapeCovers {
	private readonly covers = new Map<number, Cover>()

	constructor(private readonly video: HTMLVideoElement) {}

	/**
	 * A shape starts being dragged: remember how the video looks now
	 *
	 * @param id - Its stroke id
	 */
	start(id: number) {
		const { videoWidth, videoHeight } = this.video
		if (!videoWidth || !videoHeight) {
			return
		}
		const image = document.createElement('canvas')
		image.width = videoWidth
		image.height = videoHeight
		try {
			image.getContext('2d')!.drawImage(this.video, 0, 0)
		} catch {
			return
		}
		this.covers.set(id, { image, x0: 1, y0: 1, x1: 0, y1: 0 })
	}

	/**
	 * Paint the cover of a shape, grown by where the shape is now
	 *
	 * @param ctx - Context of the layer, translated to the frame
	 * @param entry - The own shape
	 * @param width - Frame width on the screen
	 * @param height - Frame height on the screen
	 */
	paint(ctx: CanvasRenderingContext2D, entry: SceneEntry, width: number, height: number) {
		const cover = this.covers.get(entry.stroke.id)
		if (!cover) {
			return
		}
		const p = entry.stroke.p
		for (let i = 0; i + 1 < p.length; i += 2) {
			cover.x0 = Math.min(cover.x0, p[i]! / COORD_MAX)
			cover.x1 = Math.max(cover.x1, p[i]! / COORD_MAX)
			cover.y0 = Math.min(cover.y0, p[i + 1]! / COORD_MAX)
			cover.y1 = Math.max(cover.y1, p[i + 1]! / COORD_MAX)
		}
		// The line and an arrowhead reach beyond the points
		const lineWidth = entry.stroke.w / 1000 * height
		const margin = Math.max(lineWidth * 4, height * 0.012) + lineWidth + 2
		const left = Math.max(cover.x0 * width - margin, 0)
		const top = Math.max(cover.y0 * height - margin, 0)
		const right = Math.min(cover.x1 * width + margin, width)
		const bottom = Math.min(cover.y1 * height + margin, height)
		if (right <= left || bottom <= top) {
			return
		}
		const sx = cover.image.width / width
		const sy = cover.image.height / height
		ctx.drawImage(cover.image, left * sx, top * sy, (right - left) * sx, (bottom - top) * sy, left, top, right - left, bottom - top)
	}

	/**
	 * @param id - The shape the video shows now
	 */
	drop(id: number) {
		this.covers.delete(id)
	}

	clear() {
		this.covers.clear()
	}
}
