/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The presenter's side: the strokes are painted into the frames of the screen share itself, so
 * that every participant sees them - in Talk Desktop, in a browser, on a phone - and whatever is
 * shared, a screen or a single window. See ANNOTATIONS.md, "Painting into the video".
 */

import type { Scene } from '../scene.ts'

import { LIMITS } from '../protocol.ts'
import { LayeredPainter } from '../scene.ts'

/* Chromium's breakout box, not in the DOM typings */
declare class MediaStreamTrackProcessor {
	constructor(init: { track: MediaStreamTrack, maxBufferSize?: number })
	readonly readable: ReadableStream<VideoFrame>
}
declare class MediaStreamTrackGenerator extends MediaStreamTrack {
	constructor(init: { kind: 'video' })
	readonly writable: WritableStream<VideoFrame>
}

type LegacyDesktopConstraints = {
	mandatory?: { chromeMediaSource?: string, chromeMediaSourceId?: string }
}

/** The fastest a scene change is repainted, while the shared screen itself does not change */
const MAX_REPAINT_FPS = 30

/**
 * Each frame's timestamp is set back by up to this much, at random. The RTP timestamps the
 * viewers get follow the timestamps of the frames, so this pattern lets a drawer find out which
 * frame it is shown, see videoSync.ts. Back, not ahead: WebRTC holds a timestamp in the future
 * back to the time now, which would break the pattern.
 */
const TIMESTAMP_JITTER = 8000

/** The sourceId of the screensharing dialog for all the screens at once */
const ENTIRE_DESKTOP_SOURCE_ID = 'entire-desktop:0:0'

/**
 * The sourceId getUserMedia is asked for, when it is a screen or a window of the screensharing
 * dialog
 *
 * @param constraints - getUserMedia constraints
 */
function getDesktopSourceId(constraints?: MediaStreamConstraints): string | null {
	const video = constraints?.video
	if (!video || typeof video === 'boolean') {
		return null
	}
	const mandatory = (video as unknown as LegacyDesktopConstraints).mandatory
	return mandatory?.chromeMediaSource === 'desktop' ? mandatory.chromeMediaSourceId ?? ENTIRE_DESKTOP_SOURCE_ID : null
}

/**
 * One screen share passing through the painter
 */
class Compositor {
	private readonly generator: MediaStreamTrackGenerator
	private readonly writer: WritableStreamDefaultWriter<VideoFrame>
	private canvas: OffscreenCanvas | null = null
	private ctx: OffscreenCanvasRenderingContext2D | null = null
	/**
	 * The finished strokes are kept painted, and painted again only when they change: a few
	 * hundred long strokes take longer to paint than a frame lasts at 4K. A laser, a stroke being
	 * drawn and the names go on top with every frame.
	 */
	private readonly painter = new LayeredPainter()
	/**
	 * Whether the strokes were painted while something faded: the end of the fade, a name gone,
	 * has to be painted once more, or the last frame keeps the name until the next change
	 */
	private overlayAnimated = false
	/**
	 * Whether a change of the strokes is not in a frame sent yet: the encoder was busy. Sent as
	 * soon as it takes frames again, or a cleared scene would wait for the screen to change.
	 */
	private missed = false
	/** The last frame of the screen, kept to repaint the strokes while the screen stands still */
	private last: VideoFrame | null = null
	/** Whether the last frame sent had strokes on it: a cleared scene has to be sent once more */
	private painted = false
	private lastTimestamp = 0
	private repaintTimer: number | null = null
	private keepAliveTimer: number
	private lastRepaint = 0
	private stopped = false
	/**
	 * Whether every frame goes through the canvas, strokes or not: while someone draws. WebRTC
	 * takes the RTP timestamp of a frame passed on as captured from the capture, of a frame from
	 * the canvas from its timestamp, and smooths the difference over some 100 frames: switching
	 * between the two throws the RTP timestamps off the timestamps for seconds. See videoSync.ts.
	 */
	alwaysPainted = false

	constructor(
		readonly source: MediaStreamTrack,
		private readonly scene: Scene,
		private readonly onStop: (compositor: Compositor) => void,
		/** Every frame sent: its timestamp in µs, and whether the strokes are painted into it */
		private readonly onFrame: (timestamp: number, painted: boolean) => void,
	) {
		this.generator = new MediaStreamTrackGenerator({ kind: 'video' })
		// A generated track is not a screencast to WebRTC any more: say that sharpness matters
		// more than motion, as it does for the screen capture
		this.generator.contentHint = source.contentHint || 'detail'
		this.writer = this.generator.writable.getWriter()

		// Talk stops the share by stopping the track it got
		const stopGenerator = this.generator.stop.bind(this.generator)
		this.generator.stop = () => {
			stopGenerator()
			this.stop()
		}

		// A capture of a still screen may send no frames at all, and the generated track does not
		// pass the encoder's requests for a fresh frame on to the capture: a participant joining
		// later would wait for the screen to change before seeing anything
		this.keepAliveTimer = window.setInterval(() => {
			if (performance.now() - this.lastRepaint >= LIMITS.KEEP_ALIVE) {
				this.send()
			}
		}, LIMITS.KEEP_ALIVE / 2)

		this.pump(new MediaStreamTrackProcessor({ track: source, maxBufferSize: 2 }).readable.getReader())
	}

