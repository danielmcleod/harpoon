// What the code checks read (API specs, Terraform, traces) and work out (traffic matches, cost, targets, threats).
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Draft } from '../../src/core/ai/draft.ts'
import { applySeed, layeredCells } from '../../src/core/ingest/apply-seed.ts'
import { seedRepository } from '../../src/core/ingest/seed.ts'
import { readTerraform } from '../../src/core/ingest/terraform.ts'
import { summarizeTraces } from '../../src/core/ingest/traces.ts'
import { changeImpact } from '../../src/shared/model/change-impact.ts'
import { costAsOf, costToday, costWhenDone, plannedCost } from '../../src/shared/model/cost.ts'
import { applyOps } from '../../src/shared/model/ops.ts'
import type { Op } from '../../src/shared/model/ops.ts'
import { sampleOps } from '../../src/shared/model/sample.ts'
import { ChannelZ, ConnectorZ, FlowZ, NodeZ, emptyModel } from '../../src/shared/model/schema.ts'
import type { Model } from '../../src/shared/model/schema.ts'
import { decideThreat, openThreats, threatsOf } from '../../src/shared/model/threats.ts'
import { addCallsOps, matchTraffic, measuredOps } from '../../src/shared/model/traffic.ts'
import type { PeerKind, TrafficReport } from '../../src/shared/model/traffic.ts'
import { flowLatency, flowTargets, steadyFrame } from '../../src/shared/sim/targets.ts'

const build = (ops: Op[]): Model => applyOps(emptyModel({ id: 'p', name: 'P' }), ops).model
const node = (id: string, extra: object = {}): Op => ({ op: 'addNode', node: NodeZ.parse({ id, name: id, ...extra }), at: null })
const link = (id: string, source: string, target: string, extra: object = {}): Op => ({ op: 'addConnector', connector: ConnectorZ.parse({ id, source, target, ...extra }) })

describe('Terraform', () => {
  it('finds what is created and how it is linked', () => {
    const text = `
# resource "aws_sqs_queue" "commented" {}
resource "aws_sqs_queue" "orders" {
  name = "\${var.env}-orders"
  tags = { note = "a } brace" }
}
resource "aws_dynamodb_table" "main" { name = "ledger" }
resource "aws_lambda_function" "charge" {
  function_name = "charge"
  environment { variables = { TABLE = aws_dynamodb_table.main.name } }
  role = aws_iam_role.x.arn
}
resource "aws_iam_role" "x" {
  policy = <<EOF
resource "aws_s3_bucket" "fake" {
EOF
}
resource "aws_lambda_event_source_mapping" "m" {
  event_source_arn = aws_sqs_queue.orders.arn
  function_name    = aws_lambda_function.charge.arn
}
resource "aws_lb" "edge" { name = "edge" }
resource "aws_lb_target_group" "api" {}
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.edge.arn
  default_action { target_group_arn = aws_lb_target_group.api.arn }
}
resource "aws_ecs_task_definition" "api" { container_definitions = jsonencode([{ env = aws_sqs_queue.orders.url }]) }
resource "aws_ecs_service" "api" {
  name            = "api"
  desired_count   = 3
  task_definition = aws_ecs_task_definition.api.arn
  load_balancer { target_group_arn = aws_lb_target_group.api.arn }
}`
    const r = readTerraform([{ path: 'infra/main.tf', text }])
    expect(r.resources.map((x) => `${x.name}:${x.kind}:${x.line}`)).toEqual(['orders:queue:3', 'ledger:database:7', 'charge:function:8', 'edge:network:22', 'api:service:29'])
    expect(r.resources.find((x) => x.name === 'api')?.instances).toBe(3)
    const name = (a: string): string => r.resources.find((x) => x.address === a)?.name ?? a
    expect(r.links.map((l) => `${name(l.from)}>${name(l.to)}${l.async ? ' async' : ''}`).sort()).toEqual(['api>orders async', 'charge>ledger', 'edge>api', 'orders>charge async'])
  })
})

