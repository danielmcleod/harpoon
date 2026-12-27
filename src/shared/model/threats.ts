// The threat review: weak spots an attacker could use, worked out from what the diagram records (who is outside, what
// is authenticated and encrypted, where regulated data goes), each under its STRIDE category. The threats are never
// stored: fixing the diagram makes one go away. Only what the team decided about one is saved, by its key.
import { channelEncrypted, connectorDataClasses, dataClassLabel, dataScope } from './governance.ts'
import { ancestorsOf, descendantIds } from './queries.ts'
import type { HxConnector, HxNode, Model, NodeKind, ThreatDecision } from './schema.ts'
import { ENTRY_KINDS } from '../sim/paths.ts'

export type Stride = 'Spoofing' | 'Tampering' | 'Repudiation' | 'Information disclosure' | 'Denial of service' | 'Elevation of privilege'
export type ThreatKind = 'no-auth' | 'open-store' | 'plain-text' | 'data-leaves' | 'trusts-caller' | 'no-rate-limit' | 'no-audit'

export interface Threat {
  /** `<kind>:<id>`: what a decision is saved under. */
  key: string
  kind: ThreatKind
  stride: Stride
  severity: 'high' | 'medium' | 'low'
  nodeId: string | null
  connectorId: string | null
  message: string
  fix: string
  /** What the team decided about it (null: still open). */
  decision: ThreatDecision | null
}

const STORES: ReadonlySet<NodeKind> = new Set(['database', 'cache', 'storage', 'search', 'warehouse', 'queue', 'stream'])
/** An auth field that says there is none. */
const NO_AUTH = /^(none|no|n\/?a|without|anonymous|off|disabled)\b|^(public|[?-]+)$/i

const authenticated = (c: HxConnector): boolean => {
  const auth = c.channelA.auth?.trim() ?? ''
  return auth !== '' && !NO_AUTH.test(auth)
}

/** Outside the team's control: third parties, and whatever runs on somebody's device. */
const outside = (m: Model, n: HxNode): boolean => n.boundary === 'external' || (ENTRY_KINDS.has(n.kind) && n.kind !== 'scheduler') || ancestorsOf(m, n.id).some((a) => a.boundary === 'external')

/** The node, what contains it and what is inside it: a control on any of them counts for it. */
function mentions(m: Model, id: string, re: RegExp): boolean {
  return [id, ...ancestorsOf(m, id).map((a) => a.id), ...descendantIds(m, id)].some((x) => {
    const n = m.nodes[x]
    return n !== undefined && (n.features.some((f) => f.status !== 'removed' && re.test(`${f.name} ${f.description}`)) || n.tags.some((t) => re.test(t)) || re.test(n.description))
  })
}

