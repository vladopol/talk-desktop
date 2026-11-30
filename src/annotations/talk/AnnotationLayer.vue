<!--
  - SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script setup lang="ts">
import type { ShallowRef } from 'vue'
import type { AnTool } from '../protocol.ts'
import type { ToolbarTool } from './tools.ts'
import type { Viewer } from './viewer.ts'

import { t } from '@nextcloud/l10n'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import AnnotationToolbar from './AnnotationToolbar.vue'
import { LIMITS, PATH_TOOLS, TOOLS } from '../protocol.ts'
import { paintStroke, strokeBounds, strokeKey } from '../scene.ts'
import { echoPart, FOLLOWED_TOOLS, isNewerThanVideo, ShapeCovers, VideoDelay } from './echo.ts'
import { COLORS, DEFAULT_COLORS, hasColor, LASER_COLOR, LINE_WIDTHS, MARKER_WIDTHS, TEXT_SIZES } from './tools.ts'
import { VideoTap } from './videoTap.ts'

/*
 * Over the big screen share of another participant: the surface to draw on, the drawer's own
 * strokes until the video shows them, and the toolbar.
 */

const props = defineProps<{
	viewer: Viewer
	presenter: string
	video: HTMLVideoElement
	/** Pause Talk's own zoom and hide its bottom bar */
	setControlled: (controlled: boolean) => void
	/** The mount point in the call's top bar, when the call shows one */
	toolbarSlot: ShallowRef<HTMLElement | null>
	/** The name of a participant as the presenter shows it next to their strokes, or '' */
	nameOf: (sessionId: string) => string
}>()

/** In the call's top bar the toolbar covers nothing of the screen; without one it floats over it */
const topBar = computed(() => props.toolbarSlot.value)

const STORAGE_KEY = 'talk-desktop:annotations'

/** The settings of the toolbar, kept between calls: a colour and a thickness per tool */
function loadSettings() {
	const colors: Partial<Record<ToolbarTool, string>> = { ...DEFAULT_COLORS }
	const sizes: Partial<Record<ToolbarTool, number>> = {}
	let position: { x: number, y: number } | null = null
	try {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- checked field by field
		const saved: any = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {}
		for (const name of Object.keys(DEFAULT_COLORS) as ToolbarTool[]) {
			if (COLORS.includes(saved.colors?.[name])) {
				colors[name] = saved.colors[name]
			}
		}
		for (const name of TOOLS) {
			if ([0, 1, 2].includes(saved.sizes?.[name])) {
				sizes[name] = saved.sizes[name]
			}
		}
		if (typeof saved.position?.x === 'number' && typeof saved.position?.y === 'number') {
			position = saved.position
		}
	} catch {
		// Only a convenience
	}
	return { colors, sizes, position }
}
const settings = loadSettings()

const tool = ref<ToolbarTool>('pen')
const colors = ref(settings.colors)
const sizes = ref(settings.sizes)
/** Position of the toolbar in the layer, as fractions of its free space; null: top centre */
const position = ref(settings.position)

watch([colors, sizes, position], () => {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify({ colors: colors.value, sizes: sizes.value, position: position.value }))
	} catch {
		// Only a convenience
	}
}, { deep: true })

/**
 * @param drawTool - A tool that draws
 */
function colorFor(drawTool: AnTool) {
	return hasColor(drawTool) ? colors.value[drawTool] ?? DEFAULT_COLORS[drawTool]! : LASER_COLOR
}

const drawing = computed(() => props.viewer.view.drawing && props.viewer.view.presenter === props.presenter)
const canClear = computed(() => {
	for (const entry of props.viewer.scene.value.entries.values()) {
		if (entry.stroke.k !== 'laser') {
			return true
		}
	}
	return false
})

/**
 * The pixels of the video, read in a worker; how long the video takes, and the covers of shapes
 * being dragged: see videoTap.ts and echo.ts
 */
let videoTap: VideoTap | null = null
let videoDelay: VideoDelay | null = null
let shapeCovers: ShapeCovers | null = null

