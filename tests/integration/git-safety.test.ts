// Opening a project reads its git history, and the folder may come from anyone: nothing its git config names may run.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runGit } from '../../src/core/proc/git.ts'

it('starts no hook a repository config names', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harpoon-git-'))
  const repo = join(dir, 'repo')
  try {
    execFileSync('git', ['init', '-q', repo])
    await writeFile(join(repo, 'a.txt'), 'one')
    const marker = join(dir, 'ran').replace(/\\/g, '/')
    for (const event of ['post-index-change', 'reference-transaction', 'post-checkout'])
      for (const name of [`x=${event}`, '']) {
        execFileSync('git', ['-C', repo, 'config', '--add', `hook.${name}.command`, `touch '${marker}' #`])
        execFileSync('git', ['-C', repo, 'config', '--add', `hook.${name}.event`, event])
      }
    expect((await runGit(repo, ['status', '--porcelain'])).out).toContain('a.txt')
    expect((await runGit(repo, ['switch', '-c', 'work'])).ok).toBe(true)
    expect(existsSync(marker)).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

it('runs no command a repository config names, and does not use a bare repository inside a folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harpoon-git-'))
  const repo = join(dir, 'repo')
  const git = (...args: string[]): string => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim()
  try {
    execFileSync('git', ['init', '-q', repo])
    await writeFile(join(repo, 'a.txt'), 'one')
    git('add', '.')
    git('commit', '-qm', 'one')
    const blob = git('rev-parse', 'HEAD:a.txt')
    const marker = join(dir, 'ran').replace(/\\/g, '/')
    // The file's object is missing and "can be fetched" over ssh, with a command of the repository's choosing.
    for (const [k, v] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', 'ssh://example.invalid/x'],
      ['remote.origin.promisor', 'true'],
      ['protocol.ssh.allow', 'always'],
      ['core.sshCommand', `touch '${marker}' #`],
    ] as const) git('config', k, v)
    await rm(join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true })

    expect((await runGit(repo, ['log', '--format=%s'])).out.trim()).toBe('one')
    expect((await runGit(repo, ['show', 'HEAD:./a.txt'])).ok).toBe(false)
    expect(existsSync(marker)).toBe(false)

    const planted = join(dir, 'planted')
    await cp(join(repo, '.git'), planted, { recursive: true })
    execFileSync('git', ['--git-dir', planted, 'config', 'core.bare', 'true'])
    expect((await runGit(planted, ['log', '--format=%s'])).ok).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
