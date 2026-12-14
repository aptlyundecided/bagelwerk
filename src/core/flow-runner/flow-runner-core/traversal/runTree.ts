import { edgeVerdictMatches, readNodeVerdict } from "../../../nodes/graph";
import type { FlowRunnerRunTreeNode } from "../../runRecords";
import type { FlowRunnerNodeRunResult, FlowRunnerResolvedFlow } from "../api/contracts";

export function nodeTreeRecord<TInput>(run: FlowRunnerNodeRunResult<TInput>): FlowRunnerRunTreeNode {
  const output = run.runResult.working.outputsByNodeId[run.launchSnapshot.nodeId];
  return {
    launchedAt: run.launchSnapshot.launchedAt,
    qualifiedNodePath: run.launchSnapshot.qualifiedNodePath,
    nodeId: run.launchSnapshot.nodeId,
    status: output?.status ?? "unknown",
    ...(readNodeVerdict(output?.payload) ? { verdict: readNodeVerdict(output?.payload) } : {}),
    ...(output?.note ? { note: output.note } : {}),
    runDir: run.record.runDir,
    latestDir: run.record.latestDir,
    acceptedDir: run.record.acceptedDir,
    accepted: run.accepted,
    ...(run.skipped ? { skipped: true, skipReason: "resume-accepted" } : {}),
  };
}

export function nextResolvedNodePath<TInput>(args: {
  resolvedFlow: FlowRunnerResolvedFlow<TInput>;
  fromQualifiedPath: string;
  status: string;
  /** The verdict the node returned, if any (see `readNodeVerdict`). */
  verdict?: string;
  allowedNodePaths?: Set<string>;
}): string | undefined {
  const onMatches = args.resolvedFlow.resolved.edges.filter(
    (edge) => edge.fromQualifiedPath === args.fromQualifiedPath && edge.on === args.status && (!args.allowedNodePaths || args.allowedNodePaths.has(edge.toQualifiedPath)),
  );
  // Edges naming a verdict are more specific than edges with only `on`: when any verdict edge matches, only
  // those are candidates; otherwise the plain `on` edges are the fallback. No candidate ends the run cleanly.
  const verdictMatches = onMatches.filter((edge) => edge.verdict !== undefined && edgeVerdictMatches(edge.verdict, args.verdict));
  const matches = verdictMatches.length > 0 ? verdictMatches : onMatches.filter((edge) => edge.verdict === undefined);
  if (matches.length > 1) throw new Error(`Flow Runner found multiple next nodes from '${args.fromQualifiedPath}' for status '${args.status}'.`);
  return matches[0]?.toQualifiedPath;
}
