/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * Drawing over a screen share: the messages exchanged over the call's signaling.
 * See ANNOTATIONS.md, "Protocol".
 *
 * Positions are in the shared frame, 0…COORD_MAX on both axes, as integers: a stroke stays on
 * the same spot whatever size the video is shown at on each side.
 */

export const AN_TYPE = 'an'
export const AN_VERSION = 1

/** Positions are integers 0…COORD_MAX across the frame */
export const COORD_MAX = 10_000

export const TOOLS = ['pen', 'marker', 'laser', 'line', 'arrow', 'rect', 'ellipse', 'text', 'dashed', 'triangle', 'diamond'] as const
export type AnTool = typeof TOOLS[number]

/** Tools whose points are a free path, sent in parts while drawing; the others have two points */
export const PATH_TOOLS: ReadonlySet<AnTool> = new Set<AnTool>(['pen', 'marker', 'laser'])

export const LIMITS = Object.freeze({
	/** Points of one stroke (x and y count as one) */
	MAX_POINTS: 4000,
	/** Points in one pts message */
	MAX_POINTS_PER_MESSAGE: 400,
	/** Size of one message with the scene, under the 64 KiB of the signaling server */
	MAX_SCENE_BYTES: 48 * 1024,
	/** Strokes on the presenter's screen at once */
	MAX_STROKES: 1000,
	/** Strokes of one author */
	MAX_STROKES_PER_AUTHOR: 300,
	MAX_TEXT: 500,
	/** Width in thousandths of the frame height */
	MAX_WIDTH: 100,
	/**
	 * Messages per second from one session. A drawer sends 20; the presenter relays everyone's,
	 * so the limit leaves room for several drawing at once.
	 */
	MAX_MESSAGES_PER_SECOND: 200,
	/** How often a stroke in progress is sent */
	SEND_INTERVAL: 50,
	/** How long the author's name stays next to a stroke after the last change, then fades */
	LABEL_HOLD: 1200,
	LABEL_FADE: 500,
	/** How long each point of a laser line lives: the line thins and fades from its tail */
	LASER_TRAIL: 1000,
	/** The presenter sends the still screen again after this long without a frame */
	KEEP_ALIVE: 1000,
	/** How often the presenter tells a drawer what the frames it sent carry */
	FRAMES_INTERVAL: 50,
	/** Frames in one fr message */
	MAX_FRAMES_PER_MESSAGE: 100,
	/**
	 * Messages per second a drawer sends at most: more wait in a queue. Under the presenter's
	 * MAX_MESSAGES_PER_SECOND, with room for the presenter's own messages it relays.
	 */
	MAX_SEND_PER_SECOND: 50,
	/** A laser line not finished gets no more points after this long: its drawer is gone */
	LASER_STALL: 5000,
})

/** A stroke as it travels */
export type AnStroke = {
	/** Unique per author */
	id: number
	k: AnTool
	/** Color, #rrggbb */
	c: string
	/** Width in thousandths of the frame height */
	w: number
	/** Points x0, y0, x1, y1, … in 0…COORD_MAX */
	p: number[]
	/** Text of a text stroke */
	t?: string
}

type Base<Op extends string> = { type: typeof AN_TYPE, v: typeof AN_VERSION, op: Op }

/**
 * Announces the module; host: this client shares a screen that can be drawn on now. b: it takes
 * adds and tells the next stroke id in the scene (older clients leave it out)
 */
export type AnHello = Base<'hello'> & { host: boolean, re?: boolean, b?: boolean }
/** Viewer → presenter: start or stop receiving the strokes, with the drawing mode */
export type AnSub = Base<'sub'> & { on: boolean }
/**
 * A change from a drawer carries n, counting the drawer's changes from 1: the presenter says by
 * it which of them a frame of the video carries, see AnFrames
 */
type Numbered = { n?: number }

