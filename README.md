# Bagelwerk

<p align="center">
  <img src="https://raw.githubusercontent.com/aptlyundecided/bagelwerk/main/assets/reuben-goldberg-bagelwerk.png" alt="Reuben Goldberg Bagelwerk" width="640">
</p>

Bagelwerk is a workflow engine for agent-style programs, written in TypeScript for Node.js. You describe a **Flow** as plain data: a set of **Nodes** (the units that do the work, whether plain code or an AI agent) and the **edges** that say which Node runs next. Bagelwerk runs it, keeps every Node's inputs and outputs as files on disk, records each run, and lets you stop a run and resume it later.

What it gives you:

- **Routing in the flow definition**: follow an edge when a Node completes, fails or times out, or when it returns a named **verdict** such as `revise` or `clear`.
- **Bounded loops**: loop back to an earlier Node, and cap how often any one Node is visited. A per-Node cap *routes* the run elsewhere; a run-wide watchdog *throws*.
- **Stop and resume**: a run that ends (for example because a Node is waiting for a person) can be resumed in the same session with new input. Earlier visits are not re-run.
- **Durable handoffs**: each Node reads upstream results from accepted artifact files, so a failed or stopped run can be inspected and resumed.
- **Agent harness adapters**: run AI agent steps through Claude Code, Cursor, opencode or pi. Plain code Nodes need no model at all.

> [!NOTE]
> Bagelwerk is pre-1.0 and developed by a single maintainer. It is provided as is, with no support commitment, and breaking changes may land in any release, including patch releases. Pin an exact version.

## A first Flow

This Flow drafts and reviews, loops back to draft when the review says `revise`, asks a question, and parks until the answer arrives. It makes no model calls, so you can run it as is.

```sh
mkdir bagelwerk-demo && cd bagelwerk-demo
npm init -y
npm install bagelwerk
```

Save this as `example.mjs`:

```js
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createStaticNodeRegistry, runFlowRunnerFlow } from "bagelwerk";

// Each Node type has an `execute` function. It may return a `verdict` in its payload.
let reviews = 0;
const nodeTypes = ["draft", "review", "ask", "finish", "stalled"].map((name) => ({
  nodeType: `demo.${name}`,
  validateParams: (params) => params ?? {},
  execute: async ({ working }) => {
    const { answers } = working.input.userInput;
    if (name === "review") return { status: "completed", payload: { verdict: ++reviews === 1 ? "revise" : "ok" } };
    if (name === "ask") return { status: "completed", payload: { verdict: answers ? "answered" : "waiting" } };
    return { status: "completed" };
  },
}));

const when = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
const setup = {
  artifactRoot: await mkdtemp(path.join(os.tmpdir(), "bagelwerk-demo-")),
  sessionId: "demo-session",
  nodeRegistry: createStaticNodeRegistry(nodeTypes),
  iteration: { allowCycles: true }, // loops and visit limits need this
  flow: {
    ...when, flowId: "demo", name: "demo", initial: "draft",
    nodes: {
      draft: { nodeId: "draft", visitLimit: { max: 2, to: "stalled" } },
      review: { nodeId: "review" },
      ask: { nodeId: "ask" },
      finish: { nodeId: "finish" },
      stalled: { nodeId: "stalled" },
    },
    edges: [
      { from: "draft", to: "review" },
      { from: "review", to: "draft", verdict: "revise" },
      { from: "review", to: "ask", verdict: "ok" },
      { from: "ask", to: "finish", verdict: "answered" },
    ],
  },
  configuredNodes: ["draft", "review", "ask", "finish", "stalled"].map((name) => ({
    ...when, nodeId: name, nodeType: `demo.${name}`, name, description: name, params: {},
  })),
};

const show = (run) => run.runTree.nodes.map((n) => n.qualifiedNodePath + (n.skipped ? " (skipped)" : "")).join(" > ");

// Run 1 ends at `ask`: its verdict is "waiting" and no edge matches it.
const parked = await runFlowRunnerFlow({ ...setup, input: {} });
console.log(show(parked));

// Run 2: same session, new input. Accepted earlier visits are skipped; `ask` runs again.
const resumed = await runFlowRunnerFlow({ ...setup, input: { answers: "yes" }, resume: "accepted-only" });
console.log(show(resumed));
```

