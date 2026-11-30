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

import { applyChange, paintScene, Scene } from '../scene.ts'

const scene = new Scene()
const canvas = document.getElementById('strokes') as HTMLCanvasElement
const ctx = canvas.getContext('2d')!
let frameRequest: number | null = null

/**
 * Paint the strokes, again on every frame while a laser fades
 */
function paint() {
	frameRequest = null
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
	// Shapes being dragged are left out, as in the video: where this window is captured, they
	// would be there twice for the drawer
	paintScene(ctx, scene, width, height, now, { finishedShapesOnly: true })
	if (scene.animated) {
		requestPaint()
	}
}

/**
 * Paint on the next animation frame
 */
function requestPaint() {
	frameRequest ??= requestAnimationFrame(paint)
}

window.TALK_DESKTOP.annotations.on('scene', (list: { a: string, s: AnStroke, done: boolean }[]) => {
	scene.clear()
	for (const item of list) {
		scene.put(item.a, item.s, item.done)
	}
	requestPaint()
})

window.TALK_DESKTOP.annotations.on('change', (change: SceneChange) => {
	applyChange(scene, change)
	requestPaint()
})

window.addEventListener('resize', requestPaint)
