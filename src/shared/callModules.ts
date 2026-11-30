/**
 * SPDX-FileCopyrightText: 2026 Nextcloud GmbH and Nextcloud contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/*
 * Talk (spreed) calls one connector, OCA.Talk.Desktop.remoteControl, at its mount points in the
 * call. Several modules of Talk Desktop hang on it: the remote control and drawing over a screen
 * share. This puts them behind the one connector, so that spreed needs no change for each.
 */

import type { AttachOptions } from '../remote-control/talk/channel.ts'
import type { MountScreenOptions } from '../remote-control/talk/index.ts'

export type CallModule = {
	attach: (options: AttachOptions) => void | Promise<void>
	mountScreen: (options: MountScreenOptions) => () => void
	mountCallButton: (element: HTMLElement) => () => void
	mountToolbarSlot?: (element: HTMLElement) => () => void
}

/**
 * @param modules - The modules in the build, from bottom to top
 * @return The connector, or undefined when there is no module
 */
export function combineCallModules(modules: (CallModule | undefined)[]): CallModule | undefined {
	const list = modules.filter((module): module is CallModule => !!module)
	if (list.length <= 1) {
		return list[0]
	}

	return {
		attach(options) {
			for (const module of list) {
				module.attach(options)
			}
		},

		mountScreen(options) {
			// Talk's zoom is paused while any of the modules takes the mouse
			const controlled = list.map(() => false)
			const unmounts = list.map((module, index) => module.mountScreen({
				...options,
				setControlled(value: boolean) {
					controlled[index] = value
					options.setControlled(controlled.some(Boolean))
				},
			}))
			return () => unmounts.forEach((unmount) => unmount())
		},

		mountCallButton(element) {
			// The mount point is laid out for one button: in a row, as the buttons next to it
			Object.assign(element.style, { display: 'flex', alignItems: 'center', gap: 'var(--default-grid-baseline)' })
			const unmounts = list.map((module) => {
				const slot = element.appendChild(document.createElement('span'))
				slot.style.display = 'contents'
				const unmount = module.mountCallButton(slot)
				return () => {
					unmount()
					slot.remove()
				}
			})
			return () => unmounts.forEach((unmount) => unmount())
		},

		mountToolbarSlot(element) {
			const unmounts = list.map((module) => module.mountToolbarSlot?.(element) ?? (() => {}))
			return () => unmounts.forEach((unmount) => unmount())
		},
	}
}
