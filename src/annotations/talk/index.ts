/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * Drawing over a screen share: what Talk (spreed) calls, through the same connector as the
 * remote control. See ANNOTATIONS.md.
 */

import type { AttachOptions, SpreedParticipant } from '../../remote-control/talk/channel.ts'
import type { MountScreenOptions } from '../../remote-control/talk/index.ts'
import type { AnPayload } from '../protocol.ts'
import type { AnPeer } from './viewer.ts'

import { getCurrentUser } from '@nextcloud/auth'
import { createApp, reactive, shallowRef } from 'vue'
import { withResolvers } from '../../remote-control/talk/withResolvers.ts'
import { AN_TYPE, AN_VERSION, parseAnMessage } from '../protocol.ts'
import { Scene } from '../scene.ts'
import { AnnotationCapture } from './capture.ts'
import { Channel } from './channel.ts'
import { Host } from './host.ts'
import { openOwnPreview } from './ownPreview.ts'
import { Viewer } from './viewer.ts'

/** The strokes over the own screen share, painted into its frames */
const capture = new AnnotationCapture(new Scene())

type Connection = {
	options: AttachOptions
	host: Host
	viewer: Viewer
	peers: Map<string, AnPeer>
	dispose: () => void
}

let connection: Connection | null = null
const connectionReady = withResolvers<void>()

/** Whether there is a window over the shared screen to draw in, see overlay.main.ts */
let overlayAvailable = false
/** The preview of the own share being drawn on, see ownPreview.ts */
let closePreview: (() => void) | null = null
/** The presenter's drawing in this window: what the Host sends it */
const localListeners = new Set<(payload: AnPayload) => void>()

/** The presenter drawing over the own screen, in the window over it: see overlay.main.ts */
export const ownScreen = reactive({
	/** Sharing a screen or a window that can be drawn on here */
	available: false,
	drawing: false,
})

/**
 * Start or stop drawing over the own screen
 *
 * @param on - On or off
 */
function drawOwn(on: boolean) {
	if (!on && closePreview) {
		closePreview()
		closePreview = null
		ownScreen.drawing = false
		return
	}
	if (!connection || (on && !ownScreen.available)) {
		return
	}
	const api = window.TALK_DESKTOP?.annotations
	if (overlayAvailable) {
		api?.drawOwn(on, connection.viewer.sessionId)
		return
	}
	// No window over the screen here: a preview of the share in this window
	closePreview?.()
	closePreview = null
	const track = on ? capture.cloneSource() : null
	if (track) {
		const host = connection.host
		closePreview = openOwnPreview(track, connection.viewer.sessionId, {
			toHost: (message) => host.local(message),
			fromHost: (listener) => {
				localListeners.add(listener)
				return () => localListeners.delete(listener)
			},
		}, capture.scene.names, () => drawOwn(false))
	}
	ownScreen.drawing = !!closePreview
}

/**
 * Paint the strokes into the own screen shares. Called once when the page starts, after the
 * screenshare indicator.
 */
export function setupAnnotationCapture() {
	capture.install()
	const api = window.TALK_DESKTOP?.annotations
	// The window with the strokes over the own screen follows the share
	capture.onSharingChange((sharing) => {
		api?.share(capture.sourceId, capture.captureSize)
		// Over the own screen where a window can be put there, else over a preview of the share
		ownScreen.available = sharing
		if (!sharing) {
			drawOwn(false)
			ownScreen.drawing = false
		}
	})
	api?.on('overlayAvailable', (value: boolean) => {
		overlayAvailable = value
	})
	api?.on('ownDrawing', (on: boolean) => {
		ownScreen.drawing = on
	})
	// The presenter's own drawing, from the window over the screen
	api?.on('fromOverlay', (payload: Record<string, unknown>) => {
		const message = parseAnMessage({ ...payload, type: AN_TYPE, v: AN_VERSION })
		if (message) {
			connection?.host.local(message)
		}
	})
}

/**
 * Attach to the call's signaling. Called by spreed whenever its WebRTC is set up.
 *
 * @param options - spreed's signaling, call participants and local media
 */
