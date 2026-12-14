import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createStaticNodeRegistry } from "../nodes/config";
import { parseConfiguredFlowSpec } from "../flows/config";
import { runFlowRunnerFlow, type FlowRunnerEvent } from ".";

// Verdict branches and per-node routing limits, declared as data in the flow definition.
// Each fixture node runs a scripted function of its visit number, so no model is involved.
type Script = Record<string, (visit: number) => { status?: "completed" | "failed"; verdict?: string }>;

async function fixture(t: TestContext, names: string[], script: Script, flowExtras: Record<string, unknown>) {
  const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "verdict-routing-"));
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  const visits: Record<string, number> = {};
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const nodeRegistry = createStaticNodeRegistry(names.map((name) => ({
    nodeType: `t.${name}`,
    validateParams: (v: unknown) => v,
    execute: async () => {
      visits[name] = (visits[name] ?? 0) + 1;
      const out = script[name]?.(visits[name]) ?? {};
      return { status: out.status ?? ("completed" as const), ...(out.verdict ? { payload: { verdict: out.verdict } } : {}) };
    },
  })));
  const events: FlowRunnerEvent[] = [];
  const setup = {
    artifactRoot, sessionId: "s", input: {}, nodeRegistry, onEvent: (e: FlowRunnerEvent) => { events.push(e); },
    flow: { ...dates, flowId: "f", name: "f", nodes: Object.fromEntries(names.map((n) => [n, { nodeId: n }])), ...flowExtras },
    configuredNodes: names.map((n) => ({ ...dates, nodeId: n, nodeType: `t.${n}`, name: n, description: n, params: {} })),
  };
  return { setup, visits, events };
}
const trail = (run: { runTree: { nodes: Array<{ qualifiedNodePath: string }> } }) => run.runTree.nodes.map((n) => n.qualifiedNodePath.replace("f.", "")).join(">");

test("verdict edge is chosen by the node's verdict; plain `on` edge is the fallback", async (t) => {
  for (const [verdict, expected] of [["blockers", "check>ask"], ["clear", "check>draft"], [undefined, "check>draft"], ["other", "check>draft"]] as const) {
    const { setup } = await fixture(t, ["check", "ask", "draft"], { check: () => ({ verdict }) }, {
      initial: "check",
      edges: [
        { from: "check", to: "ask", verdict: "blockers" },
        { from: "check", to: "draft" },
      ],
    });
    assert.equal(trail(await runFlowRunnerFlow(setup)), expected, `verdict=${verdict}`);
  }
});

test("a verdict list matches any of its names", async (t) => {
  const { setup } = await fixture(t, ["check", "fix", "ship"], { check: () => ({ verdict: "revise" }) }, {
    initial: "check",
    edges: [{ from: "check", to: "fix", verdict: ["revise", "blockers"] }, { from: "check", to: "ship", verdict: "clear" }],
  });
  assert.equal(trail(await runFlowRunnerFlow(setup)), "check>fix");
});

test("a verdict with no matching edge ends the run cleanly (parking)", async (t) => {
  const { setup, events } = await fixture(t, ["ask", "draft"], { ask: () => ({ verdict: "waiting" }) }, {
    initial: "ask",
    edges: [{ from: "ask", to: "draft", verdict: "answered" }],
  });
  const run = await runFlowRunnerFlow(setup);
  assert.equal(trail(run), "ask");
  assert.equal(run.runTree.status, "completed");
  assert.equal(run.runTree.nodes[0]!.verdict, "waiting");
  assert.equal(events.filter((e) => e.type === "transition").every((e) => e.type === "transition" && e.toQualifiedNodePath === undefined), true);
});

test("two verdict edges matching the same verdict is ambiguous and throws", async (t) => {
  const { setup } = await fixture(t, ["check", "a", "b"], { check: () => ({ verdict: "x" }) }, {
    initial: "check",
    edges: [{ from: "check", to: "a", verdict: "x" }, { from: "check", to: "b", verdict: ["x", "y"] }],
  });
  await assert.rejects(runFlowRunnerFlow(setup), /multiple next nodes/);
});

test("edges without verdict behave as before, and a `failed` status still routes by `on`", async (t) => {
  const { setup } = await fixture(t, ["a", "b", "c"], { a: () => ({ status: "failed", verdict: "clear" }) }, {
    initial: "a",
    edges: [{ from: "a", to: "b", on: "completed" }, { from: "a", to: "c", on: "failed" }],
  });
  assert.equal(trail(await runFlowRunnerFlow(setup)), "a>c");
});

