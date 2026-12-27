// OpenAPI, Swagger and AsyncAPI files in a repository: the service each one describes, its endpoints as features, and
// for AsyncAPI the broker it sends to or receives from. Each feature points at its line in the file.
import type { FeatureCategory, NodeKind } from '../../shared/model/schema.ts'
import type { SeedFeature } from './seed.ts'

/** Endpoints taken from one file; a feature list longer than this helps nobody. */
const MAX_FEATURES = 200
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace']

export interface ApiSpec {
  kind: 'openapi' | 'asyncapi'
  title: string
  description: string
  line: number | null
  features: (Omit<SeedFeature, 'path'>)[]
  /** AsyncAPI: the broker, and whether the service sends to it, receives from it, or both. */
  broker: { protocol: string; kind: NodeKind; sends: boolean; receives: boolean } | null
}

/** Cheap look at the start of a file: is it worth parsing? */
export const looksLikeSpec = (text: string): boolean => /(^|[{,])\s*["']?(openapi|swagger|asyncapi)["']?\s*:/m.test(text.slice(0, 4000))

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const obj = (v: unknown): Record<string, unknown> => (isObject(v) ? v : {})
const short = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s)

/** The line a key is on (YAML `key:` or JSON `"key":`), the first from line `from` on. */
type KeyLines = (key: string, from?: number) => number | null

/** One pass over the file: looking each key up anew would take minutes for a large one. */
function keyLines(text: string): KeyLines {
  const at = new Map<string, number[]>()
  text.split(/\r?\n/).forEach((raw, i) => {
    const m = /^(?:"([^"]*)"\s*:|'([^']*)'\s*:|([^\s"'#].*?):(?:\s|$))/.exec(raw.trimStart().slice(0, 1000))
    const key = m?.[1] ?? m?.[2] ?? m?.[3]
    if (key === undefined) return
    const l = at.get(key)
    if (l === undefined) at.set(key, [i + 1])
    else l.push(i + 1)
  })
  return (key, from = 1) => at.get(key)?.find((n) => n >= from) ?? null
}

const BROKERS: Record<string, { label: string; kind: NodeKind }> = {
  kafka: { label: 'Kafka', kind: 'stream' },
  'kafka-secure': { label: 'Kafka', kind: 'stream' },
  amqp: { label: 'AMQP', kind: 'queue' },
  amqps: { label: 'AMQP', kind: 'queue' },
  nats: { label: 'NATS', kind: 'queue' },
  mqtt: { label: 'MQTT', kind: 'queue' },
  'secure-mqtt': { label: 'MQTT', kind: 'queue' },
  sqs: { label: 'SQS', kind: 'queue' },
  sns: { label: 'SNS', kind: 'queue' },
  pulsar: { label: 'Pulsar', kind: 'stream' },
  redis: { label: 'Redis', kind: 'queue' },
  googlepubsub: { label: 'Pub/Sub', kind: 'queue' },
}

export function readSpec(doc: unknown, text: string): ApiSpec | null {
  if (!isObject(doc)) return null
  const lines = keyLines(text)
  const info = obj(doc['info'])
  const base = { title: str(info['title']), description: short(str(info['description']), 2000), line: lines('title') }
  if (doc['openapi'] !== undefined || doc['swagger'] !== undefined) return { ...base, kind: 'openapi', features: openApi(doc, lines), broker: null }
  if (doc['asyncapi'] === undefined) return null
  return { ...base, kind: 'asyncapi', ...asyncApi(doc, lines) }
}

function openApi(doc: Record<string, unknown>, lines: KeyLines): ApiSpec['features'] {
  const out: ApiSpec['features'] = []
  const start = lines('paths') ?? 1
  // Swagger 2 states a prefix every path has.
  const prefix = doc['swagger'] !== undefined ? str(doc['basePath']).replace(/\/$/, '') : ''
  for (const [path, raw] of Object.entries(obj(doc['paths']))) {
    if (!path.startsWith('/')) continue
    const item = obj(raw)
    const at = lines(path, start)
    for (const method of METHODS) {
      if (!isObject(item[method])) continue
      if (out.length >= MAX_FEATURES) return out
      const op = item[method]
      const endpoint = `${method.toUpperCase()} ${prefix}${path}`
      out.push({
        name: short(str(op['summary']) || str(op['operationId']) || endpoint, 200),
        category: 'api',
        protocol: 'HTTPS',
        endpoint: short(endpoint, 500),
        description: short(str(op['description']), 1000),
        deprecated: op['deprecated'] === true,
        line: at === null ? null : lines(method, at) ?? at,
      })
    }
  }
  return out
}

function asyncApi(doc: Record<string, unknown>, lines: KeyLines): Pick<ApiSpec, 'features' | 'broker'> {
  const protocols = Object.values(obj(doc['servers'])).map((s) => str(obj(s)['protocol']).toLowerCase())
  const known = protocols.map((p) => (Object.hasOwn(BROKERS, p) ? BROKERS[p] : undefined)).find((b) => b !== undefined)
  const channels = obj(doc['channels'])
  const out: ApiSpec['features'] = []
  let sends = false
  let receives = false
  const category: FeatureCategory = 'async'
  const add = (direction: 'send' | 'receive', address: string, op: Record<string, unknown>, key: string): void => {
    if (direction === 'send') sends = true
    else receives = true
    if (out.length >= MAX_FEATURES) return
    out.push({
      name: short(str(op['summary']) || str(op['operationId']) || `${direction === 'send' ? 'Sends' : 'Receives'} ${address}`, 200),
      category,
      protocol: known?.label ?? (protocols[0] === undefined || protocols[0] === '' ? null : short(protocols[0], 100)),
      endpoint: short(`${direction === 'send' ? 'SEND' : 'RECEIVE'} ${address}`, 500),
      description: short(str(op['description']), 1000),
      deprecated: false,
      line: lines(key),
    })
  }
  if (/^3/.test(String(doc['asyncapi']))) {
    for (const [id, raw] of Object.entries(obj(doc['operations']))) {
      const op = obj(raw)
      const action = str(op['action'])
      if (action !== 'send' && action !== 'receive') continue
      const ref = str(obj(op['channel'])['$ref']).split('/').pop()?.replace(/~1/g, '/').replace(/~0/g, '~') ?? ''
      add(action, str(obj(channels[ref])['address']) || ref || id, { operationId: id, ...op }, id)
    }
  } else {
    for (const [name, raw] of Object.entries(channels)) {
      const item = obj(raw)
      // Version 2 speaks for the client: what others publish, this service receives.
      if (isObject(item['publish'])) add('receive', name, item['publish'], name)
      if (isObject(item['subscribe'])) add('send', name, item['subscribe'], name)
    }
  }
  return { features: out, broker: known === undefined ? null : { protocol: known.label, kind: known.kind, sends, receives } }
}
