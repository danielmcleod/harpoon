// Deterministic repository seed (no AI, seconds): docker-compose, Kubernetes, Terraform and package manifests give the
// deployables, their data stores and brokers, and some of the links between them; OpenAPI and AsyncAPI files give
// their endpoints. Everything carries evidence. The AI import pass then confirms, corrects and deepens this seed
// instead of starting from nothing; "Scan files" adds it to the diagram on its own.
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { parseAllDocuments } from 'yaml'
import type { FeatureCategory, NodeKind } from '../../shared/model/schema.ts'
import { looksLikeSpec, readSpec } from './api-specs.ts'
import { readTerraform } from './terraform.ts'

/** An endpoint or message a specification file describes. */
export interface SeedFeature {
  name: string
  category: FeatureCategory
  protocol: string | null
  endpoint: string
  description: string
  deprecated: boolean
  path: string
  line: number | null
}

export interface SeedNode {
  key: string
  name: string
  kind: NodeKind
  external: boolean
  techStack: string | null
  vendor: string | null
  /** Cloud it runs on (AWS, Azure…), when the files say. */
  provider?: string
  description: string
  evidence: { path: string; line: number | null }[]
  namespace: string | null
  /** Replicas the infrastructure asks for (compose deploy.replicas, Kubernetes spec.replicas); absent: not stated. */
  instances?: number
  features?: SeedFeature[]
}

export interface SeedLink {
  from: string
  to: string
  protocol: string
  async: boolean
  evidence: { path: string; line: number | null }
}

export interface Seed {
  nodes: SeedNode[]
  links: SeedLink[]
  files: string[]
  /** One line per source the seed read (shown in the prompt and the activity list). */
  notes: string[]
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'target', 'vendor', '.venv', 'venv', '__pycache__', '.next', '.harpoon', 'coverage', '.idea', '.vscode', 'bin', 'obj'])
const MAX_FILES = 4000
const MAX_DEPTH = 5

async function walk(root: string): Promise<string[]> {
  const out: string[] = []
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || out.length > MAX_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.github') continue
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) await visit(p, depth + 1)
      } else if (e.isFile()) out.push(p) // A link could lead out of the repository.
    }
  }
  await visit(root, 0)
  return out
}

/** Kind and display hints from a container image name. */
export function kindFromImage(image: string): { kind: NodeKind; tech: string | null } {
  const i = image.toLowerCase()
  const table: [RegExp, NodeKind, string][] = [
    [/postgres|postgis|timescale/, 'database', 'PostgreSQL'],
    [/mysql|mariadb|percona/, 'database', 'MySQL'],
    [/mongo/, 'database', 'MongoDB'],
    [/cassandra|scylla/, 'database', 'Cassandra'],
    [/elasticsearch|opensearch|solr|meilisearch|typesense/, 'search', 'Elasticsearch'],
    [/clickhouse/, 'database', 'ClickHouse'],
    [/redis|valkey|keydb|dragonfly/, 'cache', 'Redis'],
    [/memcached/, 'cache', 'Memcached'],
    [/rabbitmq/, 'queue', 'RabbitMQ'],
    [/nats/, 'queue', 'NATS'],
    [/kafka|redpanda|zookeeper/, 'stream', 'Kafka'],
    [/kong|tyk|krakend|apisix/, 'gateway', ''],
    [/nginx|traefik|envoy|haproxy|caddy/, 'network', ''],
    [/airflow|prefect|dagster|flink|spark|nifi|dbt/, 'pipeline', ''],
    [/ollama|vllm|triton|tensorflow-serving|torchserve|text-generation/, 'ml', ''],
    [/minio|localstack|azurite/, 'storage', ''],
    [/prometheus|grafana|jaeger|otel|loki|tempo|zipkin/, 'observability', ''],
    [/keycloak|dex|authelia/, 'identity', ''],
  ]
  for (const [re, kind, tech] of table) if (re.test(i)) return { kind, tech: tech === '' ? image.split(':')[0] ?? null : tech }
  return { kind: 'service', tech: null }
}

const protocolFor = (k: NodeKind): { protocol: string; async: boolean } =>
  k === 'database' ? { protocol: 'SQL', async: false } : k === 'cache' ? { protocol: 'Redis', async: false } : k === 'queue' ? { protocol: 'AMQP', async: true } : k === 'stream' ? { protocol: 'Kafka', async: true } : k === 'storage' ? { protocol: 'S3', async: false } : { protocol: 'HTTP', async: false }

