// Whether the diagram and the panels beside it may be edited: in Edit mode, and only while today's model is what they
// show. With a commit, a roadmap phase or a proposal on screen, an edit would land on a diagram nobody is looking at.
import { useTime } from '../time/timeStore.ts'
import { getState, useStore } from './store.ts'
import type { StoreState } from './store.ts'

const onToday = (s: StoreState): boolean => s.ui.mode === 'edit' && s.ui.asOf === null && s.ai.review === null

export const canEditDiagram = (): boolean => onToday(getState()) && useTime.getState().at === null

export function useCanEditDiagram(): boolean {
  const today = useStore(onToday)
  const past = useTime((t) => t.at !== null)
  return today && !past
}
