// Trace files exported from a tracing system, read into who calls whom: OpenTelemetry (OTLP JSON, one document or one
// per line, as the collector's file exporter writes it), Jaeger's JSON download and Zipkin's. Only the sums leave here,
// never a span's own attributes, which can hold user data. A database, queue or outside service is seen only from the
// caller's side, so its kind and name come from the calling span.
import { readFile, stat } from 'node:fs/promises'
import { isIP } from 'node:net'
import type { PeerKind, TrafficCall, TrafficReport, TrafficService } from '../../shared/model/traffic.ts'
import { HarpoonError } from '../errors.ts'

const MAX_BYTES = 250_000_000
const MAX_SPANS = 2_000_000

type SpanKind = 'server' | 'client' | 'producer' | 'consumer' | 'internal'

interface Span {
  key: string
  parent: string | null
  service: string
  name: string
  kind: SpanKind
  /** Milliseconds. */
  start: number
  ms: number
  error: boolean
  attrs: Record<string, string>
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '')

/** From a table, by a name read from a file: never something every object has (`constructor`). */
const lookup = <T,>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined)

/** The attributes that say what a call was to; nothing else is kept. */
const KEEP = new Set([
  'db.system', 'db.system.name', 'db.name', 'db.namespace', 'messaging.system', 'messaging.destination.name', 'messaging.destination', 'messaging.destination_name', 'message_bus.destination', 'messaging.operation.type', 'messaging.operation', 'messaging.operation.name', 'kafka.topic', 'db.type', 'db.instance',
  'rpc.system', 'rpc.system.name', 'rpc.service', 'peer.service', 'server.address', 'net.peer.name', 'http.host', 'http.url', 'url.full', 'url.scheme', 'http.scheme', 'http.method', 'http.request.method', 'span.kind', 'error',
])

function otlpAttrs(v: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  for (const a of list(v)) {
    if (!isObject(a) || typeof a['key'] !== 'string' || !isObject(a['value'])) continue
    const key = a['key']
    if (key !== 'service.name' && !KEEP.has(key)) continue
    const x = a['value']
    out[key] = text(x['stringValue'] ?? x['intValue'] ?? x['boolValue'] ?? x['doubleValue']).slice(0, 500)
  }
  return out
}

const OTLP_KIND: Record<string, SpanKind> = { '1': 'internal', '2': 'server', '3': 'client', '4': 'producer', '5': 'consumer', SPAN_KIND_INTERNAL: 'internal', SPAN_KIND_SERVER: 'server', SPAN_KIND_CLIENT: 'client', SPAN_KIND_PRODUCER: 'producer', SPAN_KIND_CONSUMER: 'consumer' }
const NAMED_KIND = (k: string): SpanKind => {
  const s = k.toLowerCase()
  return s === 'server' || s === 'client' || s === 'producer' || s === 'consumer' ? s : 'internal'
}

const nanos = (v: unknown): bigint => (/^\d{1,20}$/.test(text(v)) ? BigInt(text(v)) : 0n)

function fromOtlp(doc: Record<string, unknown>, out: Span[]): void {
  for (const r of list(doc['resourceSpans'])) {
    if (!isObject(r)) continue
    const service = otlpAttrs(isObject(r['resource']) ? r['resource']['attributes'] : [])['service.name'] ?? ''
    for (const s of list(r['scopeSpans'] ?? r['instrumentationLibrarySpans'])) {
      for (const x of list(isObject(s) ? s['spans'] : [])) {
        if (!isObject(x)) continue
        const trace = text(x['traceId'])
        const start = nanos(x['startTimeUnixNano'])
        const end = nanos(x['endTimeUnixNano'])
        const code = text(isObject(x['status']) ? x['status']['code'] : '')
        push(out, {
          key: `${trace}:${text(x['spanId'])}`,
          parent: text(x['parentSpanId']) === '' ? null : `${trace}:${text(x['parentSpanId'])}`,
          service,
          name: text(x['name']).slice(0, 300),
          kind: lookup(OTLP_KIND, text(x['kind'])) ?? 'internal',
          start: Number(start / 1000n) / 1000,
          ms: end > start ? Number(end - start) / 1e6 : 0,
          error: code === '2' || code === 'STATUS_CODE_ERROR',
          attrs: otlpAttrs(x['attributes']),
        })
      }
    }
  }
}

