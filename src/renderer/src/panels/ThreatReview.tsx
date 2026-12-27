// The threat review: weak spots worked out from the diagram, each with what the team decided about it (mitigated some
// other way, planned, or accepted) and why. Fixing the diagram makes a threat go away by itself.
import { CircleAlert, Info, ShieldCheck, Sparkles, TriangleAlert, Undo2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import { THREAT_STATUSES } from '@shared/model/schema.ts'
import type { ThreatDecision } from '@shared/model/schema.ts'
import { decideThreat, threatsOf } from '@shared/model/threats.ts'
import type { Threat } from '@shared/model/threats.ts'
import { Button } from '../components/ui/Button.tsx'
import { cn } from '../lib/cn.ts'
import { edit, select } from '../state/actions.ts'
import { ask } from '../state/ai.ts'
import { useModel } from '../canvas/useScene.ts'
import { reveal } from './ArchitectureTree.tsx'

const ICON = { high: { icon: CircleAlert, cls: 'text-destructive' }, medium: { icon: TriangleAlert, cls: 'text-warning' }, low: { icon: Info, cls: 'text-info' } }
const STATUS: Record<ThreatDecision['status'], { label: string; hint: string }> = {
  mitigated: { label: 'Mitigated', hint: 'Handled in a way the diagram does not show' },
  planned: { label: 'Planned', hint: 'A fix is coming' },
  accepted: { label: 'Accepted', hint: 'A risk the team chooses to live with' },
}

export function useThreats(): Threat[] {
  const model = useModel()
  return useMemo(() => threatsOf(model), [model])
}

export function ThreatReview({ readOnly }: { readOnly: boolean }): React.JSX.Element {
  const model = useModel()
  const threats = useThreats()
  const [deciding, setDeciding] = useState<string | null>(null)
  const open = threats.filter((t) => t.decision === null)
  const decided = threats.filter((t) => t.decision !== null)

  if (threats.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <ShieldCheck className="size-3.5 text-success" /> No weak spots found in what is documented.
      </p>
    )
  }
  const row = (t: Threat): React.JSX.Element => {
    const I = ICON[t.severity]
    return (
      <li key={t.key} className="group rounded-md px-1 py-1 hover:bg-accent/50">
        <div className="flex items-start gap-1.5 text-[11.5px]">
          <I.icon className={cn('mt-0.5 size-3.5 shrink-0', I.cls)} aria-label={`${t.severity} severity`} />
          <button
            type="button"
            className="flex-1 text-left"
            onClick={() => {
              if (t.nodeId !== null) reveal(model, t.nodeId)
              else if (t.connectorId !== null) select({ kind: 'connector', ids: [t.connectorId] })
            }}
          >
            {t.message} <span className="text-muted-foreground">{t.decision === null ? t.fix : ''}</span>
            <span className="block text-[10.5px] text-muted-foreground">
              {t.stride}
              {t.decision !== null && ` · ${STATUS[t.decision.status].label}${t.decision.note !== '' ? `: ${t.decision.note}` : ''}`}
            </span>
          </button>
          {!readOnly &&
            (t.decision === null ? (
              <Button size="sm" variant="ghost" onClick={() => setDeciding(deciding === t.key ? null : t.key)} aria-expanded={deciding === t.key}>
                Decide
              </Button>
            ) : (
              <button type="button" title="Open it again" aria-label={`Open again: ${t.message}`} className="mt-0.5 text-muted-foreground hover:text-foreground" onClick={() => edit([{ op: 'updateMeta', patch: { threatDecisions: decideThreat(model, t.key, null) } }], { label: 'reopen threat' })}>
                <Undo2 className="size-3.5" />
              </button>
            ))}
        </div>
        {deciding === t.key && !readOnly && t.decision === null && <Decide threat={t} onDone={() => setDeciding(null)} />}
      </li>
    )
  }
  return (
    <div className="flex flex-col gap-2">
      {!readOnly && open.length > 0 && (
        <div>
          <Button
            size="sm"
            variant="outline"
            icon={<Sparkles />}
            title="The AI checks the code for what is really in place, records it, and proposes fixes for the rest"
            onClick={() =>
              void ask(
                `Check these weak spots from the threat review. For each, look in the code and infrastructure for a control that is already there (authentication, TLS, rate limiting, audit logging) and record it on the diagram with evidence; where there is none, stage a planned fix. Say which is which.\n${open.map((t) => `- [${t.severity}, ${t.stride}] ${t.message} Suggested: ${t.fix} (${t.nodeId !== null ? `node id ${t.nodeId}` : `connector id ${t.connectorId ?? ''}`})`).join('\n')}`,
                { mode: 'plan' },
              )
            }
          >
            Check the code with AI ({open.length})
          </Button>
        </div>
      )}
      {open.length === 0 ? <p className="text-xs text-muted-foreground">Everything found has been decided on.</p> : <ul className="flex max-h-72 flex-col gap-0.5 overflow-y-auto">{open.map(row)}</ul>}
      {decided.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-default text-muted-foreground">Decided ({decided.length})</summary>
          <ul className="mt-1 flex max-h-56 flex-col gap-0.5 overflow-y-auto">{decided.map(row)}</ul>
        </details>
      )}
    </div>
  )
}

function Decide({ threat, onDone }: { threat: Threat; onDone: () => void }): React.JSX.Element {
  const model = useModel()
  const [note, setNote] = useState('')
  const save = (status: ThreatDecision['status']): void => {
    if (edit([{ op: 'updateMeta', patch: { threatDecisions: decideThreat(model, threat.key, { status, note: note.trim(), at: Date.now() }) } }], { label: `threat ${status}` })) onDone()
  }
  return (
    <div className="mt-1 ml-5 flex flex-col gap-1.5">
      <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} autoFocus placeholder="How or why (optional)" aria-label="How or why" className="h-7 w-full rounded-md border border-input bg-background px-2 text-xs outline-none focus:border-ring" />
      <div className="flex flex-wrap gap-1">
        {THREAT_STATUSES.map((s) => (
          <Button key={s} size="sm" variant="outline" title={STATUS[s].hint} onClick={() => save(s)}>
            {STATUS[s].label}
          </Button>
        ))}
      </div>
    </div>
  )
}
