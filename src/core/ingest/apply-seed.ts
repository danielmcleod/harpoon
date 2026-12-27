// Turn a repository seed into draft ops: nodes (reusing existing ones with the same name), connectors, one boundary
// per Kubernetes namespace, all laid out left-to-right by dependency on the hex grid, clear of existing nodes.
import { coordKey } from '../../shared/geometry/hex.ts'
import { slugify, uniqueId } from '../../shared/model/ids.ts'
import type { Op } from '../../shared/model/ops.ts'
import { BoundaryZ, ChannelZ, ConnectorZ, FeatureZ, NodeZ } from '../../shared/model/schema.ts'
import type { Feature, HexCoord, HxNode, NodeKind, ProvenanceSource } from '../../shared/model/schema.ts'
import type { Draft } from '../ai/draft.ts'
import type { Seed, SeedFeature } from './seed.ts'

/** Columns by longest dependency path (sources left), rows centred: cells for a top-level layered layout. */
export function layeredCells(ids: readonly string[], edges: readonly { from: string; to: string }[]): Map<string, HexCoord> {
  const rank = new Map<string, number>(ids.map((id) => [id, 0]))
  // Without the links that lead back (a service that sends to a queue and reads from it): they would push each other
  // ever further to the right.
  const next = new Map<string, { from: string; to: string }[]>(ids.map((id) => [id, []]))
  for (const e of edges) if (rank.has(e.to) && e.from !== e.to) next.get(e.from)?.push(e)
  const forward: { from: string; to: string }[] = []
  const state = new Map<string, 'open' | 'done'>()
  for (const root of ids) {
    if (state.has(root)) continue
    const stack = [{ id: root, i: 0 }]
    state.set(root, 'open')
    for (let top = stack.at(-1); top !== undefined; top = stack.at(-1)) {
      const e = next.get(top.id)?.[top.i++]
      if (e === undefined) {
        state.set(top.id, 'done')
        stack.pop()
      } else if (state.get(e.to) !== 'open') {
        forward.push(e)
        if (!state.has(e.to)) {
          state.set(e.to, 'open')
          stack.push({ id: e.to, i: 0 })
        }
      }
    }
  }
  // Longest path: settles after as many passes as the longest chain.
  for (let pass = 0, changed = true; changed && pass < ids.length; pass++) {
    changed = false
    for (const e of forward) {
      const a = (rank.get(e.from) ?? 0) + 1
      if (a <= (rank.get(e.to) ?? 0)) continue
      rank.set(e.to, a)
      changed = true
    }
  }
  const cols = new Map<number, string[]>()
  for (const id of ids) {
    const r = rank.get(id) ?? 0
    const l = cols.get(r)
    if (l === undefined) cols.set(r, [id])
    else l.push(id)
  }
  const out = new Map<string, HexCoord>()
  for (const [r, list] of cols) {
    const q = r * 2
    list.forEach((id, i) => {
      // axialToPixel: y depends on r + q/2, so subtract q/2 to keep columns vertically centred.
      out.set(id, { q, r: i - Math.floor(list.length / 2) - Math.floor(q / 2) })
    })
  }
  return out
}

/** `GET /orders/{id}` and `get /orders/:orderId/` are one endpoint. */
const endpointKey = (e: string): string => e.toLowerCase().replace(/\{[^}]*\}|(?<=\/):[\w-]+/g, '{}').replace(/\/+$/, '').trim()

/** Broad sorts of part: one is never another under the same name (the queue `orders` is not the service `orders`). */
const SORTS: Partial<Record<NodeKind, string>> = { queue: 'broker', stream: 'broker', database: 'store', cache: 'store', storage: 'store', search: 'store', warehouse: 'store', gateway: 'edge', network: 'edge', cdn: 'edge', scheduler: 'scheduler' }
const sortOf = (k: NodeKind): string => SORTS[k] ?? 'code'
const holdsData = (k: NodeKind): boolean => sortOf(k) === 'store' || sortOf(k) === 'broker'

