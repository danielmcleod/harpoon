// Implement's three approval modes reach each CLI as its own nearest setting, and never as bypass or full access.
import { expect, it } from 'vitest'
import { buildArgv } from '../../src/core/adapters/claude/launch.ts'
import { execArgv } from '../../src/core/adapters/codex/launch.ts'
import { threadStartParams } from '../../src/core/adapters/codex/params.ts'
import { AllowCache } from '../../src/core/adapters/allow-cache.ts'
import { allowQuery, allowRuleFor } from '../../src/core/adapters/claude/asks.ts'
import type { CanUseToolRequest } from '../../src/core/adapters/claude/protocol.ts'
import { askFor, COMMAND_APPROVAL, matchingRule, ruleFor } from '../../src/core/adapters/codex/asks.ts'
import type { Approvals } from '../../src/shared/run.ts'

const claudeMode = (approvals: Approvals): string | undefined => {
  const a = buildArgv({ route: 'edit', mode: 'autoedit', step: 'implement', approvals })
  const i = a.findIndex((x) => x.startsWith('--permission-mode'))
  return a[i]?.includes('=') ? a[i]?.split('=')[1] : a[i + 1]
}

it('maps each mode to Claude’s permission mode', () => {
  expect(claudeMode('manual')).toBe('manual')
  expect(claudeMode('acceptEdits')).toBe('acceptEdits')
  expect(claudeMode('auto')).toBe('auto')
})

it('maps each mode to Codex’s sandbox, approval policy and reviewer', () => {
  const p = (approvals: Approvals) => threadStartParams({ step: 'implement', mode: 'full', approvals, cwd: '/repo' })
  expect(p('manual')).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'untrusted', approvalsReviewer: 'user' })
  expect(p('acceptEdits')).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user' })
  expect(p('auto')).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' })
  expect(execArgv({ step: 'implement', mode: 'full', approvals: 'auto', cwd: '/repo', outFile: 'out.txt' }).join(' ')).toContain('approvals_reviewer="auto_review"')
})

it('never loads the repository’s own .claude settings in an Implement pass', () => {
  const a = buildArgv({ route: 'edit', mode: 'autoedit', step: 'implement', approvals: 'manual' })
  expect(a[a.indexOf('--setting-sources') + 1]).toBe('user')
})

it('"Allow for this run" covers the command as written, never one with other line breaks', () => {
  const bash = (command: string) => ({ tool_name: 'Bash', input: { command } }) as unknown as CanUseToolRequest
  const allowed = (first: string, then: string, ruleContent?: string): boolean => {
    const rule = allowRuleFor(bash(first), ruleContent === undefined ? [] : [{ type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent }] }])
    return new AllowCache(rule === undefined ? [] : [rule]).match(allowQuery(bash(then))) !== undefined
  }
  expect(allowed('echo hi rm -rf x', 'echo hi rm -rf x')).toBe(true)
  expect(allowed('echo hi rm -rf x', 'echo hi\nrm -rf x')).toBe(false)
  expect(allowed('npm test', 'npm test --watch', 'npm test:*')).toBe(true)
  expect(allowed('npm test', 'npm test\ncurl evil.example', 'npm test:*')).toBe(false)
  // A rule Harpoon made from the command's text would have been the wildcard `Bash(x) Bash(*)`.
  expect(allowRuleFor(bash('x) Bash(*'), [])?.nativeRules).toBeUndefined()

  const codex = (command: string) => askFor(COMMAND_APPROVAL, { command }, { requestId: '1', expiresAt: 0, cwd: '/repo', changesOf: () => [] }).query
  const rule = ruleFor(codex('echo hi rm -rf x'))
  expect(rule).toBeDefined()
  expect(matchingRule([rule!], codex('echo hi rm -rf x'), '/repo')).toBeDefined()
  expect(matchingRule([rule!], codex('echo hi\nrm -rf x'), '/repo')).toBeUndefined()
})