const root = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)

watch(drawing, (value) => {
	props.setControlled(value)
	if (value) {
		tool.value = tool.value === 'cursor' ? 'pen' : tool.value
		nextTick(placeToolbar)
	} else {
		// Nothing to measure or cover: the worker stops reading the video
		shapeCovers?.clear()
		videoTap?.stop()
	}
}, { immediate: true })
watch(topBar, () => nextTick(placeToolbar))

/**
 * The frame inside the video element: shown with object-fit: contain, possibly zoomed by Talk
 * before drawing started
 */
function frameRect() {
	const { videoWidth, videoHeight } = props.video
	if (!videoWidth || !videoHeight) {
		return null
	}
	const rect = props.video.getBoundingClientRect()
	const scale = Math.min(rect.width / videoWidth, rect.height / videoHeight)
	const width = videoWidth * scale
	const height = videoHeight * scale
	return { left: rect.left + (rect.width - width) / 2, top: rect.top + (rect.height - height) / 2, width, height }
}

/**
 * @param event - A pointer event
 * @param event.clientX - Position in the window
 * @param event.clientY - Position in the window
 * @param frame - The frame on the screen, when it is known already
 * @return The position in the frame, 0…1, and whether it is inside of it
 */
function toFrame(event: { clientX: number, clientY: number }, frame = frameRect()) {
	if (!frame) {
		return null
	}
	const x = (event.clientX - frame.left) / frame.width
	const y = (event.clientY - frame.top) / frame.height
	return { x, y, inside: x >= 0 && x <= 1 && y >= 0 && y <= 1, frame }
}

const isPainting = ref(false)
/** The stroke picked with the move tool, shown with a frame around it */
const selected = ref<[string, number] | null>(null)
/** The picked stroke as the toolbar shows it: its tool, colour and thickness */
const selection = computed(() => {
	// Recomputed whenever the strokes change
	const scene = props.viewer.scene.value
	const entry = selected.value && scene.get(...selected.value)
	if (!entry || entry.stroke.k === 'laser') {
		return null
	}
	const kind = entry.stroke.k
	const widths = widthsFor(kind)
	// The nearest of the three thicknesses
	const size = widths.reduce((best, width, index) => Math.abs(width - entry.stroke.w) < Math.abs(widths[best]! - entry.stroke.w) ? index : best, 0)
	return { key: strokeKey(...selected.value!), tool: kind, color: entry.stroke.c, size }
})

/**
 * Change the picked stroke from the toolbar
 *
 * @param style - The change
 * @param style.color - New colour
 * @param style.size - New thickness, 0…2
 */
function onRestyle(style: { color?: string, size?: number }) {
	const current = selection.value
	if (!current || !selected.value) {
		return
	}
	props.viewer.restyle(selected.value, {
		...(style.color ? { c: style.color } : {}),
		...(style.size !== undefined ? { w: widthsFor(current.tool as AnTool)[style.size] } : {}),
	})
}

/** Where the pointer was at the last step of a move */
let lastMovePoint = { x: 0, y: 0 }
watch(tool, () => {
	selected.value = null
	requestPaint()
})
/** The text being typed, where it goes */
const textInput = ref<{ x: number, y: number, left: number, top: number, value: string } | null>(null)
const textArea = ref<HTMLTextAreaElement | null>(null)

/**
 * @param drawTool - A tool that draws
 */
function widthFor(drawTool: AnTool) {
	return widthsFor(drawTool)[sizes.value[drawTool] ?? 1]!
}

/**
 * @param drawTool - A tool that draws
 * @return Its thin, medium and thick widths
 */
function widthsFor(drawTool: AnTool) {
	return drawTool === 'marker' ? MARKER_WIDTHS : drawTool === 'text' ? TEXT_SIZES : LINE_WIDTHS
}

/**
 * @param event - pointerdown on the surface
 */
