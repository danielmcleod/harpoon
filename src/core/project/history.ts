// The project's past, read from git: the commits that changed .harpoon/project.json or layout.json, and the model as
// it was at any of them. Read-only (`git log`, `git show`); nothing is checked out, so the working tree never moves.
import { relative } from 'node:path'
import type { HistoryCommit, ProjectHistory } from '../../shared/ipc.ts'
import type { Model } from '../../shared/model/schema.ts'
import { HarpoonError } from '../errors.ts'
import { runGit } from '../proc/git.ts'
import type { GitResult } from '../proc/git.ts'
import { parseModelWithRepairs, projectPaths } from './files.ts'

/** The most recent commits shown; older history is left out. */
export const HISTORY_LIMIT = 300
const SHA = /^[0-9a-f]{7,40}$/
const FIELD = '\u001f'

const git = (cwd: string, args: string[]): Promise<GitResult> => runGit(cwd, args, { timeoutMs: 30_000 })

/** A project file's path as git wants it in `log -- <path>` and `show <rev>:./<path>`: relative, forward slashes. */
function inRepo(root: string, file: string): string {
  return relative(root, file).split('\\').join('/')
}

/** The commits that changed the project's two files, oldest first. */
export async function listHistory(root: string): Promise<ProjectHistory> {
  const paths = projectPaths(root)
  const inside = await git(root, ['rev-parse', '--is-inside-work-tree'])
  if (inside.missing) return { commits: [], unavailable: 'git was not found, so the history cannot be read.' }
  if (!inside.ok)
    return {
      commits: [],
      // Git refuses a folder another user owns: that is not the same as having no repository.
      unavailable: /dubious ownership/i.test(inside.err)
        ? `Git does not trust this folder, because another user owns it: ${inside.err.split('\n')[0] ?? ''}`
        : 'This project is not in a git repository, so it has no history yet. Commit the .harpoon folder to start one.',
    }
  const log = await git(root, [
    'log',
    '-n',
    String(HISTORY_LIMIT),
    `--format=%H${FIELD}%at${FIELD}%an${FIELD}%s`,
    '--',
    inRepo(root, paths.project),
    inRepo(root, paths.layout),
  ])
  if (!log.ok) {
    // A repository without commits yet simply has no history.
    if (!(await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD'])).ok) return { commits: [], unavailable: null }
    const partial = (await git(root, ['config', '--get-regexp', '^remote\\..*\\.promisor$'])).ok
    return {
      commits: [],
      unavailable: partial
        ? 'This is a partial clone without its older folders, so the history cannot be read. To download it, run in the project folder: git log --stat -- .harpoon'
        : `Git could not read the history: ${log.err.split('\n')[0] ?? ''}`,
    }
  }
  const commits: HistoryCommit[] = []
  for (const line of log.out.split('\n')) {
    const [sha, at, author, ...subject] = line.trim().split(FIELD)
    if (sha === undefined || at === undefined || !SHA.test(sha)) continue
    commits.push({ sha, at: Number(at) * 1000, author: author ?? '', subject: subject.join(FIELD) })
  }
  return { commits: commits.reverse(), unavailable: null }
}

/** A partial clone knows a file's old versions without having them, and Harpoon's git does not download: say how to. */
async function assertDownloaded(root: string, sha: string, file: string): Promise<void> {
  const at = `${sha}:./${inRepo(root, file)}`
  if (!(await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).ok) return
  // Listed in the commit, or in a folder that is missing itself.
  const listed = await git(root, ['ls-tree', sha, inRepo(root, file)])
  if (!listed.ok || listed.out.trim() !== '')
    throw new HarpoonError('NOT_FOUND', `This is a partial clone, and the design as of ${sha.slice(0, 7)} is not on this computer. To download it, run this in ${root}: git show ${at}`)
}

/** The model as committed at `sha` (repaired like any loaded project; `repairs` says what was wrong with it). */
export async function snapshotAt(root: string, sha: string): Promise<{ model: Model; repairs: string[] }> {
  // The revision goes into a git argument: only a plain hash, never anything git could read as an option or a path.
  if (!SHA.test(sha)) throw new HarpoonError('VALIDATION', 'Not a commit hash.')
  const paths = projectPaths(root)
  const project = await git(root, ['show', '--no-textconv', `${sha}:./${inRepo(root, paths.project)}`])
  if (!project.ok) {
    await assertDownloaded(root, sha, paths.project)
    throw new HarpoonError('NOT_FOUND', `The project file is not in commit ${sha.slice(0, 7)}.`)
  }
  // Layouts arrived with the first saved positions: an older commit may have none.
  const layout = await git(root, ['show', '--no-textconv', `${sha}:./${inRepo(root, paths.layout)}`])
  if (!layout.ok) await assertDownloaded(root, sha, paths.layout)
  return parseModelWithRepairs(project.out, layout.ok ? layout.out : null)
}
