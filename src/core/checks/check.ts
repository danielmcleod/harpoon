// The architecture check a pull request can fail on: the project's rules and built-in problems, links to code that no
// longer hold, flows slower than their target and (when asked) open threats. Against a base branch, what was already
// wrong there is told apart from what this branch adds, so an old project can start using it at once.
import { posix, resolve } from 'node:path'
import type { ResolvedRepo } from '../../shared/ipc.ts'
import { changeImpact } from '../../shared/model/change-impact.ts'
import type { ChangeImpact } from '../../shared/model/change-impact.ts'
import { compareModels } from '../../shared/model/diff.ts'
import type { ChangeSummary } from '../../shared/model/diff.ts'
import { evidenceLinks, issueText } from '../../shared/model/evidence.ts'
import type { EvidenceIssue, EvidenceReport } from '../../shared/model/evidence.ts'
import { lintModel } from '../../shared/model/lint.ts'
import type { Severity } from '../../shared/model/lint.ts'
import type { Evidence, Model } from '../../shared/model/schema.ts'
import { threatsOf } from '../../shared/model/threats.ts'
import { flowTargets, steadyFrame } from '../../shared/sim/targets.ts'
import { HarpoonError } from '../errors.ts'
import { listCollection } from '../project/collections.ts'
import { readProject } from '../project/files.ts'
import { snapshotAt } from '../project/history.ts'
import { resolveRepos } from '../project/repos.ts'
import { branchChanges, withChangedLines } from './changes.ts'
import type { BranchChanges } from './changes.ts'
import { checkEvidence } from './evidence.ts'

export interface CheckProblem {
  severity: Severity
  code: string
  message: string
  /** The entity it is about (node, connector, boundary or flow id). */
  entityId: string | null
  /** Line in .harpoon/project.json where that entity is. */
  line: number | null
  /** Not there on the base branch (without a base, every problem is). */
  isNew: boolean
}

export interface CheckResult {
  project: string
  /** What it was compared with (null: nothing). */
  base: string | null
  problems: CheckProblem[]
  evidence: Omit<EvidenceReport, 'issues'>
  /** What had to be mended to read the project file. */
  repairs: string[]
  /** Why the base's design could not be compared with (null: it could, or it has none). */
  baseNote: string | null
}

interface Found extends Omit<CheckProblem, 'isNew' | 'line'> {
  /** Counted against the base's problems with the same key. */
  key: string
}

function modelProblems(m: Model, o: { threats: boolean }): Found[] {
  const out: Found[] = lintModel(m).map((p) => {
    const entityId = p.nodeId ?? p.connectorId ?? p.boundaryId ?? p.flowId ?? null
    return { severity: p.severity, code: p.code, message: p.message, entityId, key: `${p.code}|${p.nodeId ?? ''}|${p.connectorId ?? ''}|${p.boundaryId ?? ''}|${p.flowId ?? ''}` }
  })
  if (Object.values(m.flows).some((f) => f.targetMs !== null)) {
    for (const f of flowTargets(m, steadyFrame(m)))
      if (f.over) out.push({ severity: 'warn', code: 'flow-over-target', message: `Flow ${m.flows[f.flowId]?.name ?? f.flowId} takes about ${Math.round(f.totalMs)} ms at normal load, over its ${f.targetMs ?? 0} ms target (modelled).`, entityId: f.flowId, key: `flow-over-target|${f.flowId}` })
  }
  if (o.threats) {
    for (const t of threatsOf(m))
      if (t.decision === null) out.push({ severity: t.severity === 'high' ? 'error' : t.severity === 'medium' ? 'warn' : 'info', code: `threat-${t.kind}`, message: `${t.message} ${t.fix}`, entityId: t.nodeId ?? t.connectorId, key: `threat|${t.key}` })
  }
  return out
}

const ENTITIES: ReadonlySet<string> = new Set(['nodes', 'connectors', 'boundaries', 'flows'])

/** The line each entity starts at in the project file (as Harpoon lays it out), by id. */
function linesById(text: string): (id: string) => number | null {
  const at = new Map<string, number>()
  let list = ''
  text.split('\n').forEach((l, i) => {
    list = /^ {2}"(\w+)":/.exec(l)?.[1] ?? list
    // Teams, repositories and features have ids too, which may read the same.
    if (!ENTITIES.has(list)) return
    const id = /^ {6}"id":\s*"([^"]+)"/.exec(l)?.[1]
    if (id !== undefined && !at.has(id)) at.set(id, i + 1)
  })
  return (id) => at.get(id) ?? null
}

/** The design at a commit; no model when it did not exist there yet, or (`broken` says why) cannot be read. */
async function modelAt(root: string, sha: string): Promise<{ model: Model | null; broken: string | null }> {
  try {
    return { model: (await snapshotAt(root, sha)).model, broken: null }
  } catch (err) {
    if (err instanceof HarpoonError && err.code === 'NOT_FOUND' && !/partial clone/.test(err.message)) return { model: null, broken: null }
    // A branch that repairs the file has to be able to pass.
    if (err instanceof HarpoonError && (err.code === 'VALIDATION' || err.code === 'NEWER_SCHEMA')) return { model: null, broken: err.message }
    throw err
  }
}

export interface CheckOptions {
  /** Compare with this branch or commit. */
  base?: string | null
  threats?: boolean
  /** Where linked repositories are on this machine (by repo id). */
  repoPaths?: Readonly<Record<string, string>>
}