function lineOf(text: string, needle: RegExp): number | null {
  const lines = text.split(/\r?\n/)
  const i = lines.findIndex((l) => needle.test(l))
  return i === -1 ? null : i + 1
}

/** Without the library's check for repeated keys, which takes minutes on a file with many. */
const yamlDocuments = (text: string): { toJS: () => unknown }[] => parseAllDocuments(text, { uniqueKeys: false })

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function readText(p: string, max = 1_000_000): Promise<string | null> {
  try {
    const s = await stat(p)
    if (!s.isFile() || s.size > max) return null
    return await readFile(p, 'utf8')
  } catch {
    return null
  }
}

interface ComposeService {
  image?: string
  deploy?: { replicas?: unknown }
  build?: unknown
  depends_on?: unknown
  environment?: unknown
  links?: unknown
}

async function fromCompose(root: string, file: string, seed: Seed): Promise<void> {
  const text = await readText(file)
  if (text === null) return
  const rel = relative(root, file).replace(/\\/g, '/')
  let doc: unknown
  try {
    doc = yamlDocuments(text)[0]?.toJS()
  } catch {
    return
  }
  const raw = isObject(doc) ? doc['services'] : undefined
  if (!isObject(raw)) return
  // A service with no body (`redis:`) is null; one that only names an extension is still a service.
  const services: Record<string, ComposeService> = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, isObject(v) ? (v as ComposeService) : {}]))
  seed.notes.push(`${rel}: ${Object.keys(services).length} compose services`)
  const names = Object.keys(services)
  for (const [name, svc] of Object.entries(services)) {
    const image = typeof svc.image === 'string' ? svc.image : ''
    const guess = image !== '' ? kindFromImage(image) : { kind: 'service' as NodeKind, tech: null }
    // A reverse proxy named like an entry point is the system's gateway.
    const kind: NodeKind = guess.kind === 'network' && /gateway|gw|ingress|proxy|edge|api/i.test(name) ? 'gateway' : guess.kind
    const tech = guess.tech
    upsertNode(seed, {
      key: name,
      name,
      kind,
      external: false,
      techStack: tech,
      vendor: null,
      description: image !== '' ? `Container image ${image}.` : 'Built from source.',
      evidence: [{ path: rel, line: lineOf(text, new RegExp(`^\\s{2}${esc(name)}:`)) }],
      namespace: null,
      ...(typeof svc.deploy?.replicas === 'number' ? { instances: svc.deploy.replicas } : {}),
    })
  }
  for (const [name, svc] of Object.entries(services)) {
    const deps = Array.isArray(svc.depends_on) ? svc.depends_on : svc.depends_on !== null && typeof svc.depends_on === 'object' ? Object.keys(svc.depends_on) : []
    const env = Array.isArray(svc.environment) ? svc.environment.join('\n') : svc.environment !== null && typeof svc.environment === 'object' ? Object.values(svc.environment as Record<string, unknown>).join('\n') : ''
    const targets = new Set<string>(deps.filter((d): d is string => typeof d === 'string'))
    // URLs and hostnames in the environment that name another service (http://orders:8080, redis://cache:6379).
    for (const other of names) if (other !== name && new RegExp(`(//|@|\\b)${esc(other)}(:\\d+|\\b)`).test(env)) targets.add(other)
    for (const t of targets) {
      const target = seed.nodes.find((n) => n.key === t)
      if (target === undefined) continue
      const p = protocolFor(target.kind)
      seed.links.push({ from: name, to: t, protocol: p.protocol, async: p.async, evidence: { path: rel, line: lineOf(text, new RegExp(`^\\s{2}${esc(name)}:`)) } })
    }
  }
}

