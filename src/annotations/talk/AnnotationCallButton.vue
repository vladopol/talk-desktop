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
 * when the presenter's Talk Desktop can take strokes.
 */

const props = defineProps<{
	viewer: Viewer
}>()

const visible = computed(() => props.viewer.canDraw(props.viewer.view.presenter))
const label = computed(() => props.viewer.view.drawing ? t('talk_desktop', 'Stop drawing') : t('talk_desktop', 'Draw on the screen'))
</script>

<template>
	<NcButton
		v-if="visible"
		:variant="viewer.view.drawing ? 'primary' : 'tertiary'"
		:aria-label="label"
		:aria-pressed="viewer.view.drawing"
		:title="label"
		@click="viewer.setDrawing(!viewer.view.drawing)">
		<template #icon>
			<IconDraw :size="20" />
		</template>
	</NcButton>
</template>