function fromJaeger(doc: Record<string, unknown>, out: Span[]): void {
  for (const t of list(doc['data'])) {
    if (!isObject(t)) continue
    const processes = isObject(t['processes']) ? t['processes'] : {}
    for (const x of list(t['spans'])) {
      if (!isObject(x)) continue
      const trace = text(x['traceID'])
      const attrs: Record<string, string> = {}
      for (const a of list(x['tags'])) if (isObject(a) && KEEP.has(text(a['key']))) attrs[text(a['key'])] = text(a['value']).slice(0, 500)
      const parent = list(x['references']).filter(isObject).find((r) => text(r['refType']) === 'CHILD_OF') ?? list(x['references']).filter(isObject)[0]
      const process = processes[text(x['processID'])]
      push(out, {
        key: `${trace}:${text(x['spanID'])}`,
        parent: parent === undefined ? null : `${text(parent['traceID']) || trace}:${text(parent['spanID'])}`,
        service: text(isObject(process) ? process['serviceName'] : ''),
        name: text(x['operationName']).slice(0, 300),
        kind: NAMED_KIND(attrs['span.kind'] ?? ''),
        start: Number(x['startTime'] ?? 0) / 1000,
        ms: Number(x['duration'] ?? 0) / 1000,
        error: attrs['error'] === 'true',
        attrs,
      })
    }
  }
}

function fromZipkin(spans: readonly unknown[], out: Span[]): void {
  for (const x of spans) {
    if (!isObject(x)) continue
    const trace = text(x['traceId'])
    const attrs: Record<string, string> = {}
    if (isObject(x['tags'])) for (const [k, v] of Object.entries(x['tags'])) if (KEEP.has(k)) attrs[k] = text(v).slice(0, 500)
    const remote = isObject(x['remoteEndpoint']) ? text(x['remoteEndpoint']['serviceName']) : ''
    if (remote !== '') attrs['peer.service'] = remote
    const kind = NAMED_KIND(text(x['kind']))
    const shared = x['shared'] === true
    push(out, {
      // Zipkin gives both sides of a call one id: the server's is told apart.
      key: `${trace}:${text(x['id'])}${kind === 'server' ? ':s' : ''}`,
      parent: shared ? `${trace}:${text(x['id'])}` : text(x['parentId']) === '' ? null : `${trace}:${text(x['parentId'])}`,
      service: isObject(x['localEndpoint']) ? text(x['localEndpoint']['serviceName']) : '',
      name: text(x['name']).slice(0, 300),
      kind,
      start: Number(x['timestamp'] ?? 0) / 1000,
      ms: Number(x['duration'] ?? 0) / 1000,
      error: attrs['error'] !== undefined && attrs['error'] !== 'false',
      attrs,
    })
  }
  // A child of a call's server side names the shared id: it belongs to the server's span.
  const servers = new Set(out.filter((s) => s.kind === 'server').map((s) => s.key))
  for (const s of out) if (s.parent !== null && s.kind !== 'server' && servers.has(`${s.parent}:s`)) s.parent = `${s.parent}:s`
}

function push(out: Span[], s: Span): void {
  if (s.service === '' || !Number.isFinite(s.start) || !Number.isFinite(s.ms) || s.ms < 0) return
  if (out.length >= MAX_SPANS) throw new HarpoonError('VALIDATION', `That file has more than ${MAX_SPANS.toLocaleString('en-US')} spans. Export a shorter time.`)
  s.service = s.service.slice(0, 200)
  out.push(s)
}

function parse(raw: string): { format: TrafficReport['format']; spans: Span[] } {
  const spans: Span[] = []
  let format: TrafficReport['format'] | null = null
  const take = (doc: unknown): void => {
    if (Array.isArray(doc)) {
      // Zipkin: a list of spans, or a list of traces.
      const flat = doc.every((d) => Array.isArray(d)) ? (doc as unknown[][]).flat() : doc
      if (flat.some((d) => isObject(d) && 'traceId' in d && 'localEndpoint' in d)) {
        format ??= 'zipkin'
        fromZipkin(flat, spans)
      }
      return
    }
    if (!isObject(doc)) return
    if (Array.isArray(doc['resourceSpans'])) {
      format ??= 'otlp'
      fromOtlp(doc, spans)
    } else if (Array.isArray(doc['data'])) {
      format ??= 'jaeger'
      fromJaeger(doc, spans)
    }
  }
  try {
    take(JSON.parse(raw))
  } catch (err) {
    if (err instanceof HarpoonError) throw err
    // One document per line; a last line cut off by a running exporter is left out.
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue
      let doc: unknown
      try {
        doc = JSON.parse(line)
      } catch {
        continue
      }
      take(doc)
    }
  }
  if (format === null || spans.length === 0) throw new HarpoonError('VALIDATION', 'No traces were found in that file. Harpoon reads OpenTelemetry (OTLP) JSON, and JSON downloaded from Jaeger or Zipkin.')
  return { format, spans }
}

