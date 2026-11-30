/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The pixels of the screen share the drawer sees, read off the main thread. Reading pixels of a
 * <video> on the main thread copies the whole frame out of the decoder or the GPU: some 6 ms for
 * 1080p, 15 to 25 ms for a Retina screen, and up to 200 ms when the GPU is busy. While drawing,
 * that is a stutter every time. A worker gets the decoded frames of a clone of the video's
 * track instead, and reads only what it needs. See ANNOTATIONS.md, "Viewer side".
 */

import type { AnStroke } from '../protocol.ts'

/* Chromium's breakout box, not in the DOM typings */
declare class MediaStreamTrackProcessor {
	constructor(init: { track: MediaStreamTrack, maxBufferSize?: number })
	readonly readable: ReadableStream<VideoFrame>
}

export type Rgb = [number, number, number]

/** A copy of a stroke being dragged, as the worker looks for it */
export type TapVersion = Pick<AnStroke, 'k' | 'w' | 'p'>

export type TapRequest
	= { op: 'source', readable: ReadableStream<VideoFrame> }
		| { op: 'probe', id: number, x: number, y: number, color: Rgb, since: number, timeout: number }
		| { op: 'cover', key: string, color: Rgb, aspect: number }
		| { op: 'version', key: string, id: number, stroke: TapVersion }
		| { op: 'forget', key: string, before: number }
		| { op: 'uncover', key: string }

export type TapReply
	= { op: 'probed', id: number, at: number | null }
		| { op: 'found', key: string, ids: number[], at: number }

/** A probe the video never confirms is given up after this */
const PROBE_TIMEOUT = 3000

/**
 * The worker reading the frames of one video
 */
export class VideoTap {
	private worker: Worker | null = null
	/** The track of the video, and the clone the worker reads */
	private source: MediaStreamTrack | null = null
	private clone: MediaStreamTrack | null = null
	private nextProbe = 1
	private readonly probes = new Map<number, (at: number | null) => void>()
	/** The copies of each covered stroke the newest frame shows, by version id */
	readonly found = new Map<string, Set<number>>()

	constructor(private readonly video: HTMLVideoElement) {}

	/**
	 * The worker, reading the track the video shows now
	 *
	 * @return The worker, or null when there is nothing to read or no breakout box
	 */
	private connect(): Worker | null {
		const stream = this.video.srcObject
		const track = stream instanceof MediaStream ? stream.getVideoTracks()[0] : undefined
		if (!track || track.readyState === 'ended' || typeof MediaStreamTrackProcessor === 'undefined' || typeof Worker === 'undefined') {
			return null
		}
		if (!this.worker) {
			this.worker = new Worker(new URL('./videoTap.worker.ts', import.meta.url), { name: 'annotations-video' })
			this.worker.onmessage = ({ data }: MessageEvent<TapReply>) => this.handle(data)
		}
		if (track !== this.source) {
			this.clone?.stop()
			this.source = track
			this.clone = track.clone()
			const { readable } = new MediaStreamTrackProcessor({ track: this.clone, maxBufferSize: 1 })
			this.send({ op: 'source', readable }, [readable as unknown as Transferable])
		}
		return this.worker
	}

	/**
	 * @param request - To the worker
	 * @param transfer - Moved to it
	 */
	private send(request: TapRequest, transfer: Transferable[] = []) {
		this.worker?.postMessage(request, transfer)
	}

	/**
	 * @param reply - From the worker
	 */
	private handle(reply: TapReply) {
		if (reply.op === 'probed') {
			const resolve = this.probes.get(reply.id)
			this.probes.delete(reply.id)
			resolve?.(reply.at === null ? null : reply.at - performance.timeOrigin)
		} else if (reply.op === 'found') {
			this.found.set(reply.key, new Set(reply.ids))
		}
	}

	/**
	 * Watch a point of the video until it takes a colour. The frame shown now must not have it
	 * yet, or nothing is measured.
	 *
	 * @param x - 0…1 across the frame
	 * @param y - 0…1 down the frame
	 * @param color - The colour of a stroke just drawn there
	 * @param since - performance.now() of the stroke
	 * @return performance.now() of the first frame with the colour there, or null
	 */
	probe(x: number, y: number, color: Rgb, since: number): Promise<number | null> {
		if (!this.connect()) {
			return Promise.resolve(null)
		}
		const id = this.nextProbe++
		return new Promise((resolve) => {
			this.probes.set(id, resolve)
			this.send({ op: 'probe', id, x, y, color, since: performance.timeOrigin + since, timeout: PROBE_TIMEOUT })
			// The worker only answers on a new frame, and a still screen may send none
			window.setTimeout(() => this.handle({ op: 'probed', id, at: null }), PROBE_TIMEOUT + 1000)
		})
	}

	/**
	 * Start looking for the copies of a stroke being dragged
	 *
	 * @param key - The stroke, see strokeKey
	 * @param color - Its colour
	 */
	cover(key: string, color: Rgb) {
		const { videoWidth, videoHeight } = this.video
		if (videoWidth && videoHeight && this.connect()) {
			this.send({ op: 'cover', key, color, aspect: videoWidth / videoHeight })
		}
	}

	/**
	 * A new position of the stroke
	 *
	 * @param key - The stroke
	 * @param id - Of the copy, growing
	 * @param stroke - The copy
	 */
	version(key: string, id: number, stroke: TapVersion) {
		this.send({ op: 'version', key, id, stroke: { k: stroke.k, w: stroke.w, p: stroke.p } })
	}

	/**
	 * The copies before one are not in the video any more
	 *
	 * @param key - The stroke
	 * @param before - Id of the oldest copy still looked for
	 */
	forget(key: string, before: number) {
		this.send({ op: 'forget', key, before })
	}

	/**
	 * @param key - The stroke, the video shows it where it is now
	 */
	uncover(key: string) {
		this.found.delete(key)
		this.send({ op: 'uncover', key })
	}

	/**
	 * Stop reading the video, until the next probe or cover
	 */
	stop() {
		this.worker?.terminate()
		this.worker = null
		this.clone?.stop()
		this.clone = null
		this.source = null
		this.found.clear()
		for (const resolve of this.probes.values()) {
			resolve(null)
		}
		this.probes.clear()
	}
}
