import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AgentRunError, type AgentRunErrorReason, type AgentRunEvent } from "./agentRunEvents";
import {
  AntigravityAuthRequiredError,
  buildAntigravityArgs,
  executeAntigravityAgentNodeSession,
  type AntigravityCommandInvocation,
  type AntigravityStreamEvent,
  type ExecuteAntigravityAgentNodeSessionDeps,
} from "./antigravityAgentCore";

// Streams recorded from agy 1.5.25 (see fixtures/antigravity/README.md).
const fixture = (name: string) => readFileSync(path.join(__dirname, "fixtures", "antigravity", name), "utf8");
const events = (name: string) =>
  fixture(name).split("\n").filter(Boolean).map((line) => JSON.parse(line) as AntigravityStreamEvent);

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "agy-core-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const params = (cwd: string) => ({
  provider: "antigravity",
  model: "gemini-4-neon-low",
  thinkingLevel: "low" as const,
  allowedTools: [],
  cwd,
  prompt: "do the thing",
});

/** Replays a recorded run through the injected command runner. */
function replay(run: { stream?: string; stderr?: string; exitCode: number | null; timedOut?: boolean }) {
  return async (invocation: AntigravityCommandInvocation) => {
    if (run.stderr) invocation.onStderr(run.stderr);
    for (const event of run.stream ? events(run.stream) : []) invocation.onEvent(event);
    return { exitCode: run.exitCode, stderr: run.stderr ?? "", timedOut: run.timedOut };
  };
}

async function execute(t: TestContext, deps: ExecuteAntigravityAgentNodeSessionDeps) {
  const dir = await tempDir(t);
  return executeAntigravityAgentNodeSession(params(dir), { env: {}, observationRoot: dir, ...deps });
}

async function expectFailure(t: TestContext, deps: ExecuteAntigravityAgentNodeSessionDeps, reason: AgentRunErrorReason) {
  let caught: unknown;
  await assert.rejects(execute(t, deps), (error) => {
    caught = error;
    return true;
  });
  assert.ok(caught instanceof AgentRunError, String(caught));
  assert.equal(caught.reason, reason, caught.message);
  assert.equal(caught.harness, "antigravity");
  return caught;
}

const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8"));

test("always runs with full access and a print timeout", () => {
  assert.deepEqual(buildAntigravityArgs({ prompt: "-- hi", model: "gemini-4-neon-low", printTimeoutMs: 90_500 }), [
    "-p", "-- hi",
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    "--model", "gemini-4-neon-low",
    "--print-timeout", "91s",
  ]);
});

test("a prompt that is just one of agy's flag names is still passed as the prompt", () => {
  // agy 1.5.25 reads `-p --version` as its version flag and `-p -c` / `-p --model=x` as a misplaced flag.
  for (const prompt of ["--version", "--help", "--sandbox", "-c", "--model=x"]) {
    const args = buildAntigravityArgs({ prompt, model: "gemini-4-neon-low", printTimeoutMs: 1000 });
    assert.equal(args[1], ` ${prompt}`);
  }
  for (const prompt of ["--help me fix this", "---\ntitle: x\n---", "- x\n- y", "-c\n"]) {
    assert.equal(buildAntigravityArgs({ prompt, model: "gemini-4-neon-low", printTimeoutMs: 1000 })[1], prompt);
  }
});

