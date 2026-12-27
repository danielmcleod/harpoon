// What a code change touches: changed files mapped to parts of the diagram through their evidence, then outwards to
// what depends on them, whose they are, the regulated data in reach and the decisions that cover them. A file counts
// for a component when it is linked as evidence, or sits in the folder of linked source code or a package manifest
// (the deepest such folder wins). In a file several components share, the changed lines decide.
import type { DecisionRecord } from '../ipc.ts'
import { dataScope, effectiveTeam } from './governance.ts'
import { ancestorsOf, descendantIds } from './queries.ts'
import type { Evidence, Model } from './schema.ts'

export interface ChangedFile {
  /** Relative to the repository (or the project folder), forward slashes. */
  path: string
  /** Where it was before a rename. */
  from: string | null
  status: 'added' | 'modified' | 'deleted' | 'renamed'
  /** Changed line ranges in the new file (null: not known, or the whole file). */
  lines: [number, number][] | null
}

export interface Touched {
  id: string
  /** `file`: a changed file is its evidence; `folder`: a changed file sits in its source folder. */
  how: 'file' | 'folder'
  files: string[]
}

export interface ChangeImpact {
  files: number
  nodes: Touched[]
  connectors: Touched[]
  features: { nodeId: string; featureId: string; files: string[] }[]
  /** Parts that call or depend on what changed (not changed themselves). */
  dependents: string[]
  /** Teams that own what changed, then those that own only what depends on it. */
  teams: { id: string; name: string; owns: 'changed' | 'dependent' }[]
  /** Regulated data the changed parts handle (class ids). */
  dataClasses: string[]
  flows: string[]
  decisions: { id: string; number: number; title: string }[]
  /** Changed files that belong to nothing on the diagram. */
  unmapped: string[]
}

/** Files that describe many things at once: being in their folder says nothing about whose a change is. */
const SHARED_FILE = /\.(ya?ml|tf|tfvars|hcl|json|toml|md|txt|env|ini|cfg|conf|properties|lock|sql)$/i
/** Files that mark their folder as one component's source. */
const MANIFEST = /^(package\.json|go\.mod|pyproject\.toml|requirements\.txt|pom\.xml|build\.gradle(\.kts)?|cargo\.toml|gemfile|composer\.json|dockerfile|[\w.-]+\.csproj)$/i

/** Source code, by its extension: a name with any other dot (`Orders.Api`) is a folder. */
const CODE_FILE = /\.([cm]?[jt]sx?|vue|svelte|astro|py|go|rs|java|kts?|scala|groovy|clj|cs|fs|vb|cshtml|razor|csproj|c|cc|cpp|h|hpp|m|mm|swift|dart|rb|erb|php|pl|lua|r|jl|exs?|erl|hs|ml|sh|bash|ps1|bat|html?|css|s[ac]ss|less|proto|graphqls?|gql|avsc|thrift|wsdl|xsd|xml|gradle|properties|bicep|dockerfile|ipynb)$/i

const clean = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
const inFolder = (file: string, dir: string): boolean => file === dir || file.startsWith(`${dir}/`)

/** The folder an evidence file marks as its component's source (null: none). */
function sourceFolder(path: string): string | null {
  const at = path.lastIndexOf('/')
  const name = path.slice(at + 1)
  // Not a known kind of file: a folder linked as evidence.
  if (!CODE_FILE.test(name) && !SHARED_FILE.test(name) && !MANIFEST.test(name)) return path
  if (at <= 0) return null
  return MANIFEST.test(name) || !SHARED_FILE.test(name) ? path.slice(0, at) : null
}

interface Link {
  kind: 'node' | 'connector' | 'feature'
  id: string
  featureId: string | null
  path: string
  lines: [number, number] | null
}

/**
 * What `files` touch. `repoIds`: how evidence names the repository they are in (null: the project folder; a repository
 * linked as the project folder has both).
 */
