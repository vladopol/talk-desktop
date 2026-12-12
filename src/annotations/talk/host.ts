/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter's side: keeps the strokes over the shared screen, takes them from the
 * participants who draw, and passes every change on to the others who draw. The strokes reach
 * everyone else through the video, see capture.ts. Each drawer is told which of their changes
 * each frame of the video carries (fr), see videoSync.ts.
 *
 * The presenter draws in the window over the own screen: it is a drawer too, under the own
 * session id, reached over IPC instead of the signaling.
 */

import type { SpreedCollection } from '../../remote-control/talk/channel.ts'
import type { AnMessage, AnPayload, AnStroke } from '../protocol.ts'
import type { SceneChange } from '../scene.ts'
import type { AnnotationCapture } from './capture.ts'
import type { Channel } from './channel.ts'

import { getCurrentUser } from '@nextcloud/auth'
import { LIMITS } from '../protocol.ts'

const encoder = new TextEncoder()

/**
 * The presenter's side of one call signaling connection
 */
export class Host {
	/** Participants with the drawing mode on: they get every change */
	private readonly subscribers = new Set<string>()
	private readonly unsubscribe: (() => void)[] = []
	/** The last change n of each drawer applied: the frames sent from now on carry it */
	private readonly applied = new Map<string, number>()
	/** Frames not told yet, per drawer, see AnFrames */
	private readonly frames = new Map<string, number[]>()
	private framesTimer: number | null = null
	/**
	 * The highest stroke id of each author seen: a drawer whose drawing starts anew (the
	 * presenter's own panel) goes on after it, deleted strokes included, see AnScene.next
	 */
	private readonly lastIds = new Map<string, number>()

	constructor(
		private readonly channel: Channel,
		private readonly collection: SpreedCollection,
		private readonly capture: AnnotationCapture,
		/** To the presenter drawing in the window over the own screen */
		private readonly toLocal: (payload: AnPayload) => void = () => {},
	) {
		this.unsubscribe.push(channel.listen((from, message) => this.handle(from, message)))
		this.unsubscribe.push(capture.onSharingChange((sharing) => {
			if (!sharing) {
				this.broadcast({ op: 'clear' })
				this.subscribers.clear()
				this.applied.clear()
				this.frames.clear()
				this.updatePainting()
			}
		}))
		this.unsubscribe.push(capture.onFrame((timestamp, painted) => this.frameSent(timestamp, painted)))
	}

	/** Own session id: the presenter's strokes are theirs */
	private get me() {
		return this.channel.sessionId
	}

	/**
	 * @param to - A drawer
	 * @param payload - The message
	 */
	private sendTo(to: string, payload: AnPayload) {
		if (to === this.me) {
			this.toLocal(payload)
		} else {
			this.channel.send(to, payload)
		}
	}

	/**
	 * A frame went to the encoder: remember for each drawer which of their changes it carries
	 *
	 * @param timestamp - Of the frame, µs
	 * @param painted - Whether the strokes are painted into it
	 */
	private frameSent(timestamp: number, painted: boolean) {
		for (const sessionId of this.subscribers) {
			// The presenter sees the strokes on the screen itself, not in the video
			if (sessionId === this.me) {
				continue
			}
			const list = this.frames.get(sessionId) ?? []
			list.push(timestamp, this.applied.get(sessionId) ?? 0, painted ? 1 : 0)
			list.splice(0, list.length - LIMITS.MAX_FRAMES_PER_MESSAGE * 3)
			this.frames.set(sessionId, list)
		}
		this.framesTimer ??= window.setTimeout(() => {
			this.framesTimer = null
			for (const [sessionId, f] of this.frames) {
				if (this.subscribers.has(sessionId)) {
					this.channel.send(sessionId, { op: 'fr', f })
				}
			}
			this.frames.clear()
		}, LIMITS.FRAMES_INTERVAL)
	}

	/**
	 * The name shown next to the strokes of a participant
	 *
	 * @param sessionId - Signaling session id
	 */
	private nameOf(sessionId: string) {
		if (sessionId === this.me) {
			return getCurrentUser()?.displayName ?? ''
		}
		const attributes = this.collection.get(sessionId)?.attributes
		return attributes?.name || attributes?.actorId || ''
	}

	/**
	 * Pass a change on to the window over the presenter's own screen
	 *
	 * @param change - What changed
	 */
	private toOverlay(change: SceneChange) {
		window.TALK_DESKTOP?.annotations?.change(change)
	}

