<!--
  - SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script setup lang="ts">
import type { Component } from 'vue'
import type { ToolbarTool } from './tools.ts'

import { t } from '@nextcloud/l10n'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import IconArrowTopRight from 'vue-material-design-icons/ArrowTopRight.vue'
import IconClose from 'vue-material-design-icons/Close.vue'
import IconCursorDefaultOutline from 'vue-material-design-icons/CursorDefaultOutline.vue'
import IconCursorMove from 'vue-material-design-icons/CursorMove.vue'
import IconDotsGrid from 'vue-material-design-icons/DotsGrid.vue'
import IconDotsHorizontal from 'vue-material-design-icons/DotsHorizontal.vue'
import IconEllipseOutline from 'vue-material-design-icons/EllipseOutline.vue'
import IconEraser from 'vue-material-design-icons/Eraser.vue'
import IconFormatListNumbered from 'vue-material-design-icons/FormatListNumbered.vue'
import IconFormatText from 'vue-material-design-icons/FormatText.vue'
import IconMarker from 'vue-material-design-icons/Marker.vue'
import IconMinus from 'vue-material-design-icons/Minus.vue'
import IconPencilOutline from 'vue-material-design-icons/PencilOutline.vue'
import IconRectangleOutline from 'vue-material-design-icons/RectangleOutline.vue'
import IconRedo from 'vue-material-design-icons/Redo.vue'
import IconRhombusOutline from 'vue-material-design-icons/RhombusOutline.vue'
import IconTrashCanOutline from 'vue-material-design-icons/TrashCanOutline.vue'
import IconTriangleOutline from 'vue-material-design-icons/TriangleOutline.vue'
import IconUndo from 'vue-material-design-icons/Undo.vue'
import IconLaser from './IconLaser.vue'
import { COLORS, hasColor, TOOL_KEYS } from './tools.ts'

const props = defineProps<{
	tool: ToolbarTool
	/** Colour of each tool */
	colors: Partial<Record<ToolbarTool, string>>
	/** Thickness of each tool: 0 thin, 1 medium, 2 thick, see tools.ts */
	sizes: Partial<Record<ToolbarTool, number>>
	canUndo: boolean
	canRedo: boolean
	canClear: boolean
	/** In the call's top bar: nothing to drag, no shadow */
	docked: boolean
	/** Whether the strokes show their numbers, for everyone */
	numbers: boolean
	/** The stroke picked with the move tool: its options change it */
	selection: { key: string, tool: ToolbarTool, color: string, size: number } | null
}>()

const emit = defineEmits<{
	'update:tool': [tool: ToolbarTool]
	color: [tool: ToolbarTool, color: string]
	size: [tool: ToolbarTool, size: number]
	undo: []
	redo: []
	clear: []
	close: []
	/** The handle is grabbed */
	drag: [event: PointerEvent]
	/** Show or hide the numbers */
	numbers: [on: boolean]
	/** Change the picked stroke */
	restyle: [style: { color?: string, size?: number }]
}>()

type Group = { id: string, label: string, tools: { tool: ToolbarTool, label: string, icon: Component }[], options: boolean }

/** Tools grouped as on the toolbar: a group shows the last tool picked from it */
const GROUPS: Group[] = [
	{ id: 'cursor', label: t('talk_desktop', 'Cursor'), tools: [{ tool: 'cursor', label: `${t('talk_desktop', 'Cursor')} — Esc`, icon: IconCursorDefaultOutline }], options: false },
	{ id: 'move', label: t('talk_desktop', 'Move drawings'), tools: [{ tool: 'move', label: t('talk_desktop', 'Move drawings: drag one, Delete removes it'), icon: IconCursorMove }], options: false },
	{
		id: 'pen',
		label: t('talk_desktop', 'Pen'),
		tools: [
			{ tool: 'pen', label: t('talk_desktop', 'Pen'), icon: IconPencilOutline },
			{ tool: 'marker', label: t('talk_desktop', 'Highlighter'), icon: IconMarker },
		],
		options: true,
	},
	{
		id: 'line',
		label: t('talk_desktop', 'Arrow'),
		tools: [
			{ tool: 'arrow', label: t('talk_desktop', 'Arrow'), icon: IconArrowTopRight },
			{ tool: 'line', label: t('talk_desktop', 'Line'), icon: IconMinus },
			{ tool: 'dashed', label: t('talk_desktop', 'Dashed line'), icon: IconDotsHorizontal },
		],
		options: true,
	},
	{
		id: 'shape',
		label: t('talk_desktop', 'Shapes'),
		tools: [
			{ tool: 'rect', label: t('talk_desktop', 'Rectangle'), icon: IconRectangleOutline },
			{ tool: 'diamond', label: t('talk_desktop', 'Diamond'), icon: IconRhombusOutline },
			{ tool: 'ellipse', label: t('talk_desktop', 'Ellipse'), icon: IconEllipseOutline },
			{ tool: 'triangle', label: t('talk_desktop', 'Triangle'), icon: IconTriangleOutline },
		],
		options: true,
	},
	{ id: 'text', label: t('talk_desktop', 'Text'), tools: [{ tool: 'text', label: t('talk_desktop', 'Text'), icon: IconFormatText }], options: true },
	{ id: 'eraser', label: t('talk_desktop', 'Eraser'), tools: [{ tool: 'eraser', label: t('talk_desktop', 'Eraser'), icon: IconEraser }], options: false },
	{ id: 'laser', label: t('talk_desktop', 'Laser pointer'), tools: [{ tool: 'laser', label: t('talk_desktop', 'Laser pointer'), icon: IconLaser }], options: true },
]

