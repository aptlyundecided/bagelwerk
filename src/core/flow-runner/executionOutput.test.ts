import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createStaticNodeRegistry } from "../nodes/config";
import { ExecutionOutputTooLargeError, executionReferenceFromRun, readExecutionOutput, runFlowRunnerFlow, runFlowRunnerNode, type ExecutionReference } from ".";

const qualifiedNodePath = "retained.work";
const read = (execution: ExecutionReference, artifact = "report", node = qualifiedNodePath) => readExecutionOutput({ execution, artifact, qualifiedNodePath: node });

async function fixture(t: TestContext, retry = false) {
  const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "exact-output-"));
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  const source = path.join(artifactRoot, "current.bin");
  let attempts = 0;
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const nodeRegistry = createStaticNodeRegistry([{
    nodeType: "fixture", validateParams: value => value,
    execute: async () => {
      await writeFile(source, Buffer.from([0, 255, ++attempts]));
      return { status: retry && attempts === 1 ? "failed" : "completed" };
    },
    describeArtifacts: () => ({ outputs: [{ key: "report", label: "Report", relativePath: "out/report.bin" }] }),
    collectArtifacts: () => [{ key: "blob", label: "Report", path: source, relativePath: "out/report.bin" }],
  }]);
  return { artifactRoot, sessionId: "session", input: {}, nodeRegistry,
    flow: { ...dates, flowId: "retained", name: "fixture", initial: "work", nodes: { work: { nodeId: "work" } }, edges: retry ? [{ from: "work", to: "work", on: "failed" }] : [] },
    configuredNodes: [{ ...dates, nodeId: "work", nodeType: "fixture", name: "work", description: "fixture", params: {} }],
  };
}

test("flow and standalone handles read exact bytes after later runs of the same node", async t => {
  const setup = await fixture(t);
  const flow = await runFlowRunnerFlow(setup);
  const ref: ExecutionReference = JSON.parse(JSON.stringify(executionReferenceFromRun(flow)));
  // Even a lost/stale high-water mark must not overwrite the retained execution.
  await rm(path.join(path.dirname(flow.record.runDir), ".counter"));
  await rm(path.join(path.dirname(flow.nodeRuns[0].record.runDir), ".counter"));
  const standalone = executionReferenceFromRun(await runFlowRunnerNode({ ...setup, qualifiedNodePath }));
  const later = executionReferenceFromRun(await runFlowRunnerFlow(setup));
  assert.deepEqual(await read(ref), Buffer.from([0, 255, 1]));
  await assert.rejects(readExecutionOutput({ execution: ref, qualifiedNodePath, artifact: 'report', maxBytes: 2 }), ExecutionOutputTooLargeError);
  assert.deepEqual(await read(standalone, "blob"), Buffer.from([0, 255, 2]));
  assert.deepEqual(await read(later, "out/report.bin"), Buffer.from([0, 255, 3]));
  await assert.rejects(read(ref, "report", "retained.other"), /not in this execution/);
  await assert.rejects(read(standalone, "report", "work"), /Wrong node/);
  await assert.rejects(read(ref, "node-result.json"), /not recorded/);
  await rm(path.join(flow.nodeRuns[0].record.runDir, "out/report.bin"));
  await assert.rejects(read(ref), /ENOENT/); // original producer file and mutable surfaces still exist
});

test("skipped nodes and repeated visits never imply an output choice", async t => {
  const setup = await fixture(t, true);
  const run = await runFlowRunnerFlow({ ...setup, iteration: { allowCycles: true } });
  await assert.rejects(read(executionReferenceFromRun(run)), /multiple visits/);
  assert.deepEqual(await read(executionReferenceFromRun(run.nodeRuns[0])), Buffer.from([0, 255, 1]));
  const resumed = await runFlowRunnerFlow({ ...setup, resume: "accepted-only" });
  await assert.rejects(read(executionReferenceFromRun(resumed)), /skipped/);
});

test("rejects traversal, linked artifacts, absent observations, and ambiguous declarations", async t => {
  const setup = await fixture(t);
  const run = await runFlowRunnerNode({ ...setup, qualifiedNodePath });
  const ref = executionReferenceFromRun(run);
  for (const name of ["../current.bin", "/foo", "C:\\path", "out/../events.json"]) await assert.rejects(read(ref, name), /Invalid relative/);
  const changeEmissions = (events: unknown[]) => writeFile(run.record.artifactEventsPath, JSON.stringify(events));
  const output = run.artifactEvents[0];
  await changeEmissions([{ ...output, relativePath: "../current.bin" }]);
  await assert.rejects(read(ref, "blob"), /Invalid relative/);
  await changeEmissions([{ ...output, exists: false }]);
  await assert.rejects(read(ref), /not produced/);
  await changeEmissions([output, { ...output, key: "other" }]);
  await assert.rejects(read(ref, "blob"), /Ambiguous/);
  await changeEmissions([output]);
  const file = path.join(run.record.runDir, output.relativePath);
  await rm(file);
  await symlink(path.join(setup.artifactRoot, "current.bin"), file);
  await assert.rejects(read(ref), /Linked/);
});

test("tree membership does not authorize mutable or foreign run directories", async t => {
  const setup = await fixture(t);
  const run = await runFlowRunnerFlow(setup);
  const ref = executionReferenceFromRun(run);
  const visit = run.runTree.nodes[0];
  for (const dir of [visit.latestDir, visit.acceptedDir, path.join(setup.artifactRoot, "other", "nodes", qualifiedNodePath, "runs", "run-001")]) {
    await writeFile(run.record.runTreePath, JSON.stringify({ ...run.runTree, nodes: [{ ...visit, runDir: dir }] }));
    await assert.rejects(read(ref), /Not a retained run directory/);
  }
  await writeFile(run.record.runTreePath, JSON.stringify({ ...run.runTree, nodes: [{ ...visit, launchedAt: "different launch" }] }));
  await assert.rejects(read(ref), /does not match reference/);
});