	destroy() {
		for (const unsubscribe of this.unsubscribe) {
			unsubscribe()
		}
		if (this.framesTimer !== null) {
			window.clearTimeout(this.framesTimer)
		}
		this.subscribers.clear()
	}

	get scene() {
		return this.capture.scene
	}

	/**
	 * @param sessionId - A participant left the call
	 */
	participantLeft(sessionId: string) {
		this.unsubscribed(sessionId)
	}

	/**
	 * @param sessionId - Stopped drawing or left
	 */
	private unsubscribed(sessionId: string) {
		this.subscribers.delete(sessionId)
		this.applied.delete(sessionId)
		this.frames.delete(sessionId)
		this.updatePainting()
		// What they were drawing stays as it is, finished: their name goes away from it
		const finished = this.scene.finish(sessionId)
		if (finished.length) {
			this.toOverlay({ t: 'finish', a: sessionId })
			for (const entry of finished) {
				this.broadcast({ op: 'add', s: entry.stroke, a: sessionId, done: true })
			}
			this.capture.invalidate()
		}
	}

	/**
	 * @param author - Session id
	 * @param id - A stroke id of theirs
	 */
	private seenId(author: string, id: number) {
		if (id > (this.lastIds.get(author) ?? 0)) {
			this.lastIds.set(author, id)
		}
	}

	/**
	 * Every frame goes through the canvas while someone draws over the video: see
	 * Compositor.alwaysPainted
	 */
	private updatePainting() {
		this.capture.setAlwaysPainted([...this.subscribers].some((sessionId) => sessionId !== this.me))
	}

	/**
	 * @param payload - Sent to everyone drawing
	 * @param except - The author, who has it already
	 */
	private broadcast(payload: AnPayload, except?: string) {
		for (const sessionId of this.subscribers) {
			if (sessionId !== except) {
				this.sendTo(sessionId, payload)
			}
		}
	}

	/**
	 * Apply a change, from a participant or from the presenter, and pass it on
	 *
	 * @param from - Session id of the author
	 * @param message - The change
	 */
	apply(from: string, message: AnMessage) {
		const scene = this.scene
		let changed = false
		switch (message.op) {
			case 'add': {
				const name = this.nameOf(from)
				if (name) {
					scene.names.set(from, name)
				}
				if (scene.put(from, message.s, message.done ?? false)) {
					changed = true
					this.seenId(from, message.s.id)
					this.toOverlay({ t: 'put', a: from, s: message.s, done: message.done ?? false, ...(name ? { name } : {}) })
					this.broadcast({ op: 'add', s: message.s, a: from, ...(message.done ? { done: true } : {}) }, from)
				}
				break
			}
			case 'pts':
				if (scene.append(from, message.id, message.p, message.done ?? false)) {
					changed = true
					this.toOverlay({ t: 'append', a: from, id: message.id, p: message.p, done: message.done ?? false })
					this.broadcast({ op: 'pts', id: message.id, p: message.p, a: from, ...(message.done ? { done: true } : {}) }, from)
				}
				break
			case 'adds': {
				// Strokes put back: of the drawer, or of whoever drew them, under the same id. Only
				// where nothing is, and only ids the author used: a stroke of theirs is never replaced.
				const added: { a: string, s: AnStroke, done: true }[] = []
				for (const item of message.list) {
					const author = item.a ?? from
					if (scene.get(author, item.s.id) || (author !== from && item.s.id > (this.lastIds.get(author) ?? 0))) {
						continue
					}
					if (scene.put(author, item.s, true)) {
						this.seenId(author, item.s.id)
						added.push({ a: author, s: item.s, done: true })
						this.toOverlay({ t: 'put', a: author, s: item.s, done: true })
					}
				}
				if (added.length) {
					changed = true
					// As a part of the scene: every client knows that message
					for (const sessionId of this.subscribers) {
						if (sessionId !== from) {
							this.sendList(sessionId, added, false)
						}
					}
				}
				break
			}
			case 'del': {
				// Anyone may erase anything, as on a whiteboard
				const removed = message.ids.filter(([author, id]) => scene.delete(author, id))
				if (removed.length) {
					changed = true
					this.toOverlay({ t: 'delete', ids: removed })
					this.broadcast({ op: 'del', ids: removed }, from)
				}
				break
			}
			case 'move': {
				// Anyone may move anything, as anyone may erase anything
				const [author, id] = message.key
				const moved = scene.translate(author, id, message.dx, message.dy)
				if (moved && (moved.dx || moved.dy)) {
					changed = true
					this.toOverlay({ t: 'move', a: author, id, ...moved })
					this.broadcast({ op: 'move', key: message.key, ...moved }, from)
				}
				break
			}
			case 'style': {
				const [author, id] = message.key
				const style = { ...(message.c ? { c: message.c } : {}), ...(message.w ? { w: message.w } : {}) }
				if (scene.restyle(author, id, style)) {
					changed = true
					this.toOverlay({ t: 'style', a: author, id, ...style })
					this.broadcast({ op: 'style', key: message.key, ...style }, from)
				}
				break
			}
			case 'opt':
				if (scene.numbers !== message.numbers) {
					scene.numbers = message.numbers
					changed = true
					this.toOverlay({ t: 'numbers', on: message.numbers })
					this.broadcast({ op: 'opt', numbers: message.numbers }, from)
				}
				break
			case 'clear':
				// Only the presenter clears everything at once
				if (from === this.channel.sessionId && scene.clear()) {
					changed = true
					this.toOverlay({ t: 'clear' })
					this.broadcast({ op: 'clear' })
				}
				break
		}
		if (changed) {
			this.capture.invalidate()
		}
	}

