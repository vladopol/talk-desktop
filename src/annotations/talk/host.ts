/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter's side: keeps the strokes over the shared screen, takes them from the
 * participants who draw, and passes every change on to the others who draw. The strokes reach
 * everyone else through the video, see capture.ts.
 */

import type { SpreedCollection } from '../../remote-control/talk/channel.ts'
import type { AnMessage, AnPayload, AnStroke } from '../protocol.ts'
import type { SceneChange } from '../scene.ts'
import type { AnnotationCapture } from './capture.ts'
import type { Channel } from './channel.ts'

import { LIMITS } from '../protocol.ts'

/**
 * The presenter's side of one call signaling connection
 */
export class Host {
	/** Participants with the drawing mode on: they get every change */
	private readonly subscribers = new Set<string>()
	private readonly unsubscribe: (() => void)[] = []

	constructor(
		private readonly channel: Channel,
		private readonly collection: SpreedCollection,
		private readonly capture: AnnotationCapture,
	) {
		this.unsubscribe.push(channel.listen((from, message) => this.handle(from, message)))
		this.unsubscribe.push(capture.onSharingChange((sharing) => {
			if (!sharing) {
				this.broadcast({ op: 'clear' })
				this.subscribers.clear()
			}
		}))
	}

	/**
	 * The name shown next to the strokes of a participant
	 *
	 * @param sessionId - Signaling session id
	 */
	private nameOf(sessionId: string) {
		const attributes = this.collection.get(sessionId)?.attributes
		return attributes?.name || attributes?.actorId || ''
	}

	/**
	 * Pass a change on to the window over the presenter's own screen
	 *
	 * @param change - What changed
	 */
	private toOverlay(change: SceneChange) {
		window.TALK_DESKTOP.annotations?.change(change)
	}

	destroy() {
		for (const unsubscribe of this.unsubscribe) {
			unsubscribe()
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
		this.subscribers.delete(sessionId)
	}

	/**
	 * @param payload - Sent to everyone drawing
	 * @param except - The author, who has it already
	 */
	private broadcast(payload: AnPayload, except?: string) {
		for (const sessionId of this.subscribers) {
			if (sessionId !== except) {
				this.channel.send(sessionId, payload)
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
		if (!this.capture.sharing || !this.collection.get(from)) {
			return
		}
		switch (message.op) {
			case 'sub':
				if (message.on) {
					this.subscribers.add(from)
					this.sendScene(from)
				} else {
					this.subscribers.delete(from)
				}
				return
			case 'add':
			case 'pts':
			case 'del':
			case 'move':
			case 'style':
			case 'opt':
				// Only from those who draw: a stray message must not paint anything
				if (this.subscribers.has(from) && !('a' in message && message.a !== undefined)) {
					this.apply(from, message)
				}
		}
	}

	/**
	 * Everything drawn so far, to someone who starts drawing. The laser fades too soon to matter.
	 *
	 * @param to - Session id
	 */
	private sendScene(to: string) {
		let list: { a: string, s: AnStroke, done?: boolean }[] = []
		let bytes = 0
		let first = true
		const flush = () => {
			this.channel.send(to, { op: 'scene', list, first })
			list = []
			bytes = 0
			first = false
		}
		for (const entry of this.scene.entries.values()) {
			if (entry.stroke.k === 'laser') {
				continue
			}
			const item = { a: entry.author, s: entry.stroke, ...(entry.done ? { done: true } : {}) }
			const size = JSON.stringify(item).length
			if (bytes + size > LIMITS.MAX_SCENE_BYTES && list.length) {
				flush()
			}
			list.push(item)
			bytes += size
		}
		flush()
		this.channel.send(to, { op: 'opt', numbers: this.scene.numbers })
	}
}
