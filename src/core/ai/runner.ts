// AI runs: a conversation with Claude Code or Codex about the open project. Each pass starts the CLI read-only in
// the project folder with Harpoon's MCP server attached (a fresh route and token per run); the agent stages changes
// into the run's draft through the tools; when a pass ends with changes, they become a proposal for review.
// Follow-up messages resume the same CLI session against the same draft.
import { localDay } from '../../shared/dates.ts'
import { withoutNotes } from '../../shared/model/governance.ts'
import { mkdir, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveRepos } from '../project/repos.ts'
import type { RunHandle } from '../adapters/types.ts'
import type { EventBus } from '../bus.ts'
import { HarpoonError } from '../errors.ts'
import type { Logger } from '../log.ts'
import type { ProjectManager } from '../project/manager.ts'
import type { ProjectSession } from '../project/session.ts'
import { diffModels, isEmptySummary, summaryCounts } from '../../shared/model/diff.ts'
import { newRequestId } from '../../shared/ids.ts'
import type { AiActivity, AiRunView, AiSelection, AiStartRequest, AiVendor } from '../../shared/ipc.ts'
import type { NormalizedEvent } from '../../shared/events.ts'
import { Draft, own, switchableDraft } from './draft.ts'
import { testRule } from '../../shared/model/rules.ts'
import { MEETING_TEMPLATE, createEntry, notesIndex, readNote, writeNote } from '../project/notes.ts'
import { checkNotionServer, claudeUserServer, getPublish, logPublish } from '../project/publish.ts'
import { isClaudeAiConnector } from '../adapters/claude/launch.ts'
import { notionSections } from '../export/notion.ts'
import type { NoteDoc } from '../../shared/ipc.ts'
import type { NoteAction, NoteItemKind } from '../../shared/ipc.ts'
import type { DecisionDraft, SolutionsSubmit } from './tools.ts'
import { listCollection, putCollection } from '../project/collections.ts'
import type { AiContext, DecisionRecord, SolutionSet } from '../../shared/ipc.ts'
import type { Model } from '../../shared/model/schema.ts'
import { MCP_SERVER_NAME, MCP_TOKEN_ENV } from './mcp-host.ts'
import type { McpHost, McpRoute } from './mcp-host.ts'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { BUILD_BRIEF, IMPLEMENT_BRIEF, SYSTEM_BRIEF, buildPrompt, defaultRequest, firstPrompt, scopeLine } from './prompts.ts'
import { prepareGit, removeWorktree, slugify, uncommitted } from './git-prep.ts'
import { savePlanFile } from './plans.ts'
import type { AllowRule } from '../../shared/events.ts'
import type { AiImplementRequest, ImplementSettings } from '../../shared/ipc.ts'
import { implementContext } from './implement.ts'
import type { ProposalStore } from './proposals.ts'
import type { Providers } from './providers.ts'
import { registerTools } from './tools.ts'
import type { ToolContext } from './tools.ts'
import { userCodexMcpServers } from './codex-isolation.ts'
import { applySeed } from '../ingest/apply-seed.ts'
import { seedRepository } from '../ingest/seed.ts'
import { checkUserTools } from './user-tools.ts'
import { KEEP_PER_PROJECT } from './conversations.ts'
import type { ConversationStore, SavedConversation } from './conversations.ts'

interface OptionState {
  key: string
  title: string
  approach: string
  draft: Draft
  /** The proposal it was last loaded from or saved to (another comparison's, when it was put together from proposals). */
  proposalId?: string
  /** The draft as it was last loaded or saved: what differs from it is what the agent changed since. */
  saved?: Model
  /** Accepted already: the proposal that holds what was changed after that. */
  laterId?: string
}

interface RunState {
  view: AiRunView
  /** The project it belongs to (conversations are kept per project). */
  projectId: string
  /** Loaded from an earlier session: the next reply sets it up again (draft, options) before running. */
  restored?: boolean
  persistTimer?: ReturnType<typeof setTimeout> | null
  /** The working draft (solutions mode: whichever option is active). */
  draft: Draft
  /** The model the run started from. */
  base: Model
  context: AiContext
  options: OptionState[]
  active: number
  solutions: SolutionsSubmit | null
  decision: DecisionDraft | null
  /** publish mode: the pages written and the changelog. */
  published?: { pages: Record<string, string>; summary: string }
  /** publish mode: the user's Notion MCP server the pass may use. */
  allowServers?: string[]
  /** implement: the plan last saved on the decision. */
  planSaved?: string
  /** implement: the first plan pass's prompt (decision, changes, architecture), for a plan pass started again. */
  planPrompt?: string
  /** When the CLI last said anything (for "no output for N minutes"). */
  lastEventAt?: number
  /** notes mode: what the agent produced. */
  note: { summary?: string; items?: { kind: NoteItemKind; text: string; action: NoteAction }[]; agenda?: string }
  selection: AiSelection
  /**
   * The run's project folder (where the CLI starts). Its notes and records are read from here and its results are
   * saved here, whichever project is open by then.
   */
  cwd: string
  /** The project's repos that are on this machine (the agent may read them all). */
  repos: { id: string; name: string; role: string; path: string }[]
  route: McpRoute | null
  configFile: string | null
  handles: Set<RunHandle>
  /**
   * A job is in flight: from the moment start, send or implement takes the run until its results are saved and its
   * route and config are gone. One at a time; it is not the same as "a CLI is running" (starting, between passes).
   */
  busy: boolean
  /** The in-flight job (quitting waits for it to clean up). */
  job: Promise<void> | null
  /** The user stopped the in-flight job: no further CLI starts, and it ends as cancelled. */
  cancelled: boolean
  /** Harpoon tool calls so far (a pass that makes none never reached the tools). */
  harpoonCalls: number
  sessionId: string | undefined
  submitted: { title: string; rationale: string; risks: string | null } | null
  /** The draft as it was when its proposal was last saved. */
  saved?: Model
  proposalSeq: number
  emitTimer: ReturnType<typeof setTimeout> | null
  draftTimer: ReturnType<typeof setTimeout> | null
  /** Implementing: "Allow for this run" grants, carried into follow-ups. */
  allowRules?: AllowRule[]
  /** Implementing: approval requests decline themselves when nobody answers. */
  askTimers?: Map<string, ReturnType<typeof setTimeout>>
  /** The tools the CLI was last told about (the note goes again only when they change). */
  toolsNoted?: string
}

const ASK_TIMEOUT_MS = 30_000
/** Tools whose finished calls mean a file changed (Claude's names, and Codex's file changes). */
const EDIT_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit|edit)$/
/** Import deep dives: at most this many services, this many CLIs at once. */
const DEEP_DIVE_MAX = 12
const DEEP_DIVE_PARALLEL = 3

export interface AiRunnerDeps {
  providers: Providers
  mcp: McpHost
  bus: EventBus
  log: Logger
  projects: ProjectManager
  proposals: ProposalStore
  runsDir: string
  /** Conversations kept between sessions (per project, on this computer). */
  conversations: ConversationStore
  /** Where this machine keeps a project's repos (repo id → path). */
  localRepoPaths: (projectId: string) => Readonly<Record<string, string>>
  /** The Notion MCP server this machine publishes through (null: none chosen). */
  notionServer: (projectId: string) => string | null
  /** How Implement works on this machine (Settings → AI → Implementing). */
  implementSettings: () => ImplementSettings
  /** "Remember" in the Implement dialog: keep these as this machine's defaults. */
  rememberImplement: (p: Pick<ImplementSettings, 'approvals' | 'git'>) => Promise<void>
}

/** Quitting: how long the jobs get to save and clean up once their CLIs are gone. */
const QUIT_JOBS_WAIT_MS = 2000
/** No output for this long marks a run as quiet ("no output for N minutes"). */
const QUIET_AFTER_MS = 2 * 60_000

/** For the prompt: the user's own tools this conversation has, and what they are for. */
export function toolsNote(mode: string, tools: readonly string[]): string {
  if (mode === 'publish' || tools.length === 0) return ''
  return `

(For this conversation the user also turned on these of their own tools: ${tools.join(', ')}. Use them when the request calls for it, for example to create or update an issue, ticket or page about the plan, acting under the user's account. Put the plan's substance into what you create. Do not use them for anything the user did not ask, and never send secrets or credentials through them. Changes to the architecture still go through Harpoon's tools.)`
}

/** For the prompt: which repos the agent can read and how to cite files in them. */
export function repoBrief(root: string, repos: readonly { id: string; name: string; role: string; path: string }[]): string {
  if (repos.length === 0) return ''
  const lines = repos.map((r) => `- ${r.name} (repo id "${r.id}", ${r.role}): ${r.path}`)
  return `\n\nThis project spans several repositories; read them all (the project folder is ${root}):\n${lines.join('\n')}\nFor evidence from these repositories, set evidence.repo to the repo id and the path relative to that repository.`
}

export class AiRunner {
  readonly #runs = new Map<string, RunState>()
  #external: RunState | null = null
  #externalLastCall: number | null = null
  /** Names each job's own MCP config folder. */
  #jobSeq = 0
  #quitting = false
  /** Conversation saves, one after another. */
  #saves: Promise<void> = Promise.resolve()
  readonly #o: AiRunnerDeps

  constructor(o: AiRunnerDeps) {
    this.#o = o
    // A run whose CLI has gone quiet for a while is flagged (it may be reading a large codebase, or be stuck).
    setInterval(() => this.#watchQuiet(), 15_000).unref()
  }

  #watchQuiet(): void {
    const now = Date.now()
    for (const s of this.#runs.values()) {
      const v = s.view
      if (v.external || (v.status !== 'running' && v.status !== 'starting')) {
        if (v.quietSince !== null) {
          v.quietSince = null
          this.#emit(s, true)
        }
        continue
      }
      const last = s.lastEventAt ?? v.createdAt
      if (v.quietSince === null && now - last > QUIET_AFTER_MS) {
        v.quietSince = last
        this.#emit(s, true)
      }
    }
  }

