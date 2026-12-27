// Harpoon on the command line: check the architecture (for a pull request to pass or fail on) and see what a branch
// touches. No window and no AI; it only reads. Runs as it is on Node 24 (`node src/cli/harpoon.ts`).
//
// Exit codes: 0 passed, 1 the check failed, 2 it could not run.
import { appendFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { checkProject, projectImpact } from '../core/checks/check.ts'
import { checkAnnotations, checkMarkdown, checkText, failing, impactMarkdown, impactText, logSafe } from '../core/checks/report.ts'
import type { FailOn } from '../core/checks/report.ts'
import { HarpoonError, errorMessage } from '../core/errors.ts'
import { exists, projectPaths, readProject } from '../core/project/files.ts'
import { resolveRepos } from '../core/project/repos.ts'

const HELP = `Harpoon: checks an architecture kept in .harpoon/

  harpoon check [folder]    rules, problems, links to code and latency targets
  harpoon impact [folder]   what this branch's changes touch on the diagram

The folder is the project, or any folder inside it (default: the current one).

Options
  --base <ref>         Compare with this branch or commit. check: only problems
                       added since can fail it. impact: default origin/HEAD or main.
  --format <format>    text (default), markdown, json or github (check only:
                       annotations on the pull request)
  --summary <file>     Also append the Markdown report to this file
  --repo-path <id=dir> Where a linked repository is on this computer (repeatable)

check
  --fail-on <level>    error (default), warn or none
  --threats            Include threats nobody has decided on
  --notes              List notes too, not only errors and warnings
  --all                List problems the base already had too

impact
  --repo <id>          Read the changes from this linked repository

Exit codes: 0 passed, 1 failed, 2 could not run.`

class Usage extends Error {}

/** The same JSON, without anything a CI runner would take for a command. */
const json = (v: unknown): string => JSON.stringify(v, null, 2).replace(/##(?=\[)/g, '#\\u0023')

/** The project folder `from` is in: the nearest one with a `.harpoon/project.json`. */
async function projectRoot(from: string): Promise<string> {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    if (await exists(projectPaths(dir).project)) return dir
    if (dirname(dir) === dir) throw new HarpoonError('NOT_FOUND', `There is no Harpoon project (.harpoon/project.json) in ${resolve(from)} or above it.`)
  }
}

function pick<T extends string>(value: string | undefined, name: string, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback
  if (!(allowed as readonly string[]).includes(value)) throw new Usage(`--${name} takes ${allowed.join(', ')}; got "${value}".`)
  return value as T
}

async function main(argv: string[]): Promise<number> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        base: { type: 'string' },
        format: { type: 'string' },
        summary: { type: 'string' },
        'repo-path': { type: 'string', multiple: true },
        'fail-on': { type: 'string' },
        threats: { type: 'boolean' },
        notes: { type: 'boolean' },
        all: { type: 'boolean' },
        repo: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    })
  } catch (err) {
    throw new Usage(errorMessage(err))
  }
  const { values: v, positionals } = parsed
  const [command, folder = '.', ...extra] = positionals
  if (v.help === true || command === undefined || command === 'help') {
    console.log(HELP)
    return command === undefined && v.help !== true ? 2 : 0
  }
  if (command !== 'check' && command !== 'impact') throw new Usage(`There is no "${command}" command.`)
  if (extra.length > 0) throw new Usage(`Only one folder at a time; got "${extra.join(' ')}" too.`)
  const formats = command === 'check' ? (['text', 'markdown', 'json', 'github'] as const) : (['text', 'markdown', 'json'] as const)
  const format = pick(v.format, 'format', formats, 'text')
  const failOn: FailOn = pick(v['fail-on'], 'fail-on', ['error', 'warn', 'none'] as const, 'error')
  const repoPaths = Object.fromEntries(
    (v['repo-path'] ?? []).map((x) => {
      const at = x.indexOf('=')
      if (at < 1 || at === x.length - 1) throw new Usage(`--repo-path takes <id>=<folder>; got "${x}".`)
      return [x.slice(0, at), resolve(x.slice(at + 1))]
    }),
  )
  // An empty value is what a script passes when it has no base.
  const base = v.base === undefined || v.base === '' ? null : v.base
  const root = await projectRoot(folder)
  const save = async (markdown: string): Promise<void> => {
    if (v.summary !== undefined && v.summary !== '') await appendFile(v.summary, `${markdown}\n`, 'utf8')
  }

  if (command === 'impact') {
    const { model } = await readProject(root)
    const repos = await resolveRepos(root, model.meta.repos, repoPaths)
    const r = await projectImpact(root, model, repos, { base, repo: v.repo ?? null })
    console.log(format === 'json' ? json(r) : format === 'markdown' ? logSafe(impactMarkdown(model, r)) : impactText(model, r))
    await save(impactMarkdown(model, r))
    return 0
  }
  const r = await checkProject(root, { base, threats: v.threats === true, repoPaths })
  const notes = v.notes === true
  const bad = failing(r, failOn).length > 0
  if (format === 'json') console.log(json({ passed: !bad, ...r }))
  else if (format === 'markdown') console.log(logSafe(checkMarkdown(r, { failOn, notes })))
  else {
    if (format === 'github') {
      const file = relative(process.env['GITHUB_WORKSPACE'] ?? process.cwd(), join(root, '.harpoon', 'project.json')).split('\\').join('/')
      const marks = checkAnnotations(r, { file, notes })
      if (marks !== '') console.log(marks)
    }
    console.log(checkText(r, { failOn, notes, all: v.all === true }))
  }
  await save(checkMarkdown(r, { failOn, notes }))
  return bad ? 1 : 0
}

main(process.argv.slice(2)).then(
  (code) => {
    // Not process.exit: a long report to a pipe is still being written.
    process.exitCode = code
  },
  (err: unknown) => {
    console.error(logSafe(err instanceof Usage ? `${err.message}\nRun "harpoon --help" for the options.` : `Harpoon could not run the check: ${errorMessage(err)}`))
    process.exitCode = 2
  },
)
