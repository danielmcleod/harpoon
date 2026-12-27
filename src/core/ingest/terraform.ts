// Terraform files: the services, functions, data stores, queues and gateways they create, and the links they state
// (event sources, subscriptions, load balancer targets, references from a service to a store). Read as text: nothing
// is evaluated, so a value built from variables keeps only its fixed parts.
import type { NodeKind } from '../../shared/model/schema.ts'

export interface TfBlock {
  type: string
  labels: string[]
  body: string
  /** The body without what is inside its nested blocks and maps: only its own settings. */
  own: string
  line: number
}

export interface TfResource {
  /** `aws_sqs_queue.orders`, or `module.db`. */
  address: string
  name: string
  /** False: nothing in the file names it, so `name` only says what it is. */
  named: boolean
  kind: NodeKind
  tech: string
  vendor: string
  line: number
  instances: number | null
}

export interface TfLink {
  from: string
  to: string
  protocol: string
  async: boolean
  line: number
}

/**
 * The file twice, same length: `code` with comments blanked, `shape` with what is inside strings and heredocs blanked
 * too, so braces and block names are only found where they mean something.
 */
function mask(text: string): { code: string; shape: string } {
  const code = text.split('')
  const shape = text.split('')
  const blank = (a: string[], from: number, to: number): void => {
    for (let i = from; i < to; i++) if (a[i] !== '\n') a[i] = ' '
  }
  for (let i = 0; i < text.length; ) {
    const two = text.slice(i, i + 2)
    if (text[i] === '#' || two === '//') {
      const nl = text.indexOf('\n', i)
      const end = nl === -1 ? text.length : nl
      blank(code, i, end)
      blank(shape, i, end)
      i = end
    } else if (two === '/*') {
      const close = text.indexOf('*/', i + 2)
      const end = close === -1 ? text.length : close + 2
      blank(code, i, end)
      blank(shape, i, end)
      i = end
    } else if (two === '<<') {
      const h = /^<<-?([A-Za-z_][\w-]*)[^\n]*\n/.exec(text.slice(i, i + 200))
      if (h?.[1] === undefined) {
        i += 2
        continue
      }
      const from = i + h[0].length
      let end = text.length
      for (let at = from; at < text.length; ) {
        const nl = text.indexOf('\n', at)
        const stop = nl === -1 ? text.length : nl
        if (text.slice(at, stop).trim() === h[1]) {
          end = stop
          break
        }
        at = stop + 1
      }
      blank(shape, i, end)
      i = end
    } else if (text[i] === '"') {
      // A string ends at its quote, but `${ … }` inside it may hold strings of its own.
      let j = i + 1
      let depth = 0
      for (; j < text.length; j++) {
        const c = text[j]
        if (c === '\\') j++
        else if (c === '\n' && depth === 0) break
        else if ((c === '$' || c === '%') && text[j + 1] === '{') {
          depth++
          j++
        } else if (depth > 0 && c === '{') depth++
        else if (depth > 0 && c === '}') depth--
        else if (c === '"' && depth === 0) break
      }
      blank(shape, i + 1, j)
      i = j + 1
    } else i++
  }
  return { code: code.join(''), shape: shape.join('') }
}

