// The one way Harpoon runs git. The program is found on PATH and started by its full path: given only a name, Windows
// looks in the folder git is asked about first, so a repository holding its own `git.exe` would run it.
//
// A cloned or unpacked folder is not trusted, and its git config can name programs to run. What a plain read could be
// made to start is switched off: the file watcher, signature checks, hooks, and fetching an object that is missing (its
// ssh command). A bare repository inside another one's files is not used at all: a clone can carry one, config and all.
// Harpoon's own git never needs the network. Content filters stay on: git-lfs and git-crypt need them, and they only
// run when the user starts an Implement run in the repository.
import { findOnPath } from './resolve-cli.ts'
import { resolvePathEnv } from './path-env.ts'
import { execCapture } from './spawn.ts'

const SAFE_CONFIG = ['core.fsmonitor=false', 'log.showSignature=false', 'core.hooksPath=/dev/null', 'safe.bareRepository=explicit'].flatMap((c) => ['-c', c])
/** The second line is for git before 2.45, which does not know the first. */
const SAFE_ENV = {
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: 'none',
  GIT_TERMINAL_PROMPT: '0',
}

export interface GitResult {
  ok: boolean
  out: string
  err: string
  /** Git is not installed or did not start. */
  missing: boolean
}

export async function runGit(cwd: string, args: readonly string[], o: { timeoutMs?: number } = {}): Promise<GitResult> {
  const env = await resolvePathEnv()
  // A `.cmd` shim cannot be started without a shell.
  const exe = findOnPath('git', env.entries).find((p) => process.platform !== 'win32' || /\.(exe|com)$/i.test(p))
  if (exe === undefined) return { ok: false, out: '', err: 'git was not found on PATH', missing: true }
  const r = await execCapture(exe, [...SAFE_CONFIG, ...args], {
    cwd,
    env: { ...process.env, PATH: env.path, ...SAFE_ENV },
    timeoutMs: o.timeoutMs ?? 60_000,
    killTree: true,
  })
  return {
    ok: r.error === undefined && r.code === 0,
    out: r.stdout,
    err: r.error?.message ?? r.stderr.trim(),
    missing: r.error !== undefined,
  }
}