/**
 * @param item - A tool of a group
 * @return Its name, with its key if it has one
 */
const titleOf = (item: Group['tools'][number]) => TOOL_KEYS[item.tool] ? `${item.label} — ${TOOL_KEYS[item.tool]}` : item.label

const SIZE_LABELS = [t('talk_desktop', 'Thin'), t('talk_desktop', 'Medium'), t('talk_desktop', 'Thick')]

/** The tool each group shows */
const picked = ref<Record<string, ToolbarTool>>(Object.fromEntries(GROUPS.map((group) => [group.id, group.tools[0]!.tool])))
/** The group whose options are open */
const openGroup = ref<string | null>(null)

/*
 * The options open under their button, out of the toolbar: in the call's top bar they would be
 * cut off at its edge otherwise
 */
const groupButtons = new Map<string, HTMLElement>()
/** The open options: a ref inside v-for, so Vue keeps it as a list */
const optionsElements = ref<HTMLElement[]>([])
const optionsStyle = ref<Record<string, string>>({})

/**
 * @param id - Group id
 * @param element - Its button, or null when it is removed
 */
function setGroupButton(id: string, element: unknown) {
	if (element instanceof HTMLElement) {
		groupButtons.set(id, element)
	} else {
		groupButtons.delete(id)
	}
}

/**
 * Close the options on a click anywhere else
 *
 * @param event - pointerdown anywhere
 */
function onOutsidePointerDown(event: PointerEvent) {
	const target = event.target as Node
	const button = openGroup.value ? groupButtons.get(openGroup.value) : null
	if (!optionsElements.value.some((element) => element.contains(target)) && !button?.contains(target)) {
		openGroup.value = null
	}
}

watch(openGroup, (id) => {
	document.removeEventListener('pointerdown', onOutsidePointerDown, true)
	const button = id ? groupButtons.get(id) : null
	if (!button) {
		return
	}
	const rect = button.getBoundingClientRect()
	optionsStyle.value = {
		top: `${rect.bottom + 6}px`,
		left: `${Math.min(Math.max(rect.left + rect.width / 2, 130), window.innerWidth - 130)}px`,
	}
	document.addEventListener('pointerdown', onOutsidePointerDown, true)
})

onBeforeUnmount(() => document.removeEventListener('pointerdown', onOutsidePointerDown, true))

/** What the open options are about: the picked stroke, or the tool in use */
const target = computed(() => openGroup.value === 'move' && props.selection
	? { ...props.selection, stroke: true }
	: { tool: props.tool, color: props.colors[props.tool] ?? '', size: props.sizes[props.tool] ?? 1, stroke: false })

/**
 * @param color - Picked colour
 */
function chooseColor(color: string) {
	if (target.value.stroke) {
		emit('restyle', { color })
	} else {
		emit('color', props.tool, color)
	}
}

/**
 * @param size - Picked thickness, 0…2
 */
function chooseSize(size: number) {
	if (target.value.stroke) {
		emit('restyle', { size })
	} else {
		emit('size', props.tool, size)
	}
}

// Picking a stroke shows what can be changed about it
watch(() => props.selection?.key, (picked) => {
	if (picked) {
		openGroup.value = 'move'
	} else if (openGroup.value === 'move') {
		openGroup.value = null
	}
})

