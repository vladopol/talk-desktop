/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * Which of the own changes the frame the video shows carries, without looking at its pixels.
 *
 * The presenter paints the strokes into each frame itself, so it knows which changes of each
 * drawer a frame carries, and tells the drawer with the frame's timestamp (fr, see AnFrames).
 * The video element gives the RTP timestamp of each frame it shows. WebRTC derives the RTP
 * timestamp from the frame's timestamp: the two differ by an offset that stays the same within a
 * millisecond or two (measured in Electron 44, see ANNOTATIONS.md, "Measurements"). The offset is
 * not known up front - the RTP timestamps start at random and the SFU shifts them again - so it
 * is found by matching the two series: the presenter sets each timestamp back by a random few
 * milliseconds, which makes the pattern of the intervals unique.
 */

/** A frame the presenter sent, as told in fr */
type Stamp = {
	/** Its timestamp, ms */
	ts: number
	/** The last own change it carries */
	n: number
	/** Whether the strokes are painted into it. Only those frames get their RTP timestamp from it */
	painted: boolean
	/** performance.now() it was told here */
	at: number
}

/** A frame the video showed */
type Presented = {
	/** Its RTP timestamp, ms, counted on across the wrap at 2^32 */
	rtp: number
	/** performance.now() it was shown */
	at: number
	/** Whether its stamp was found, or found missing */
	done: boolean
}

/** Frames told that are kept: some 10 s */
const KEEP_STAMPS = 300
/** Frames shown that the offset is looked for in */
const KEEP_PRESENTED = 40
/**
 * A frame and a stamp match this closely, ms: the RTP timestamp has whole milliseconds, and the
 * offset drifts a little. Frames are some 30 ms apart.
 */
const MATCH = 3
/**
 * Only a frame shown and a stamp told this close in time can be the same frame: the video and
 * the signaling take a similar time
 */
const PAIR_WINDOW = 3000
/** Frames that have to match before the offset is taken */
const MIN_MATCHES = 8
/** How much of a matched frame's difference goes into the offset: it drifts slowly */
const TRACK_GAIN = 0.1
/** Painted frames not matched in a row, after which the offset is looked for again */
const MAX_MISSES = 15

/**
 * The frames the video shows, matched to the frames the presenter sent
 */
export class VideoSync {
	private readonly stamps: Stamp[] = []
	/** The last frames shown */
	private readonly presented: Presented[] = []
	private lastRtp: number | null = null
	private extendedRtp = 0
	/** RTP timestamp minus the presenter's timestamp, ms; null while it is not known */
	private offset: number | null = null
	private misses = 0
	private track: MediaStreamTrack | null = null
	private frameCallback: number | null = null
	/** performance.now() of the newest frame shown */
	private presentedAt: number | null = null
	/** The last own change the frame shown now carries, or null while that is not known */
	shownN: number | null = null
	/** Called for every frame shown */
	onFrame: (() => void) | null = null

	constructor(private readonly video: HTMLVideoElement) {}

	/**
	 * The time of the video: when it showed its newest frame. While the video stands still,
	 * nothing drawn since can be in it, however long ago it was drawn. Only used while the frames
	 * are not matched yet.
	 */
	get clock(): number {
		this.watch()
		return this.presentedAt ?? performance.now()
	}

	/**
	 * What the presenter told about the frames it sent
	 *
	 * @param f - See AnFrames
	 */
	announce(f: number[]) {
		const at = performance.now()
		for (let i = 0; i + 2 < f.length; i += 3) {
			const ts = f[i]! / 1000
			const last = this.stamps[this.stamps.length - 1]
			if (!last || ts > last.ts) {
				this.stamps.push({ ts, n: f[i + 1]!, painted: f[i + 2] === 1, at })
			}
		}
		this.stamps.splice(0, this.stamps.length - KEEP_STAMPS)
		this.watch()
		this.resolve()
	}

	/**
	 * Follow the frames the video shows
	 */
	watch() {
		if (this.frameCallback === null && 'requestVideoFrameCallback' in this.video) {
			this.frameCallback = this.video.requestVideoFrameCallback((_, metadata) => {
				this.frameCallback = null
				this.framePresented(metadata.rtpTimestamp)
				this.watch()
			})
		}
	}

	/**
	 * @param rtp - RTP timestamp of the frame, when it came over WebRTC
	 */
	private framePresented(rtp: number | undefined) {
		this.presentedAt = performance.now()
		const stream = this.video.srcObject
		const track = stream instanceof MediaStream ? stream.getVideoTracks()[0] ?? null : null
		if (track !== this.track) {
			// Another stream: other RTP timestamps
			this.track = track
			this.reset()
		}
		if (rtp !== undefined) {
			if (this.lastRtp !== null) {
				this.extendedRtp += ((rtp - this.lastRtp + 2 ** 31) >>> 0) - 2 ** 31
			} else {
				this.extendedRtp = rtp
			}
			this.lastRtp = rtp
			this.presented.push({ rtp: this.extendedRtp / 90, at: this.presentedAt, done: false })
			this.presented.splice(0, this.presented.length - KEEP_PRESENTED)
			this.resolve()
		}
		this.onFrame?.()
	}