/** Every threat, most serious first, with what was decided about it. */
export function threatsOf(m: Model): Threat[] {
  const out: Threat[] = []
  const decisions = new Map(m.meta.threatDecisions.map((d) => [d.threat, d]))
  const add = (kind: ThreatKind, at: { node: string } | { connector: string }, t: Omit<Threat, 'key' | 'kind' | 'nodeId' | 'connectorId' | 'decision'>): void => {
    const nodeId = 'node' in at ? at.node : null
    const connectorId = 'connector' in at ? at.connector : null
    const key = `${kind}:${nodeId ?? connectorId ?? ''}`
    out.push({ key, kind, nodeId, connectorId, decision: decisions.get(key) ?? null, ...t })
  }
  const scope = dataScope(m)
  const label = (ids: Iterable<string>): string => [...ids].map((d) => dataClassLabel(m.meta, d)).join(', ')
  const holds = (id: string): string[] => [...(scope.get(id)?.keys() ?? [])]
  const facing = new Set<string>()

  for (const c of Object.values(m.connectors)) {
    const s = m.nodes[c.source]
    const t = m.nodes[c.target]
    if (c.status === 'removed' || s === undefined || t === undefined || s.status === 'removed' || t.status === 'removed') continue
    const from = outside(m, s)
    const to = outside(m, t)
    const carried = connectorDataClasses(c)
    const link = `${s.name} → ${t.name}`
    if (from && !to) facing.add(t.id)

    if (from && !to && STORES.has(t.kind)) {
      add('open-store', { connector: c.id }, { stride: 'Tampering', severity: 'high', message: `${s.name} reaches ${t.name} directly from outside.`, fix: `Put a service in front of ${t.name} that checks each request, and close it to outside traffic.` })
    } else if (from !== to && !authenticated(c)) {
      const data = [...new Set([...carried, ...(from ? holds(t.id) : [])])]
      add('no-auth', { connector: c.id }, { stride: 'Spoofing', severity: data.length > 0 ? 'high' : 'medium', message: `${link} crosses the system boundary with no authentication recorded${data.length > 0 ? `, and ${label(data)} is behind it` : ''}.`, fix: 'Authenticate the caller (OAuth2, mTLS, a signed key), or record the mechanism if there is one.' })
    } else if (!from && !to && !authenticated(c) && carried.length > 0) {
      add('trusts-caller', { connector: c.id }, { stride: 'Elevation of privilege', severity: 'medium', message: `${t.name} takes ${label(carried)} from ${s.name} with no authentication recorded: anything inside the network could call it.`, fix: 'Have services prove who they are to each other (mTLS or service tokens), and give each only the access it needs.' })
    }

    const plain = !channelEncrypted(c.channelA) || (c.channelB !== null && !channelEncrypted(c.channelB))
    // Calls inside one process never travel over a network.
    if (plain && !/in-?process|local|ipc|stdio/i.test(c.channelA.protocol) && (from !== to || carried.length > 0)) {
      add('plain-text', { connector: c.id }, { stride: 'Information disclosure', severity: carried.length > 0 ? 'high' : 'medium', message: `${link} has no encryption recorded${carried.length > 0 ? ` and carries ${label(carried)}` : ' and crosses the system boundary'}.`, fix: 'Use TLS on this connection, or record it if it is already on.' })
    }
    if (!from && to && !ENTRY_KINDS.has(t.kind) && carried.length > 0) {
      add('data-leaves', { connector: c.id }, { stride: 'Information disclosure', severity: 'medium', message: `${label(carried)} leaves the system for ${t.name}.`, fix: `Check that ${t.name} is approved for it (contract, data-processing agreement), and send only the fields it needs.` })
    }
  }

  for (const id of facing) {
    const n = m.nodes[id]
    if (n === undefined || STORES.has(n.kind) || n.kind === 'cdn' || n.kind === 'identity' || mentions(m, id, /rate.?limit|throttl|\bwaf\b|quota|ddos/i)) continue
    add('no-rate-limit', { node: id }, { stride: 'Denial of service', severity: 'low', message: `${n.name} takes traffic from outside with no rate limit recorded.`, fix: 'Limit requests per client at the edge, or add it as a feature if it is there.' })
  }
  for (const n of Object.values(m.nodes)) {
    if (n.status === 'removed' || !['database', 'storage', 'warehouse'].includes(n.kind) || n.dataClasses.length === 0) continue
    const users = Object.values(m.connectors).filter((c) => c.target === n.id && c.status !== 'removed').map((c) => c.source)
    if ([n.id, ...users].some((x) => mentions(m, x, /audit|access log/i))) continue
    add('no-audit', { node: n.id }, { stride: 'Repudiation', severity: 'low', message: `${n.name} holds ${label(n.dataClasses)}, and nothing records who read or changed it.`, fix: 'Turn on access logging or an audit trail, or add it as a feature if it is there.' })
  }
  const rank = { high: 0, medium: 1, low: 2 }
  return out.sort((a, b) => rank[a.severity] - rank[b.severity] || a.message.localeCompare(b.message))
}

/** Threats nobody has decided on yet. */
export const openThreats = (m: Model): Threat[] => threatsOf(m).filter((t) => t.decision === null)

/** The saved decisions with this one set (or, with null, reopened). Decisions on threats that are gone are dropped. */
export function decideThreat(m: Model, key: string, d: Omit<ThreatDecision, 'threat'> | null): ThreatDecision[] {
  const live = new Set(threatsOf(m).map((t) => t.key))
  const rest = m.meta.threatDecisions.filter((x) => x.threat !== key && live.has(x.threat))
  return d === null ? rest : [...rest, { threat: key, ...d }].sort((a, b) => (a.threat < b.threat ? -1 : 1))
}
