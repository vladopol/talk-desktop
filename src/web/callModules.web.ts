/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * The call modules for the web build of Talk on the server: there a browser participant draws
 * over a screen share and controls a presenter's screen. Giving control and painting the
 * strokes into the video stay with Talk Desktop. The web build imports this file from the
 * Talk Desktop sources instead of a copy, and calls it where Talk Desktop's build calls
 * OCA.Talk.Desktop.remoteControl.
 */

import { getLanguage, register } from '@nextcloud/l10n'
import ru from '../../l10n/ru.json'
import { annotations } from '../annotations/talk/index.ts'
import { remoteControl } from '../remote-control/talk/index.ts'
import { combineCallModules } from '../shared/callModules.ts'

// The strings live in Talk Desktop's l10n (app id talk_desktop), which the server does not
// serve. Russian is the only language the strings of the modules are translated to, the
// others see the English source
if (getLanguage().split(/[-_]/)[0] === 'ru') {
	register('talk_desktop', (ru as { translations: Record<string, string> }).translations)
}

export const callModules = combineCallModules([remoteControl, annotations])!
