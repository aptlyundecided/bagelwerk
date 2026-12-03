import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createStaticNodeRegistry } from "../nodes/config";
import { ExecutionOutputMissingError, ExecutionOutputTooLargeError, executionReferenceFromRun, readExecutionOutput, runFlowRunnerFlow, runFlowRunnerNode, type ExecutionReference } from ".";

const qualifiedNodePath = "retained.work";
const read = (execution: ExecutionReference, artifact = "report", node = qualifiedNodePath) => readExecutionOutput({ execution, artifact, qualifiedNodePath: node });

const missing = (message: RegExp) => (e: unknown) => e instanceof ExecutionOutputMissingError && message.test(e.message);
const failure = (message: RegExp) => (e: unknown) => e instanceof Error && !(e instanceof ExecutionOutputMissingError) && message.test(e.message);

async function fixture(t: TestContext, retry = false, artifact = { declaredKey: "report", emittedKey: "blob", declaredPath: "out/report.bin", emittedPath: "out/report.bin" }) {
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
    describeArtifacts: () => ({ outputs: [{ key: artifact.declaredKey, label: "Report", relativePath: artifact.declaredPath }] }),
    collectArtifacts: () => [{ key: artifact.emittedKey, label: "Report", path: source, relativePath: artifact.emittedPath }],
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
  await assert.rejects(read(ref, "report", "retained.other"), missing(/not in this execution/));
  await assert.rejects(read(standalone, "report", "work"), /Wrong node/);
  await assert.rejects(read(ref, "node-result.json"), missing(/not recorded/));
  await assert.rejects(read(ref, "report:final"), missing(/not recorded/));
  await rm(path.join(flow.nodeRuns[0].record.runDir, "out/report.bin"));
  await assert.rejects(read(ref), failure(/ENOENT/)); // original producer file and mutable surfaces still exist
});

test("skipped nodes and repeated visits never imply an output choice", async t => {
  const setup = await fixture(t, true);
  const run = await runFlowRunnerFlow({ ...setup, iteration: { allowCycles: true } });
  await assert.rejects(read(executionReferenceFromRun(run)), failure(/multiple visits/));
  assert.deepEqual(await read(executionReferenceFromRun(run.nodeRuns[0])), Buffer.from([0, 255, 1]));
  const resumed = await runFlowRunnerFlow({ ...setup, resume: "accepted-only" });
  await assert.rejects(read(executionReferenceFromRun(resumed)), missing(/skipped/));
});

test("rejects traversal, linked artifacts, absent observations, and ambiguous declarations", async t => {
  const setup = await fixture(t);
  const run = await runFlowRunnerNode({ ...setup, qualifiedNodePath });
  const ref = executionReferenceFromRun(run);
  for (const name of ["../current.bin", "/foo", "C:\\path", "out/../events.json"]) await assert.rejects(read(ref, name), failure(/Invalid relative/));
  const changeEmissions = (events: unknown[]) => writeFile(run.record.artifactEventsPath, JSON.stringify(events));
  const output = run.artifactEvents[0];
  await changeEmissions([{ ...output, relativePath: "../current.bin" }]);
  await assert.rejects(read(ref, "blob"), /Invalid relative/);
  await changeEmissions([{ ...output, exists: false }]);
  await assert.rejects(read(ref), missing(/not produced/));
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
  await assert.rejects(read(ref), failure(/does not match reference/));
});

test("historical writes to alias paths are ambiguous even by unique emitted key", async t => {
  const run = await runFlowRunnerNode({ ...await fixture(t), qualifiedNodePath });
  const ref = executionReferenceFromRun(run);
  const [first] = run.artifactEvents;
  // Model old records, before the runner refused the second copy. Reject portable
  // case/Unicode aliases conservatively even if the test volume distinguishes them.
  for (const [one, two] of [["out.txt", "./out.txt"], ["out.txt", "OUT.TXT"], ["é.txt", "e\u0301.txt"]]) {
    await writeFile(path.join(run.record.runDir, one), "second writer's bytes");
    await writeFile(run.record.artifactEventsPath, JSON.stringify([
      { ...first, key: "one", relativePath: one }, { ...first, key: "two", relativePath: two },
    ]));
    for (const key of ["one", "two"]) await assert.rejects(read(ref, key), failure(/Ambiguous/));
  }
});

test("a missing observation then a repair leaves exactly one write, not two", async t => {
  const run = await runFlowRunnerNode({ ...await fixture(t), qualifiedNodePath });
  const ref = executionReferenceFromRun(run);
  const [repaired] = run.artifactEvents;
  const set = (events: unknown[]) => writeFile(run.record.artifactEventsPath, JSON.stringify(events));
  await set([{ ...repaired, exists: false }, repaired]);
  for (const selector of ["report", "blob", repaired.relativePath]) assert.deepEqual(await read(ref, selector), Buffer.from([0, 255, 1]));
  await set([repaired, repaired]);
  await assert.rejects(read(ref, "blob"), failure(/Ambiguous/));
  await set([]);
  await assert.rejects(read(ref), missing(/not produced/));
});

test("a logical key can select a successful emission at a path different from its declaration", async t => {
  const setup = await fixture(t, false, { declaredKey: "report:final", emittedKey: "report:final", declaredPath: "planned.txt", emittedPath: "message.txt" });
  const run = await runFlowRunnerNode({ ...setup, qualifiedNodePath });
  const ref = executionReferenceFromRun(run);
  for (const selector of ["report:final", "message.txt"]) assert.deepEqual(await read(ref, selector), Buffer.from([0, 255, 1]));
  const [output] = run.artifactEvents;
  await writeFile(run.record.artifactEventsPath, JSON.stringify([output, { ...output, key: "second", relativePath: "planned.txt" }]));
  await assert.rejects(read(ref, "report:final"), failure(/Ambiguous/));
});

test("missing or malformed sidecars are storage errors, not expected absence", async t => {
  const run = await runFlowRunnerNode({ ...await fixture(t), qualifiedNodePath });
  const ref = executionReferenceFromRun(run);
  await writeFile(run.record.artifactEventsPath, "{broken");
  await assert.rejects(read(ref), SyntaxError);
  await rm(run.record.artifactEventsPath);
  await assert.rejects(read(ref), failure(/ENOENT/));
});

test("historical relative visits need an explicit base and launch identity", async t => {
  const setup = await fixture(t);
  const run = await runFlowRunnerFlow(setup);
  assert.throws(() => executionReferenceFromRun({ ...run, record: { ...run.record, runDir: "runs/run-001" } }), failure(/absolute runDir/));
  const ref = { ...executionReferenceFromRun(run), recordCwd: setup.artifactRoot };
  const [visit] = run.runTree.nodes;
  const relative = { ...visit, runDir: path.relative(setup.artifactRoot, visit.runDir) };
  const setVisit = (node: typeof relative) => writeFile(run.record.runTreePath, JSON.stringify({ ...run.runTree, nodes: [node] }));
  await setVisit(relative);
  assert.deepEqual(await read(ref), Buffer.from([0, 255, 1]));
  await assert.rejects(read({ ...ref, recordCwd: undefined }), failure(/Missing base/));
  await setVisit({ ...relative, launchedAt: undefined });
  await assert.rejects(read(ref), failure(/missing launchedAt/));
});
