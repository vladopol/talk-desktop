/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { SpreedSignaling } from '../../remote-control/talk/channel.ts'
import type { AnMessage, AnPayload } from '../protocol.ts'

import { AN_TYPE, AN_VERSION, LIMITS, parseAnMessage } from '../protocol.ts'

type Listener = (from: string, message: AnMessage) => void

/** What a drawer needs of a channel: the call's signaling, or IPC over the presenter's own screen */
export type AnChannel = Pick<Channel, 'sessionId' | 'connected' | 'listen' | 'send'>

/**
 * The call's signaling as a channel of an messages
 */
export class Channel {
	private readonly listeners = new Set<Listener>()
	/** Messages per sender in the current second */
	private readonly rates = new Map<string, { second: number, count: number }>()
	private readonly onMessage = (data: Record<string, unknown>) => {
		if (data?.type !== AN_TYPE || typeof data.from !== 'string' || !this.withinRate(data.from)) {
			return
		}
		const message = parseAnMessage(data)
		if (!message) {
			return
		}
		for (const listener of this.listeners) {
			listener(data.from, message)
		}
	}

	constructor(readonly signaling: SpreedSignaling) {
		signaling.on('message', this.onMessage as never)
	}

	destroy() {
		this.signaling.off('message', this.onMessage as never)
		this.listeners.clear()
	}

	get sessionId() {
		return this.signaling.getSessionId()
	}

	/**
	 * Whether messages can be sent now. While the socket is down spreed queues messages and
	 * replays them after reconnecting; strokes are resent with the scene instead.
	 */
	get connected() {
		return this.signaling.connected === true
	}

	/**
	 * @param from - Session id of the sender
	 */
	private withinRate(from: string) {
		const second = Math.floor(performance.now() / 1000)
		const rate = this.rates.get(from)
		if (!rate || rate.second !== second) {
			this.rates.set(from, { second, count: 1 })
			return true
		}
		return ++rate.count <= LIMITS.MAX_MESSAGES_PER_SECOND
	}

	/**
	 * @param listener - Called for every valid message
	 * @return Unsubscribe
	 */
	listen(listener: Listener) {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	/**
	 * Send a message to one session
	 *
	 * @param to - Signaling session id
	 * @param payload - The message without the envelope
	 * @return Whether it was sent
	 */
	send(to: string, payload: AnPayload) {
		if (!this.connected) {
			return false
		}
		this.signaling.emit('message', { ...payload, type: AN_TYPE, v: AN_VERSION, to })
		return true
	}
}
