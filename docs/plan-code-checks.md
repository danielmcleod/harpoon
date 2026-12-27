# Harpoon: code checks, cost, threats and traffic plan

Status: built.

Eight features that keep a diagram honest against the code and the running system, and let it answer three more
questions: is it fast enough, what does it cost, and is it safe?

Rules that hold for all of them:
- **No AI needed.** Each result is worked out from files, git or the model, and is the same every time.
- **Pure logic in `src/shared`**, file and git access in `src/core`, so the app and the command line share one engine.
- **Changes to the diagram are ordinary edits**: previewed, applied as one undoable step, never written behind the user's back.
- **Files are untrusted**: paths stay inside the project or a linked repository, git runs only through `runGit`, sizes are capped.
- **Old projects still open**: every new field has an empty default, so the schema version stays 1.

| # | Feature | Logic | Where it shows |
|---|---|---|---|
| 1 | Command-line check | `src/cli/harpoon.ts`, `src/core/checks/check.ts` | terminal, GitHub annotations, `action.yml` |
| 2 | Pull request impact | `shared/model/change-impact.ts`, `core/checks/changes.ts` | `harpoon impact`, Code checks → Branch impact |
| 3 | Stale evidence | `shared/model/evidence.ts`, `core/checks/evidence.ts` | `harpoon check`, Code checks → Links to code |
| 4 | Real traffic | `shared/model/traffic.ts`, `core/ingest/traces.ts` | Code checks → Real traffic |
| 5 | OpenAPI, AsyncAPI, Terraform | `core/ingest/{api-specs,terraform}.ts` | Code checks → Scan files, AI import's first pass |
| 6 | Latency targets | `flow.targetMs`, `shared/sim/targets.ts` | Flows, simulator, `harpoon check`, AI `simulate` |
| 7 | Cost | `node.cost`, `meta.currency`, `shared/model/cost.ts` | inspector, option comparison, roadmap |
| 8 | Threat review | `shared/model/threats.ts`, `meta.threatDecisions` | project panel, `harpoon check --threats` |

## Decisions

- **The check compares with a base.** With `--base`, only problems the branch adds can fail it, so a project with old
  problems can start using it today. Exit codes: 0 passed, 1 failed, 2 could not run.
- **Impact reads commits, not the working tree.** Comparing uncommitted files can start content filters named in the
  repository's git config, which an untrusted clone controls.
- **A file belongs to a component** when it is linked as evidence, or sits in the folder of linked source code or a
  package manifest (the deepest folder wins). In a file several components share (a compose file), changed lines decide.
- **A repository that is not cloned is "not checked"**, never "missing".
- **Latency along a flow** adds up the parts the caller waits for. Work after an asynchronous step does not count, and
  parts that share one service's capacity count once. It is modelled, like the rest of the simulator.
- **Costs are what people enter**, per part and month. Harpoon does not look up prices; totals say how many parts have no figure.
- **Threats are recomputed from the diagram**; only the decision on each one (mitigated, planned, accepted, with a reason)
  is saved. Decisions, like costs and working notes, stay out of shared exports unless asked for.
- **Traces are read from exported files** (OTLP JSON, Jaeger, Zipkin). Nothing is collected or sent.
