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
import { LayeredPainter, paintStroke, strokeBounds, strokeKey, TEXT_LINE_HEIGHT } from '../scene.ts'
import { ECHO_LIMIT, echoPart, FALLBACK_DELAY, isNewerThanVideo, sameStroke, ShapeCovers, shownIndex } from './echo.ts'
import { COLORS, DEFAULT_COLORS, hasColor, LASER_COLOR, LASER_WIDTHS, LINE_WIDTHS, MARKER_WIDTHS, TEXT_SIZES, toolOfKey } from './tools.ts'
import { VideoSync } from './videoSync.ts'

/*
 * Over the big screen share of another participant: the surface to draw on, the drawer's own
 * strokes until the video shows them, and the toolbar.
 *
 * Without a video it is the presenter drawing in the window over the own screen: there it
 * paints all the strokes, and lets the mouse through to the screen where nothing is to be done.
 */

const props = defineProps<{
	viewer: Viewer
	presenter: string
	/** The screen share, or null over the presenter's own screen */
	video: HTMLVideoElement | null
	/**
	 * The presenter draws: all the strokes are painted here, at once, none are left to the video.
	 * Over the own screen (no video) or over a preview of the own share without the strokes.
	 */
	paintAll?: boolean
	/** Pause Talk's own zoom and hide its bottom bar */
	setControlled: (controlled: boolean) => void
	/** The mount point in the call's top bar, when the call shows one */
	toolbarSlot: ShallowRef<HTMLElement | null>
	/** The name of a participant as the presenter shows it next to their strokes, or '' */
	nameOf: (sessionId: string) => string
}>()

const emit = defineEmits<{
	/** Over the own screen: whether the mouse is wanted here, or goes through to the screen */
	pointer: [wanted: boolean]
	/**
	 * Over the own screen: where the toolbar, its menus and the text field are, in the window.
	 * Where the window gets no mouse moves while it lets the mouse through (Linux), the main
	 * process looks where the pointer is itself.
	 */
	controls: [rects: { x: number, y: number, width: number, height: number }[]]
}>()

/** Whether everything is painted here, see paintAll */
const paintsAll = !!props.paintAll || !props.video

/** In the call's top bar the toolbar covers nothing of the screen; without one it floats over it */
const topBar = computed(() => props.toolbarSlot.value)

const STORAGE_KEY = 'talk-desktop:annotations'

/**
 * Where the toolbar is over the presenter's own screen is kept apart: there it starts at the top
 * of the screen, wherever it was put over someone else's share
 */
const POSITION_KEY = props.video ? 'position' : 'ownScreenPosition'

/** The settings of the toolbar, kept between calls: a colour and a thickness per tool, and its place */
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
		const place = saved[POSITION_KEY]
		if (typeof place?.x === 'number' && typeof place?.y === 'number') {
			position = place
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
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- kept as it is, with the other place
		const saved: any = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') ?? {}
		localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...saved, colors: colors.value, sizes: sizes.value, [POSITION_KEY]: position.value }))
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
 * Which own changes the video shows, and the covers of shapes being dragged: see videoSync.ts
 * and echo.ts
 */
let videoSync: VideoSync | null = null
let shapeCovers: ShapeCovers | null = null
let stopFrames: (() => void) | null = null

const root = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const toolbar = ref<HTMLElement | null>(null)

watch(drawing, (value) => {
	props.setControlled(value)
	if (value) {
		tool.value = tool.value === 'cursor' ? 'pen' : tool.value
		nextTick(placeToolbar)
	} else {
		shapeCovers?.clear()
		videoSync?.stop()
	}
}, { immediate: true })
watch(topBar, () => nextTick(placeToolbar))

/**
 * The frame inside the video element: shown with object-fit: contain, possibly zoomed by Talk
 * before drawing started
 */
function frameRect() {
	if (!props.video) {
		// Over the own screen: the window is where the shared screen or window is
		const rect = root.value?.getBoundingClientRect()
		return rect && rect.width && rect.height ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null
	}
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
/** The pointer that draws, erases or drags: another one (a second finger, a pen) is ignored meanwhile */
let activePointer: number | null = null
/** The tool the pointer started with */
let gestureTool: ToolbarTool = 'pen'
/** Where the eraser was at the last pointer event */
let lastErasePoint: { x: number, y: number } | null = null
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
	// What the pointer was doing with the tool before is finished as it is
	finishGesture()
	selected.value = null
	requestPaint()
})
/** The text being typed, where it goes in the frame, 0…1 */
const textInput = ref<{ x: number, y: number, value: string } | null>(null)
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
	return drawTool === 'marker' ? MARKER_WIDTHS : drawTool === 'text' ? TEXT_SIZES : drawTool === 'laser' ? LASER_WIDTHS : LINE_WIDTHS
}

