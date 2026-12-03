import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createStaticNodeRegistry } from "../nodes/config";
import { executionReferenceFromRun, readExecutionOutput, runFlowRunnerFlow, runFlowRunnerNode } from ".";
import { beginFlowRunnerFlowRun, flowRunnerFlowRoot, flowRunnerNodeRoot } from "./runRecords";

const qualifiedNodePath = "fixture.write";
async function fixture(t: TestContext, duplicate = false) {
  const root = await mkdtemp(path.join(tmpdir(), "retained-writes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = await Promise.all((duplicate ? ["one", "two"] : ["one"]).map(async key => {
    const file = path.join(root, key);
    await writeFile(file, key);
    return { key, label: key, path: file, relativePath: key === "one" ? "out.txt" : "./out.txt" };
  }));
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  return { artifactRoot: root, input: {}, sessionId: "session",
    flow: { ...dates, flowId: "fixture", name: "fixture", initial: "write", nodes: { write: { nodeId: "write" } }, edges: [] },
    configuredNodes: [{ ...dates, nodeId: "write", nodeType: "fixture", name: "write", description: "fixture", params: {} }],
    nodeRegistry: createStaticNodeRegistry([{ nodeType: "fixture", validateParams: value => value,
      execute: async () => ({ status: "completed" }), collectArtifacts: () => files }]),
  };
}

test("relative roots are fixed at execution, not at the consumer's later cwd", async t => {
  const setup = await fixture(t);
  const opts = { ...setup, artifactRoot: path.relative(process.cwd(), setup.artifactRoot) };
  const flow = await runFlowRunnerFlow(opts);
  const node = await runFlowRunnerNode({ ...opts, qualifiedNodePath });
  const cwd = process.cwd();
  try {
    process.chdir(setup.artifactRoot);
    for (const run of [flow, node]) {
      const execution = executionReferenceFromRun(run);
      assert.equal((await readExecutionOutput({ execution, qualifiedNodePath, artifact: "one" })).toString(), "one");
    }
  } finally { process.chdir(cwd); }
});

test("two emitted path aliases cannot overwrite the first retained output", async t => {
  const setup = await fixture(t, true);
  await assert.rejects(runFlowRunnerNode({ ...setup, qualifiedNodePath }), /Ambiguous output destination/);
  const dir = flowRunnerNodeRoot(setup.artifactRoot, setup.sessionId, qualifiedNodePath);
  assert.equal(await readFile(path.join(dir, "runs", "run-001", "out.txt"), "utf8"), "one");
});

test("failure to update the allocation counter releases the empty reservation", async t => {
  const setup = await fixture(t);
  const runs = path.join(flowRunnerFlowRoot(setup.artifactRoot, setup.sessionId), "runs");
  await mkdir(path.join(runs, ".counter"), { recursive: true }); // writeFile must fail on any user/OS.
  await assert.rejects(beginFlowRunnerFlowRun({ ...setup, flowId: "fixture" }));
  assert.deepEqual(await readdir(runs), [".counter"]);
});
