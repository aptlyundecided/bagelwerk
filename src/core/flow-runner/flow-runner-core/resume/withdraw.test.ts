import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { configureRecords, flushRecords, openPgliteExecutor, RecordStore } from "../../../records";
import { listExternalFlows, runExternalFlow, runExternalNode, withdrawExternalNodeAcceptance } from "../../flowRunner";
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

// An external Flow is re-namespaced, so its qualified paths ("<namespace>:chain.beta") differ from its
// nodeIds ("chain.beta") and every Node is accepted twice: under its path and under its nodeId.
async function externalChainRepo(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "withdraw-external-"));
  await writeFile(path.join(root, "flow.config.json"), JSON.stringify({ schemaVersion: 1, flows: [{ id: "chain", module: "./chain.mjs", label: "Chain" }] }), "utf8");
  await writeFile(path.join(root, "chain.mjs"), `import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
const names = ["alpha", "beta", "gamma"];
const entries = names.map((name) => ({
  nodeType: "chain." + name,
  validateParams: (value) => value ?? {},
  execute: async ({ working }) => {
    const upstream = working.input.runtime.preflight.dependencies[0];
    const before = upstream ? await readFile(upstream.acceptedPath, "utf8") : "";
    const filePath = path.join(working.input.runtime.record.runDir, name + ".md");
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, before + name + "\\n", "utf8");
    return { status: "completed", note: name, payload: { artifactFiles: [{ key: name + ".md", label: name, path: filePath, relativePath: name + ".md" }] } };
  },
  describeArtifacts: () => ({ outputs: [{ key: name + ".md", label: name, relativePath: name + ".md", kind: "report" }] }),
  collectArtifacts: ({ payload }) => payload?.artifactFiles ?? [],
}));
export default {
  label: "Chain",
  workspaceName: "withdraw-chain",
  flow: {
    flowId: "chain", name: "Chain", createdAt: "2026-11-30", updatedAt: "2026-11-30", initial: "alpha",
    nodes: {
      alpha: { nodeId: "chain.alpha" },
      beta: { nodeId: "chain.beta", acceptedArtifacts: [{ from: "alpha", relativePath: "alpha.md" }] },
      gamma: { nodeId: "chain.gamma", acceptedArtifacts: [{ from: "beta", relativePath: "beta.md" }] },
    },
    edges: [{ from: "alpha", to: "beta", on: "completed" }, { from: "beta", to: "gamma", on: "completed" }],
  },
  configuredNodes: names.map((name) => ({ nodeId: "chain." + name, nodeType: "chain." + name, name, description: name, createdAt: "2026-11-30", updatedAt: "2026-11-30", params: {} })),
  nodeRegistry: { get: (type) => entries.find((entry) => entry.nodeType === type), list: () => entries },
};
`, "utf8");
  return root;
}

test("withdrawExternalNodeAcceptance with records off removes the nodeId copies too, so preflight cannot fall back to them", async () => {
  await configureRecords(null);
  try {
    const root = await externalChainRepo();
    const [flow] = await listExternalFlows(root);
    assert.ok(flow);
    const artifactRoot = path.join(root, ".artifacts");
    const common = { cwd: root, flowId: flow.id, sessionId: "s1", artifactRoot };
    const pathOf = (name: string) => `${flow.id}.${name}`;
    assert.equal((await runExternalFlow({ ...common, input: {} })).run.runTree.status, "completed");
    assert.ok(await flowRunnerFileExists(path.join(flowRunnerAcceptedDir(artifactRoot, "s1", "chain.beta"), "accepted-selection.json")), "beta has a nodeId copy");

    await assert.rejects(withdrawExternalNodeAcceptance({ ...common, qualifiedNodePath: pathOf("missing"), include: "node" }), /Unknown Flow Runner Node path/);

    const { withdrawn } = await withdrawExternalNodeAcceptance({ ...common, qualifiedNodePath: pathOf("beta"), include: "node-and-dependents" });
    assert.deepEqual(withdrawn, [pathOf("beta"), pathOf("gamma")]);
    for (const nodePath of [pathOf("beta"), "chain.beta", pathOf("gamma"), "chain.gamma"]) {
      assert.equal(await flowRunnerFileExists(flowRunnerAcceptedDir(artifactRoot, "s1", nodePath)), false, `${nodePath} accepted/ removed`);
    }
    assert.ok(await flowRunnerFileExists(path.join(flowRunnerAcceptedDir(artifactRoot, "s1", "chain.alpha"), "accepted-selection.json")), "alpha untouched");

    // gamma alone cannot read beta's withdrawn result, under either name.
    const gamma = await runExternalNode({ ...common, input: {}, qualifiedNodePath: pathOf("gamma") });
    assert.equal(gamma.run.preflight.ok, false);
  } finally {
    await configureRecords(undefined);
  }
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
