/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * Reads the pixels of the screen share the drawer sees, off the main thread: see videoTap.ts.
 * Gets every decoded frame of a clone of the video's track, and on each one:
 * - checks the point of a probe: when does the video show a new point of the own stroke;
 * - looks for the copies of the shapes being dragged that this frame shows.
 */

import type { AnTool } from '../protocol.ts'
import type { TapReply, TapRequest, TapVersion } from './videoTap.ts'

import { COORD_MAX, PATH_TOOLS } from '../protocol.ts'

type Rgb = [number, number, number]

/** Colour distance under which a pixel of the video counts as the stroke */
const MATCH_DISTANCE = 80
/** The background under a probe must differ this much from the stroke, or it proves nothing */
const CONTRAST_DISTANCE = 140
/** Width of the small copy of the frame the copies of a shape are looked for in */
const DETECT_WIDTH = 640
/** Points looked at along a copy */
const DETECT_POINTS = 16
/** A point counts as passed by another copy this close to its line, in pixels of the small copy */
const NEAR = 4

const scope = self as unknown as {
	postMessage: (message: TapReply) => void
	onmessage: ((event: MessageEvent<TapRequest>) => void) | null
}

type Probe = {
	id: number
	x: number
	y: number
	color: Rgb
	since: number
	timeout: number
	/** What is under the point before the stroke: not looked at, being looked at, looked at */
	background: 'unknown' | 'checking' | 'checked'
}

type Version = {
	id: number
	/** Points along its line, 0…1, looked at in the frame */
	points: [number, number][]
	/** The cells of the grid its line passes near */
	cells: Int32Array
}

type Cover = {
	color: Rgb
	versions: Version[]
	/** How many copies pass near each pixel of the small copy of the frame */
	grid: Uint16Array
	/** The last copy that marked each pixel: each copy counts once */
	stamp: Int32Array
	/** Size of the small copy of the frame */
	width: number
	height: number
}

let reader: ReadableStreamDefaultReader<VideoFrame> | null = null
/** The newest frame: what is under a probe before the stroke comes */
let latest: VideoFrame | null = null
let probe: Probe | null = null
const covers = new Map<string, Cover>()
/** Whether copyTo can convert to RGBA; otherwise a canvas does */
let copyToRgba = true
let pixelCanvas: OffscreenCanvasRenderingContext2D | null = null
let detectCanvas: OffscreenCanvasRenderingContext2D | null = null

/** Milliseconds since the epoch: comparable with the window's clock */
const epochNow = () => performance.timeOrigin + performance.now()

/**
 * @param a - A colour
 * @param b - Another one
 */
