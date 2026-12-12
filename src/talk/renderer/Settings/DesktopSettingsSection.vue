<!--
  - SPDX-FileCopyrightText: 2024 Nextcloud GmbH and Nextcloud contributors
  - SPDX-License-Identifier: AGPL-3.0-or-later
  -->

<script setup lang="ts">
import { t } from '@nextcloud/l10n'
import { storeToRefs } from 'pinia'
import NcFormBox from '@nextcloud/vue/components/NcFormBox'
import NcFormBoxSwitch from '@nextcloud/vue/components/NcFormBoxSwitch'
import NcFormGroup from '@nextcloud/vue/components/NcFormGroup'
import NcRadioGroup from '@nextcloud/vue/components/NcRadioGroup'
import NcRadioGroupButton from '@nextcloud/vue/components/NcRadioGroupButton'
import IconThemeLightDark from 'vue-material-design-icons/ThemeLightDark.vue'
import IconWeatherNight from 'vue-material-design-icons/WeatherNight.vue'
import IconWeatherSunny from 'vue-material-design-icons/WeatherSunny.vue'
import DesktopSettingsSectionRelaunchNote from './components/DesktopSettingsSectionRelaunchNote.vue'
import UiFormBoxAudioOutput from './components/UiFormBoxAudioOutput.vue'
import UiFormBoxSelectNative from './components/UiFormBoxSelectNative.vue'
import UiFormGroupZoom from './components/UiFormGroupZoom.vue'
import { BUILD_CONFIG } from '../../../shared/build.config.ts'
import { usePrefersContrastMore } from '../../../shared/usePrefersContrastMore.ts'
import { useAppConfigStore } from './appConfig.store.ts'
import { useAppConfigValue } from './useAppConfigValue.ts'
import { useLaunchAtStartup } from './useLaunchAtStartup.ts'
import { useTristateToggle } from './useTristateToggle.ts'

const isLinux = window.systemInfo.isLinux
const isMac = window.systemInfo.isMac
const isWindows = window.systemInfo.isWindows

const { isRelaunchRequired } = storeToRefs(useAppConfigStore())

const launchAtStartup = useLaunchAtStartup()
const launchAtStartupInBackground = useAppConfigValue('launchAtStartupInBackground')

const skipUpdateCheck = useAppConfigValue('skipUpdateCheck')
const releaseChannel = useAppConfigValue('releaseChannel')
const releaseChannelOptions = [
	// TRANSLATORS: Stable release update channel
	{ label: t('talk_desktop', 'Stable'), value: 'stable' },
	// TRANSLATORS: Beta release update channel
	{ label: t('talk_desktop', 'Beta'), value: 'beta' },
]
const theme = useAppConfigValue('theme')
const highContrastToggle = useTristateToggle(
	useAppConfigValue('highContrast'),
	usePrefersContrastMore(),
	['default', 'enabled', 'disabled'],
)

const dyslexicFont = useAppConfigValue('dyslexicFont')

const systemTitleBar = useAppConfigValue('systemTitleBar')
const monochromeTrayIcon = useAppConfigValue('monochromeTrayIcon')
const zoomFactor = useAppConfigValue('zoomFactor')

const showNotificationChat = useAppConfigValue('showNotificationChat')
const showNotificationCall = useAppConfigValue('showNotificationCall')
const playSoundChat = useAppConfigValue('playSoundChat')
const playSoundCall = useAppConfigValue('playSoundCall')
const enableCallbox = useAppConfigValue('enableCallbox')
const notificationLevelOptions = [
	{ label: t('talk_desktop', 'Always'), value: 'always' },
	{ label: t('talk_desktop', 'When not in "Do not disturb"'), value: 'respect-dnd' },
	{ label: t('talk_desktop', 'Never'), value: 'never' },
]

const secondarySpeaker = useAppConfigValue('secondarySpeaker')
const secondarySpeakerDevice = useAppConfigValue('secondarySpeakerDevice')

const remoteControlAvailable = BUILD_CONFIG.remoteControl !== false && (isWindows || isMac || (isLinux && !window.systemInfo.isWayland))
const allowRemoteControl = useAppConfigValue('allowRemoteControl')
const remoteControlClipboard = useAppConfigValue('remoteControlClipboard')
const remoteControlDescription = isMac
	? t('talk_desktop', 'You confirm every time. Needs the Accessibility permission (System Settings → Privacy & Security → Accessibility, on macOS 27 Device Control and Data Access); after installing a new version of the app, remove the app there with − and add it again with +, then restart it.')
	: t('talk_desktop', 'You confirm every time')
</script>