const DATABASES: Record<string, string> = { postgresql: 'PostgreSQL', mysql: 'MySQL', mariadb: 'MariaDB', mongodb: 'MongoDB', mssql: 'SQL Server', 'microsoft.sql_server': 'SQL Server', oracle: 'Oracle', cassandra: 'Cassandra', dynamodb: 'DynamoDB', 'aws.dynamodb': 'DynamoDB', elasticsearch: 'Elasticsearch', opensearch: 'OpenSearch', redis: 'Redis', memcached: 'Memcached', valkey: 'Valkey', clickhouse: 'ClickHouse' }
const QUEUES: Record<string, string> = { kafka: 'Kafka', rabbitmq: 'AMQP', aws_sqs: 'SQS', 'aws.sqs': 'SQS', aws_sns: 'SNS', 'aws.sns': 'SNS', amazonsqs: 'SQS', gcp_pubsub: 'Pub/Sub', servicebus: 'Service Bus', eventhubs: 'Event Hubs', nats: 'NATS', pulsar: 'Pulsar', activemq: 'ActiveMQ' }

const first = (a: Record<string, string>, ...keys: string[]): string => keys.map((k) => a[k]?.trim() ?? '').find((v) => v !== '') ?? ''

function hostOf(a: Record<string, string>): string {
  const named = first(a, 'server.address', 'net.peer.name', 'http.host')
  const bare = named.replace(/^\[([^\]]+)\](:\d+)?$/, '$1')
  if (named !== '') return isIP(bare) !== 0 ? bare : named.replace(/:\d+$/, '')
  try {
    return new URL(first(a, 'url.full', 'http.url')).hostname.replace(/^\[|\]$/g, '')
  } catch {
    return ''
  }
}

const httpProtocol = (a: Record<string, string>): string => {
  const rpc = first(a, 'rpc.system', 'rpc.system.name')
  if (/grpc/i.test(rpc)) return 'gRPC'
  if (rpc !== '' && !/aws/i.test(rpc)) return rpc
  return first(a, 'url.scheme', 'http.scheme') === 'http' || /^http:/i.test(first(a, 'url.full', 'http.url')) ? 'HTTP' : 'HTTPS'
}

const queueOf = (a: Record<string, string>): { name: string; protocol: string } | null => {
  // Older libraries name the broker only as the peer.
  const peer = first(a, 'peer.service')
  const system = first(a, 'messaging.system') || (lookup(QUEUES, peer.toLowerCase()) !== undefined ? peer : first(a, 'kafka.topic') !== '' ? 'kafka' : '')
  const name = first(a, 'messaging.destination.name', 'messaging.destination', 'messaging.destination_name', 'message_bus.destination', 'kafka.topic')
  if (system === '' && name === '') return null
  const protocol = lookup(QUEUES, system.toLowerCase()) ?? (system === '' ? 'Messages' : system)
  // An address (an ARN, a queue URL) ends in the queue's own name.
  return { name: (name.split(/[/:]/).pop() ?? '') || protocol, protocol }
}

const ALIASES: Record<string, string> = { postgres: 'postgresql', mongo: 'mongodb', sqlserver: 'mssql', memcache: 'memcached' }
const engineOf = (s: string): string | undefined => lookup(DATABASES, lookup(ALIASES, s.toLowerCase()) ?? s.toLowerCase())

/** The store a span called (null: it was not a store). */
function storeOf(a: Record<string, string>): { name: string; kind: PeerKind; protocol: string } | null {
  const peer = first(a, 'peer.service')
  const type = first(a, 'db.type')
  const system = first(a, 'db.system', 'db.system.name') || (type === '' || /^sql$/i.test(type) ? (engineOf(peer) !== undefined ? peer : type) : type)
  if (system === '') return null
  const label = engineOf(system) ?? (/^sql$/i.test(system) ? 'SQL' : system)
  // Redis numbers its databases, and a peer called `mysql` says no more than the system does.
  const name = [engineOf(peer) === undefined ? peer : '', first(a, 'db.namespace'), first(a, 'db.name'), first(a, 'db.instance')].find((x) => x !== '' && !/^\d+$/.test(x))
  return { name: name ?? label, kind: /redis|memcache|valkey/i.test(system) ? 'cache' : 'database', protocol: label }
}

