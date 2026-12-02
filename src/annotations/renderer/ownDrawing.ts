/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter draws in the window over the own screen. It is a drawer as any other: the same
 * layer and toolbar, and a Viewer whose messages go over IPC to the Host in the Talk window
 * that shares, instead of over the call's signaling. See ANNOTATIONS.md, "The presenter's screen".
 */

import type { AnMessage, AnPayload } from '../protocol.ts'
import type { AnChannel } from '../talk/channel.ts'

import { createApp, shallowRef, watch } from 'vue'
import AnnotationLayer from '../talk/AnnotationLayer.vue'
import { setupWebPage } from '../../shared/setupWebPage.js'
import { AN_TYPE, AN_VERSION, parseAnMessage } from '../protocol.ts'
import { Viewer } from '../talk/viewer.ts'

import '../../shared/assets/styles.css'

let pageReady: Promise<void> | null = null

/**
 * The ids of the presenter's strokes, kept while the panel is closed and opened again: a new
 * stroke must never take the id of an earlier one. The Host tells the next one too, see AnScene.
 */
const ids = { next: 1 }

/**
 * The Host of the own screen share, over IPC
 */
class LocalChannel implements AnChannel {
	private readonly listeners = new Set<(from: string, message: AnMessage) => void>()
	private readonly stopListening: () => void

	constructor(readonly sessionId: string) {
		this.stopListening = window.TALK_DESKTOP.annotations.on('message', (payload: AnPayload) => {
			const message = parseAnMessage({ ...payload, type: AN_TYPE, v: AN_VERSION })
			if (message) {
				for (const listener of this.listeners) {
					listener(sessionId, message)
				}
			}
		})
	}

	get connected() {
		return true
	}

	listen(listener: (from: string, message: AnMessage) => void) {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	send(_to: string, payload: AnPayload) {
		window.TALK_DESKTOP.annotations.fromOverlay(payload)
		return true
	}

	destroy() {
		this.stopListening()
		this.listeners.clear()
	}
}

/**
 * Start drawing over the own screen
 *
 * @param sessionId - The own signaling session id: the author of the strokes
 * @param names - The names of the authors, as the window has them
 * @return Stop
 */
export async function startOwnDrawing(sessionId: string, names: Map<string, string>): Promise<() => void> {
	pageReady ??= setupWebPage()
	await pageReady

	const channel = new LocalChannel(sessionId)
	const viewer = new Viewer(channel, new Map([[sessionId, { host: true, batch: true }]]), ids)
	// The names next to the strokes, as on the screen without the drawing
	const stopNames = watch(viewer.scene, (scene) => {
		for (const [author, name] of names) {
			scene.names.set(author, name)
		}
	}, { immediate: true })

	const element = document.body.appendChild(document.createElement('div'))
	element.className = 'own-drawing'
	const app = createApp(AnnotationLayer, {
		viewer,
		presenter: sessionId,
		video: null,
		setControlled: () => {},
		toolbarSlot: shallowRef(null),
		nameOf: (author: string) => names.get(author) ?? '',
		onPointer: (wanted: boolean) => window.TALK_DESKTOP.annotations.pointer(wanted),
		onControls: (rects: unknown) => window.TALK_DESKTOP.annotations.controls(rects),
	})
	app.mount(element)
	viewer.setDrawing(true)

	return () => {
		stopNames()
		app.unmount()
		element.remove()
		viewer.destroy()
		channel.destroy()
		window.TALK_DESKTOP.annotations.pointer(false)
	}
}
