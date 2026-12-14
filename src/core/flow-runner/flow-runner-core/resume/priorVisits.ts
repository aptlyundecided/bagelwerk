import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { flushRecords, getRecordStore, recordsEnabled } from "../../../records/mirror/recordsMirror";
import { flowRunnerFlowRoot, type FlowRunnerRunTree, type FlowRunnerRunTreeNode } from "../../runRecords";

/** The visits that happened in earlier runs of a session, by Node path, oldest first. */
export type PriorVisits = Map<string, FlowRunnerRunTreeNode[]>;

/**
 * Read the visits of the newest earlier run in the session. A run tree lists every visit of that run in order,
 * and a resumed run's tree includes the visits it replayed, so the newest tree is the whole trail so far.
 * The Record Store is read first (it holds the run tree), then `run-tree.json` in the run directories.
 * Undefined when no earlier run left a tree, in which case resume falls back to per-node skipping.
 * Call before beginning the new run: beginning one replaces `latest/`.
 */
export async function loadPriorVisits(params: { artifactRoot: string; sessionId: string }): Promise<PriorVisits | undefined> {
  const tree = await latestRunTree(params);
  if (!tree || !Array.isArray(tree.nodes)) return undefined;
  const visits: PriorVisits = new Map();
  for (const node of tree.nodes) visits.set(node.qualifiedNodePath, [...(visits.get(node.qualifiedNodePath) ?? []), node]);
  return visits;
}

async function latestRunTree(params: { artifactRoot: string; sessionId: string }): Promise<FlowRunnerRunTree | undefined> {
  if (recordsEnabled()) {
    const store = await getRecordStore().catch(() => undefined);
    if (store) {
      await flushRecords().catch(() => undefined);
      const tree = await store.latestFlowRunTree(params.artifactRoot, params.sessionId).catch(() => undefined);
      if (tree) return tree as FlowRunnerRunTree;
    }
  }
  const runsDir = path.join(flowRunnerFlowRoot(params.artifactRoot, params.sessionId), "runs");
  const names = (await readdir(runsDir).catch(() => [] as string[])).filter((name) => /^run-\d+$/.test(name)).sort().reverse();
  for (const name of names) {
    const tree = await readFile(path.join(runsDir, name, "run-tree.json"), "utf8").then((text) => JSON.parse(text) as FlowRunnerRunTree, () => undefined);
    if (tree) return tree;
  }
  return undefined;
}

/**
 * Whether visit number `visit` (1-based) of a Node may be skipped on resume, given its accepted result is present.
 * - A visit that ended on a `waiting` verdict is never skipped: it is where the run stopped for new input.
 * - With a trail for the Node, only a visit that actually happened and was accepted is skipped, so a later
 *   visit of a node in a loop runs. A single visit that was not accepted keeps the earlier behavior (an
 *   acceptance made outside the run still counts), unless the Node has other visits recorded. A failed visit that
 *   a later accepted visit of the same Node superseded counts as covered by that acceptance, as before.
 * - With no trail for the Node (no earlier run tree, or one that never visited it) only the first visit is skipped,
 *   which is what a Node outside any loop always is.
 */
export function mayResumeSkipVisit(prior: PriorVisits | undefined, qualifiedNodePath: string, visit: number): boolean {
  const trail = prior?.get(qualifiedNodePath);
  if (!trail || trail.length === 0) return visit === 1;
  const earlier = trail[visit - 1];
  if (!earlier) return false;
  if (earlier.verdict === "waiting") return false;
  // A failed visit that a later accepted visit of the same Node superseded (a retry) is covered by that acceptance.
  const superseded = trail.slice(visit).some((later) => later.accepted && later.verdict !== "waiting");
  return earlier.accepted || superseded || (trail.length === 1 && visit === 1);
}

export function priorVisitVerdict(prior: PriorVisits | undefined, qualifiedNodePath: string, visit: number): string | undefined {
  return prior?.get(qualifiedNodePath)?.[visit - 1]?.verdict;
}
