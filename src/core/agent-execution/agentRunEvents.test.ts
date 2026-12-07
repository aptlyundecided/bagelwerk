import assert from "node:assert/strict";
import test from "node:test";

import { AgentRunError, classifyAgentFailure, failureClassForReason, readStructuredReply, runJsonlProcess, type AgentRunErrorReason } from "./agentRunEvents";

test("every harness reason maps to transport except unreadable output, which is a contract failure", () => {
  const transport: AgentRunErrorReason[] = ["timeout", "aborted", "exit", "spawn", "http", "empty-output", "truncated"];
  for (const reason of transport) assert.equal(failureClassForReason(reason), "transport", reason);
  assert.equal(failureClassForReason("invalid-output"), "contract");
});

test("classifyAgentFailure blames the Node for anything that is not a harness error", () => {
  assert.equal(classifyAgentFailure(new AgentRunError({ message: "m", harness: "codex", reason: "timeout" })), "transport");
  assert.equal(classifyAgentFailure(new AgentRunError({ message: "m", harness: "claude-code", reason: "invalid-output" })), "contract");
  assert.equal(classifyAgentFailure(new Error("cited excerpt 4 but only 2 were opened")), "node");
});

test("readStructuredReply prefers the provider's parsed object", () => {
  assert.deepEqual(readStructuredReply("ignored prose", { op: "read" }), { ok: true, value: { op: "read" } });
});

test("readStructuredReply accepts one JSON value, optionally fenced", () => {
  assert.deepEqual(readStructuredReply(' {"op":"search"} '), { ok: true, value: { op: "search" } });
  assert.deepEqual(readStructuredReply('```json\n{"op":"search"}\n```'), { ok: true, value: { op: "search" } });
});

test("readStructuredReply rejects prose around JSON and empty replies instead of guessing", () => {
  const prose = readStructuredReply('I\'ll search first. ```json {"op":"search"} ```');
  assert.equal(prose.ok, false);
  const trailing = readStructuredReply('{"op":"report"}\n\nBased on my investigation...');
  assert.equal(trailing.ok, false);
  assert.deepEqual(readStructuredReply("  "), { ok: false, issue: "the reply was empty" });
});

test("runJsonlProcess keeps an unterminated last line when a leftover process forces the exit drain", { skip: process.platform === "win32" }, async () => {
  const seen: Array<Record<string, unknown>> = [];
  const script = 'printf \'{"event":"init"}\\n\'; sleep 30 & printf \'{"event":"result"}\'';
  const result = await runJsonlProcess({
    command: "sh",
    args: ["-c", script],
    cwd: process.cwd(),
    env: process.env,
    exitDrainMs: 200,
    onJson: (value) => seen.push(value),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(seen, [{ event: "init" }, { event: "result" }]);
});
