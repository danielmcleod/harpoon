// What the Code checks tabs share: running a check, picking a repository, and lists that lead to the diagram.
import { useCallback, useEffect, useRef, useState } from 'react'
import { ancestorsOf } from '@shared/model/queries.ts'
import type { Model } from '@shared/model/schema.ts'
import type { Cmd, InvokeArgs, ResolvedRepo, Res } from '@shared/ipc.ts'
import { useModel } from '../canvas/useScene.ts'
import { cn } from '../lib/cn.ts'
import { invoke } from '../ipc/client.ts'
import { reveal } from '../panels/ArchitectureTree.tsx'
import { select } from '../state/actions.ts'
import { getState, setAi, setUi } from '../state/store.ts'

export interface Check<C extends Cmd> {
  value: Res<C> | null
  error: string | null
  busy: boolean
  run: (...args: InvokeArgs<C>) => Promise<Res<C> | null>
  clear: () => void
}

/** A core command run on demand; only the latest run's answer counts. */
export function useCheck<C extends Cmd>(cmd: C): Check<C> {
  const [state, setState] = useState<{ value: Res<C> | null; error: string | null; busy: boolean }>({ value: null, error: null, busy: false })
  const latest = useRef(0)
  const run = useCallback(
    async (...args: InvokeArgs<C>): Promise<Res<C> | null> => {
      const n = ++latest.current
      setState((s) => ({ ...s, busy: true, error: null }))
      const r = await invoke(cmd, ...args)
      if (latest.current !== n) return null
      setState({ value: r.ok ? r.value : null, error: r.ok ? null : r.error.message, busy: false })
      return r.ok ? r.value : null
    },
    [cmd],
  )
  const clear = useCallback(() => {
    latest.current++
    setState({ value: null, error: null, busy: false })
  }, [])
  return { ...state, run, clear }
}

export const SELECT = 'h-7 min-w-0 max-w-64 rounded-md border border-input bg-background px-2 text-xs outline-none focus:border-ring'

/** The project folder (null) or a linked repository that is on this computer. Hidden when there is only the folder. */
export function RepoPicker({ value, onChange }: { value: string | null; onChange: (repo: string | null) => void }): React.JSX.Element | null {
  const refs = useModel().meta.repos
  const [found, setFound] = useState<ResolvedRepo[]>([])
  useEffect(() => {
    void invoke('repo.resolve').then((r) => r.ok && setFound(r.value))
  }, [refs])
  if (refs.length === 0) return null
  return (
    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
      In
      <select className={SELECT} value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}>
        <option value="">Project folder</option>
        {refs.map((r) => {
          const here = found.find((f) => f.id === r.id)?.path != null
          return (
            <option key={r.id} value={r.id} disabled={!here}>
              {r.name}
              {here ? '' : ' (not on this computer)'}
            </option>
          )
        })}
      </select>
    </label>
  )
}

/** Leave the dialog for the diagram, unless a view that shows it is already open. */
function toDiagram(): void {
  const view = getState().ui.view
  setUi({ checks: null, ...(view === 'canvas' || view === 'split' ? {} : { view: 'canvas' as const }) })
}

export function showNode(m: Model, id: string, featureId: string | null = null): void {
  if (m.nodes[id] === undefined) return
  toDiagram()
  reveal(m, id)
  if (featureId !== null) setUi({ featureId })
}

export function showConnector(m: Model, id: string): void {
  const c = m.connectors[id]
  if (c === undefined) return
  toDiagram()
  reveal(m, c.source)
  select({ kind: 'connector', ids: [id] })
}

/** Dim everything else on the diagram, with the containers open that hide what is pointed out. */
export function pointAt(m: Model, nodeIds: string[], note: string): void {
  toDiagram()
  const open = nodeIds.flatMap((id) => ancestorsOf(m, id).map((a) => a.id))
  setAi({ highlight: { runId: null, nodeIds, note } })
  setUi((ui) => ({ focusId: null, expanded: { ...ui.expanded, ...Object.fromEntries(open.map((id) => [id, true as const])) }, fitNonce: ui.fitNonce + 1 }))
}

export function Intro({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <p className="mb-3 max-w-prose text-xs text-muted-foreground">{children}</p>
}

export function Failed({ message }: { message: string | null }): React.JSX.Element | null {
  return message === null ? null : <p className="my-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs selectable">{message}</p>
}

export function Group({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }): React.JSX.Element {
  return (
    <section className="mt-4">
      <div className="mb-1 flex min-h-7 items-center gap-2">
        <h3 className="flex-1 text-xs font-semibold">{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

/** A row that leads somewhere, with room for a tick box before it. */
export function Item({ onOpen, tick, children, detail }: { onOpen?: (() => void) | undefined; tick?: { on: boolean; set: () => void; label: string } | undefined; children: React.ReactNode; detail?: React.ReactNode }): React.JSX.Element {
  return (
    <li className="flex items-start gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-accent/50">
      {tick !== undefined && <input type="checkbox" className="mt-0.5 accent-[var(--primary)]" checked={tick.on} onChange={tick.set} aria-label={tick.label} />}
      <div className="min-w-0 flex-1">
        {onOpen === undefined ? (
          <span>{children}</span>
        ) : (
          <button type="button" onClick={onOpen} className={cn('text-left hover:underline')}>
            {children}
          </button>
        )}
        {detail !== undefined && <div className="truncate text-[11px] text-muted-foreground">{detail}</div>}
      </div>
    </li>
  )
}

/** A set of ticked keys; `flip` toggles one. */
export function useTicks(): { on: ReadonlySet<string>; flip: (key: string) => void; reset: (keys: Iterable<string>) => void } {
  const [on, setOn] = useState<ReadonlySet<string>>(new Set())
  const flip = useCallback((key: string) => setOn((s) => {
    const n = new Set(s)
    if (!n.delete(key)) n.add(key)
    return n
  }), [])
  const reset = useCallback((keys: Iterable<string>) => setOn(new Set(keys)), [])
  return { on, flip, reset }
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