/**
 * @param event - pointerdown on the surface
 */
function onPointerDown(event: PointerEvent) {
	if (event.button !== 0 || activePointer !== null) {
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
			lastErasePoint = null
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
			shapeCovers?.start(strokeKey(key[0], key[1]), props.viewer.scene.value.get(key[0], key[1])?.stroke)
			break
		}
		case 'text': {
			textInput.value = { x: point.x, y: point.y, value: '' }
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
	if (!isPainting.value) {
		return
	}
	activePointer = event.pointerId
	gestureTool = tool.value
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
	// Some 8 pixels around the pointer, however big the video is shown, and all the way from
	// where it was: a fast stroke of the eraser skips no thin line
	props.viewer.eraseAt(point.x, point.y, point.frame.width / point.frame.height, 8 / point.frame.height, lastErasePoint ?? undefined)
	lastErasePoint = { x: point.x, y: point.y }
}

/**
 * @param event - pointermove on the surface
 */
function onPointerMove(event: PointerEvent) {
	if (!isPainting.value || event.pointerId !== activePointer) {
		return
	}
	// The points the browser merged into this event, for a smooth line on a slow frame. The frame
	// is measured once: a layout read for each of them may lay the whole page out again.
	const events = event.getCoalescedEvents?.() ?? []
	follow(events.length ? events : [event])
}

/**
 * Follow the pointer of the gesture
 *
 * @param events - Where it went, oldest first
 */
function follow(events: { clientX: number, clientY: number }[]) {
	const frame = frameRect()
	const points = events.map((item) => toFrame(item, frame)).filter((point) => point !== null)
	if (gestureTool === 'eraser') {
		for (const point of points) {
			if (point.inside) {
				eraseAt(point)
			} else {
				lastErasePoint = null
			}
		}
	} else if (gestureTool === 'move') {
		const last = points[points.length - 1]
		if (last) {
			props.viewer.moveBy(last.x - lastMovePoint.x, last.y - lastMovePoint.y)
			lastMovePoint = { x: last.x, y: last.y }
		}
	} else {
		// All at once: the stroke is copied and painted once per event, not per point
		props.viewer.moveThrough(points)
	}
}

/**
 * The pointer is released: where it is released counts too
 *
 * @param event - pointerup on the surface
 */
function onPointerUp(event: PointerEvent) {
	if (event.pointerId !== activePointer) {
		return
	}
	if (isPainting.value) {
		follow([event])
	}
	finishGesture()
}

/**
 * The pointer is cancelled or its capture lost: the system took it, or the surface went
 *
 * @param event - pointercancel or lostpointercapture
 */
function onPointerLost(event: PointerEvent) {
	if (event.pointerId === activePointer) {
		finishGesture()
	}
}

/**
 * Finish what the pointer does, as it is now: the stroke is kept, the dragged one stays where it is
 */
function finishGesture() {
	if (!isPainting.value) {
		return
	}
	isPainting.value = false
	activePointer = null
	lastErasePoint = null
	if (gestureTool === 'move') {
		props.viewer.endMove()
	} else if (gestureTool !== 'eraser') {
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
	// Keys of an input method composing a word are its own
	if (event.isComposing || event.keyCode === 229) {
		return
	}
	if (event.key === 'Escape') {
		textInput.value = null
	} else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
		// Enter alone starts a new line; the text is placed by Ctrl/Cmd+Enter or a click beside it
		event.preventDefault()
		commitText()
	}
}

/** Grows when the layer or the video changes size: what is placed by the frame is placed again */
const layoutTick = ref(0)

/** The border and the side padding of the text field, px: the text in it starts this far in */
const TEXT_BORDER = 1
const TEXT_PADDING = 2

/**
 * The text field where the text goes in the frame, its letters where the video will show them:
 * same size and line spacing, kept where it is in the frame when the window is resized, and no
 * wider or taller than the frame leaves
 */
const textStyle = computed(() => {
	void layoutTick.value
	const input = textInput.value
	const frame = frameRect()
	const rootRect = root.value?.getBoundingClientRect()
	if (!input || !frame || !rootRect) {
		return {}
	}
	const fontSize = Math.max(widthFor('text') / 1000 * frame.height, 6)
	// The video paints the first line from the top of its letters; the field puts half of the
	// spacing between lines above it
	const halfLeading = (TEXT_LINE_HEIGHT - 1) / 2 * fontSize
	const left = frame.left - rootRect.left + input.x * frame.width - TEXT_BORDER - TEXT_PADDING
	const top = frame.top - rootRect.top + input.y * frame.height - TEXT_BORDER - halfLeading
	return {
		left: `${left}px`,
		top: `${top}px`,
		maxWidth: `${Math.max(frame.left - rootRect.left + frame.width - left, 4 * fontSize)}px`,
		maxHeight: `${Math.max(frame.top - rootRect.top + frame.height - top, fontSize * TEXT_LINE_HEIGHT)}px`,
		color: colorFor('text'),
		fontSize: `${fontSize}px`,
		lineHeight: String(TEXT_LINE_HEIGHT),
	}
})

/**
 * Shortcuts while drawing: undo, redo, Escape back to the cursor, and a letter for each tool
 * (TOOL_KEYS). Listened to before Talk's own keys, so that R picks the rectangle instead of
 * raising the hand; Talk's other keys are not used here and stay Talk's.
 *
 * @param event - keydown anywhere in the window
 */
function onKeyDown(event: KeyboardEvent) {
	const target = event.target as HTMLElement | null
	if (!drawing.value || target?.closest('input, textarea, [contenteditable="true"]')) {
		return
	}
	const mod = event.ctrlKey || event.metaKey
	const keyTool = mod || event.altKey || event.shiftKey ? undefined : toolOfKey(event.code)
	if (keyTool) {
		event.preventDefault()
		event.stopPropagation()
		if (!event.repeat && keyTool !== tool.value) {
			// As a click on another tool: a text being typed is kept, see commitText
			if (textInput.value) {
				commitText()
			}
			tool.value = keyTool
		}
	} else if (mod && event.code === 'KeyZ') {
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
		// A stroke dragged or drawn stays as it is now, see finishGesture
		event.preventDefault()
		tool.value = 'cursor'
	}
}

/*
 * The own strokes over the video, only the newest part that the video cannot show yet: see
 * echo.ts. How long the video takes is measured while drawing.
 */
let frameRequest: number | null = null
/** A paint later: a name held still next to a stroke fades only after a while */
let delayedPaint: number | null = null
/** All the strokes over the presenter's own screen, the finished ones kept painted */
const painter = new LayeredPainter()

watch(drawing, (value) => {
	if (!value) {
		// The Viewer finished what was drawn or dragged; nothing of it is left here
		isPainting.value = false
		activePointer = null
		lastErasePoint = null
		textInput.value = null
		selected.value = null
		painter.release()
	}
})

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
	// Lasers gone: here too, or they fill the own copy up to the limit and new ones show no more
	props.viewer.expire(now)
	let next: number | null
	ctx.save()
	ctx.scale(ratio, ratio)
	ctx.translate(frame.left - rootRect.left, frame.top - rootRect.top)
	ctx.beginPath()
	ctx.rect(0, 0, frame.width, frame.height)
	ctx.clip()
	if (paintsAll) {
		// The presenter's own drawing: everything is painted here
		const scene = props.viewer.scene.value
		scene.numbers = props.viewer.view.numbers
		painter.paint(ctx, scene, frame.width, frame.height, now, ratio)
		next = scene.nextChange(now)
	} else {
		next = paintOwn(ctx, frame, now) ? 0 : null
	}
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
	// Keep painting until the video shows all of the own strokes, or until nothing fades
	if (next === 0) {
		requestPaint()
	} else if (next !== null && delayedPaint === null) {
		delayedPaint = window.setTimeout(() => {
			delayedPaint = null
			requestPaint()
		}, next)
	}
}

