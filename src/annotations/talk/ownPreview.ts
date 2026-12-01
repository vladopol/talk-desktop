/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter draws over a preview of the own share, in the Talk window, where there is no
 * window over the screen (Linux: Wayland puts no window where an app asks). The preview shows
 * the captured screen without the strokes; the drawing layer paints them all over it at once.
 * It is a drawer as any other, its Viewer talking to the Host in this same window. See
 * ANNOTATIONS.md, "The presenter's screen".
 */

import type { AnMessage, AnPayload } from '../protocol.ts'
import type { AnChannel } from './channel.ts'

import { createApp, shallowRef, watch } from 'vue'
import AnnotationLayer from './AnnotationLayer.vue'
import { Viewer } from './viewer.ts'

/**
 * The ids of the presenter's strokes, kept while the panel is closed and opened again: a new
 * stroke must never take the id of an earlier one. The Host tells the next one too, see AnScene.
 */
const ids = { next: 1 }

type Local = {
	/** The Host takes a message from the presenter's drawing */
	toHost: (message: AnMessage) => void
	/** Subscribe to the Host's messages to the presenter's drawing */
	fromHost: (listener: (payload: AnPayload) => void) => () => void
}

/**
 * The Host of the own screen share, in this window
 */
class LocalChannel implements AnChannel {
	private readonly listeners = new Set<(from: string, message: AnMessage) => void>()
	private readonly stopListening: () => void

	constructor(readonly sessionId: string, private readonly local: Local) {
		this.stopListening = local.fromHost((payload) => {
			for (const listener of this.listeners) {
				listener(sessionId, payload as AnMessage)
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
		// A copy, as the signaling or IPC would make: the Host keeps the strokes it gets, and the
		// drawing goes on changing its own
		this.local.toHost(structuredClone(payload) as AnMessage)
		return true
	}

	destroy() {
		this.stopListening()
		this.listeners.clear()
	}
}

/**
 * Show the preview of the own share to draw on
 *
 * @param track - The captured screen, a clone to be stopped here
 * @param sessionId - The own session id: the author of the strokes
 * @param local - The Host in this window
 * @param names - The names of the authors, as the Host has them
 * @param onClose - The presenter closed the toolbar
 * @return Close it
 */
export function openOwnPreview(track: MediaStreamTrack, sessionId: string, local: Local, names: Map<string, string>, onClose: () => void): () => void {
	const panel = document.body.appendChild(document.createElement('div'))
	panel.className = 'annotations-own-preview'
	panel.style.cssText = 'position: fixed; inset: 0; z-index: 100000; display: flex; flex-direction: column; background: #000;'
	const bar = panel.appendChild(document.createElement('div'))
	bar.style.cssText = 'flex: 0 0 auto; display: flex; justify-content: center; padding: 6px; background: var(--color-main-background, #222);'
	const stage = panel.appendChild(document.createElement('div'))
	stage.style.cssText = 'position: relative; flex: 1 1 auto; min-height: 0;'
	const video = stage.appendChild(document.createElement('video'))
	video.muted = true
	video.autoplay = true
	video.playsInline = true
	video.style.cssText = 'position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain;'
	video.srcObject = new MediaStream([track])
	video.play().catch(() => {})
	const mount = stage.appendChild(document.createElement('div'))

	const channel = new LocalChannel(sessionId, local)
	const viewer = new Viewer(channel, new Map([[sessionId, { host: true, batch: true }]]), ids)
	const stopNames = watch(viewer.scene, (scene) => {
		for (const [author, name] of names) {
			scene.names.set(author, name)
		}
	}, { immediate: true })
	const stopClose = watch(() => viewer.view.drawing, (drawing, was) => {
		if (was && !drawing) {
			onClose()
		}
	})

	const app = createApp(AnnotationLayer, {
		viewer,
		presenter: sessionId,
		video,
		paintAll: true,
		setControlled: () => {},
		toolbarSlot: shallowRef(bar),
		nameOf: (author: string) => names.get(author) ?? '',
	})
	app.mount(mount)
	viewer.setDrawing(true)

	return () => {
		stopClose()
		stopNames()
		app.unmount()
		viewer.destroy()
		channel.destroy()
		track.stop()
		video.srcObject = null
		panel.remove()
	}
}
