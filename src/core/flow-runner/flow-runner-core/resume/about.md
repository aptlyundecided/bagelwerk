# Resume behavior

Owns opt-in accepted-output resume checks.

## Includes

- Detecting accepted selections for a resolved Node path.
- Verifying required accepted artifacts exist.
- Producing skipped run-tree nodes for resume hits.
- Withdrawing accepted results (`withdraw.ts`) so a resume runs those Nodes again, and finding the Nodes downstream of one (`flowRunnerDependentNodePaths`).

## Resume on a loop, and parking on `waiting`

Resume (`resume: "accepted-only"`) is decided per **visit**, not per Node. Before the new run begins, `priorVisits.ts` reads the newest earlier run tree of the session (the Record Store's `flow_runs.run_tree`, else `run-tree.json` in the run directories). A resumed run's tree includes the visits it replayed, so that tree is the whole trail. The Nth visit of a Node in the new run is skipped only when the trail's Nth visit of that Node happened and was accepted (and its accepted result is still present). Later visits run. A failed visit that a later accepted visit of the same Node superseded still counts as covered, as before. With no trail for a Node, only its first visit can be skipped, which is all a Node outside a loop ever has, so flows without loops resume exactly as before.

Because the walk replays the earlier visits, visit counts are restored by the replay: `iteration` events, `maxVisitsPerNode` and `visitLimit` count visits from both runs. Redoing a visit that did not complete is the same visit, not a new one. A skipped visit keeps the `verdict` of the visit it stands for, so verdict edges route the same way. Old run trees (no verdicts, no per-visit data) resume as they did.

A Node that returns the verdict `waiting` is **not accepted**. With no edge for that verdict the run ends there; resuming in the same `sessionId` runs that Node again, then the Nodes after it, with the new `input`. No new call is needed: `runFlowRunnerFlow({ ...sameSetup, sessionId, input: answers, resume: "accepted-only" })`. Withdrawing is only for Nodes that *are* accepted and must run again. Limits: a Node's accepted `accepted/` copy is its latest accepted visit, so a replayed earlier visit of a looping Node leaves downstream Nodes reading that latest copy.

## Withdrawing

Running a Node again leaves the Nodes after it holding results made from its old output, and a resume would skip them. Withdraw them first: `withdrawExternalNodeAcceptance({ flowId, sessionId, qualifiedNodePath, include: "dependents" })`, or `withdrawFlowRunnerAcceptances` with your own list of Node paths.

Downstream means reached by an edge or by reading a Node's accepted artifacts, at any distance. Loop-back edges are not followed, so in a retry loop the Nodes before the one rerun stay accepted.

## Invariants

- Resume is opt-in and accepted-output based, and per visit on a loop.
- A `waiting` verdict is never accepted, so resume never skips it.
- Visit data is read from the run tree already in the Record Store; there is no separate visit-count file.
- Resume should not silently synthesize success unless accepted selection and required artifacts exist.
- Withdrawing must reach the Record Store, which otherwise restores `accepted/`. With records on but the store unavailable, it throws rather than only removing files.
- Withdrawing keeps Node runs and their artifacts. Only the acceptance and the `accepted/` copy go.