/** A whole stroke, new or replacing the one with the same id. a: the author, from the presenter only */
export type AnAdd = Base<'add'> & Numbered & { s: AnStroke, a?: string, done?: boolean }
/** More points of a path stroke */
export type AnPts = Base<'pts'> & Numbered & { id: number, p: number[], a?: string, done?: boolean }
/** Remove strokes, by author and id */
export type AnDel = Base<'del'> & Numbered & { ids: [string, number][] }
/** Presenter → viewers: everything was removed */
export type AnClear = Base<'clear'>
/**
 * Presenter → a viewer who starts drawing: what is drawn already, in parts; first replaces all.
 * next, in the first part: the lowest stroke id the viewer has not used yet on this screen,
 * deleted strokes included. Also sent with first: false to pass on strokes put back by adds.
 */
export type AnScene = Base<'scene'> & { list: { a: string, s: AnStroke, done?: boolean }[], first: boolean, next?: number }

/**
 * Drawer → presenter: put finished strokes back at once, e.g. when an erase is undone. a: the
 * author they had, when not the drawer: a stroke keeps who drew it and its id. Only to a
 * presenter that said b in its hello.
 */
export type AnAdds = Base<'adds'> & Numbered & { list: { a?: string, s: AnStroke }[] }

/** Move a stroke of anyone by a distance, in frame units; sent in parts while it is dragged */
export type AnMove = Base<'move'> & Numbered & { key: [string, number], dx: number, dy: number }

/** Change the colour or the width of a stroke of anyone (not of a laser) */
export type AnStyle = Base<'style'> & Numbered & { key: [string, number], c?: string, w?: number }

/** Show or hide the numbers of the strokes, for everyone */
export type AnOpt = Base<'opt'> & Numbered & { numbers: boolean }

/**
 * Presenter → a drawer: the frames of the video sent lately, as triples of numbers: the
 * frame's timestamp in microseconds, the last change n of that drawer it carries, and 1 when the
 * strokes are painted into it (0: passed on as captured). The drawer finds each frame it shows
 * by its RTP timestamp, see videoSync.ts.
 */
export type AnFrames = Base<'fr'> & { f: number[] }

export type AnMessage = AnHello | AnSub | AnAdd | AnAdds | AnPts | AnDel | AnClear | AnScene | AnMove | AnStyle | AnOpt | AnFrames
export type AnPayload = AnMessage extends infer M ? M extends AnMessage ? Omit<M, 'type' | 'v'> : never : never

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const isInt = (value: unknown, min: number, max: number): value is number => Number.isInteger(value) && (value as number) >= min && (value as number) <= max
const isAuthor = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64
const COLOR_RE = /^#[0-9a-f]{6}$/i

/**
 * @param value - Points
 * @param max - The most points allowed
 */
function isPoints(value: unknown, max: number): value is number[] {
	return Array.isArray(value) && value.length % 2 === 0 && value.length <= max * 2 && value.every((n) => isInt(n, 0, COORD_MAX))
}

/**
 * @param value - A stroke as received
 */
export function isStroke(value: unknown): value is AnStroke {
	if (!isObject(value) || !isInt(value.id, 0, Number.MAX_SAFE_INTEGER) || !(TOOLS as readonly unknown[]).includes(value.k)) {
		return false
	}
	if (typeof value.c !== 'string' || !COLOR_RE.test(value.c) || !isInt(value.w, 1, LIMITS.MAX_WIDTH) || !isPoints(value.p, LIMITS.MAX_POINTS)) {
		return false
	}
	const tool = value.k as AnTool
	if (tool === 'text') {
		return value.p.length === 2 && typeof value.t === 'string' && value.t.length > 0 && value.t.length <= LIMITS.MAX_TEXT
	}
	if (value.t !== undefined) {
		return false
	}
	return PATH_TOOLS.has(tool) ? value.p.length >= 2 : value.p.length === 4
}