test("a SUCCESS result returns the reply, usage, run events and artifacts", async (t) => {
  const seen: AgentRunEvent[] = [];
  const result = await execute(t, {
    runAntigravityCommand: replay({ stream: "success-shell.ndjson", exitCode: 0 }),
    onRunEvent: (event) => seen.push(event),
  });

  assert.equal(result.rawText, "done");
  assert.equal(result.sessionId, "3c28d08b-fa1f-487b-8efd-444ad6d45cb4");
  assert.equal(result.numTurns, 1);
  assert.deepEqual(result.usage, {
    input: 19320,
    output: 126,
    cacheRead: 15057,
    cacheWrite: 0,
    totalTokens: 34503,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  assert.equal(result.tokenUsage?.inputTokens, 34377);
  assert.equal(result.tokenUsage?.reasoningOutputTokens, 79);

  assert.deepEqual(seen.map((event) => `${event.kind}:${event.phase}`), [
    "session:started",
    "command:started",
    "command:completed",
    "message:completed",
    "usage:completed",
    "result:completed",
  ]);
  assert.equal(seen[1].summary, "$ echo ran > shell.txt");
  assert.equal(seen[1].itemId, seen[2].itemId);

  assert.equal(await readFile(result.artifactPath, "utf8"), "done\n");
  const metadata = await readJson(result.artifactPath.replace(/\.md$/, ".json"));
  assert.equal(metadata.rawText, "done");
  assert.equal(metadata.usage.output, 126);
  const summary = await readJson(path.join(result.observationDir!, "summary.json"));
  assert.equal(summary.executionStatus, "completed");
  assert.equal(summary.toolExecutionCount, 1);
});

test("file changes and a failing command are told apart in the timeline", async (t) => {
  const seen: AgentRunEvent[] = [];
  const result = await execute(t, {
    runAntigravityCommand: replay({ stream: "success-tools.ndjson", exitCode: 0 }),
    onRunEvent: (event) => seen.push(event),
  });

  assert.equal(result.rawText, "starting\nfinished");
  assert.deepEqual(
    seen.filter((event) => event.phase !== "started").map((event) => `${event.kind}:${event.phase}`),
    ["message:completed", "file_change:completed", "command:failed", "command:completed", "message:completed", "usage:completed", "result:completed"],
  );
});

test("an ERROR result carries its error text", async (t) => {
  const error = await expectFailure(t, {
    runAntigravityCommand: replay({ stream: "error-bad-model.ndjson", stderr: fixture("error-bad-model.stderr.txt"), exitCode: 1 }),
  }, "exit");
  assert.match(error.message, /returned ERROR: invalid model selection/);
  assert.equal(error.exitCode, 1);
  const failure = await readJson(path.join(error.observationDir!, "failure.json"));
  assert.equal(failure.failureClass, "transport");
});

test("an ERROR result fails even when agy exits 0", async (t) => {
  await expectFailure(t, { runAntigravityCommand: replay({ stream: "error-bad-model.ndjson", exitCode: 0 }) }, "exit");
});

test("exit 3 is a timeout", async (t) => {
  const error = await expectFailure(t, {
    runAntigravityCommand: replay({ stream: "print-timeout.ndjson", stderr: fixture("print-timeout.stderr.txt"), exitCode: 3 }),
    timeoutMs: 3000,
  }, "timeout");
  assert.match(error.message, /3s limit/);
});

test("a missing result fails whatever the exit code", async (t) => {
  // The recorded success run with its closing result removed.
  const runAntigravityCommand = (exitCode: number) => async (invocation: AntigravityCommandInvocation) => {
    for (const event of events("success-shell.ndjson").slice(0, -1)) invocation.onEvent(event);
    return { exitCode, stderr: "" };
  };
  const clean = await expectFailure(t, { runAntigravityCommand: runAntigravityCommand(0) }, "empty-output");
  assert.match(clean.message, /without a result \(exit code 0\)/);
  assert.equal(clean.rawText, "done");
  assert.equal(clean.tokenUsage?.outputTokens, 126, "usage so far comes from the steps");
  await expectFailure(t, { runAntigravityCommand: runAntigravityCommand(1) }, "exit");
});

test("a caller abort after a SUCCESS result keeps the reply; before a result it is a cancel", async (t) => {
  // agy has written its result and exited, but stdout stays open (drain window) when the caller aborts.
  const abortAfter = (count: number) => {
    const caller = new AbortController();
    const runAntigravityCommand = async (invocation: AntigravityCommandInvocation) => {
      for (const event of events("success-shell.ndjson").slice(0, count)) invocation.onEvent(event);
      caller.abort();
      return { exitCode: 0, stderr: "" };
    };
    return { runAntigravityCommand, signal: caller.signal };
  };
  const result = await execute(t, abortAfter(Infinity));
  assert.equal(result.rawText, "done");
  await expectFailure(t, abortAfter(-1), "aborted");
});

test("a sign-in prompt on stderr aborts the run at once with antigravity_auth_required", async (t) => {
  let abortedOnPrompt = false;
  const error = await expectFailure(t, {
    runAntigravityCommand: async (invocation) => {
      const stderr = fixture("auth-required.stderr.txt");
      // Split mid-phrase: stderr arrives in arbitrary chunks.
      invocation.onStderr(stderr.slice(0, 9));
      assert.equal(invocation.signal.aborted, false);
      invocation.onStderr(stderr.slice(9));
      abortedOnPrompt = invocation.signal.aborted;
      return { exitCode: null, stderr };
    },
  }, "exit");

  assert.equal(abortedOnPrompt, true);
  assert.ok(error instanceof AntigravityAuthRequiredError);
  assert.equal(error.kind, "antigravity_auth_required");
  assert.doesNotMatch(error.stderrTail!, /accounts\.google\.com/);
  const failure = await readJson(path.join(error.observationDir!, "failure.json"));
  assert.equal(failure.kind, "antigravity_auth_required");
  assert.doesNotMatch(JSON.stringify(failure), /accounts\.google\.com/);
});

test("an 'authentication failed' ERROR result is also antigravity_auth_required", async (t) => {
  const error = await expectFailure(t, {
    runAntigravityCommand: async (invocation) => {
      invocation.onEvent({ event: "result", result: { status: "ERROR", error: "authentication failed or timed out" } });
      return { exitCode: 1, stderr: "" };
    },
  }, "exit");
  assert.ok(error instanceof AntigravityAuthRequiredError);
});

test("mentioning authentication mid-line on stderr does not stop a run", async (t) => {
  const result = await execute(t, {
    runAntigravityCommand: replay({ stream: "success-shell.ndjson", stderr: "mcp server x: authentication required\n", exitCode: 0 }),
  });
  assert.equal(result.rawText, "done");
});

test("an 'authentication required' line from a process agy started does not stop a run", async (t) => {
  // Commands and MCP servers that agy starts share its stderr.
  for (const stderr of ["Error: authentication required\n", "Authentication required for https://registry.example\n"]) {
    const result = await execute(t, { runAntigravityCommand: replay({ stream: "success-shell.ndjson", stderr, exitCode: 0 }) });
    assert.equal(result.rawText, "done", stderr);
  }
});

test("a sign-in phrase mid-line where the kept stderr tail is cut does not stop a run", async (t) => {
  // Only the last 16000 characters of stderr are kept; the cut can land just before the phrase on a longer line.
  const phrase = "Authentication required. Please visit the URL to log in to the registry";
  const stderr = `${"x".repeat(20_000)}mcp server x: ${phrase}\n${"y".repeat(16_000 - phrase.length - 1)}`;
  const result = await execute(t, { runAntigravityCommand: replay({ stream: "success-shell.ndjson", stderr, exitCode: 0 }) });
  assert.equal(result.rawText, "done");
});

// The tests below use the real command runner against a stand-in `agy` executable.
const posixOnly = { skip: process.platform === "win32" };

async function fakeAgy(t: TestContext, body: string): Promise<{ dir: string; env: NodeJS.ProcessEnv }> {
  const dir = await tempDir(t);
  const bin = path.join(dir, "agy");
  await writeFile(bin, `#!${process.execPath}\nconst fs = require("node:fs");\nconst cp = require("node:child_process");\n${body}\n`, "utf8");
  await chmod(bin, 0o755);
  return { dir, env: { ...process.env, AGY_PATH: bin } };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitUntilDead(pid: number): Promise<boolean> {
  for (let i = 0; i < 100 && alive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return !alive(pid);
}

/** Starts a grandchild that inherits agy's output pipes and records its pid. */
const SPAWN_GRANDCHILD = `
const child = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
fs.writeFileSync("grandchild.pid", String(child.pid));
child.unref();`;

test("spawns agy in cwd with no stdin", posixOnly, async (t) => {
  const { dir, env } = await fakeAgy(t, `
const stdin = fs.fstatSync(0);
const response = JSON.stringify({ cwd: process.cwd(), stdinIsDevNull: stdin.rdev === fs.statSync("/dev/null").rdev, args: process.argv.slice(2) });
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response } }));`);

  const result = await executeAntigravityAgentNodeSession(params(dir), { env, observationRoot: dir, timeoutMs: 20_000 });
  const reported = JSON.parse(result.rawText);
  assert.equal(reported.cwd, await import("node:fs/promises").then((fs) => fs.realpath(dir)));
  assert.equal(reported.stdinIsDevNull, true);
  assert.deepEqual(reported.args, buildAntigravityArgs({ prompt: "do the thing", model: "gemini-4-neon-low", printTimeoutMs: 20_000 }));
});

test("kills a signed-out agy and everything it started, without waiting for the timeout", posixOnly, async (t) => {
  const { dir, env } = await fakeAgy(t, `${SPAWN_GRANDCHILD}
process.stderr.write(${JSON.stringify(fixture("auth-required.stderr.txt"))});
setInterval(() => {}, 1000);`);

  await assert.rejects(
    executeAntigravityAgentNodeSession(params(dir), { env, observationRoot: dir, timeoutMs: 600_000 }),
    AntigravityAuthRequiredError,
  );
  assert.equal(await waitUntilDead(Number(await readFile(path.join(dir, "grandchild.pid"), "utf8"))), true);
});

test("kills the process group when agy overruns its own print timeout", posixOnly, async (t) => {
  const { dir, env } = await fakeAgy(t, `${SPAWN_GRANDCHILD}
setInterval(() => {}, 1000);`);

  await assert.rejects(
    executeAntigravityAgentNodeSession(params(dir), { env, observationRoot: dir, timeoutMs: 1500, killGraceMs: 500 }),
    (error) => error instanceof AgentRunError && error.reason === "timeout",
  );
  assert.equal(existsSync(path.join(dir, "grandchild.pid")), true);
  assert.equal(await waitUntilDead(Number(await readFile(path.join(dir, "grandchild.pid"), "utf8"))), true);
});

test("does not hang when a process agy left behind holds its output open", posixOnly, async (t) => {
  const { dir, env } = await fakeAgy(t, `${SPAWN_GRANDCHILD}
console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));`);

  const result = await executeAntigravityAgentNodeSession(params(dir), { env, observationRoot: dir, timeoutMs: 600_000 });
  assert.equal(result.rawText, "ok");
  assert.equal(await waitUntilDead(Number(await readFile(path.join(dir, "grandchild.pid"), "utf8"))), true);
});

test("a missing agy binary is a spawn failure", async (t) => {
  await expectFailure(t, { env: { AGY_PATH: "/nonexistent/agy" } }, "spawn");
});

test("refuses a .cmd/.bat AGY_PATH on Windows instead of handing the prompt to cmd.exe", posixOnly, async (t) => {
  // Stand in for Windows: Node then starts a .cmd through process.env.comspec with the args joined unquoted.
  const dir = await tempDir(t);
  const shell = path.join(dir, "fake-cmd");
  const ran = path.join(dir, "shell-command-line.txt");
  await writeFile(shell, `#!/bin/sh\nprintf '%s' "$*" > ${JSON.stringify(ran)}\n`, "utf8");
  await chmod(shell, 0o755);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const comspec = process.env.comspec;
  Object.defineProperty(process, "platform", { value: "win32" });
  process.env.comspec = shell;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (comspec === undefined) delete process.env.comspec;
    else process.env.comspec = comspec;
  });

  await assert.rejects(
    executeAntigravityAgentNodeSession(
      { ...params(dir), prompt: "Fix the login bug & report back" },
      { env: { ...process.env, AGY_PATH: "C:\\Program Files\\agy\\agy.cmd" }, observationRoot: dir, timeoutMs: 5000 },
    ),
    (error) => error instanceof AgentRunError && error.reason === "spawn" && /\.cmd\/\.bat launcher/.test(error.message),
  );
  assert.equal(existsSync(ran) ? readFileSync(ran, "utf8") : undefined, undefined, "the shell must never see the prompt");
});

test("a relative AGY_PATH is found from the caller's directory, not the agent's cwd", posixOnly, async (t) => {
  const { dir, env } = await fakeAgy(t, `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } }));`);
  const cwd = await tempDir(t);
  const callerDir = process.cwd();
  process.chdir(dir);
  t.after(() => process.chdir(callerDir));

  const result = await executeAntigravityAgentNodeSession(params(cwd), { env: { ...env, AGY_PATH: "./agy" }, observationRoot: cwd, timeoutMs: 20_000 });
  assert.equal(result.rawText, "ok");
});

test("a failed events.ndjson write mid-run does not crash the process before agy finishes", async (t) => {
  const root = await tempDir(t);
  const findFile = async (dir: string, name: string): Promise<string | undefined> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === name) return full;
      if (entry.isDirectory()) {
        const found = await findFile(full, name);
        if (found) return found;
      }
    }
    return undefined;
  };
  const runAntigravityCommand = async (invocation: AntigravityCommandInvocation) => {
    // Make events.ndjson unwritable (a directory), then keep agy "running" after the failed write.
    const promptFile = await findFile(root, "prompt.md");
    assert.ok(promptFile, "prompt.md is written before agy starts");
    await mkdir(path.join(path.dirname(promptFile), "events.ndjson"));
    for (const event of events("success-shell.ndjson")) invocation.onEvent(event);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { exitCode: 0, stderr: "" };
  };
  const result = await executeAntigravityAgentNodeSession(params(root), { env: {}, observationRoot: root, runAntigravityCommand });
  assert.equal(result.rawText, "done");
});
