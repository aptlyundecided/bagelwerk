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

// Resume is decided per visit: a visit that happened and was accepted in an earlier run is skipped; a later visit of
// the same node (a loop) runs. Run 1 stops after check's first (failed) visit; the resumed run skips work's visit 1
// (accepted), re-runs check's visit 1 (it failed), and runs work's visit 2 and the rest for real.
test("resume mid-loop: only visits that happened are skipped; later visits of an accepted node run", async t => {
  const { setup, executions, events } = await loopFixture(t, 2);
  const iteration = { allowCycles: true };
  const first = await runFlowRunnerFlow({ ...setup, iteration, executionPlan: { kind: "prefix", stopAfter: "loop.check" } });
  assert.equal(path_(first.runTree.nodes), "loop.work>loop.check");
  assert.deepEqual(executions, { work: 1, check: 1 });

  const resumed = await runFlowRunnerFlow({ ...setup, iteration, resume: "accepted-only" });
  const visits = resumed.runTree.nodes.map(n => `${n.qualifiedNodePath}${n.skipped ? "(skipped)" : ""}`).join(">");
  assert.equal(visits, "loop.work(skipped)>loop.check>loop.work>loop.check");
  assert.equal(skipped(events), 1);
  assert.deepEqual(executions, { work: 2, check: 3 }); // check visit 1 is redone (it failed), not counted as a new visit
  assert.equal(resumed.runTree.nodes.at(-1)?.status, "completed");
});

// Visits are replayed through the earlier trail, so a node's visit numbers continue the session's count and the
// iteration limit applies across runs: check's third visit overall exceeds maxVisitsPerNode=2 whether or not the
// run was interrupted. (Redoing check's failed visit 1 on resume is the same visit, not a new one.)
test("resume mid-loop: visit counts carry over, so the watchdog limit applies across runs", async t => {
  const { setup, events } = await loopFixture(t, 3);
  const iteration = { allowCycles: true, maxVisitsPerNode: 2 };
  await runFlowRunnerFlow({ ...setup, iteration, executionPlan: { kind: "prefix", stopAfter: "loop.check" } });
  await assert.rejects(runFlowRunnerFlow({ ...setup, iteration, resume: "accepted-only" }), /exceeded maxVisitsPerNode=2 for 'loop.work'/);
  const iterationEvents = events.filter(e => e.type === "iteration") as Array<{ qualifiedNodePath: string; visit: number }>;
  assert.deepEqual(iterationEvents.map(e => `${e.qualifiedNodePath}#${e.visit}`), ["loop.work#2", "loop.check#2"]);
});

// The motivating shape: a looping flow that parks on a `waiting` verdict and resumes with the person's answers.
//   draft -> review; review "revise" -> draft; review "ok" -> ask; ask "answered" -> finish; ask "again" -> draft
//   draft has visitLimit { max: 2, to: "stalled" }; ask returns "waiting" (no edge, so the run ends) until input.answers exists.
async function parkingFixture(t: TestContext, answerVerdict: string) {
  const artifactRoot = await mkdtemp(path.join(os.tmpdir(), "resume-park-"));
  t.after(() => rm(artifactRoot, { recursive: true, force: true }));
  const runs: Record<string, number> = {};
  const seenAnswers: Record<string, unknown> = {};
  const dates = { createdAt: "2026-01-01", updatedAt: "2026-01-01" };
  const names = ["draft", "review", "ask", "finish", "stalled"];
  const nodeRegistry = createStaticNodeRegistry(names.map(name => ({
    nodeType: `park.${name}`,
    validateParams: (v: unknown) => v,
    execute: async (args: { working: { input: { userInput: { answers?: string } } } }) => {
      runs[name] = (runs[name] ?? 0) + 1;
      const answers = args.working.input.userInput.answers;
      seenAnswers[name] = answers;
      const verdict = name === "review" ? (runs.review === 1 ? "revise" : "ok")
        : name === "ask" ? (answers === undefined ? "waiting" : answerVerdict) : undefined;
      return { status: "completed" as const, ...(verdict ? { payload: { verdict } } : {}) };
    },
  })));
  const events: FlowRunnerEvent[] = [];
  const setup = {
    artifactRoot, sessionId: "park-session", nodeRegistry, iteration: { allowCycles: true }, onEvent: (e: FlowRunnerEvent) => { events.push(e); },
    flow: {
      ...dates, flowId: "park", name: "park", initial: "draft",
      nodes: { draft: { nodeId: "draft", visitLimit: { max: 2, to: "stalled" } }, review: { nodeId: "review" }, ask: { nodeId: "ask" }, finish: { nodeId: "finish" }, stalled: { nodeId: "stalled" } },
      edges: [
        { from: "draft", to: "review" },
        { from: "review", to: "draft", verdict: "revise" },
        { from: "review", to: "ask", verdict: "ok" },
        { from: "ask", to: "finish", verdict: "answered" },
        { from: "ask", to: "draft", verdict: "again" },
      ],
    },
    configuredNodes: names.map(n => ({ ...dates, nodeId: n, nodeType: `park.${n}`, name: n, description: n, params: {} })),
  };
  return { setup, runs, seenAnswers, events };
}
const label = (nodes: Array<{ qualifiedNodePath: string; skipped?: boolean }>) => nodes.map(n => `${n.qualifiedNodePath.replace("park.", "")}${n.skipped ? "(skipped)" : ""}`).join(">");

