// A flow's latency target: how long its caller may wait, how long it takes in the simulator's model at normal load,
// and how much slower one part may get before the target is missed.
import { useMemo } from 'react'
import type { HxFlow, Model } from '@shared/model/schema.ts'
import { flowLatency, steadyFrame } from '@shared/sim/targets.ts'
import type { FlowLatency } from '@shared/sim/targets.ts'
import type { Frame } from '@shared/sim/engine.ts'
import { cn } from '../lib/cn.ts'
import { edit } from '../state/actions.ts'
import { useModel } from '../canvas/useScene.ts'
import { NumberInput, Row } from './inspector/fields.tsx'

const frames = new WeakMap<Model, Frame>()
/** The model at its normal load, worked out once however many places show it. */
export function steadyOf(m: Model): Frame {
  let f = frames.get(m)
  if (f === undefined) frames.set(m, (f = steadyFrame(m)))
  return f
}

export const waitText = (ms: number): string => (ms >= 1000 ? `${Number((ms / 1000).toPrecision(3))} s` : `${ms >= 10 ? Math.round(ms) : Number(ms.toPrecision(2))} ms`)

/** "Room to spare: Payments could get 2.4× slower before it is missed." */
export function slackText(m: Model, l: FlowLatency): string {
  if (l.targetMs === null) return ''
  if (l.over) {
    const slowest = [...l.hops].sort((a, b) => b.ms - a.ms)[0]
    return `${waitText(l.totalMs - l.targetMs)} over. ${slowest === undefined ? '' : `The slowest part is ${m.nodes[slowest.nodeId]?.name ?? slowest.nodeId} (${waitText(slowest.ms)}).`}`
  }
  if (l.tightest === null) return ''
  const f = l.tightest.factor
  return `${m.nodes[l.tightest.nodeId]?.name ?? l.tightest.nodeId} may get ${f >= 10 ? Math.floor(f) : (Math.floor(f * 10) / 10).toFixed(1)}× slower before it is missed.`
}

export function FlowTarget({ flow, readOnly }: { flow: HxFlow; readOnly: boolean }): React.JSX.Element {
  const m = useModel()
  const l = useMemo(() => (flow.steps.length === 0 ? null : flowLatency(m, flow, steadyOf(m))), [m, flow])
  return (
    <div className="mt-2 border-t pt-1.5">
      <Row label="Answer within" hint="The longest the caller should wait for an answer">
        <NumberInput value={flow.targetMs} suffix="ms" min={1} max={3_600_000} placeholder="no target" readOnly={readOnly} onChange={(targetMs) => edit([{ op: 'updateFlow', id: flow.id, patch: { targetMs } }], { coalesceKey: `flow:${flow.id}:target`, label: 'flow target' })} />
      </Row>
      {l !== null && l.totalMs > 0 && (
        <p className="text-[11px] text-muted-foreground" title="From each part's latency in the simulator, at normal load. Steps after an asynchronous one do not count: nobody waits for them.">
          Takes about <span className={cn('font-medium', l.targetMs === null ? 'text-foreground' : l.over ? 'text-destructive' : 'text-success')}>{waitText(l.totalMs)}</span> (modelled). {slackText(m, l)}
        </p>
      )}
    </div>
  )
}