describe('scanning files', () => {
  const scan = async (files: Record<string, string>) => {
    const root = await mkdtemp(join(tmpdir(), 'hp-scan-'))
    try {
      for (const [path, text] of Object.entries(files)) {
        await mkdir(dirname(join(root, path)), { recursive: true })
        await writeFile(join(root, path), text)
      }
      return await seedRepository(root)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
  const names = (s: Awaited<ReturnType<typeof scan>>): string[] => s.nodes.map((n) => `${n.name}:${n.kind}`).sort()

  it('keeps parts apart that only share a name, and services Terraform does not mention', async () => {
    const tf = 'resource "aws_apigatewayv2_api" "o" { name = "orders" }\nresource "aws_sqs_queue" "o" { name = "orders" }\nresource "aws_lambda_function" "o" { function_name = "orders" }\n'
    const db = 'resource "aws_db_instance" "this" {\n  tags = { name = "x" }\n}\n'
    const seed = await scan({ 'infra/main.tf': tf, 'modules/orders/db.tf': db, 'modules/billing/db.tf': db, 'services/orders/package.json': '{}', 'services/billing/package.json': '{}', 'docs/constructor': 'x' })
    expect(names(seed)).toEqual(['billing RDS:database', 'billing:service', 'orders RDS:database', 'orders:function', 'orders:gateway', 'orders:queue'])
    const draft = new Draft(build([node('orders', { name: 'Orders' })]))
    applySeed(draft, seed, null, null, 'seed')
    expect(Object.values(draft.model.nodes).map((n) => `${n.name}:${n.kind}`).sort()).toEqual(['Orders:service', 'billing RDS:database', 'billing:service', 'orders RDS:database', 'orders:gateway', 'orders:queue'])
    expect(applySeed(new Draft(draft.model), seed, null, null, 'seed')).toEqual({ added: 0, links: 0, features: 0 })
  })

  it('reads one-line and large specifications, and tells custom methods apart', async () => {
    const paths = { '/v1/orders:cancel': { post: {} }, '/v1/orders:refund': { post: {} } }
    const seed = await scan({ 'a/openapi.json': JSON.stringify({ openapi: '3.0.0', info: { title: '注文' }, paths }), 'b/openapi.json': JSON.stringify({ openapi: '3.0.0', info: { title: '決済' }, paths: {} }) })
    expect(names(seed)).toEqual(['決済:service', '注文:service'].sort())
    const draft = new Draft(build([]))
    expect(applySeed(draft, seed, null, null, 'seed')).toMatchObject({ added: 2, features: 2 })
    const big = `openapi: 3.0.0\ninfo:\n  title: Big\npaths:\n${Array.from({ length: 20_000 }, (_, i) => `  /p${i}: {}\n`).join('')}  /last:\n    get: {}\n`
    expect((await scan({ 'openapi.yaml': big })).nodes[0]?.features).toMatchObject([{ endpoint: 'GET /last', line: 20_006 }])
  }, 20_000)

  it('names what expressions and nested blocks would hide', () => {
    const text = 'resource "aws_sqs_queue" "a" { name = "${var.names["x"]}-jobs" }\nresource "aws_dynamodb_table" "ledger" {\n  attribute {\n    name = "customer_id"\n  }\n}\nresource "aws_neptune_cluster" "graph" {}\n'
    expect(readTerraform([{ path: 'm.tf', text }]).resources.map((r) => `${r.name}:${r.tech}`)).toEqual(['jobs:SQS', 'ledger:DynamoDB', 'graph:Neptune'])
  })

  it('lays out a service that both sends to and reads from a queue beside it', () => {
    const ids = ['q', ...Array.from({ length: 20 }, (_, i) => `s${i}`)]
    const cells = layeredCells(ids, ids.slice(1).flatMap((s) => [{ from: s, to: 'q' }, { from: 'q', to: s }]))
    expect(Math.max(...[...cells.values()].map((c) => c.q))).toBeLessThanOrEqual(4)
  })
})

describe('API specifications', () => {
  it('adds endpoints to the service they belong to, and only the ones it does not have', async () => {
    const root = await mkdtemp(join(tmpdir(), 'hp-specs-'))
    try {
      await mkdir(join(root, 'orders'))
      await mkdir(join(root, 'mailer'))
      await writeFile(join(root, 'compose.yml'), 'services:\n  orders:\n    build: ./orders\n')
      await writeFile(join(root, 'orders', 'openapi.yaml'), 'openapi: 3.0.0\ninfo:\n  title: Shop API\npaths:\n  /orders:\n    get:\n      summary: List orders\n    post:\n      operationId: createOrder\n  /orders/{id}:\n    get: {}\n')
      await writeFile(join(root, 'mailer', 'asyncapi.yaml'), 'asyncapi: 2.6.0\ninfo:\n  title: Mailer\nservers:\n  prod:\n    protocol: kafka\nchannels:\n  order.placed:\n    publish:\n      summary: Order placed\n')
      const seed = await seedRepository(root)
      expect(seed.nodes.map((n) => `${n.name}:${n.kind}`).sort()).toEqual(['Kafka:stream', 'Mailer:service', 'orders:service'])
      expect(seed.nodes[0]?.features).toMatchObject([{ endpoint: 'GET /orders', name: 'List orders', line: 6 }, { endpoint: 'POST /orders', name: 'createOrder', line: 8 }, { endpoint: 'GET /orders/{id}', line: 11 }])
      expect(seed.links).toMatchObject([{ from: 'broker:kafka', protocol: 'Kafka', async: true }])

      const base = build([node('orders', { name: 'Orders', features: [{ id: 'one', name: 'One order', endpoint: 'get /orders/:orderId' }] })])
      const draft = new Draft(base)
      expect(applySeed(draft, seed, null, null, 'seed')).toEqual({ added: 2, links: 1, features: 3 })
      expect(draft.model.nodes['orders']?.features.map((f) => f.endpoint)).toEqual(['get /orders/:orderId', 'GET /orders', 'POST /orders'])
      // A second scan finds nothing new.
      expect(applySeed(new Draft(draft.model), seed, null, null, 'seed')).toEqual({ added: 0, links: 0, features: 0 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/** One checkout: gateway → orders → its database, Stripe and a queue the mailer reads. */
function otlp(): string {
  const kinds = { server: 2, client: 3, producer: 4, consumer: 5 }
  const at = (ms: number): string => `${1_700_000_000_000 + ms}000000`
  const attrs = (o: Record<string, string>) => Object.entries(o).map(([key, stringValue]) => ({ key, value: { stringValue } }))
  const span = (id: string, parent: string, kind: keyof typeof kinds, from: number, to: number, a: Record<string, string> = {}, error = false) => ({ traceId: 't', spanId: id, parentSpanId: parent, name: id, kind: kinds[kind], startTimeUnixNano: at(from), endTimeUnixNano: at(to), attributes: attrs(a), status: error ? { code: 2 } : {} })
  const service = (name: string, spans: object[]): string => JSON.stringify({ resourceSpans: [{ resource: { attributes: attrs({ 'service.name': name }) }, scopeSpans: [{ spans }] }] })
  return [
    service('gateway', [span('g1', '', 'server', 0, 100), span('g2', 'g1', 'client', 5, 95, { 'http.url': 'http://orders:8080/x' })]),
    service('order-service', [
      span('o1', 'g2', 'server', 10, 90, {}, true),
      span('o2', 'o1', 'client', 20, 30, { 'db.system': 'postgresql', 'db.name': 'orders' }),
      span('o3', 'o1', 'client', 40, 80, { 'server.address': 'api.stripe.com' }, true),
      span('o4', 'o1', 'producer', 85, 86, { 'messaging.system': 'kafka', 'messaging.destination.name': 'order-events' }),
    ]),
    service('mailer', [span('m1', 'o4', 'consumer', 1000, 1010, { 'messaging.system': 'kafka', 'messaging.destination.name': 'order-events' })]),
    '{"cut off',
  ].join('\n')
}

describe('real traffic', () => {
  it('reads who calls whom, and how long each takes on its own', () => {
    const r = summarizeTraces(otlp())
    expect(r.format).toBe('otlp')
    expect(r.calls.map((c) => `${c.from}>${c.to}:${c.kind}${c.async ? ' async' : ''}`).sort()).toEqual(['gateway>order-service:service', 'order-events>mailer:service async', 'order-service>api.stripe.com:external', 'order-service>order-events:queue async', 'order-service>orders:database'])
    // 80 ms, less 10 for the database and 40 for Stripe; the error was Stripe's.
    expect(r.services.find((s) => s.name === 'order-service')).toMatchObject({ selfMs: 30, errorRate: 0, entryRps: 0 })
    expect(() => summarizeTraces('{"a":1}')).toThrow('No traces')
  })

  /** One service's calls out, as separate traces. */
  const callsOf = (spans: { kind: number; attrs: Record<string, string> }[]): string[] =>
    summarizeTraces(JSON.stringify({ resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: 'billing' } }] }, scopeSpans: [{ spans: spans.map((s, i) => ({ traceId: `t${i}`, spanId: 'a', name: 'x', kind: s.kind, startTimeUnixNano: '1000000000', endTimeUnixNano: '1010000000', attributes: Object.entries(s.attrs).map(([key, stringValue]) => ({ key, value: { stringValue } })) })) }] }] })).calls.map((c) => `${c.from}>${c.to}:${c.kind}`)

  it('knows reading a queue from sending to it, and stores however they are named', () => {
    const kafka = { 'messaging.system': 'kafka', 'messaging.destination.name': 'orders' }
    expect(callsOf([{ kind: 3, attrs: { ...kafka, 'messaging.operation.type': 'receive' } }, { kind: 3, attrs: { ...kafka, 'messaging.operation.type': 'settle' } }])).toEqual(['orders>billing:service'])
    expect(callsOf([{ kind: 4, attrs: { 'peer.service': 'kafka', 'kafka.topic': 'paid' } }])).toEqual(['billing>paid:queue'])
    expect(callsOf([{ kind: 3, attrs: { 'db.system': 'redis', 'db.namespace': '0' } }])).toEqual(['billing>Redis:cache'])
    expect(callsOf([{ kind: 3, attrs: { 'peer.service': 'mysql', 'db.type': 'sql', 'db.instance': 'ledger' } }])).toEqual(['billing>ledger:database'])
    for (const host of ['10.0.3.17', '::1', '[2001:db8::1]:443']) expect(callsOf([{ kind: 3, attrs: { 'server.address': host } }])).toEqual([])
    expect(callsOf([{ kind: 3, attrs: { 'db.system': 'constructor' } }])).toEqual(['billing>constructor:database'])
  })

  /** A report with these services (each with outside load) and calls. */
  const report = (services: [string, number][], calls: [string, string, PeerKind, number][]): TrafficReport => ({
    format: 'otlp', spans: 1, seconds: 1,
    services: services.map(([name, rps]) => ({ name, count: rps, rps, errorRate: 0, p50Ms: 5, p99Ms: 9, selfMs: 5, entryRps: rps })),
    calls: calls.map(([from, to, kind, count]) => ({ from, fromKind: 'service', to, kind, protocol: 'x', async: false, count, rps: count, errorRate: 0, p50Ms: 1, p99Ms: 1 })),
  })

  it('does not take a store for another, or a name several parts share for a new one', () => {
    const m = build([node('order-service', { name: 'Order Service' }), node('orders', { name: 'Orders', kind: 'database' }), node('auth', { name: 'Auth' }), node('auth-2', { name: 'Auth' }), link('o', 'order-service', 'orders')])
    const match = matchTraffic(m, report([['orders', 1]], [['orders', 'orders', 'database', 1], ['orders', 'billing', 'database', 1], ['orders', 'PostgreSQL', 'database', 1], ['orders', 'auth', 'service', 1]]))
    expect(match.services[0]?.nodeId).toBe('order-service')
    expect(match.known.map((k) => k.call.to)).toEqual(['orders', 'PostgreSQL'])
    expect(match.missing.map((x) => `${x.call.to}:${x.to ?? '?'}:${x.unsure}`)).toEqual(['billing:?:false', 'auth:?:true'])
    expect(addCallsOps(m, match.missing, 1).filter((o) => o.op === 'addNode')).toHaveLength(1)
  })

  it('gives the simulator the load that was measured, however many clients there are', () => {
    const m = build([node('web', { kind: 'client' }), node('app', { kind: 'mobile' }), node('a', { sim: { entryRps: 50 } }), node('b'), link('wa', 'web', 'a'), link('wa2', 'web', 'a'), link('wb', 'web', 'b'), link('aa', 'app', 'a')])
    const after = applyOps(m, measuredOps(m, matchTraffic(m, report([['a', 50], ['b', 10]], [])), 1)).model
    const frame = steadyFrame(after)
    expect(frame.nodes['a']?.rps).toBeCloseTo(50, 0)
    expect(frame.nodes['b']?.rps).toBeCloseTo(10, 0)
  })

  it('reads Jaeger and Zipkin downloads too', () => {
    const tags = (value: string) => [{ key: 'span.kind', value }]
    const jaeger = { data: [{ spans: [{ traceID: 't', spanID: 'a', startTime: 0, duration: 5000, tags: tags('client'), processID: 'p1', references: [] }, { traceID: 't', spanID: 'b', startTime: 1000, duration: 3000, tags: tags('server'), processID: 'p2', references: [{ refType: 'CHILD_OF', traceID: 't', spanID: 'a' }] }], processes: { p1: { serviceName: 'web' }, p2: { serviceName: 'api' } } }] }
    expect(summarizeTraces(JSON.stringify(jaeger)).calls).toMatchObject([{ from: 'web', to: 'api', p50Ms: 5 }])
    const at = (serviceName: string) => ({ localEndpoint: { serviceName } })
    const zipkin = [{ traceId: 't', id: '1', kind: 'CLIENT', timestamp: 0, duration: 5000, ...at('web') }, { traceId: 't', id: '1', shared: true, kind: 'SERVER', timestamp: 1000, duration: 3000, ...at('api') }, { traceId: 't', id: '2', parentId: '1', kind: 'CLIENT', timestamp: 1500, duration: 1000, ...at('api'), tags: { 'db.system': 'mysql' } }]
    expect(summarizeTraces(JSON.stringify(zipkin)).calls.map((c) => `${c.from}>${c.to}`).sort()).toEqual(['api>MySQL', 'web>api'])
  })

  it('tells documented calls from missing ones, adds those, and measures the rest', () => {
    const m = build([node('web', { kind: 'client' }), node('gateway', { kind: 'gateway' }), node('orders'), node('orders-db', { kind: 'database' }), node('stripe', { name: 'Payments provider', kind: 'saas', boundary: 'external', vendor: 'Stripe' }), node('mailer'), link('w', 'web', 'gateway'), link('go', 'gateway', 'orders'), link('od', 'orders', 'orders-db'), link('gm', 'gateway', 'mailer')])
    const match = matchTraffic(m, summarizeTraces(otlp()))
    expect(match.known.map((k) => k.connectorId).sort()).toEqual(['go', 'od'])
    expect(match.missing.map((x) => `${x.from ?? '?'}>${x.to ?? '?'}`).sort()).toEqual(['?>mailer', 'orders>?', 'orders>stripe'])
    expect(match.unseen).toEqual(['gm'])
    const after = applyOps(m, addCallsOps(m, match.missing, 1)).model
    expect(Object.values(after.connectors).map((c) => `${c.source}>${c.target}`)).toEqual(expect.arrayContaining(['orders>stripe', 'orders>order-events', 'order-events>mailer']))
    expect(matchTraffic(after, summarizeTraces(otlp())).missing).toEqual([])
    // A service and the store it owns often share a name.
    const same = build([node('order-service', { name: 'orders' })])
    const found = matchTraffic(same, summarizeTraces(otlp()))
    expect(found.missing.find((x) => x.call.kind === 'database')).toMatchObject({ from: 'order-service', to: null })
    const drawn = applyOps(same, addCallsOps(same, found.missing, 1)).model
    expect(drawn.nodes['orders-database']).toMatchObject({ name: 'orders database', kind: 'database' })
    expect(matchTraffic(drawn, summarizeTraces(otlp())).missing).toEqual([])
    const measured = applyOps(m, measuredOps(m, match, 0.5)).model
    expect(measured.nodes['orders']?.sim).toMatchObject({ latencyMs: 30, errorRate: 0 })
    // The gateway's outside load comes in through the one client in front of it.
    expect(measured.nodes['web']?.sim?.entryRps).toBeGreaterThan(1)
    expect(measured.connectors['od']?.sim?.fanout).toBe(1)
  })
})

describe('latency targets', () => {
  it('counts what the caller waits for, and how much slower a part may get', () => {
    const m = build([
      node('web', { kind: 'client' }), node('api', { sim: { latencyMs: 20, capacityRps: 1e6 } }), node('db', { kind: 'database', sim: { latencyMs: 10, capacityRps: 1e6 } }), node('q', { kind: 'queue' }), node('mailer', { sim: { latencyMs: 500, capacityRps: 1e6 } }),
      link('a', 'web', 'api'), link('b', 'api', 'db'), link('c', 'api', 'q', { sync: 'async' }), link('d', 'q', 'mailer', { sync: 'async' }),
      { op: 'addFlow', flow: FlowZ.parse({ id: 'f', name: 'F', targetMs: 50, steps: ['a', 'b', 'c', 'd'].map((connectorId) => ({ connectorId })) }) },
    ])
    const [r] = flowTargets(m, steadyFrame(m))
    expect(r?.totalMs).toBeCloseTo(30, 1)
    expect(r?.over).toBe(false)
    expect(r?.tightest?.nodeId).toBe('api')
    expect(r?.tightest?.factor).toBeCloseTo(2, 1)
    expect(flowLatency(m, { ...(m.flows['f'] ?? FlowZ.parse({ id: 'x', name: 'x' })), targetMs: 25 }, steadyFrame(m)).over).toBe(true)
  })
})

describe('cost', () => {
  it('totals today and each phase, and says what has no figure', () => {
    const m = build([
      { op: 'updateMeta', patch: { phases: [{ id: 'p1', name: 'One', order: 1, target: null, status: 'not-started', description: '' }] } },
      node('api', { cost: { monthly: 100 } }), node('part', { parentId: 'api', kind: 'worker' }), node('old', { cost: { monthly: 40 }, status: 'deprecated', phase: 'p1' }), node('new', { cost: { monthly: 70 }, status: 'planned', phase: 'p1' }), node('db', { kind: 'database' }), node('web', { kind: 'client' }),
    ])
    expect(costToday(m)).toEqual({ monthly: 140, known: 2, unknown: ['db'] })
    expect(costAsOf(m, 'p1')?.monthly).toBe(170)
    expect(plannedCost(m).monthly).toBe(210)
    // What is inside a part comes and goes with it.
    const inside = (status: string) => build([node('s', { status }), node('d', { kind: 'database', parentId: 's', cost: { monthly: 500 } })])
    expect([costToday(inside('planned')).monthly, plannedCost(inside('removed')).monthly, costWhenDone(inside('deprecated')).monthly]).toEqual([0, 0, 0])
  })
})

describe('what a change touches', () => {
  const at = (path: string) => ({ evidence: [{ repo: null, path }] })
  const changed = (path: string) => [{ path, from: null, status: 'modified' as const, lines: null }]

  it('counts callers of the service a changed part is in, not removed ones', () => {
    const m = build([node('gw'), node('old', { status: 'removed' }), node('orders', at('src/Orders.Api')), node('handler', { parentId: 'orders', ...at('src/Orders.Api/handler.ts') }), node('pay', at('src/Payments.Api')), link('g', 'gw', 'orders'), link('x', 'old', 'orders'), link('p', 'orders', 'pay', at('src/Orders.Api/pay-client.ts'))])
    const inner = changeImpact(m, changed('src/Orders.Api/handler.ts'))
    expect([inner.nodes.map((n) => n.id), inner.dependents]).toEqual([['handler'], ['gw']])
    // Code for a connection is still its service's code, and a sibling folder is not touched.
    const client = changeImpact(m, changed('src/Orders.Api/pay-client.ts'))
    expect([client.connectors.map((c) => c.id), client.nodes.map((n) => n.id)]).toEqual([['p'], ['orders']])
    expect(changeImpact(m, changed('src/Payments.Api/x.cs')).nodes.map((n) => n.id)).toEqual(['pay'])
  })
})

describe('threat review', () => {
  it('finds weak spots, remembers decisions, and drops them when the diagram is fixed', () => {
    const m = build([node('web', { kind: 'client' }), node('api'), node('db', { kind: 'database', dataClasses: ['pii'] }), link('w', 'web', 'api', { channelA: { protocol: 'HTTP', auth: 'none' } }), link('x', 'web', 'db', { channelA: { protocol: 'TLS', auth: 'password' } })])
    expect(threatsOf(m).map((t) => t.key).sort()).toEqual(['no-audit:db', 'no-auth:w', 'no-rate-limit:api', 'open-store:x', 'plain-text:w'])
    const decided = { ...m, meta: { ...m.meta, threatDecisions: decideThreat(m, 'plain-text:w', { status: 'accepted', note: 'internal only', at: 1 }) } }
    expect(openThreats(decided).map((t) => t.key)).not.toContain('plain-text:w')
    const fixed = applyOps(decided, [{ op: 'updateConnector', id: 'w', patch: { channelA: ChannelZ.parse({ protocol: 'HTTPS', auth: 'OAuth2' }) } }]).model
    expect(threatsOf(fixed).some((t) => t.connectorId === 'w')).toBe(false)
    expect(decideThreat(fixed, 'open-store:x', { status: 'planned', note: '', at: 2 }).map((d) => d.threat)).toEqual(['open-store:x'])
    // The sample is a sensible design: nothing serious to find.
    expect(threatsOf(applyOps(emptyModel({ id: 'c', name: 'C' }), sampleOps()).model).filter((t) => t.severity === 'high')).toEqual([])
  })
})
