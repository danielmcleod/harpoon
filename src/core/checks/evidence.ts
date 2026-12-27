// Are the diagram's links to code still right? Each evidence file is looked for (inside the project or the linked
// repository it names, never outside), its recorded lines and text compared with what is there now, and a file that is
// gone matched with one of the same name elsewhere in the repository.
import { readFile, stat } from 'node:fs/promises'
import type { ResolvedRepo } from '../../shared/ipc.ts'
import { evidenceLinks } from '../../shared/model/evidence.ts'
import type { EvidenceIssue, EvidenceReport } from '../../shared/model/evidence.ts'
import type { Evidence, Model } from '../../shared/model/schema.ts'
import { runGit } from '../proc/git.ts'
import { confined } from '../project/confine.ts'

/** Larger files are only checked for being there. */
const MAX_READ = 2_000_000
const PARALLEL = 16

interface Text {
  count: number
  /** Lines without indentation, blank ones left out, and where each one is. */
  lines: string[]
  at: number[]
}

const squeeze = (s: string): string => s.trim().replace(/\s+/g, ' ')

function textOf(raw: string): Text {
  const all = raw.split(/\r?\n/)
  const out: Text = { count: raw.endsWith('\n') ? all.length - 1 : all.length, lines: [], at: [] }
  all.forEach((l, i) => {
    const s = squeeze(l)
    if (s === '') return
    out.lines.push(s)
    out.at.push(i + 1)
  })
  return out
}

/** Where recorded text is in a file: the line it starts on, nearest to `near` when it is there more than once. */
function find(t: Text, snippet: string, near: number): number | null {
  const want = snippet.split(/\r?\n/).map(squeeze).filter((l) => l !== '')
  const [first, ...rest] = want
  if (first === undefined) return null
  let best: number | null = null
  for (let i = 0; i < t.lines.length; i++) {
    const line = t.lines[i] ?? ''
    // The first and last recorded lines may be cut short.
    const starts = rest.length === 0 ? line.includes(first) : line.endsWith(first)
    if (!starts || !rest.every((w, k) => (k === rest.length - 1 ? (t.lines[i + 1 + k] ?? '').startsWith(w) : t.lines[i + 1 + k] === w))) continue
    const at = t.at[i] ?? 1
    if (best === null || Math.abs(at - near) < Math.abs(best - near)) best = at
  }
  return best
}

/** Text the diagram does not hold word for word: shortened, or with a secret taken out. */
const EDITED = /\.\.\.|…|redacted|\*{4,}/i
/** Names many folders have: the same name alone does not make it the same file. */
const COMMON = /^(index|main|app|server|mod|lib|utils?|types|config|readme|package|dockerfile|__init__|go|pom|requirements|pyproject|cargo|values|chart|schema|routes|handler)\b/i

const tail = (a: string, b: string): number => {
  const x = a.split('/').reverse()
  const y = b.split('/').reverse()
  let n = 0
  while (n < x.length && n < y.length && x[n] === y[n]) n++
  return n
}

export async function checkEvidence(root: string, m: Model, repos: readonly ResolvedRepo[]): Promise<EvidenceReport> {
  const links = evidenceLinks(m)
  const skipped = new Map<string, number>()
  const baseOf = (repo: string | null): string | null => (repo === null ? root : (repos.find((r) => r.id === repo)?.path ?? null))
  const files = new Map<string, { base: string; path: string; links: { owner: EvidenceIssue['owner']; evidence: Evidence }[] }>()
  let checked = 0
  for (const l of links) {
    const base = baseOf(l.evidence.repo)
    if (base === null) {
      skipped.set(l.evidence.repo ?? '', (skipped.get(l.evidence.repo ?? '') ?? 0) + 1)
      continue
    }
    checked++
    const path = l.evidence.path.replace(/\\/g, '/').replace(/^\.\//, '')
    const key = `${base}\0${path}`
    const f = files.get(key)
    if (f === undefined) files.set(key, { base, path, links: [l] })
    else f.links.push(l)
  }

  // Every file git knows, per folder: read once, and only when something is missing.
  const listings = new Map<string, Promise<string[]>>()
  const listing = (base: string): Promise<string[]> => {
    let l = listings.get(base)
    if (l === undefined) listings.set(base, (l = runGit(base, ['ls-files', '-z']).then((r) => (r.ok ? r.out.split('\0').filter((x) => x !== '') : []))))
    return l
  }
  const read = async (base: string, path: string): Promise<Text | 'large' | 'folder' | null> => {
    try {
      const at = await confined(base, path)
      const st = await stat(at)
      if (st.isDirectory()) return 'folder'
      return st.size > MAX_READ ? 'large' : textOf(await readFile(at, 'utf8'))
    } catch {
      return null
    }
  }
  const newHome = async (base: string, path: string): Promise<string | null> => {
    const name = path.slice(path.lastIndexOf('/') + 1)
    const same = (await listing(base)).filter((f) => f !== path && f.slice(f.lastIndexOf('/') + 1) === name).map((f) => ({ f, n: tail(f, path) })).sort((a, b) => b.n - a.n)
    const [best, second] = same
    if (best === undefined || best.n === second?.n) return null
    return best.n >= 2 || (second === undefined && !COMMON.test(name)) ? best.f : null
  }

  const issues: EvidenceIssue[] = []
  const queue = [...files.values()]
  const work = async (): Promise<void> => {
    for (let f = queue.shift(); f !== undefined; f = queue.shift()) {
      const text = await read(f.base, f.path)
      const to = text === null ? await newHome(f.base, f.path) : null
      const moved = to === null ? null : await read(f.base, to)
      for (const { owner, evidence } of f.links) {
        const add = (kind: EvidenceIssue['kind'], toLines: [number, number] | null = null): void => void issues.push({ owner, evidence, kind, to, toLines })
        const { lines, snippet } = evidence
        const known = snippet !== null && snippet.trim() !== '' && !EDITED.test(snippet) ? snippet : null
        const at = (t: Text): [number, number] | null => {
          const start = known === null ? null : find(t, known, lines?.[0] ?? 1)
          return start === null ? null : [start, Math.min(t.count, start + (lines === null ? 0 : lines[1] - lines[0]))]
        }
        if (text === null) {
          if (to === null) add('missing')
          // Its lines are carried over only when its text shows where they are now.
          else add('moved', lines === null || moved === null || typeof moved === 'string' ? null : at(moved))
          continue
        }
        if (typeof text === 'string') continue
        const now = at(text)
        if (now === null && known !== null) add('changed')
        else if (lines !== null && now !== null && (now[0] > lines[1] || now[1] < lines[0])) add('lines', now)
        else if (lines !== null && now === null && lines[0] > text.count) add('lines')
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, () => work()))
  const order = new Map(links.map((l, i) => [`${l.owner.kind}:${l.owner.id}:${l.owner.featureId ?? ''}:${l.owner.index}`, i]))
  const rank = (i: EvidenceIssue): number => order.get(`${i.owner.kind}:${i.owner.id}:${i.owner.featureId ?? ''}:${i.owner.index}`) ?? 0
  return { checked, skipped: [...skipped].map(([repo, n]) => ({ repo, links: n })), issues: issues.sort((a, b) => rank(a) - rank(b)) }
}
