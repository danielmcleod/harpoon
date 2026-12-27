// The architecture check, stale evidence and pull request impact, on a real git repository with a branch.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { checkProject, projectImpact } from '../../src/core/checks/check.ts'
import { checkAnnotations, failing, impactMarkdown, impactText } from '../../src/core/checks/report.ts'
import { projectPaths, readProject, serializeModel } from '../../src/core/project/files.ts'
import { mendEvidenceOps } from '../../src/shared/model/evidence.ts'
import { checkEvidence } from '../../src/core/checks/evidence.ts'
import { applyOps } from '../../src/shared/model/ops.ts'
import { ConnectorZ, NodeZ, emptyModel } from '../../src/shared/model/schema.ts'
import type { Model } from '../../src/shared/model/schema.ts'

let root = ''
const git = (...args: string[]): void => {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'ignore' })
}
const put = async (path: string, text: string): Promise<void> => {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), text)
}
async function save(m: Model): Promise<void> {
  const t = serializeModel(m)
  await mkdir(projectPaths(root).dir, { recursive: true })
  await writeFile(projectPaths(root).project, t.project)
  await writeFile(projectPaths(root).layout, t.layout)
}

const ev = (path: string, lines: [number, number] | null = null, snippet: string | null = null) => ({ repo: null, path, lines, snippet })
const compose = (paymentsImage: string): string => `services:\n  orders:\n    image: acme/orders:1\n    ports: ["80:80"]\n  payments:\n    image: ${paymentsImage}\n    ports: ["81:80"]\n`

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'harpoon-checks-'))
  git('init', '-q', '-b', 'main')
  await put('compose.yml', compose('acme/payments:1'))
  await put('services/orders/package.json', '{}\n')
  await put('services/orders/src/cart.ts', 'export const cart = 1\n')
  await put('services/payments/src/charge.ts', 'import x from "x"\n\nexport function charge() {\n  return x\n}\n')
  await put('docs/readme.md', 'hello\n')
  const m = emptyModel({ id: 'shop', name: 'Shop' })
  m.meta.teams = [{ id: 'core', name: 'Core team', contact: null, color: null }]
  m.nodes['web'] = NodeZ.parse({ id: 'web', name: 'Web', kind: 'client' })
  m.nodes['orders'] = NodeZ.parse({ id: 'orders', name: 'Orders', team: 'core', evidence: [ev('compose.yml', [2, 2]), ev('services/orders/package.json')] })
  m.nodes['payments'] = NodeZ.parse({ id: 'payments', name: 'Payments', dataClasses: ['pci'], evidence: [ev('compose.yml', [5, 5]), ev('services/payments/src/charge.ts', [3, 5], 'export function charge() {\n  return x\n}')] })
  m.connectors['a'] = ConnectorZ.parse({ id: 'a', source: 'web', target: 'orders', channelA: { protocol: 'HTTPS', auth: 'OAuth2' } })
  m.connectors['b'] = ConnectorZ.parse({ id: 'b', source: 'orders', target: 'payments', channelA: { protocol: 'gRPC' } })
  await save(m)
  git('add', '-A')
  git('commit', '-q', '-m', 'one')
  git('switch', '-q', '-c', 'work')
  // The branch: payments' image changes in the shared file, its code moves, and the design gains a lost node.
  await put('compose.yml', compose('acme/payments:2'))
  await mkdir(join(root, 'apps/payments/src'), { recursive: true })
  await rename(join(root, 'services/payments/src/charge.ts'), join(root, 'apps/payments/src/charge.ts'))
  await put('apps/payments/src/charge.ts', `// moved\n${await readFile(join(root, 'apps/payments/src/charge.ts'), 'utf8')}`)
  await put('docs/readme.md', 'hello again\n')
  m.nodes['lost'] = NodeZ.parse({ id: 'lost', name: 'Lost' })
  await save(m)
  git('add', '-A')
  git('commit', '-q', '-m', 'two')
}, 60_000)
afterAll(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

describe('architecture checks', () => {
  it('tells what the branch broke from what was already wrong', async () => {
    const r = await checkProject(root, { base: 'main' })
    const fresh = r.problems.filter((p) => p.isNew).map((p) => p.code)
    expect(fresh).toEqual(expect.arrayContaining(['orphan', 'evidence-moved']))
    expect(r.problems.filter((p) => p.code === 'duplex-no-return').every((p) => !p.isNew)).toBe(true)
    expect(failing(r, 'error')).toEqual([])
    expect(failing(r, 'warn').length).toBeGreaterThan(0)
    expect(checkAnnotations(r, { file: '.harpoon/project.json', notes: false })).toMatch(/^::warning file=\.harpoon\/project\.json,line=\d+,title=/m)
    // Without a base every problem counts.
    expect((await checkProject(root)).problems.every((p) => p.isNew)).toBe(true)
  })

  it('finds where moved code went, and mends the link', async () => {
    const { model } = await readProject(root)
    const r = await checkEvidence(root, model, [])
    expect(r.issues).toMatchObject([{ kind: 'moved', to: 'apps/payments/src/charge.ts', toLines: [4, 6], owner: { id: 'payments', index: 1 } }])
    const after = applyOps(model, mendEvidenceOps(model, r.issues)).model
    expect(after.nodes['payments']?.evidence[1]).toMatchObject({ path: 'apps/payments/src/charge.ts', lines: [4, 6] })
    expect((await checkEvidence(root, after, [])).issues).toEqual([])
  })

  it('maps changed files to parts, by line in a shared file', async () => {
    const { model } = await readProject(root)
    const r = await projectImpact(root, model, [], { base: 'main' })
    expect(r.impact.nodes.map((n) => n.id)).toEqual(['payments'])
    expect(r.impact.dependents.sort()).toEqual(['orders', 'web'])
    expect(r.impact.dataClasses).toEqual(['pci'])
    expect(r.impact.teams).toEqual([{ id: 'core', name: 'Core team', owns: 'dependent' }])
    expect(r.impact.unmapped).toEqual(['docs/readme.md'])
    expect(r.design?.nodes).toEqual([{ id: 'lost', kind: 'added', fields: [] }])
    expect(impactMarkdown(model, r)).toContain('**Payments**')
  })

  it('fails a branch that deletes linked code, however the link is written', async () => {
    const { model } = await readProject(root)
    const base = structuredClone(model)
    base.meta.repos = [{ id: 'self', name: 'Self', path: '.', remote: null, role: 'service', defaultBranch: null }]
    Object.assign(base.nodes, { lost: NodeZ.parse({ id: 'lost', name: 'Lost', evidence: [ev('gone'), ev('./gone/dot.ts'), { ...ev('gone/self.ts'), repo: 'self' }] }) })
    git('switch', '-q', '-c', 'before-delete')
    await put('gone/dot.ts', '1\n')
    await put('gone/self.ts', '1\n')
    await save(base)
    git('add', '-A')
    git('commit', '-q', '-m', 'linked')
    git('switch', '-q', '-c', 'delete')
    await rm(join(root, 'gone'), { recursive: true })
    git('add', '-A')
    git('commit', '-q', '-m', 'delete')
    const r = await checkProject(root, { base: 'before-delete' })
    expect(r.problems.filter((p) => p.code === 'evidence-missing').map((p) => p.isNew)).toEqual([true, true, true])

    // A branch that repairs the design can be checked against the broken one.
    git('switch', '-q', '-c', 'broken')
    await writeFile(projectPaths(root).project, '<<<<<<< HEAD\n')
    git('commit', '-q', '-am', 'break')
    git('switch', '-q', '-c', 'repair')
    await save(base)
    git('commit', '-q', '-am', 'repair')
    expect((await checkProject(root, { base: 'broken' })).baseNote).toContain('could not be read')
    git('switch', '-q', 'work')
  }, 60_000)

  it('never prints a command to the CI runner', async () => {
    const { model } = await readProject(root)
    const r = await projectImpact(root, model, [], { base: 'main' })
    const hostile = structuredClone(model)
    Object.assign(hostile.nodes['payments'] ?? {}, { name: '::error::x ##[add-mask]y https://evil.example' })
    expect(impactText(hostile, r)).not.toMatch(/^\s*::|##\[/m)
    expect(impactMarkdown(hostile, r)).not.toContain('https://evil')
  })

  it('refuses a base git could read as an option', async () => {
    for (const base of ['--output=x', 'main..work', 'a b']) await expect(checkProject(root, { base })).rejects.toThrow('not a branch')
  })

  it('exits with a code a pipeline can act on', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, ['src/cli/harpoon.ts', ...args], { encoding: 'utf8' })
    expect(run('check', join(root, 'services'), '--base', 'main').status).toBe(0)
    const strict = run('check', root, '--base', 'main', '--fail-on', 'warn')
    expect(strict.status).toBe(1)
    expect(strict.stdout).toContain('Failed:')
    expect(run('check', root, '--fail-on', 'maybe').status).toBe(2)
  })
})
