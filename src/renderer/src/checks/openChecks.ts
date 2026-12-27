// Opens the Code checks dialog on one of its tabs.
import { setUi } from '../state/store.ts'

export const CHECK_TABS = ['changes', 'evidence', 'scan', 'traffic'] as const
export type CheckTab = (typeof CHECK_TABS)[number]

export function openChecks(tab: CheckTab): void {
  setUi({ checks: tab })
}
