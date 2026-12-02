<!--
  - SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
  - SPDX-License-Identifier: AGPL-3.0-or-later
-->

<script setup lang="ts">
import type { Viewer } from './viewer.ts'

import { t } from '@nextcloud/l10n'
import { computed } from 'vue'
import NcButton from '@nextcloud/vue/components/NcButton'
import IconDraw from 'vue-material-design-icons/Draw.vue'

/*
 * "Draw" in the call's bottom bar: turns the drawing mode on for the screen share shown big,
 * when the presenter's Talk Desktop can take strokes. While sharing, and not looking at someone
 * else's share that can be drawn on, it turns drawing over the own screen on.
 */

const props = defineProps<{
	viewer: Viewer
	ownScreen: { available: boolean, drawing: boolean }
	drawOwn: (on: boolean) => void
}>()

const onShare = computed(() => props.viewer.view.presenter !== props.viewer.sessionId && props.viewer.canDraw(props.viewer.view.presenter))
const own = computed(() => !onShare.value && props.ownScreen.available)
const visible = computed(() => onShare.value || own.value)
const active = computed(() => own.value ? props.ownScreen.drawing : props.viewer.view.drawing)
const label = computed(() => active.value
	? t('talk_desktop', 'Stop drawing')
	: own.value ? t('talk_desktop', 'Draw on your screen') : t('talk_desktop', 'Draw on the screen'))

/**
 * Turn the drawing on or off
 */
function toggle() {
	if (own.value) {
		props.drawOwn(!props.ownScreen.drawing)
	} else {
		props.viewer.setDrawing(!props.viewer.view.drawing)
	}
}
</script>

<template>
	<NcButton
		v-if="visible"
		:variant="active ? 'primary' : 'tertiary'"
		:aria-label="label"
		:aria-pressed="active"
		:title="label"
		@click="toggle">
		<template #icon>
			<IconDraw :size="20" />
		</template>
	</NcButton>
</template>
