import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import { flushRecords, getRecordStore, recordsEnabled } from "../../../records/mirror/recordsMirror";
import type { RecordStore } from "../../../records/store/recordStore";
import { flowRunnerAcceptedDir, flowRunnerFileExists, flowRunnerSessionRoot } from "../../runRecords";
import type { FlowRunnerResolvedFlow } from "../api/contracts";

/**
 * Every Node downstream of qualifiedNodePath, at any distance: reached by an edge, or reading its accepted
 * artifacts. Loop-back edges (to a Node still on the walk from the initial Node) are not followed, so a retry
 * loop does not make the Nodes before qualifiedNodePath downstream of it. Returned in resolved-graph order.
 */
export function flowRunnerDependentNodePaths<TInput>(resolvedFlow: FlowRunnerResolvedFlow<TInput>, qualifiedNodePath: string): string[] {
  const { nodesByPath, edges, initialNodePath } = resolvedFlow.resolved;
  if (!nodesByPath[qualifiedNodePath]) throw new Error(`Unknown Flow Runner Node path: ${qualifiedNodePath}`);
  // An accepted artifact can name its source by nodeId rather than qualified path (see preflight).
  const byNodeId = new Map(Object.values(nodesByPath).map((node) => [node.node.nodeId, node.qualifiedPath]));
  const canonical = (ref: string) => (nodesByPath[ref] ? ref : byNodeId.get(ref) ?? ref);

  const next = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    if (from === to || !nodesByPath[from] || !nodesByPath[to]) return;
    next.set(from, [...(next.get(from) ?? []), to]);
  };
  for (const edge of edges) link(edge.fromQualifiedPath, edge.toQualifiedPath);
  for (const node of Object.values(nodesByPath)) {
    for (const dependency of node.acceptedArtifacts) link(canonical(dependency.fromQualifiedPath), node.qualifiedPath);
  }

  // Drop loop-back edges with a depth-first walk from the initial Node, then from any Node it never reached.
  const forward = new Map<string, string[]>();
  const state = new Map<string, "open" | "done">();
  const walk = (from: string) => {
    state.set(from, "open");
    for (const to of next.get(from) ?? []) {
      if (state.get(to) === "open") continue;
      forward.set(from, [...(forward.get(from) ?? []), to]);
      if (!state.has(to)) walk(to);
    }
    state.set(from, "done");
  };
  for (const start of [initialNodePath, ...Object.keys(nodesByPath)]) if (!state.has(start)) walk(start);

  const reached = new Set<string>();
  const queue = [qualifiedNodePath];
  while (queue.length > 0) {
    for (const to of forward.get(queue.shift()!) ?? []) {
      if (to === qualifiedNodePath || reached.has(to)) continue;
      reached.add(to);
      queue.push(to);
    }
  }
  return Object.keys(nodesByPath).filter((nodePath) => reached.has(nodePath));
}

export type WithdrawFlowRunnerAcceptancesParams = {
  artifactRoot: string;
  sessionId: string;
  nodePaths: string[];
  /** Defaults to the active Record Store. */
  store?: RecordStore;
};

export type WithdrawFlowRunnerAcceptancesResult = {
  /** The Nodes that had an accepted result before this call. */
  withdrawn: string[];
};

/**
 * Withdraw the accepted results of these Nodes, so preflight no longer finds them and an accepted-only resume
 * runs them again. The acceptance is withdrawn in the Record Store, which would otherwise rebuild `accepted/`,
 * and the `accepted/` directory is removed. The Node runs themselves, and their artifacts, are kept.
 */
export async function withdrawFlowRunnerAcceptances(params: WithdrawFlowRunnerAcceptancesParams): Promise<WithdrawFlowRunnerAcceptancesResult> {
  const artifactRoot = path.resolve(params.artifactRoot);
  let store = params.store;
  if (!store && recordsEnabled()) {
    store = await getRecordStore();
    // [@agents-focus] Removing accepted/ alone is undone by the next sync from the store, so fail instead. see: src/core/records/materialize/materialize.ts
    if (!store) throw new Error("The Record Store is unavailable, so accepted results cannot be withdrawn: resume would restore them from it.");
  }
  // A Node accepted moments ago may still be queued for the store; withdraw after it lands, not before.
  if (store) await flushRecords();

  const current = store ? await store.listCurrentAcceptances(artifactRoot, params.sessionId) : [];
  const aliasDirs = await acceptedAliasDirs(artifactRoot, params.sessionId);
  const withdrawn: string[] = [];
  for (const nodePath of params.nodePaths) {
    const acceptances = current.filter((acceptance) => acceptance.node_path === nodePath || acceptance.alias_for === nodePath);
    const dirs = new Set([
      ...[nodePath, ...acceptances.map((acceptance) => acceptance.node_path)].map((part) => flowRunnerAcceptedDir(artifactRoot, params.sessionId, part)),
      ...(aliasDirs.get(nodePath) ?? []),
    ]);
    const hadFiles = (await Promise.all([...dirs].map((dir) => flowRunnerFileExists(path.join(dir, "accepted-selection.json"))))).some(Boolean);
    if (store) await store.apply(store.unacceptStatements(artifactRoot, params.sessionId, nodePath));
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
    if (hadFiles || acceptances.length > 0) withdrawn.push(nodePath);
  }
  return { withdrawn };
}

/**
 * The nodeId copies of accepted/ in a session, by the qualified path they stand in for. A Node whose nodeId
 * differs from its path is accepted twice, and preflight falls back to the nodeId copy, so withdrawing must
 * remove it too. Read from the files, because with records off the store cannot say where they are.
 */
async function acceptedAliasDirs(artifactRoot: string, sessionId: string): Promise<Map<string, string[]>> {
  const nodesDir = path.join(flowRunnerSessionRoot(artifactRoot, sessionId), "nodes");
  const byPath = new Map<string, string[]>();
  const entries = await readdir(nodesDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const acceptedDir = path.join(nodesDir, entry.name, "accepted");
    const selection = await readFile(path.join(acceptedDir, "accepted-selection.json"), "utf8").then((text) => JSON.parse(text) as { aliasForQualifiedNodePath?: unknown }, () => undefined);
    const aliasFor = selection?.aliasForQualifiedNodePath;
    if (typeof aliasFor === "string") byPath.set(aliasFor, [...(byPath.get(aliasFor) ?? []), acceptedDir]);
  }
  return byPath;
}
