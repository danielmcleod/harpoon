// Which files a branch changes, read from git: the commits since it left its base. Only what is committed counts:
// comparing the working tree would run the content filters a repository's own config names. A revision typed by a
// person or a script is checked before git sees it, so it can never be read as an option.
import type { ChangedFile } from '../../shared/model/change-impact.ts'
import { HarpoonError } from '../errors.ts'
import { runGit } from '../proc/git.ts'

const REF = /^[\w@][\w./@{}^~+#-]{0,199}$/
/** Where a branch usually starts, best first. */
const USUAL_BASES = ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']

export interface BranchChanges {
  files: ChangedFile[]
  /** What it was compared with, as given or found. */
  base: string
  /** The commit the branch left its base at. */
  baseSha: string
  headSha: string
}

async function commitOf(cwd: string, ref: string): Promise<string | null> {
  if (!REF.test(ref) || ref.includes('..')) throw new HarpoonError('VALIDATION', `"${ref.slice(0, 80)}" is not a branch, tag or commit name.`)
  const r = await runGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (r.missing) throw new HarpoonError('NOT_FOUND', 'git was not found, so changes cannot be read.')
  const sha = r.out.trim()
  return r.ok && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null
}

/** Branches to compare with, most recent first, and the likely one. */
export async function listBases(cwd: string): Promise<{ refs: string[]; suggested: string | null }> {
  const r = await runGit(cwd, ['for-each-ref', '--sort=-committerdate', '--count=200', '--format=%(refname:short)', 'refs/heads', 'refs/remotes'])
  if (!r.ok) throw new HarpoonError('NOT_FOUND', r.missing ? 'git was not found, so changes cannot be read.' : 'This folder is not in a git repository, so there are no changes to read.')
  const refs = r.out.split('\n').map((l) => l.trim()).filter((l) => REF.test(l) && !l.includes('..'))
  for (const b of USUAL_BASES) if ((await commitOf(cwd, b)) !== null) return { refs, suggested: b }
  return { refs, suggested: refs[0] ?? null }
}

/** Files changed between where `head` left `base` and `head`. Paths are relative to `cwd`, and only those inside it. */
export async function branchChanges(cwd: string, o: { base?: string | null; head?: string | null } = {}): Promise<BranchChanges> {
  const base = o.base ?? (await listBases(cwd)).suggested
  if (base === null) throw new HarpoonError('NOT_FOUND', 'There is no branch to compare with yet.')
  const [from, headSha] = await Promise.all([commitOf(cwd, base), commitOf(cwd, o.head ?? 'HEAD')])
  if (from === null) throw new HarpoonError('NOT_FOUND', `"${base}" is not a commit in this repository. If it exists on the server, fetch it first (in GitHub Actions: actions/checkout with fetch-depth: 0).`)
  if (headSha === null) throw new HarpoonError('NOT_FOUND', o.head != null ? `"${o.head}" is not a commit in this repository.` : 'This repository has no commits yet.')
  const merge = await runGit(cwd, ['merge-base', from, headSha])
  const baseSha = merge.out.trim()
  if (!merge.ok || baseSha === '') throw new HarpoonError('NOT_FOUND', `The point where this branch left ${base} is not in this copy of the repository. Fetch its full history (in GitHub Actions: actions/checkout with fetch-depth: 0).`)
  const names = await runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', '--relative', baseSha, headSha, '--'])
  if (!names.ok) throw new HarpoonError('INTERNAL', `Git could not compare the commits: ${names.err.split('\n')[0] ?? ''}`)
  const files: ChangedFile[] = []
  const parts = names.out.split('\0')
  for (let i = 0; i < parts.length; ) {
    const code = parts[i++]?.trim() ?? ''
    const first = parts[i]
    if (code === '' || first === undefined) break
    i++
    if (code.startsWith('R') || code.startsWith('C')) {
      const to = parts[i++]
      if (to === undefined) break
      files.push(code.startsWith('R') ? { path: to, from: first, status: 'renamed', lines: null } : { path: to, from: null, status: 'added', lines: null })
    } else files.push({ path: first, from: null, status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified', lines: null })
  }
  return { files, base, baseSha, headSha }
}

/** The changed lines of `paths` (in the new version), for files several parts of the diagram share. */
export async function withChangedLines(cwd: string, c: BranchChanges, paths: ReadonlySet<string>): Promise<BranchChanges> {
  const lines = new Map<string, [number, number][]>()
  const wanted = c.files.filter((f) => f.status === 'modified' && paths.has(f.path)).slice(0, 200)
  await Promise.all(
    [0, 1, 2, 3].map(async (lane) => {
      for (const f of wanted.filter((_, i) => i % 4 === lane)) {
        const r = await runGit(cwd, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', '--relative', c.baseSha, c.headSha, '--', f.path])
        if (!r.ok) continue
        const ranges = [...r.out.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)].map((h): [number, number] => {
          const start = Math.max(1, Number(h[1]))
          // Lines only taken out: the change is where they were.
          return [start, start + Math.max(1, Number(h[2] ?? 1)) - 1]
        })
        if (ranges.length > 0) lines.set(f.path, ranges)
      }
    }),
  )
  return { ...c, files: c.files.map((f) => ({ ...f, lines: lines.get(f.path) ?? null })) }
}