	/**
	 * @param from - Server-set session id of the sender
	 * @param message - A valid message
	 */
	private handle(from: string, message: AnMessage) {
		// The signaling server delivers from any session on the server: only participants of
		// this call, while a screen is shared
		if (this.capture.sharing && this.collection.get(from) && from !== this.me) {
			this.take(from, message)
		}
	}

	/**
	 * A message from the presenter drawing in the window over the own screen
	 *
	 * @param message - A valid message
	 */
	local(message: AnMessage) {
		if (this.capture.sharing) {
			this.take(this.me, message)
		}
	}

	/**
	 * @param from - A participant of the call, or the presenter
	 * @param message - A valid message
	 */
	private take(from: string, message: AnMessage) {
		switch (message.op) {
			case 'sub':
				if (message.on) {
					this.subscribers.add(from)
					this.updatePainting()
					this.sendScene(from)
				} else {
					this.unsubscribed(from)
				}
				return
			case 'add':
			case 'adds':
			case 'pts':
			case 'del':
			case 'move':
			case 'style':
			case 'opt':
				// Only from those who draw: a stray message must not paint anything
				if (this.subscribers.has(from) && !('a' in message && message.a !== undefined)) {
					this.apply(from, message)
					// Taken, whether it changed anything or not: the next frame carries it
					if (message.n) {
						this.applied.set(from, Math.max(this.applied.get(from) ?? 0, message.n))
					}
				}
		}
	}

	/**
	 * Everything drawn so far, to someone who starts drawing. The laser fades too soon to matter.
	 *
	 * @param to - Session id
	 */
	private sendScene(to: string) {
		const list = [...this.scene.entries.values()]
			.filter((entry) => entry.stroke.k !== 'laser')
			.map((entry) => ({ a: entry.author, s: entry.stroke, ...(entry.done ? { done: true } : {}) }))
		this.sendList(to, list, true)
		this.sendTo(to, { op: 'opt', numbers: this.scene.numbers })
	}

	/**
	 * Send strokes as scene messages, as many as fit in each
	 *
	 * @param to - Session id
	 * @param items - The strokes
	 * @param first - Whether they replace everything the drawer has
	 */
	private sendList(to: string, items: { a: string, s: AnStroke, done?: boolean }[], first: boolean) {
		// The envelope: type, v, op, first, next, to, and what the signaling adds around it
		const ENVELOPE = 256
		let list: typeof items = []
		let bytes = ENVELOPE
		const flush = () => {
			const next = first ? (this.lastIds.get(to) ?? 0) + 1 : undefined
			this.sendTo(to, { op: 'scene', list, first, ...(next ? { next } : {}) })
			list = []
			bytes = ENVELOPE
			first = false
		}
		for (const item of items) {
			// Bytes, not characters: a text may be in any script. The comma between items too.
			const size = encoder.encode(JSON.stringify(item)).length + 1
			if (bytes + size > LIMITS.MAX_SCENE_BYTES && list.length) {
				flush()
			}
			list.push(item)
			bytes += size
		}
		if (list.length || first) {
			flush()
		}
	}
}
