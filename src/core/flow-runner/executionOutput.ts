import { open, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { FlowRunnerFlowRunResult, FlowRunnerNodeRunResult } from "./flowRunnerCore";
import { flowRunnerFlowRoot, flowRunnerNodeRoot, sanitizeFlowRunnerRecordPathPart } from "./runRecords";

/** Persist this trusted, local locator, not a session name or an accepted selection. */
export type ExecutionReference = {
  version: 1;
  runDir: string;
  sessionId: string;
  flowId: string;
  startedAt: string;
  /** Only needed when the runner wrote relative paths into the tree. */
  recordCwd?: string;
} & ({ kind: "flow" } | { kind: "node"; qualifiedNodePath: string });

export function executionReferenceFromRun<T>(run: FlowRunnerFlowRunResult<T> | FlowRunnerNodeRunResult<T>): ExecutionReference {
  const { sessionId, flowId, runDir } = run.record;
  const common = { version: 1 as const, sessionId, flowId, runDir: path.resolve(runDir), ...(!path.isAbsolute(runDir) ? { recordCwd: process.cwd() } : {}) };
  if ("runTree" in run) return { ...common, kind: "flow", startedAt: run.runTree.startedAt };
  if (run.skipped) throw new Error("A skipped node has no execution of its own");
  return { ...common, kind: "node", startedAt: run.launchSnapshot.launchedAt, qualifiedNodePath: run.launchSnapshot.qualifiedNodePath };
}

const treeSchema = z.object({
  schemaVersion: z.literal(1), sessionId: z.string(), flowId: z.string(), startedAt: z.string(),
  nodes: z.array(z.object({ qualifiedNodePath: z.string(), runDir: z.string(), skipped: z.boolean().optional(), launchedAt: z.string().optional() })),
});
const snapshotSchema = z.object({ qualifiedNodePath: z.string(), flowId: z.string(), launchedAt: z.string(), expectedArtifacts: z.array(z.object({ key: z.string(), relativePath: z.string() })) });
const emissionsSchema = z.array(z.object({ key: z.string().optional(), relativePath: z.string(), exists: z.boolean() }));

function checkRecordPart(value: string): void {
  if (!value || [".", ".."].includes(sanitizeFlowRunnerRecordPathPart(value))) throw new Error("Invalid execution record identifier");
}

function checkRunDir(dir: string, owner: string): void {
  if (!/^run-\d+$/.test(path.basename(dir)) || path.dirname(dir) !== path.join(owner, "runs")) throw new Error("Not a retained run directory for this execution");
}

function checkArtifactPath(name: string): void {
  if (!name || path.win32.isAbsolute(name) || /[:\0]/.test(name) || (path.sep !== "\\" && name.includes("\\")) || name.split(/[\\/]/).some(p => !p || p === "." || p === "..")) {
    throw new Error(`Invalid relative output name: ${name}`);
  }
}

// Do not follow links in the record tree (including links to other runs or mutable surfaces).
// Resolve the trusted artifact root separately: macOS temp directories, for example, have a symlink above them.
export class ExecutionOutputTooLargeError extends Error {}

async function readRetainedFile(root: string, file: string, maxBytes?: number): Promise<Buffer> {
  const relative = path.relative(root, file);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("File outside execution records");
  const canonical = await realpath(file);
  if (canonical !== path.join(await realpath(root), relative)) throw new Error("Linked execution record or output is not supported");
  if (!(await stat(canonical)).isFile()) throw new Error("Execution output is not a regular file");
  if (maxBytes === undefined) return readFile(canonical);
  const handle = await open(canonical, 'r');
  try {
    const { size } = await handle.stat();
    if (size > maxBytes) throw new ExecutionOutputTooLargeError('Output exceeds the requested byte limit');
    const data = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(data, offset, size - offset, offset);
      if (!bytesRead) throw new Error('Retained output changed during read');
      offset += bytesRead;
    }
    return data;
  } finally { await handle.close(); }
}

