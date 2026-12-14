import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createStaticNodeRegistry } from "../nodes/config";
import { runFlowRunnerFlow, type FlowRunnerEvent } from ".";

// Looping flow: work -> check; check "failed" routes back to work; check "completed" ends the flow.
// check fails on its first `failChecks` executions, so a full run visits work/check `failChecks + 1` times each.
// Executions are counted per node so tests can see which visits really ran and which were skipped.
async function loopFixture(t: TestContext, failChecks: number) {
  const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "resume-loop-"));
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  const executions = { work: 0, check: 0 };
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const nodeRegistry = createStaticNodeRegistry([
    { nodeType: "loop.work", validateParams: (v: unknown) => v, execute: async () => { executions.work += 1; return { status: "completed" as const }; } },
    { nodeType: "loop.check", validateParams: (v: unknown) => v, execute: async () => { executions.check += 1; return { status: executions.check <= failChecks ? "failed" as const : "completed" as const }; } },
  ]);
  const events: FlowRunnerEvent[] = [];
  const setup = {
    artifactRoot, sessionId: "loop-session", input: {}, nodeRegistry, onEvent: (e: FlowRunnerEvent) => { events.push(e); },
    flow: {
      ...dates, flowId: "loop", name: "loop", initial: "work",
      nodes: { work: { nodeId: "work" }, check: { nodeId: "check" } },
      edges: [{ from: "work", to: "check", on: "completed" }, { from: "check", to: "work", on: "failed" }],
    },
    configuredNodes: [
      { ...dates, nodeId: "work", nodeType: "loop.work", name: "work", description: "work", params: {} },
      { ...dates, nodeId: "check", nodeType: "loop.check", name: "check", description: "check", params: {} },
    ],
  };
  return { setup, executions, events };
}

const path_ = (nodes: Array<{ qualifiedNodePath: string }>) => nodes.map(n => n.qualifiedNodePath).join(">");
const skipped = (events: FlowRunnerEvent[]) => events.filter(e => e.type === "node-skipped").length;

test("baseline: an uninterrupted loop runs every visit of every node", async t => {
  const { setup, executions } = await loopFixture(t, 2);
  const run = await runFlowRunnerFlow({ ...setup, iteration: { allowCycles: true } });
  assert.equal(path_(run.runTree.nodes), "loop.work>loop.check>loop.work>loop.check>loop.work>loop.check");
  assert.deepEqual(executions, { work: 3, check: 3 });
});

// HOLE 1 (real, documented as today's behavior): resume skips by node, not by visit.
// Run 1 stops after check's first (failed) visit. Resume re-runs check (never accepted) but SKIPS work on its
// second visit because work has an accepted result from visit 1.
// WANTED: a later visit of a node in a loop must execute again (work should run 3 times in total).
test("resume mid-loop: a later visit of an already-accepted node is skipped (today's behavior; wanted: it runs)", async t => {
  const { setup, executions, events } = await loopFixture(t, 2);
  const iteration = { allowCycles: true };
  const first = await runFlowRunnerFlow({ ...setup, iteration, executionPlan: { kind: "prefix", stopAfter: "loop.check" } });
  assert.equal(path_(first.runTree.nodes), "loop.work>loop.check");
  assert.deepEqual(executions, { work: 1, check: 1 });

  const resumed = await runFlowRunnerFlow({ ...setup, iteration, resume: "accepted-only" });
  const visits = resumed.runTree.nodes.map(n => `${n.qualifiedNodePath}${n.skipped ? "(skipped)" : ""}`).join(">");
  // Today: visit 1 of work skipped (correct), visit 2 of work skipped too (the hole).
  assert.equal(visits, "loop.work(skipped)>loop.check>loop.work(skipped)>loop.check");
  assert.equal(skipped(events), 2);
  assert.deepEqual(executions, { work: 1, check: 3 }); // wanted: { work: 2, check: 3 }
});

// HOLE 2 (real, documented as today's behavior): visit counts live in memory per run, so they restart at 0.
// Run 1 uses 1 visit of each node; the resumed run still has the full maxVisitsPerNode budget, so the limit
// applies per run, not across the session.
// WANTED: visits from earlier runs in the same session count against maxVisitsPerNode.
test("resume mid-loop: visit counts restart at zero after resume (today's behavior; wanted: they carry over)", async t => {
  // check fails twice: 3 check visits in total across the session, more than maxVisitsPerNode=2.
  const { setup, executions, events } = await loopFixture(t, 2);
  const iteration = { allowCycles: true, maxVisitsPerNode: 2 };
  await runFlowRunnerFlow({ ...setup, iteration, executionPlan: { kind: "prefix", stopAfter: "loop.check" } });
  const resumed = await runFlowRunnerFlow({ ...setup, iteration, resume: "accepted-only" });
  // Today: the resumed run starts counting from 0, so check's visits are 1 and 2 and the limit is not hit,
  // even though check has been visited 3 times across the session.
  // (The run tree status is "failed" because it still contains check's failed visit; what matters is that the run did not throw.)
  assert.equal(resumed.runTree.nodes.at(-1)?.status, "completed");
  assert.equal(executions.check, 3);
  const iterationEvents = events.filter(e => e.type === "iteration") as Array<{ qualifiedNodePath: string; visit: number }>;
  // Visit numbers reported in the resumed run restart: second visit of check in the resumed run is "visit 2", not 3.
  assert.deepEqual(iterationEvents.map(e => `${e.qualifiedNodePath}#${e.visit}`), ["loop.work#2", "loop.check#2"]);
  // wanted: the resumed run reports work#3/check#3 or fails with "exceeded maxVisitsPerNode=2".
});
