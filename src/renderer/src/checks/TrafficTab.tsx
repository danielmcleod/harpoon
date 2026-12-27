// Real traffic against the diagram: calls the traces show and the diagram does not, connectors that carried nothing,
// and measured numbers for the simulator. The file is read on this computer and only its totals are kept.
import { Activity, FileUp, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { addCallsOps, matchTraffic, measuredOps, rateText } from '@shared/model/traffic.ts'
import type { TrafficMatch } from '@shared/model/traffic.ts'
import { Button } from '../components/ui/Button.tsx'
import { useModel } from '../canvas/useScene.ts'
import { invoke } from '../ipc/client.ts'
import { edit, toast } from '../state/actions.ts'
import { NumberInput } from '../panels/inspector/fields.tsx'
import { Failed, Group, Intro, Item, plural, showConnector, showNode, useCheck, useTicks } from './parts.tsx'

const FORMAT = { otlp: 'OpenTelemetry', jaeger: 'Jaeger', zipkin: 'Zipkin' }
const missKey = (x: TrafficMatch['missing'][number]): string => [x.call.fromKind, x.call.from, x.call.kind, x.call.to, x.call.async ? 1 : 0].join('\0')
/** An end the diagram does not have, with what it is when the name alone could mean the service. */
const newName = (name: string, kind: string): string => (kind === 'service' || kind === 'external' ? name : `the ${name} ${kind}`)
const ms = (v: number): string => `${v >= 10 ? Math.round(v).toLocaleString('en-US') : Number(v.toPrecision(2))} ms`
const pct = (v: number): string => `${Number((v * 100).toPrecision(2))}%`
const lasted = (s: number): string => (s >= 7200 ? `${Math.round(s / 3600)} hours` : s >= 120 ? `${Math.round(s / 60)} minutes` : plural(s, 'second'))

export function TrafficTab({ readOnly }: { readOnly: boolean }): React.JSX.Element {
  const m = useModel()
  const traffic = useCheck('checks.traffic')
  const [file, setFile] = useState<string | null>(null)
  // The share of requests that were traced, in percent.
  const [sampling, setSampling] = useState<number | null>(100)
  const off = useTicks()
  const r = traffic.value
  const match = useMemo(() => (r === null ? null : matchTraffic(m, r)), [m, r])
  const add = match?.missing.filter((x) => !x.unsure && !off.on.has(missKey(x))) ?? []
  const measured = useMemo(() => (match === null ? [] : measuredOps(m, match, (sampling ?? 100) / 100)), [m, match, sampling])
  const matched = match?.services.filter((s) => s.nodeId !== null) ?? []
  const name = (id: string | null, traced: string): string => (id === null ? traced : (m.nodes[id]?.name ?? traced))

  const pick = async (): Promise<void> => {
    const f = await invoke('dialog.pickFile', { title: 'Open a trace file', filters: [{ name: 'Traces (JSON)', extensions: ['json', 'jsonl', 'ndjson'] }] })
    if (!f.ok) return toast(f.error.message, 'error')
    if (f.value === null) return
    setFile(f.value)
    off.reset([])
    await traffic.run({ path: f.value })
  }

  return (
    <div>
      <Intro>
        Open traces from your tracing system to see what really calls what: OpenTelemetry JSON (what the collector&apos;s file exporter writes), or JSON downloaded from Jaeger or Zipkin. The file stays on this computer; only call counts, times and error rates are used.
      </Intro>
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" icon={<FileUp />} loading={traffic.busy} onClick={() => void pick()}>
          Open a trace file…
        </Button>
        {file !== null && <span className="min-w-0 truncate text-xs text-muted-foreground">{file.split(/[\\/]/).pop()}</span>}
      </div>
      <Failed message={traffic.error} />
      {r !== null && match !== null && (
        <>
          <p className="mt-3 border-t pt-3 text-xs">
            {FORMAT[r.format]}: {plural(r.spans, 'span')} over {lasted(r.seconds)}, {plural(r.services.length, 'service')}. {match.known.length} of {plural(match.known.length + match.missing.length, 'call')} {match.known.length === 1 ? 'is' : 'are'} on the diagram.
          </p>
          <Group
            title={`Calls the diagram does not have (${match.missing.length})`}
            action={
              !readOnly &&
              match.missing.length > 0 && (
                <Button size="sm" icon={<Plus />} disabled={add.length === 0} onClick={() => edit(addCallsOps(m, add), { label: 'add calls from traffic' }) && toast('Added to the diagram. Undo takes it back.')}>
                  Add {plural(add.length, 'call')}
                </Button>
              )
            }
          >
            {match.missing.length === 0 ? (
              <p className="px-1.5 text-xs text-muted-foreground">Every traced call is on the diagram.</p>
            ) : (
              <ul>
                {match.missing.map((x) => (
                  <Item
                    key={missKey(x)}
                    tick={readOnly || x.unsure ? undefined : { on: !off.on.has(missKey(x)), set: () => off.flip(missKey(x)), label: `${x.call.from} to ${x.call.to}` }}
                    detail={`${x.call.protocol} · ${rateText(x.call.rps)} · median ${ms(x.call.p50Ms)}${x.call.errorRate > 0 ? ` · ${pct(x.call.errorRate)} fail` : ''}`}
                  >
                    {name(x.from, x.call.from)} → {name(x.to, x.call.to)}
                    {x.unsure ? (
                      <span className="text-muted-foreground"> (several parts have this name: draw this connection yourself)</span>
                    ) : (x.from === null || x.to === null) && <span className="text-muted-foreground"> (new: {[x.from === null ? newName(x.call.from, x.call.fromKind) : null, x.to === null ? newName(x.call.to, x.call.kind) : null].filter((s) => s !== null).join(' and ')})</span>}
                  </Item>
                ))}
              </ul>
            )}
          </Group>
          {match.unseen.length > 0 && (
            <Group title={`On the diagram, but not seen in the traffic (${match.unseen.length})`}>
              <ul>
                {match.unseen.map((id) => (
                  <Item key={id} onOpen={() => showConnector(m, id)}>
                    {name(m.connectors[id]?.source ?? null, id)} → {name(m.connectors[id]?.target ?? null, id)}
                  </Item>
                ))}
              </ul>
              <p className="px-1.5 text-[11px] text-muted-foreground">It may be rare, not traced, or no longer used. Check before removing it.</p>
            </Group>
          )}
          <Group
            title={`Measured services (${match.services.length})`}
            action={
              !readOnly &&
              matched.length > 0 && (
                <>
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground" title="Many tracing setups record only a share of requests. The load is scaled up by it.">
                    Share of requests traced
                    <span className="w-20">
                      <NumberInput value={sampling} min={0.01} max={100} suffix="%" onChange={setSampling} />
                    </span>
                  </span>
                  <Button size="sm" variant="outline" icon={<Activity />} disabled={measured.length === 0 || sampling === null} onClick={() => edit(measured, { label: 'measured numbers' }) && toast('The simulator now uses the measured latency, errors and load. Capacity is not in traces, so it stays as it was.')}>
                    Use in the simulator
                  </Button>
                </>
              )
            }
          >
            <table className="w-full text-left text-xs">
              <thead className="text-[11px] text-muted-foreground">
                <tr>
                  <th className="px-1.5 py-1 font-medium">Service</th>
                  <th className="px-1.5 py-1 font-medium">On the diagram</th>
                  <th className="px-1.5 py-1 text-right font-medium">Requests</th>
                  <th className="px-1.5 py-1 text-right font-medium">Median</th>
                  <th className="px-1.5 py-1 text-right font-medium">99th percentile</th>
                  <th className="px-1.5 py-1 text-right font-medium" title="Failures of its own, not passed on from what it calls">
                    Errors
                  </th>
                </tr>
              </thead>
              <tbody>
                {match.services.map(({ service: s, nodeId }) => (
                  <tr key={s.name} className="border-t">
                    <td className="px-1.5 py-1">{s.name}</td>
                    <td className="px-1.5 py-1">
                      {nodeId === null ? (
                        <span className="text-muted-foreground">not found</span>
                      ) : (
                        <button type="button" className="hover:underline" onClick={() => showNode(m, nodeId)}>
                          {m.nodes[nodeId]?.name}
                        </button>
                      )}
                    </td>
                    <td className="px-1.5 py-1 text-right tabular-nums">{rateText(s.rps)}</td>
                    <td className="px-1.5 py-1 text-right tabular-nums">{ms(s.p50Ms)}</td>
                    <td className="px-1.5 py-1 text-right tabular-nums">{ms(s.p99Ms)}</td>
                    <td className="px-1.5 py-1 text-right tabular-nums">{pct(s.errorRate)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Group>
        </>
      )}
    </div>
  )
}
