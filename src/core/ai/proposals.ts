// Proposals: an AI run's (or later, any) reviewed change set, kept in `.harpoon/proposals/<id>.json` so a plan can
// wait for later. Accepting applies its ops (all, or a chosen subset) to the live model as one undoable step.
import { readdir, readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { EventBus } from '../bus.ts'
import { HarpoonError } from '../errors.ts'
import type { Logger } from '../log.ts'
import { projectPaths } from '../project/files.ts'
import type { ProjectManager } from '../project/manager.ts'
import { writeJsonAtomic } from '../store/atomic.ts'
import { AI_MODES, AI_VENDORS, EFFORTS } from '../../shared/ipc.ts'
import type { Proposal } from '../../shared/ipc.ts'
import { OpZ, parseOps } from '../../shared/model/ops.ts'
import type { Op } from '../../shared/model/ops.ts'
import type { Model } from '../../shared/model/schema.ts'

const ProposalFileZ = z.object({
  id: z.string(),
  runId: z.string(),
  title: z.string(),
  rationale: z.string(),
  risks: z.string().nullable(),
  vendor: z.enum(AI_VENDORS),
  mode: z.enum(AI_MODES),
  prompt: z.string(),
  createdAt: z.number(),
  status: z.enum(['pending', 'accepted', 'discarded']),
  ops: z.array(OpZ),
  source: z.object({ kind: z.enum(['note', 'chat', 'manual']), ref: z.string().nullable(), label: z.string().nullable() }).nullable().default(null),
  option: z
    .object({
      solutionSetId: z.string(),
      key: z.string(),
      summary: z.string().default(''),
      pros: z.array(z.string()).default([]),
      cons: z.array(z.string()).default([]),
      effort: z.enum(EFFORTS).nullable().default(null),
    })
    .nullable()
    .default(null),
})

/** Ids name files in the proposals folder. */
const SAFE_ID = /^[A-Za-z0-9._-]+$/

async function readProposal(file: string): Promise<Proposal> {
  const p = ProposalFileZ.parse(JSON.parse(await readFile(file, 'utf8')))
  // The id names the file it is saved to: one that is not this file's own could point anywhere on the disk.
  if (!SAFE_ID.test(p.id) || `${p.id}.json` !== basename(file)) throw new Error('its id is not its file name')
  return { ...p, ops: parseOps(p.ops) }
}

/**
 * The ops without what only makes sense when `kept` nodes and connectors go: a removal also takes its node out of zones and
 * its connector out of flows, and removes the zones inside it, as separate ops. Kept after all (unticked, or only
 * deprecated), they stay as they were.
 */
export function keepReferences(m: Model, ops: readonly Op[], kept: { nodes: ReadonlySet<string>; connectors: ReadonlySet<string> }): Op[] {
  if (kept.nodes.size === 0 && kept.connectors.size === 0) return [...ops]
  // Puts the kept items `next` dropped back after the item they followed.
  const restore = <T>(prev: readonly T[], next: readonly T[], isKept: (x: T) => boolean, same: (a: T, b: T) => boolean): T[] => {
    const out = [...next]
    prev.forEach((x, i) => {
      if (!isKept(x) || next.some((y) => same(x, y))) return
      let at = 0
      for (let k = i - 1; k >= 0 && at === 0; k--) at = out.findIndex((y) => same(prev[k] as T, y)) + 1
      out.splice(at, 0, x)
    })
    return out
  }
  const inside = (id: string): boolean => {
    const parent = m.boundaries[id]?.parentId ?? null
    return parent !== null && kept.nodes.has(parent)
  }
  return ops.filter((o) => o.op !== 'removeBoundary' || !inside(o.id)).map((o): Op => {
    if (o.op === 'updateBoundary' && o.patch.nodeIds !== undefined) {
      const nodeIds = restore(m.boundaries[o.id]?.nodeIds ?? [], o.patch.nodeIds, (x) => kept.nodes.has(x), (a, b) => a === b)
      return { ...o, patch: { ...o.patch, nodeIds } }
    }
    if (o.op === 'updateFlow' && o.patch.steps !== undefined) {
      const steps = restore(m.flows[o.id]?.steps ?? [], o.patch.steps, (x) => kept.connectors.has(x.connectorId), (a, b) => a.connectorId === b.connectorId && a.direction === b.direction)
      return { ...o, patch: { ...o.patch, steps } }
    }
    return o
  })
}

/** New things become planned (and land in `phase`, when given); removals become deprecations in that phase. */
export function asPlanned(ops: readonly Op[], phase: string | null = null): Op[] {
  const ph = phase === null ? {} : { phase }
  return ops.flatMap((o): Op[] => {
    if (o.op === 'addNode') return [{ ...o, node: { ...o.node, status: 'planned', ...ph, features: o.node.features.map((f) => ({ ...f, status: 'planned' as const, ...ph })) } }]
    if (o.op === 'addConnector') return [{ ...o, connector: { ...o.connector, status: 'planned', ...ph } }]
    if (o.op === 'removeNode') return [{ op: 'updateNode', id: o.id, patch: { status: 'deprecated', ...ph } }]
    if (o.op === 'removeConnector') return [{ op: 'updateConnector', id: o.id, patch: { status: 'deprecated', ...ph } }]
    return [o]
  })
}

export class ProposalStore {
  readonly #items = new Map<string, Proposal>()
  #root: string | null = null
  /** Counts loads, so one that a later load overtook adds nothing. */
  #loads = 0
  #loading: Promise<void> = Promise.resolve()
  readonly #bus: EventBus
  readonly #log: Logger
  readonly #projects: ProjectManager

  constructor(o: { bus: EventBus; log: Logger; projects: ProjectManager }) {
    this.#bus = o.bus
    this.#log = o.log
    this.#projects = o.projects
  }

  /**
   * Load the open project's saved proposals (call after a project opens). Opening another project while this still
   * reads files starts a new load; the overtaken one stops, so its proposals never land in the other project's list.
   */
  load(root: string | null): Promise<void> {
    this.#loading = this.#read(root)
    return this.#loading
  }

  /** The list once the project's proposals have all been read (the window asks for it as soon as a project opens). */
  async loaded(): Promise<Proposal[]> {
    // Another project may be opened while this waits.
    for (let l: Promise<void> | null = null; l !== this.#loading; ) {
      l = this.#loading
      await l
    }
    return this.list()
  }

  async #read(root: string | null): Promise<void> {
    const mine = ++this.#loads
    this.#items.clear()
    this.#root = root
    if (root === null) return
    const dir = projectPaths(root).proposalsDir
    const files = await readdir(dir).catch(() => [] as string[])
    for (const f of files.filter((x) => x.endsWith('.json'))) {
      const p = await readProposal(join(dir, f)).catch((err: unknown) => {
        this.#log.warn('skipping an unreadable proposal', { file: f, err: err instanceof Error ? err.message : String(err) })
        return undefined
      })
      if (mine !== this.#loads) return
      // One saved while this was reading (a run that just ended) is newer than its file.
      if (p !== undefined && !this.#items.has(p.id)) this.#items.set(p.id, p)
    }
  }

  list(): Proposal[] {
    return [...this.#items.values()].sort((a, b) => b.createdAt - a.createdAt)
  }

  get(id: string): Proposal | undefined {
    return this.#items.get(id)
  }

  /**
   * A proposal of the project in `root`, also when that project is not the open one (an AI run asks for its own
   * project's): from the list when it is open, else from its file.
   */
  async find(id: string, root: string): Promise<Proposal | undefined> {
    if (root === this.#root) return this.#items.get(id)
    if (!SAFE_ID.test(id)) return undefined
    return readProposal(join(projectPaths(root).proposalsDir, `${id}.json`)).catch(() => undefined)
  }

  /**
   * Save a proposal. `root`: the project it belongs to (an AI run's own, which may have been closed or swapped for
   * another since the run started); it is then written to that project's folder and shows up when that project is
   * open again, never in the list of the one that happens to be open. Absent: the open project.
   */
  async put(p: Proposal, root?: string): Promise<void> {
    if (!SAFE_ID.test(p.id)) throw new HarpoonError('VALIDATION', 'That proposal id cannot be a file name.')
    if (root !== undefined && root !== this.#root) {
      await writeJsonAtomic(join(projectPaths(root).proposalsDir, `${p.id}.json`), p, { mode: 0o644 })
      return
    }
    this.#items.set(p.id, p)
    this.#bus.emit({ kind: 'proposal', proposal: p })
    if (this.#root !== null) await writeJsonAtomic(join(projectPaths(this.#root).proposalsDir, `${p.id}.json`), p, { mode: 0o644 })
  }

  async accept(id: string, opIndexes?: number[], planned = false, phase: string | null = null): Promise<{ version: number }> {
    const p = this.#items.get(id)
    if (p === undefined) throw new HarpoonError('NOT_FOUND', 'That proposal no longer exists.')
    if (p.status !== 'pending') throw new HarpoonError('CONFLICT', `That proposal was already ${p.status}.`)
    let ops = opIndexes === undefined ? p.ops : opIndexes.map((i) => p.ops[i]).filter((o): o is Op => o !== undefined)
    if (ops.length === 0) throw new HarpoonError('VALIDATION', 'Nothing selected to accept.')
    const project = this.#projects.require()
    // What the proposal removes and this accept does not: left out, or only marked deprecated.
    const going = new Set(planned ? [] : ops)
    const kept = { nodes: new Set<string>(), connectors: new Set<string>() }
    for (const o of p.ops) {
      if (going.has(o)) continue
      if (o.op === 'removeNode') kept.nodes.add(o.id)
      else if (o.op === 'removeConnector') kept.connectors.add(o.id)
    }
    ops = keepReferences(project.model, ops, kept)
    if (planned) ops = asPlanned(ops, phase)
    const r = project.apply(ops, { label: `AI: ${p.title}`, source: 'ai' })
    await this.put({ ...p, status: 'accepted' })
    return r
  }

  async setOption(id: string, option: Proposal['option']): Promise<void> {
    const p = this.#items.get(id)
    if (p === undefined) throw new HarpoonError('NOT_FOUND', 'That proposal no longer exists.')
    await this.put({ ...p, option })
  }

  async discard(id: string): Promise<void> {
    const p = this.#items.get(id)
    if (p === undefined) return
    await this.put({ ...p, status: 'discarded' })
  }
}