  /** The open project's conversations, newest first. */
  list(): AiRunView[] {
    const pid = this.#o.projects.session?.model.meta.id
    return [...this.#runs.values()]
      .filter((r) => r.projectId === pid)
      .map((r) => r.view)
      .sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * A project opened: bring back its conversations from earlier sessions (and forget other projects' finished ones).
   * One that was running when Harpoon closed shows as interrupted; replying continues it.
   */
  async loadHistory(): Promise<void> {
    const session = this.#o.projects.session
    if (session === null) return
    const pid = session.model.meta.id
    // A run with a job in flight stays (also while no CLI is running: starting, between passes); it saves its result
    // in its own project.
    // A job may end while this waits, with a save of its own: until nothing is waiting any more.
    for (let saved: Promise<void> | null = null; saved !== this.#saves; ) {
      saved = this.#saves
      await saved
      // Another project was opened meanwhile: its own load does the rest.
      if (this.#o.projects.session !== session) return
      for (const r of this.#runs.values()) if (r.projectId !== pid && r.persistTimer != null) this.#saveNow(r)
    }
    for (const [id, r] of this.#runs) {
      if (r.projectId === pid || r.busy) continue
      this.#forget(r)
      this.#runs.delete(id)
    }
    const saved = await this.#o.conversations.list(pid).catch(() => [])
    const repos = await this.#localRepos(session.root, session.model)
    for (const c of saved.slice(0, KEEP_PER_PROJECT)) {
      if (this.#runs.has(c.view.id)) continue
      // Older saves lack the newer fields.
      const old: Partial<AiRunView> = c.view
      const v: AiRunView = { ...c.view, planPath: old.planPath ?? null, build: old.build ?? null, quietSince: null, waiting: null, asks: [], phase: null, questions: null }
      if (v.status === 'running' || v.status === 'starting') {
        v.status = 'cancelled'
        v.error = 'Interrupted: Harpoon closed while this was running. Reply to continue.'
      }
      const s: RunState = {
        view: v,
        projectId: pid,
        restored: true,
        draft: new Draft(session.model),
        base: session.model,
        context: c.context,
        options: [],
        active: -1,
        solutions: null,
        decision: null,
        note: {},
        selection: c.selection,
        cwd: session.root,
        repos,
        route: null,
        configFile: null,
        handles: new Set(),
        busy: false,
        job: null,
        cancelled: false,
        harpoonCalls: 0,
        sessionId: c.sessionId ?? undefined,
        submitted: null,
        proposalSeq: c.proposalSeq,
        emitTimer: null,
        draftTimer: null,
        ...(v.tools.length > 0 ? { allowServers: v.tools } : {}),
        ...(c.planPrompt !== null ? { planPrompt: c.planPrompt } : {}),
        ...(c.planSaved !== null ? { planSaved: c.planSaved } : {}),
      }
      this.#runs.set(v.id, s)
      this.#o.bus.emit({ kind: 'ai-run', run: structuredClone(v) })
    }
  }

  /** Forget a conversation (here and on disk). A running one must be stopped first. */
  async remove(runId: string): Promise<void> {
    const s = this.#runs.get(runId)
    if (s === undefined) return
    if (s.busy) throw new HarpoonError('CONFLICT', 'Stop the conversation first.')
    this.#forget(s)
    this.#runs.delete(runId)
    await this.#saves
    await this.#o.conversations.remove(s.projectId, runId)
  }

  /** Forget every finished conversation of the open project. */
  async clear(): Promise<void> {
    const pid = this.#o.projects.session?.model.meta.id
    for (const [id, s] of [...this.#runs]) if (s.projectId === pid && !s.busy) await this.remove(id)
  }

  /** A run leaving the list: nothing fires for it later, and outside agents get a new run on their next call. */
  #forget(s: RunState): void {
    if (s.persistTimer != null) clearTimeout(s.persistTimer)
    s.persistTimer = null
    if (this.#external === s) this.#external = null
  }

  /**
   * One job per conversation at a time. Taken before anything is awaited (a second reply, or one sent while the
   * stopped CLI is still going away, is refused), and given back when the job's results are saved.
   */
  #claim(s: RunState): void {
    if (s.busy || s.view.external || s.view.status === 'running' || s.view.status === 'starting') throw new HarpoonError('CONFLICT', 'Wait for the current answer first.')
    if (this.#quitting) throw new HarpoonError('CONFLICT', 'Harpoon is closing.')
    s.busy = true
    s.cancelled = false
  }

  /** A claim given back without a job (the request was refused before one started). */
  #unclaim(s: RunState, err: unknown): void {
    s.busy = false
    s.view.phase = null
    // Refused after it already showed as starting: never left there.
    if (s.view.status === 'starting') {
      s.view.status = 'failed'
      s.view.error = err instanceof Error ? err.message : String(err)
      this.#emit(s, true)
    }
  }

  /**
   * The open project, when it is this run's. The same project opened from another folder (a saved copy) takes the
   * conversation along; another project's conversation is refused.
   */
  async #ownSession(s: RunState): Promise<ProjectSession> {
    const session = this.#o.projects.require()
    if (session.root === s.cwd) return session
    if (session.model.meta.id !== s.projectId) throw new HarpoonError('CONFLICT', 'This conversation belongs to another project. Open that project to continue it.')
    s.cwd = session.root
    s.repos = await this.#localRepos(session.root, session.model)
    return session
  }

  /** The run's project as it is now when it is the open one, else as it was when the run started. */
  #modelOf(s: RunState): Model {
    const open = this.#o.projects.session
    return open !== null && open.root === s.cwd ? open.model : s.base
  }

  /** The project's repos on this machine (the agent may read them all). */
  async #localRepos(root: string, m: Model): Promise<RunState['repos']> {
    const resolved = await resolveRepos(root, m.meta.repos, this.#o.localRepoPaths(m.meta.id)).catch(() => [])
    return resolved.flatMap((r) => {
      const ref = m.meta.repos.find((x) => x.id === r.id)
      return r.path === null || ref === undefined ? [] : [{ id: r.id, name: ref.name, role: ref.role, path: r.path }]
    })
  }

  /** Save a conversation a moment after it changes (outside agents' runs are not kept). */
  #persist(s: RunState): void {
    if (s.view.external || !this.#runs.has(s.view.id)) return
    if (s.persistTimer != null) clearTimeout(s.persistTimer)
    s.persistTimer = setTimeout(() => this.#saveNow(s), 400)
  }

  /** One save at a time: a slow one never lands on top of a newer one, nor after the conversation was deleted. */
  #saveNow(s: RunState): void {
    if (s.persistTimer != null) clearTimeout(s.persistTimer)
    s.persistTimer = null
    this.#saves = this.#saves.then(async () => {
      if (!this.#runs.has(s.view.id)) return
      const c: SavedConversation = {
        version: 1,
        projectId: s.projectId,
        view: s.view,
        sessionId: s.sessionId ?? null,
        context: s.context,
        selection: s.selection,
        planPrompt: s.planPrompt ?? null,
        planSaved: s.planSaved ?? null,
        proposalSeq: s.proposalSeq,
      }
      try {
        await this.#o.conversations.save(c)
        await this.#o.conversations.prune(s.projectId)
      } catch (err) {
        this.#o.log.warn('could not save the conversation', { runId: s.view.id, err: err instanceof Error ? err.message : String(err) })
      }
    })
  }

  async start(req: AiStartRequest, preset?: { plan: string }): Promise<AiRunView> {
    if (this.#quitting) throw new HarpoonError('CONFLICT', 'Harpoon is closing.')
    const session = this.#o.projects.require()
    const meta = session.model.meta
    const resolved = await resolveRepos(session.root, meta.repos, this.#o.localRepoPaths(meta.id))
    // Import: only the repositories the user picked (absent or empty: all of them).
    const picked = req.mode === 'import' && req.context?.repoIds !== undefined && req.context.repoIds.length > 0 ? new Set(req.context.repoIds) : null
    const repos = resolved.flatMap((r) => {
      const ref = meta.repos.find((x) => x.id === r.id)
      if (picked !== null && !picked.has(r.id)) return []
      return r.path === null || ref === undefined ? [] : [{ id: r.id, name: ref.name, role: ref.role, path: r.path }]
    })
    // The user's own tools picked for this conversation (Linear, GitHub…), checked against what the CLI has.
    const tools = req.mode === 'publish' ? [] : await checkUserTools(req.vendor, req.tools ?? []).catch((err: unknown) => {
      throw new HarpoonError('VALIDATION', err instanceof Error ? err.message : String(err))
    })
    const id = newRequestId('ai')
    const state: RunState = {
      projectId: meta.id,
      view: {
        id,
        vendor: req.vendor,
        model: req.model ?? null,
        effort: req.effort ?? null,
        external: false,
        tools,
        plan: null,
        quietSince: null,
        waiting: null,
        planPath: null,
        asks: [],
        build: null,
        mode: req.mode,
        status: 'starting',
        title: req.prompt.trim().split('\n')[0]?.slice(0, 80) || defaultTitle(req.mode),
        createdAt: Date.now(),
        // Started from a button (no typed request): say what was asked, so the conversation reads on its own.
        turns: [{ role: 'user', text: req.prompt.trim() || defaultRequest(req.mode) }],
        activity: [],
        usage: null,
        proposalId: null,
        error: null,
        changeCount: 0,
        phase: null,
        questions: null,
        solutionSetId: req.context?.solutionSetId ?? null,
        decisionId: req.context?.decisionId ?? null,
        options: [],
        activeOption: null,
        suggestions: req.mode === 'scan' ? { summary: '', rules: [], guidelines: [] } : null,
        notePath: req.context?.notePath ?? null,
      },
      draft: new Draft(session.model),
      base: session.model,
      context: req.context ?? {},
      options: [],
      active: -1,
      solutions: null,
      decision: null,
      note: {},
      selection: req.selection,
      cwd: session.root,
      repos,
      route: null,
      configFile: null,
      handles: new Set(),
      busy: false,
      job: null,
      cancelled: false,
      harpoonCalls: 0,
      sessionId: undefined,
      submitted: null,
      proposalSeq: 0,
      emitTimer: null,
      draftTimer: null,
    }
    if (tools.length > 0) state.allowServers = tools
    if (req.mode === 'publish') {
      // Publishing writes outside the machine, so it runs with Claude, whose tools can be limited to Harpoon's and
      // Notion's (Codex can still read the disk through its shell).
      if (req.vendor !== 'claude') throw new HarpoonError('UNSUPPORTED', 'Publishing to Notion runs with Claude Code. Switch the AI panel to Claude Code.')
      const pub = await getPublish(session.root)
      if (pub.notion.pageUrl.trim() === '') throw new HarpoonError('VALIDATION', 'Set the Notion page to publish to first (Project settings → Notion).')
      const server = this.#o.notionServer(meta.id)
      if (server === null || server.trim() === '') throw new HarpoonError('VALIDATION', 'Pick the Notion MCP server your CLI uses (Project settings → Notion).')
      await checkNotionServer(server)
      state.allowServers = [server]
    }
    // Planning the implementation: the decision and the changes it builds on go into the prompt (native plan passes
    // have no Harpoon tools to look them up).
    let planContext = ''
    let planLabel = ''
    if (req.mode === 'implement') {
      const decision = req.context?.decisionId === undefined ? undefined : (await listCollection(session.root, 'decisions')).find((x) => x.id === req.context?.decisionId)
      const chosen = decision?.options.find((x) => x.chosen)?.proposalId ?? null
      const pid = req.context?.proposalId ?? chosen ?? undefined
      const proposal = pid === undefined ? undefined : await this.#o.proposals.find(pid, session.root)
      planContext = implementContext({ model: session.model, context: req.context ?? {}, decision, proposal })
      planLabel = decision !== undefined ? `decision ${String(decision.number).padStart(4, '0')}: ${decision.title}` : proposal !== undefined ? `“${proposal.title}”` : ''
      if (planContext === '' && req.selection.nodeIds.length === 0 && req.prompt.trim() === '') throw new HarpoonError('VALIDATION', 'Pick what to plan: a decision, an accepted proposal, or select the planned parts first.')
    }
    const prompt = firstPrompt({ mode: req.mode, prompt: req.prompt, selection: req.selection, model: session.model }) + planContext + repoBrief(session.root, repos)
    if (req.mode === 'solutions') {
      // One draft per option; with none active, tools read the starting model and writes are refused.
      const idle = new Draft(session.model)
      state.draft = switchableDraft(() => state.options[state.active]?.draft ?? idle)
      if (req.context?.solutionSetId !== undefined) await this.#loadOptions(state, req.context.solutionSetId)
    }
    if (this.#quitting) throw new HarpoonError('CONFLICT', 'Harpoon is closing.')
    // Everything that can refuse the request has run: only now does the conversation exist (listed, shown, saved).
    state.busy = true
    this.#runs.set(id, state)
    try {
      this.#emit(state, true)
      const opening = state.view.turns[0]
      if (opening !== undefined) opening.sent = prompt
      if (req.mode === 'implement') {
        // A reply to a plan run that ended without a plan runs plan mode again, with this context.
        state.planPrompt = prompt
        if (req.prompt.trim() === '' && planLabel !== '') {
          const first = state.view.turns[0]
          if (first !== undefined) first.text = `Plan the implementation of ${planLabel}.`
          state.view.title = `Plan: ${planLabel}`.slice(0, 80)
        }
      }
      const missing = resolved.filter((r) => r.path === null && (picked === null || picked.has(r.id))).map((r) => meta.repos.find((x) => x.id === r.id)?.name ?? r.id)
      if (missing.length > 0) this.#activity(state, 'repos', `Not cloned on this machine, so not read: ${missing.join(', ')} (locate them in Project settings)`, 'failed')
      if (preset !== undefined) {
        // The plan exists already (kept on a decision): the conversation starts with it, ready to implement.
        const v = state.view
        v.plan = preset.plan
        state.planSaved = preset.plan
        v.turns = [{ role: 'user', text: `The implementation plan for ${planLabel || 'this change'}` }, { role: 'assistant', text: preset.plan }]
        v.title = `Implement: ${planLabel || 'plan'}`.slice(0, 80)
        v.status = 'done'
        state.busy = false
        this.#emit(state, true)
        return v
      }
    } catch (err) {
      // Never left "starting" with nothing running.
      state.busy = false
      state.view.status = 'failed'
      state.view.error = err instanceof Error ? err.message : String(err)
      this.#emit(state, true)
      throw err
    }
    this.#launch(state, prompt, false)
    return state.view
  }

  /** Save a conversation's plan, or a decision's, as Markdown in the plans folder; returns the file's path. */
  async savePlan(r: { runId?: string; decisionId?: string }): Promise<{ path: string }> {
    const plansDir = this.#o.implementSettings().plansDir
    if (r.runId !== undefined) {
      const s = this.#runs.get(r.runId)
      if (s === undefined) throw new HarpoonError('NOT_FOUND', 'That conversation is gone.')
      if (s.view.plan === null) throw new HarpoonError('VALIDATION', 'There is no plan to save yet.')
      const path = await savePlanFile({ root: s.cwd, plansDir, title: s.view.title.replace(/^(Plan|Implement):\s*/, ''), markdown: s.view.plan })
      s.view.planPath = path
      this.#emit(s, true)
      return { path }
    }
    const root = this.#o.projects.require().root
    const d = (await listCollection(root, 'decisions')).find((x) => x.id === r.decisionId)
    if (d === undefined) throw new HarpoonError('NOT_FOUND', 'That decision is gone.')
    if (d.implementationPlan.trim() === '') throw new HarpoonError('VALIDATION', 'This decision has no implementation plan yet.')
    return { path: await savePlanFile({ root, plansDir, title: `${String(d.number).padStart(4, '0')} ${d.title}`, markdown: d.implementationPlan }) }
  }

  /**
   * Carry out a plan: the CLI edits a repository (the one picked, or the project folder) with the approvals the user
   * chose, after git is set up as Settings say. Continues the plan's conversation, or starts one for a decision's plan.
   */
  async implement(req: AiImplementRequest): Promise<AiRunView> {
    let s: RunState | undefined
    if (req.runId !== undefined) {
      s = this.#runs.get(req.runId)
      if (s === undefined) throw new HarpoonError('NOT_FOUND', 'That conversation is gone.')
    } else if (req.decisionId !== undefined) {
      const root = this.#o.projects.require().root
      const d = (await listCollection(root, 'decisions')).find((x) => x.id === req.decisionId)
      if (d === undefined) throw new HarpoonError('NOT_FOUND', 'That decision is gone.')
      if (d.implementationPlan.trim() === '') throw new HarpoonError('VALIDATION', 'Plan the implementation first.')
      if (req.vendor === undefined) throw new HarpoonError('VALIDATION', 'Pick Claude Code or Codex.')
      const view = await this.start(
        { vendor: req.vendor, model: req.model ?? null, effort: req.effort ?? null, mode: 'implement', prompt: '', selection: { nodeIds: [], connectorIds: [], focusId: null }, context: { decisionId: d.id } },
        { plan: d.implementationPlan },
      )
      s = this.#runs.get(view.id)
    }
    if (s === undefined) throw new HarpoonError('VALIDATION', 'Say which plan to implement.')
    // Taken before git is prepared: a second click must not start a second CLI in the same repository.
    this.#claim(s)
    const v = s.view
    let prompt: string
    try {
      if (v.plan === null) throw new HarpoonError('VALIDATION', 'There is no plan to implement yet.')
      const session = await this.#ownSession(s)
      await this.#revive(s, session)
      const repo = req.repoId === null ? { name: 'the project folder', path: s.cwd } : s.repos.find((r) => r.id === req.repoId)
      if (repo === undefined) throw new HarpoonError('VALIDATION', 'That repository is not on this machine. Locate it in Project settings → Repositories.')
      const settings = this.#o.implementSettings()
      const prep = await prepareGit({ repo: repo.path, policy: req.git, template: settings.branchTemplate, slug: slugify(v.title.replace(/^(Plan|Implement):\s*/, '')), ...(req.force === true ? { force: true } : {}) })
      if (req.remember === true) await this.#o.rememberImplement({ approvals: req.approvals, git: req.git })
      v.build = { repoName: repo.name, cwd: prep.cwd, repoPath: repo.path, approvals: req.approvals, git: req.git, branch: prep.branch, worktree: prep.worktree, changedFiles: [] }
      // Its own CLI session (edits allowed), with the plan in the first message.
      s.sessionId = undefined
      s.allowRules = []
      v.turns.push({ role: 'user', text: `Implement this plan in ${repo.name}${prep.branch !== null ? ` (branch ${prep.branch})` : ''}.` })
      v.questions = null
      v.status = 'starting'
      v.error = null
      if (prep.worktree !== null) this.#activity(s, 'git', `Working in a new worktree: ${prep.worktree}`, 'ok')
      else if (prep.branch !== null && req.git === 'branch') this.#activity(s, 'git', `Created the branch ${prep.branch}`, 'ok')
      this.#emit(s, true)
      prompt = buildPrompt({ repoName: repo.name, cwd: prep.cwd, git: prep.instruction, plan: v.plan, planPath: v.planPath })
    } catch (err) {
      this.#unclaim(s, err)
      throw err
    }
    this.#launch(s, prompt, false)
    return v
  }

  /** Answer an Implement run's approval request. */
  answer(runId: string, requestId: string, decision: 'allow' | 'allow-session' | 'deny'): void {
    const s = this.#runs.get(runId)
    const h = s === undefined ? undefined : [...s.handles][0]
    if (s === undefined || h === undefined || !s.view.asks.some((a) => a.requestId === requestId)) throw new HarpoonError('NOT_FOUND', 'That request is no longer waiting.')
    this.#answerAsk(s, h, requestId, decision)
  }

  #answerAsk(s: RunState, h: RunHandle, requestId: string, decision: 'allow' | 'allow-session' | 'deny'): void {
    const i = s.view.asks.findIndex((a) => a.requestId === requestId)
    if (i < 0) return
    const [ask] = s.view.asks.splice(i, 1)
    clearTimeout(s.askTimers?.get(requestId))
    s.askTimers?.delete(requestId)
    this.#o.providers.adapter(s.view.vendor).answer(h, requestId, decision)
    if (ask !== undefined) this.#activity(s, 'approval', `${decision === 'deny' ? 'Declined' : decision === 'allow-session' ? 'Allowed for this run' : 'Allowed'}: ${ask.detail.slice(0, 160)}`, decision === 'deny' ? 'failed' : 'ok')
    this.#emit(s, true)
  }

  /** Remove the worktree an Implement run worked in (its branch stays); follow-ups then work in the repository. */
  async removeWorktree(runId: string): Promise<void> {
    const s = this.#runs.get(runId)
    const b = s?.view.build
    if (s === undefined || b === undefined || b === null || b.worktree === null) throw new HarpoonError('NOT_FOUND', 'This conversation has no worktree.')
    if (s.busy) throw new HarpoonError('CONFLICT', 'Stop the conversation first.')
    await removeWorktree(b.repoPath, b.worktree)
    this.#activity(s, 'git', `Removed the worktree ${b.worktree} (the branch ${b.branch ?? ''} stays)`, 'ok')
    b.worktree = null
    b.cwd = b.repoPath
    this.#emit(s, true)
  }

  /**
   * Outside agents (Settings → AI → Outside agents): each MCP request registers the plan tools against one shared run
   * for the open project. Their changes go to a draft like any run's; each submit_proposal saves a proposal to review
   * here and starts a fresh draft from the diagram as it is then.
   */
  registerExternal(server: McpServer): void {
    const session = this.#o.projects.session
    if (session === null) {
      server.registerTool('get_overview', { description: 'The open Harpoon project (none is open right now).' }, () => ({
        isError: true,
        content: [{ type: 'text' as const, text: 'No project is open in Harpoon. Ask the user to open one, then try again.' }],
      }))
      return
    }
    let s = this.#external
    // A run the user stopped or deleted takes no more calls (cancel and remove let go of it).
    if (s === null || s.cwd !== session.root || s.view.status === 'cancelled') s = this.#newExternal(session)
    // Nothing staged yet: follow the diagram as the user edits it.
    else if (s.draft.proposalOps().length === 0 && s.base !== session.model) {
      s.base = session.model
      s.draft = new Draft(session.model)
    }
    this.#externalLastCall = Date.now()
    const run = s
    const ctx = this.#toolContext(run)
    registerTools(server, {
      ...ctx,
      // Whichever draft is current when a tool runs: a submit swaps in a fresh one while other requests are under way.
      draft: switchableDraft(() => run.draft),
      onSubmit: (sub) => void this.#finishExternal(run, sub),
      onAsk: () => {
        throw new HarpoonError('UNSUPPORTED', 'Harpoon cannot pass questions on from outside agents; ask your user directly, then continue.')
      },
    })
  }

  get externalLastCall(): number | null {
    return this.#externalLastCall
  }

  #newExternal(session: ProjectSession): RunState {
    const id = newRequestId('ext')
    const s: RunState = {
      projectId: session.model.meta.id,
      view: {
        id,
        vendor: 'claude',
        model: null,
        effort: null,
        external: true,
        tools: [],
        plan: null,
        quietSince: null,
        waiting: null,
        planPath: null,
        asks: [],
        build: null,
        mode: 'plan',
        status: 'running',
        title: 'Outside agent',
        createdAt: Date.now(),
        turns: [],
        activity: [],
        usage: null,
        proposalId: null,
        error: null,
        changeCount: 0,
        phase: 'Connected over MCP',
        questions: null,
        solutionSetId: null,
        decisionId: null,
        options: [],
        activeOption: null,
        suggestions: null,
        notePath: null,
      },
      draft: new Draft(session.model),
      base: session.model,
      context: {},
      options: [],
      active: -1,
      solutions: null,
      decision: null,
      note: {},
      selection: { nodeIds: [], connectorIds: [], focusId: null },
      cwd: session.root,
      repos: [],
      route: null,
      configFile: null,
      handles: new Set(),
      busy: false,
      job: null,
      cancelled: false,
      harpoonCalls: 0,
      sessionId: undefined,
      submitted: null,
      proposalSeq: 0,
      emitTimer: null,
      draftTimer: null,
    }
    this.#external = s
    this.#runs.set(id, s)
    this.#emit(s, true)
    return s
  }

  /**
   * An outside agent submitted: save the proposal, and start over from the diagram as it is now. The submitted draft is
   * taken and the fresh one put in its place at once, before anything is awaited, so what the agent stages meanwhile
   * goes to its next proposal instead of being dropped with the old draft.
   */
  async #finishExternal(s: RunState, sub: { title: string; rationale: string; risks: string | null }): Promise<void> {
    const draft = s.draft
    const model = this.#modelOf(s)
    s.base = model
    s.draft = new Draft(model)
    s.view.title = sub.title
    s.view.proposalId = null
    try {
      const id = await this.#saveProposal(s, draft, sub)
      if (id !== null) this.#activity(s, 'proposal', `Proposal ready to review: ${sub.title}`, 'ok')
    } catch (err) {
      this.#activity(s, 'proposal', `Could not save the proposal: ${err instanceof Error ? err.message : String(err)}`, 'failed')
    }
    this.#draftChanged(s)
    this.#emit(s, true)
  }

  async send(runId: string, prompt: string, tools?: string[], selection?: AiSelection): Promise<AiRunView> {
    const s = this.#runs.get(runId)
    if (s === undefined) throw new HarpoonError('NOT_FOUND', 'That conversation is gone.')
    // Taken before the first await (checking the tools can take a while): two replies never run side by side.
    this.#claim(s)
    let message: string
    try {
      const session = await this.#ownSession(s)
      await this.#revive(s, session)
      // A follow-up may bring tools the conversation did not have (accept a plan, then "create a Linear issue for it").
      if (tools !== undefined && s.view.mode !== 'publish') {
        const checked = await checkUserTools(s.view.vendor, tools).catch((err: unknown) => {
          throw new HarpoonError('VALIDATION', err instanceof Error ? err.message : String(err))
        })
        s.view.tools = checked
        if (checked.length > 0) s.allowServers = checked
        else delete s.allowServers
      }
      // After an accepted or discarded proposal, follow-ups start from the model as it is now.
      const pid = s.view.proposalId
      const p = pid === null ? undefined : await this.#o.proposals.find(pid, s.cwd)
      if (p !== undefined && p.status !== 'pending' && s.view.mode !== 'solutions') {
        s.draft = new Draft(session.model)
        s.base = session.model
        s.view.proposalId = null
        s.submitted = null
      } else if (s.view.mode !== 'solutions' && s.base !== session.model && s.draft.proposalOps().length === 0) {
        // Nothing staged: follow the diagram as the user edited it.
        s.draft = new Draft(session.model)
        s.base = session.model
      }
      // After a native plan: that pass kept no session, so a follow-up starts a normal pass that carries the plan.
      let carry = ''
      if (s.view.mode === 'implement' && s.view.plan !== null && s.sessionId === undefined) {
        carry = `The implementation plan you wrote earlier in this conversation:

${s.view.plan}

The user follows up: `
      } else if (s.view.mode === 'implement' && s.view.plan === null && s.planPrompt !== undefined) {
        // No plan yet: plan mode runs again with the original request and what the user adds.
        carry = `${s.planPrompt}

The user adds: `
      }
      // What the user selected since: this message's context (the conversation already knows the earlier one).
      const scope = selection === undefined ? '' : scopeLine(selection, session.model)
      message = carry + prompt.trim() + (scope !== '' ? `\n\n(${scope})` : '')
      s.view.turns.push({ role: 'user', text: prompt.trim(), ...(message !== prompt.trim() ? { sent: message } : {}) })
      s.view.questions = null
      s.view.status = 'starting'
      s.view.error = null
      this.#emit(s, true)
    } catch (err) {
      this.#unclaim(s, err)
      throw err
    }
    // Solutions: say which options exist, so "change B" lands on the right draft.
    const reminder =
      s.view.mode === 'solutions' && s.options.length > 0
        ? `

(Options so far: ${s.options.map((o) => `${o.key} "${o.title}"`).join(', ')}. Use select_option before editing one, then submit_solutions again.)`
        : ''
    this.#launch(s, message + reminder, s.sessionId !== undefined)
    return s.view
  }

  /**
   * A conversation from an earlier session: a fresh draft from the diagram as it is now (its proposal, if still
   * pending, stays as it was), the comparison's options again, and the project folder and repos as they are now.
   */
  async #revive(s: RunState, session: ProjectSession): Promise<void> {
    if (s.restored !== true) return
    s.restored = false
    s.draft = new Draft(session.model)
    s.base = session.model
    s.view.proposalId = null
    s.cwd = session.root
    s.repos = await this.#localRepos(session.root, session.model)
    if (s.view.mode === 'solutions' && s.view.solutionSetId !== null) {
      await this.#loadOptions(s, s.view.solutionSetId)
      s.draft = switchableDraft(() => s.options[s.active]?.draft ?? new Draft(session.model))
    }
  }

  /**
   * Stop a conversation's job. It stays busy ("Stopping…") until the CLI is really gone and the job has saved what it
   * had and cleaned up; only then does it show as cancelled and take a reply. Also works while no CLI is running yet
   * (starting, an import between passes): the job sees the flag and starts nothing more.
   */
  cancel(runId: string): void {
    const s = this.#runs.get(runId)
    if (s === undefined) return
    if (s.view.external) {
      // Outside agents: this run takes no more calls; their next one starts a new run from the diagram as it is.
      if (this.#external === s) this.#external = null
      if (s.view.status === 'cancelled') return
      s.view.status = 'cancelled'
      s.view.phase = null
      this.#emit(s, true)
      return
    }
    if (!s.busy || s.cancelled) return
    s.cancelled = true
    for (const h of s.handles) void this.#o.providers.adapter(s.view.vendor).stop(h, 'user')
    s.view.phase = 'Stopping…'
    this.#emit(s, true)
  }

  /**
   * Quitting: no new jobs, every CLI is stopped at once and side by side (the adapters kill the process tree without a
   * graceful step, so it fits the few seconds the app has), then each job closes its route and removes its MCP config.
   */
  async shutdown(): Promise<void> {
    this.#quitting = true
    const stops: Promise<unknown>[] = []
    const jobs: Promise<void>[] = []
    for (const s of this.#runs.values()) {
      if (!s.busy) continue
      s.cancelled = true
      for (const h of s.handles) stops.push(this.#o.providers.adapter(s.view.vendor).stop(h, 'shutdown').catch(() => undefined))
      if (s.job !== null) jobs.push(s.job)
    }
    await Promise.all(stops)
    // A job that is not waiting on a CLI (still probing, scanning a repository) may take longer than the app has.
    await Promise.race([Promise.all(jobs), delay(QUIT_JOBS_WAIT_MS, undefined, { ref: false })])
    for (const s of this.#runs.values()) {
      // Its MCP config can hold the keys of the user's own servers: it never stays behind.
      if (s.route !== null && s.configFile !== null) await this.#closeRoute(s, { route: s.route, dir: dirname(s.configFile) })
    }
    // What changed in the last moment is still waiting to be saved.
    for (const s of this.#runs.values()) if (s.persistTimer != null) this.#saveNow(s)
    await this.#saves
  }

  /** Start the claimed run's job. */
  #launch(s: RunState, prompt: string, resume: boolean): void {
    s.job = this.#job(s, prompt, resume).catch((err: unknown) => {
      // #job reports its own failures on the run; this is only for a bug in its clean-up. Never left "working".
      s.view.status = 'failed'
      s.view.error = err instanceof Error ? err.message : String(err)
      s.view.phase = null
      s.busy = false
      s.job = null
      this.#o.log.error('ai job crashed', { runId: s.view.id, err: s.view.error })
      this.#emit(s, true)
    })
  }

  /** One job: open the run's MCP route, run its pass(es), then turn the draft into a proposal. */
  async #job(s: RunState, prompt: string, resume: boolean): Promise<void> {
    const v = s.view
    let opened: { route: McpRoute; dir: string } | null = null
    let failed = false
    try {
      opened = await this.#openRoute(s)
      // Stopped while it was starting: nothing is launched.
      if (this.#stopped(s)) return
      if (v.mode === 'import' && !resume) await this.#importJob(s, prompt)
      else if (v.build !== null) {
        v.phase = `Implementing in ${v.build.repoName}`
        await this.#runPass(s, { prompt, resume, quiet: false, label: null, build: true })
        await this.#afterBuild(s)
      } else if (v.mode === 'implement' && v.plan === null && !resume) {
        // The CLI's own plan mode writes the plan (Claude Code's plan mode, Codex's plan collaboration mode).
        v.phase = 'Planning in the CLI’s plan mode'
        await this.#runPass(s, { prompt, resume: false, quiet: false, label: null, native: true })
      } else {
        v.phase = null
        await this.#runPass(s, { prompt, resume, quiet: false, label: null })
      }
    } catch (err) {
      failed = true
      v.error = err instanceof Error ? err.message : String(err)
      this.#o.log.warn('ai job failed', { runId: v.id, err: v.error })
    } finally {
      // This job's own route and config, never a later job's.
      if (opened !== null) await this.#closeRoute(s, opened)
      const last = v.turns.at(-1)
      if (last?.role === 'assistant' && last.text.trim() === '') v.turns.pop()
      // Saving the result can fail (a file, a stale note); report it on the run, never as an unhandled error.
      try {
        await this.#finish(s)
      } catch (err) {
        failed = true
        v.error = `Could not save the result: ${err instanceof Error ? err.message : String(err)}`
        this.#o.log.warn('ai finish failed', { runId: v.id, err: v.error })
      }
      // Only now does it stop showing as working: the window sends a waiting reply the moment it does, and the run is
      // free to take it (the claim is given back before the window hears).
      v.phase = null
      v.status = failed ? 'failed' : s.cancelled ? 'cancelled' : v.error !== null ? 'failed' : 'done'
      s.busy = false
      s.job = null
      this.#emit(s, true)
    }
  }

  /** What the MCP tools may do for a run: read and stage into its draft, and report back to it. */
  #toolContext(s: RunState): ToolContext {
    const v = s.view
    return {
      draft: s.draft,
      mode: v.mode,
      ...(s.context.noteTask !== undefined ? { noteTask: s.context.noteTask } : {}),
      readNote: async (path) => {
        const n = await readNote(s.cwd, path)
        return { path: n.path, title: n.meta.title, date: n.meta.date, body: n.body }
      },
      readRecord: async (kind, id) => (await listCollection(s.cwd, kind === 'decision' ? 'decisions' : 'solutions')).find((x) => x.id === id),
      options: () => ({ keys: s.options.map((o) => ({ key: o.key, title: o.title })), active: s.options[s.active]?.key ?? null }),
      onBeginOption: (title, approach) => {
        const key = String.fromCharCode(65 + s.options.length)
        s.options.push({ key, title, approach, draft: new Draft(s.base) })
        s.active = s.options.length - 1
        this.#syncOptions(s)
        return key
      },
      onSelectOption: (key) => {
        const i = s.options.findIndex((o) => o.key === key)
        if (i < 0) throw new HarpoonError('VALIDATION', `No option ${key}; the options are ${s.options.map((o) => o.key).join(', ') || 'none yet'}.`)
        s.active = i
        this.#syncOptions(s)
        this.#draftChanged(s)
      },
      onSubmitSolutions: (sub) => {
        s.solutions = sub
        for (const o of sub.options) {
          const opt = s.options.find((x) => x.key === o.key)
          if (opt !== undefined && o.title !== undefined && o.title.trim() !== '') opt.title = o.title
        }
        v.title = sub.problem.split('\n')[0]?.slice(0, 80) ?? v.title
        this.#syncOptions(s)
      },
      onSuggestRule: (rule, rationale, evidence) => {
        const res = testRule(s.base, rule)
        const violations = res.violations.map((x) => ({ id: x.id, name: own(s.base.nodes, x.id)?.name ?? x.message }))
        const sug = v.suggestions
        if (sug !== null) {
          sug.rules = [...sug.rules.filter((x) => x.rule.id !== rule.id), { rule, rationale, evidence, applies: res.applies, violations }]
          this.#emit(s, true)
        }
        return { applies: res.applies, violations }
      },
      onSuggestGuideline: (g) => {
        if (v.suggestions === null) return
        v.suggestions.guidelines = [...v.suggestions.guidelines.filter((x) => x.title !== g.title), g]
        this.#emit(s, true)
      },
      onSubmitScan: (summary) => {
        if (v.suggestions !== null) v.suggestions.summary = summary
        v.title = 'Pattern scan'
        this.#emit(s, true)
      },
      publishPages: async () => {
        const root = s.cwd
        const pub = await getPublish(root)
        const decisions = await listCollection(root, 'decisions')
        let notes: NoteDoc[] | null = null
        if (pub.notion.includeNotes) {
          const idx = await notesIndex(root)
          const paths = [...(idx.project !== null ? ['project.md'] : []), ...idx.series.flatMap((x) => x.entries.map((e) => e.path))]
          notes = (await Promise.all(paths.map((p) => readNote(root, p).catch(() => null)))).filter((d): d is NoteDoc => d !== null)
        }
        const model = this.#modelOf(s)
        const sections = notionSections({ model: pub.notion.includeNotes ? model : withoutNotes(model), decisions, notes, diagram: null, bundle: null, date: localDay() })
        return { targetPage: pub.notion.pageUrl, sections: sections.map((x) => ({ ...x, pageId: pub.notion.pages[x.key] ?? null })), lastPublish: pub.notion.log[0] ?? null }
      },
      onRecordPublish: (pages, summary) => {
        s.published = { pages, summary }
        v.title = 'Published to Notion'
      },
      onNoteSummary: (summary) => {
        s.note = { ...s.note, summary }
      },
      onNoteItems: (items) => {
        s.note = { ...s.note, items }
      },
      onNoteAgenda: (agenda) => {
        s.note = { ...s.note, agenda }
      },
      onDraftDecision: (dd) => {
        s.decision = dd
        v.title = dd.title
      },
      runId: v.id,
      provenance: v.mode === 'import' ? 'ai-import' : 'ai-plan',
      selection: s.selection,
      onChange: () => this.#draftChanged(s),
      onHighlight: (nodeIds, note) => this.#o.bus.emit({ kind: 'ai-highlight', runId: v.id, nodeIds, note }),
      onSubmit: (sub) => {
        // The first submission names the proposal (later deep-dive passes only add to it).
        if (s.submitted === null) {
          s.submitted = sub
          v.title = sub.title
        } else if (sub.rationale.trim() !== '') s.submitted = { ...s.submitted, rationale: `${s.submitted.rationale}\n\n${sub.rationale}` }
      },
      onAsk: (questions) => {
        v.questions = questions
        this.#emit(s, true)
      },
      onActivity: (a) => {
        s.harpoonCalls++
        this.#activity(s, a.tool, a.summary, a.ok ? 'ok' : 'failed')
        if (!a.ok) this.#o.log.info('tool refused', { runId: v.id, tool: a.tool, why: a.summary })
      },
    }
  }

  /** Open this job's MCP route and write its MCP config (in a folder of its own, so two jobs never share one). */
  async #openRoute(s: RunState): Promise<{ route: McpRoute; dir: string }> {
    const v = s.view
    const route = await this.#o.mcp.open(v.id, (server) => registerTools(server, this.#toolContext(s)))
    const dir = join(this.#o.runsDir, v.id, String(++this.#jobSeq))
    try {
      await mkdir(dir, { recursive: true })
      const configFile = join(dir, 'mcp.json')
      // Harpoon's token is not in this file: Claude expands ${HARPOON_MCP_TOKEN} from the child's environment. The
      // user's own servers copied below come as they are in ~/.claude.json, with whatever keys they hold, so the file
      // is private and is removed when the job ends (also when Harpoon quits).
      const servers: Record<string, unknown> = { [MCP_SERVER_NAME]: { type: 'http', url: route.url, headers: { Authorization: `Bearer \${${MCP_TOKEN_ENV}}` } } }
      // Claude reads servers from this file only (strict), so the user's servers picked for the run are copied in. Codex
      // switches its own servers on or off by name instead (launch.ts).
      for (const name of v.vendor === 'claude' ? (s.allowServers ?? []) : []) {
        if (isClaudeAiConnector(name)) continue
        const cfg = await claudeUserServer(name)
        if (cfg === null) throw new HarpoonError('VALIDATION', `"${name}" is not a user-level MCP server in ~/.claude.json; add it with "claude mcp add --scope user", or use a claude.ai connector.`)
        servers[name] = cfg
      }
      await writeFile(configFile, JSON.stringify({ mcpServers: servers }), { mode: 0o600 })
      s.route = route
      s.configFile = configFile
      return { route, dir }
    } catch (err) {
      await this.#closeRoute(s, { route, dir })
      throw err
    }
  }

  /** Close a job's route and remove its MCP config: by identity, so a job that ends late never takes a newer one's. */
  async #closeRoute(s: RunState, o: { route: McpRoute; dir: string }): Promise<void> {
    o.route.close()
    if (s.route === o.route) {
      s.route = null
      s.configFile = null
    }
    await rm(o.dir, { recursive: true, force: true }).catch(() => undefined)
    // The run's folder goes with its last job's (it is not empty while another job's config is there).
    await rmdir(dirname(o.dir)).catch(() => undefined)
  }

  /**
   * Import: a deterministic seed (compose, Kubernetes, Terraform, API specs, manifests), one inventory pass that confirms and completes
   * the system map, then parallel deep dives into each service (inner parts, features, outbound calls), all into
   * the same draft.
   */
  async #importJob(s: RunState, prompt: string): Promise<void> {
    const v = s.view
    // What the user asked to bring in (or leave out) holds for every pass, deep dives included.
    const request = v.turns.find((t) => t.role === 'user')?.text.trim() ?? ''
    const scoped = request !== ''
    const scopeNote = scoped
      ? ` The user scoped this import: "${request.slice(0, 2000)}". Add only the parts of this service that fall within that scope (other responsibilities stay out); if none do, change nothing and say so.`
      : ''
    v.phase = 'Scanning infrastructure files'
    this.#emit(s, true)
    // The project folder, unless it is one of the linked repos anyway, then every linked repo on this machine.
    // Picked repositories leave the project folder out.
    const picked = (s.context.repoIds?.length ?? 0) > 0
    const targets: { dir: string; repoId: string | null; name: string }[] = [
      ...(picked || s.repos.some((r) => resolve(r.path) === resolve(s.cwd)) ? [] : [{ dir: s.cwd, repoId: null, name: 'project folder' }]),
      ...s.repos.map((r) => ({ dir: r.path, repoId: r.id, name: r.name })),
    ]
    const found: string[] = []
    for (const t of targets) {
      const seed = await seedRepository(t.dir).catch(() => null)
      if (seed === null || seed.nodes.length === 0) continue
      const r = applySeed(s.draft, seed, v.id, t.repoId)
      this.#draftChanged(s)
      for (const n of seed.notes) this.#activity(s, 'scan', targets.length > 1 ? `${t.name}: ${n}` : n, 'ok')
      this.#activity(s, 'seed', `Staged ${r.added} components and ${r.links} links from ${targets.length > 1 ? `${t.name}'s ` : ''}infrastructure files`, 'ok')
      found.push(...seed.nodes.map((n) => `${n.name} [${n.kind}]${targets.length > 1 ? ` (${t.name})` : ''}`))
    }
    let seedNote = 'A deterministic scan found no docker-compose, Kubernetes, Terraform, OpenAPI, AsyncAPI or package manifests.'
    if (found.length > 0) {
      seedNote = `A deterministic scan of infrastructure files already staged these components in the draft (verify them; fix kinds, names and links; remove false ones${scoped ? ' and any outside the requested scope' : ''}): ${found.join(', ')}.`
    }
    if (this.#stopped(s)) return

    v.phase = 'Mapping the system'
    this.#emit(s, true)
    await this.#runPass(s, { prompt: `${prompt}\n\n${seedNote}\n\nIn this pass focus on the system map: deployables, data stores, brokers, external services, the links between them, and boundaries. Deeper per-service detail (inner components, full feature catalogs) follows in later passes, so keep each service brief here. Call submit_proposal when the map is complete.`, resume: false, quiet: false, label: null })
    if (this.#stopped(s)) return

    // Deep dives: every internal service the draft now has (cap, so a huge repo does not fan out without bound).
    const services = Object.values(s.draft.model.nodes)
      .filter((n) => n.parentId === null && n.boundary === 'internal' && (n.kind === 'service' || n.kind === 'worker' || n.kind === 'function' || n.kind === 'gateway'))
      .slice(0, DEEP_DIVE_MAX)
    let done = 0
    const queue = [...services]
    const worker = async (): Promise<void> => {
      for (let n = queue.shift(); n !== undefined; n = queue.shift()) {
        if (this.#stopped(s)) return
        v.phase = `Deep dive ${done + 1}/${services.length}`
        this.#emit(s, true)
        const where = n.evidence
          .map((e) => {
            const repo = e.repo === null ? undefined : s.repos.find((r) => r.id === e.repo)
            return repo === undefined ? e.path : `${relative(s.cwd, join(repo.path, e.path)) || e.path} (repo ${repo.name})`
          })
          .slice(0, 5)
          .join(', ')
        await this.#runPass(s, {
          prompt: `${firstPrompt({ mode: 'document', prompt: '', selection: { nodeIds: [n.id], connectorIds: [], focusId: null }, model: s.draft.model })}${repoBrief(s.cwd, s.repos)}\n\nDeep dive into ONE service: ${n.name} (id ${n.id})${where !== '' ? `, found in ${where}` : ''}.${scopeNote} Read its code. Add its inner components as children (processes/modules, local database or cache, background workers, consumers), its features (routes/RPCs with endpoints and short contracts), and its outbound connections to other nodes already in the draft (with protocols). When a connection now starts or ends at one of its inner components, retarget the existing service-level connector to that component (update_connector source/target) instead of adding a duplicate. Do not restructure other services. Attach evidence. Call submit_proposal once with a one-line title for this service.`,
          resume: false,
          quiet: true,
          label: n.name,
        })
        done++
      }
    }
    await Promise.all(Array.from({ length: Math.min(DEEP_DIVE_PARALLEL, services.length) }, () => worker()))
  }

  #stopped(s: RunState): boolean {
    return s.cancelled
  }