<template>
	<div class="desktop-settings-section">
		<DesktopSettingsSectionRelaunchNote v-if="isRelaunchRequired" />

		<NcFormBox v-if="!isLinux">
			<NcFormBoxSwitch v-model="launchAtStartup" :label="t('talk_desktop', 'Launch at startup')" />
			<NcFormBoxSwitch v-if="launchAtStartup" v-model="launchAtStartupInBackground" :label="t('talk_desktop', 'Launch in background')" />
		</NcFormBox>

		<NcFormBox v-if="!skipUpdateCheck">
			<!-- TRANSLATORS: A distribution channel where an app will be updated from -->
			<UiFormBoxSelectNative v-model="releaseChannel" :label="t('talk_desktop', 'Update channel')" :options="releaseChannelOptions" />
		</NcFormBox>

		<NcRadioGroup v-model="theme" :label="t('talk_desktop', 'Theme')">
			<NcRadioGroupButton :label="t('talk_desktop', 'System default')" value="default">
				<template #icon>
					<IconThemeLightDark :size="20" />
				</template>
			</NcRadioGroupButton>
			<NcRadioGroupButton :label="t('talk_desktop', 'Light')" value="light">
				<template #icon>
					<IconWeatherSunny :size="20" />
				</template>
			</NcRadioGroupButton>
			<NcRadioGroupButton :label="t('talk_desktop', 'Dark')" value="dark">
				<template #icon>
					<IconWeatherNight :size="20" />
				</template>
			</NcRadioGroupButton>
		</NcRadioGroup>

		<NcFormGroup :label="t('talk_desktop', 'System integration')">
			<NcFormBox>
				<NcFormBoxSwitch v-model="monochromeTrayIcon" :label="t('talk_desktop', 'Use monochrome tray icon')" />
				<NcFormBoxSwitch v-model="systemTitleBar" :label="t('talk_desktop', 'Use system title bar')" />
			</NcFormBox>
		</NcFormGroup>

		<NcFormGroup :label="t('talk_desktop', 'Accessibility')">
			<NcFormBox>
				<NcFormBoxSwitch
					v-model="highContrastToggle"
					:label="t('talk_desktop', 'High contrast')" />
				<NcFormBoxSwitch
					v-model="dyslexicFont"
					:label="t('talk_desktop', 'Dyslexia font')"
					:description="t('talk_desktop', 'Use OpenDyslexic font, created to help with some symptoms of dyslexia')" />
			</NcFormBox>
		</NcFormGroup>

		<UiFormGroupZoom v-model="zoomFactor" />

		<NcFormGroup v-if="remoteControlAvailable" :label="t('talk_desktop', 'Screen sharing')">
			<NcFormBox>
				<NcFormBoxSwitch
					v-model="allowRemoteControl"
					:label="t('talk_desktop', 'Allow giving control of a shared screen')"
					:description="remoteControlDescription" />
				<NcFormBoxSwitch
					v-if="allowRemoteControl"
					v-model="remoteControlClipboard"
					:label="t('talk_desktop', 'Shared clipboard (text) while controlled')" />
			</NcFormBox>
		</NcFormGroup>

		<NcFormGroup :label="t('talk_desktop', 'Notifications & Sounds')">
			<NcFormBox>
				<UiFormBoxSelectNative v-model="showNotificationChat" :label="t('talk_desktop', 'Show chat notification banner')" :options="notificationLevelOptions" />
				<UiFormBoxSelectNative v-model="playSoundChat" :label="t('talk_desktop', 'Play chat notification sound')" :options="notificationLevelOptions" />
				<UiFormBoxSelectNative v-model="showNotificationCall" :label="t('talk_desktop', 'Show call notification banner')" :options="notificationLevelOptions" />
				<UiFormBoxSelectNative v-model="playSoundCall" :label="t('talk_desktop', 'Play call notification sound')" :options="notificationLevelOptions" />
				<UiFormBoxSelectNative v-model="enableCallbox" :label="t('talk_desktop', 'Show call notification popup')" :options="notificationLevelOptions" />
			</NcFormBox>

			<NcFormBox>
				<NcFormBoxSwitch v-model="secondarySpeaker" :label="t('talk_desktop', 'Also repeat call notification on a secondary speaker')" />
				<UiFormBoxAudioOutput v-if="secondarySpeaker" v-model="secondarySpeakerDevice" :label="t('talk_desktop', 'Secondary speaker')" />
			</NcFormBox>
		</NcFormGroup>
	</div>
</template>

<style scoped>
.desktop-settings-section {
	display: flex;
	flex-direction: column;
	justify-content: stretch;
	gap: calc(6 * var(--default-grid-baseline));
}
</style>
