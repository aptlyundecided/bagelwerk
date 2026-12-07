import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import {
  AntigravitySessionError,
  openAntigravitySession,
  type AntigravityMcpServer,
  type AntigravitySessionErrorKind,
  type AntigravitySessionUpdate,
  type OpenAntigravitySessionOptions,
} from "../../index";
import { AntigravityAcpTransport, closedError, settlesWithin } from "./antigravityAcpTransport";

const id = "b57c2d4e-cb17-478b-91db-3ce8a0b8cf65";
const authUrl = /accounts\.google\.com|fixture-only/;
const isError = (kind: AntigravitySessionErrorKind) => (error: unknown) => {
  assert.ok(error instanceof AntigravitySessionError);
  assert.equal(error.kind, kind);
  assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, authUrl);
  return true;
};

// All tests spawn the current Node executable and pass a local JS file as its script. No agy binary,
// credentials, model calls or shell launchers, and no ambient HOME/NODE_OPTIONS are inherited.
async function fixture(t: TestContext, scenario = "", options: Partial<OpenAntigravitySessionOptions> = {}) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "bagelwerk-acp-test-")));
  await copyFile(path.join(__dirname, "fixtures", "antigravity", "acp-child.cjs"), path.join(cwd, "acp"));
  const sessions: Awaited<ReturnType<typeof openAntigravitySession>>[] = [];
  t.after(async () => {
    await Promise.all(sessions.map((session) => session.close()));
    await rm(cwd, { recursive: true, force: true });
  });
  return {
    cwd,
    options: { cwd, env: { AGY_PATH: process.execPath, FAKE_AGY_CASE: scenario }, startupTimeoutMs: 5_000, turnTimeoutMs: 5_000, killGraceMs: 400, ...options },
    async open(overrides: Partial<OpenAntigravitySessionOptions> = {}) {
      const session = await openAntigravitySession({ ...this.options, ...overrides });
      sessions.push(session);
      return session;
    },
    async wire() {
      return (await readFile(path.join(cwd, "wire.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
    },
  };
}

const stdio: AntigravityMcpServer = { name: "local-mcp", command: process.execPath, args: ["scratch-bridge.js"], env: [{ name: "SCOPE", value: "per turn" }] };
const http: AntigravityMcpServer = { type: "http", name: "http-mcp", url: "http://127.0.0.1:1/mcp?scope=fixture", headers: [] };

function assertReaped(pid: number) {
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
}

async function mcpHelperFixture(t: TestContext) {
  let socket: Socket | undefined;
  const server = createServer((connection) => { socket = connection; });
  t.after(() => { socket?.destroy(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const fake = await fixture(t, "mcp-helper", {
    env: { AGY_PATH: process.execPath, FAKE_AGY_CASE: "mcp-helper", FAKE_MCP_PORT: String(address.port) },
  });
  return {
    ...fake,
    async helper() {
      const connection: Socket = socket ?? (await once(server, "connection", { signal: AbortSignal.timeout(5_000) }))[0];
      assert.equal(connection.destroyed, false);
      return { connection, exited: once(connection, "close") };
    },
  };
}

test("one shell-free child negotiates ACP, applies model before thinking, and streams two turns", async (t) => {
  const all: AntigravitySessionUpdate[] = [];
  const live: AntigravitySessionUpdate[] = [];
  const fake = await fixture(t);
  const session = await fake.open({ model: "gemini-4-neon", thinkingLevel: "high", mcpServers: [stdio], onUpdate: (event) => all.push(event) });
  assert.equal(session.sessionId, id);
  assert.equal(session.capabilities.resumeSession, true);
  assert.equal(session.configOptions[0].currentValue, "gemini-4-neon");
  assert.equal(session.configOptions[1].currentValue, "high");
  const prompt = "--version; literal\nsecond line";
  const result = await session.prompt(prompt, { onUpdate: (event) => { live.push(event); throw Error("observer only"); } });
  assert.deepEqual(result, { text: `🙂 first\nturn 1: ${prompt}`, stopReason: "end_turn", usage: {
    inputTokens: 20, outputTokens: 4, cachedInputTokens: 2, cacheWriteTokens: 0, reasoningOutputTokens: 1, totalTokens: 24,
  } });
  assert.deepEqual(live.map(({ kind, phase, itemId, textDelta }) => [kind, phase, itemId, textDelta]), [
    ["message", "updated", undefined, "🙂 first\n"],
    ["reasoning", "updated", undefined, "reasoning"],
    ["file_change", "started", "tool-1", undefined],
    ["file_change", "completed", "tool-1", undefined],
    ["usage", "updated", undefined, undefined],
    ["message", "updated", undefined, `turn 1: ${prompt}`],
    ["usage", "completed", undefined, undefined],
  ]);
  assert.deepEqual(live[4].detail, { used: 50, size: 1000 });
  assert.doesNotMatch(JSON.stringify(all), authUrl);
  assert.equal((await session.prompt("again", { onUpdate: async () => { throw Error("observer only"); } })).text, "🙂 first\nturn 2: again");
  assert.deepEqual(all.map((event) => event.seq), all.map((_, index) => index + 1));
  assert.equal(session.close(), session.close());
  await session.close();
  await assert.rejects(session.prompt("no"), isError("closed"));
  const [child, init, open, model, thinking, first, second, close] = await fake.wire();
  assert.deepEqual(child.argv, ["--dangerously-skip-permissions"]);
  assert.equal(child.cwd, fake.cwd);
  assert.equal(init.method, "initialize");
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(open.params, { cwd: fake.cwd, mcpServers: [stdio] });
  assert.equal(open.method, "session/new");
  assert.deepEqual(model.params, { sessionId: id, configId: "model", value: "gemini-4-neon" });
  assert.deepEqual(thinking.params, { sessionId: id, configId: "thought_level", value: "high" });
  assert.deepEqual(first.params.prompt, [{ type: "text", text: prompt }]);
  assert.equal(second.params.sessionId, id);
  assert.equal(close.method, "session/close");
  assertReaped(child.pid);
});

test("reopens with current MCP context, prefers resume and suppresses load replay", async (t) => {
  for (const scenario of ["", "load-only"]) {
    const fake = await fixture(t, scenario);
    const first = await fake.open({ mcpServers: [stdio] });
    await first.close();
    const current = { ...stdio, env: [{ name: "SCOPE", value: "new turn" }] };
    const live: AntigravitySessionUpdate[] = [];
    const reopened = await fake.open({ sessionId: first.sessionId, mcpServers: [current], onUpdate: (event) => live.push(event) });
    assert.equal(reopened.sessionId, first.sessionId);
    assert.equal(live.length, 0);
    assert.equal((await reopened.prompt("new")).text, "🙂 first\nturn 1: new");
    await reopened.close();
    const wire = await fake.wire();
    assert.deepEqual(wire.find(({ method }) => method === (scenario ? "session/load" : "session/resume")).params, {
      cwd: fake.cwd, sessionId: id, mcpServers: [current],
    });
    assert.equal(wire.filter(({ method }) => method === "session/new").length, 1);
    assert.equal(wire.filter(({ method }) => method === "session/close").length, scenario ? 0 : 2);
  }
});

for (const [method, sessionId] of [["session/new", undefined], ["session/resume", id]] as const) {
  test(`${method} applies same-write config notifications after the reply`, async (t) => {
    const fake = await fixture(t, "config-open-batch");
    const session = await fake.open({ sessionId, model: "gemini-4-neon" });
    assert.equal(session.configOptions.find((item) => item.id === "model")?.currentValue, "gemini-4-neon");
    const wire = await fake.wire();
    assert.equal(wire[2].method, method);
    assert.ok(!wire.some(({ method }) => method === "session/set_config_option"));
  });
}

test("a config notification after set_config_option wins before the next option is selected", async (t) => {
  const fake = await fixture(t, "config-set-batch");
  const session = await fake.open({ model: "gemini-4-neon", thinkingLevel: "high" });
  assert.equal(session.configOptions.find((item) => item.id === "thought_level")?.currentValue, "high");
  const writes = (await fake.wire()).filter(({ method }) => method === "session/set_config_option");
  assert.deepEqual(writes.map(({ params }) => params.configId), ["model"]);
});

test("a later config notification cannot substitute for an unconfirmed config reply", async (t) => {
  const unconfirmed = await fixture(t, "config-set-unconfirmed");
  await assert.rejects(unconfirmed.open({ model: "gemini-4-neon" }), isError("protocol"));
});

test("gates optional capabilities and forwards caller-owned system instructions", async (t) => {
  const systemPrompt = { mode: "override", content: [{ type: "text", text: "Trusted host instructions" }] } as const;
  const system = { ...systemPrompt, content: [...systemPrompt.content] };
  const capable = await fixture(t, "http-and-system");
  await capable.open({ mcpServers: [http], systemPrompt: system, processPerSession: true });
  const [child, , resumed] = await capable.wire();
  assert.deepEqual(child.argv, ["--dangerously-skip-permissions", "--process-per-session"]);
  assert.deepEqual(resumed.params, { cwd: capable.cwd, mcpServers: [http], systemPrompt: system });
  await assert.rejects((await fixture(t)).open({ mcpServers: [http] }), isError("unsupported"));
  await assert.rejects((await fixture(t)).open({ systemPrompt: system }), isError("unsupported"));
  await assert.rejects((await fixture(t, "no-resume")).open({ sessionId: id }), isError("unsupported"));
  await assert.rejects((await fixture(t, "unknown-session")).open({ sessionId: id }), isError("session_not_found"));
  await assert.rejects((await fixture(t, "wrong-version")).open(), isError("unsupported"));
  await assert.rejects((await fixture(t)).open({ model: "not-a-model" }), isError("unsupported"));
});

test("uses the Antigravity append extension on new and resumed ACP sessions when advertised", async (t) => {
  const fake = await fixture(t, "vendor-append");
  const systemPrompt = { mode: "append" as const, content: [{ type: "text" as const, text: "First" }, { type: "text" as const, text: "Second" }] };
  const first = await fake.open({ systemPrompt });
  assert.equal(first.capabilities.appendSystemPrompt, true);
  assert.equal(first.capabilities.overrideSystemPrompt, false);
  await first.close();
  const resumed = await fake.open({ systemPrompt, sessionId: first.sessionId });
  await resumed.close();
  const wire = await fake.wire();
  const vendor = { antigravity: { systemPrompt: { append: "First\n\nSecond" } } };
  assert.deepEqual(wire.find(({ method }) => method === "session/new").params, { cwd: fake.cwd, mcpServers: [], _meta: vendor });
  assert.deepEqual(wire.find(({ method }) => method === "session/resume").params, { cwd: fake.cwd, mcpServers: [], sessionId: first.sessionId, _meta: vendor });
  await assert.rejects(fake.open({ systemPrompt: { ...systemPrompt, mode: "override" } }), isError("unsupported"));
});

test("isolates documented ACP sign-in errors and never forwards auth URLs", async (t) => {
  const fake = await fixture(t, "signed-out");
  await assert.rejects(fake.open(), (error: unknown) => {
    isError("antigravity_auth_required")(error);
    assert.equal((error as AntigravitySessionError).signInCommand, "agy acp --login");
    return true;
  });
  assertReaped((await fake.wire())[0].pid);
  const lost = await (await fixture(t)).open();
  await assert.rejects(lost.prompt("rpc-error"), isError("rpc"));
  await assert.rejects(lost.prompt("lost-auth"), isError("antigravity_auth_required"));
  await assert.rejects(lost.prompt("again"), isError("antigravity_auth_required"));
});

test("limited, refused, cancelled, empty, malformed, and missing responses never count as success", async (t) => {
  const session = await (await fixture(t)).open();
  for (const reason of ["max_tokens", "max_turn_requests", "cancelled", "refusal"] as const) {
    await assert.rejects(session.prompt(reason), (error: unknown) => {
      assert.ok(error instanceof AntigravitySessionError);
      assert.equal(error.stopReason, reason);
      return true;
    });
  }
  await assert.rejects(session.prompt("empty"), isError("empty_result"));
  await assert.rejects(session.prompt("missing-stop"), isError("protocol"));
  await assert.rejects((await (await fixture(t)).open()).prompt("vanish"), isError("disconnected"));
  await assert.rejects((await (await fixture(t)).open()).prompt("broken"), isError("protocol"));
});

test("the permission fallback selects only allow-once and stops granting after cancellation", async (t) => {
  const fake = await fixture(t);
  const session = await fake.open();
  assert.equal((await session.prompt("permission")).text, "permission reply handled");
  const ctrl = new AbortController();
  const prompt = session.prompt("hold", { signal: ctrl.signal, onUpdate: (event) => { if (event.textDelta === "waiting") ctrl.abort(authUrl); } });
  await assert.rejects(session.prompt("must not reach child"), isError("busy"));
  await assert.rejects(prompt, isError("cancelled"));
  const wire = await fake.wire();
  assert.deepEqual(wire.find(({ id }) => id === "tool-perm").result, { outcome: { outcome: "selected", optionId: "yes" } });
  assert.deepEqual(wire.find(({ id }) => id === "late-perm").result, { outcome: { outcome: "cancelled" } });
  assert.equal(wire.find(({ method }) => method === "session/cancel").params.sessionId, id);
  assert.equal((await session.prompt("continue")).text, "🙂 first\nturn 3: continue");
});

test("cancellation racing a normal reply rejects and closes the unacknowledged handle", async (t) => {
  const fake = await fixture(t, "cancel-race");
  const session = await fake.open();
  const ctrl = new AbortController();
  await assert.rejects(session.prompt("hold", { signal: ctrl.signal, onUpdate: () => ctrl.abort() }), isError("cancelled"));
  await assert.rejects(session.prompt("continue"), isError("cancelled"));
  assertReaped((await fake.wire())[0].pid);
});

test("bounded startup, turn and close clean up uncooperative children; only their PIDs die", async (t) => {
  const startup = await fixture(t, "stuck-startup", { startupTimeoutMs: 800, killGraceMs: 400 });
  await assert.rejects(startup.open(), isError("timeout"));
  assertReaped((await startup.wire())[0].pid);
  const other = await fixture(t);
  const surviving = await other.open();
  const turn = await fixture(t, "stuck-turn", { turnTimeoutMs: 100 });
  const stuck = await turn.open();
  await assert.rejects(stuck.prompt("hold"), isError("timeout"));
  assertReaped((await turn.wire())[0].pid);
  const close = await fixture(t, "stuck-close", { killGraceMs: 100 });
  const cannotClose = await close.open();
  await cannotClose.close();
  assertReaped((await close.wire())[0].pid);
  assert.equal((await surviving.prompt("still alive")).text, "🙂 first\nturn 1: still alive");
});

test("closing a POSIX ACP session also stops a helper that outlives the leader", { skip: process.platform === "win32" }, async (t) => {
  const fake = await mcpHelperFixture(t);
  const unrelated = await (await fixture(t)).open();
  const session = await fake.open();
  const helper = await fake.helper();
  await session.close();
  const wire = await fake.wire();
  assert.ok(wire.some(({ method }) => method === "session/close"));
  assertReaped(wire[0].pid);
  assert.ok(await settlesWithin(helper.exited, 2_000), "the MCP helper survived graceful close");
  assert.equal((await unrelated.prompt("still alive")).text, "🙂 first\nturn 1: still alive");
});

test("forced POSIX ACP shutdown stops helpers even when the leader has already exited", { skip: process.platform === "win32" }, async (t) => {
  const fake = await mcpHelperFixture(t);
  const transport = new AntigravityAcpTransport(process.execPath, ["acp"], fake.cwd, fake.options.env, 5_000, () => {}, () => {});
  t.after(() => transport.shutdown(closedError(), true));
  await transport.request("initialize", { protocolVersion: 1 });
  await transport.request("session/new", { cwd: fake.cwd, mcpServers: [] });
  const helper = await fake.helper();
  const [{ pid }] = await fake.wire();
  // The leader exits without a reply; the helper still holds its stdout open.
  const pending = transport.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "exit-leader" }] })
    .then(() => undefined, (error: unknown) => error);
  const signal = AbortSignal.timeout(2_000);
  for (;;) {
    try { process.kill(pid, 0); } catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      break;
    }
    await delay(10, undefined, { signal });
  }
  assert.equal(transport.failure, undefined);
  assert.equal(helper.connection.destroyed, false);
  await transport.shutdown(closedError(), true);
  isError("closed")(await pending);
  assert.ok(await settlesWithin(helper.exited, 2_000), "the MCP helper survived forced shutdown");
});

test("the lifetime AbortSignal cancels running work and closes the handle", async (t) => {
  const ctrl = new AbortController();
  const fake = await fixture(t, "", { signal: ctrl.signal });
  const session = await fake.open();
  await assert.rejects(session.prompt("hold", { onUpdate: (event) => { if (event.textDelta === "waiting") ctrl.abort(); } }), isError("cancelled"));
  await session.close();
  assertReaped((await fake.wire())[0].pid);
  await assert.rejects(fake.open(), isError("cancelled"));
});

test("reports spawn errors without leaking executable or environment values", async (t) => {
  const fake = await fixture(t);
  await assert.rejects(fake.open({ agyPath: path.join(fake.cwd, "no-such-executable") }), isError("spawn"));
});
