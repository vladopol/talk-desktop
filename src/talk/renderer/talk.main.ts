/**
 * SPDX-FileCopyrightText: 2022 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { setupAnnotationCapture } from '../../annotations/talk/index.ts'
import { BUILD_CONFIG } from '../../shared/build.config.ts'
import { setupWebPage } from '../../shared/setupWebPage.js'
import { setupScreenshareIndicator } from './screensharing/screenshareIndicator.ts'
import { createTalkDesktopApp } from './TalkDesktop.app.ts'
import { setupTitleBarPointer } from './titleBarPointer.ts'
import { setupTitleTooltips } from './titleTooltips.ts'

import '../../shared/assets/styles.css'
import '@nextcloud/talk/src/icons.css'
import './talk.styles.css'

await setupWebPage()

// Mark the shared screen with a border while a screen is being shared
setupScreenshareIndicator()

// Paint the strokes of the participants into the own screen shares, see ANNOTATIONS.md.
// After the indicator: the previews of the screensharing dialog stay unpainted.
if (BUILD_CONFIG.annotations !== false) {
	setupAnnotationCapture()
}

// The draggable title bar gets no pointer events on Windows and Linux, the main process reports the mouse there
setupTitleBarPointer()

// Native tooltips of title attributes do not show up on macOS
setupTitleTooltips()

await createTalkDesktopApp()

// HOTFIX: prevent invalid links <a href="#"> used in NcListItem as a button from breaking routing in Vue Router 4 with Hash History
// TODO: fix on NcListItem side and use real buttons instead of <a href="#">
document.addEventListener('click', (event) => {
	const emptyAnchorLink = (event.target as HTMLElement).closest('a[href="#"]')
	if (emptyAnchorLink) {
		event.preventDefault()
	}
})
