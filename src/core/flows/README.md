# `src/core/flows`

Emerging **Flow** surface for the next-runtime workspace.

## Intent

This directory owns the canonical config-first **Flow** model:

- nested source **Flow** authoring
- Flow boundary composition for reusable child Flows
- references to configured **Nodes** by `nodeId`
- compilation into one resolved graph with qualified Node paths
- execution helpers that reuse the leaf Node runtime seam

## File map

- `config/` — canonical Flow config, resolved-graph types, compilation, configured-flow execution helpers, and Flow runtime event derivation.
- `generic/queue-processor/` — reusable dynamic Flow queue runner for spinning up bounded parallel Flow work items from runtime-discovered work.

## Runtime events

Flow Runner emits the canonical execution event stream for real Flow runs, including Flow boundary observations and Node progress. Flow Workbench may derive or mirror comparable events for developer-mode inspection, but it is not the production event authority.

A rendered event stream can include first-class Flow boundary observations alongside Node graph lines:

```text
⬢ FLOW enter parent-flow reason=run-start
⬢ FLOW enter parent-flow.child-flow reason=run-start
◉ NODE graph start ...
⬢ FLOW exit parent-flow.child-flow reason=node-transition
⬢ FLOW transit parent-flow.child-flow -> parent-flow
⬢ FLOW enter parent-flow.next-child-flow reason=node-transition
```

Events are derived from resolved Node `flowPath` metadata and Node transitions; they do **not** introduce a nested Flow runtime loop. Flow Runner persists its canonical run events under the run root, while Flow Workbench persists developer-mode per-run events in `flow-events.json` with shape:

```json
{ "schemaVersion": 1, "events": [] }
```

## Execution Policy

A Flow may declare `executionPolicy` to provide inherited execution settings for descendant Nodes. V1 wires only the `agent` section for harness/model/provider selection. Policy is contextual: it changes how Nodes run, not which Nodes own contracts or artifacts.

Inheritance is Flow-scoped:

1. parent Flow policy is inherited by child Flows
2. child Flow policy fields override parent Flow fields
3. Workbench/CLI run overlays may override policy globally or for qualified Flow paths

Per-Flow/per-Node `.env` variables are not an accepted policy surface; `.env` is for global defaults and secrets.

## Boundary composition

A parent Flow may use a child Flow key as an orchestration boundary:

- `initial: "child-flow"` enters the child at its declared initial Node.
- `to: "child-flow"` enters the child at its declared initial Node.
- `from: "child-flow"` attaches to inferred child exit Nodes: child Nodes with no child-local outgoing edge.

Compilation still produces one flat resolved Node graph. Normal `runConfiguredFlow(...)` execution remains sequential and follows exactly one matching Node edge at a time.

## Verdict branches and per-node limits

Both are plain data in the flow definition, so a viewer can draw them from the JSON.

**Verdict.** A Node declares a verdict by returning an object payload with a string `verdict` field: `{ status: "completed", payload: { verdict: "blockers" } }` (`readNodeVerdict` in `nodes/graph/nodeVerdict.ts`). Nodes with no such field have no verdict and behave exactly as before. An edge may add `verdict: "name"` or `verdict: ["a", "b"]` next to `on`:

```json
{ "from": "review", "to": "rewrite", "verdict": "revise" }
```

Routing from a node, deterministic:

1. Candidates are the edges whose `on` equals the node status.
2. If any candidate names a verdict that matches, only those matching verdict edges are considered.
3. Otherwise the candidates with no `verdict` are the fallback (an edge with only `on` behaves as it always has).
4. Exactly one edge must remain; more than one is an error. No edge remaining ends the run cleanly, with no error. That is how a flow parks: a `waiting` verdict with no `waiting` edge stops the run.

The verdict is recorded on the run tree node (`verdict`).

**Per-node routing limit.** A Node ref may set `visitLimit: { "max": 2, "to": "stalled" }`. The Node may be entered at most `max` times in one run; when the graph would route into it again, the run goes to `to` instead and emits a `visit-limit-routed` event (`from`, `limited`, `to`, `max`). This is normal routing and never throws. A `visitLimit` needs loops, so running such a flow without `iteration: { allowCycles: true }` is rejected before anything runs. `to` must be a Node or child Flow of the same Flow (or a qualified path).

**Not the same as the watchdog.** `iteration.maxVisitsPerNode` / `maxNodeVisits` are run-wide limits supplied by the caller that throw when a flow loops when it should not. `visitLimit` is configured per Node in the flow definition and routes. Use a `visitLimit` below the watchdog for expected bounded loops.

Both are enforced by the Flow Runner (`flow-runner/`). Verdict edges are also compiled into the `runNodeGraph` predicates (`when`), where an unmatched verdict on a completed node ends at `done`; `visitLimit` is not enforced by that path. Visit counts carry across a resume: the resumed run replays the earlier visits (skipping the accepted ones), so a `visitLimit` or `maxVisitsPerNode` counts visits from both runs. See `flow-runner/flow-runner-core/resume/about.md`.

Example (`flow-runner/verdictRouting.test.ts`):

```json
{
  "initial": "research",
  "nodes": {
    "research": { "nodeId": "research", "visitLimit": { "max": 2, "to": "stalled" } },
    "review": { "nodeId": "review" },
    "stalled": { "nodeId": "stalled" },
    "done": { "nodeId": "done" }
  },
  "edges": [
    { "from": "research", "to": "review" },
    { "from": "review", "to": "research", "verdict": "revise" },
    { "from": "review", "to": "done", "verdict": "clear" }
  ]
}
```

## Parallel child Flow runner

`runConfiguredFlowWithParallelFlows(...)` is the first Flow-level parallel execution seam. It keeps Node contracts intact while allowing configured child Flow boundaries to run concurrently:

1. Run the root flow sequentially through an `after` Node.
2. Start declared child Flow branches in parallel from each branch Flow's initial Node.
3. Stop each branch at that Flow's exit Node(s), preserving Node-scoped outputs.
4. Merge branch working contexts and resume at a declared `join` Node.

This intentionally makes **Flow boundaries** the concurrency unit instead of arbitrary Node fan-out. Joins still consume Node-scoped outputs/artifacts; Flow boundaries do not become artifact owners.

## Generic queue processor Flow

`runQueueProcessorFlow(...)` handles runtime-discovered work queues where the number of Flow work items is not known at authoring time. It accepts a list of `workItems`, each with its own Flow, runs those work items with bounded concurrency, waits for all started work items to complete, and returns ordered per-work-item results. This is intended for surfaces like comment nit-pick batching, where 14 changed files can become 7 two-file Flow work items.

Resume/fork execution is different from normal orchestration: every resolved Node path is a valid re-entry target, and `runConfiguredFlowFromNode(...)` starts at that Node and continues downstream.

## Invariant

**Flows** are structural/scheduling boundaries. Contracts belong to **Nodes**. Nested Flow composition keeps artifacts Node-scoped; use Transition Nodes for nontrivial handoffs between child Flows. Flow runtime events are observability derived from the flat resolved graph, not Flow-level output contracts.

## Partial queue outcomes

Parallel continuation remains permitted. Its result records `continuation` with a reason and unsuccessful Node paths. Queue items with a completed final Node but unsuccessful retained outputs are reported as `partial`, with separate partial counts. `stopOnFirstFailure` still applies to failed/timed-out items, not tolerated partial work. See [recovery intent contracts](../flow-runner/intent-contracts.md).
