// Real traffic against the diagram: what a set of traces shows (which services call what, how often, how fast), which
// of those calls the diagram does not have, which connectors never carried anything, and the edits that add the
// missing ones or give the simulator the measured numbers. The core reads the trace files (core/ingest/traces.ts).
import { coordKey, nearestFreeCell } from '../geometry/hex.ts'
import { ENTRY_KINDS } from '../sim/paths.ts'
import { slugify, uniqueId } from './ids.ts'
import type { Op } from './ops.ts'
import { childrenOf, descendantIds, isSelfOrAncestor } from './queries.ts'
import { ChannelZ, ConnectorZ, NodeSimZ, NodeZ } from './schema.ts'
import type { HexCoord, HxConnector, HxNode, Model, NodeKind } from './schema.ts'

/** What answers a call: another traced service, or something only the caller's spans show. */
export type PeerKind = 'service' | 'database' | 'cache' | 'queue' | 'external'

export interface TrafficService {
  name: string
  /** Requests it handled, and per second over the traced time. */
  count: number
  rps: number
  /** Requests that came from nothing traced (users, other systems). */
  entryRps: number
  /** Requests that failed on their own (0..1), not because something it called did. */
  errorRate: number
  p50Ms: number
  p99Ms: number
  /** Median time spent in the service itself, without what it waited for. */
  selfMs: number
}

export interface TrafficCall {
  from: string
  /** What `from` is: a traced service, or the queue a consumer reads. A service and a store may share a name. */
  fromKind: 'service' | 'queue'
  to: string
  kind: PeerKind
  protocol: string
  async: boolean
  count: number
  rps: number
  errorRate: number
  p50Ms: number
  p99Ms: number
}

export interface TrafficReport {
  format: 'otlp' | 'jaeger' | 'zipkin'
  spans: number
  /** Seconds between the first and last span. */
  seconds: number
  services: TrafficService[]
  calls: TrafficCall[]
}

/** Two names for the same thing: `Order_Service`, `order-service` and `orderservice`. */
const squash = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
/** Without what teams add to a name in one place and not in another: `order-service` is `orders`. */
const core = (s: string): string => squash(s.toLowerCase().replace(/([-_. ](service|svc|api|server|app|prod|production|staging|dev))+$/, '')).replace(/(?<=\w{3})s$/, '')
/** The same for a store or a queue: the database `orders` is `orders-db`. */
const coreStore = (s: string): string => core(s.toLowerCase().replace(/([-_. ](db|database|cache|redis|postgres|mysql|queue|topic|store|bucket|events?))+$/, ''))

const KINDS: Record<PeerKind, ReadonlySet<NodeKind> | null> = {
  service: null,
  database: new Set(['database', 'warehouse', 'search', 'storage']),
  cache: new Set(['cache', 'database']),
  queue: new Set(['queue', 'stream']),
  external: null,
}

const STORES: ReadonlySet<NodeKind> = new Set(['database', 'cache', 'storage', 'search', 'warehouse', 'queue', 'stream'])
/** Names that say what product a store is, not which one. */
const ENGINE = /^(sql|postgres(ql)?|mysql|mariadb|mongo(db)?|sqlserver|mssql|oracle|sqlite|cassandra|dynamodb|elasticsearch|opensearch|clickhouse|redis|memcached|valkey|s3|kafka|amqp|rabbitmq|sqs|sns|pubsub|servicebus|eventhubs|nats|pulsar|activemq|messages)$/

/** The live nodes a peer of this kind could be. A traced service is never a store, whatever they are called. */
function candidates(m: Model, kind: PeerKind): HxNode[] {
  const allowed = KINDS[kind]
  return Object.values(m.nodes).filter((n) => n.status !== 'removed' && (allowed !== null ? allowed.has(n.kind) : kind !== 'service' || !STORES.has(n.kind)))
}

/** Whether several nodes go by this name, so that nobody can tell which one it is. */
function several(m: Model, name: string, kind: PeerKind): boolean {
  const want = squash(name)
  return candidates(m, kind).filter((n) => squash(n.name) === want || squash(n.id) === want).length > 1
}

