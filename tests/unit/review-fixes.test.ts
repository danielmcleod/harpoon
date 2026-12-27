// Regressions from the domain-layer review: a diff that has to re-point before it removes, a circuit breaker that
// closes again (and a dead consumer whose queue fills up), and a project file a git merge left inconsistent.
import { describe, expect, it } from 'vitest'
import { keepReferences } from '../../src/core/ai/proposals.ts'
import { architectureMarkdown, implementationBrief } from '../../src/core/export/docs.ts'
import { renderExport } from '../../src/core/export/index.ts'
import { notionZip } from '../../src/core/export/notion.ts'
import { parseModelWithRepairs } from '../../src/core/project/files.ts'
import { computeScene } from '../../src/shared/geometry/scene.ts'
import { channelEncrypted } from '../../src/shared/model/governance.ts'
import { compareModels, diffModels, isEmptySummary } from '../../src/shared/model/diff.ts'
import { lintModel } from '../../src/shared/model/lint.ts'
import { applyOps } from '../../src/shared/model/ops.ts'
import type { Op } from '../../src/shared/model/ops.ts'
import { descendantIds } from '../../src/shared/model/queries.ts'
import { sampleOps } from '../../src/shared/model/sample.ts'
import { ChannelZ, ConnectorZ, NodeZ, emptyModel } from '../../src/shared/model/schema.ts'
import type { Model } from '../../src/shared/model/schema.ts'
import { Simulator } from '../../src/shared/sim/engine.ts'
import type { Fault, Frame } from '../../src/shared/sim/engine.ts'

const node = (id: string, extra: Record<string, unknown> = {}): Op => ({
  op: 'addNode',
  node: NodeZ.parse({ id, name: id, ...extra }),
  at: null,
})
const link = (id: string, source: string, target: string, extra: Record<string, unknown> = {}): Op => ({
  op: 'addConnector',
  connector: ConnectorZ.parse({ id, source, target, ...extra }),
})
const build = (ops: Op[]): Model => applyOps(emptyModel({ id: 'p', name: 'P' }), ops).model

describe('review fixes', () => {
  it('diffs a removed node whose connector moved to another node, and two nodes trading places', () => {
    // legacy → db, with legacy inside old-group; then: legacy goes, its connector starts at api, and the two groups swap.
    const a = build([
      node('old-group'),
      node('new-group', { parentId: 'old-group' }),
      node('legacy', { parentId: 'old-group' }),
      node('api'),
      node('db'),
      link('c1', 'legacy', 'db'),
    ])
    const b = applyOps(a, [
      { op: 'updateConnector', id: 'c1', patch: { source: 'api' } },
      { op: 'removeNode', id: 'legacy' },
      { op: 'updateNode', id: 'new-group', patch: { parentId: null } },
      { op: 'updateNode', id: 'old-group', patch: { parentId: 'new-group' } },
    ]).model
    for (const [from, to] of [
      [a, b],
      [b, a],
    ] as const) {
      const result = applyOps(from, diffModels(from, to)).model
      expect(isEmptySummary(compareModels(result, to))).toBe(true)
    }
  })

  it('closes a circuit breaker once the callee is back, and fills the queue of a consumer that is down', () => {
    const run = (m: Model, faults: Fault[], seconds: number): Frame[] => {
      const sim = new Simulator(m)
      return Array.from({ length: seconds * 4 }, () =>
        sim.step({ multiplier: 1, profile: 'constant', faults }),
      )
    }
    const at = (frames: Frame[], t: number): Frame => frames.find((f) => f.t === t) ?? (frames[0] as Frame)

    // Stripe is down for the first five seconds only.
    const frames = run(
      build(sampleOps()),
      [{ id: 'f', type: 'down', target: 'stripe', value: 0, from: 0, until: 5 }],
      20,
    )
    expect(at(frames, 4).edges['payments-stripe']?.breakerOpen).toBe(true)
    expect(at(frames, 4).nodes['stripe']?.health).toBe('bad')
    const after = at(frames, 19)
    expect(after.edges['payments-stripe']?.breakerOpen).toBe(false)
    expect(after.edges['payments-stripe']?.rps).toBeGreaterThan(0)
    expect(after.nodes['payments-core']?.errorRate).toBeLessThan(0.05)

    // 100 msg/s into a queue whose only consumer is down for ten seconds: all of it waits.
    const queue = build([
      node('app', { kind: 'client', sim: { entryRps: 100 } }),
      node('jobs', { kind: 'queue' }),
      node('worker', { kind: 'worker' }),
      link('in', 'app', 'jobs', { sync: 'async' }),
      link('out', 'jobs', 'worker', { sync: 'async' }),
    ])
    const idle = run(queue, [], 10).at(-1)
    const dead = run(
      queue,
      [{ id: 'f', type: 'down', target: 'worker', value: 0, from: 0, until: null }],
      10,
    ).at(-1)
    expect(idle?.nodes['jobs']?.backlog).toBe(0)
    expect(dead?.nodes['jobs']?.backlog).toBeCloseTo(1000)
    expect(dead?.nodes['worker']?.rps).toBe(0)
  })

  it('mends a parent cycle and a dangling connector when a project file loads', () => {
    const file = JSON.stringify({
      schemaVersion: 1,
      meta: { id: 'p', name: 'P' },
      // Each branch moved one node into the other; one branch deleted `gone` while the other connected to it.
      nodes: [
        { id: 'a', name: 'A', parentId: 'b' },
        { id: 'b', name: 'B', parentId: 'a' },
        { id: 'c', name: 'C', parentId: 'gone' },
      ],
      connectors: [
        { id: 'ok', source: 'c', target: 'a' },
        { id: 'lost', source: 'c', target: 'gone' },
      ],
    })
    const { model, repairs } = parseModelWithRepairs(file, null)
    expect(model.nodes['a']?.parentId).toBe('b')
    expect(model.nodes['b']?.parentId).toBeNull()
    expect(model.nodes['c']?.parentId).toBeNull()
    expect(Object.keys(model.connectors)).toEqual(['ok'])
    expect(repairs).toHaveLength(3)
    expect(lintModel(model).map((p) => p.code)).not.toContain('orphan')
    // The walks are guarded as well: a cycle that gets in some other way must not hang them.
    const cyclic: Model = {
      ...model,
      nodes: { ...model.nodes, b: NodeZ.parse({ id: 'b', name: 'B', parentId: 'a' }) },
    }
    expect(descendantIds(cyclic, 'a')).toEqual(['b'])
  })

  it('opens a project with an over-long text field, shortening it', () => {
    const file = JSON.stringify({ schemaVersion: 1, meta: { id: 'p', name: 'P' }, nodes: [{ id: 'a', name: 'A', techStack: 'x'.repeat(450) }], connectors: [] })
    const { model, repairs } = parseModelWithRepairs(file, null)
    expect(model.nodes['a']?.techStack).toHaveLength(200)
    expect(repairs).toHaveLength(1)
  })
})

