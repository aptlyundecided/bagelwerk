# Reuben Goldberg Bagelwerk

<p align="center">
  <img src="assets/reuben-goldberg-bagelwerk.png" alt="Reuben Goldberg Bagelwerk" width="640">
</p>

> **Agent Workflow Engine**

> [!NOTE]
> Personal tooling for Plan Goblin. Unsupported, not intended for outside use, and breaking changes may land in any release.

Bagelwerk lets you build highly capable AI agents by composing linked agent skills that enable prompt chaining, routing, parallelization, reflection, tool use, planning, multi-agent collaboration, memory management, and other agent orchestration capabilities.

Its simple **Flows** and **Nodes** orchestration handles the hard parts—like state management and intelligent context trimming so you can focus on creating powerful developer tools.

---

## 📖 Core Concepts

- **Flow**: The composition and runtime context. A Flow groups together operations and defines the shape of the workflow.
- **Node**: The executable unit and contract boundary. Nodes do the actual work and produce accepted results.
- **Flow Runner**: The canonical, headless execution service for real Flow runs.
- **Flow Workbench**: The developer-mode runner for visually inspecting and debugging Node results.

*(For a deeper dive into our architecture and terminology, see [CONTEXT.md](./CONTEXT.md) and [UBIQUITOUS_LANGUAGE.md](./UBIQUITOUS_LANGUAGE.md)).*

Explore the **[Bagelwerk intent map](docs/intent-map/README.md)** for agreed behavior and open questions.

## 🚀 Quick Start

New here, or sharing with a colleague? Start with **[GETTING-STARTED.md](./GETTING-STARTED.md)** — run the Platform Tour and build your first Flow from a fresh clone.

Get up and running quickly:

```powershell
npm install
npm run build
npm run test
```

## 📦 Installing as a Package

Bagelwerk is published to npm as `bagelwerk`. Pin an exact version. Only these entry points are supported; anything under `dist/` is internal and the package refuses imports from it.

| Entry point | What it is for |
|---|---|
| `bagelwerk` | Flows, Nodes, the Flow Runner (`runFlowRunnerFlow`, `runFlowRunnerNode`, resume and acceptance), the Flow Workbench, agent harnesses, and the Record Store as `records` |
| `bagelwerk/runtime` | Helpers for code running inside a Node: `resolveRunDir`, `writeArtifactFile`, `readAcceptedArtifactText`, `listAcceptedArtifacts`, `extractJsonText` |
| `bagelwerk/flow-runner-cli` | Path of the Flow Runner CLI, for running it with `node`. Also installed as the `bagelwerk-flow-runner` command |

For an exact execution, keep `executionReferenceFromRun(result.run)` and use `readExecutionOutput({ execution, qualifiedNodePath, artifact })` to read a particular step's bytes. Do not use the session's latest output for this. See the [Flow Runner guide](src/core/flow-runner/README.md).

For optional local telemetry, pass `createExecutionObserver({ socketPath, executionId, childEventSources }).onEvent` to the runner and call the observer's `close()` in a `finally` block. Supply the same execution ID to your listener; it correlates telemetry and does not replace the durable execution reference. Events and idle heartbeats are versioned NDJSON with a sequence number. A missing or stalled listener loses frames, never work. Only opt in to child-event sources whose payloads you intend to expose to that local listener. Put the socket in a user-private directory.

