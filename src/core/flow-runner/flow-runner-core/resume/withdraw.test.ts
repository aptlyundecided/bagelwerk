import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { configureRecords, flushRecords, openPgliteExecutor, RecordStore } from "../../../records";
import { resolveFlowRunnerBinding, runFlowRunnerFlow } from "../../flowRunnerCore";
import { flowRunnerAcceptedDir, flowRunnerFileExists } from "../../runRecords";
import { flowRunnerDependentNodePaths, withdrawFlowRunnerAcceptances } from "./withdraw";

// alpha → beta → gamma, each reading the one before it. extraEdges adds edges such as a loop back.
function chainFlow(extraEdges: Array<{ from: string; to: string; on?: "completed" | "failed" }> = []) {
  const names = ["alpha", "beta", "gamma"];
  const runs: Record<string, number> = { alpha: 0, beta: 0, gamma: 0 };
  const configuredNodes = names.map((name) => ({
    nodeId: `chain.${name}`, nodeType: `chain.${name}`, name, description: name, createdAt: "2026-11-30", updatedAt: "2026-11-30", params: {},
  }));
  const entries = names.map((name) => ({
    nodeType: `chain.${name}`,
    validateParams: (value: unknown) => value ?? {},
    execute: async ({ working }: any) => {
      runs[name]! += 1;
      const upstream = working.input.runtime.preflight.dependencies[0];
      const before = upstream ? await readFile(upstream.acceptedPath, "utf8") : "";
      const filePath = path.join(working.input.runtime.record.runDir, `${name}.md`);
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, `${before}${name} run ${runs[name]}\n`, "utf8");
      return { status: "completed", note: name, payload: { artifactFiles: [{ key: `${name}.md`, label: name, path: filePath, relativePath: `${name}.md` }] } };
    },
    describeArtifacts: () => ({ outputs: [{ key: `${name}.md`, label: name, relativePath: `${name}.md`, kind: "report" }] }),
    collectArtifacts: ({ payload }: any) => payload?.artifactFiles ?? [],
  }));
  return {
    runs,
    binding: {
      flow: {
        flowId: "chain", name: "Chain", createdAt: "2026-11-30", updatedAt: "2026-11-30", initial: "alpha",
        nodes: {
          alpha: { nodeId: "chain.alpha" },
          beta: { nodeId: "chain.beta", acceptedArtifacts: [{ from: "alpha", relativePath: "alpha.md" }] },
          gamma: { nodeId: "chain.gamma", acceptedArtifacts: [{ from: "beta", relativePath: "beta.md" }] },
        },
        edges: [{ from: "alpha", to: "beta", on: "completed" }, { from: "beta", to: "gamma", on: "completed" }, ...extraEdges],
      },
      configuredNodes,
      nodeRegistry: { get: (type: string) => entries.find((entry) => entry.nodeType === type) as any, list: () => entries as any },
    },
  };
}

async function memoryStore(): Promise<RecordStore> {
  const store = new RecordStore(await openPgliteExecutor({ dataDir: "memory://" }));
  await store.migrate();
  return store;
}

test("dependents follow edges and accepted artifacts, but not a loop back to earlier Nodes", () => {
  const { binding } = chainFlow([{ from: "gamma", to: "alpha", on: "failed" }]);
  const resolved = resolveFlowRunnerBinding(binding as any);
  assert.deepEqual(flowRunnerDependentNodePaths(resolved, "chain.alpha"), ["chain.beta", "chain.gamma"]);
  assert.deepEqual(flowRunnerDependentNodePaths(resolved, "chain.beta"), ["chain.gamma"]);
  assert.deepEqual(flowRunnerDependentNodePaths(resolved, "chain.gamma"), []);
  assert.throws(() => flowRunnerDependentNodePaths(resolved, "chain.missing"), /Unknown Flow Runner Node path/);
});

test("with the Record Store on, withdrawing beta's dependents makes a resume run gamma again and skip the rest", async (t) => {
  const store = await memoryStore();
  await configureRecords(store);
  t.after(async () => {
    await configureRecords(undefined);
    await store.close();
  });
  const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "withdraw-records-"));
  const { binding, runs } = chainFlow();
  const run = (resume?: "accepted-only") => runFlowRunnerFlow({ ...binding, input: {}, sessionId: "s1", artifactRoot, ...(resume ? { resume } : {}) } as any);

  assert.equal((await run()).runTree.status, "completed");
  await flushRecords();
  // Without a withdrawal, a resume skips everything: gamma's result counts as accepted.
  await run("accepted-only");
  assert.deepEqual(runs, { alpha: 1, beta: 1, gamma: 1 });

  const resolved = resolveFlowRunnerBinding(binding as any);
  const { withdrawn } = await withdrawFlowRunnerAcceptances({ artifactRoot, sessionId: "s1", nodePaths: flowRunnerDependentNodePaths(resolved, "chain.beta") });
  assert.deepEqual(withdrawn, ["chain.gamma"]);
  assert.equal(await store.getCurrentAcceptance(path.resolve(artifactRoot), "s1", "chain.gamma"), undefined);
  assert.ok(await store.getCurrentAcceptance(path.resolve(artifactRoot), "s1", "chain.beta"));
  assert.equal(await flowRunnerFileExists(path.join(flowRunnerAcceptedDir(artifactRoot, "s1", "chain.gamma"), "accepted-selection.json")), false);

  const resumed = await run("accepted-only");
  assert.equal(resumed.runTree.status, "completed");
  assert.deepEqual(runs, { alpha: 1, beta: 1, gamma: 2 });
  assert.equal(await readFile(path.join(flowRunnerAcceptedDir(artifactRoot, "s1", "chain.gamma"), "gamma.md"), "utf8"), "alpha run 1\nbeta run 1\ngamma run 2\n");

  // Withdrawing again finds nothing more to withdraw for a Node with no accepted result.
  await withdrawFlowRunnerAcceptances({ artifactRoot, sessionId: "s1", nodePaths: ["chain.gamma"] });
  assert.deepEqual((await withdrawFlowRunnerAcceptances({ artifactRoot, sessionId: "s1", nodePaths: ["chain.gamma"] })).withdrawn, []);
});

test("with the Record Store off, withdrawing removes accepted/ and a resume runs the Node again", async () => {
  await configureRecords(null);
  try {
    const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "withdraw-files-"));
    const { binding, runs } = chainFlow();
    await runFlowRunnerFlow({ ...binding, input: {}, sessionId: "s1", artifactRoot } as any);
    assert.deepEqual((await withdrawFlowRunnerAcceptances({ artifactRoot, sessionId: "s1", nodePaths: ["chain.beta", "chain.gamma"] })).withdrawn, ["chain.beta", "chain.gamma"]);
    await runFlowRunnerFlow({ ...binding, input: {}, sessionId: "s1", artifactRoot, resume: "accepted-only" } as any);
    assert.deepEqual(runs, { alpha: 1, beta: 2, gamma: 2 });
  } finally {
    await configureRecords(undefined);
  }
});