	private reset() {
		this.presented.length = 0
		this.lastRtp = null
		this.offset = null
		this.misses = 0
		this.shownN = null
	}

	/**
	 * Find the stamps of the frames shown. The stamp of a frame may come after the frame: the
	 * newest frame with its stamp tells what the video shows, the changes only grow.
	 */
	private resolve() {
		if (!this.presented.length) {
			return
		}
		if (this.offset === null) {
			this.calibrate()
			if (this.offset === null) {
				return
			}
		}
		const last = this.stamps[this.stamps.length - 1]
		for (let i = this.presented.length - 1; i >= 0; i--) {
			const frame = this.presented[i]!
			if (frame.done) {
				return
			}
			const target = frame.rtp - this.offset
			const index = this.closest(target)
			const stamp = index === -1 ? null : this.stamps[index]!
			if (stamp && Math.abs(stamp.ts - target) <= MATCH) {
				frame.done = true
				this.shownN = Math.max(this.shownN ?? 0, stamp.n)
				if (stamp.painted) {
					this.offset += TRACK_GAIN * (frame.rtp - stamp.ts - this.offset)
					this.misses = 0
				}
				return
			}
			// Its stamp came, and is not there: passed on as captured, with another offset, or
			// the offset is wrong
			if (last && last.ts > target + MATCH) {
				frame.done = true
				const painted = stamp?.painted && (this.stamps[index + 1]?.painted ?? true)
				if (painted && ++this.misses > MAX_MISSES) {
					this.offset = null
					this.misses = 0
					this.shownN = null
					return
				}
			}
		}
	}

	/**
	 * @param ts - A presenter's timestamp, ms
	 * @return The index of the stamp closest to it, or -1 when there are none
	 */
	private closest(ts: number) {
		const stamps = this.stamps
		let low = 0
		let high = stamps.length - 1
		if (high < 0) {
			return -1
		}
		while (low < high) {
			const middle = (low + high) >> 1
			if (stamps[middle]!.ts < ts) {
				low = middle + 1
			} else {
				high = middle
			}
		}
		// low: the first stamp at or after ts; the one before may be closer
		return low > 0 && Math.abs(stamps[low - 1]!.ts - ts) < Math.abs(stamps[low]!.ts - ts) ? low - 1 : low
	}

	/**
	 * Find the offset: the difference most pairs of a frame shown and a painted frame sent share
	 */
	private calibrate() {
		const painted = this.stamps.filter((stamp) => stamp.painted)
		if (painted.length < MIN_MATCHES || this.presented.length < MIN_MATCHES) {
			return
		}
		const pairs: number[] = []
		for (const frame of this.presented) {
			for (const stamp of painted) {
				if (Math.abs(frame.at - stamp.at) <= PAIR_WINDOW) {
					pairs.push(frame.rtp - stamp.ts)
				}
			}
		}
		const bins = new Map<number, number>()
		for (const difference of pairs) {
			const bin = Math.round(difference)
			bins.set(bin, (bins.get(bin) ?? 0) + 1)
		}
		const around = (bin: number) => (bins.get(bin - 1) ?? 0) + (bins.get(bin) ?? 0) + (bins.get(bin + 1) ?? 0)
		let best = 0
		let bestCount = 0
		for (const bin of bins.keys()) {
			const count = around(bin)
			if (count > bestCount) {
				best = bin
				bestCount = count
			}
		}
		let second = 0
		for (const bin of bins.keys()) {
			if (Math.abs(bin - best) > 3) {
				second = Math.max(second, around(bin))
			}
		}
		// A regular rhythm of frames matches one frame off too: the right offset has to win clearly
		if (bestCount < MIN_MATCHES || second * 2 > bestCount) {
			return
		}
		let sum = 0
		let count = 0
		for (const difference of pairs) {
			if (Math.abs(difference - best) <= 1.5) {
				sum += difference
				count++
			}
		}
		this.offset = sum / count
		for (const frame of this.presented) {
			frame.done = false
		}
		this.misses = 0
	}

	/**
	 * Stop following the video
	 */
	stop() {
		if (this.frameCallback !== null) {
			this.video.cancelVideoFrameCallback(this.frameCallback)
			this.frameCallback = null
		}
		this.stamps.length = 0
		this.presentedAt = null
		this.track = null
		this.reset()
	}
}
