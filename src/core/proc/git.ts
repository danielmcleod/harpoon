// The one way Harpoon runs git. The program is found on PATH and started by its full path: given only a name, Windows
// looks in the folder git is asked about first, so a repository holding its own `git.exe` would run it. Settings in a
// repository's own config that make git start other programs for a plain read are switched off.
import { findOnPath } from './resolve-cli.ts'
import { resolvePathEnv } from './path-env.ts'
import { execCapture } from './spawn.ts'

const SAFE_CONFIG = ['-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'] as const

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
    env: { ...process.env, PATH: env.path, GIT_TERMINAL_PROMPT: '0' },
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