	/** The track Talk gets instead of the captured one */
	get track(): MediaStreamTrack {
		return this.generator
	}

	/**
	 * Read the frames of the screen until the capture ends
	 *
	 * @param reader - The captured frames
	 */
	private async pump(reader: ReadableStreamDefaultReader<VideoFrame>) {
		try {
			while (!this.stopped) {
				const { value: frame, done } = await reader.read()
				if (done) {
					break
				}
				this.last?.close()
				this.last = frame
				this.send()
			}
		} catch (error) {
			console.error('[annotations] The screen capture failed:', error)
		} finally {
			reader.cancel().catch(() => {})
			// Ended by the OS (the user stopped it there): Talk learns about it from 'ended'
			if (!this.stopped) {
				this.stop()
				this.generator.dispatchEvent(new Event('ended'))
			}
		}
	}

	/**
	 * A timestamp in microseconds that always grows: repainted frames come between the frames
	 * of the screen. Set back at random, see TIMESTAMP_JITTER.
	 */
	private nextTimestamp() {
		this.lastTimestamp = Math.max(Math.round(performance.now() * 1000 - Math.random() * TIMESTAMP_JITTER), this.lastTimestamp + 1)
		return this.lastTimestamp
	}

	/**
	 * Send the last frame of the screen, with the strokes on it when there are any
	 */
	private send() {
		const frame = this.last
		if (!frame || this.stopped) {
			return
		}
		this.lastRepaint = performance.now()
		// The encoder is behind: skip the frame instead of queuing them up, but come back: with a
		// change not sent yet, or while something fades, or the fade stops halfway
		if (this.writer.desiredSize !== null && this.writer.desiredSize <= 0) {
			if (this.missed || this.overlayAnimated || this.scene.isAnimated(performance.now())) {
				this.scheduleRepaint(true)
			}
			return
		}
		this.missed = false
		const now = performance.now()
		this.scene.expire(now)
		const hasStrokes = this.scene.size > 0
		const painted = hasStrokes || this.alwaysPainted

		let output: VideoFrame
		if (!painted) {
			// Nothing to paint: the frame goes on as it is
			output = new VideoFrame(frame, { timestamp: this.nextTimestamp() })
		} else {
			const width = frame.displayWidth
			const height = frame.displayHeight
			if (!this.canvas || this.canvas.width !== width || this.canvas.height !== height) {
				this.canvas = new OffscreenCanvas(width, height)
				this.ctx = this.canvas.getContext('2d', { alpha: false, desynchronized: true })
			}
			const ctx = this.ctx!
			ctx.drawImage(frame, 0, 0, width, height)
			if (hasStrokes) {
				this.painter.paint(ctx, this.scene, width, height, now)
			}
			// A fading laser or name changes with every frame, and once more when gone
			this.overlayAnimated = this.scene.isAnimated(now)
			output = new VideoFrame(this.canvas, { timestamp: this.nextTimestamp() })
		}
		if (!hasStrokes) {
			// Nothing kept for a scene with no strokes: a 4K canvas is some 32 MiB
			this.painter.release()
			this.overlayAnimated = false
		}
		this.painted = hasStrokes
		const timestamp = output.timestamp
		this.writer.write(output).catch(() => output.close())
		this.onFrame(timestamp, painted)

		const next = this.scene.nextChange(performance.now())
		if (next !== null) {
			this.scheduleRepaint(false, next)
		}
	}

	/**
	 * The strokes changed: send the screen again with them, at most MAX_REPAINT_FPS times a
	 * second, the changes in between together. While the screen itself changes its frames carry
	 * the strokes anyway.
	 */
	invalidate() {
		this.missed = true
		this.scheduleRepaint(true)
	}

	/**
	 * Send the screen again soon
	 *
	 * @param soon - Not later than the fastest repaint allows, whatever is planned
	 * @param after - Not before this many ms: a name held still waits until it fades
	 */
	private scheduleRepaint(soon = false, after = 0) {
		if (this.stopped || (!this.painted && this.scene.size === 0 && !this.missed)) {
			return
		}
		const at = performance.now() + Math.max(after, 1000 / MAX_REPAINT_FPS - (performance.now() - this.lastRepaint), 0)
		if (this.repaintTimer !== null) {
			if (!soon || this.repaintAt <= at) {
				return
			}
			window.clearTimeout(this.repaintTimer)
		}
		this.repaintAt = at
		this.repaintTimer = window.setTimeout(() => {
			this.repaintTimer = null
			this.send()
		}, Math.max(at - performance.now(), 0))
	}