export function changeImpact(m: Model, files: readonly ChangedFile[], repoIds: ReadonlySet<string | null> = new Set([null]), decisions: readonly DecisionRecord[] = []): ChangeImpact {
  const links: Link[] = []
  const link = (kind: Link['kind'], id: string, featureId: string | null, e: Evidence): void => {
    if (repoIds.has(e.repo)) links.push({ kind, id, featureId, path: clean(e.path), lines: e.lines })
  }
  for (const n of Object.values(m.nodes)) {
    if (n.status === 'removed') continue
    for (const e of n.evidence) link('node', n.id, null, e)
    for (const f of n.features) if (f.codeRef !== null) link('feature', n.id, f.id, f.codeRef)
  }
  for (const c of Object.values(m.connectors)) if (c.status !== 'removed') for (const e of c.evidence) link('connector', c.id, null, e)

  const folders = new Map<string, Set<string>>()
  /** Folders linked by name: surer than one a file in it stands for. */
  const stated = new Map<string, Set<string>>()
  for (const l of links) {
    const dir = l.kind === 'node' ? sourceFolder(l.path) : null
    if (dir === null || dir === '') continue
    folders.set(dir, (folders.get(dir) ?? new Set()).add(l.id))
    if (dir === l.path) stated.set(dir, (stated.get(dir) ?? new Set()).add(l.id))
  }

  const nodes = new Map<string, Touched>()
  const connectors = new Map<string, Touched>()
  const features = new Map<string, { nodeId: string; featureId: string; files: string[] }>()
  const touch = (into: Map<string, Touched>, id: string, how: Touched['how'], file: string): void => {
    const cur = into.get(id)
    if (cur === undefined) into.set(id, { id, how, files: [file] })
    else {
      if (how === 'file') cur.how = 'file'
      if (!cur.files.includes(file)) cur.files.push(file)
    }
  }
  const unmapped: string[] = []
  // The design itself is not code it describes.
  const code = files.filter((f) => !/(^|\/)\.harpoon\//.test(f.path))
  for (const f of code) {
    const names = [f.path, ...(f.from !== null ? [f.from] : [])].map(clean)
    const here = links.filter((l) => names.includes(l.path))
    // Several entries in one file: each owns its lines up to where the next starts.
    const starts = [...new Set(here.flatMap((l) => (l.lines === null ? [] : [l.lines[0]])))].sort((a, b) => a - b)
    const hit = (l: Link): boolean => {
      if (l.lines === null || f.lines === null || starts.length < 2) return true
      const [start, end] = l.lines
      const next = starts.find((s) => s > start)
      const last = Math.max(end, next === undefined ? Infinity : next - 1)
      return f.lines.some(([a, b]) => a <= last && b >= start)
    }
    const matched = here.filter(hit)
    for (const l of matched) {
      if (l.kind === 'connector') touch(connectors, l.id, 'file', f.path)
      else touch(nodes, l.id, 'file', f.path)
      if (l.kind === 'feature' && l.featureId !== null) {
        const key = `${l.id}/${l.featureId}`
        const cur = features.get(key) ?? { nodeId: l.id, featureId: l.featureId, files: [] }
        if (!cur.files.includes(f.path)) cur.files.push(f.path)
        features.set(key, cur)
      }
    }
    if (matched.some((l) => l.kind !== 'connector')) continue
    // Evidence for a connection only: the file still belongs to the component whose folder it is in.
    let found = matched.length > 0
    for (const name of here.some((l) => l.kind !== 'connector') ? [] : names) {
      const deepest = [...folders.keys()].filter((d) => inFolder(name, d)).sort((a, b) => b.length - a.length)[0]
      if (deepest === undefined) continue
      for (const id of stated.get(deepest) ?? folders.get(deepest) ?? []) touch(nodes, id, 'folder', f.path)
      found = true
    }
    if (!found) unmapped.push(f.path)
  }

  const changed = new Set(nodes.keys())
  const callers = new Map<string, string[]>()
  for (const c of Object.values(m.connectors)) {
    if (c.status === 'removed' || m.nodes[c.source]?.status === 'removed' || m.nodes[c.target]?.status === 'removed') continue
    callers.set(c.target, [...(callers.get(c.target) ?? []), c.source])
  }
  // A call to a service reaches what is inside it, so its callers depend on its parts (a whole system's do not).
  const reachedAs = (id: string): string[] => [id, ...ancestorsOf(m, id).filter((a) => a.kind !== 'system').map((a) => a.id)]
  // What contains a changed part, or is inside it, is the same component, not one that depends on it.
  const same = new Set([...changed].flatMap((id) => [id, ...ancestorsOf(m, id).map((a) => a.id), ...descendantIds(m, id)]))
  const ends = [...connectors.keys()].flatMap((id) => m.connectors[id]?.source ?? [])
  const dependents = new Set(ends.filter((id) => !same.has(id)))
  const seen = new Set([...changed].flatMap((id) => [...reachedAs(id), ...descendantIds(m, id)]).concat(ends.flatMap(reachedAs)))
  // A set's loop also visits what is added on the way.
  for (const id of seen)
    for (const from of callers.get(id) ?? []) {
      if (!same.has(from)) dependents.add(from)
      for (const x of reachedAs(from)) seen.add(x)
    }

  const teams = new Map<string, 'changed' | 'dependent'>()
  for (const [ids, owns] of [[changed, 'changed'], [dependents, 'dependent']] as const)
    for (const id of ids) {
      const t = effectiveTeam(m, id)
      if (t !== null && !teams.has(t.team)) teams.set(t.team, owns)
    }
  const scope = dataScope(m)
  const about = new Set([...changed, ...connectors.keys(), ...[...changed].flatMap((id) => ancestorsOf(m, id).map((a) => a.id))])
  return {
    files: code.length,
    nodes: [...nodes.values()],
    connectors: [...connectors.values()],
    features: [...features.values()],
    dependents: [...dependents],
    teams: [...teams].map(([id, owns]) => ({ id, name: m.meta.teams.find((t) => t.id === id)?.name ?? id, owns })),
    dataClasses: [...new Set([...changed].flatMap((id) => [...(scope.get(id)?.keys() ?? [])]))].sort(),
    flows: Object.values(m.flows)
      .filter((fl) => fl.steps.some((s) => connectors.has(s.connectorId) || changed.has(m.connectors[s.connectorId]?.source ?? '') || changed.has(m.connectors[s.connectorId]?.target ?? '')))
      .map((fl) => fl.id),
    decisions: decisions.filter((d) => (d.status === 'accepted' || d.status === 'proposed') && d.entityIds.some((id) => about.has(id))).map((d) => ({ id: d.id, number: d.number, title: d.title })),
    unmapped,
  }
}