test("a run parked on `waiting` resumes in the same session with the answers; earlier visits are not re-run", async t => {
  const { setup, runs, seenAnswers } = await parkingFixture(t, "answered");
  const parked = await runFlowRunnerFlow({ ...setup, input: {} });
  assert.equal(label(parked.runTree.nodes), "draft>review>draft>review>ask");
  const ask = parked.runTree.nodes.at(-1)!;
  assert.equal(ask.verdict, "waiting");
  assert.equal(ask.accepted, false); // parked, so not accepted: a resume must run it again

  const resumed = await runFlowRunnerFlow({ ...setup, input: { answers: "yes" }, resume: "accepted-only" });
  assert.equal(label(resumed.runTree.nodes), "draft(skipped)>review(skipped)>draft(skipped)>review(skipped)>ask>finish");
  assert.equal(resumed.runTree.status, "completed");
  assert.deepEqual(runs, { draft: 2, review: 2, ask: 2, finish: 1 });
  assert.equal(seenAnswers.ask, "yes");
  assert.equal(seenAnswers.finish, "yes"); // nodes after the waiting node receive the new input
});

test("a routing limit counts visits across the stop and the resume", async t => {
  const { setup, runs, events } = await parkingFixture(t, "again");
  await runFlowRunnerFlow({ ...setup, input: {} });
  // The answers send the run back to draft. draft already had 2 visits before the stop, so its 3rd visit routes to stalled.
  const resumed = await runFlowRunnerFlow({ ...setup, input: { answers: "more" }, resume: "accepted-only" });
  assert.equal(label(resumed.runTree.nodes), "draft(skipped)>review(skipped)>draft(skipped)>review(skipped)>ask>stalled");
  assert.equal(runs.draft, 2);
  assert.equal(events.filter(e => e.type === "visit-limit-routed").length, 1);
});

// End to end, the way the motivating flow uses it: verdict branches (revise / ok / again), a loop, a per-node limit
// that routes, a stop on `waiting` with no matching edge, and a resume in the same session with new input.
test("everything together: verdict loop, limit routing, park on waiting, resume with answers", async t => {
  const { setup, runs, events } = await parkingFixture(t, "again");

  const parked = await runFlowRunnerFlow({ ...setup, input: {} });
  assert.equal(label(parked.runTree.nodes), "draft>review>draft>review>ask"); // review "revise" looped back once, "ok" reached ask
  assert.deepEqual(parked.runTree.nodes.map(n => n.verdict), [undefined, "revise", undefined, "ok", "waiting"]);
  assert.equal(parked.runTree.nodes.at(-1)?.accepted, false);
  assert.equal(events.filter(e => e.type === "visit-limit-routed").length, 0);

  const resumed = await runFlowRunnerFlow({ ...setup, input: { answers: "more" }, resume: "accepted-only" });
  assert.equal(label(resumed.runTree.nodes), "draft(skipped)>review(skipped)>draft(skipped)>review(skipped)>ask>stalled");
  assert.equal(resumed.runTree.nodes.at(-2)?.verdict, "again"); // the answer's verdict chose the loop edge; draft's limit of 2 then routed to stalled
  assert.deepEqual(runs, { draft: 2, review: 2, ask: 2, stalled: 1 });
  assert.equal(events.filter(e => e.type === "visit-limit-routed").length, 1);
});
