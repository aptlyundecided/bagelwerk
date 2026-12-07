// Deterministic ACP-only test child. Run Node with this file copied to <cwd>/acp.
const { spawn } = require("node:child_process");
const { appendFileSync, writeFileSync } = require("node:fs");
const readline = require("node:readline");

const scenario = process.env.FAKE_AGY_CASE;
const sessionId = "b57c2d4e-cb17-478b-91db-3ce8a0b8cf65";
const fixtureUrl = "https://accounts.google.com/fictional-login?secret=fixture-only";
const log = (msg) => appendFileSync("wire.jsonl", `${JSON.stringify(msg)}\n`);
const frame = (msg) => `${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`;
const send = (...msgs) => process.stdout.write(msgs.map(frame).join(""));
const reply = (id, result) => send({ id, result });
const rpcFailure = (id, code, message) => send({ id, error: { code, message, data: { url: fixtureUrl } } });
const update = (value, id = sessionId) => ({ method: "session/update", params: { sessionId: id, update: value } });
const text = (textDelta, id = sessionId) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: textDelta } }, id);
const configUpdate = (configOptions, id = sessionId) => update({ sessionUpdate: "config_option_update", configOptions }, id);
const permission = (id, options) => send({ id, method: "session/request_permission", params: { sessionId, options } });
let model = "gemini-default";
let level = "medium";
const config = () => [
  { id: "model", type: "select", name: "Model", currentValue: model, options: [{ group: "gemini", name: "Gemini", options: [{ value: "gemini-4-neon", name: "Gemini Neon" }] }, { value: "gemini-default", name: "Default" }] },
  { id: "thought_level", type: "select", name: "Thinking", currentValue: level, options: (model === "gemini-default" ? ["medium"] : ["medium", "high"]).map((value) => ({ value, name: value })) },
];
let pendingPrompt;
let turns = 0;
let keepAlive;
log({ pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd() });

const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => {
  if (scenario === "stuck-turn" || scenario === "stuck-startup" || scenario === "stuck-close") keepAlive ??= setInterval(() => {}, 1000);
});
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method, params } = msg;
  if (method === "initialize") {
    if (scenario === "stuck-startup") return;
    const sessionCapabilities = scenario === "load-only" ? {} : { resume: {}, close: {} };
    reply(id, {
      protocolVersion: scenario === "wrong-version" ? 2 : 1,
      agentCapabilities: {
        ...(scenario !== "no-resume" ? { loadSession: true, sessionCapabilities } : {}),
        ...(scenario === "http-and-system" ? { mcpCapabilities: { http: true }, sessionCapabilities: { ...sessionCapabilities, systemPrompt: { mode: { override: {} } } } } : {}),
        ...(scenario === "vendor-append" ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {}),
      },
    });
  } else if (["session/new", "session/load", "session/resume"].includes(method)) {
    if (scenario === "signed-out") {
      process.stderr.write(`Private diagnostic: ${fixtureUrl}\n`);
      rpcFailure(id, -32000, "Authentication required"); // Google's documented ACP error, not print-mode stderr.
      return;
    }
    if (scenario === "unknown-session") return rpcFailure(id, -32002, fixtureUrl);
    if (method === "session/load") send(text("old replay must not become live"));
    if (scenario === "mcp-helper") {
      // Simulate a stdio MCP helper in the ACP child's own process group. The inherited
      // stdout holds the ACP pipe open after leader exit; the test's loopback socket
      // observes helper death without depending on when the OS reaps an orphan.
      const helper = spawn(process.execPath, ["-e", `require('node:net').createConnection(Number(process.argv[1]), '127.0.0.1').resume()`, process.env.FAKE_MCP_PORT], {
        stdio: ["ignore", "inherit", "inherit"],
      });
      helper.unref();
    }
    const opened = { ...(method === "session/new" ? { sessionId } : {}), configOptions: config() };
    if (scenario === "config-open-batch") {
      model = "gemini-4-neon";
      send(configUpdate([]), { id, result: opened }, configUpdate(config()), configUpdate(null), configUpdate([], "other"));
    } else reply(id, opened);
  } else if (method === "session/set_config_option") {
    const before = config();
    if (params.configId === "model") model = params.value;
    if (params.configId === "thought_level") level = params.value;
    const configured = { configOptions: config() };
    if (scenario === "config-set-batch" && params.configId === "model") {
      level = "high";
      send({ id, result: configured }, configUpdate(config()));
    } else if (scenario === "config-set-unconfirmed") {
      send({ id, result: { configOptions: before } }, configUpdate(config()));
    } else reply(id, configured);
  } else if (method === "session/prompt") {
    turns++;
    switch (params.prompt[0].text) {
      case "hold":
        pendingPrompt = id;
        send(text("waiting"));
        return;
      case "permission":
        pendingPrompt = id;
        permission("tool-perm", [{ optionId: "remember", kind: "allow_always" }, { optionId: "yes", kind: "allow_once" }]);
        return;
      case "refusal": case "max_tokens": case "max_turn_requests": case "cancelled":
        send(text("partial"), { id, result: { stopReason: params.prompt[0].text } });
        return;
      case "empty": return reply(id, { stopReason: "end_turn" });
      case "missing-stop": return reply(id, {});
      case "rpc-error": return rpcFailure(id, -32603, fixtureUrl);
      case "lost-auth": return rpcFailure(id, -32000, fixtureUrl);
      case "broken": return process.stdout.write(`not valid JSON: ${fixtureUrl}\n`);
      case "exit-leader": return process.exit(0); // Do not end the stdout stream shared with the helper.
      case "vanish":
        send(text("partial"));
        process.stdout.end(() => process.exit(0));
        return;
    }
    // Deliberately split a multibyte text delta over writes, and batch later frames in a single write.
    const first = Buffer.from(frame(text("🙂 first\n")));
    const split = first.indexOf(Buffer.from("🙂")) + 2;
    process.stdout.write(first.subarray(0, split));
    setImmediate(() => {
      process.stdout.write(first.subarray(split));
      send(text("different session", "other"), update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning" } }),
        update({ sessionUpdate: "tool_call", toolCallId: "tool-1", kind: "edit", title: "Edit scratch file", status: "pending" }),
        update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed", rawOutput: fixtureUrl }),
        update({ sessionUpdate: "usage_update", used: 50, size: 1000 }), text(`turn ${turns}: ${params.prompt[0].text}`),
        { id, result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 4, cachedReadTokens: 2, thoughtTokens: 1, totalTokens: 24 } } },
        text("unscoped after response"));
    });
  } else if (method === "session/cancel" && pendingPrompt !== undefined) {
    if (scenario === "stuck-turn") return;
    if (scenario === "cancel-race") return reply(pendingPrompt, { stopReason: "end_turn" });
    permission("late-perm", [{ optionId: "yes", kind: "allow_once" }]);
  } else if (id === "late-perm") {
    reply(pendingPrompt, { stopReason: "cancelled" });
    pendingPrompt = undefined;
  } else if (id === "tool-perm") {
    send(text("permission reply handled"), { id: pendingPrompt, result: { stopReason: "end_turn" } });
    pendingPrompt = undefined;
  } else if (method === "session/close" && scenario !== "stuck-close") {
    reply(id, {});
  }
});
writeFileSync("fixture-ready", "yes");
