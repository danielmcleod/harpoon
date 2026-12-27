// The check and the impact as text for a terminal, Markdown for a pull request comment, and GitHub's annotation
// commands. Names come from project files anyone may have written, so control characters never reach a terminal, and
// nothing in a name can end a table cell, start HTML or notify somebody.
import type { Touched } from '../../shared/model/change-impact.ts'
import { summaryCounts } from '../../shared/model/diff.ts'
import { dataClassLabel } from '../../shared/model/governance.ts'
import { pathLabel } from '../../shared/model/queries.ts'
import type { Severity } from '../../shared/model/lint.ts'
import type { Model } from '../../shared/model/schema.ts'
import type { CheckProblem, CheckResult, ImpactResult } from './check.ts'

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
/**
 * Text for a CI log: a name in it can never be read as a command to the runner (`::add-mask::`, `##[error]`), which
 * GitHub looks for in everything a step prints.
 */
export const logSafe = (s: string): string => s.replace(/:(?=:)/g, ':\u200b').replace(/##(?=\[)/g, '#\u200b#')
/** Text inside Markdown: no HTML, links, formatting, table cells or @mentions of its own. */
const md = (s: string): string => plain(s).replace(/[\\`*_[\]|~#]/g, '\\$&').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/@/g, '@\u200b').replace(/:\/\//g, ':\u200b//').replace(/www\./gi, (w) => `${w.slice(0, 3)}\u200b.`)
const code = (s: string): string => {
  const t = plain(s)
  const ticks = '`'.repeat(Math.max(1, ...[...t.matchAll(/`+/g)].map((x) => x[0].length + 1)))
  return ticks.length === 1 ? `\`${t}\`` : `${ticks} ${t} ${ticks}`
}

export type FailOn = 'error' | 'warn' | 'none'
const RANK: Record<Severity, number> = { error: 0, warn: 1, info: 2 }

/** The problems that fail the check: new ones (all, without a base) at or above the chosen severity. */
export function failing(r: CheckResult, failOn: FailOn): CheckProblem[] {
  return failOn === 'none' ? [] : r.problems.filter((p) => p.isNew && RANK[p.severity] <= RANK[failOn])
}

const LABEL: Record<Severity, string> = { error: 'error', warn: 'warning', info: 'note' }

function skippedText(r: CheckResult): string | null {
  if (r.evidence.skipped.length === 0) return null
  const links = r.evidence.skipped.reduce((a, s) => a + s.links, 0)
  return `${plural(links, 'link')} to code in ${r.evidence.skipped.map((s) => s.repo).join(', ')} not checked: ${r.evidence.skipped.length === 1 ? 'that repository is' : 'those repositories are'} not on this computer.`
}

function headline(r: CheckResult, failOn: FailOn): string {
  const bad = failing(r, failOn).length
  const fresh = r.problems.filter((p) => p.isNew)
  const count = (s: Severity): number => fresh.filter((p) => p.severity === s).length
  const what = [count('error') > 0 ? plural(count('error'), 'error') : '', count('warn') > 0 ? plural(count('warn'), 'warning') : '', count('info') > 0 ? plural(count('info'), 'note') : ''].filter((x) => x !== '').join(', ')
  const known = r.problems.length - fresh.length
  const since = r.base !== null ? ` since ${r.base}` : ''
  return `${bad > 0 ? 'Failed' : 'Passed'}: ${what === '' ? `no ${r.base !== null ? 'new ' : ''}problems${since}` : `${what}${since}`}${known > 0 ? ` (${known} older)` : ''}.`
}

export function checkText(r: CheckResult, o: { failOn: FailOn; notes: boolean; all: boolean }): string {
  const shown = r.problems.filter((p) => (o.all || p.isNew) && (o.notes || p.severity !== 'info'))
  const out = [`Harpoon check: ${plain(r.project)}`, '']
  for (const p of shown) out.push(`  ${LABEL[p.severity].padEnd(7)}  ${plain(p.message)}  [${plain(p.code)}]${p.isNew ? '' : ' (older)'}`)
  if (shown.length > 0) out.push('')
  const hidden = r.problems.filter((p) => p.isNew && p.severity === 'info').length
  if (!o.notes && hidden > 0) out.push(`${plural(hidden, 'note')} not shown (--notes lists them).`)
  if (r.baseNote !== null) out.push(plain(r.baseNote))
  for (const x of r.repairs) out.push(`The project file needed a repair: ${plain(x)}`)
  out.push(`${plural(r.evidence.checked, 'link')} to code checked.`)
  const skipped = skippedText(r)
  if (skipped !== null) out.push(plain(skipped))
  out.push('', plain(headline(r, o.failOn)))
  return logSafe(out.join('\n'))
}

const ICON: Record<Severity, string> = { error: '🔴', warn: '🟡', info: '🔵' }

export function checkMarkdown(r: CheckResult, o: { failOn: FailOn; notes: boolean }): string {
  const fresh = r.problems.filter((p) => p.isNew && (o.notes || p.severity !== 'info'))
  const out = [`### Architecture check: ${md(r.project)}`, '', md(headline(r, o.failOn)), '']
  if (r.baseNote !== null) out.push(md(r.baseNote), '')
  if (fresh.length > 0) {
    out.push('| | Problem | Check |', '|---|---|---|')
    for (const p of fresh.slice(0, 100)) out.push(`| ${ICON[p.severity]} | ${md(p.message)} | ${code(p.code.replace(/\|/g, ' '))} |`)
    if (fresh.length > 100) out.push('', `…and ${fresh.length - 100} more.`)
    out.push('')
  }
  const skipped = skippedText(r)
  if (skipped !== null) out.push(md(skipped), '')
  return out.join('\n')
}

/** GitHub workflow commands: one annotation per new problem, on the entity's line in the project file. */
export function checkAnnotations(r: CheckResult, o: { file: string; notes: boolean }): string {
  const data = (s: string): string => plain(s).replace(/%/g, '%25')
  const prop = (s: string): string => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C')
  const cmd: Record<Severity, string> = { error: 'error', warn: 'warning', info: 'notice' }
  return r.problems
    .filter((p) => p.isNew && (o.notes || p.severity !== 'info'))
    .map((p) => `::${cmd[p.severity]} file=${prop(o.file)}${p.line !== null ? `,line=${p.line}` : ''},title=${prop(`Harpoon: ${p.code}`)}::${data(p.message)}`)
    .join('\n')
}

interface ImpactLines {
  changed: { label: string; files: string[] }[]
  links: string[]
  features: string[]
  dependents: string[]
  teams: string[]
  dependentTeams: string[]
  data: string[]
  flows: string[]
  decisions: string[]
  design: string | null
}

function impactLines(m: Model, r: Omit<ImpactResult, 'model'>): ImpactLines {
  const i = r.impact
  const link = (t: Touched): string => {
    const c = m.connectors[t.id]
    return c === undefined ? t.id : `${m.nodes[c.source]?.name ?? c.source} → ${m.nodes[c.target]?.name ?? c.target}`
  }
  const c = r.design === null ? null : summaryCounts(r.design)
  return {
    changed: i.nodes.map((t) => ({ label: pathLabel(m, t.id), files: t.files })),
    links: i.connectors.map(link),
    features: i.features.map((f) => `${m.nodes[f.nodeId]?.name ?? f.nodeId} › ${m.nodes[f.nodeId]?.features.find((x) => x.id === f.featureId)?.name ?? f.featureId}`),
    dependents: i.dependents.map((id) => m.nodes[id]?.name ?? id),
    teams: i.teams.filter((t) => t.owns === 'changed').map((t) => t.name),
    dependentTeams: i.teams.filter((t) => t.owns === 'dependent').map((t) => t.name),
    data: i.dataClasses.map((d) => dataClassLabel(m.meta, d)),
    flows: i.flows.map((id) => m.flows[id]?.name ?? id),
    decisions: i.decisions.map((d) => `ADR-${String(d.number).padStart(4, '0')} ${d.title}`),
    design: c === null || c.added + c.modified + c.removed === 0 ? null : `${c.added} added, ${c.modified} changed, ${c.removed} removed`,
  }
}

const some = (xs: string[], max: number): string => `${xs.slice(0, max).join(', ')}${xs.length > max ? ` and ${xs.length - max} more` : ''}`

function rowsOf(l: ImpactLines): [string, string[]][] {
  const rows: [string, string[]][] = [
    ['Connections', l.links],
    ['Features', l.features],
    ['Depends on it', l.dependents],
    ['Teams', l.teams],
    ['Teams to tell', l.dependentTeams],
    ['Regulated data', l.data],
    ['Flows', l.flows],
    ['Decisions', l.decisions],
    ['Design', l.design === null ? [] : [l.design]],
  ]
  return rows.filter(([, v]) => v.length > 0)
}

export function impactText(m: Model, r: Omit<ImpactResult, 'model'>): string {
  const l = impactLines(m, r)
  const out = [`Harpoon impact: ${plain(m.meta.name)}, ${plural(r.impact.files, 'changed file')} since ${plain(r.base)}`, '']
  if (l.changed.length === 0) out.push(r.impact.files === 0 ? 'Nothing changed.' : 'None of the changed files belongs to anything on the diagram.')
  for (const c of l.changed) out.push(`  ${plain(c.label)}  (${plain(some(c.files, 3))})`)
  out.push('')
  for (const [k, v] of rowsOf(l)) out.push(`  ${k}: ${plain(some(v, 20))}`)
  if (r.impact.unmapped.length > 0 && l.changed.length > 0) out.push('', `${plural(r.impact.unmapped.length, 'file')} not on the diagram: ${plain(some(r.impact.unmapped, 5))}`)
  return logSafe(out.join('\n').trimEnd())
}

export function impactMarkdown(m: Model, r: Omit<ImpactResult, 'model'>): string {
  const l = impactLines(m, r)
  const out = [`### Architecture impact: ${md(m.meta.name)}`, '']
  if (l.changed.length === 0) out.push(r.impact.files === 0 ? 'Nothing changed.' : 'None of the changed files belongs to anything on the diagram.', '')
  else {
    out.push('| Changed | Files |', '|---|---|')
    for (const c of l.changed.slice(0, 50)) out.push(`| **${md(c.label)}** | ${c.files.slice(0, 3).map((f) => code(f.replace(/\|/g, ' '))).join(', ')}${c.files.length > 3 ? ` and ${c.files.length - 3} more` : ''} |`)
    if (l.changed.length > 50) out.push('', `…and ${l.changed.length - 50} more.`)
    out.push('')
  }
  for (const [k, v] of rowsOf(l)) out.push(`- **${k}:** ${md(some(v, 30))}`)
  if (rowsOf(l).length > 0) out.push('')
  if (r.impact.unmapped.length > 0) out.push('<details>', `<summary>${plural(r.impact.unmapped.length, 'changed file')} not on the diagram</summary>`, '', ...r.impact.unmapped.slice(0, 100).map((f) => `- ${code(f)}`), ...(r.impact.unmapped.length > 100 ? [`- …and ${r.impact.unmapped.length - 100} more`] : []), '', '</details>', '')
  return out.join('\n')
}