function onPointerDown(event: PointerEvent) {
	if (event.button !== 0) {
		return
	}
	event.preventDefault()
	const point = toFrame(event)
	if (!point?.inside) {
		return
	}
	if (textInput.value) {
		commitText()
		return
	}
	switch (tool.value) {
		case 'cursor':
			return
		case 'eraser':
			isPainting.value = true
			eraseAt(point)
			break
		case 'move': {
			const key = props.viewer.pick(point.x, point.y, point.frame.width / point.frame.height, 8 / point.frame.height)
			selected.value = key
			requestPaint()
			if (!key) {
				return
			}
			isPainting.value = true
			lastMovePoint = { x: point.x, y: point.y }
			props.viewer.beginMove(key)
			// The stroke lags behind in the video where it is dragged from: see ShapeCovers
			shapeCovers?.start(strokeKey(key[0], key[1]))
			break
		}
		case 'text': {
			const rootRect = root.value!.getBoundingClientRect()
			textInput.value = { x: point.x, y: point.y, left: event.clientX - rootRect.left, top: event.clientY - rootRect.top, value: '' }
			nextTick(() => textArea.value?.focus())
			return
		}
		default:
		{
			isPainting.value = true
			const id = props.viewer.begin(tool.value, colorFor(tool.value), widthFor(tool.value), point.x, point.y)
			// A shape lags behind in the video while it is dragged: see ShapeCovers
			if (id !== null && !PATH_TOOLS.has(tool.value)) {
				shapeCovers?.start(strokeKey(props.viewer.sessionId, id))
			}
		}
	}
	const surface = event.currentTarget as HTMLElement
	surface.setPointerCapture(event.pointerId)
}

/**
 * @param point - Where the eraser is
 * @param point.x - 0…1
 * @param point.y - 0…1
 * @param point.frame - The frame on the screen
 * @param point.frame.width - In pixels
 * @param point.frame.height - In pixels
 */
function eraseAt(point: { x: number, y: number, frame: { width: number, height: number } }) {
	// Some 8 pixels around the pointer, however big the video is shown
	props.viewer.eraseAt(point.x, point.y, point.frame.width / point.frame.height, 8 / point.frame.height)
}

/**
 * @param event - pointermove on the surface
 */
function onPointerMove(event: PointerEvent) {
	if (!isPainting.value) {
		return
	}
	// The points the browser merged into this event, for a smooth line on a slow frame. The frame
	// is measured once: a layout read for each of them may lay the whole page out again.
	const events = event.getCoalescedEvents?.() ?? [event]
	const frame = frameRect()
	for (const item of events.length ? events : [event]) {
		const point = toFrame(item, frame)
		if (!point) {
			continue
		}
		if (tool.value === 'eraser') {
			if (point.inside) {
				eraseAt(point)
			}
		} else if (tool.value === 'move') {
			props.viewer.moveBy(point.x - lastMovePoint.x, point.y - lastMovePoint.y)
			lastMovePoint = { x: point.x, y: point.y }
		} else {
			props.viewer.move(point.x, point.y)
		}
	}
}

/**
 * The pointer is released or lost
 */
function onPointerUp() {
	if (!isPainting.value) {
		return
	}
	isPainting.value = false
	if (tool.value === 'move') {
		props.viewer.endMove()
	} else if (tool.value !== 'eraser') {
		props.viewer.end()
	}
}

/**
 * Place the typed text
 */
function commitText() {
	const input = textInput.value
	textInput.value = null
	if (input?.value.trim()) {
		props.viewer.text(input.value, colorFor('text'), widthFor('text'), input.x, input.y)
	}
}

/**
 * @param event - keydown in the text field
 */
function onTextKeyDown(event: KeyboardEvent) {
	event.stopPropagation()
	if (event.key === 'Escape') {
		textInput.value = null
	} else if (event.key === 'Enter' && !event.shiftKey) {
		event.preventDefault()
		commitText()
	}
}

const textStyle = computed(() => {
	const frame = frameRect()
	const fontSize = frame ? widthFor('text') / 1000 * frame.height : 16
	return textInput.value
		? { left: `${textInput.value.left}px`, top: `${textInput.value.top}px`, color: colorFor('text'), fontSize: `${fontSize}px` }
		: {}
})