/** The top-level blocks of a file. */
export function tfBlocks(text: string): TfBlock[] {
  const { code, shape } = mask(text)
  const out: TfBlock[] = []
  const head = /(?<![\w-])([A-Za-z_][\w-]{0,99})((?:[ \t]{1,9}(?:"[^"\n]{0,200}"|[A-Za-z_][\w-]{0,99})){0,3})[ \t]{0,9}\{/g
  let line = 1
  let counted = 0
  for (let m = head.exec(shape); m !== null; m = head.exec(shape)) {
    const open = m.index + m[0].length - 1
    let depth = 1
    let end = open + 1
    const own: string[] = []
    let from = end
    for (; end < shape.length && depth > 0; end++) {
      if (shape[end] === '{') {
        if (depth++ === 1) own.push(code.slice(from, end))
      } else if (shape[end] === '}') {
        if (--depth === 1) from = end + 1
      }
    }
    if (depth <= 1) own.push(code.slice(from, Math.max(from, end - 1)))
    for (; counted < m.index; counted++) if (shape[counted] === '\n') line++
    // Labels are strings: read them where they were not blanked.
    const labels = [...code.slice(m.index + (m[1]?.length ?? 0), open).matchAll(/"([^"\n]*)"|([A-Za-z_][\w-]*)/g)].map((x) => x[1] ?? x[2] ?? '')
    out.push({ type: m[1] ?? '', labels, body: code.slice(open + 1, Math.max(open + 1, end - 1)), own: own.join('{}'), line })
    head.lastIndex = end
  }
  return out
}

type Entry = [RegExp, NodeKind, string, string]
const AWS = 'AWS'
const GCP = 'Google Cloud'
const AZURE = 'Azure'
const RESOURCES: Entry[] = [
  [/^aws_(db_instance|rds_cluster)$/, 'database', 'RDS', AWS],
  [/^aws_docdb_cluster$/, 'database', 'DocumentDB', AWS],
  [/^aws_neptune_cluster$/, 'database', 'Neptune', AWS],
  [/^aws_dynamodb_table$/, 'database', 'DynamoDB', AWS],
  [/^aws_(elasticache_(cluster|replication_group|serverless_cache)|memorydb_cluster)$/, 'cache', 'ElastiCache', AWS],
  [/^aws_sqs_queue$/, 'queue', 'SQS', AWS],
  [/^aws_sns_topic$/, 'queue', 'SNS', AWS],
  [/^aws_mq_broker$/, 'queue', 'Amazon MQ', AWS],
  [/^aws_(msk_cluster|msk_serverless_cluster)$/, 'stream', 'Kafka (MSK)', AWS],
  [/^aws_kinesis_stream$/, 'stream', 'Kinesis', AWS],
  [/^aws_s3_bucket$/, 'storage', 'S3', AWS],
  [/^aws_efs_file_system$/, 'storage', 'EFS', AWS],
  [/^aws_lambda_function$/, 'function', 'Lambda', AWS],
  [/^aws_ecs_service$/, 'service', 'ECS', AWS],
  [/^aws_apprunner_service$/, 'service', 'App Runner', AWS],
  [/^aws_(instance|autoscaling_group)$/, 'service', 'EC2', AWS],
  [/^aws_(api_gateway_rest_api|apigatewayv2_api)$/, 'gateway', 'API Gateway', AWS],
  [/^aws_(lb|alb|elb)$/, 'network', 'Load balancer', AWS],
  [/^aws_cloudfront_distribution$/, 'cdn', 'CloudFront', AWS],
  [/^aws_cognito_user_pool$/, 'identity', 'Cognito', AWS],
  [/^aws_(opensearch|elasticsearch)_domain$/, 'search', 'OpenSearch', AWS],
  [/^aws_redshift(serverless)?_(cluster|workgroup)$/, 'warehouse', 'Redshift', AWS],
  [/^aws_sfn_state_machine$/, 'pipeline', 'Step Functions', AWS],
  [/^aws_(cloudwatch_event_rule|scheduler_schedule)$/, 'scheduler', 'EventBridge', AWS],
  [/^google_sql_database_instance$/, 'database', 'Cloud SQL', GCP],
  [/^google_spanner_instance$/, 'database', 'Spanner', GCP],
  [/^google_firestore_database$/, 'database', 'Firestore', GCP],
  [/^google_bigtable_instance$/, 'database', 'Bigtable', GCP],
  [/^google_alloydb_cluster$/, 'database', 'AlloyDB', GCP],
  [/^google_redis_instance$/, 'cache', 'Memorystore', GCP],
  [/^google_pubsub_topic$/, 'queue', 'Pub/Sub', GCP],
  [/^google_storage_bucket$/, 'storage', 'Cloud Storage', GCP],
  [/^google_cloudfunctions2?_function$/, 'function', 'Cloud Functions', GCP],
  [/^google_cloud_run(_v2)?_service$/, 'service', 'Cloud Run', GCP],
  [/^google_bigquery_dataset$/, 'warehouse', 'BigQuery', GCP],
  [/^google_cloud_scheduler_job$/, 'scheduler', 'Cloud Scheduler', GCP],
  [/^google_api_gateway_api$/, 'gateway', 'API Gateway', GCP],
  [/^azurerm_(mssql|sql|mysql|postgresql|mariadb)(_flexible)?_server$/, 'database', 'Azure SQL', AZURE],
  [/^azurerm_cosmosdb_account$/, 'database', 'Cosmos DB', AZURE],
  [/^azurerm_redis_cache$/, 'cache', 'Azure Cache for Redis', AZURE],
  [/^azurerm_servicebus_(queue|topic)$/, 'queue', 'Service Bus', AZURE],
  [/^azurerm_eventhub$/, 'stream', 'Event Hubs', AZURE],
  [/^azurerm_storage_account$/, 'storage', 'Azure Storage', AZURE],
  [/^azurerm_((linux|windows)_)?function_app$/, 'function', 'Azure Functions', AZURE],
  [/^azurerm_((linux|windows)_web_app|app_service|container_app)$/, 'service', 'Azure App Service', AZURE],
  [/^azurerm_api_management$/, 'gateway', 'API Management', AZURE],
  [/^azurerm_(lb|application_gateway)$/, 'network', 'Load balancer', AZURE],
  [/^azurerm_search_service$/, 'search', 'Azure AI Search', AZURE],
]
/** Widely used modules, by the name in their source. */
const MODULES: [RegExp, string][] = [
  [/\/(rds|rds-aurora)\/aws/, 'aws_db_instance'],
  [/\/dynamodb-table\/aws/, 'aws_dynamodb_table'],
  [/\/elasticache\/aws/, 'aws_elasticache_cluster'],
  [/\/sqs\/aws/, 'aws_sqs_queue'],
  [/\/sns\/aws/, 'aws_sns_topic'],
  [/\/msk-kafka-cluster\/aws/, 'aws_msk_cluster'],
  [/\/s3-bucket\/aws/, 'aws_s3_bucket'],
  [/\/lambda\/aws/, 'aws_lambda_function'],
  [/\/alb\/aws/, 'aws_lb'],
  [/\/apigateway-v2\/aws/, 'aws_apigatewayv2_api'],
  [/\/ecs\/aws\/\/modules\/service/, 'aws_ecs_service'],
]

const NAME_KEYS = ['name', 'function_name', 'identifier', 'cluster_identifier', 'bucket', 'db_name', 'cluster_id', 'replication_group_id', 'domain_name', 'queue_name', 'account_name']
const VAGUE = /^(this|main|default|primary|app|self|resource|example)$/i
const CALLERS: ReadonlySet<NodeKind> = new Set(['service', 'function', 'worker', 'gateway', 'pipeline', 'scheduler', 'cdn'])
/** What sits between a service and what it uses without being either. */
const PASS_THROUGH = /^(aws_ecs_task_definition|aws_launch_(template|configuration)|aws_cloudfront_origin_access_control)$/

const attr = (body: string, key: string): string | null => new RegExp(`^[ \\t]*${key}[ \\t]*=[ \\t]*([^\\n]+)`, 'm').exec(body)?.[1]?.trim() ?? null
/** The protocol a database is spoken to with, by its product; others go by their own name. */
const DB_PROTOCOL: [RegExp, string][] = [[/^(RDS|Cloud SQL|Azure SQL|AlloyDB)/, 'SQL'], [/^DocumentDB/, 'MongoDB']]
/** A quoted value without what is worked out when Terraform runs. */
function literal(v: string | null): string | null {
  if (v?.startsWith('"') !== true) return null
  let s = ''
  let depth = 0
  let i = 1
  for (; i < v.length && i < 500; i++) {
    const c = v[i] ?? ''
    if (depth === 0) {
      if (c === '"') break
      if ((c === '$' || c === '%') && v[i + 1] === '{') {
        depth = 1
        i++
        s += ' '
      } else if (c !== '\\') s += c
    } else if (c === '"') {
      // A string inside the expression: its braces and quotes are its own.
      for (i++; i < v.length && v[i] !== '"'; i++) if (v[i] === '\\') i++
    } else if (c === '{') depth++
    else if (c === '}') depth--
  }
  if (v[i] !== '"') return null
  const fixed = s.replace(/[\s._/-]*\s[\s._/-]*/g, '-').replace(/^[-._/]+|[-._/]+$/g, '')
  return fixed.length < 2 ? null : fixed
}
const refs = (s: string): string[] => [...new Set([...s.matchAll(/\b(?:data\.)?((?:aws|google|azurerm)_[a-z0-9_]+|module)\.([A-Za-z_][\w-]*)/g)].filter((m) => !m[0].startsWith('data.')).map((m) => `${m[1] ?? ''}.${m[2] ?? ''}`))]

/** Everything the files of one Terraform folder (one module) create. */
export function readTerraform(texts: readonly { path: string; text: string }[]): { resources: (TfResource & { path: string })[]; links: (TfLink & { path: string })[] } {
  const blocks = texts.flatMap((t) => tfBlocks(t.text).map((b) => ({ ...b, path: t.path })))
  const all = new Map<string, TfBlock & { path: string }>()
  for (const b of blocks) {
    if (b.type === 'resource' && b.labels.length === 2) all.set(`${b.labels[0] ?? ''}.${b.labels[1] ?? ''}`, b)
    else if (b.type === 'module' && b.labels.length === 1) all.set(`module.${b.labels[0] ?? ''}`, b)
  }
  const resources = new Map<string, TfResource & { path: string }>()
  for (const [address, b] of all) {
    const source = b.type === 'module' ? (attr(b.own, 'source') ?? '') : ''
    const type = b.type === 'module' ? MODULES.find(([re]) => re.test(source))?.[1] : b.labels[0]
    const hit = type === undefined ? undefined : RESOURCES.find(([re]) => re.test(type))
    if (hit === undefined || type === undefined) continue
    const [, kind, tech, vendor] = hit
    // An event rule that waits for events, rather than for a time, starts nothing itself.
    if (type === 'aws_cloudwatch_event_rule' && attr(b.own, 'schedule_expression') === null) continue
    // For the others the product already says it.
    const engine = tech === 'RDS' || tech === 'ElastiCache' ? literal(attr(b.own, 'engine')) : null
    const label = b.labels[b.labels.length - 1] ?? ''
    const named = NAME_KEYS.map((k) => literal(attr(b.own, k))).find((x) => x !== null)
    const count = Number(/^\d+$/.exec(attr(b.own, 'desired_count') ?? '')?.[0] ?? NaN)
    resources.set(address, {
      address,
      name: (named ?? (VAGUE.test(label) ? `${tech}${label === 'this' || label === 'main' ? '' : ` ${label}`}` : label.replace(/_/g, '-'))).slice(0, 200),
      named: named !== undefined || !VAGUE.test(label),
      kind,
      tech: engine === null ? tech : `${tech} ${/postgres/i.test(engine) ? 'PostgreSQL' : /mysql/i.test(engine) ? 'MySQL' : engine}`.slice(0, 200),
      vendor,
      line: b.line,
      instances: Number.isNaN(count) ? null : count,
      path: b.path,
    })
  }

  const links = new Map<string, TfLink & { path: string }>()
  const link = (from: string | undefined, to: string | undefined, async: boolean, b: TfBlock & { path: string }): void => {
    if (from === undefined || to === undefined || from === to || links.has(`${from}>${to}`)) return
    const [a, z] = [resources.get(from), resources.get(to)]
    if (a === undefined || z === undefined) return
    const broker = [a, z].find((x) => x.kind === 'queue' || x.kind === 'stream')
    const protocol = broker !== undefined ? broker.tech : z.kind === 'database' ? (DB_PROTOCOL.find(([re]) => re.test(z.tech))?.[1] ?? z.tech) : z.kind === 'cache' ? (/memcached/i.test(z.tech) ? 'Memcached' : 'Redis') : z.kind === 'storage' ? z.tech : 'HTTPS'
    links.set(`${from}>${to}`, { from, to, protocol, async, line: b.line, path: b.path })
  }
  const one = (b: TfBlock, ...keys: string[]): string | undefined => {
    for (const k of keys) {
      const r = refs(attr(b.own, k) ?? '').find((x) => resources.has(x))
      if (r !== undefined) return r
    }
    return undefined
  }
  for (const b of all.values()) {
    const type = b.type === 'module' ? '' : (b.labels[0] ?? '')
    if (type === 'aws_lambda_event_source_mapping') link(one(b, 'event_source_arn'), one(b, 'function_name'), true, b)
    else if (type === 'aws_sns_topic_subscription') link(one(b, 'topic_arn'), one(b, 'endpoint'), true, b)
    else if (type === 'aws_cloudwatch_event_target') link(one(b, 'rule'), one(b, 'arn'), true, b)
    else if (type === 'aws_api_gateway_integration' || type === 'aws_apigatewayv2_integration') link(one(b, 'rest_api_id', 'api_id'), one(b, 'uri', 'integration_uri'), false, b)
    else if (type === 'google_pubsub_subscription') link(one(b, 'topic'), refs(b.body).find((r) => resources.has(r) && resources.get(r)?.kind !== 'queue'), true, b)
    else if (type === 'aws_s3_bucket_notification') {
      const from = one(b, 'bucket')
      for (const to of refs(b.body)) if (to !== from) link(from, to, true, b)
    }
  }
  // A load balancer reaches the services registered with the target groups its listeners forward to.
  const group = (b: TfBlock): string[] => refs(b.body).filter((r) => /^aws_(lb|alb)_target_group\./.test(r))
  const balancer = (b: TfBlock, depth = 0): string | undefined => one(b, 'load_balancer_arn') ?? (depth > 0 ? undefined : refs(attr(b.own, 'listener_arn') ?? '').flatMap((r) => all.get(r) ?? []).map((l) => balancer(l, 1)).find((x) => x !== undefined))
  const reachedBy = new Map<string, Set<string>>()
  for (const [a, l] of all) {
    if (!/^aws_(lb|alb)_listener(_rule)?\./.test(a)) continue
    const from = balancer(l)
    if (from !== undefined) for (const g of group(l)) reachedBy.set(g, (reachedBy.get(g) ?? new Set()).add(from))
  }
  for (const [address, r] of resources) {
    const b = all.get(address)
    if (b === undefined || !CALLERS.has(r.kind)) continue
    for (const g of group(b)) for (const from of reachedBy.get(g) ?? []) link(from, address, false, b)
    // Stores, queues and services its own settings name (an environment variable with the queue's URL).
    const seen = new Set([address])
    const queue = refs(b.body)
    for (let to = queue.shift(); to !== undefined; to = queue.shift()) {
      if (seen.has(to)) continue
      seen.add(to)
      const t = resources.get(to)
      if (t !== undefined) {
        if (t.kind !== 'network' && t.kind !== 'scheduler' && !links.has(`${to}>${address}`)) link(address, to, t.kind === 'queue' || t.kind === 'stream', b)
      } else if (PASS_THROUGH.test(to.split('.')[0] ?? '')) queue.push(...refs(all.get(to)?.body ?? ''))
    }
  }
  return { resources: [...resources.values()], links: [...links.values()] }
}