function attach(options: AttachOptions) {
	if (connection?.options.signaling === options.signaling) {
		return
	}
	connection?.dispose()

	const { signaling, callParticipantCollection } = options
	const channel = new Channel(signaling)
	const peers = reactive(new Map<string, AnPeer>())
	const host = new Host(channel, callParticipantCollection, capture, (payload) => {
		window.TALK_DESKTOP?.annotations?.toOverlay(payload)
		for (const listener of localListeners) {
			listener(payload)
		}
	})
	const viewer = new Viewer(channel, peers)
	const call = { inCall: !!signaling.currentCallToken }

	const sendHello = (to: string, re = false) => channel.send(to, { op: 'hello', host: capture.sharing, b: true, ...(re ? { re } : {}) })
	const helloEveryone = () => {
		if (!call.inCall) {
			return
		}
		for (const model of callParticipantCollection.callParticipantModels) {
			sendHello(model.attributes.peerId)
		}
	}

	const forget = (peerId: string) => {
		peers.delete(peerId)
		host.participantLeft(peerId)
		viewer.presenterGone(peerId)
	}
	const onAdd = (_: unknown, model: SpreedParticipant) => call.inCall && sendHello(model.attributes.peerId)
	const onRemove = (_: unknown, model: SpreedParticipant) => forget(model.attributes.peerId)
	const onJoinCall = () => {
		call.inCall = true
		helloEveryone()
	}
	const onLeaveCall = () => {
		call.inCall = false
		viewer.setDrawing(false)
		drawOwn(false)
		peers.clear()
	}
	const onConnect = () => {
		helloEveryone()
		viewer.resubscribe()
	}

	const stopListening = channel.listen((from, message) => {
		if (message.op !== 'hello' || !call.inCall || !callParticipantCollection.get(from)) {
			return
		}
		peers.set(from, { host: message.host, batch: !!message.b })
		if (!message.host) {
			viewer.presenterGone(from)
		}
		// Every first hello is answered, answers are not: see the remote control
		if (!message.re) {
			sendHello(from, true)
		}
	})
	const stopSharingListener = capture.onSharingChange(helloEveryone)

	callParticipantCollection.on('add', onAdd)
	callParticipantCollection.on('remove', onRemove)
	signaling.on('joinCall', onJoinCall)
	signaling.on('leaveCall', onLeaveCall)
	signaling.on('connect', onConnect)

	connection = {
		options,
		host,
		viewer,
		peers,
		dispose() {
			// The drawing over the own screen is subscribed to this Host
			drawOwn(false)
			stopListening()
			stopSharingListener()
			callParticipantCollection.off('add', onAdd)
			callParticipantCollection.off('remove', onRemove)
			signaling.off('joinCall', onJoinCall)
			signaling.off('leaveCall', onLeaveCall)
			signaling.off('connect', onConnect)
			viewer.destroy()
			host.destroy()
			channel.destroy()
		},
	}
	connectionReady.resolve()
	helloEveryone()
}

/**
 * The name the presenter shows next to the strokes of a participant, see Host.nameOf. The own
 * session is not in the call's participants: Talk Desktop is always logged in as a user.
 *
 * @param sessionId - Signaling session id
 */
function nameOf(sessionId: string) {
	if (!connection) {
		return ''
	}
	if (sessionId === connection.viewer.sessionId) {
		return getCurrentUser()?.displayName ?? ''
	}
	const attributes = connection.options.callParticipantCollection.get(sessionId)?.attributes
	return attributes?.name || attributes?.actorId || ''
}

/** The mount point in the call's top bar where the toolbar goes, if the call shows one */
const toolbarSlot = shallowRef<HTMLElement | null>(null)

/**
 * Offer the mount point in the call's top bar for the toolbar: there it covers nothing of the
 * shared screen. Without it the toolbar floats over the screen.
 *
 * @param element - The mount point
 * @return Withdraw it
 */
function mountToolbarSlot(element: HTMLElement): () => void {
	toolbarSlot.value = element
	return () => {
		if (toolbarSlot.value === element) {
			toolbarSlot.value = null
		}
	}
}

/**
 * Mount the drawing layer over the big screen share of another participant
 *
 * @param options - The screen share
 * @return Unmount
 */
function mountScreen(options: MountScreenOptions): () => void {
	const element = options.container.appendChild(document.createElement('div'))
	element.className = 'annotations-mount'
	let app: ReturnType<typeof createApp> | null = null
	let disposed = false

	Promise.all([import('./AnnotationLayer.vue'), connectionReady.promise]).then(([{ default: AnnotationLayer }]) => {
		if (disposed || !connection) {
			return
		}
		app = createApp(AnnotationLayer, {
			viewer: connection.viewer,
			presenter: options.peerId,
			video: options.video,
			setControlled: options.setControlled,
			toolbarSlot,
			nameOf,
		})
		app.mount(element)
	})

	return () => {
		disposed = true
		app?.unmount()
		element.remove()
		options.setControlled(false)
	}
}

/**
 * Mount the "Draw" button into the call's bottom bar
 *
 * @param element - The mount point
 * @return Unmount
 */
function mountCallButton(element: HTMLElement): () => void {
	let app: ReturnType<typeof createApp> | null = null
	let disposed = false

	Promise.all([import('./AnnotationCallButton.vue'), connectionReady.promise]).then(([{ default: AnnotationCallButton }]) => {
		if (disposed || !connection) {
			return
		}
		app = createApp(AnnotationCallButton, { viewer: connection.viewer, ownScreen, drawOwn })
		app.mount(element)
	})

	return () => {
		disposed = true
		app?.unmount()
	}
}

export const annotations = {
	attach,
	mountScreen,
	mountCallButton,
	mountToolbarSlot,
}
