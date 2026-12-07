/**
 * Runs inside a throwaway consumer that installed the packed tarball. Imports only the
 * documented entry points and runs a two-Node Flow that makes no model calls.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as bagelwerk from "bagelwerk";
import { readAcceptedArtifactText, resolveRunDir, writeArtifactFile } from "bagelwerk/runtime";

process.env.BAGELWERK_RECORDS = "off";
const require = createRequire(import.meta.url);
const { records, runFlowRunnerFlow, runFlowRunnerNode, executeClaudeCodeAgentNodeSession, runJsonlProcess, executionReferenceFromRun, readExecutionOutput, ExecutionOutputMissingError } = bagelwerk;

for (const [name, value] of Object.entries({ runFlowRunnerNode, executeClaudeCodeAgentNodeSession, runJsonlProcess, redactJson: records.redactJson })) {
  assert.equal(typeof value, "function", `${name} is exported`);
}
if (process.argv.includes("--check-antigravity")) {
  assert.equal(typeof bagelwerk.openAntigravitySession, "function", "openAntigravitySession is exported");
  await assert.rejects(bagelwerk.openAntigravitySession({ cwd: "" }), bagelwerk.AntigravitySessionError);
}
assert.throws(() => require.resolve("bagelwerk/dist/core/flow-runner/index.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
assert.ok(require.resolve("bagelwerk/flow-runner-cli").endsWith(path.join("dist", "tools", "flow-runner", "flowRunnerCli.js")));
// The Ink progress view is loaded with import() from beside the compiled CLI; it must load from node_modules.
const packageRoot = path.dirname(require.resolve("bagelwerk/package.json"));
const inkView = await import(pathToFileURL(path.join(packageRoot, "dist", "tools", "flow-runner", "ink", "FlowRunnerInkView.mjs")).href);
assert.equal(typeof inkView.renderFlowRunnerInkView, "function", "Ink progress view loads");

const entries = [
  {
    nodeType: "fixture.alpha",
    validateParams: (value) => value ?? {},
    execute: async ({ working }) => {
      const file = await writeArtifactFile(resolveRunDir(working.input), "alpha.md", "Alpha wrote this.\n");
      return { status: "completed", note: "alpha wrote", payload: { artifactFiles: [file] } };
    },
    describeArtifacts: () => ({ outputs: [{ key: "alpha.md", label: "Alpha", relativePath: "alpha.md", kind: "report" }] }),
    collectArtifacts: ({ payload }) => payload?.artifactFiles ?? [],
  },
  {
    nodeType: "fixture.beta",
    validateParams: (value) => value ?? {},
    execute: async ({ working }) => {
      const text = await readAcceptedArtifactText(working.input, "alpha.md");
      const file = await writeArtifactFile(resolveRunDir(working.input), "beta.md", `Beta read: ${text}`);
      return { status: "completed", note: "beta read alpha", payload: { artifactFiles: [file] } };
    },
    describeArtifacts: () => ({ outputs: [{ key: "beta.md", label: "Beta", relativePath: "beta.md", kind: "report" }] }),
    collectArtifacts: ({ payload }) => payload?.artifactFiles ?? [],
  },
];
const flow = {
  flowId: "fixture",
  name: "Package fixture",
  createdAt: "2026-12-02",
  updatedAt: "2026-12-02",
  initial: "alpha",
  nodes: {
    alpha: { nodeId: "fixture.alpha" },
    beta: { nodeId: "fixture.beta", acceptedArtifacts: [{ from: "alpha", relativePath: "alpha.md" }] },
  },
  edges: [{ from: "alpha", to: "beta", on: "completed" }],
};
const configuredNodes = ["alpha", "beta"].map((name) => ({
  nodeId: `fixture.${name}`,
  nodeType: `fixture.${name}`,
  name,
  description: `${name} node`,
  createdAt: "2026-12-02",
  updatedAt: "2026-12-02",
  params: {},
}));
const nodeRegistry = { get: (type) => entries.find((entry) => entry.nodeType === type), list: () => entries };
const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "bagelwerk-package-fixture-"));

const result = await runFlowRunnerFlow({ flow, configuredNodes, nodeRegistry, input: {}, sessionId: "fixture", artifactRoot });
assert.equal(result.runTree.status, "completed");
const execution = executionReferenceFromRun(result);
const output = (artifact) => readExecutionOutput({ execution, qualifiedNodePath: "fixture.beta", artifact });
assert.equal((await output("beta.md")).toString(), "Beta read: Alpha wrote this.\n");
await assert.rejects(output("not-emitted"), ExecutionOutputMissingError);
console.log(`package fixture flow completed in ${artifactRoot}`);
