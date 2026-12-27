// Links from the diagram to code that no longer hold: the file is gone or moved, the lines are past its end, or the
// recorded text is elsewhere in it. The core reads the files (core/checks/evidence.ts); this is what it reports, and
// the edits that mend it.
import type { Op } from './ops.ts'
import type { Evidence, Model } from './schema.ts'

/** Whose link it is. A feature's is its `codeRef`; the others have a list, and `index` says which one. */
export interface EvidenceOwner {
  kind: 'node' | 'connector' | 'feature'
  id: string
  featureId: string | null
  index: number
}

export interface EvidenceIssue {
  owner: EvidenceOwner
  evidence: Evidence
  /**
   * `missing`: the file is gone; `moved`: gone, and one like it is at `to`; `lines`: the recorded lines are past the
   * end of the file, or their text is now at `toLines`; `changed`: the recorded text is no longer in the file.
   */
  kind: 'missing' | 'moved' | 'lines' | 'changed'
  to: string | null
  toLines: [number, number] | null
}

export interface EvidenceReport {
  /** Links looked at. */
  checked: number
  /** Links into repositories that are not on this computer (by repo id): not looked at. */
  skipped: { repo: string; links: number }[]
  issues: EvidenceIssue[]
}

/** Every link on the diagram, with whose it is. */
export function evidenceLinks(m: Model): { owner: EvidenceOwner; evidence: Evidence }[] {
  const out: { owner: EvidenceOwner; evidence: Evidence }[] = []
  for (const n of Object.values(m.nodes)) {
    if (n.status === 'removed') continue
    n.evidence.forEach((evidence, index) => out.push({ owner: { kind: 'node', id: n.id, featureId: null, index }, evidence }))
    for (const f of n.features) if (f.codeRef !== null) out.push({ owner: { kind: 'feature', id: n.id, featureId: f.id, index: 0 }, evidence: f.codeRef })
  }
  for (const c of Object.values(m.connectors)) if (c.status !== 'removed') c.evidence.forEach((evidence, index) => out.push({ owner: { kind: 'connector', id: c.id, featureId: null, index }, evidence }))
  return out
}

export function ownerLabel(m: Model, o: EvidenceOwner): string {
  if (o.kind === 'connector') {
    const c = m.connectors[o.id]
    return c === undefined ? o.id : `${m.nodes[c.source]?.name ?? c.source} → ${m.nodes[c.target]?.name ?? c.target}`
  }
  const n = m.nodes[o.id]
  const f = o.featureId === null ? undefined : n?.features.find((x) => x.id === o.featureId)
  return `${n?.name ?? o.id}${f !== undefined ? ` › ${f.name}` : ''}`
}

export function issueText(m: Model, i: EvidenceIssue): string {
  const e = i.evidence
  const at = `${e.path}${e.lines !== null ? `:${e.lines[0]}` : ''}`
  const who = ownerLabel(m, i.owner)
  switch (i.kind) {
    case 'missing':
      return `${who}: ${e.path} no longer exists.`
    case 'moved':
      return `${who}: ${e.path} is gone; it looks like it moved to ${i.to ?? '?'}.`
    case 'lines':
      return i.toLines !== null ? `${who}: the code linked at ${at} is now at line ${i.toLines[0]}.` : `${who}: ${at} is past the end of the file.`
    case 'changed':
      return `${who}: the code recorded at ${at} is no longer in that file.`
  }
}

/** Whether the issue can be mended without a person choosing: the new place is known. */
export const canRelink = (i: EvidenceIssue): boolean => i.kind === 'moved' || (i.kind === 'lines' && i.toLines !== null)

/**
 * Edits that mend the issues: a known new place is taken over; any other link is removed. A link that changed since
 * the check is left alone.
 */
export function mendEvidenceOps(m: Model, issues: readonly EvidenceIssue[]): Op[] {
  const same = (a: Evidence | undefined | null, b: Evidence): boolean => a != null && a.repo === b.repo && a.path === b.path && a.lines?.[0] === b.lines?.[0]
  const mended = (i: EvidenceIssue): Evidence | null => {
    if (!canRelink(i)) return null
    // A file that moved keeps its lines only while its text says they are still right.
    return i.kind === 'moved' ? { ...i.evidence, path: i.to ?? i.evidence.path, lines: i.toLines } : { ...i.evidence, lines: i.toLines }
  }
  const lists = new Map<string, EvidenceIssue[]>()
  const refs = new Map<string, EvidenceIssue[]>()
  for (const i of issues) {
    const into = i.owner.kind === 'feature' ? refs : lists
    const key = `${i.owner.kind}:${i.owner.id}`
    into.set(key, [...(into.get(key) ?? []), i])
  }
  const ops: Op[] = []
  for (const of of lists.values()) {
    const o = of[0]?.owner
    const cur = o === undefined ? undefined : o.kind === 'connector' ? m.connectors[o.id]?.evidence : m.nodes[o.id]?.evidence
    if (o === undefined || cur === undefined) continue
    const evidence = cur.flatMap((e, index) => {
      const i = of.find((x) => x.owner.index === index && same(e, x.evidence))
      if (i === undefined) return [e]
      const next = mended(i)
      return next === null ? [] : [next]
    })
    ops.push(o.kind === 'connector' ? { op: 'updateConnector', id: o.id, patch: { evidence } } : { op: 'updateNode', id: o.id, patch: { evidence } })
  }
  for (const of of refs.values()) {
    const id = of[0]?.owner.id ?? ''
    const n = m.nodes[id]
    if (n === undefined) continue
    const features = n.features.map((f) => {
      const i = of.find((x) => x.owner.featureId === f.id && same(f.codeRef, x.evidence))
      return i === undefined ? f : { ...f, codeRef: mended(i) }
    })
    ops.push({ op: 'updateNode', id, patch: { features } })
  }
  return ops
}