/** What a client span did with a queue: took messages from it, only settled them, or (null) neither. */
function pollOf(s: Span): 'take' | 'settle' | null {
  if (s.kind !== 'client' || queueOf(s.attrs) === null) return null
  const did = first(s.attrs, 'messaging.operation.type', 'messaging.operation', 'messaging.operation.name')
  return /^(receive|process|deliver|poll|consume)$/i.test(did) ? 'take' : /^(settle|ack|nack|acknowledge|reject|complete|abandon|delete|commit)$/i.test(did) ? 'settle' : null
}

/** What a call made by this span went to, going by the span alone (null: it does not say). */
function peerOf(s: Span): { name: string; kind: PeerKind; protocol: string } | null {
  const a = s.attrs
  const store = storeOf(a)
  if (store !== null) return store
  const aws = /aws/i.test(first(a, 'rpc.system', 'rpc.system.name')) ? first(a, 'rpc.service') : ''
  if (/^s3$/i.test(aws)) return { name: 'S3', kind: 'database', protocol: 'S3' }
  if (/dynamodb/i.test(aws)) return { name: 'DynamoDB', kind: 'database', protocol: 'DynamoDB' }
  const q = queueOf(a)
  if (q !== null) return { name: q.name, kind: 'queue', protocol: q.protocol }
  const peer = first(a, 'peer.service')
  if (peer !== '') return { name: peer, kind: 'service', protocol: httpProtocol(a) }
  const host = hostOf(a)
  // A bare address says nothing about whose it is.
  if (host === '' || host === 'localhost' || isIP(host) !== 0) return null
  // A name without a domain, or inside a cluster, is one of the team's own.
  const inCluster = /^([\w-]+)(\.[\w-]+)?\.svc(\.|$)/.exec(host)
  const own = inCluster?.[1] ?? (/^[\w-]*[a-z][\w-]*$/i.test(host) ? host : null)
  return own !== null ? { name: own, kind: 'service', protocol: httpProtocol(a) } : { name: host, kind: 'external', protocol: httpProtocol(a) }
}

interface Tally {
  ms: number[]
  errors: number
}