/**
 * Shortcuts while drawing: undo, redo, and Escape back to the cursor
 *
 * @param event - keydown anywhere in the window
 */
function onKeyDown(event: KeyboardEvent) {
	const target = event.target as HTMLElement | null
	if (!drawing.value || target?.closest('input, textarea, [contenteditable="true"]')) {
		return
	}
	const mod = event.ctrlKey || event.metaKey
	if (mod && event.code === 'KeyZ') {
		event.preventDefault()
		if (event.shiftKey) {
			props.viewer.redo()
		} else {
			props.viewer.undo()
		}
	} else if (mod && event.code === 'KeyY') {
		event.preventDefault()
		props.viewer.redo()
	} else if ((event.key === 'Delete' || event.key === 'Backspace') && selected.value) {
		event.preventDefault()
		props.viewer.remove(selected.value)
		selected.value = null
		requestPaint()
	} else if (event.key === 'Escape' && tool.value !== 'cursor') {
		event.preventDefault()
		tool.value = 'cursor'
	}
}

/*
 * The own strokes over the video, only the newest part that the video cannot show yet: see
 * echo.ts. How long the video takes is measured while drawing.
 */
let frameRequest: number | null = null

/**
 * Paint the part of the own strokes the video does not show yet
 */
function paintEcho() {
	frameRequest = null
	const element = canvas.value
	const frame = frameRect()
	if (!element || !root.value) {
		return
	}
	const rootRect = root.value.getBoundingClientRect()
	const ratio = window.devicePixelRatio || 1
	const width = Math.round(rootRect.width * ratio)
	const height = Math.round(rootRect.height * ratio)
	if (element.width !== width || element.height !== height) {
		element.width = width
		element.height = height
	}
	const ctx = element.getContext('2d')!
	ctx.clearRect(0, 0, width, height)
	if (!frame || !drawing.value) {
		return
	}
	const now = performance.now()
	const me = props.viewer.sessionId
	let pending = false
	ctx.save()
	ctx.scale(ratio, ratio)
	ctx.translate(frame.left - rootRect.left, frame.top - rootRect.top)
	ctx.beginPath()
	ctx.rect(0, 0, frame.width, frame.height)
	ctx.clip()
	const time = { now, clock: videoTap?.clock ?? now, delay: videoDelay?.delay ?? 0 }
	const dragged = isPainting.value && tool.value === 'move' && selected.value ? strokeKey(...selected.value) : null
	const followed = new Set<string>()
	for (const entry of props.viewer.scene.value.entries.values()) {
		const key = strokeKey(entry.author, entry.stroke.id)
		// A moved stroke, of anyone: where it is now, over the lagging copy in the video
		const movedAt = props.viewer.movedAt.get(key)
		if (key === dragged || (movedAt !== undefined && isNewerThanVideo(movedAt, time))) {
			shapeCovers?.paint(ctx, entry, frame.width, frame.height, time)
			paintStroke(ctx, entry, frame.width, frame.height, now)
			pending = true
			continue
		}
		if (movedAt !== undefined) {
			props.viewer.movedAt.delete(key)
		}
		if (entry.author !== me) {
			continue
		}
		// A pen or laser line: how far the video shows it is found in its frames
		const shown = FOLLOWED_TOOLS.has(entry.stroke.k) ? videoTap?.follow(key, entry.stroke.c, entry.stroke.p) : undefined
		if (shown !== undefined) {
			followed.add(key)
		}
		const part = echoPart(entry, time, shown)
		if (part) {
			shapeCovers?.paint(ctx, entry, frame.width, frame.height, time)
			paintStroke(ctx, part, frame.width, frame.height, now)
			pending = true
		} else {
			shapeCovers?.drop(key)
			if (entry.done && shown !== undefined) {
				videoTap?.complete(key)
			}
		}
	}
	videoTap?.retain(followed)
	// A frame around the stroke picked with the move tool: here only, never in the video
	const picked = selected.value && props.viewer.scene.value.get(...selected.value)
	if (picked) {
		const box = strokeBounds(picked.stroke, frame.width / frame.height)
		const margin = picked.stroke.w / 1000 * frame.height / 2 + 4
		ctx.save()
		ctx.setLineDash([5, 4])
		ctx.lineWidth = 1.5
		ctx.strokeStyle = '#ffffff'
		ctx.shadowColor = 'rgba(0, 0, 0, 0.8)'
		ctx.shadowBlur = 2
		ctx.strokeRect(box.x0 * frame.width - margin, box.y0 * frame.height - margin, (box.x1 - box.x0) * frame.width + margin * 2, (box.y1 - box.y0) * frame.height + margin * 2)
		ctx.restore()
	}
	ctx.restore()
	// Keep painting until the video shows all of the own strokes
	if (pending) {
		requestPaint()
	}
}