describe('review fixes: simulator', () => {
  const steady = (m: Model, ticks = 200): Frame => {
    const sim = new Simulator(m)
    let f = sim.step({ multiplier: 1, profile: 'constant', faults: [] })
    for (let i = 1; i < ticks; i++) f = sim.step({ multiplier: 1, profile: 'constant', faults: [] })
    return f
  }

  it('carries traffic past a loop of calls whatever order the nodes are saved in', () => {
    const m = build([
      node('web', { kind: 'client', sim: { entryRps: 100 } }),
      node('gateway', { kind: 'gateway' }),
      node('billing'),
      node('accounts-db', { kind: 'database' }),
      link('c1', 'web', 'gateway'),
      link('c2', 'gateway', 'billing'),
      link('c3', 'billing', 'accounts-db'),
      link('c4', 'billing', 'gateway', { sync: 'async', duplex: false }),
    ])
    const sorted: Model = { ...m, nodes: Object.fromEntries(Object.entries(m.nodes).sort(([a], [b]) => (a < b ? -1 : 1))) }
    const reversed: Model = { ...m, nodes: Object.fromEntries(Object.entries(m.nodes).reverse()) }
    for (const x of [m, sorted, reversed]) expect(steady(x).nodes['accounts-db']?.rps).toBeGreaterThan(90)
  })

  it('shares a consumer between its queues instead of giving each all of it', () => {
    const queues = (a: number, b: number): Frame =>
      steady(build([
        node('pa', { kind: 'client', sim: { entryRps: a } }),
        node('pb', { kind: 'client', sim: { entryRps: b } }),
        node('qa', { kind: 'queue' }),
        node('qb', { kind: 'queue' }),
        node('worker', { kind: 'worker', sim: { capacityRps: 100 } }),
        ...(['a', 'b'] as const).flatMap((x) => [link(`in-${x}`, `p${x}`, `q${x}`, { sync: 'async', duplex: false }), link(`out-${x}`, `q${x}`, 'worker', { sync: 'async', duplex: false })]),
      ]))
    const over = queues(80, 80)
    expect(over.nodes['worker']?.util).toBeCloseTo(1, 1)
    expect(over.edges['out-a']?.rps).toBeCloseTo(50, 0)
    expect(over.nodes['qb']?.backlog).toBeGreaterThan(0)
    // Room for both: nothing waits.
    const under = queues(80, 10)
    expect(under.nodes['worker']?.rps).toBeCloseTo(90, 0)
    expect(under.nodes['qa']?.backlog).toBe(0)
  })
})