// A tool picked by its key: its group shows it from now on
watch(() => props.tool, (tool) => {
	const group = GROUPS.find((item) => item.tools.some((entry) => entry.tool === tool))
	if (group) {
		picked.value[group.id] = tool
	}
})

const activeGroup = computed(() => GROUPS.find((group) => group.tools.some((item) => item.tool === props.tool))?.id)

/**
 * @param group - The group
 */
function shown(group: Group) {
	return group.tools.find((item) => item.tool === picked.value[group.id]) ?? group.tools[0]!
}

/**
 * A click on a group: picks its tool, or opens its options when it is picked already
 *
 * @param group - The group
 */
function onGroupClick(group: Group) {
	if (activeGroup.value === group.id && (group.options || (group.id === 'move' && props.selection))) {
		openGroup.value = openGroup.value === group.id ? null : group.id
		return
	}
	openGroup.value = null
	emit('update:tool', picked.value[group.id]!)
}

/**
 * @param group - The group
 * @param tool - A tool of it
 */
function pick(group: Group, tool: ToolbarTool) {
	picked.value[group.id] = tool
	emit('update:tool', tool)
}
</script>

<template>
	<div
		class="annotation-toolbar"
		:class="{ 'annotation-toolbar--docked': docked }"
		role="toolbar"
		:aria-label="t('talk_desktop', 'Drawing tools')"
		@keydown.esc="openGroup = null">
		<span
			v-if="!docked"
			class="annotation-toolbar__handle"
			:title="t('talk_desktop', 'Move the toolbar')"
			@pointerdown="emit('drag', $event)">
			<IconDotsGrid :size="18" />
		</span>

		<div v-for="group in GROUPS" :key="group.id" class="annotation-toolbar__group">
			<button
				:ref="(element) => setGroupButton(group.id, element)"
				type="button"
				class="annotation-toolbar__button"
				:class="{ 'annotation-toolbar__button--active': activeGroup === group.id }"
				:aria-pressed="activeGroup === group.id"
				:aria-label="shown(group).label"
				:aria-keyshortcuts="TOOL_KEYS[shown(group).tool]"
				:title="titleOf(shown(group))"
				@click="onGroupClick(group)">
				<component :is="shown(group).icon" :size="20" />
				<span
					v-if="hasColor(shown(group).tool)"
					class="annotation-toolbar__color-dot"
					:style="{ backgroundColor: colors[shown(group).tool] }" />
			</button>

			<Teleport to="body">
				<div
					v-if="openGroup === group.id"
					ref="optionsElements"
					class="annotation-toolbar__options"
					:style="optionsStyle">
					<div v-if="group.tools.length > 1" class="annotation-toolbar__row">
						<button
							v-for="item in group.tools"
							:key="item.tool"
							type="button"
							class="annotation-toolbar__button"
							:class="{ 'annotation-toolbar__button--active': tool === item.tool }"
							:aria-label="item.label"
							:aria-keyshortcuts="TOOL_KEYS[item.tool]"
							:title="titleOf(item)"
							@click="pick(group, item.tool)">
							<component :is="item.icon" :size="20" />
						</button>
					</div>
					<div v-if="hasColor(target.tool)" class="annotation-toolbar__row">
						<button
							v-for="value in COLORS"
							:key="value"
							type="button"
							class="annotation-toolbar__swatch"
							:class="{ 'annotation-toolbar__swatch--active': value === target.color }"
							:style="{ backgroundColor: value }"
							:aria-label="value"
							@click="chooseColor(value)" />
					</div>
					<div class="annotation-toolbar__row">
						<button
							v-for="(label, index) in SIZE_LABELS"
							:key="index"
							type="button"
							class="annotation-toolbar__button"
							:class="{ 'annotation-toolbar__button--active': index === target.size }"
							:aria-label="label"
							:title="label"
							@click="chooseSize(index)">
							<span class="annotation-toolbar__size" :style="{ width: `${4 + index * 4}px`, height: `${4 + index * 4}px` }" />
						</button>
					</div>
				</div>
			</Teleport>
		</div>

		<button
			type="button"
			class="annotation-toolbar__button"
			:class="{ 'annotation-toolbar__button--active': numbers }"
			:aria-pressed="numbers"
			:aria-label="numbers ? t('talk_desktop', 'Hide the numbers of the drawings') : t('talk_desktop', 'Number the drawings, for everyone')"
			:title="numbers ? t('talk_desktop', 'Hide the numbers of the drawings') : t('talk_desktop', 'Number the drawings, for everyone')"
			@click="emit('numbers', !numbers)">
			<IconFormatListNumbered :size="20" />
		</button>

		<span class="annotation-toolbar__separator" />

		<button
			type="button"
			class="annotation-toolbar__button"
			:disabled="!canUndo"
			:aria-label="t('talk_desktop', 'Undo')"
			:title="t('talk_desktop', 'Undo')"
			@click="emit('undo')">
			<IconUndo :size="20" />
		</button>
		<button
			type="button"
			class="annotation-toolbar__button"
			:disabled="!canRedo"
			:aria-label="t('talk_desktop', 'Redo')"
			:title="t('talk_desktop', 'Redo')"
			@click="emit('redo')">
			<IconRedo :size="20" />
		</button>
		<button
			type="button"
			class="annotation-toolbar__button"
			:disabled="!canClear"
			:aria-label="t('talk_desktop', 'Erase everything')"
			:title="t('talk_desktop', 'Erase everything')"
			@click="emit('clear')">
			<IconTrashCanOutline :size="20" />
		</button>
		<button
			type="button"
			class="annotation-toolbar__button"
			:aria-label="t('talk_desktop', 'Stop drawing')"
			:title="t('talk_desktop', 'Stop drawing')"
			@click="emit('close')">
			<IconClose :size="20" />
		</button>
	</div>