`npm run package:check` packs the tarball, refuses files that should not ship, installs it into an empty folder, verifies the Antigravity SDK export, and runs a Flow there with no model calls. Run it before publishing. `npm run package:check -- --published <version>` runs the same Flow against a version installed from npm. Every version merged into `main` is published; see [Publishing to npm after a merge](changelog/about.md#publishing-to-npm-after-a-merge).

## 🛠️ Usage & Validation

### Dry Runs & Exploring
To get a feel for the tooling without triggering live agent workflows or consuming model quota, start with these local commands:

```powershell
# See available runner options
npm run flow:runner -- --help

# Explore the Platform Tour built-in
npm run flow:tour -- --help
npm run flow:tour -- --present --auto
```

### Running Real Workflows
When you are ready for a live run (e.g., a real Flow run through the Flow Supervisor that inspects workspace state and invokes configured agent providers), use:

```powershell
npm run flow:tour                          # live tour run (real agent-backed Nodes via your configured harness)
npm run flow:tour -- --present --live       # same tour, stepped one Node at a time, with a real agent per step
```
> **Note**: Live runs are opt-in. Please confirm your credentials, provider/model defaults, and target Flow before running. The narrated `npm run flow:tour -- --present --auto` playthrough is model-free (a dry-run); add `--live` to either `--present` form to spend model quota on the agent-note beats.

> **Antigravity**: `openAntigravitySession` from `bagelwerk` embeds the official `agy acp` CLI in an authorized host. It is not a selectable Flow/Node runtime. See the [session SDK guide](src/core/agent-execution/README.md#antigravity-acp-session-sdk).

### External Flow Libraries *(Experimental)*
Scaffold your own Flow, then run it through the **Flow Supervisor** — the recommended runner, which guards the target workspace and writes a reliability report (health, metrics, fragility signals, remedy recommendations):

```powershell
npm run flow:init -- my-first-flow                    # scaffold a runnable starter Flow
npm run flow:supervisor -- list                       # discover runnable Flows
npm run flow:supervisor -- run my-first-flow:starter  # guarded run + report
```

For a lower-level run *without* supervision, use the Generic Flow Runner directly (`npm run flow:runner -- --help`). This surface is not fully tested or formally supported yet; Flows built this way may require refactoring as the framework evolves.

### Validation Commands
Preferred commands for repo-level validation before committing:

```powershell
npm run build
npm run test
npm run test:active
```

## 📂 Repository Structure

### Active Surface (`src/core/`)
- `flows/` — Flow config, compilation, resolved graph, execution seams
- `nodes/` — Configured Nodes, node graph execution, registries, execution seams
- `flow-runner/` — Canonical headless Flow execution surface
- `flow-supervisor/` — Reliability wrapper over one Flow Runner run: workspace guard, health/metrics, fragility signals, remedy report **(recommended way to run a Flow)**
- `flow-workbench/` — Developer-mode tooling over canonical services **(experimental)**
- `built-ins/` — Active built-ins surface (currently features the Platform Tour)

### Other Key Areas
- `src/tools/` — Repo tools and CLIs
- `docs/` — Orientation guides for future developers and agents
- `changelog/` — User-visible change notes and release history
- `.agents/adr/` — Local agent-facing decision notes for now
- `src/core/experiments/` — Parking area for future proving packages (not active build/test authority)
- `.agents/` — Durable feature plans and tracked open items (transient coordination)
- `flow-library/` — Gitignored local dogfood workspace for non-built-in Flow libraries

## 📦 Artifacts
Flow Smithy runs produce artifacts: durable runtime files such as Node inputs and outputs, accepted results, run trees, logs, diagnostics, launch snapshots, and other state needed to inspect, resume, replay, compare, or hand downstream Nodes the exact outputs they depend on.

Artifacts are not optional scratch files. Their location is part of the Flow runtime contract: downstream Nodes read upstream results from artifact paths, runner and Workbench tools inspect them, and failed runs are debugged or resumed from them. If the artifact root moves or is deleted unexpectedly, Flows can lose their handoff state.

Every run is also recorded in the **Record Store** (`src/core/records/`), a Postgres-compatible database (embedded PGlite at `.artifacts/records/`) that agents and humans can search: `npm run records -- search "…"`. The store decides which run is accepted; `accepted/` directories are rebuilt from it when missing or stale. Run `npm run records -- serve` when several processes run agents at once.

By default, generated runtime state belongs under the repo-local `.artifacts/` directory. Platform Tour run artifacts default to `.artifacts/platform-tour/`. External Flow Runner workspaces write to `.artifacts/flows/external/`.

> **Warning**: Do not commit generated artifact contents. Treat `.artifacts/` as local runtime state unless a specific artifact has been intentionally promoted into tracked documentation or fixtures.

## 📚 Where to Read Next

- **[CONTEXT.md](./CONTEXT.md)** — Architectural rules and purpose
- **[UBIQUITOUS_LANGUAGE.md](./UBIQUITOUS_LANGUAGE.md)** — Glossary of canonical terms
- **[AGENTS.md](./AGENTS.md)** — Rules for AI agents and contributors working in this repo
- **[docs/README.md](./docs/README.md)** — Documentation map and onboarding path
- **[src/core/flow-runner/README.md](./src/core/flow-runner/README.md)**
- **[src/core/flow-supervisor/README.md](./src/core/flow-supervisor/README.md)** — the recommended runner; workspace guard + reliability report
- **[src/core/built-ins/README.md](./src/core/built-ins/README.md)**

## License

Bagelwerk is licensed under the [Mozilla Public License, v. 2.0](./LICENSE).

---
*Note: We prefer **Flow / Node** terminology over retired pre-Flow/Node terms. Please keep documentation close to the code it describes and update it alongside behavior changes. Preserve accepted Node result contracts when changing downstream dependencies.*