async function fromK8s(root: string, file: string, seed: Seed): Promise<void> {
  const text = await readText(file)
  if (text === null || !/^kind:\s*(Deployment|StatefulSet|DaemonSet|CronJob)/m.test(text)) return
  const rel = relative(root, file).replace(/\\/g, '/')
  let docs: unknown[]
  try {
    docs = yamlDocuments(text).map((d) => d.toJS())
  } catch {
    return
  }
  for (const d of docs) {
    // A Helm template is not YAML until it is rendered: `name: {{ … }}` reads as an object, and is left out.
    if (!isObject(d) || !isObject(d['metadata']) || typeof d['metadata']['name'] !== 'string') continue
    const o = d as { kind?: string; metadata?: { name?: string; namespace?: string }; spec?: { replicas?: unknown; template?: { spec?: { containers?: { image?: string }[] } }; jobTemplate?: unknown } }
    if (o.metadata?.name === undefined) continue
    if (!['Deployment', 'StatefulSet', 'DaemonSet', 'CronJob'].includes(o.kind ?? '')) continue
    const stated: unknown = o.spec?.template?.spec?.containers?.[0]?.image
    const image = typeof stated === 'string' ? stated : ''
    const guess = image !== '' ? kindFromImage(image) : { kind: 'service' as NodeKind, tech: null }
    const kind: NodeKind = o.kind === 'CronJob' ? 'scheduler' : guess.kind
    upsertNode(seed, {
      key: o.metadata.name,
      name: o.metadata.name,
      kind,
      external: false,
      techStack: guess.tech,
      vendor: null,
      description: `Kubernetes ${o.kind}${image !== '' ? ` running ${image}` : ''}.`,
      evidence: [{ path: rel, line: lineOf(text, new RegExp(`name:\\s*${esc(o.metadata.name)}\\b`)) }],
      namespace: typeof o.metadata.namespace === 'string' ? o.metadata.namespace : null,
      // A Deployment or StatefulSet without replicas runs one.
      ...(o.kind === 'Deployment' || o.kind === 'StatefulSet' ? { instances: typeof o.spec?.replicas === 'number' ? o.spec.replicas : 1 } : {}),
    })
  }
  seed.notes.push(`${rel}: Kubernetes workloads`)
}

const MANIFESTS: Record<string, string> = {
  'package.json': 'Node.js',
  'go.mod': 'Go',
  'pyproject.toml': 'Python',
  'requirements.txt': 'Python',
  'pom.xml': 'Java',
  'build.gradle': 'Java/Kotlin',
  'build.gradle.kts': 'Kotlin',
  'Cargo.toml': 'Rust',
  'Gemfile': 'Ruby',
  'composer.json': 'PHP',
}

/** Parts read from infrastructure files; a repository with more is not one diagram. */
const MAX_RESOURCES = 2000

/** Kinds that run the team's own code. */
const RUNS_CODE: ReadonlySet<NodeKind> = new Set(['service', 'worker', 'function', 'scheduler', 'gateway'])

async function fromManifests(root: string, files: string[], seed: Seed): Promise<void> {
  // Only when compose and Kubernetes files named nothing that runs code (a compose file with just a database for
  // development says nothing about the services): each manifest directory becomes a candidate service. Terraform is
  // no such list: it may hold a gateway and a build server, and none of the services.
  if (seed.nodes.some((n) => RUNS_CODE.has(n.kind) && !n.key.startsWith('tf:'))) return
  const dirs = new Map<string, { tech: string; file: string }>()
  for (const f of files) {
    const tech = Object.hasOwn(MANIFESTS, basename(f)) ? MANIFESTS[basename(f)] : undefined
    if (tech === undefined) continue
    const d = dirname(f)
    if (!dirs.has(d)) dirs.set(d, { tech, file: f })
  }
  // A monorepo root manifest alongside app manifests is not itself a service.
  const all = [...dirs.entries()]
  const nested = all.filter(([d]) => d !== root)
  for (const [d, { tech, file }] of nested.length > 0 ? nested : all) {
    const name = d === root ? basename(root) : basename(d)
    const rel = relative(root, file).replace(/\\/g, '/')
    let description = `${tech} project.`
    if (basename(file) === 'package.json') {
      const t = await readText(file)
      try {
        const pkg = JSON.parse(t ?? '{}') as { description?: string; name?: string }
        if (pkg.description) description = pkg.description
      } catch {
        // keep the generic description
      }
    }
    const deployed = byName(seed, name, (n) => COMPUTE.has(n.kind))
    upsertNode(seed, { key: deployed?.key ?? name, name, kind: 'service', external: false, techStack: tech, vendor: null, description, evidence: [{ path: rel, line: null }], namespace: null })
  }
  if (nested.length > 0 || all.length > 0) seed.notes.push(`${dirs.size} package manifests`)
}