/**
 * Validate an incoming message. Anything that does not match exactly is dropped: the sender
 * may be any session on the signaling server.
 *
 * @param raw - The message data as received from the signaling
 * @return The message, or null
 */
export function parseAnMessage(raw: unknown): AnMessage | null {
	if (!isObject(raw) || raw.type !== AN_TYPE || raw.v !== AN_VERSION) {
		return null
	}
	if (raw.a !== undefined && !isAuthor(raw.a)) {
		return null
	}
	if (raw.done !== undefined && typeof raw.done !== 'boolean') {
		return null
	}
	if (raw.n !== undefined && !isInt(raw.n, 1, Number.MAX_SAFE_INTEGER)) {
		return null
	}
	switch (raw.op) {
		case 'hello':
			return typeof raw.host === 'boolean' && (raw.re === undefined || typeof raw.re === 'boolean') && (raw.b === undefined || typeof raw.b === 'boolean') ? raw as AnHello : null
		case 'sub':
			return typeof raw.on === 'boolean' ? raw as AnSub : null
		case 'add':
			return isStroke(raw.s) ? raw as AnAdd : null
		case 'adds': {
			if (!Array.isArray(raw.list) || raw.list.length > LIMITS.MAX_STROKES) {
				return null
			}
			const list = raw.list.filter((item) => isObject(item) && (item.a === undefined || isAuthor(item.a)) && isStroke(item.s))
			return list.length ? { ...raw, list } as AnAdds : null
		}
		case 'pts':
			return isInt(raw.id, 0, Number.MAX_SAFE_INTEGER) && isPoints(raw.p, LIMITS.MAX_POINTS_PER_MESSAGE) ? raw as AnPts : null
		case 'del':
			return Array.isArray(raw.ids) && raw.ids.length <= LIMITS.MAX_STROKES
				&& raw.ids.every((key) => Array.isArray(key) && key.length === 2 && isAuthor(key[0]) && isInt(key[1], 0, Number.MAX_SAFE_INTEGER))
				? raw as AnDel
				: null
		case 'clear':
			return raw as AnClear
		case 'fr':
			return Array.isArray(raw.f) && raw.f.length % 3 === 0 && raw.f.length <= LIMITS.MAX_FRAMES_PER_MESSAGE * 3
				&& raw.f.every((value) => isInt(value, 0, Number.MAX_SAFE_INTEGER))
				? raw as AnFrames
				: null
		case 'opt':
			return typeof raw.numbers === 'boolean' ? raw as AnOpt : null
		case 'style':
			return Array.isArray(raw.key) && raw.key.length === 2 && isAuthor(raw.key[0]) && isInt(raw.key[1], 0, Number.MAX_SAFE_INTEGER)
				&& (raw.c === undefined || (typeof raw.c === 'string' && COLOR_RE.test(raw.c)))
				&& (raw.w === undefined || isInt(raw.w, 1, LIMITS.MAX_WIDTH))
				&& (raw.c !== undefined || raw.w !== undefined)
				? raw as AnStyle
				: null
		case 'move':
			return Array.isArray(raw.key) && raw.key.length === 2 && isAuthor(raw.key[0]) && isInt(raw.key[1], 0, Number.MAX_SAFE_INTEGER)
				&& isInt(raw.dx, -COORD_MAX, COORD_MAX) && isInt(raw.dy, -COORD_MAX, COORD_MAX)
				? raw as AnMove
				: null
		case 'scene':
			// A stroke this version does not know (a tool added later) is left out, not the whole part
			return typeof raw.first === 'boolean' && Array.isArray(raw.list) && raw.list.length <= LIMITS.MAX_STROKES
				&& (raw.next === undefined || isInt(raw.next, 1, Number.MAX_SAFE_INTEGER))
				? { ...raw, list: raw.list.filter((item) => isObject(item) && isAuthor(item.a) && isStroke(item.s) && (item.done === undefined || typeof item.done === 'boolean')) } as AnScene
				: null
		default:
			return null
	}
}