</template>

<style scoped>
.annotation-toolbar {
	display: flex;
	align-items: center;
	gap: 2px;
	padding: 4px;
	border-radius: var(--border-radius-large);
	background-color: var(--color-main-background);
	color: var(--color-main-text);
	box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
	pointer-events: auto;
	user-select: none;
}

.annotation-toolbar__handle {
	display: flex;
	align-items: center;
	padding: 0 2px;
	color: var(--color-text-maxcontrast);
	cursor: grab;
	touch-action: none;
}

.annotation-toolbar__handle:active {
	cursor: grabbing;
}

.annotation-toolbar__group {
	position: relative;
}

.annotation-toolbar__button {
	position: relative;
	display: flex;
	align-items: center;
	justify-content: center;
	width: 34px;
	height: 34px;
	min-height: 0;
	margin: 0;
	padding: 0;
	border: none;
	border-radius: var(--border-radius-element, var(--border-radius-large));
	background: transparent;
	color: inherit;
	cursor: pointer;
}

.annotation-toolbar__button:hover:not(:disabled) {
	background-color: var(--color-background-hover);
}

.annotation-toolbar__button:disabled {
	opacity: 0.4;
	cursor: default;
}

.annotation-toolbar__button--active,
.annotation-toolbar__button--active:hover:not(:disabled) {
	background-color: var(--color-primary-element-light);
	color: var(--color-primary-element-light-text);
}

.annotation-toolbar__color-dot {
	position: absolute;
	bottom: 4px;
	right: 4px;
	width: 7px;
	height: 7px;
	border-radius: 50%;
	box-shadow: 0 0 0 1px var(--color-main-background);
}

.annotation-toolbar__separator {
	width: 1px;
	height: 24px;
	margin: 0 4px;
	background-color: var(--color-border);
}

.annotation-toolbar--docked {
	padding: 0;
	background-color: transparent;
	box-shadow: none;
}

.annotation-toolbar__options {
	position: fixed;
	z-index: 100000;
	display: flex;
	flex-direction: column;
	gap: 6px;
	padding: 6px;
	border-radius: var(--border-radius-large);
	background-color: var(--color-main-background);
	box-shadow: 0 2px 8px rgba(0, 0, 0, 0.3);
	transform: translateX(-50%);
}

.annotation-toolbar__row {
	display: flex;
	gap: 4px;
	justify-content: center;
}

.annotation-toolbar__swatch {
	width: 22px;
	height: 22px;
	min-height: 0;
	margin: 0;
	padding: 0;
	border: 1px solid var(--color-border-dark);
	border-radius: 50%;
	cursor: pointer;
}

.annotation-toolbar__swatch--active {
	box-shadow: 0 0 0 2px var(--color-main-background), 0 0 0 4px var(--color-primary-element);
}

.annotation-toolbar__size {
	display: block;
	border-radius: 50%;
	background-color: currentColor;
}
</style>