const squash = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
/** The part already found under this name, whatever file it came from. */
function byName(seed: Seed, name: string, fits: (n: SeedNode) => boolean = () => true): SeedNode | undefined {
  const want = squash(name)
  return want === '' ? undefined : seed.nodes.find((n) => squash(n.name) === want && fits(n))
}
/** What a deployable may be called by one file and not by another. A gateway or a schedule in front of it is not it. */
const COMPUTE: ReadonlySet<NodeKind> = new Set(['service', 'worker', 'function'])
/** Folders that say where or how, not what for. */
const PLAIN_FOLDER = /^(infra(structure)?|terraform|tf|iac|modules?|stacks?|env(ironment)?s?|prod(uction)?|stag(e|ing)|dev(elopment)?|test|live|global|shared|common|main|aws|gcp|google|azure|deploy(ment)?|ops|[a-z]{2}-[a-z]+-\d)$/i

async function fromTerraform(root: string, dir: string, files: string[], seed: Seed): Promise<void> {
  const texts: { path: string; text: string }[] = []
  for (const f of files) {
    const text = await readText(f)
    if (text !== null) texts.push({ path: relative(root, f).replace(/\\/g, '/'), text })
  }
  const { resources: found, links } = readTerraform(texts)
  if (found.length === 0) return
  const resources = found.slice(0, Math.max(0, MAX_RESOURCES - seed.nodes.length))
  const at = relative(root, dir).replace(/\\/g, '/')
  // Addresses are only unique within a folder.
  const keys = new Map<string, string>()
  for (const r of resources) {
    const same = r.named ? byName(seed, r.name, (n) => n.kind === r.kind || (COMPUTE.has(n.kind) && COMPUTE.has(r.kind))) : undefined
    const key = same?.key ?? `tf:${at}:${r.address}`
    // `aws_db_instance.this` in modules/orders: the folder says whose it is.
    const name = !r.named && at !== '' && !PLAIN_FOLDER.test(basename(at)) ? `${basename(at)} ${r.name}`.slice(0, 200) : r.name
    keys.set(r.address, key)
    upsertNode(seed, { key, name, kind: r.kind, external: false, techStack: r.tech, vendor: null, provider: r.vendor, description: `${r.tech} (Terraform ${r.address}).`, evidence: [{ path: r.path, line: r.line }], namespace: null, ...(r.instances !== null ? { instances: r.instances } : {}) })
  }
  for (const l of links) {
    const [from, to] = [keys.get(l.from), keys.get(l.to)]
    if (from !== undefined && to !== undefined) seed.links.push({ from, to, protocol: l.protocol, async: l.async, evidence: { path: l.path, line: l.line } })
  }
  seed.notes.push(`${at === '' ? 'Terraform' : at}: ${resources.length} Terraform resources${resources.length < found.length ? ` (of ${found.length}; the rest is over the limit)` : ''}`)
}