function distance(a: Rgb, b: Rgb) {
	return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

/**
 * Read the frames of a new source until it ends or is replaced
 *
 * @param readable - Frames of the video
 */
async function pump(readable: ReadableStream<VideoFrame>) {
	await reader?.cancel().catch(() => {})
	const own = readable.getReader()
	reader = own
	try {
		while (reader === own) {
			const { value: frame, done } = await own.read()
			if (done) {
				break
			}
			const at = epochNow()
			try {
				await checkProbe(frame, at)
				checkCovers(frame, at)
			} finally {
				latest?.close()
				latest = frame
			}
		}
	} catch {
		// The track ended
	}
}

/**
 * The pixel around a point that is closest to a colour: a thin line may fall between pixels
 *
 * @param frame - A frame
 * @param x - 0…1 across it
 * @param y - 0…1 down it
 * @param color - The colour looked for
 */
async function sample(frame: VideoFrame, x: number, y: number, color: Rgb): Promise<Rgb | null> {
	const visible = frame.visibleRect
	if (!visible || visible.width < 3 || visible.height < 3) {
		return null
	}
	const left = Math.min(Math.max(Math.round(visible.x + x * visible.width) - 1, visible.x), visible.x + visible.width - 3)
	const top = Math.min(Math.max(Math.round(visible.y + y * visible.height) - 1, visible.y), visible.y + visible.height - 3)
	let data: Uint8ClampedArray | Uint8Array
	try {
		if (copyToRgba) {
			const options = { rect: { x: left, y: top, width: 3, height: 3 }, format: 'RGBA', colorSpace: 'srgb' } as VideoFrameCopyToOptions
			data = new Uint8Array(frame.allocationSize(options))
			await frame.copyTo(data, options)
		} else {
			pixelCanvas ??= new OffscreenCanvas(3, 3).getContext('2d', { willReadFrequently: true })
			pixelCanvas!.drawImage(frame, left, top, 3, 3, 0, 0, 3, 3)
			data = pixelCanvas!.getImageData(0, 0, 3, 3).data
		}
	} catch {
		if (copyToRgba) {
			// An older engine: the canvas reads the whole frame, but in this worker
			copyToRgba = false
			return sample(frame, x, y, color)
		}
		return null
	}
	let best: Rgb | null = null
	for (let i = 0; i + 3 < data.length; i += 4) {
		const pixel: Rgb = [data[i]!, data[i + 1]!, data[i + 2]!]
		if (!best || distance(pixel, color) < distance(best, color)) {
			best = pixel
		}
	}
	return best
}

/**
 * What is under the point of a new probe before the stroke arrives: in the newest frame, or in
 * the next one when none came yet. Without contrast to the stroke, nothing can be measured.
 *
 * @param current - The probe
 * @param frame - The frame
 */
async function checkBackground(current: Probe, frame: VideoFrame) {
	current.background = 'checking'
	const pixel = await sample(frame, current.x, current.y, current.color)
	if (probe !== current) {
		return
	}
	current.background = 'checked'
	if (!pixel || distance(pixel, current.color) < CONTRAST_DISTANCE) {
		finishProbe(current, null)
	}
}

/**
 * Is the point of the probe in this frame?
 *
 * @param frame - A new frame
 * @param at - When it came, ms since the epoch
 */
async function checkProbe(frame: VideoFrame, at: number) {
	const current = probe
	if (!current || current.background === 'checking') {
		return
	}
	if (current.background === 'unknown') {
		await checkBackground(current, frame)
		return
	}
	const pixel = await sample(frame, current.x, current.y, current.color)
	if (probe !== current) {
		return
	}
	if (pixel && distance(pixel, current.color) < MATCH_DISTANCE) {
		finishProbe(current, at)
	} else if (at - current.since > current.timeout) {
		finishProbe(current, null)
	}
}

/**
 * @param current - The probe
 * @param at - When the video showed its point, or null
 */
function finishProbe(current: Probe, at: number | null) {
	if (probe === current) {
		probe = null
	}
	scope.postMessage({ op: 'probed', id: current.id, at })
}

/**
 * Points along the line of a stroke, 0…1 of the frame
 *
 * @param stroke - The stroke
 * @param count - How many: along a shape evenly, along a path at its points
 */
function outline(stroke: TapVersion, count: number): [number, number][] {
	const p = stroke.p
	if (stroke.k === 'text') {
		// Where the glyphs are is not known here: found by time instead
		return []
	}
	if (PATH_TOOLS.has(stroke.k)) {
		const total = p.length / 2
		const n = Math.min(count, total)
		return Array.from({ length: n }, (_, i) => {
			const index = Math.floor((i + 0.5) * total / n)
			return [p[index * 2]! / COORD_MAX, p[index * 2 + 1]! / COORD_MAX] as [number, number]
		})
	}
	const [ax, ay, bx, by] = [p[0]! / COORD_MAX, p[1]! / COORD_MAX, p[2]! / COORD_MAX, p[3]! / COORD_MAX]
	const points: [number, number][] = []
	for (let i = 0; i < count; i++) {
		const t = (i + 0.5) / count
		if (stroke.k === 'rect') {
			// Around the four sides
			const side = Math.floor(t * 4)
			const u = t * 4 - side
			points.push(side === 0 ? [ax + (bx - ax) * u, ay] : side === 1 ? [bx, ay + (by - ay) * u] : side === 2 ? [bx - (bx - ax) * u, by] : [ax, by - (by - ay) * u])
		} else if (stroke.k === 'ellipse') {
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
 * The line of a stroke as segments, 0…1 of the frame
 *
 * @param stroke - The stroke
 */
function segments(stroke: TapVersion): [number, number][] {
	const kind: AnTool = stroke.k
	if (kind === 'rect') {
		const [ax, ay, bx, by] = stroke.p.map((value) => value / COORD_MAX) as [number, number, number, number]
		return [[ax, ay], [bx, ay], [bx, by], [ax, by], [ax, ay]]
	}
	if (kind === 'ellipse') {
		const ring = outline(stroke, 64)
		return ring.concat([ring[0]!])
	}
	const points: [number, number][] = []
	for (let i = 0; i + 1 < stroke.p.length; i += 2) {
		points.push([stroke.p[i]! / COORD_MAX, stroke.p[i + 1]! / COORD_MAX])
	}
	return points
}

/**
 * The pixels of the small copy of the frame a copy passes near: within half its line and NEAR
 *
 * @param cover - Its cover
 * @param id - The copy
 * @param stroke - Its stroke
 */
function cellsOf(cover: Cover, id: number, stroke: TapVersion): Int32Array {
	const { width, height, stamp } = cover
	const cells: number[] = []
	const reach = stroke.w / 1000 / 2 * height + NEAR
	const span = Math.ceil(reach)
	const line = segments(stroke)
	/**
	 * @param x - Pixels of the small copy
	 * @param y - Pixels of the small copy
	 */
	const mark = (x: number, y: number) => {
		const cx = Math.floor(x)
		const cy = Math.floor(y)
		for (let gy = Math.max(cy - span, 0); gy <= Math.min(cy + span, height - 1); gy++) {
			for (let gx = Math.max(cx - span, 0); gx <= Math.min(cx + span, width - 1); gx++) {
				const cell = gy * width + gx
				if (stamp[cell] !== id && (gx + 0.5 - x) ** 2 + (gy + 0.5 - y) ** 2 <= reach * reach) {
					stamp[cell] = id
					cells.push(cell)
				}
			}
		}
	}
	mark(line[0]![0] * width, line[0]![1] * height)
	for (let i = 1; i < line.length; i++) {
		const [ax, ay] = line[i - 1]!
		const [bx, by] = line[i]!
		// A step of a pixel at most
		const steps = Math.ceil(Math.hypot((bx - ax) * width, (by - ay) * height))
		for (let s = 1; s <= steps; s++) {
			mark((ax + (bx - ax) * s / steps) * width, (ay + (by - ay) * s / steps) * height)
		}
	}
	return Int32Array.from(cells)
}

/**
 * Look for the copies of each shape that this frame shows: at points of each copy's line that
 * no other copy passes near, does the frame have the shape's colour?
 *
 * @param frame - A new frame
 * @param at - When it came, ms since the epoch
 */
function checkCovers(frame: VideoFrame, at: number) {
	if (!covers.size) {
		return
	}
	for (const [key, cover] of covers) {
		if (!cover.versions.length) {
			continue
		}
		// Only the part of the frame the copies are in
		const box = { x0: 1, y0: 1, x1: 0, y1: 0 }
		for (const version of cover.versions) {
			for (const [x, y] of version.points) {
				box.x0 = Math.min(box.x0, x)
				box.x1 = Math.max(box.x1, x)
				box.y0 = Math.min(box.y0, y)
				box.y1 = Math.max(box.y1, y)
			}
		}
		const left = Math.max(Math.floor(box.x0 * cover.width) - 2, 0)
		const top = Math.max(Math.floor(box.y0 * cover.height) - 2, 0)
		const right = Math.min(Math.ceil(box.x1 * cover.width) + 2, cover.width)
		const bottom = Math.min(Math.ceil(box.y1 * cover.height) + 2, cover.height)
		const found: number[] = []
		if (right > left && bottom > top) {
			let data: Uint8ClampedArray
			try {
				const canvas = detectCanvas?.canvas.width === cover.width && detectCanvas.canvas.height === cover.height
					? detectCanvas
					: (detectCanvas = new OffscreenCanvas(cover.width, cover.height).getContext('2d', { willReadFrequently: true }))
				canvas!.drawImage(frame, 0, 0, cover.width, cover.height)
				data = canvas!.getImageData(left, top, right - left, bottom - top).data
			} catch {
				continue
			}
			const regionWidth = right - left
			const regionHeight = bottom - top
			/**
			 * Whether a pixel around a point has the colour
			 *
			 * @param x - 0…1
			 * @param y - 0…1
			 */
			const matches = (x: number, y: number) => {
				const cx = Math.round(x * cover.width) - left
				const cy = Math.round(y * cover.height) - top
				for (let dy = -1; dy <= 1; dy++) {
					for (let dx = -1; dx <= 1; dx++) {
						const px = cx + dx
						const py = cy + dy
						if (px < 0 || py < 0 || px >= regionWidth || py >= regionHeight) {
							continue
						}
						const i = (py * regionWidth + px) * 4
						if (distance([data[i]!, data[i + 1]!, data[i + 2]!], cover.color) < MATCH_DISTANCE) {
							return true
						}
					}
				}
				return false
			}
			for (const version of cover.versions) {
				let checked = 0
				let matched = 0
				for (const [x, y] of version.points) {
					const cell = Math.min(Math.floor(y * cover.height), cover.height - 1) * cover.width + Math.min(Math.floor(x * cover.width), cover.width - 1)
					// Another copy passes near: the colour there proves nothing
					if ((cover.grid[cell] ?? 0) > 1) {
						continue
					}
					checked++
					if (matches(x, y)) {
						matched++
					}
				}
				if (checked >= 3 && matched / checked >= 0.5) {
					found.push(version.id)
				}
			}
		}
		scope.postMessage({ op: 'found', key, ids: found, at })
	}
}

scope.onmessage = ({ data: message }) => {
	switch (message.op) {
		case 'source':
			pump(message.readable)
			break
		case 'probe': {
			if (probe) {
				finishProbe(probe, null)
			}
			const current: Probe = { id: message.id, x: message.x, y: message.y, color: message.color, since: message.since, timeout: message.timeout, background: 'unknown' }
			probe = current
			// The newest frame is from before the stroke. On a still screen the next one may
			// already have it.
			if (latest) {
				const frame = latest.clone()
				checkBackground(current, frame).finally(() => frame.close())
			}
			break
		}
		case 'cover': {
			const width = DETECT_WIDTH
			const height = Math.max(Math.round(DETECT_WIDTH / message.aspect), 1)
			covers.set(message.key, { color: message.color, versions: [], grid: new Uint16Array(width * height), stamp: new Int32Array(width * height), width, height })
			break
		}
		case 'version': {
			const cover = covers.get(message.key)
			if (cover) {
				const cells = cellsOf(cover, message.id, message.stroke)
				for (const cell of cells) {
					cover.grid[cell]!++
				}
				cover.versions.push({ id: message.id, points: outline(message.stroke, DETECT_POINTS), cells })
			}
			break
		}
		case 'forget': {
			// The copies drawn before this one are not in the video any more
			const cover = covers.get(message.key)
			while (cover?.versions.length && cover.versions[0]!.id < message.before) {
				for (const cell of cover.versions.shift()!.cells) {
					cover.grid[cell]!--
				}
			}
			break
		}
		case 'uncover':
			covers.delete(message.key)
			break
	}
}
