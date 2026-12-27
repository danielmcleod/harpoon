// Links from the diagram to code that no longer hold, and mending them: a file or passage that moved is taken over
// at its new place, a dead link is removed, or the AI looks for where the code went.
import { Link2, RefreshCw, Sparkles, Unlink } from 'lucide-react'
import { useEffect } from 'react'
import { canRelink, issueText, mendEvidenceOps } from '@shared/model/evidence.ts'
import type { EvidenceIssue } from '@shared/model/evidence.ts'
import { Button } from '../components/ui/Button.tsx'
import { useModel } from '../canvas/useScene.ts'
import { edit, toast } from '../state/actions.ts'
import { ask } from '../state/ai.ts'
import { getState, setUi } from '../state/store.ts'
import { Failed, Group, Intro, Item, plural, showConnector, showNode, useCheck, useTicks } from './parts.tsx'

/** By what it points at: positions shift when another link of the same part is removed. */
const keyOf = (i: EvidenceIssue): string => [i.owner.kind, i.owner.id, i.owner.featureId ?? '', i.evidence.repo ?? '', i.evidence.path, i.evidence.lines?.[0] ?? ''].join('\0')

export function EvidenceTab({ readOnly }: { readOnly: boolean }): React.JSX.Element {
  const m = useModel()
  const check = useCheck('checks.evidence')
  const { run } = check
  // The ones unticked, so they stay that way when the check runs again.
  const off = useTicks()
  const again = async (): Promise<void> => {
    await run()
  }
  useEffect(() => {
    void run()
  }, [run])

  const r = check.value
  const known = r?.issues.filter(canRelink) ?? []
  const dead = r?.issues.filter((i) => !canRelink(i)) ?? []
  const chosen = (list: EvidenceIssue[]): EvidenceIssue[] => list.filter((i) => !off.on.has(keyOf(i)))
  const mend = async (list: EvidenceIssue[], done: string): Promise<void> => {
    const model = getState().project?.model
    if (model === undefined || !edit(mendEvidenceOps(model, list), { label: 'mend links to code' })) return
    toast(done)
    await again()
  }
  const rows = (list: EvidenceIssue[]): React.JSX.Element => (
    <ul>
      {list.map((i) => (
        <Item
          key={`${keyOf(i)}\0${i.owner.index}`}
          tick={readOnly ? undefined : { on: !off.on.has(keyOf(i)), set: () => off.flip(keyOf(i)), label: issueText(m, i) }}
          onOpen={() => (i.owner.kind === 'connector' ? showConnector(m, i.owner.id) : showNode(m, i.owner.id, i.owner.featureId))}
        >
          {issueText(m, i)}
        </Item>
      ))}
    </ul>
  )

  return (
    <div>
      <Intro>Nodes, connectors and features link to the code that shows they exist. As the code changes, files move and lines shift. This looks at every link, without AI.</Intro>
      <div className="flex items-center gap-3">
        <Button size="sm" variant="outline" icon={<RefreshCw />} loading={check.busy} onClick={() => void again()}>
          Check again
        </Button>
        {r !== null && (
          <p className="text-xs">
            {r.checked === 0 ? 'No links to code to check yet.' : r.issues.length === 0 ? `All ${plural(r.checked, 'link')} hold.` : `${plural(r.issues.length, 'link')} of ${r.checked.toLocaleString('en-US')} no longer ${r.issues.length === 1 ? 'holds' : 'hold'}.`}
          </p>
        )}
      </div>
      <Failed message={check.error} />
      {r !== null && r.skipped.length > 0 && (
        <p className="mt-2 text-xs text-muted-foreground">
          Not checked, because the repository is not on this computer: {r.skipped.map((s) => `${m.meta.repos.find((x) => x.id === s.repo)?.name ?? s.repo} (${plural(s.links, 'link')})`).join(', ')}.
        </p>
      )}
      {known.length > 0 && (
        <Group
          title={`Moved, and found again (${known.length})`}
          action={
            !readOnly && (
              <Button size="sm" icon={<Link2 />} disabled={chosen(known).length === 0} onClick={() => void mend(chosen(known), 'Links updated.')}>
                Update {plural(chosen(known).length, 'link')}
              </Button>
            )
          }
        >
          {rows(known)}
        </Group>
      )}
      {dead.length > 0 && (
        <Group
          title={`Gone or changed (${dead.length})`}
          action={
            !readOnly && (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  icon={<Sparkles />}
                  disabled={chosen(dead).length === 0}
                  title="The AI looks for where this code went, and proposes new links or marks what is gone"
                  onClick={() => {
                    setUi({ checks: null })
                    void ask(`These links from the diagram to code no longer hold. For each, find where the code is now and update the evidence; if the component itself is gone from the code, say so and mark it for retirement instead of guessing:\n${chosen(dead).map((i) => `- ${issueText(m, i)} (${i.owner.kind === 'connector' ? 'connector' : 'node'} id ${i.owner.id})`).join('\n')}`, { mode: 'drift' })
                  }}
                >
                  Find with AI
                </Button>
                <Button size="sm" variant="outline" icon={<Unlink />} disabled={chosen(dead).length === 0} onClick={() => void mend(chosen(dead), 'Links removed. Undo brings them back.')}>
                  Remove {plural(chosen(dead).length, 'link')}
                </Button>
              </>
            )
          }
        >
          {rows(dead)}
        </Group>
      )}
    </div>
  )
}