  /** Run one CLI pass against the run's draft. Quiet passes (import deep dives) report only activity. */
  async #runPass(s: RunState, o: { prompt: string; resume: boolean; quiet: boolean; label: string | null; native?: boolean; build?: boolean }): Promise<void> {
    const v = s.view
    const route = s.route
    const configFile = s.configFile
    if (route === null || configFile === null) throw new HarpoonError('INTERNAL', 'MCP route not open.')
    const adapter = this.#o.providers.adapter(v.vendor)
    // The probe teaches the adapter the account's facts (Codex: which models it may run).
    await this.#o.providers.probe(v.vendor).catch(() => undefined)
    // Stopped meanwhile (the first probe starts the CLI and can take a while): no pass is launched.
    if (this.#stopped(s)) return
    const native = o.native === true
    // Implementing: edits in the build's folder (the project, its other repos and the saved plan stay readable).
    const build = o.build === true ? v.build : null
    const cwd = build?.cwd ?? s.cwd
    const readable = [...new Set([...(build !== null ? [s.cwd] : []), ...s.repos.map((r) => r.path), ...(build !== null && v.planPath !== null ? [dirname(v.planPath)] : [])])]
    const handle = adapter.start({
      runId: v.id,
      step: build !== null ? 'implement' : native ? 'plan' : 'design',
      cwd,
      readDirs: readable.filter((p) => resolve(p) !== resolve(cwd)),
      prompt: native || build !== null ? o.prompt : o.prompt + this.#toolsNoteOnce(s, o.resume),
      ...(o.resume ? {} : { systemAppend: build !== null ? BUILD_BRIEF : native ? IMPLEMENT_BRIEF : SYSTEM_BRIEF }),
      model: v.model,
      effort: v.effort,
      mode: build !== null ? 'autoedit' : 'readonly',
      ...(build !== null ? { approvals: build.approvals } : {}),
      planNative: native,
      allowRules: build !== null ? (s.allowRules ?? []) : [],
      trustFolder: false,
      askTimeoutMs: build !== null ? this.#o.implementSettings().askTimeoutMin * 60_000 : ASK_TIMEOUT_MS,
      ephemeral: false,
      ...(native || build !== null
        ? {}
        : {
      mcp: {
        name: MCP_SERVER_NAME,
        url: route.url,
        tokenEnv: MCP_TOKEN_ENV,
        configFile,
        ...(v.vendor === 'codex' ? { disable: userCodexMcpServers() } : {}),
        ...(s.allowServers !== undefined ? { allow: s.allowServers } : {}),
        readCode: v.mode !== 'publish',
      },
          }),
      env: { [MCP_TOKEN_ENV]: route.token },
      ...(o.resume && s.sessionId !== undefined ? { resume: { sessionId: s.sessionId } } : {}),
    })
    s.handles.add(handle)
    v.status = 'running'
    if (!o.quiet) v.turns.push({ role: 'assistant', text: '' })
    const passId = o.label !== null ? this.#activity(s, 'pass', `${o.label}: working`, 'running') : null
    this.#emit(s, true)
    // Set from the event callback (TS cannot see that, so widen it explicitly).
    let fatal = null as string | null
    const toolCallsBefore = s.harpoonCalls
    handle.onEvent((e) => {
      if (e.type === 'error' && e.fatal) fatal = e.message
      this.#onEvent(s, e, handle, o.quiet)
    })
    // Claude reports its MCP servers in its init frame; a failed connection would otherwise end "successfully" with
    // an answer that never touched the diagram.
    handle.onSignal((sig) => {
      if (sig.type === 'ask-withdrawn') {
        v.asks = v.asks.filter((a) => a.requestId !== sig.requestId)
        clearTimeout(s.askTimers?.get(sig.requestId))
        this.#emit(s, true)
        return
      }
      if (sig.type === 'allow-rule') {
        s.allowRules = [...(s.allowRules ?? []), sig.rule]
        return
      }
      // Background shells or sub-agents still run after an answer: the conversation waits for them, then goes on.
      if (sig.type === 'waiting') {
        v.waiting = sig.tasks.length > 0 ? sig.tasks : null
        this.#emit(s, true)
        return
      }
      // The plan the CLI's plan mode presented: it is the answer (and goes on the decision when there is one).
      if (sig.type === 'plan-captured') {
        v.plan = sig.markdown
        const last = v.turns.at(-1)
        if (last?.role === 'assistant') last.text = sig.markdown
        else v.turns.push({ role: 'assistant', text: sig.markdown })
        this.#emit(s, true)
        return
      }
      // Auto mode is not offered for every model (Claude Code falls back to asking for everything): say so.
      if (sig.type === 'meta' && sig.key === 'permissionMode' && v.build?.approvals === 'auto' && sig.value !== 'auto' && !s.view.activity.some((a) => a.name === 'approvals')) {
        this.#activity(s, 'approvals', `Auto mode is not available with this model, so ${v.vendor === 'claude' ? 'Claude Code' : 'the CLI'} asks before acting (mode “${String(sig.value)}”). Pick a model that supports it, or answer the requests here.`, 'failed')
        return
      }
      if (sig.type !== 'meta' || sig.key !== 'mcp_servers' || !Array.isArray(sig.value)) return
      const ours = (sig.value as { name?: unknown; status?: unknown }[]).find((x) => x.name === MCP_SERVER_NAME)
      if (ours !== undefined && ours.status !== 'connected') {
        fatal = `Claude could not connect to Harpoon's tools (MCP status: ${String(ours.status)}). Check that nothing blocks loopback connections, then try again.`
        void this.#o.providers.adapter(v.vendor).stop(handle, 'user')
      }
    })
    await handle.exited
    v.waiting = null
    // Requests still waiting went with the process.
    for (const t of s.askTimers?.values() ?? []) clearTimeout(t)
    s.askTimers?.clear()
    v.asks = []
    // Any CLI: a first pass that should have used the diagram tools but never reached them. A follow-up may well be
    // answered from what the session already knows ("why Kafka?"), so a resumed pass is not held to it.
    if (fatal === null && s.harpoonCalls === toolCallsBefore && !s.cancelled && !o.resume && v.mode !== 'explain' && v.mode !== 'implement') {
      fatal = `${v.vendor === 'claude' ? 'Claude' : 'Codex'} finished without using Harpoon's tools, so nothing was staged. It may not have connected to them; try again, or check the CLI's MCP settings.`
    }
    s.handles.delete(handle)
    if (!o.quiet) s.sessionId = handle.sessionId() ?? s.sessionId
    // A native plan pass keeps no session to resume (Claude's plan route does not persist it); follow-ups start fresh
    // and carry the plan instead.
    if (native) s.sessionId = undefined
    // Plan mode ended without presenting a plan (it stopped, waited on something, or only explored): say so, with its
    // last words, instead of looking finished.
    if (native && v.plan === null && !s.cancelled && fatal === null) {
      const said = v.turns.filter((t) => t.role === 'assistant').at(-1)?.text.trim() ?? ''
      fatal = `${v.vendor === 'claude' ? 'Claude Code' : 'Codex'} left plan mode without presenting a plan.${said !== '' ? ` Its last message: “${said.slice(0, 300)}${said.length > 300 ? '…' : ''}”` : ''} Reply below to continue (for example “present the plan now”), or plan again.`
    }
    if (passId !== null) {
      const a = v.activity.find((x) => x.id === passId)
      if (a !== undefined) {
        a.summary = `${o.label}: ${fatal === null ? 'done' : `failed (${fatal})`}`
        a.status = fatal === null ? 'ok' : 'failed'
      }
      this.#emit(s, false)
    } else if (fatal !== null) v.error = fatal
  }