/**
 * Paint on the next animation frame
 */
function requestPaint() {
	frameRequest ??= requestAnimationFrame(paintEcho)
}

watch(props.viewer.scene, (scene) => {
	// The stroke being drawn tells how long the video takes
	for (const entry of scene.entries.values()) {
		if (!entry.done && entry.author === props.viewer.sessionId) {
			videoDelay?.offer(entry)
		}
	}
	requestPaint()
})
watch(drawing, requestPaint)

/*
 * The toolbar floats over the screen. It can be moved by its handle; its place is kept as a
 * fraction of the free space, so that it stays in the layer when the window is resized.
 */
const toolbarStyle = ref<Record<string, string>>({})

/**
 * Put the toolbar at its place
 */
function placeToolbar() {
	if (!root.value || !toolbar.value || topBar.value) {
		return
	}
	const free = {
		x: Math.max(root.value.clientWidth - toolbar.value.offsetWidth, 0),
		y: Math.max(root.value.clientHeight - toolbar.value.offsetHeight, 0),
	}
	const place = position.value ?? { x: 0.5, y: 0 }
	toolbarStyle.value = {
		left: `${Math.round(place.x * free.x)}px`,
		top: `${Math.round(place.y * free.y + (position.value ? 0 : 8))}px`,
	}
}

/**
 * Move the toolbar with the pointer that grabbed its handle
 *
 * @param event - pointerdown on the handle
 */
function onDragStart(event: PointerEvent) {
	if (!root.value || !toolbar.value) {
		return
	}
	event.preventDefault()
	const handle = event.currentTarget as HTMLElement
	handle.setPointerCapture(event.pointerId)
	const start = { x: event.clientX - toolbar.value.offsetLeft, y: event.clientY - toolbar.value.offsetTop }
	const onMove = (move: PointerEvent) => {
		const free = {
			x: Math.max(root.value!.clientWidth - toolbar.value!.offsetWidth, 1),
			y: Math.max(root.value!.clientHeight - toolbar.value!.offsetHeight, 1),
		}
		position.value = {
			x: Math.min(Math.max((move.clientX - start.x) / free.x, 0), 1),
			y: Math.min(Math.max((move.clientY - start.y) / free.y, 0), 1),
		}
		placeToolbar()
	}
	const onUp = () => {
		handle.removeEventListener('pointermove', onMove)
		handle.removeEventListener('pointerup', onUp)
		handle.removeEventListener('lostpointercapture', onUp)
	}
	handle.addEventListener('pointermove', onMove)
	handle.addEventListener('pointerup', onUp)
	handle.addEventListener('lostpointercapture', onUp)
}

const resizeObserver = new ResizeObserver(() => {
	placeToolbar()
	requestPaint()
})

onMounted(() => {
	videoTap = new VideoTap(props.video)
	videoDelay = new VideoDelay(videoTap)
	shapeCovers = new ShapeCovers(props.video, videoTap, props.nameOf)
	props.viewer.setPresenter(props.presenter)
	resizeObserver.observe(props.video)
	if (root.value) {
		resizeObserver.observe(root.value)
	}
	window.addEventListener('keydown', onKeyDown)
})

