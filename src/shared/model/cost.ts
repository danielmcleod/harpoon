// What the architecture costs to run, from the monthly figure entered on each part. Harpoon looks nothing up: a total
// is only as complete as the figures, so every total says how many parts have none.
import { ancestorsOf, descendantIds } from './queries.ts'
import { modelAsOf } from './roadmap.ts'
import type { HxNode, Model, NodeKind } from './schema.ts'

/** Kinds nobody pays to run on their own: people's devices, and parts of a service that share its bill. */
const FREE_KINDS: ReadonlySet<NodeKind> = new Set(['client', 'frontend', 'mobile', 'desktop', 'device', 'system', 'process', 'module'])

export interface CostTotal {
  monthly: number
  /** Parts with a figure. */
  known: number
  /** Parts that likely cost something and have no figure, on them or on anything inside or around them. */
  unknown: string[]
}

/** A part is there only as long as what it is inside: its status with those around it taken in. */
export function statusWithin(m: Model, n: HxNode): HxNode['status'] {
  const all = [n, ...ancestorsOf(m, n.id)].map((x) => x.status)
  for (const s of ['removed', 'planned', 'in-progress', 'deprecated'] as const) if (all.includes(s)) return s
  return 'existing'
}

function total(m: Model, counts: (n: HxNode) => boolean): CostTotal {
  let monthly = 0
  let known = 0
  const unknown: string[] = []
  for (const n of Object.values(m.nodes)) {
    if (!counts(n)) continue
    if (n.cost !== null) {
      monthly += n.cost.monthly
      known++
    } else if (!FREE_KINDS.has(n.kind) && !ancestorsOf(m, n.id).some((a) => a.cost !== null) && !descendantIds(m, n.id).some((d) => m.nodes[d]?.cost != null)) {
      unknown.push(n.id)
    }
  }
  return { monthly, known, unknown }
}

/** Everything on the diagram that is not removed, planned parts included. */
export const plannedCost = (m: Model): CostTotal => total(m, (n) => statusWithin(m, n) !== 'removed')

/** Once everything planned is built and everything deprecated is gone. */
export const costWhenDone = (m: Model): CostTotal => total(m, (n) => !['removed', 'deprecated'].includes(statusWithin(m, n)))

/** What runs today: nothing that is still planned or being built. */
export const costToday = (m: Model): CostTotal => total(m, (n) => ['existing', 'deprecated'].includes(statusWithin(m, n)))

/** What runs once a roadmap phase has landed (null: no such phase). What retires in it no longer costs anything. */
export function costAsOf(m: Model, phaseId: string): CostTotal | null {
  const p = modelAsOf(m, phaseId)
  if (p === null) return null
  const gone = new Set(p.summary.nodes.filter((c) => c.kind === 'removed').map((c) => c.id))
  return total(p.model, (n) => !gone.has(n.id))
}

/** A part and everything inside it. */
export function costOfSubtree(m: Model, id: string): number {
  return [id, ...descendantIds(m, id)].reduce((sum, x) => {
    const n = m.nodes[x]
    return n === undefined || statusWithin(m, n) === 'removed' ? sum : sum + (n.cost?.monthly ?? 0)
  }, 0)
}

/** An amount in the project's currency, without cents once they stop mattering. */
export function formatMoney(amount: number, currency: string, o: { signed?: boolean } = {}): string {
  const digits = Math.abs(amount) < 100 && !Number.isInteger(amount) ? 2 : 0
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits, ...(o.signed === true ? { signDisplay: 'exceptZero' as const } : {}) }).format(amount)
}
