# Resume behavior

Owns opt-in accepted-output resume checks.

## Includes

- Detecting accepted selections for a resolved Node path.
- Verifying required accepted artifacts exist.
- Producing skipped run-tree nodes for resume hits.
- Withdrawing accepted results (`withdraw.ts`) so a resume runs those Nodes again, and finding the Nodes downstream of one (`flowRunnerDependentNodePaths`).

## Withdrawing

Running a Node again leaves the Nodes after it holding results made from its old output, and a resume would skip them. Withdraw them first: `withdrawExternalNodeAcceptance({ flowId, sessionId, qualifiedNodePath, include: "dependents" })`, or `withdrawFlowRunnerAcceptances` with your own list of Node paths.

Downstream means reached by an edge or by reading a Node's accepted artifacts, at any distance. Loop-back edges are not followed, so in a retry loop the Nodes before the one rerun stay accepted.

## Invariants

- Resume is opt-in and accepted-output based.
- Resume should not silently synthesize success unless accepted selection and required artifacts exist.
- Withdrawing must reach the Record Store, which otherwise restores `accepted/`. With records on but the store unavailable, it throws rather than only removing files.
- Withdrawing keeps Node runs and their artifacts. Only the acceptance and the `accepted/` copy go.