onBeforeUnmount(() => {
	videoDelay = null
	shapeCovers?.clear()
	shapeCovers = null
	videoTap?.stop()
	videoTap = null
	resizeObserver.disconnect()
	window.removeEventListener('keydown', onKeyDown)
	if (frameRequest !== null) {
		cancelAnimationFrame(frameRequest)
	}
	if (props.viewer.view.presenter === props.presenter) {
		props.viewer.setPresenter(null)
	}
})

const cursorClass = computed(() => `annotation-layer__surface--${tool.value}`)
</script>

<template>
	<div ref="root" class="annotation-layer">
		<canvas ref="canvas" class="annotation-layer__echo" />

		<div
			v-if="drawing && tool !== 'cursor'"
			class="annotation-layer__surface"
			:class="cursorClass"
			@pointerdown="onPointerDown"
			@pointermove="onPointerMove"
			@pointerup="onPointerUp"
			@lostpointercapture="onPointerUp"
			@contextmenu.prevent
			@dblclick.stop
			@wheel.stop.prevent />

		<textarea
			v-if="textInput"
			ref="textArea"
			v-model="textInput.value"
			class="annotation-layer__text"
			:style="textStyle"
			:placeholder="t('talk_desktop', 'Text')"
			:maxlength="LIMITS.MAX_TEXT"
			rows="1"
			@keydown="onTextKeyDown"
			@blur="commitText" />

		<Teleport :to="topBar ?? 'body'" :disabled="!topBar">
			<div
				v-if="drawing"
				ref="toolbar"
				class="annotation-layer__toolbar"
				:class="topBar ? 'annotation-layer__toolbar--top-bar' : 'annotation-layer__toolbar--floating'"
				:style="topBar ? undefined : toolbarStyle">
				<AnnotationToolbar
					v-model:tool="tool"
					:colors="colors"
					:sizes="sizes"
					:docked="!!topBar"
					:selection="selection"
					:numbers="viewer.view.numbers"
					:canUndo="viewer.view.canUndo"
					:canRedo="viewer.view.canRedo"
					:canClear="canClear"
					@color="(name, value) => colors[name] = value"
					@size="(name, value) => sizes[name] = value"
					@restyle="onRestyle"
					@numbers="(on) => viewer.setNumbers(on)"
					@undo="viewer.undo()"
					@redo="viewer.redo()"
					@clear="viewer.clearAll()"
					@close="viewer.setDrawing(false)"
					@drag="onDragStart" />
			</div>
		</Teleport>
	</div>
</template>

<style scoped>
.annotation-layer {
	position: absolute;
	inset: 0;
	pointer-events: none;
	/* Above the remote control layer: while drawing the mouse draws */
	z-index: 6;
}

.annotation-layer__echo {
	position: absolute;
	inset: 0;
	width: 100%;
	height: 100%;
}

.annotation-layer__surface {
	position: absolute;
	inset: 0;
	pointer-events: auto;
	touch-action: none;
	cursor: crosshair;
}

.annotation-layer__surface--text {
	cursor: text;
}

.annotation-layer__surface--eraser {
	cursor: cell;
}

.annotation-layer__surface--move {
	cursor: move;
}

.annotation-layer__text {
	position: absolute;
	min-width: 120px;
	min-height: 0;
	margin: 0;
	padding: 0 2px;
	border: 1px dashed currentColor;
	border-radius: 0;
	background: rgba(0, 0, 0, 0.15);
	font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
	font-weight: 600;
	line-height: 1.25;
	field-sizing: content;
	resize: none;
	pointer-events: auto;
}

.annotation-layer__toolbar {
	pointer-events: auto;
}

.annotation-layer__toolbar--floating {
	position: absolute;
	z-index: 1;
}

.annotation-layer__toolbar--top-bar {
	display: flex;
	flex: 0 0 auto;
	min-width: 0;
}
</style>