/** The one node a traced name means, or null when none does, or several could. */
export function nodeForPeer(m: Model, name: string, kind: PeerKind, near: string | null = null): HxNode | null {
  const allowed = KINDS[kind]
  const nodes = candidates(m, kind)
  const one = (xs: HxNode[]): HxNode | null => {
    if (xs.length === 1) return xs[0] ?? null
    // A service and the part inside it with the same name: the service.
    const outer = xs.filter((x) => !xs.some((y) => y.id !== x.id && isSelfOrAncestor(m, y.id, x.id)))
    return outer.length === 1 ? (outer[0] ?? null) : null
  }
  for (const key of [squash, core, ...(allowed === null ? [] : [coreStore])]) {
    const want = key(name)
    if (want === '') continue
    const hit = one(nodes.filter((n) => key(n.name) === want || key(n.id) === want))
    if (hit !== null) return hit
  }
  if (kind === 'external') {
    // `api.stripe.com` is Stripe's, whatever the node is called.
    const parts = name.toLowerCase().split(/[.:/]/).filter((p) => p.length > 2 && !['com', 'net', 'org', 'api', 'www', 'cloud', 'amazonaws'].includes(p))
    return one(nodes.filter((n) => n.boundary === 'external' && [n.vendor ?? '', n.name].some((v) => parts.includes(squash(v)) || v.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length > 3 && parts.includes(w)))))
  }
  // A store named by its engine (`postgresql`): the one of that kind the caller already uses, or the only one it has.
  if (allowed !== null && near !== null && ENGINE.test(squash(name))) {
    const mine = new Set([near, ...descendantIds(m, near)])
    const used = nodes.filter((n) => mine.has(n.id) || Object.values(m.connectors).some((c) => (mine.has(c.source) && c.target === n.id) || (mine.has(c.target) && c.source === n.id)))
    return used.length === 1 ? (used[0] ?? null) : null
  }
  return null
}

export interface TrafficMatch {
  /** Calls the diagram has, with the connector that carries each. */
  known: { call: TrafficCall; connectorId: string }[]
  /** Calls the diagram does not have. `from`/`to`: the node when it has one. `unsure`: an end's name fits several nodes. */
  missing: { call: TrafficCall; from: string | null; to: string | null; unsure: boolean }[]
  /** Connectors between traced services that carried nothing. */
  unseen: string[]
  /** Traced services by the node each one is. */
  services: { service: TrafficService; nodeId: string | null }[]
}

const live = (c: HxConnector): boolean => c.status === 'existing' || c.status === 'deprecated'

export function matchTraffic(m: Model, r: TrafficReport): TrafficMatch {
  const nodeOf = new Map<string, string | null>()
  for (const s of r.services) nodeOf.set(s.name, nodeForPeer(m, s.name, 'service')?.id ?? null)
  const out: TrafficMatch = { known: [], missing: [], unseen: [], services: r.services.map((service) => ({ service, nodeId: nodeOf.get(service.name) ?? null })) }
  const carried = new Set<string>()
  // A store or queue is never the traced service of the same name (`orders` and its database `orders`).
  const peer = (name: string, kind: PeerKind, near: string | null): string | null => (KINDS[kind] === null ? nodeOf.get(name) : null) ?? nodeForPeer(m, name, kind, near)?.id ?? null
  for (const call of r.calls) {
    const to = peer(call.to, call.kind, call.fromKind === 'service' ? (nodeOf.get(call.from) ?? null) : null)
    const from = peer(call.from, call.fromKind, to)
    const inside = (outer: string | null, id: string): boolean => outer !== null && isSelfOrAncestor(m, outer, id)
    const hits = Object.values(m.connectors).filter((c) => c.status !== 'removed' && inside(from, c.source) && inside(to, c.target))
    const hit = hits.find((c) => (c.sync === 'async') === call.async) ?? hits[0]
    // A store inside its own service: the call is there even when nobody drew the line.
    if (hit !== undefined) {
      for (const h of hits) carried.add(h.id)
      out.known.push({ call, connectorId: hit.id })
    } else if (from !== null && from === to) continue
    else out.missing.push({ call, from, to, unsure: (from === null && several(m, call.from, call.fromKind)) || (to === null && several(m, call.to, call.kind)) })
  }
  const traced = new Set([...nodeOf.values()].filter((x): x is string => x !== null))
  const tracedAt = (id: string): boolean => [...traced].some((t) => isSelfOrAncestor(m, t, id))
  for (const c of Object.values(m.connectors)) {
    if (!live(c) || carried.has(c.id) || !tracedAt(c.source) || !tracedAt(c.target)) continue
    // Between the parts of one service nothing is traced.
    if ([...traced].some((t) => isSelfOrAncestor(m, t, c.source) && isSelfOrAncestor(m, t, c.target))) continue
    out.unseen.push(c.id)
  }
  return out
}