describe('review fixes: model and exports', () => {
  it('diffs an entity whose id is also an object property', () => {
    const a = build([node('x')])
    const b = build([node('x'), node('constructor')])
    expect(Object.keys(applyOps(a, diffModels(a, b)).model.nodes)).toEqual(['x', 'constructor'])
  })

  it('keeps zones and flow steps of what an accept does not remove', () => {
    const base = build([
      node('api'), node('old'), node('db'), link('c1', 'api', 'old'), link('c2', 'api', 'db'),
      { op: 'addBoundary', boundary: { id: 'pci', name: 'PCI', parentId: null, type: 'vpc', description: '', notes: '', team: null, dataClasses: [], nodeIds: ['old', 'db'] } },
      { op: 'addFlow', flow: { id: 'pay', name: 'Pay', description: '', weight: 1, targetMs: null, steps: [{ connectorId: 'c1', direction: 'A', note: null }, { connectorId: 'c2', direction: 'A', note: null }] } },
    ])
    const after = applyOps(base, [{ op: 'removeConnector', id: 'c1' }, { op: 'removeNode', id: 'old' }]).model
    const ops = diffModels(base, after).filter((o) => o.op !== 'removeNode' && o.op !== 'removeConnector')
    const kept = applyOps(base, keepReferences(base, ops, { nodes: new Set(['old']), connectors: new Set(['c1']) })).model
    expect(kept.boundaries['pci']?.nodeIds).toEqual(['old', 'db'])
    expect(kept.flows['pay']?.steps.map((s) => s.connectorId)).toEqual(['c1', 'c2'])

    // A zone inside a node that stays is kept with it.
    const zoned = build([node('old'), { op: 'addBoundary', boundary: { id: 'inner', name: 'Inner', parentId: 'old', type: 'vpc', description: '', notes: '', team: null, dataClasses: [], nodeIds: [] } }])
    expect(keepReferences(zoned, [{ op: 'removeBoundary', id: 'inner' }], { nodes: new Set(['old']), connectors: new Set() })).toEqual([])
  })

  it('does not call a channel encrypted when it says it is not', () => {
    const enc = (encryption: string | null, protocol = 'TCP') => channelEncrypted(ChannelZ.parse({ protocol, encryption }))
    for (const x of ['none', 'unencrypted', 'plaintext', 'No TLS', 'not encrypted', 'n/a', '-', ' ', null]) expect(enc(x), String(x)).toBe(false)
    for (const x of ['TLS 1.3', 'node-to-node mTLS', 'WireGuard']) expect(enc(x), x).toBe(true)
    expect(enc(null, 'HTTPS')).toBe(true)
  })

  it('tells the implementation brief what to disconnect and the new values', () => {
    const m = build([node('api'), node('db'), link('c1', 'api', 'db', { channelA: { protocol: 'SQL' } })])
    const brief = implementationBrief(m, { title: 'T', rationale: '', risks: null, ops: [{ op: 'removeConnector', id: 'c1' }, { op: 'updateNode', id: 'api', patch: { techStack: 'Rust', owner: null } }] })
    expect(brief).toContain('Disconnect api → db (SQL)')
    expect(brief).toContain('set techStack to Rust; clear owner')
  })

  it('writes exports other tools can read back', () => {
    const contract = { kind: 'text', body: 'before\n```\nafter' }
    const m = build([
      node('a', { name: 'Bad\u000bname C#', features: [{ id: 'f', name: 'F', contract }] }), node('b'), link('c1', 'a', 'b'),
      ...['one', 'two'].map((id): Op => ({ op: 'addFlow', flow: { id, name: id, description: '', weight: 1, targetMs: null, steps: [{ connectorId: 'c1', direction: 'A', note: null }] } })),
    ])
    const view = { style: 'hex', expanded: ['a'], focusId: null, theme: 'dark', includeNotes: false } as unknown as Parameters<typeof renderExport>[2]
    for (const f of ['svg', 'drawio'] as const) expect(renderExport(m, f, view).content).not.toContain('\u000b')
    expect(architectureMarkdown(m)).toContain('````')
    const seq = renderExport(m, 'mermaid-sequence', view)
    expect(seq.filename).toMatch(/\.md$/)
    expect(seq.content.match(/```mermaid\n%% .*\nsequenceDiagram/g)).toHaveLength(2)
    expect(seq.content).toContain('C#35;')
  })

  it('gives two notes with the same title a page each', () => {
    const page = (key: string, title: string) => ({ key, title, markdown: '' })
    const zip = notionZip([page('overview', 'P'), page('note:a', 'Retro'), page('note:b', 'retro')], [])
    expect(zip.map((e) => e.name)).toEqual(['P.md', 'P/Meeting notes/Retro.md', 'P/Meeting notes/retro (2).md'])
    expect(String(zip[0]?.data)).toContain('retro%20(2).md')
  })

  it('draws the outside partners of a focused service without overlaps, however many there are', () => {
    for (const n of [3, 12, 24, 60]) {
      const m = build([node('hub'), node('in', { parentId: 'hub' }), ...Array.from({ length: n }, (_, i) => node(`o${i}`)), ...Array.from({ length: n }, (_, i) => link(`l${i}`, 'in', `o${i}`))])
      const ghosts = [...computeScene(m, { expanded: new Set(), focusId: 'hub', style: 'hex', detail: 'full' } as unknown as Parameters<typeof computeScene>[1]).nodes.values()].filter((x) => x.ghost)
      expect(ghosts).toHaveLength(n)
      const clash = ghosts.filter((a, i) => ghosts.some((b, j) => j > i && Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y) < a.r + b.r))
      expect(clash).toHaveLength(0)
    }
  })
})