export async function checkProject(root: string, o: CheckOptions = {}): Promise<CheckResult> {
  const { model, texts, repairs } = await readProject(root)
  const repos = await resolveRepos(root, model.meta.repos, o.repoPaths ?? {})
  const threats = o.threats === true
  const found = modelProblems(model, { threats })
  const evidence = await checkEvidence(root, model, repos)
  const lineOf = linesById(texts.project)
  const changes = o.base == null ? null : await branchChanges(root, { base: o.base })
  const { model: before, broken } = changes === null ? { model: null, broken: null } : await modelAt(root, changes.baseSha)

  // As many of each problem as the base has are old; the same wording is matched first.
  const old = new Map<string, string[]>()
  if (before !== null) for (const p of modelProblems(before, { threats })) old.set(p.key, [...(old.get(p.key) ?? []), p.message])
  const known = new Set<Found>()
  for (const exact of [true, false])
    for (const p of found) {
      const left = old.get(p.key)
      const i = known.has(p) || left === undefined ? -1 : exact ? left.indexOf(p.message) : left.length - 1
      if (i < 0) continue
      left?.splice(i, 1)
      known.add(p)
    }
  const problems: CheckProblem[] = found.map((p) => ({ severity: p.severity, code: p.code, message: p.message, entityId: p.entityId, line: p.entityId === null ? null : lineOf(p.entityId), isNew: !known.has(p) }))

  // A link breaks when its file changes, or when it was wrong from the start: old only when neither is this branch's.
  const here = new Set<string | null>([null, ...repos.filter((r) => r.path !== null && resolve(r.path) === resolve(root)).map((r) => r.id)])
  const touched = new Set<string>()
  // A link may name a folder: a change to a file touches every folder it is in.
  for (const f of changes?.files ?? [])
    for (const p of [f.path, ...(f.from !== null ? [f.from] : [])])
      for (let at = p; at !== '.' && at !== '/' && !touched.has(at); at = posix.dirname(at)) touched.add(at)
  const pathOf = (e: Evidence): string => posix.normalize(e.path.replace(/\\/g, '/')).replace(/\/$/, '')
  const isTouched = (e: Evidence): boolean => here.has(e.repo) && (touched.has(pathOf(e)) || (pathOf(e) === '.' && touched.size > 0))
  const keyOf = (owner: EvidenceIssue['owner'], e: Evidence): string => `${owner.kind}:${owner.id}:${owner.featureId ?? ''}:${e.repo ?? ''}:${pathOf(e)}`
  const had = new Set(before === null ? [] : evidenceLinks(before).map((l) => keyOf(l.owner, l.evidence)))
  for (const i of evidence.issues) {
    const isNew = before === null || !had.has(keyOf(i.owner, i.evidence)) || isTouched(i.evidence)
    problems.push({ severity: i.kind === 'missing' || i.kind === 'moved' ? 'warn' : 'info', code: `evidence-${i.kind}`, message: issueText(model, i), entityId: i.owner.id, line: lineOf(i.owner.id), isNew })
  }
  const rank = { error: 0, warn: 1, info: 2 }
  problems.sort((a, b) => Number(b.isNew) - Number(a.isNew) || rank[a.severity] - rank[b.severity])
  return { project: model.meta.name, base: changes?.base ?? null, problems, evidence: { checked: evidence.checked, skipped: evidence.skipped }, repairs: repairs ?? [], baseNote: broken === null ? null : `The design on ${changes?.base ?? 'the base'} could not be read, so every problem counts as new: ${broken}` }
}

export interface ImpactResult {
  model: Model
  base: string
  baseSha: string
  headSha: string
  impact: ChangeImpact
  /** What the branch changes in the design itself (null: nothing to compare, or another repository was read). */
  design: ChangeSummary | null
}

/**
 * What a branch touches. `repo`: read the changes from this linked repository instead of the project folder (the
 * design and the code often live in different ones).
 */
export async function projectImpact(root: string, model: Model, repos: readonly ResolvedRepo[], o: { base?: string | null; repo?: string | null } = {}): Promise<Omit<ImpactResult, 'model'>> {
  const repo = o.repo ?? null
  const cwd = repo === null ? root : repos.find((r) => r.id === repo)?.path
  if (cwd == null) throw new HarpoonError('NOT_FOUND', repo !== null && model.meta.repos.some((r) => r.id === repo) ? `The repository "${repo}" is not on this computer. Set where it is in Project settings → Repositories.` : `The project links no repository "${repo ?? ''}".`)
  let changes: BranchChanges = await branchChanges(cwd, { base: o.base ?? null })
  // The project folder may itself be one of the linked repositories.
  const ids = new Set<string | null>([repo, ...repos.filter((r) => r.path === cwd).map((r) => r.id), ...(cwd === root ? [null] : [])])
  const inFile = new Set(evidenceLinks(model).filter((l) => ids.has(l.evidence.repo) && l.evidence.lines !== null).map((l) => l.evidence.path))
  changes = await withChangedLines(cwd, changes, inFile)
  const decisions = await listCollection(root, 'decisions').catch(() => [])
  const before = cwd === root ? (await modelAt(root, changes.baseSha)).model : null
  const after = before === null ? null : (await modelAt(root, changes.headSha)).model
  return {
    base: changes.base,
    baseSha: changes.baseSha,
    headSha: changes.headSha,
    impact: changeImpact(model, changes.files, ids, decisions),
    design: before === null || after === null ? null : compareModels(before, after),
  }
}
