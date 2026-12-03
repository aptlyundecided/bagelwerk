import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { createExecutionObserver } from "../executionObserver";
import type { FlowRunnerEvent } from "./events";

const unix = { skip: process.platform === "win32", timeout: 10_000 };
const sample = {
  type: "node-progress", at: "2026-12-01T00:00:00Z", flowId: "flow", sessionId: "session",
  qualifiedNodePath: "flow.work", progress: { kind: "message", message: "two\nlines → one frame" },
} as const satisfies FlowRunnerEvent;

async function listener(t: TestContext) {
  // Keep the path short enough for Darwin's sockaddr_un, even on hosts with a long TMPDIR.
  const dir = await mkdtemp("/tmp/bw-observer-");
  const socketPath = join(dir, "s");
  const server = createServer({ pauseOnConnect: true });
  let peer: Socket | undefined;
  const accepted = new Promise<Socket>(resolve => server.once("connection", socket => {
    peer = socket;
    resolve(socket);
  }));
  t.after(async () => {
    peer?.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, "listening");
  return { socketPath, accepted };
}

function reader(peer: Socket) {
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]();
  peer.resume();
  return async () => {
    const line = await lines.next();
    assert.equal(line.done, false, "peer closed unexpectedly");
    assert.ok(Buffer.byteLength(line.value) + 1 <= 16 * 1024);
    return JSON.parse(line.value) as { version: number; executionId: string; seq: number; kind: string; event?: FlowRunnerEvent };
  };
}

test("idle heartbeats and intact NDJSON events share one increasing sequence", unix, async t => {
  const { socketPath, accepted } = await listener(t);
  const observer = createExecutionObserver({ socketPath, executionId: "ex", heartbeatMs: 20 });
  t.after(observer.close);
  const peer = await accepted;
  const next = reader(peer);
  assert.deepEqual(await next(), { version: 1, executionId: "ex", seq: 1, kind: "heartbeat" });
  const idle = await next();
  assert.equal(idle.kind, "heartbeat");
  assert.equal(idle.seq, 2);
  observer.onEvent(sample);
  let frame = await next();
  while (frame.kind === "heartbeat") frame = await next();
  assert.ok(frame.seq > idle.seq);
  assert.deepEqual(frame, { version: 1, executionId: "ex", seq: frame.seq, kind: "event", event: sample });
  const closed = once(peer, "close");
  observer.close();
  observer.close();
  observer.onEvent(sample);
  await closed;
});

test("drops opaque child output and oversized (including escaped) frames without breaking later events", unix, async t => {
  const { socketPath, accepted } = await listener(t);
  const observer = createExecutionObserver({ socketPath, executionId: "ex", heartbeatMs: 60_000 });
  t.after(observer.close);
  const next = reader(await accepted);
  const start = await next();
  let inspected = false;
  observer.onEvent({ ...sample, type: "child-event", source: "provider", get event() { inspected = true; return null; } });
  for (const message of ["x".repeat(1_000_000), "\0".repeat(4_000)]) {
    observer.onEvent({ ...sample, progress: { kind: "message", message } });
  }
  observer.onEvent(sample);
  assert.equal(inspected, false);
  const delivered = await next();
  assert.equal(delivered.seq, start.seq + 4);
  assert.deepEqual(delivered.event, sample);
});