```sh
BAGELWERK_RECORDS=off node example.mjs
```

```text
demo.draft > demo.review > demo.draft > demo.review > demo.ask
demo.draft (skipped) > demo.review (skipped) > demo.draft (skipped) > demo.review (skipped) > demo.ask > demo.finish
```

`BAGELWERK_RECORDS=off` skips the local [Record Store](#records-and-artifacts) for this demo.

## Install

```sh
npm install bagelwerk
```

Requires Node.js. Only these entry points are supported; anything under `dist/` is internal and the package refuses imports from it.

| Entry point | What it is for |
|---|---|
| `bagelwerk` | Flows, Nodes, the Flow Runner (`runFlowRunnerFlow`, `runFlowRunnerNode`, resume and acceptance), agent harnesses, and the Record Store as `records` |
| `bagelwerk/runtime` | Helpers for code running inside a Node: `resolveRunDir`, `writeArtifactFile`, `readAcceptedArtifactText`, `listAcceptedArtifacts`, `extractJsonText` |
| `bagelwerk/flow-runner-cli` | Path of the Flow Runner CLI, for running it with `node`. Also installed as the `bagelwerk-flow-runner` command |

## Concepts

- **Flow**: the shape of a workflow. A Flow lists its Nodes, the first Node to run (`initial`), and the edges between Nodes. It is plain JSON-serializable data, so it can be stored, diffed and drawn.
- **Node**: the executable unit. A Node has a type (its `execute` function plus parameter validation) and a configuration (its parameters). It returns a `status` (`completed`, `failed` or `timed_out`), an optional `note`, and an optional `payload`.
- **Flow Runner**: the headless service that executes a Flow (`runFlowRunnerFlow`) or one Node (`runFlowRunnerNode`) and reports progress as events.
- **Run tree**: the record of a run. It lists every Node visit in order, with its status, its verdict if any, whether it was accepted, and whether it was skipped on resume.
- **Accepted result**: the result a downstream Node may depend on. Accepted artifacts are what resume reads and what later Nodes read with `readAcceptedArtifactText`.

### Edges and verdicts

An edge connects two Nodes. Without `on`, it is taken when the Node completes. `on` can be `completed`, `failed` or `timed_out`.

A Node can also return a **verdict**: an object payload with a string `verdict` field, for example `{ status: "completed", payload: { verdict: "revise" } }`. An edge may name the verdicts it accepts with `verdict: "revise"` or `verdict: ["revise", "retry"]`. The next Node is chosen like this:

1. Take the edges from the Node whose `on` matches its status.
2. If any of those name the verdict the Node returned, use only those.
3. Otherwise use the ones with no `verdict` as the fallback.
4. If more than one edge is left, the run fails with an error.
5. If none is left, the run **ends cleanly** at that Node.

A Node that returns no verdict routes only on `on`, exactly as before. Rule 5 is how a flow parks: a Node returns `waiting`, nothing matches, and the run ends without an error.

### Two kinds of limit

Loops need `iteration: { allowCycles: true }`. Two different limits bound them, and they behave differently:

| | Set where | When reached | Meant for |
|---|---|---|---|
| `visitLimit: { max, to }` on a Node in the flow | The flow definition | The run **goes to `to`** instead and emits a `visit-limit-routed` event. It never throws. | A loop that is expected to stop, such as "at most 2 research passes, then give up and go to `stalled`". |
| `iteration.maxVisitsPerNode` and `iteration.maxNodeVisits` | The call to the runner | The run **throws**. | A watchdog against a flow that loops when it should not. |

Set a `visitLimit` below the watchdog. A flow that has a `visitLimit` and is run without `allowCycles` is rejected before anything runs. `to` must be a Node of the same Flow.

### Stop and resume

A run can end before the Flow is finished: a verdict with no matching edge, an `executionPlan` that stops after a chosen Node (`{ kind: "prefix", stopAfter: "demo.ask" }`), or a failure. To continue, call the runner again with the same `sessionId` and `resume: "accepted-only"`, and new `input` if you have it.

- Resume skips a visit only if that exact visit happened and was accepted before. In a loop, the second visit of a Node runs even though its first visit is accepted.
- Visit counts carry across the stop. A `visitLimit` of 2 and `maxVisitsPerNode` count visits from both runs.
- A Node that ends on a `waiting` verdict is not accepted, so the resumed run runs it again, and it and the Nodes after it receive the new `input`.
- Flows without loops or verdicts resume as they always did.

Limits: a Node's accepted artifacts are those of its latest accepted visit, so in a loop a replayed earlier visit leaves downstream Nodes reading that latest copy. Resume assumes the resumed run walks the same path as the run before it. There is no pause state or cancellation; a stopped run is simply a finished run that you resume.

For the details, see the [Flow Runner guide](https://github.com/aptlyundecided/bagelwerk/blob/main/src/core/flow-runner/README.md) and the [Flow config guide](https://github.com/aptlyundecided/bagelwerk/blob/main/src/core/flows/README.md).

## Records and artifacts

Every Node run writes durable files (inputs, outputs, accepted results, logs and the run tree) under the `artifactRoot` you pass to the runner. Downstream Nodes read upstream results from those paths, and resume depends on them, so do not move or delete an artifact root while you still want to resume from it.

Runs are also recorded in the **Record Store**: an embedded Postgres-compatible database (PGlite) under `.artifacts/records/` in the working directory. It decides which run is accepted, and it holds the run trees that resume reads. Set `BAGELWERK_RECORDS=off` to disable it, and `BAGELWERK_RECORDS_DIR` to move it. See the [Record Store guide](https://github.com/aptlyundecided/bagelwerk/blob/main/src/core/records/README.md).

## Reading an exact execution

To read a particular step's output, keep `executionReferenceFromRun(result)` from the run and call `readExecutionOutput({ execution, qualifiedNodePath, artifact })`. Do not use the session's latest output for this.

## Local telemetry (optional)

Pass `createExecutionObserver({ socketPath, executionId, childEventSources }).onEvent` to the runner and call the observer's `close()` in a `finally` block. Supply the same execution ID to your listener; it correlates telemetry and does not replace the durable execution reference. Events and idle heartbeats are versioned NDJSON with a sequence number. A missing or stalled listener loses frames, never work. Only opt in to child-event sources whose payloads you intend to expose to that local listener, and put the socket in a user-private directory.

## Running agents

Nodes can run an AI agent through a harness: Claude Code (`claude`), Cursor (`cursor-agent`), opencode or pi, selected with `FLOW_AGENT_RUNTIME`. Each harness must be installed and signed in separately. Agent-backed runs spend model quota; nothing in this README does. `openAntigravitySession` embeds the `agy acp` CLI in an authorized host; it is a session SDK, not a selectable Flow runtime (see the [session SDK guide](https://github.com/aptlyundecided/bagelwerk/blob/main/src/core/agent-execution/README.md#antigravity-acp-session-sdk)).

## Contributing and working from source

```sh
git clone https://github.com/aptlyundecided/bagelwerk.git
cd bagelwerk
npm ci
npm run build
npm run test
npm run package:check
```

`npm run test` uses no live models. `npm run package:check` packs the tarball, refuses files that should not ship, installs it into an empty folder, and runs a Flow there. The repository also contains a guided tour you can run without model cost (`npm run flow:tour -- --present --auto`) and a Flow scaffold (`npm run flow:init`); see [GETTING-STARTED.md](https://github.com/aptlyundecided/bagelwerk/blob/main/GETTING-STARTED.md). The architecture rules and vocabulary are in [CONTEXT.md](https://github.com/aptlyundecided/bagelwerk/blob/main/CONTEXT.md) and [UBIQUITOUS_LANGUAGE.md](https://github.com/aptlyundecided/bagelwerk/blob/main/UBIQUITOUS_LANGUAGE.md). Release notes are in [changelog/](https://github.com/aptlyundecided/bagelwerk/tree/main/changelog).

## License

Bagelwerk is licensed under the [Mozilla Public License, v. 2.0](https://github.com/aptlyundecided/bagelwerk/blob/main/LICENSE).
