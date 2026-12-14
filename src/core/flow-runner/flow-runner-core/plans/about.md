# Execution-plans behavior

Owns whole-Flow orchestration over resolved Flow graphs.

## Includes

- Whole-flow execution.
- Prefix execution.
- Lane execution with bounded concurrency and optional join.
- Iteration/cycle guards: the run-wide watchdog (`maxNodeVisits`, `maxVisitsPerNode`) throws.
- Per-node routing limits (`visitLimit` in the flow definition): entering a node past its `max` routes to its `to` node and emits `visit-limit-routed`; never throws. Requires `iteration.allowCycles`, checked before the run starts.
- Flow-level run records and run-tree persistence.

## Invariants

- Execution-plan names stay neutral: `whole-flow`, `prefix`, `lanes`.
- This behavior coordinates traversal and node-run behavior; domain-specific modes map in from adapters.

- Resume skips per visit using the earlier run tree (see `../resume/about.md`); visits replayed from it count toward `maxVisitsPerNode` and `visitLimit`.