/**
 * The own changes the video does not show yet, over it
 *
 * @param ctx - Translated to the frame
 * @param frame - The frame on the screen
 * @param frame.width - In pixels
 * @param frame.height - In pixels
 * @param now - performance.now()
 * @return Whether anything is still to come in the video
 */
function paintOwn(ctx: CanvasRenderingContext2D, frame: { width: number, height: number }, now: number) {
	const me = props.viewer.sessionId
	const { width, height } = frame
	// The changes the frame shown now carries, when the frames are matched; otherwise reckoned by time
	const shownN = videoSync?.shownN ?? null
	const time = { now, clock: videoSync?.clock ?? now, delay: FALLBACK_DELAY }
	const dragged = isPainting.value && tool.value === 'move' && selected.value ? strokeKey(...selected.value) : null
	let pending = false
	for (const entry of props.viewer.scene.value.entries.values()) {
		const key = strokeKey(entry.author, entry.stroke.id)
		const versions = props.viewer.sent.get(key) ?? []
		let shown: number | null = null
		if (shownN !== null && versions.length) {
			shown = shownIndex(versions, shownN)
			// The copies before the one shown are in no frame to come
			if (shown > 0) {
				versions.splice(0, shown)
				shown = 0
			}
		}
		const last = versions[versions.length - 1]

		// A moved or restyled stroke, of anyone: where it is now, over the lagging copy in the video
		const movedAt = props.viewer.movedAt.get(key)
		if (key === dragged || movedAt !== undefined) {
			const showsAll = key !== dragged && (shownN !== null
				? !last || (shown === versions.length - 1 && sameStroke(last.stroke, entry.stroke))
				: !isNewerThanVideo(movedAt!, time))
			if (!showsAll && (key === dragged || now - movedAt! < ECHO_LIMIT)) {
				shapeCovers?.paint(ctx, entry, width, height, versions, shown, time)
				paintStroke(ctx, entry, width, height, now)
				pending = true
				continue
			}
			props.viewer.movedAt.delete(key)
			shapeCovers?.drop(key)
			if (entry.author !== me) {
				props.viewer.sent.delete(key)
			}
		}
		if (entry.author !== me) {
			continue
		}

		let part: ReturnType<typeof echoPart>
		if (shownN === null) {
			part = echoPart(entry, time)
		} else if (!last) {
			// Not sent yet, or shown long since
			part = entry.done ? null : entry
		} else {
			const version = shown !== null && shown >= 0 ? versions[shown]! : null
			if (PATH_TOOLS.has(entry.stroke.k)) {
				const all = !!version?.done && version.len >= entry.stroke.p.length
				part = all ? null : echoPart(entry, time, version ? version.len / 2 : 0)
			} else {
				part = version?.done && sameStroke(version.stroke, entry.stroke) ? null : entry
			}
			// Whatever the video shows or not
			if (entry.done && now - last.at >= ECHO_LIMIT) {
				part = null
			}
		}
		if (part) {
			if (!PATH_TOOLS.has(entry.stroke.k)) {
				shapeCovers?.paint(ctx, entry, width, height, versions, shown, time)
			}
			paintStroke(ctx, part, width, height, now)
			pending = true
		} else if (entry.done) {
			// The video shows it all: nothing of it is kept, whether the frames are matched or not
			shapeCovers?.drop(key)
			props.viewer.sent.delete(key)
		}
	}
	return pending
}

