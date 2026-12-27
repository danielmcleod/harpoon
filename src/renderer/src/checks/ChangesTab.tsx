// What the commits of a branch touch on the diagram: changed parts, what depends on them, whose they are, regulated
// data in reach, flows and decisions; to look at on the diagram or paste into the pull request.
import { ClipboardCopy, Crosshair } from 'lucide-react'
import { useEffect, useState } from 'react'
import { adrNumber } from '@shared/export/adr.ts'
import { dataClassLabel } from '@shared/model/governance.ts'
import { Button } from '../components/ui/Button.tsx'
import { useModel } from '../canvas/useScene.ts'
import { openRecord } from '../records/decide.ts'
import { copyText } from '../state/ai.ts'
import { setUi } from '../state/store.ts'
import { Failed, Group, Intro, Item, RepoPicker, SELECT, plural, pointAt, showConnector, showNode, useCheck } from './parts.tsx'

const some = (files: readonly string[]): string => `${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''}`

export function ChangesTab(): React.JSX.Element {
  const m = useModel()
  const [repo, setRepo] = useState<string | null>(null)
  const [base, setBase] = useState<string | null>(null)
  const bases = useCheck('checks.bases')
  const check = useCheck('checks.impact')
  const { run: listBases } = bases
  const { run: compare, clear } = check

  useEffect(() => {
    let live = true
    clear()
    void listBases({ repo }).then((b) => {
      if (!live || b === null) return
      setBase(b.suggested)
      if (b.suggested !== null) void compare({ repo, base: b.suggested })
    })
    return () => {
      live = false
    }
  }, [repo, listBases, compare, clear])

  const r = check.value
  const i = r?.impact
  const name = (id: string): string => m.nodes[id]?.name ?? id
  const changed = i === undefined ? 0 : i.nodes.length + i.connectors.length
  const design = r?.design == null ? 0 : r.design.nodes.length + r.design.connectors.length + r.design.boundaries.length + r.design.flows.length
  const refs = bases.value === null ? [] : [...new Set([...(bases.value.suggested !== null ? [bases.value.suggested] : []), ...bases.value.refs])]

  return (
    <div>
      <Intro>
        Which parts of the architecture the commits on this branch touch, and who and what is affected. Files are matched through the links to code on each part. Changes you have not committed yet are not included.
      </Intro>
      <div className="flex flex-wrap items-center gap-3">
        <RepoPicker value={repo} onChange={setRepo} />
        {refs.length > 0 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            Compared with
            <select
              className={SELECT}
              value={base ?? ''}
              onChange={(e) => {
                setBase(e.target.value)
                void compare({ repo, base: e.target.value })
              }}
            >
              {refs.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          </label>
        )}
        {(bases.busy || check.busy) && <span className="text-xs text-muted-foreground">Reading git…</span>}
      </div>
      <Failed message={bases.error ?? check.error} />

      {r !== null && i !== undefined && (
        <>
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
            <p className="flex-1 text-xs">
              {i.files === 0 ? `Nothing was committed since ${r.base}.` : `${plural(i.files, 'file')} changed since ${r.base}, touching ${plural(changed, 'part')} of the diagram.`}
              {design > 0 && ` The design itself changed in ${plural(design, 'place')}.`}
            </p>
            {i.nodes.length > 0 && (
              <Button size="sm" variant="outline" icon={<Crosshair />} onClick={() => pointAt(m, [...i.nodes.map((n) => n.id), ...i.dependents], 'Touched by this branch')}>
                Show on the diagram
              </Button>
            )}
            {i.files > 0 && (
              <Button size="sm" variant="outline" icon={<ClipboardCopy />} onClick={() => void copyText(r.markdown, 'The impact summary')} title="Markdown, to paste into the pull request">
                Copy for the pull request
              </Button>
            )}
          </div>
          {changed > 0 && (
            <Group title={`Changed (${changed})`}>
              <ul>
                {i.nodes.map((n) => (
                  <Item key={n.id} onOpen={() => showNode(m, n.id)} detail={some(n.files)}>
                    {name(n.id)}
                  </Item>
                ))}
                {i.connectors.map((c) => (
                  <Item key={c.id} onOpen={() => showConnector(m, c.id)} detail={some(c.files)}>
                    {name(m.connectors[c.id]?.source ?? '')} → {name(m.connectors[c.id]?.target ?? '')}
                  </Item>
                ))}
                {i.features.map((f) => (
                  <Item key={`${f.nodeId}:${f.featureId}`} onOpen={() => showNode(m, f.nodeId, f.featureId)} detail={some(f.files)}>
                    {name(f.nodeId)} › {m.nodes[f.nodeId]?.features.find((x) => x.id === f.featureId)?.name ?? f.featureId}
                  </Item>
                ))}
              </ul>
            </Group>
          )}
          {i.dependents.length > 0 && (
            <Group title={`Depends on what changed (${i.dependents.length})`}>
              <ul>
                {i.dependents.map((id) => (
                  <Item key={id} onOpen={() => showNode(m, id)}>
                    {name(id)}
                  </Item>
                ))}
              </ul>
            </Group>
          )}
          {i.teams.length > 0 && (
            <Group title="Teams to involve">
              <ul>
                {i.teams.map((t) => (
                  <Item key={t.id}>
                    {t.name} <span className="text-muted-foreground">{t.owns === 'changed' ? 'owns what changed' : 'owns something that depends on it'}</span>
                  </Item>
                ))}
              </ul>
            </Group>
          )}
          {i.dataClasses.length > 0 && (
            <Group title="Regulated data in what changed">
              <p className="px-1.5 text-xs">{i.dataClasses.map((d) => dataClassLabel(m.meta, d)).join(', ')}</p>
            </Group>
          )}
          {i.flows.length > 0 && (
            <Group title={`Flows through it (${i.flows.length})`}>
              <p className="px-1.5 text-xs">{i.flows.map((f) => m.flows[f]?.name ?? f).join(', ')}</p>
            </Group>
          )}
          {i.decisions.length > 0 && (
            <Group title={`Decisions about it (${i.decisions.length})`}>
              <ul>
                {i.decisions.map((d) => (
                  <Item
                    key={d.id}
                    onOpen={() => {
                      setUi({ checks: null })
                      openRecord('decision', d.id)
                    }}
                  >
                    {adrNumber(d.number)} {d.title}
                  </Item>
                ))}
              </ul>
            </Group>
          )}
          {i.unmapped.length > 0 && (
            <details className="mt-4 text-xs">
              <summary className="cursor-default font-semibold">{plural(i.unmapped.length, 'changed file')} not on the diagram</summary>
              <ul className="mt-1 px-1.5 font-mono text-[11px] text-muted-foreground selectable">
                {i.unmapped.slice(0, 300).map((f) => (
                  <li key={f}>{f}</li>
                ))}
                {i.unmapped.length > 300 && <li>…and {i.unmapped.length - 300} more</li>}
              </ul>
            </details>
          )}
        </>
      )}
    </div>
  )
}