export async function readExecutionOutput({ execution, qualifiedNodePath, artifact, maxBytes }: {
  /** Reject oversized output before allocating or reading its contents. */
  maxBytes?: number;
  execution: ExecutionReference;
  qualifiedNodePath: string;
  /** Emitted key, declared key, or relative output path. */
  artifact: string;
}): Promise<Buffer> {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) throw new RangeError('Invalid output size limit');
  checkArtifactPath(artifact);
  checkRecordPart(qualifiedNodePath);
  checkRecordPart(execution.sessionId);
  if (execution.version !== 1 || !["node", "flow"].includes(execution.kind) || !path.isAbsolute(execution.runDir) || path.resolve(execution.runDir) !== execution.runDir || !execution.startedAt) {
    throw new Error("Invalid execution reference");
  }
  // Node: <root>/<session>/nodes/<node>/runs/run-N. Flow: <root>/<session>/__flow__/runs/run-N.
  const artifactRoot = path.resolve(execution.runDir, execution.kind === "node" ? "../../../../.." : "../../../..");
  const nodeRoot = flowRunnerNodeRoot(artifactRoot, execution.sessionId, qualifiedNodePath);
  const readJson = async (dir: string, file: string): Promise<unknown> => JSON.parse((await readRetainedFile(artifactRoot, path.join(dir, file))).toString("utf8"));
  let nodeRunDir = execution.runDir;
  let launchedAt: string | undefined = execution.startedAt;
  if (execution.kind === "flow") {
    checkRunDir(execution.runDir, flowRunnerFlowRoot(artifactRoot, execution.sessionId));
    const tree = treeSchema.parse(await readJson(execution.runDir, "run-tree.json"));
    if (tree.flowId !== execution.flowId || tree.sessionId !== execution.sessionId || tree.startedAt !== execution.startedAt) throw new Error("Flow execution record does not match reference");
    const visits = tree.nodes.filter(n => n.qualifiedNodePath === qualifiedNodePath);
    if (!visits.length) throw new Error(`Node not in this execution: ${qualifiedNodePath}`);
    if (visits.length !== 1) throw new Error(`Ambiguous node: ${qualifiedNodePath} had multiple visits`);
    const [visit] = visits;
    if (visit.skipped) throw new Error(`Node was skipped in this execution: ${qualifiedNodePath}`);
    if (!path.isAbsolute(visit.runDir) && (!execution.recordCwd || !path.isAbsolute(execution.recordCwd))) throw new Error("Missing base for relative node run record");
    nodeRunDir = path.resolve(execution.recordCwd ?? execution.runDir, visit.runDir);
    launchedAt = visit.launchedAt;
  } else if (execution.qualifiedNodePath !== qualifiedNodePath) {
    throw new Error(`Wrong node for this execution: ${qualifiedNodePath}`);
  }
  checkRunDir(nodeRunDir, nodeRoot);
  const snapshot = snapshotSchema.parse(await readJson(nodeRunDir, "launch-snapshot.json"));
  if (snapshot.qualifiedNodePath !== qualifiedNodePath || (launchedAt !== undefined && snapshot.launchedAt !== launchedAt) || (execution.kind === "node" && snapshot.flowId !== execution.flowId)) {
    throw new Error("Node execution record does not match reference");
  }
  const emissions = emissionsSchema.parse(await readJson(nodeRunDir, "artifact-events.json"));
  const declared = new Set(snapshot.expectedArtifacts.filter(a => a.key === artifact).map(a => a.relativePath));
  const matches = emissions.filter(a => a.key === artifact || a.relativePath === artifact || declared.has(a.relativePath));
  if (!matches.length) throw new Error(`Output not recorded by this node: ${artifact}`);
  const [output] = matches;
  if (declared.size > 1 || (declared.size && !declared.has(output.relativePath)) || matches.length !== 1 || emissions.filter(a => a.relativePath === output.relativePath).length !== 1) {
    throw new Error(`Ambiguous output: ${artifact}`);
  }
  if (!output.exists) throw new Error(`Output was not produced: ${artifact}`);
  checkArtifactPath(output.relativePath);
  if (/^(?:launch-snapshot|events|artifact-events|artifact-existence|node-result)\.json$/i.test(output.relativePath)) throw new Error("Output collides with a runner record");
  return readRetainedFile(artifactRoot, path.join(nodeRunDir, output.relativePath), maxBytes);
}