  /** The tools note on a pass's first message, and again only when the conversation's tools change. */
  #toolsNoteOnce(s: RunState, resume: boolean): string {
    const key = s.view.tools.join(',')
    if (resume && s.toolsNoted === key) return ''
    s.toolsNoted = key
    return toolsNote(s.view.mode, s.view.tools)
  }

  /** Log an activity row; returns its id so a long step can update it in place. */
  #activity(s: RunState, name: string, summary: string, status: AiActivity['status']): string {
    const v = s.view
    const id = `a${v.activity.length}-${Date.now()}`
    v.activity.push({ id, name, summary, status })
    if (v.activity.length > 600) v.activity.splice(0, v.activity.length - 600)
    this.#emit(s, false)
    return id
  }

  #onEvent(s: RunState, e: NormalizedEvent, handle: RunHandle, quiet: boolean): void {
    const v = s.view
    s.lastEventAt = Date.now()
    if (v.quietSince !== null) {
      v.quietSince = null
      this.#emit(s, true)
    }
    switch (e.type) {
      case 'session':
        if (!quiet) s.sessionId = e.id
        break
      case 'text': {
        if (quiet) return
        const last = v.turns.at(-1)
        if (last?.role === 'assistant') last.text += e.delta
        else v.turns.push({ role: 'assistant', text: e.delta })
        this.#o.bus.emit({ kind: 'ai-text', runId: v.id, delta: e.delta })
        return
      }
      case 'tool': {
        // Harpoon's own tools report themselves (onActivity); the CLI's tool-loading step is noise.
        if (/harpoon/i.test(e.name) || /^(mcp:)?harpoon[\s:/]/i.test(e.summary) || e.name === 'ToolSearch') return
        const id = e.id ?? `${e.name}-${v.activity.length}`
        const existing = v.activity.find((a) => a.id === id)
        // Plan mode hands its plan over by ExitPlanMode, which the adapter captures by declining: that is success.
        const planHandOff = e.name === 'ExitPlanMode'
        const status: AiActivity['status'] = e.phase === 'end' ? (planHandOff || e.status === 'ok' || e.status === undefined ? 'ok' : 'failed') : 'running'
        const summary = planHandOff ? 'Plan ready' : e.summary
        if (existing !== undefined) {
          existing.status = status
          if (summary !== '') existing.summary = summary
        } else v.activity.push({ id, name: planHandOff ? 'plan' : e.name, summary, status })
        // Implementing: the files the CLI reports editing (git status replaces this when the pass ends).
        if (v.build !== null && e.phase === 'end' && status === 'ok' && EDIT_TOOLS.test(e.name) && summary !== '') {
          const files = existing?.summary ?? summary
          for (const f of files.split(/,\s*/)) if (f !== '' && !v.build.changedFiles.includes(f)) v.build.changedFiles.push(f)
        }
        if (v.activity.length > 600) v.activity.splice(0, v.activity.length - 600)
        break
      }
      case 'ask': {
        // Read-only passes never need permission; refuse anything that asks.
        if (v.build === null) {
          this.#o.providers.adapter(v.vendor).answer(handle, e.requestId, 'deny')
          break
        }
        // Implementing: the user decides (unanswered requests are declined when they expire).
        v.asks.push({ requestId: e.requestId, kind: e.kind, detail: e.detail, reason: e.reason ?? null, allowSession: e.allowSession, expiresAt: e.expiresAt })
        s.askTimers ??= new Map()
        const timer = setTimeout(() => this.#answerAsk(s, handle, e.requestId, 'deny'), Math.max(1000, e.expiresAt - Date.now()))
        timer.unref()
        s.askTimers.set(e.requestId, timer)
        break
      }
      case 'done':
        if (e.usage !== undefined) {
          const prev = v.usage ?? { input: 0, output: 0, costUsd: null }
          v.usage = {
            input: prev.input + e.usage.input,
            output: prev.output + e.usage.output,
            costUsd: e.usage.costUsd === undefined ? prev.costUsd : (prev.costUsd ?? 0) + e.usage.costUsd,
          }
        }
        break
      case 'error':
        break
    }
    this.#emit(s, false)
  }

  #draftChanged(s: RunState): void {
    const sum = s.draft.summary()
    const c = summaryCounts(sum)
    s.view.changeCount = c.added + c.modified + c.removed
    if (s.view.mode === 'solutions') {
      const o = s.options[s.active]
      const row = s.view.options.find((x) => x.key === o?.key)
      if (row !== undefined) row.changes = s.view.changeCount
    }
    if (s.draftTimer !== null) return
    s.draftTimer = setTimeout(() => {
      s.draftTimer = null
      this.#o.bus.emit({ kind: 'ai-draft', runId: s.view.id, ops: s.draft.proposalOps() })
      this.#emit(s, true)
    }, 120)
  }

  #syncOptions(s: RunState): void {
    s.view.options = s.options.map((o) => {
      const c = summaryCounts(o.draft.summary())
      return { key: o.key, title: o.title, changes: c.added + c.modified + c.removed }
    })
    s.view.activeOption = s.options[s.active]?.key ?? null
    this.#emit(s, true)
  }

  /** Refining an existing comparison: its options become this run's drafts again. */
  async #loadOptions(s: RunState, setId: string): Promise<void> {
    const root = s.cwd
    const set = (await listCollection(root, 'solutions')).find((x) => x.id === setId)
    if (set === undefined) return
    for (const pid of set.options) {
      const p = await this.#o.proposals.find(pid, root)
      if (p === undefined || p.option === null) continue
      const draft = new Draft(s.base)
      try {
        draft.apply(p.ops)
      } catch {
        // an option that no longer applies starts empty; the agent can rebuild it
      }
      s.options.push({ key: p.option.key, title: p.title, approach: p.option.summary, draft, saved: draft.model, proposalId: pid })
    }
    s.active = s.options.length > 0 ? 0 : -1
    this.#syncOptions(s)
  }

  /** solutions mode: each option becomes a proposal; together they form a solution set to compare. */
  async #finishSolutions(s: RunState): Promise<void> {
    const v = s.view
    if (s.options.length === 0) return
    const root = s.cwd
    const setId = v.solutionSetId ?? `s-${v.id}`
    const sub = s.solutions
    const firstUser = v.turns.find((t) => t.role === 'user')?.text ?? ''
    const proposalIds: string[] = []
    /** Options saved as another proposal now: what the comparison says about them follows. */
    const movedTo = new Map<string, string>()
    for (const o of s.options) {
      o.draft.settlePlacement()
      const info = sub?.options.find((x) => x.key === o.key)
      const firstId = `p-${setId}-${o.key.toLowerCase()}`
      const from = o.proposalId ?? firstId
      // One this comparison borrowed stays as it is; the refined option is a copy.
      let id = from.startsWith(`p-${setId}-`) ? from : firstId
      const before = await this.#o.proposals.find(from, root)
      if (before?.status === 'accepted') {
        // On record, and on the diagram: it stays in the comparison as it was.
        proposalIds.push(from)
        await this.#saveSinceAccepted(s, o, firstId, firstUser)
        continue
      }
      // Untouched: what was saved stands (it may load as no changes at all).
      const same = before !== undefined && o.saved !== undefined && diffModels(o.saved, o.draft.model).length === 0
      const ops = same ? before.ops : o.draft.proposalOps()
      let status = before?.status ?? 'pending'
      if (status === 'discarded' && !same) {
        // Set aside, then changed: the whole option is up for a decision again, and the old one stays on record.
        id = await this.#freeId(firstId, root)
        status = 'pending'
      }
      movedTo.set(from, id)
      o.proposalId = id
      o.saved = o.draft.model
      proposalIds.push(id)
      await this.#o.proposals.put(
        {
        id,
        runId: v.id,
        title: o.title,
        rationale: info?.summary ?? o.approach,
        risks: info !== undefined ? (info.risks ?? null) : (before?.risks ?? null),
        vendor: v.vendor,
        mode: v.mode,
        prompt: firstUser,
        createdAt: before?.createdAt ?? Date.now(),
        status,
        ops,
        // A pass that ended without submitting (stopped, failed) leaves what is known about the option as it was.
        option: {
          solutionSetId: setId,
          key: o.key,
          summary: info?.summary ?? o.approach,
          pros: info?.pros ?? before?.option?.pros ?? [],
          cons: info?.cons ?? before?.option?.cons ?? [],
          effort: info !== undefined ? (info.effort ?? null) : (before?.option?.effort ?? null),
        },
        },
        root,
      )
    }
    const prev = (await listCollection(root, 'solutions')).find((x) => x.id === setId)
    const critId = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'criterion'
    const now = (id: string): string => movedTo.get(id) ?? id
    const keyToId = new Map(s.options.map((o, i) => [o.key, proposalIds[i] ?? '']))
    const set: SolutionSet = {
      id: setId,
      title: prev?.title ?? v.title,
      problem: sub?.problem ?? prev?.problem ?? firstUser,
      constraints: sub?.constraints ?? prev?.constraints ?? '',
      criteria: sub !== null ? sub.criteria.map((c) => ({ id: critId(c.name), name: c.name, weight: c.weight })) : (prev?.criteria ?? []),
      options: proposalIds,
      scores:
        sub !== null
          ? sub.options.flatMap((o) => o.scores.map((sc) => ({ option: keyToId.get(o.key) ?? '', criterion: critId(sc.criterion), score: sc.score, note: sc.note })).filter((x) => x.option !== ''))
          : (prev?.scores ?? []).map((x) => ({ ...x, option: now(x.option) })),
      recommendation: sub?.recommendation != null ? { option: keyToId.get(sub.recommendation.key) ?? '', why: sub.recommendation.why } : prev?.recommendation != null ? { ...prev.recommendation, option: now(prev.recommendation.option) } : null,
      status: prev?.status ?? 'open',
      chosen: prev?.chosen ?? null,
      decisionId: prev?.decisionId ?? null,
      runId: v.id,
      createdAt: prev?.createdAt ?? Date.now(),
      source: prev?.source ?? s.context.source ?? null,
    }
    await putCollection(root, 'solutions', set)
    v.solutionSetId = setId
    this.#o.bus.emit({ kind: 'collection', collection: 'solutions' })
  }

  /** An id for one more proposal of an option (`<first>-2`, …). */
  async #freeId(first: string, root: string): Promise<string> {
    let n = 2
    while ((await this.#o.proposals.find(`${first}-${n}`, root)) !== undefined) n++
    return `${first}-${n}`
  }

  /** What the agent changed in an option since it was accepted becomes a proposal of its own, on the diagram as it is now. */
  async #saveSinceAccepted(s: RunState, o: OptionState, firstId: string, prompt: string): Promise<void> {
    const since = o.saved === undefined ? [] : diffModels(o.saved, o.draft.model)
    if (since.length === 0) return
    const later = o.laterId === undefined ? undefined : await this.#o.proposals.find(o.laterId, s.cwd)
    if (later?.status !== 'pending') {
      const fresh = new Draft(this.#modelOf(s))
      try {
        // Later changes that were set aside are not on the diagram: they come along again.
        fresh.apply(later?.status === 'discarded' ? o.draft.proposalOps() : since)
      } catch (err) {
        this.#activity(s, 'proposal', `Option ${o.key} was accepted, and the later changes do not fit the diagram as it is now: ${err instanceof Error ? err.message : String(err)}`, 'failed')
        return
      }
      o.draft = fresh
      o.laterId = await this.#freeId(firstId, s.cwd)
      this.#activity(s, 'proposal', `Option ${o.key} was accepted: what changed since is a proposal of its own`, 'ok')
    }
    o.saved = o.draft.model
    const ops = o.draft.proposalOps()
    const id = o.laterId as string
    // The conversation shows it to accept or discard.
    s.view.proposalId = id
    await this.#o.proposals.put(
      {
        id,
        runId: s.view.id,
        title: `${o.title}: later changes`,
        rationale: `Changes to option ${o.key} asked for after it was accepted.`,
        risks: null,
        vendor: s.view.vendor,
        mode: s.view.mode,
        prompt,
        createdAt: later?.status === 'pending' ? later.createdAt : Date.now(),
        // Taken back again: nothing is left to decide.
        status: ops.length === 0 ? 'discarded' : 'pending',
        ops,
        option: null,
        source: s.context.source ?? null,
      },
      s.cwd,
    )
  }

  /** decision mode: the drafted record (a new ADR, or a redraft of the given one). */
  async #finishDecision(s: RunState): Promise<void> {
    const v = s.view
    const dd = s.decision
    if (dd === null) return
    const root = s.cwd
    const all = await listCollection(root, 'decisions')
    const prev = all.find((x) => x.id === (v.decisionId ?? ''))
    const number = prev?.number ?? all.reduce((n, x) => Math.max(n, x.number), 0) + 1
    const model = this.#modelOf(s)
    const set = s.context.solutionSetId === undefined ? undefined : (await listCollection(root, 'solutions')).find((x) => x.id === s.context.solutionSetId)
    // The comparison's options by title (the record's options point at their proposals).
    const titles = new Map<string, string>()
    for (const id of set?.options ?? []) {
      const p = await this.#o.proposals.find(id, root)
      if (p !== undefined) titles.set(id, p.title.toLowerCase())
    }
    const rec: DecisionRecord = {
      id: prev?.id ?? `adr-${String(number).padStart(4, '0')}`,
      number,
      title: dd.title,
      status: prev?.status ?? (set?.chosen != null ? 'accepted' : 'proposed'),
      date: prev?.date ?? localDay(),
      deciders: dd.deciders.length > 0 ? dd.deciders : (prev?.deciders ?? []),
      implementationPlan: prev?.implementationPlan ?? '',
      context: dd.context,
      decision: dd.decision,
      consequences: dd.consequences,
      options: dd.options.map((o) => {
        const pid = set?.options.find((id) => titles.get(id) === o.title.toLowerCase()) ?? null
        return { proposalId: pid, title: o.title, summary: o.summary, chosen: o.chosen, whyNot: o.whyNot }
      }),
      entityIds: dd.entityIds.filter((id) => Object.hasOwn(model.nodes, id) || Object.hasOwn(model.connectors, id)),
      phase: prev?.phase ?? null,
      supersedes: prev?.supersedes ?? null,
      supersededBy: prev?.supersededBy ?? null,
      solutionSetId: prev?.solutionSetId ?? s.context.solutionSetId ?? null,
      links: prev?.links ?? [],
      source: prev?.source ?? s.context.source ?? null,
      createdAt: prev?.createdAt ?? Date.now(),
    }
    await putCollection(root, 'decisions', rec)
    v.decisionId = rec.id
    if (set !== undefined && set.decisionId !== rec.id) {
      await putCollection(root, 'solutions', { ...set, decisionId: rec.id })
      this.#o.bus.emit({ kind: 'collection', collection: 'solutions' })
    }
    this.#o.bus.emit({ kind: 'collection', collection: 'decisions' })
  }

  /** notes mode: write the summary or items into the note, or create the next meeting with the agenda. */
  async #finishNotes(s: RunState): Promise<void> {
    const v = s.view
    const path = s.context.notePath
    if (path === undefined) return
    const root = s.cwd
    if (s.note.agenda !== undefined) {
      const seriesId = path.split('/')[0] ?? ''
      const date = localDay()
      const body = `## Agenda\n${s.note.agenda.trim()}\n\n${MEETING_TEMPLATE.replace(/## Agenda\n- \n\n/, '')}`
      v.notePath = await createEntry(root, seriesId, { date, body, title: 'Next meeting' })
      this.#o.bus.emit({ kind: 'notes', path: null })
      return
    }
    if (s.note.summary === undefined && s.note.items === undefined) return
    const doc = await readNote(root, path)
    const meta = { ...doc.meta }
    if (s.note.summary !== undefined) meta.summary = s.note.summary
    if (s.note.items !== undefined) {
      // Keep what was already ticked off (same text), number the rest after the existing ones.
      const prev = new Map(doc.meta.items.map((i) => [i.text.trim().toLowerCase(), i]))
      let n = doc.meta.items.reduce((x, i) => Math.max(x, Number(i.id.replace(/\D/g, '')) || 0), 0)
      meta.items = s.note.items.map((i) => {
        const old = prev.get(i.text.trim().toLowerCase())
        return old !== undefined ? { ...old, kind: i.kind, action: i.action } : { id: `i${++n}`, kind: i.kind, text: i.text, action: i.action, done: false }
      })
    }
    await writeNote(root, path, meta, doc.body)
    this.#o.bus.emit({ kind: 'notes', path })
  }

  /** After an Implement pass: what changed in the repository (uncommitted files), as git sees it. */
  async #afterBuild(s: RunState): Promise<void> {
    const b = s.view.build
    if (b === null) return
    const files = await uncommitted(b.cwd).catch(() => null)
    if (files !== null) b.changedFiles = files
    if (b.changedFiles.length > 0) this.#activity(s, 'changes', `${b.changedFiles.length} changed file${b.changedFiles.length === 1 ? '' : 's'} in ${b.repoName}`, 'ok')
    this.#emit(s, true)
  }

  /** A plan for a decision is kept on it ("Implementation plan"). */
  async #finishPlan(s: RunState): Promise<void> {
    const v = s.view
    if (v.plan === null || v.decisionId === null || s.planSaved === v.plan) return
    const root = s.cwd
    const d = (await listCollection(root, 'decisions')).find((x) => x.id === v.decisionId)
    if (d === undefined) return
    await putCollection(root, 'decisions', { ...d, implementationPlan: v.plan })
    this.#o.bus.emit({ kind: 'collection', collection: 'decisions' })
    s.planSaved = v.plan
    this.#activity(s, 'decision', `Saved the plan on ${d.title}`, 'ok')
  }

  /** Save what the job produced, in the run's own project (which may no longer be the open one). */
  async #finish(s: RunState): Promise<void> {
    const v = s.view
    if (v.mode === 'publish') {
      if (s.published !== undefined) await logPublish(s.cwd, 'ai', s.published.summary, s.published.pages)
      return
    }
    if (v.mode === 'notes') return this.#finishNotes(s)
    if (v.mode === 'solutions') return this.#finishSolutions(s)
    if (v.mode === 'decision') return this.#finishDecision(s)
    if (v.mode === 'implement') await this.#finishPlan(s)
    await this.#saveProposal(s, s.draft, s.submitted)
  }

  /** A draft's changes as the run's proposal (the pending one again, or a new one); null when it changes nothing. */
  async #saveProposal(s: RunState, draft: Draft, submitted: RunState['submitted']): Promise<string | null> {
    const v = s.view
    draft.settlePlacement()
    const before = v.proposalId === null ? undefined : await this.#o.proposals.find(v.proposalId, s.cwd)
    if (before !== undefined && before.status !== 'pending') {
      // Accepted or discarded while this answer was being written: that decision stands. What the answer changed
      // since becomes a proposal of its own, on the diagram as it is now.
      const since = s.saved === undefined ? [] : diffModels(s.saved, draft.model)
      if (since.length === 0) return null
      const fresh = new Draft(this.#modelOf(s))
      try {
        fresh.apply(since)
      } catch (err) {
        this.#activity(s, 'proposal', `The proposal was ${before.status} meanwhile, and the later changes do not fit the diagram as it is now: ${err instanceof Error ? err.message : String(err)}`, 'failed')
        return null
      }
      s.base = fresh.base
      s.draft = fresh
      draft = fresh
      v.proposalId = null
    }
    if (isEmptySummary(draft.summary())) return null
    const ops = draft.proposalOps()
    if (ops.length === 0) return null
    s.saved = draft.model
    let id = v.proposalId
    if (id === null) {
      s.proposalSeq++
      id = s.proposalSeq === 1 ? `p-${v.id}` : `p-${v.id}-${s.proposalSeq}`
      v.proposalId = id
    }
    const firstUser = v.turns.find((t) => t.role === 'user')?.text ?? ''
    await this.#o.proposals.put(
      {
        id,
        runId: v.id,
        title: submitted?.title ?? v.title,
        rationale: submitted?.rationale ?? v.turns.filter((t) => t.role === 'assistant').at(-1)?.text.slice(0, 4000) ?? '',
        risks: submitted?.risks ?? null,
        vendor: v.vendor,
        mode: v.mode,
        prompt: firstUser,
        createdAt: Date.now(),
        status: 'pending',
        ops,
        option: null,
        source: s.context.source ?? null,
      },
      s.cwd,
    )
    this.#o.bus.emit({ kind: 'ai-draft', runId: v.id, ops })
    return id
  }

  /** Push the run's view (status changes at once; streaming activity at most every 150 ms). */
  #emit(s: RunState, now: boolean): void {
    const send = (): void => {
      s.emitTimer = null
      // Only a listed run is shown: not one still being checked by start, nor one that was deleted.
      if (this.#runs.get(s.view.id) !== s) return
      this.#o.bus.emit({ kind: 'ai-run', run: structuredClone(s.view) })
    }
    if (now) {
      if (s.emitTimer !== null) clearTimeout(s.emitTimer)
      send()
      this.#persist(s)
      return
    }
    s.emitTimer ??= setTimeout(send, 150)
  }

  vendorOf(runId: string): AiVendor | undefined {
    return this.#runs.get(runId)?.view.vendor
  }
}

function defaultTitle(mode: AiStartRequest['mode']): string {
  return mode === 'import' ? 'Import repository' : mode === 'document' ? 'Document' : mode === 'drift' ? 'Sync with code' : mode === 'explain' ? 'Question' : mode === 'heal' ? 'Heal' : 'Plan'
}