/**
 * Paint on the next animation frame
 */
function requestPaint() {
	frameRequest ??= requestAnimationFrame(paintEcho)
}

watch(props.viewer.scene, requestPaint)
watch(drawing, requestPaint)
watch(() => props.viewer.view.numbers, requestPaint)

/*
 * Over the own screen the window lets the mouse through, but for the toolbar and while a tool
 * that draws is picked. The window gets the mouse moves even so, to find out.
 */
/** The toolbar, its menus and the text field: the mouse is wanted over them */
const CONTROLS = '.annotation-layer__toolbar, .annotation-toolbar__options, .annotation-layer__text'
const overControls = ref(false)
const draggingToolbar = ref(false)
const pointerWanted = computed(() => drawing.value && (tool.value !== 'cursor' || overControls.value || !!textInput.value || isPainting.value || draggingToolbar.value))
watch(pointerWanted, (wanted) => emit('pointer', wanted), { immediate: true })

/**
 * @param event - Any mouse move in the window
 */
function onWindowPointerMove(event: PointerEvent) {
	const target = event.target as Element | null
	overControls.value = !!target?.closest?.(CONTROLS)
}

let lastControls = ''

/**
 * Tell where the controls are, when that changed
 */
function reportControls() {
	const rects = drawing.value
		? [...document.querySelectorAll(CONTROLS)].map((element) => {
				const rect = element.getBoundingClientRect()
				return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
			}).filter((rect) => rect.width && rect.height)
		: []
	const key = JSON.stringify(rects)
	if (key !== lastControls) {
		lastControls = key
		emit('controls', rects)
	}
}
let controlsTimer: number | null = null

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
	// Over the own screen it starts below the menu bar or the taskbar at the top, if there is one
	const top = props.video ? 0 : Math.max(((window.screen as Screen & { availTop?: number }).availTop ?? 0) - window.screenY, 0)
	toolbarStyle.value = {
		left: `${Math.round(place.x * free.x)}px`,
		top: `${Math.round(place.y * free.y + (position.value ? 0 : top + 8))}px`,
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
	draggingToolbar.value = true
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
		draggingToolbar.value = false
		handle.removeEventListener('pointermove', onMove)
		handle.removeEventListener('pointerup', onUp)
		handle.removeEventListener('lostpointercapture', onUp)
	}
	handle.addEventListener('pointermove', onMove)
	handle.addEventListener('pointerup', onUp)
	handle.addEventListener('lostpointercapture', onUp)
}