const NODE_KIND: Record<PeerKind, NodeKind> = { service: 'service', database: 'database', cache: 'cache', queue: 'queue', external: 'saas' }
const num = (v: number): string => (v >= 100 ? Math.round(v).toLocaleString('en-US') : String(Number(v.toPrecision(2))))
export const rateText = (rps: number): string => (rps >= 1 ? `${num(rps)}/s` : rps * 60 >= 1 ? `${num(rps * 60)}/min` : `${num(rps * 3600)}/h`)

/** Edits that add the undocumented calls, with a node for each end the diagram does not have. */
export function addCallsOps(m: Model, missing: TrafficMatch['missing'], at = Date.now()): Op[] {
  const ops: Op[] = []
  const provenance = { source: 'seed' as const, runId: null, at }
  const made = new Map<string, string>()
  const names = new Set([...Object.values(m.nodes).map((n) => squash(n.name)), ...missing.flatMap((x) => [...(x.call.fromKind === 'service' ? [squash(x.call.from)] : []), ...(x.call.kind === 'service' ? [squash(x.call.to)] : [])])])
  const layout: Record<string, HexCoord> = { ...m.layout }
  const ids = new Set([...Object.keys(m.nodes), ...Object.keys(m.connectors)])
  const free = (name: string): string => {
    const id = uniqueId(name, (x) => ids.has(x))
    ids.add(id)
    return id
  }
  const top = childrenOf(m, null).map((n) => n.id)
  const nodeFor = (known: string | null, name: string, kind: PeerKind, near: string | null): string => {
    if (known !== null) return known
    const key = `${KINDS[kind] === null ? '' : kind}:${squash(name)}`
    const cur = made.get(key)
    if (cur !== undefined) return cur
    // Next to a service of the same name, a store says what it is.
    const label = (KINDS[kind] !== null && names.has(squash(name)) ? `${name} ${kind}` : name).slice(0, 200)
    names.add(squash(label))
    const id = free(label)
    made.set(key, id)
    const taken = new Set(top.map((x) => layout[x]).filter((c): c is HexCoord => c !== undefined).map(coordKey))
    let anchor = near
    while (anchor !== null && m.nodes[anchor]?.parentId != null) anchor = m.nodes[anchor]?.parentId ?? null
    const cell = nearestFreeCell((anchor === null ? undefined : layout[anchor]) ?? { q: 0, r: 0 }, (c) => taken.has(coordKey(c)))
    layout[id] = cell
    top.push(id)
    ops.push({ op: 'addNode', node: NodeZ.parse({ id, name: label, kind: NODE_KIND[kind], boundary: kind === 'external' ? 'external' : 'internal', description: 'Found in real traffic.', provenance, confidence: 0.9 }), at: cell })
    return id
  }
  const seen = new Set<string>()
  for (const { call, from, to, unsure } of missing) {
    if (unsure) continue
    const source = nodeFor(from, call.from, call.fromKind, to)
    const target = nodeFor(to, call.to, call.kind, source)
    if (source === target || seen.has(`${source}>${target}`)) continue
    seen.add(`${source}>${target}`)
    const channel = ChannelZ.parse({ protocol: call.protocol.slice(0, 200) })
    ops.push({
      op: 'addConnector',
      connector: ConnectorZ.parse({
        id: free(`${slugify(source, 38)}-${slugify(target, 38)}`),
        source,
        target,
        sync: call.async ? 'async' : 'sync',
        duplex: !call.async,
        channelA: channel,
        channelB: call.async ? null : channel,
        description: `Seen in real traffic: ${rateText(call.rps)}, median ${num(call.p50Ms)} ms.`,
        provenance,
        confidence: 0.9,
      }),
    })
  }
  return ops
}