const quantile = (sorted: readonly number[], q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0
const round = (v: number): number => Number(v.toPrecision(4))

export function summarizeTraces(raw: string): TrafficReport {
  const { format, spans } = parse(raw)
  const byKey = new Map(spans.map((s) => [s.key, s]))
  const kids = new Map<string, Span[]>()
  for (const s of spans) {
    if (s.parent === null || !byKey.has(s.parent)) continue
    const l = kids.get(s.parent)
    if (l === undefined) kids.set(s.parent, [s])
    else l.push(s)
  }
  let from = Infinity
  let to = 0
  for (const s of spans) {
    from = Math.min(from, s.start)
    to = Math.max(to, s.start + s.ms)
  }
  const seconds = Math.max(1, (to - from) / 1000)

  const services = new Map<string, Tally & { self: number[]; entry: number }>()
  const calls = new Map<string, Tally & Pick<TrafficCall, 'from' | 'fromKind' | 'to' | 'kind' | 'protocol' | 'async'>>()
  const call = (a: string, b: string, kind: PeerKind, protocol: string, async: boolean, s: Span, fromKind: 'service' | 'queue' = 'service'): void => {
    if (a === b && fromKind === 'service' && kind === 'service') return
    const key = `${fromKind}\0${a}\0${kind}\0${b}\0${async ? 1 : 0}`
    let t = calls.get(key)
    if (t === undefined) calls.set(key, (t = { from: a, fromKind, to: b, kind, protocol, async, ms: [], errors: 0 }))
    t.ms.push(s.ms)
    if (s.error) t.errors++
  }

  const polls: { queue: { name: string; protocol: string }; s: Span }[] = []
  for (const s of spans) {
    const parent = s.parent === null ? undefined : byKey.get(s.parent)
    const poll = pollOf(s)
    // Waiting for messages is no request; handling what came is.
    const outermost = parent === undefined || parent.service !== s.service || pollOf(parent) !== null
    if (outermost && poll === null) {
      // One request into this service: everything under it in the same service is part of it.
      let t = services.get(s.service)
      if (t === undefined) services.set(s.service, (t = { ms: [], errors: 0, self: [], entry: 0 }))
      const waits: [number, number][] = []
      let blamed = false
      const stack = [...(kids.get(s.key) ?? [])]
      for (let x = stack.pop(); x !== undefined; x = stack.pop()) {
        if (x.service !== s.service || x.kind === 'client') {
          waits.push([Math.max(s.start, x.start), Math.min(s.start + s.ms, x.start + x.ms)])
          if (x.error) blamed = true
        } else for (const k of kids.get(x.key) ?? []) stack.push(k)
      }
      waits.sort((a, b) => a[0] - b[0])
      let waited = 0
      let upTo = -Infinity
      for (const [a, b] of waits) {
        if (b <= upTo || b <= a) continue
        waited += b - Math.max(a, upTo)
        upTo = b
      }
      t.ms.push(s.ms)
      t.self.push(Math.max(0, s.ms - (s.kind === 'client' ? 0 : waited)))
      // An error passed on from something it called is not its own.
      if (s.error && !blamed) t.errors++
      if (parent === undefined && s.kind !== 'client' && s.kind !== 'producer' && s.kind !== 'consumer') t.entry++
    }

    const queue = s.kind === 'producer' || s.kind === 'consumer' ? queueOf(s.attrs) : null
    if (s.kind === 'producer') call(s.service, queue?.name ?? 'Messages', 'queue', queue?.protocol ?? 'Messages', true, s)
    else if (s.kind === 'consumer') {
      if (parent === undefined || outermost || parent.kind !== 'consumer') call(queue?.name ?? 'Messages', s.service, 'service', queue?.protocol ?? 'Messages', true, s, 'queue')
    } else if (poll === null && parent !== undefined && parent.service !== s.service && parent.kind !== 'producer') {
      call(parent.service, s.service, 'service', httpProtocol({ ...s.attrs, ...parent.attrs }), false, parent.kind === 'client' ? parent : s)
    }
    if (poll !== null) {
      const from = queueOf(s.attrs)
      if (poll === 'take' && from !== null) polls.push({ queue: from, s })
      continue
    }
    // A call whose other side was not traced: a store, an outside service, or a service without tracing.
    if (s.kind === 'client' && !(kids.get(s.key) ?? []).some((k) => k.service !== s.service || k.kind === 'client')) {
      const p = peerOf(s)
      if (p !== null) call(s.service, p.name, p.kind, p.protocol, p.kind === 'queue', s)
    }
  }

  // Taking messages counts only where handling them was not traced.
  const handled = new Set([...calls.values()].filter((c) => c.fromKind === 'queue').map((c) => `${c.from}\0${c.to}`))
  for (const { queue, s } of polls) if (!handled.has(`${queue.name}\0${s.service}`)) call(queue.name, s.service, 'service', queue.protocol, true, s, 'queue')

  const sum = (t: Tally): { count: number; rps: number; errorRate: number; p50Ms: number; p99Ms: number } => {
    const sorted = t.ms.sort((a, b) => a - b)
    return { count: sorted.length, rps: round(sorted.length / seconds), errorRate: round(t.errors / Math.max(1, sorted.length)), p50Ms: round(quantile(sorted, 0.5)), p99Ms: round(quantile(sorted, 0.99)) }
  }
  return {
    format,
    spans: spans.length,
    seconds: Math.round(seconds),
    services: [...services].map(([name, t]): TrafficService => ({ name, ...sum(t), entryRps: round(t.entry / seconds), selfMs: round(quantile(t.self.sort((a, b) => a - b), 0.5)) })).sort((a, b) => b.count - a.count),
    calls: [...calls.values()].map((c): TrafficCall => ({ from: c.from, fromKind: c.fromKind, to: c.to, kind: c.kind, protocol: c.protocol, async: c.async, ...sum(c) })).sort((a, b) => b.count - a.count),
  }
}

export async function readTraffic(file: string): Promise<TrafficReport> {
  const st = await stat(file).catch(() => null)
  if (st === null || !st.isFile()) throw new HarpoonError('NOT_FOUND', 'That file is not there.')
  if (st.size > MAX_BYTES) throw new HarpoonError('VALIDATION', `That file is larger than ${MAX_BYTES / 1_000_000} MB. Export a shorter time.`)
  return summarizeTraces(await readFile(file, 'utf8'))
}