async function fromSpec(root: string, file: string, seed: Seed): Promise<void> {
  const text = await readText(file, 5_000_000)
  if (text === null || !looksLikeSpec(text)) return
  const rel = relative(root, file).replace(/\\/g, '/')
  const spec = readSpec(/\.json$/i.test(file) ? (JSON.parse(text) as unknown) : (yamlDocuments(text)[0]?.toJS()), text)
  if (spec === null) return
  seed.files.push(file)
  // Whose it is: the part its folder (or file) is named after, else the one its title names, else a new service.
  const words = [basename(file).replace(/\.(ya?ml|json)$/i, '').replace(/[-_.]?(openapi|swagger|asyncapi|api|spec)$/i, ''), ...dirname(rel).split('/').reverse()]
  const title = spec.title.replace(/\s+(rest\s+)?(api|service|events?)(\s+v?\d[\w.]*)?$/i, '').trim()
  const fromFolder = words.filter((w) => w !== '' && w !== '.').map((w) => byName(seed, w, (n) => RUNS_CODE.has(n.kind))).find((n) => n !== undefined)
  const titled = title === '' ? undefined : (byName(seed, title, (n) => RUNS_CODE.has(n.kind)) ?? byName(seed, `${title} service`, (n) => RUNS_CODE.has(n.kind)))
  let owner = fromFolder ?? titled
  if (owner === undefined) {
    const name = (title !== '' ? title : dirname(rel) !== '.' ? basename(dirname(rel)) : basename(root)).slice(0, 200)
    owner = { key: `spec:${rel}`, name, kind: 'service', external: false, techStack: null, vendor: null, description: spec.description, evidence: [], namespace: null }
    seed.nodes.push(owner)
  }
  owner.evidence.push({ path: rel, line: spec.line })
  const have = new Set((owner.features ?? []).map((f) => f.endpoint))
  owner.features = [...(owner.features ?? []), ...spec.features.filter((f) => !have.has(f.endpoint)).map((f) => ({ ...f, path: rel }))]
  if (spec.broker !== null && (spec.broker.sends || spec.broker.receives)) {
    const { protocol, kind } = spec.broker
    const brokers = seed.nodes.filter((n) => n.kind === 'queue' || n.kind === 'stream')
    let broker = brokers.length === 1 ? brokers[0] : brokers.find((n) => squash(`${n.name} ${n.techStack ?? ''}`).includes(squash(protocol)))
    if (broker === undefined) {
      broker = { key: `broker:${squash(protocol)}`, name: protocol, kind, external: false, techStack: protocol, vendor: null, description: 'Message broker named in an AsyncAPI file.', evidence: [{ path: rel, line: spec.line }], namespace: null }
      seed.nodes.push(broker)
    }
    const evidence = { path: rel, line: spec.line }
    if (spec.broker.sends) seed.links.push({ from: owner.key, to: broker.key, protocol, async: true, evidence })
    if (spec.broker.receives) seed.links.push({ from: broker.key, to: owner.key, protocol, async: true, evidence })
  }
  seed.notes.push(`${rel}: ${spec.features.length} ${spec.kind === 'openapi' ? 'endpoints' : 'messages'} of ${owner.name}`)
}

function upsertNode(seed: Seed, n: SeedNode): void {
  const cur = seed.nodes.find((x) => x.key === n.key)
  if (cur === undefined) seed.nodes.push(n)
  else {
    cur.evidence.push(...n.evidence)
    if (cur.techStack === null) cur.techStack = n.techStack
    if (cur.namespace === null) cur.namespace = n.namespace
    if (cur.provider === undefined && n.provider !== undefined) cur.provider = n.provider
    if (cur.instances === undefined && n.instances !== undefined) cur.instances = n.instances
  }
}

export async function seedRepository(root: string): Promise<Seed> {
  const files = await walk(root)
  const seed: Seed = { nodes: [], links: [], files: [], notes: [] }
  // One file the scan cannot make sense of never costs the others.
  const each = async (f: string, read: () => Promise<void>): Promise<void> => {
    try {
      await read()
    } catch {
      seed.notes.push(`${relative(root, f).replace(/\\/g, '/')}: could not be read`)
    }
  }
  for (const f of files) {
    const b = basename(f).toLowerCase()
    if (/^(docker-)?compose(\.[\w-]+)?\.ya?ml$/.test(b)) {
      seed.files.push(f)
      await each(f, () => fromCompose(root, f, seed))
    }
  }
  for (const f of files) {
    if (!/\.ya?ml$/i.test(f) || /compose/i.test(basename(f))) continue
    if (/[\\/](k8s|kubernetes|manifests|deploy|charts|helm|kustomize|infra|ops)[\\/]/i.test(f)) {
      seed.files.push(f)
      await each(f, () => fromK8s(root, f, seed))
    }
  }
  const tf = new Map<string, string[]>()
  for (const f of files) if (/\.tf$/i.test(f)) tf.set(dirname(f), [...(tf.get(dirname(f)) ?? []), f])
  for (const [dir, list] of tf) {
    seed.files.push(...list)
    await each(dir, () => fromTerraform(root, dir, list, seed))
  }
  await fromManifests(root, files, seed)
  // Last, so each specification finds the service it belongs to.
  for (const f of files) if (/\.(ya?ml|json)$/i.test(f) && !/(^|[\\/])(package(-lock)?|tsconfig[\w.-]*|pnpm-lock)\.(json|yaml)$/i.test(f)) await each(f, () => fromSpec(root, f, seed))
  return seed
}
