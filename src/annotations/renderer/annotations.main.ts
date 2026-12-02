/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The window over the presenter's shared screen or window: paints the strokes, exactly where
 * they are in the video. See ANNOTATIONS.md, "The presenter's screen".
 */

import type { AnStroke } from '../protocol.ts'
import type { SceneChange } from '../scene.ts'

import { applyChange, LayeredPainter, Scene } from '../scene.ts'

const scene = new Scene()
const canvas = document.getElementById('strokes') as HTMLCanvasElement
const ctx = canvas.getContext('2d')!
/** The finished strokes kept painted: a laser fades over them without painting them all again */
const painter = new LayeredPainter()
let frameRequest: number | null = null
/** A paint later: a name held still next to a stroke fades only after a while */
let delayedPaint: number | null = null

/**
 * Paint the strokes, again on every frame while a laser or a name fades
 */
function paint() {
	if (frameRequest !== null) {
		cancelAnimationFrame(frameRequest)
		frameRequest = null
	}
	if (delayedPaint !== null) {
		window.clearTimeout(delayedPaint)
		delayedPaint = null
	}
	const ratio = window.devicePixelRatio || 1
	const width = Math.round(window.innerWidth * ratio)
	const height = Math.round(window.innerHeight * ratio)
	if (canvas.width !== width || canvas.height !== height) {
		canvas.width = width
		canvas.height = height
	}
	const now = performance.now()
	scene.expire(now)
	ctx.clearRect(0, 0, width, height)
	if (scene.size) {
		painter.paint(ctx, scene, width, height, now)
	} else {
		painter.release()
	}
	const next = scene.nextChange(now)
	if (next === 0) {
		requestPaint()
	} else if (next !== null) {
		delayedPaint = window.setTimeout(paint, next)
	}
}

/**
 * Paint on the next animation frame
 */
function requestPaint() {
	frameRequest ??= requestAnimationFrame(paint)
}

window.TALK_DESKTOP.annotations.on('scene', (list: { a: string, s: AnStroke, done: boolean, name?: string }[]) => {
	scene.clear()
	for (const item of list) {
		if (item.name) {
			scene.names.set(item.a, item.name)
		}
		scene.put(item.a, item.s, item.done)
	}
	paint()
})

window.TALK_DESKTOP.annotations.on('change', (change: SceneChange) => {
	applyChange(scene, change)
	// At once, not on the next animation frame: what is on the screen must never be older than
	// the change, or a stroke already gone shows up again for a moment
	paint()
})

window.addEventListener('resize', requestPaint)

/*
 * The presenter draws in the window: the drawing layer paints the strokes then, with the
 * presenter's own ones at once. Loaded only when needed: most of the time the window only paints.
 */
let stopDrawing: (() => void) | null = null
/** Counts the starts and stops: a stop while a start loads cancels it */
let drawToken = 0

window.TALK_DESKTOP.annotations.on('draw', async (on: boolean, sessionId: string | null) => {
	const token = ++drawToken
	stopDrawing?.()
	stopDrawing = null
	canvas.style.visibility = ''
	if (!on || !sessionId) {
		return
	}
	const { startOwnDrawing } = await import('./ownDrawing.ts')
	const stop = await startOwnDrawing(sessionId, scene.names)
	if (token !== drawToken) {
		stop()
		return
	}
	stopDrawing = stop
	canvas.style.visibility = 'hidden'
})
