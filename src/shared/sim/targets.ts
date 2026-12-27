// Is it fast enough? How long a flow's caller waits, from the simulator's latencies, against the flow's target; and
// what each node's features promise (p50, p99, most requests per second) against what the simulation shows. Modelled,
// like everything the simulator says.
import { isSelfOrAncestor } from '../model/queries.ts'
import type { HxFlow, Model } from '../model/schema.ts'
import { Simulator, unitOf } from './engine.ts'
import type { Frame } from './engine.ts'
import { routes } from './paths.ts'

export interface FlowHop {
  nodeId: string
  ms: number
}

export interface FlowLatency {
  flowId: string
  /** What the caller waits, in ms. */
  totalMs: number
  targetMs: number | null
  over: boolean
  /** The parts waited for, in order. */
  hops: FlowHop[]
  /** The part that uses up the target first when it slows down, and how many times slower it may get. */
  tightest: { nodeId: string; factor: number } | null
}

/**
 * The time a flow's caller waits: every part a request goes on to and waits for. What follows an asynchronous step
 * happens after the answer, so it does not count; parts sharing one service's capacity count once per visit to it.
 */
export function flowLatency(m: Model, f: HxFlow, frame: Pick<Frame, 'nodes'>): FlowLatency {
  const same = (a: string, b: string): boolean => isSelfOrAncestor(m, a, b) || isSelfOrAncestor(m, b, a)
  const ms = (id: string): number => frame.nodes[id]?.latencyMs ?? 0
  const hops: FlowHop[] = []
  /** Reached after an asynchronous step: nobody waits for these. */
  const later: string[] = []
  const waited: string[] = []
  /** Capacities already waited for. */
  const units = new Set<string>()
  for (const st of f.steps) {
    const c = m.connectors[st.connectorId]
    // A reply takes no time of its own: the work was counted on the way in.
    if (c === undefined || st.direction === 'B') continue
    if (waited.length === 0 && later.length === 0) {
      waited.push(c.source)
      if (ms(c.source) > 0) hops.push({ nodeId: c.source, ms: ms(c.source) })
    }
    units.add(unitOf(m, waited[0] ?? c.source))
    const detached = later.some((x) => same(x, c.source)) && !waited.some((x) => same(x, c.source))
    // The request came in at a service and goes on from a part inside it: that part did work of its own.
    if (!detached && !units.has(unitOf(m, c.source)) && waited.some((x) => isSelfOrAncestor(m, x, c.source))) {
      units.add(unitOf(m, c.source))
      waited.push(c.source)
      if (ms(c.source) > 0) hops.push({ nodeId: c.source, ms: ms(c.source) })
    }
    if (c.sync === 'async' || detached) {
      later.push(c.target)
      continue
    }
    waited.push(c.target)
    units.add(unitOf(m, c.target))
    if (unitOf(m, c.source) !== unitOf(m, c.target) && ms(c.target) > 0) hops.push({ nodeId: c.target, ms: ms(c.target) })
  }
  const totalMs = hops.reduce((a, h) => a + h.ms, 0)
  // A part visited twice slows the flow down twice.
  const perNode = new Map<string, number>()
  for (const h of hops) perNode.set(h.nodeId, (perNode.get(h.nodeId) ?? 0) + h.ms)
  const slowest = [...perNode].sort((a, b) => b[1] - a[1])[0]
  const target = f.targetMs
  return {
    flowId: f.id,
    totalMs,
    targetMs: target,
    over: target !== null && totalMs > target,
    hops,
    tightest: target === null || totalMs > target || slowest === undefined ? null : { nodeId: slowest[0], factor: 1 + (target - totalMs) / slowest[1] },
  }
}

/** Every flow that has a target, over it first. */
export function flowTargets(m: Model, frame: Pick<Frame, 'nodes'>): FlowLatency[] {
  return Object.values(m.flows)
    .filter((f) => f.targetMs !== null && f.steps.length > 0)
    .map((f) => flowLatency(m, f, frame))
    .sort((a, b) => Number(b.over) - Number(a.over) || b.totalMs / Math.max(1, b.targetMs ?? 1) - a.totalMs / Math.max(1, a.targetMs ?? 1))
}

export interface SlaMiss {
  nodeId: string
  featureId: string
  kind: 'p50' | 'p99' | 'rps'
  limit: number
  actual: number
}

/** Features that promise more than the simulation shows: too slow (with everything they wait for), or too much load. */
export function slaMisses(m: Model, frame: Pick<Frame, 'nodes'>): SlaMiss[] {
  const next = new Map<string, string[]>()
  for (const r of routes(m)) {
    if (r.connector !== undefined && r.connector.sync !== 'sync') continue
    const list = next.get(r.from)
    if (list === undefined) next.set(r.from, [r.to])
    else list.push(r.to)
  }
  const known = new Map<string, number>()
  const walking = new Set<string>()
  // Cut short by a loop: right only for the walk it was found on, so it is not kept for the next.
  let partial = new Map<string, number>()
  // The slowest chain it waits for, as the simulator's end-to-end latency has it; one shared capacity counts once.
  const wait = (id: string, from: string | null): { ms: number; cut: boolean } => {
    const own = from !== null && unitOf(m, from) === unitOf(m, id) ? 0 : (frame.nodes[id]?.latencyMs ?? 0)
    const whole = known.get(id)
    if (whole !== undefined) return { ms: own + whole, cut: false }
    const part = partial.get(id)
    if (part !== undefined) return { ms: own + part, cut: true }
    if (walking.has(id)) return { ms: 0, cut: true }
    walking.add(id)
    let below = 0
    let cut = false
    for (const to of next.get(id) ?? []) {
      const w = wait(to, id)
      below = Math.max(below, w.ms)
      cut ||= w.cut
    }
    walking.delete(id)
    ;(cut ? partial : known).set(id, below)
    return { ms: own + below, cut }
  }
  const out: SlaMiss[] = []
  for (const n of Object.values(m.nodes)) {
    const promised = n.features.filter((f) => f.sla !== null && f.status !== 'removed')
    const nf = frame.nodes[n.id]
    if (promised.length === 0 || nf === undefined || nf.rps <= 0) continue
    partial = new Map()
    const actual = wait(n.id, null).ms
    for (const f of promised) {
      if (f.sla?.p99Ms != null && actual > f.sla.p99Ms) out.push({ nodeId: n.id, featureId: f.id, kind: 'p99', limit: f.sla.p99Ms, actual })
      else if (f.sla?.p50Ms != null && actual > f.sla.p50Ms) out.push({ nodeId: n.id, featureId: f.id, kind: 'p50', limit: f.sla.p50Ms, actual })
    }
    // Load is known for the node, not per feature: it is only over when it exceeds what all of them take together.
    const served = n.features.filter((f) => f.category === 'api' && f.status !== 'removed')
    const most = served.reduce((a, f) => a + (f.sla?.maxRps ?? Infinity), 0)
    if (served.length > 0 && nf.rps > most) out.push({ nodeId: n.id, featureId: served[0]?.id ?? '', kind: 'rps', limit: most, actual: nf.rps })
  }
  return out
}

/** The architecture at its normal load with nothing failing, once the simulation has settled. */
export function steadyFrame(m: Model, multiplier = 1): Frame {
  const sim = new Simulator(m)
  let f = sim.step({ multiplier, profile: 'constant', faults: [] })
  for (let i = 0; i < 11; i++) f = sim.step({ multiplier, profile: 'constant', faults: [] })
  return f
}