	/** performance.now() the planned repaint is due */
	private repaintAt = 0

	private stop() {
		if (this.stopped) {
			return
		}
		this.stopped = true
		window.clearInterval(this.keepAliveTimer)
		if (this.repaintTimer !== null) {
			window.clearTimeout(this.repaintTimer)
			this.repaintTimer = null
		}
		this.source.stop()
		this.writer.close().catch(() => {})
		this.last?.close()
		this.last = null
		this.onStop(this)
	}
}

/**
 * The painter of the screen being shared, if one is
 */
export class AnnotationCapture {
	private compositor: Compositor | null = null
	private alwaysPainted = false
	private sharedSourceId: string | null = null
	private readonly listeners = new Set<(sharing: boolean) => void>()
	private readonly frameListeners = new Set<(timestamp: number, painted: boolean) => void>()

	constructor(readonly scene: Scene) {}

	get sharing() {
		return this.compositor !== null
	}

	/**
	 * The captured screen as it is, without the strokes: for the presenter to draw over where
	 * there is no window over the screen
	 *
	 * @return A clone of the captured track, to be stopped by the caller, or null
	 */
	cloneSource(): MediaStreamTrack | null {
		const source = this.compositor?.source
		return source && source.readyState === 'live' ? source.clone() : null
	}

	/** The size of the captured frames, when known */
	get captureSize(): { width: number, height: number } | null {
		const { width, height } = this.compositor?.source.getSettings() ?? {}
		return width && height ? { width, height } : null
	}

	/** The sourceId being shared, or null */
	get sourceId() {
		return this.compositor ? this.sharedSourceId : null
	}

	/**
	 * @param listener - Called when a share starts or ends
	 * @return Unsubscribe
	 */
	onSharingChange(listener: (sharing: boolean) => void) {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}

	/**
	 * @param listener - Called for every frame sent, with its timestamp in µs and whether the
	 *                   strokes are painted into it
	 * @return Unsubscribe
	 */
	onFrame(listener: (timestamp: number, painted: boolean) => void) {
		this.frameListeners.add(listener)
		return () => this.frameListeners.delete(listener)
	}

	/** The strokes changed */
	invalidate() {
		this.compositor?.invalidate()
	}

	/**
	 * @param on - Whether every frame goes through the canvas: while someone draws, see
	 *             Compositor.alwaysPainted
	 */
	setAlwaysPainted(on: boolean) {
		this.alwaysPainted = on
		if (this.compositor) {
			this.compositor.alwaysPainted = on
		}
	}

	/**
	 * Route the screen shares of Talk through the painter by wrapping getUserMedia. To be
	 * called after the screenshare indicator is set up, which keeps the getUserMedia it found
	 * for the previews of the screensharing dialog: those stay unpainted.
	 */
	install() {
		const mediaDevices = navigator.mediaDevices
		if (!mediaDevices?.getUserMedia || typeof MediaStreamTrackProcessor === 'undefined' || typeof MediaStreamTrackGenerator === 'undefined') {
			console.warn('[annotations] No breakout box: the strokes cannot be painted into the screen share')
			return
		}
		const getUserMedia = mediaDevices.getUserMedia.bind(mediaDevices)
		mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
			const stream = await getUserMedia(constraints)
			const [video] = stream.getVideoTracks()
			const sourceId = getDesktopSourceId(constraints)
			if (!sourceId || !video) {
				return stream
			}
			return this.wrap(stream, video, sourceId)
		}
	}

	/**
	 * @param stream - The captured stream
	 * @param video - Its video track
	 * @param sourceId - What is shared
	 */
	private wrap(stream: MediaStream, video: MediaStreamTrack, sourceId: string) {
		try {
			// One share at a time: a new one replaces the old one in Talk too
			this.scene.clear()
			this.scene.numbers = false
			const compositor = new Compositor(video, this.scene, (stopped) => {
				if (this.compositor === stopped) {
					this.compositor = null
					this.scene.clear()
					this.notify()
				}
			}, (timestamp, painted) => {
				for (const listener of this.frameListeners) {
					listener(timestamp, painted)
				}
			})
			compositor.alwaysPainted = this.alwaysPainted
			this.compositor = compositor
			this.sharedSourceId = sourceId
			this.notify()
			return new MediaStream([compositor.track, ...stream.getAudioTracks()])
		} catch (error) {
			console.error('[annotations] Could not set up painting into the screen share, it is sent as is:', error)
			return stream
		}
	}

	private notify() {
		for (const listener of this.listeners) {
			listener(this.sharing)
		}
	}
}