test("only named sources deliver nested flow data; unsafe or bulk child events leave gaps", unix, async t => {
  const { socketPath, accepted } = await listener(t);
  const source = "recipe.selected";
  const observer = createExecutionObserver({ socketPath, executionId: "ex", heartbeatMs: 60_000, childEventSources: [source] });
  t.after(observer.close);
  const next = reader(await accepted);
  const start = await next();
  const child = (event: unknown) => ({ type: "child-event", at: sample.at, flowId: "flow", sessionId: "session", source, event }) as const;
  let hookCalls = 0;
  function forbidden(): never { hookCalls++; throw new Error("must not run child code"); }
  observer.onEvent({ ...child(null), source: source + ".debug", get event() { return forbidden(); } });
  observer.onEvent({ ...child(null), get event() { return forbidden(); } });

  const giant = new Array(2 ** 30); // Sparse; never enumerate or inspect its elements.
  Object.defineProperty(giant, 0, { get: forbidden });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const unsafe = [giant, { result: { toJSON: forbidden } }, { get result() { return forbidden(); } },
    new Proxy({}, { getPrototypeOf: forbidden, ownKeys: forbidden, get: forbidden }), cyclic,
    [Array(140).fill(null), Array(140).fill(null)], "x".repeat(1_000_000), NaN, new Date(0)];
  for (const data of unsafe) observer.onEvent(child(data));

  const recipe = child({ id: "r-17", ingredients: [{ name: "lime", count: 2 }, null], tags: [], selected: true });
  observer.onEvent(recipe);
  const frame = await next();
  assert.deepEqual(frame, { version: 1, executionId: "ex", seq: start.seq + unsafe.length + 3, kind: "event", event: recipe });
  assert.equal(hookCalls, 0);
});

test("a real paused reader stops further encoding and writes; after drain the wire shows the drops", unix, async t => {
  const { socketPath, accepted } = await listener(t);
  const observer = createExecutionObserver({ socketPath, executionId: "ex", heartbeatMs: 20 });
  t.after(observer.close);
  const peer = await accepted;
  const next = reader(peer);
  const start = await next();
  peer.pause();

  let encoded = 0;
  const payload = "x".repeat(8_192);
  const bulk = { ...sample, progress: { kind: "message", get message() { encoded++; return payload; } } } as const;
  const batch = 8_192;
  for (let i = 0; i < batch; i++) observer.onEvent(bulk);
  const beforeSecondBatch = encoded;
  assert.ok(encoded > 0 && encoded < batch, "a burst larger than the socket buffers must encounter pressure");
  for (let i = 0; i < batch; i++) observer.onEvent(bulk);
  assert.equal(encoded, beforeSecondBatch, "no new serializations while the socket is full");

  peer.resume();
  let delivered = 0;
  let previous = start.seq;
  for (;;) {
    const frame = await next();
    assert.ok(frame.seq > previous);
    if (frame.kind === "event") delivered++;
    if (frame.seq > start.seq + 2 * batch) {
      assert.equal(frame.kind, "heartbeat");
      assert.ok(frame.seq > previous + 1, "the resumed stream must expose a sequence gap");
      break;
    }
    previous = frame.seq;
  }
  assert.equal(delivered, beforeSecondBatch, "no queued backlog replayed after the drain");
});

test("disabled, missing, disconnected, and already closed observers are safe to call", unix, async t => {
  const { socketPath, accepted } = await listener(t);
  const disabled = createExecutionObserver({ executionId: "ex" });
  const missing = createExecutionObserver({ socketPath: socketPath + "-missing", executionId: "ex" });
  const observer = createExecutionObserver({ socketPath, executionId: "ex" });
  t.after(() => { disabled.close(); missing.close(); observer.close(); });
  const peer = await accepted;
  await reader(peer)();
  const closed = once(peer, "close");
  peer.destroy();
  observer.onEvent(sample); // Race the peer shutdown.
  await closed;
  for (const publisher of [disabled, missing, observer]) {
    publisher.onEvent(sample);
    publisher.close();
    publisher.onEvent(sample);
    publisher.close();
  }
});

test("a connected socket and idle heartbeat do not hold a child process open", unix, async t => {
  const { socketPath, accepted } = await listener(t);
  const child = spawn(process.execPath, ["--require", "tsx/cjs", "--eval", `
    require(process.argv[1]).createExecutionObserver({ socketPath: process.argv[2], executionId: 'ex', heartbeatMs: 20 });
    setTimeout(() => {}, 200); // Ordinary referenced work ends without explicitly closing telemetry.
  `, require.resolve("../executionObserver"), socketPath], { stdio: "ignore", timeout: 5_000 });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const [exit, first] = await Promise.all([once(child, "exit"), accepted.then(peer => reader(peer)())]);
  assert.equal(first.kind, "heartbeat");
  assert.deepEqual(exit, [0, null]);
});