// Motivating shape: research loops until clear, but at most 2 passes; the third entry routes to `stalled`.
const loopFlow = {
  initial: "research",
  nodes: { research: { nodeId: "research", visitLimit: { max: 2, to: "stalled" } }, review: { nodeId: "review" }, stalled: { nodeId: "stalled" }, done: { nodeId: "done" } },
  edges: [
    { from: "research", to: "review" },
    { from: "review", to: "research", verdict: "revise" },
    { from: "review", to: "done", verdict: "clear" },
  ],
};

test("per-node visitLimit routes to its target instead of throwing, and emits an event", async (t) => {
  const { setup, visits, events } = await fixture(t, ["research", "review", "stalled", "done"], { review: () => ({ verdict: "revise" }) }, loopFlow);
  const run = await runFlowRunnerFlow({ ...setup, iteration: { allowCycles: true } });
  assert.equal(trail(run), "research>review>research>review>stalled");
  assert.equal(visits.research, 2);
  const limit = events.find((e) => e.type === "visit-limit-routed");
  assert.deepEqual(limit && { ...limit, at: undefined }, {
    type: "visit-limit-routed", flowId: "f", sessionId: "s", fromQualifiedNodePath: "f.review", limitedQualifiedNodePath: "f.research",
    toQualifiedNodePath: "f.stalled", max: 2, at: undefined,
  });
});

test("a limit that is not reached changes nothing", async (t) => {
  const { setup, events } = await fixture(t, ["research", "review", "stalled", "done"], { review: (v) => ({ verdict: v === 1 ? "revise" : "clear" }) }, loopFlow);
  const run = await runFlowRunnerFlow({ ...setup, iteration: { allowCycles: true } });
  assert.equal(trail(run), "research>review>research>review>done");
  assert.equal(events.some((e) => e.type === "visit-limit-routed"), false);
});

test("the run-wide watchdog is a separate property and still throws", async (t) => {
  // No visitLimit: a loop that never clears must hit maxVisitsPerNode and throw.
  const { setup } = await fixture(t, ["research", "review", "done"], { review: () => ({ verdict: "revise" }) }, {
    ...loopFlow, nodes: { research: { nodeId: "research" }, review: { nodeId: "review" }, done: { nodeId: "done" } },
  });
  await assert.rejects(runFlowRunnerFlow({ ...setup, iteration: { allowCycles: true, maxVisitsPerNode: 3 } }), /exceeded maxVisitsPerNode=3/);
  // With a routing limit below the watchdog the run ends first, without throwing.
  const limited = await fixture(t, ["research", "review", "stalled", "done"], { review: () => ({ verdict: "revise" }) }, loopFlow);
  await runFlowRunnerFlow({ ...limited.setup, iteration: { allowCycles: true, maxVisitsPerNode: 3 } });
});

test("a visitLimit without allowCycles is rejected before anything runs", async (t) => {
  const { setup, visits } = await fixture(t, ["research", "review", "stalled", "done"], {}, loopFlow);
  await assert.rejects(runFlowRunnerFlow(setup), /visitLimit.*allowCycles: true/);
  assert.deepEqual(visits, {});
});

test("config schema: verdict and visitLimit are plain data; bad refs and max are rejected", () => {
  const dates = { createdAt: "x", updatedAt: "x" };
  const ok = parseConfiguredFlowSpec({ ...loopFlow, ...dates, flowId: "f", name: "f" });
  assert.deepEqual(ok.nodes!.research!.visitLimit, { max: 2, to: "stalled" });
  assert.equal(ok.edges![1]!.verdict, "revise");
  assert.equal(JSON.parse(JSON.stringify(ok)).edges[1].verdict, "revise");
  const bad = (nodes: unknown) => assert.throws(() => parseConfiguredFlowSpec({ ...loopFlow, ...dates, flowId: "f", name: "f", nodes }));
  bad({ ...loopFlow.nodes, research: { nodeId: "research", visitLimit: { max: 0, to: "stalled" } } });
  bad({ ...loopFlow.nodes, research: { nodeId: "research", visitLimit: { max: 2, to: "nowhere" } } });
});
