// Whether the diagram and the panels beside it may be edited: in Edit mode, and only while today's model is what they
// show. With a commit, a roadmap phase or a proposal on screen, an edit would land on a diagram nobody is looking at.
import { reviewedOps } from '../canvas/useReview.ts'
import { useTime } from '../time/timeStore.ts'
import { getState, useStore } from './store.ts'
import type { StoreState } from './store.ts'

/** These show today's model whatever the diagram was last set to. */
const TODAY_VIEWS: ReadonlySet<StoreState['ui']['view']> = new Set(['tables', 'roadmap', 'decisions'])

const editable = (s: StoreState, past: boolean): boolean =>
  s.ui.mode === 'edit' && (TODAY_VIEWS.has(s.ui.view) || (!past && s.ui.asOf === null && reviewedOps(s.ai) === null))

export const canEditDiagram = (): boolean => editable(getState(), useTime.getState().at !== null)

export function useCanEditDiagram(): boolean {
  const past = useTime((t) => t.at !== null)
  return useStore((s) => editable(s, past))
}