/** The endpoints a node does not have yet. */
function newFeatures(have: readonly Feature[], found: readonly SeedFeature[], repoId: string | null): Feature[] {
  const known = new Set(have.flatMap((f) => (f.endpoint === null ? [] : [endpointKey(f.endpoint)])))
  const ids = new Set(have.map((f) => f.id))
  const out: Feature[] = []
  for (const f of found) {
    if (known.has(endpointKey(f.endpoint)) || have.length + out.length >= 500) continue
    known.add(endpointKey(f.endpoint))
    const id = uniqueId(f.name, (x) => ids.has(x))
    ids.add(id)
    out.push(FeatureZ.parse({ id, name: f.name, category: f.category, protocol: f.protocol, endpoint: f.endpoint, description: f.description, status: f.deprecated ? 'deprecated' : 'existing', codeRef: { repo: repoId, path: f.path, lines: f.line === null ? null : [f.line, f.line], snippet: null } }))
  }
  return out
}

/** `source`: who gets the credit, an AI import that goes on from here or the scan on its own. */
export function applySeed(draft: Draft, seed: Seed, runId: string | null, repoId: string | null = null, source: ProvenanceSource = 'ai-import'): { added: number; links: number; features: number } {
  if (seed.nodes.length === 0) return { added: 0, links: 0, features: 0 }
  const m = draft.model
  const prov = { source, runId, at: Date.now() }
  const idOf = new Map<string, string>()
  const fresh: string[] = []
  // Ids given out here are not in the draft yet: `order_service` and `order-service` both read `order-service`.
  const given = new Set<string>()
  const nodes = Object.values(m.nodes)
  const claimed = new Set<string>()
  type Found = Seed['nodes'][number]
  const named = (n: Found, fits: (k: NodeKind) => boolean): HxNode | undefined => {
    const slug = slugify(n.name)
    const hits = nodes.filter((x) => !claimed.has(x.id) && fits(x.kind) && (x.name.toLowerCase() === n.name.toLowerCase() || (slug !== 'item' && x.id === slug)))
    return hits.find((x) => x.parentId === null) ?? (hits.length === 1 ? hits[0] : undefined)
  }
  // Where a scan found it before: a part renamed or moved inside another on the diagram is still that part.
  const evidenced = (n: Found): HxNode | undefined => {
    const at = n.evidence.filter((e) => e.line !== null)
    const hits = nodes.filter((x) => !claimed.has(x.id) && x.kind === n.kind && x.evidence.some((e) => e.repo === repoId && at.some((s) => s.path === e.path && s.line === e.lines?.[0])))
    return hits.length === 1 ? hits[0] : undefined
  }
  // The surest matches first, each part of the diagram taken once: a line may since have become another part's.
  const ways: ((n: Found) => HxNode | undefined)[] = [
    (n) => named(n, (k) => k === n.kind),
    (n) => named(n, (k) => sortOf(k) === sortOf(n.kind)),
    evidenced,
    // Compose, Kubernetes and manifests only suggest a kind; Terraform states it.
    (n) => (n.key.startsWith('tf:') ? undefined : named(n, (k) => holdsData(k) === holdsData(n.kind))),
  ]
  for (const way of ways)
    for (const n of seed.nodes) {
      const hit = idOf.has(n.key) ? undefined : way(n)
      if (hit === undefined) continue
      claimed.add(hit.id)
      idOf.set(n.key, hit.id)
    }
  for (const n of seed.nodes) {
    if (idOf.has(n.key)) continue
    const id = uniqueId(n.name, (x) => given.has(x) || Object.hasOwn(m.nodes, x))
    given.add(id)
    idOf.set(n.key, id)
    fresh.push(n.key)
  }

  // Lay out new nodes as their own block to the right of whatever is already on the canvas.
  const cells = layeredCells(fresh, seed.links.filter((l) => fresh.includes(l.from) && fresh.includes(l.to)))
  const existingCells = Object.values(m.nodes).filter((x) => x.parentId === null).map((x) => m.layout[x.id]).filter((c): c is HexCoord => c !== undefined)
  const qShift = existingCells.length === 0 ? 0 : Math.max(...existingCells.map((c) => c.q)) + 3
  const taken = new Set(existingCells.map(coordKey))

  const ops: Op[] = []
  let features = 0
  for (const n of seed.nodes) {
    const cur = fresh.includes(n.key) ? undefined : m.nodes[idOf.get(n.key) ?? '']
    if (cur === undefined || cur.lockedFields.includes('features')) continue
    const more = newFeatures(cur.features, n.features ?? [], repoId)
    if (more.length === 0) continue
    features += more.length
    ops.push({ op: 'updateNode', id: cur.id, patch: { features: [...cur.features, ...more] } })
  }
  for (const key of fresh) {
    const n = seed.nodes.find((x) => x.key === key)
    const id = idOf.get(key)
    if (n === undefined || id === undefined) continue
    let at = cells.get(key) ?? { q: 0, r: 0 }
    at = { q: at.q + qShift, r: at.r - Math.floor(qShift / 2) }
    while (taken.has(coordKey(at))) at = { q: at.q, r: at.r + 1 }
    taken.add(coordKey(at))
    const own = newFeatures([], n.features ?? [], repoId)
    features += own.length
    ops.push({
      op: 'addNode',
      node: NodeZ.parse({
        id,
        name: n.name,
        kind: n.kind,
        boundary: n.external ? 'external' : 'internal',
        techStack: n.techStack,
        vendor: n.vendor,
        provider: n.provider ?? null,
        features: own,
        description: n.description,
        evidence: n.evidence.map((e) => ({ repo: repoId, path: e.path, lines: e.line === null ? null : [e.line, e.line], snippet: null })),
        confidence: 0.9,
        provenance: prov,
        // What the infrastructure states about replicas; zones and failover are left for the AI pass to find.
        resilience: n.instances === undefined ? null : { instances: n.instances, ...(n.instances <= 1 ? { deployment: 'single' } : {}) },
      }),
      at,
    })
  }

  let links = 0
  const seen = new Set(Object.values(m.connectors).map((c) => `${c.source}->${c.target}`))
  // `source-target`, numbered when taken: by an existing connector, or by another link of this seed (`a` → `b-c`
  // and `a-b` → `c` read the same).
  const ids = new Set(Object.keys(m.connectors))
  for (const l of seed.links) {
    const source = idOf.get(l.from)
    const target = idOf.get(l.to)
    if (source === undefined || target === undefined || source === target || seen.has(`${source}->${target}`)) continue
    seen.add(`${source}->${target}`)
    links++
    let id = `${source}-${target}`.slice(0, 80)
    for (let i = 2; ids.has(id); i++) id = `${`${source}-${target}`.slice(0, 74)}-${i}`
    ids.add(id)
    ops.push({
      op: 'addConnector',
      connector: ConnectorZ.parse({
        id,
        source,
        target,
        duplex: !l.async,
        sync: l.async ? 'async' : 'sync',
        channelA: ChannelZ.parse({ protocol: l.protocol }),
        channelB: l.async ? null : ChannelZ.parse({ protocol: l.protocol }),
        evidence: [{ repo: repoId, path: l.evidence.path, lines: l.evidence.line === null ? null : [l.evidence.line, l.evidence.line], snippet: null }],
        confidence: 0.7,
        provenance: prov,
      }),
    })
  }

  const namespaces = new Map<string, string[]>()
  for (const n of seed.nodes) {
    if (n.namespace === null) continue
    const id = idOf.get(n.key)
    if (id === undefined) continue
    namespaces.set(n.namespace, [...(namespaces.get(n.namespace) ?? []), id])
  }
  for (const [ns, nodeIds] of namespaces) {
    const id = `ns-${slugify(ns)}`
    if (Object.hasOwn(m.boundaries, id)) continue
    ops.push({ op: 'addBoundary', boundary: BoundaryZ.parse({ id, name: ns, type: 'k8s-namespace', nodeIds }) })
  }

  draft.apply(ops)
  return { added: fresh.length, links, features }
}