const sig = (v: number): number => Number(v.toPrecision(3))

/**
 * Edits that give the simulator the measured numbers: each service's own time, error rate and outside load, and how
 * often it makes each call per request. `sampling`: the share of requests that were traced (0..1]. Capacity cannot be
 * read from traces, so it stays as it is.
 */
export function measuredOps(m: Model, match: TrafficMatch, sampling = 1): Op[] {
  const ops: Op[] = []
  const perNode = new Map<string, TrafficService[]>()
  for (const { service, nodeId } of match.services) if (nodeId !== null) perNode.set(nodeId, [...(perNode.get(nodeId) ?? []), service])
  const scale = 1 / Math.min(1, Math.max(1e-6, sampling))
  const cur = (n: HxNode): NonNullable<HxNode['sim']> => n.sim ?? NodeSimZ.parse({})
  // Load comes in at the clients in front of a service when the diagram has any, else at the service itself. A traced
  // client brings its own numbers.
  const load = new Map<string, number>()
  const clientLinks = new Map<string, { connector: HxConnector; rps: number }[]>()
  const open = (id: string): boolean => m.nodes[id]?.lockedFields.includes('sim') === false
  const starts = (id: string): boolean => ENTRY_KINDS.has(m.nodes[id]?.kind ?? 'service')
  for (const [id, services] of perNode) {
    const entry = services.reduce((a, s) => a + s.entryRps, 0) * scale
    const links = Object.values(m.connectors).filter((c) => c.status !== 'removed' && isSelfOrAncestor(m, id, c.target) && m.nodes[c.source]?.status !== 'removed' && starts(c.source) && !perNode.has(c.source) && open(c.source))
    if (links.length === 0) {
      load.set(id, (load.get(id) ?? 0) + entry)
      continue
    }
    // Which client sent a request is not in the traces: they share it evenly.
    const clients = new Set(links.map((c) => c.source))
    for (const c of links) clientLinks.set(c.source, [...(clientLinks.get(c.source) ?? []), { connector: c, rps: entry / clients.size / links.filter((x) => x.source === c.source).length }])
  }
  const fanout = (c: HxConnector, times: number): void => {
    ops.push({ op: 'updateConnector', id: c.id, patch: { sim: { fanout: sig(times), payloadKb: c.sim?.payloadKb ?? null } } })
  }
  for (const [id, services] of perNode) {
    const n = m.nodes[id]
    const count = services.reduce((a, s) => a + s.count, 0)
    if (n === undefined || !open(id) || count === 0) continue
    const mean = (f: (s: TrafficService) => number): number => services.reduce((a, s) => a + f(s) * s.count, 0) / count
    const own = load.get(id) ?? 0
    // No outside load: none is written, except on a client, where that would mean "the usual amount".
    ops.push({ op: 'updateNode', id, patch: { sim: { ...cur(n), latencyMs: sig(mean((s) => s.selfMs)), errorRate: sig(mean((s) => s.errorRate)), entryRps: own > 0 || starts(id) ? sig(own) : null } } })
  }
  for (const [id, links] of clientLinks) {
    const n = m.nodes[id]
    const total = links.reduce((a, l) => a + l.rps, 0)
    if (n === undefined) continue
    ops.push({ op: 'updateNode', id, patch: { sim: { ...cur(n), entryRps: sig(total) } } })
    if (total > 0) for (const l of links) fanout(l.connector, l.rps / total)
  }
  const handled = new Map(match.services.map((s) => [s.service.name, s.service.count]))
  const calls = new Map<string, { calls: number; from: Set<string> }>()
  for (const { call, connectorId } of match.known) {
    if (call.fromKind !== 'service') continue
    const x = calls.get(connectorId) ?? { calls: 0, from: new Set<string>() }
    x.calls += call.count
    x.from.add(call.from)
    calls.set(connectorId, x)
  }
  for (const [id, x] of calls) {
    const c = m.connectors[id]
    const requests = [...x.from].reduce((a, s) => a + (handled.get(s) ?? 0), 0)
    if (c !== undefined && requests > 0) fanout(c, x.calls / requests)
  }
  return ops
}