const resizeObserver = new ResizeObserver(() => {
	layoutTick.value++
	placeToolbar()
	requestPaint()
})

onMounted(() => {
	if (props.video) {
		resizeObserver.observe(props.video)
	}
	if (props.video && !paintsAll) {
		videoSync = new VideoSync(props.video)
		shapeCovers = new ShapeCovers(props.video, props.nameOf)
		stopFrames = props.viewer.onFrames((f) => videoSync?.announce(f))
	} else if (!props.video) {
		window.addEventListener('pointermove', onWindowPointerMove, true)
		// The toolbar moves, menus open and close: a look now and then is enough
		controlsTimer = window.setInterval(reportControls, 200)
	}
	props.viewer.setPresenter(props.presenter)
	if (root.value) {
		resizeObserver.observe(root.value)
	}
	window.addEventListener('keydown', onKeyDown, true)
})

onBeforeUnmount(() => {
	stopFrames?.()
	shapeCovers?.clear()
	shapeCovers = null
	videoSync?.stop()
	videoSync = null
	resizeObserver.disconnect()
	window.removeEventListener('pointermove', onWindowPointerMove, true)
	if (controlsTimer !== null) {
		window.clearInterval(controlsTimer)
	}
	window.removeEventListener('keydown', onKeyDown, true)
	if (frameRequest !== null) {
		cancelAnimationFrame(frameRequest)
	}
	if (delayedPaint !== null) {
		window.clearTimeout(delayedPaint)
	}
	if (props.viewer.view.presenter === props.presenter) {
		props.viewer.setPresenter(null)
	}
})

const cursorClass = computed(() => `annotation-layer__surface--${tool.value}`)

/*
 * The laser's cursor of Excalidraw (MIT), as in Nextcloud Whiteboard, with its white back: the
 * shared screen may be dark. The point is the middle of its sparks.
 */
const LASER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent('<svg viewBox="0 0 24 24" stroke-width="1" width="28" height="28" xmlns="http://www.w3.org/2000/svg">'
	+ '<path d="M6.164 11.755a5.314 5.314 0 0 1-4.932-5.298 5.314 5.314 0 0 1 5.311-5.311 5.314 5.314 0 0 1 5.307 5.113l8.773 8.773a3.322 3.322 0 0 1 0 4.696l-.895.895a3.322 3.322 0 0 1-4.696 0l-8.868-8.868Z" style="fill:#fff"/>'
	+ '<path stroke="#1b1b1f" fill="#fff" d="m7.868 11.113 7.773 7.774a2.359 2.359 0 0 0 1.667.691 2.368 2.368 0 0 0 2.357-2.358c0-.625-.248-1.225-.69-1.667L11.201 7.78 9.558 9.469l-1.69 1.643v.001Zm10.273 3.606-3.333 3.333m-3.25-6.583 2 2m-7-7 3 3M3.664 3.625l1 1M2.529 6.922l1.407-.144m5.735-2.932-1.118.866M4.285 9.823l.758-1.194m1.863-6.207-.13 1.408"/>'
	+ '</svg>')}") 8 8, crosshair`
const surfaceStyle = computed(() => tool.value === 'laser' ? { cursor: LASER_CURSOR } : undefined)
</script>

<template>
	<div ref="root" class="annotation-layer">
		<canvas ref="canvas" class="annotation-layer__echo" />

		<div
			v-if="drawing && tool !== 'cursor'"
			class="annotation-layer__surface"
			:class="cursorClass"
			:style="surfaceStyle"
			@pointerdown="onPointerDown"
			@pointermove="onPointerMove"
			@pointerup="onPointerUp"
			@pointercancel="onPointerLost"
			@lostpointercapture="onPointerLost"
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
			wrap="off"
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
	/* Grows to the right as typed, down only by Enter: the server's styles give text fields a
	   fixed width, which made the field a few letters wide and wrap */
	width: auto;
	max-width: none;
	min-width: 4ch;
	height: auto;
	min-height: 0;
	max-height: none;
	white-space: pre;
	overflow-wrap: normal;
	overflow: hidden;
	margin: 0;
	/* As TEXT_PADDING and TEXT_BORDER */
	padding: 0 2px;
	border: 1px dashed currentColor;
	border-radius: 0;
	background: rgba(0, 0, 0, 0.15);
	font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
	font-weight: 600;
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
