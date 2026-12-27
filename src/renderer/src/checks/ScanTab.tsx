// Scan files, without AI: what docker-compose, Kubernetes, Terraform, OpenAPI and AsyncAPI files describe that the
// diagram does not have, ticked and added in one undoable step.
import { Plus, ScanSearch } from 'lucide-react'
import { useMemo, useState } from 'react'
import type { Op } from '@shared/model/ops.ts'
import type { Model } from '@shared/model/schema.ts'
import { describeOp } from '../ai/ProposalCard.tsx'
import { Button } from '../components/ui/Button.tsx'
import { useModel } from '../canvas/useScene.ts'
import { edit, toast } from '../state/actions.ts'
import { setUi } from '../state/store.ts'
import { keepOps } from './keepOps.ts'
import { Failed, Group, Intro, Item, RepoPicker, plural, useCheck, useTicks } from './parts.tsx'

/** An op in words; for a part that gains endpoints, how many. */
function rowText(o: Op, m: Model, ops: readonly Op[]): string | null {
  if (o.op === 'updateNode' && o.patch.features !== undefined) {
    const more = o.patch.features.length - (m.nodes[o.id]?.features.length ?? 0)
    return `${m.nodes[o.id]?.name ?? o.id}: ${plural(more, 'new endpoint')}`
  }
  return describeOp(o, m, ops)?.text ?? null
}

export function ScanTab({ readOnly }: { readOnly: boolean }): React.JSX.Element {
  const m = useModel()
  const [repo, setRepo] = useState<string | null>(null)
  const scan = useCheck('checks.scan')
  const off = useTicks()
  const ops = useMemo((): Op[] => scan.value?.ops ?? [], [scan.value])
  const rows = useMemo(() => {
    const all = ops.map((o, i) => ({ i, o, text: rowText(o, m, ops) })).filter((r): r is { i: number; o: Op; text: string } => r.text !== null)
    return [
      { title: 'New parts', list: all.filter((r) => r.o.op === 'addNode') },
      { title: 'New connections', list: all.filter((r) => r.o.op === 'addConnector') },
      { title: 'Added to what is there', list: all.filter((r) => r.o.op !== 'addNode' && r.o.op !== 'addConnector') },
    ].filter((g) => g.list.length > 0)
  }, [ops, m])
  const kept = useMemo(() => keepOps(ops, (i) => !off.on.has(String(i))), [ops, off.on])
  const count = kept.filter((o) => o.op !== 'setLayout').length

  return (
    <div>
      <Intro>
        Reads docker-compose, Kubernetes, Terraform, OpenAPI and AsyncAPI files and lists what they describe that the diagram does not have. It takes seconds and uses no AI, so it finds only what those files say; Import repo in the AI assistant reads the code as well.
      </Intro>
      <div className="flex flex-wrap items-center gap-3">
        <RepoPicker
          value={repo}
          onChange={(r) => {
            setRepo(r)
            scan.clear()
          }}
        />
        <Button size="sm" icon={<ScanSearch />} loading={scan.busy} onClick={() => void scan.run({ repo }).then(() => off.reset([]))}>
          Scan files
        </Button>
      </div>
      <Failed message={scan.error} />
      {scan.value !== null && (
        <>
          <div className="mt-3 flex items-center gap-2 border-t pt-3">
            <p className="flex-1 text-xs">
              {ops.length === 0
                ? scan.value.notes.length === 0
                  ? 'No infrastructure or API files were found.'
                  : 'The diagram already has everything these files describe.'
                : `Found ${plural(scan.value.added, 'new part')}, ${plural(scan.value.links, 'new connection')} and ${plural(scan.value.features, 'new endpoint or message', 'new endpoints and messages')}.`}
            </p>
            {!readOnly && ops.length > 0 && (
              <Button
                size="sm"
                icon={<Plus />}
                disabled={count === 0}
                onClick={() => {
                  if (!edit(kept, { label: 'scan files' })) return
                  toast('Added to the diagram. Undo takes it back.')
                  scan.clear()
                  setUi((ui) => ({ checks: null, view: ui.view === 'split' ? 'split' : 'canvas', fitNonce: ui.fitNonce + 1 }))
                }}
              >
                Add {plural(count, 'change')}
              </Button>
            )}
          </div>
          {rows.map((g) => (
            <Group key={g.title} title={`${g.title} (${g.list.length})`}>
              <ul>
                {g.list.map((r) => (
                  <Item key={r.i} tick={readOnly ? undefined : { on: !off.on.has(String(r.i)), set: () => off.flip(String(r.i)), label: r.text }} detail={r.o.op === 'addNode' ? r.o.node.evidence.map((e) => e.path).join(', ') : r.o.op === 'updateNode' ? r.o.patch.features?.slice(m.nodes[r.o.id]?.features.length ?? 0).map((f) => f.endpoint ?? f.name).join(', ') : undefined}>
                    {r.text}
                  </Item>
                ))}
              </ul>
            </Group>
          ))}
          {scan.value.notes.length > 0 && (
            <details className="mt-4 text-xs">
              <summary className="cursor-default font-semibold">What was read ({scan.value.notes.length})</summary>
              <ul className="mt-1 px-1.5 text-[11px] text-muted-foreground selectable">
                {scan.value.notes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  )
}
