import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  AgentRunError,
  addTokenUsage,
  boundedDetail,
  createRunEventRecorder,
  describeTokenUsage,
  emptyTokenUsage,
  preview,
  runJsonlProcess,
  tail,
  type AgentRunErrorReason,
  type AgentRunEvent,
  type AgentRunEventDraft,
  type AgentRunEventKind,
  type AgentTokenUsage,
} from "./agentRunEvents";
import { beginNodeObservation, type NodeQualityStatus } from "./nodeObservability";
import type { PiAgentUsage, PiThinkingLevel } from "./piAgentCore";

/**
 * Antigravity CLI (`agy`) harness. Measured against agy 1.5.25; the recorded streams the
 * tests replay are in `fixtures/antigravity/`.
 *
 * Agents always get full access (`--dangerously-skip-permissions`). There is deliberately no
 * restricted mode: `allowedTools` is recorded but not sent, and the model slug carries the
 * reasoning tier, so `thinkingLevel` is recorded but not sent either.
 */

export type AntigravityAgentNodeSessionParams = {
  provider: string;
  /** An `agy` model slug, for example `gemini-4-neon-low`. */
  model: string;
  thinkingLevel: PiThinkingLevel;
  allowedTools: string[];
  cwd: string;
  prompt: string;
};

export type AntigravityAgentNodeSessionResult = {
  provider: string;
  model: string;
  thinkingLevel: PiThinkingLevel;
  allowedTools: string[];
  cwd: string;
  prompt: string;
  rawText: string;
  artifactPath: string;
  observationDir?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** agy reports no prices, so every `cost` field is 0. */
  usage?: PiAgentUsage;
  tokenUsage?: AgentTokenUsage;
  agentPath: string;
  outputFormat: "stream-json";
  numTurns?: number;
  /** agy's `conversation_id`. */
  sessionId?: string;
};

type AntigravityNativeUsage = {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
};

export type AntigravityStepUpdate = {
  step_index?: number;
  state?: string;
  step_type?: string;
  text_delta?: string;
  tool_name?: string;
  tool_info?: { name?: string; parameters?: Record<string, unknown>; output?: unknown };
  duration_seconds?: number;
  usage?: AntigravityNativeUsage;
};

export type AntigravityResult = {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  num_turns?: number;
  usage?: AntigravityNativeUsage;
  finished_reason?: string;
};

export type AntigravityStreamEvent = {
  event: string;
  conversation_id?: string;
  init?: { model?: string; cwd?: string; tools?: string[]; permission_mode?: string };
  step_update?: AntigravityStepUpdate;
  result?: AntigravityResult;
};

export type AntigravityCommandInvocation = {
  agentPath: string;
  cwd: string;
  model: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
  /** Sent as `--print-timeout`: agy's own limit, which ends the run with exit 3. */
  printTimeoutMs: number;
  /** When to kill the whole process group if agy has not stopped by itself. */
  killAfterMs: number;
  /** Aborted by the caller, or by the core as soon as agy asks for sign-in. The runner must kill the process group. */
  signal: AbortSignal;
  onEvent: (event: AntigravityStreamEvent) => void;
  /** Must be called as stderr arrives, not only at exit: a signed-out agy never exits. */
  onStderr: (chunk: string) => void;
};

export type AntigravityCommandResult = {
  exitCode: number | null;
  stderr: string;
  /** The backstop kill fired. */
  timedOut?: boolean;
};

export type ExecuteAntigravityAgentNodeSessionDeps = {
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  randomId?: () => string;
  nodeId?: string;
  runId?: string;
  stream?: boolean;
  streamWriter?: (chunk: string) => void;
  /** Observation/artifact root. Satisfies the `BAGELWERK_AGENT_ARTIFACTS_ROOT` requirement without adding it to the child env. */
  observationRoot?: string;
  signal?: AbortSignal;
  /** Limit for the run (default 30 minutes). agy has no limit of its own, so one is always sent. */
  timeoutMs?: number;
  /** How long after `timeoutMs` to kill the process group (default 15 seconds). */
  killGraceMs?: number;
  onRunEvent?: (event: AgentRunEvent) => unknown;
  runAntigravityCommand?: (params: AntigravityCommandInvocation) => Promise<AntigravityCommandResult>;
};

/**
 * agy is signed out. Retrying cannot help: a person has to sign in. Check `kind`, not the
 * message.
 */
export class AntigravityAuthRequiredError extends AgentRunError {
  readonly kind = "antigravity_auth_required";

  constructor(params: Omit<ConstructorParameters<typeof AgentRunError>[0], "message" | "harness" | "reason">) {
    super({
      ...params,
      message: "Antigravity needs you to sign in: run `agy` in a terminal, sign in, then retry.",
      harness: "antigravity",
      reason: "exit",
    });
    this.name = "AntigravityAuthRequiredError";
  }
}

const ARTIFACTS_ROOT_ENV = "BAGELWERK_AGENT_ARTIFACTS_ROOT";
const AGY_PATH_ENV = "AGY_PATH";
const ALLOWED_THINKING_LEVELS = new Set<PiThinkingLevel>(["off", "low", "medium", "high"]);
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_KILL_GRACE_MS = 15 * 1000;
const EXIT_PRINT_TIMEOUT = 3;
// agy's own sign-in prompt (fixtures/antigravity/auth-required.stderr.txt), whole and at the start of a line:
// processes agy starts share its stderr, so a bare "authentication required" from one of them cannot kill a good run.
const AUTH_REQUIRED_STDERR = /^(?:error:\s*)?authentication required\. please visit the url to log in\b/im;
const AUTH_FAILED_RESULT = /^authentication (?:required|failed)\b/i;
const FILE_CHANGE_TOOLS = new Set(["write_file", "write_to_file", "replace_file_content", "multi_replace_file_content", "sed_file", "notebook_edit"]);

function sanitizeFilePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "value";
}

function isoTimestampForFilename(date: Date): string {
  return date.toISOString().replace(/:/g, "-").replace(/\./g, "-");
}

async function assertDirectoryExists(dir: string, label: string): Promise<string> {
  const resolved = path.resolve(dir);
  let st;
  try {
    st = await stat(resolved);
  } catch (error) {
    throw new Error(`${label} is not accessible: ${resolved} (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!st.isDirectory()) throw new Error(`${label} is not a directory: ${resolved}`);
  return resolved;
}

async function resolveArtifactsRoot(env: NodeJS.ProcessEnv, override?: string): Promise<string> {
  const raw = override?.trim() || env[ARTIFACTS_ROOT_ENV]?.trim();
  if (!raw) throw new Error(`${ARTIFACTS_ROOT_ENV} is required and must point to the shared agent artifacts root.`);
  const resolved = path.resolve(raw);
  await mkdir(resolved, { recursive: true });
  return assertDirectoryExists(resolved, ARTIFACTS_ROOT_ENV);
}

function validateParams(params: AntigravityAgentNodeSessionParams): void {
  if (!params.provider.trim()) throw new Error("provider is required");
  if (!params.model.trim()) throw new Error("model is required");
  if (!ALLOWED_THINKING_LEVELS.has(params.thinkingLevel)) {
    throw new Error(`thinkingLevel must be one of: ${Array.from(ALLOWED_THINKING_LEVELS).join(", ")}`);
  }
  if (!Array.isArray(params.allowedTools)) throw new Error("allowedTools must be an array");
  if (!params.prompt.trim()) throw new Error("prompt is required");
  if (!params.cwd.trim()) throw new Error("cwd is required");
}

function tryMirrorStreamChunk(writer: ((chunk: string) => void) | undefined, chunk: string): void {
  if (!writer || !chunk) return;
  try {
    writer(chunk);
  } catch {
    // Streaming is best-effort observability only.
  }
}

/** The sign-in link is single-use session material; keep it out of artifacts and the Record Store. */
function redactSignInLink(text: string): string {
  return text.replace(/https:\/\/accounts\.google\.com\/\S+/g, "[sign-in link removed]");
}

/** agy counts `input_tokens` without cache reads, and `thinking_tokens` inside `output_tokens`. */
export function parseAntigravityUsage(value: unknown): Partial<AgentTokenUsage> | undefined {
  if (!value || typeof value !== "object") return undefined;
  const usage = value as Record<string, unknown>;
  if (typeof usage.input_tokens !== "number" && typeof usage.output_tokens !== "number") return undefined;
  const num = (key: string) => (typeof usage[key] === "number" ? (usage[key] as number) : 0);
  return {
    inputTokens: num("input_tokens") + num("cache_read_tokens"),
    cachedInputTokens: num("cache_read_tokens"),
    outputTokens: num("output_tokens"),
    reasoningOutputTokens: num("thinking_tokens"),
  };
}

function toPiUsage(usage: AgentTokenUsage): PiAgentUsage {
  return {
    input: usage.inputTokens - usage.cachedInputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cachedInputTokens,
    cacheWrite: 0,
    totalTokens: usage.inputTokens + usage.outputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function toolKind(name: string): AgentRunEventKind {
  if (name === "run_command") return "command";
  if (FILE_CHANGE_TOOLS.has(name)) return "file_change";
  if (name === "search_web") return "web_search";
  return "tool";
}

/**
 * Projects one agy stream event to timeline steps. `stepTexts` collects each response step's
 * `text_delta`s so one message is emitted when the step is done. Pure apart from that map.
 */
export function projectAntigravityEvent(event: AntigravityStreamEvent, stepTexts: Map<number, string> = new Map()): AgentRunEventDraft[] {
  if (event.event === "init") {
    const init = event.init ?? {};
    return [{
      kind: "session",
      phase: "started",
      summary: `Antigravity session${init.model ? ` · ${init.model}` : ""}${init.permission_mode ? ` · ${init.permission_mode}` : ""}`,
      detail: { sessionId: event.conversation_id, model: init.model, tools: init.tools?.length, permissionMode: init.permission_mode },
    }];
  }
  if (event.event === "step_update" && event.step_update) {
    const step = event.step_update;
    const index = step.step_index ?? 0;
    if (step.step_type === "user_input") return [];
    if (step.step_type === "agent_response") {
      const text = (stepTexts.get(index) ?? "") + (step.text_delta ?? "");
      stepTexts.set(index, text);
      if (step.state === "ACTIVE" || !text.trim()) return [];
      return [{ kind: "message", phase: "completed", itemId: `step-${index}`, summary: preview(text, 300), detail: { text: boundedDetail(text, 0, 8000) } }];
    }
    if (step.step_type === "tool") {
      const name = step.tool_name ?? step.tool_info?.name ?? "tool";
      const parameters = step.tool_info?.parameters ?? {};
      const target = parameters.CommandLine ?? parameters.Path ?? Object.values(parameters)[0];
      const output = typeof step.tool_info?.output === "string" ? step.tool_info.output : "";
      const started = step.state === "ACTIVE";
      // A command that exits non-zero is still a DONE step; the exit code is only in its output.
      const failed = !started && (step.state !== "DONE" || (name === "run_command" && /^Command exited with code [1-9-]/.test(output)));
      const label = name === "run_command" ? `$ ${preview(target, 200)}` : `${name}${target !== undefined ? `: ${preview(target, 200)}` : ""}`;
      return [{
        kind: toolKind(name),
        phase: started ? "started" : failed ? "failed" : "completed",
        itemId: `step-${index}`,
        summary: started ? label : `${label} ${failed ? "failed" : "done"}`,
        detail: { tool: name, input: boundedDetail(parameters), ...(output ? { outputTail: tail(output, 2000) } : {}) },
      }];
    }
    return [{ kind: "other", summary: `step ${step.step_type ?? "unknown"}`, detail: boundedDetail(step) as Record<string, unknown> }];
  }
  if (event.event === "result" && event.result) {
    const result = event.result;
    const usage = parseAntigravityUsage(result.usage);
    return [{
      kind: "usage",
      phase: result.status === "SUCCESS" ? "completed" : "failed",
      summary: `Result ${result.status ?? "unknown"}${usage ? ` · ${describeTokenUsage(addTokenUsage(emptyTokenUsage(), usage))}` : ""}`,
      detail: { status: result.status, error: result.error, finishedReason: result.finished_reason, numTurns: result.num_turns, usage: result.usage },
    }];
  }
  return [{ kind: "other", summary: String(event.event), detail: boundedDetail(event) as Record<string, unknown> }];
}

export function buildAntigravityArgs(params: Pick<AntigravityCommandInvocation, "prompt" | "model" | "printTimeoutMs">): string[] {
  // [@agents-focus] agy reads a whitespace-free dash-led -p value (`--version`, `-c`, `--model=x`) as a flag, under any argv form; a leading space makes it a prompt again.
  const prompt = /^-\S*$/.test(params.prompt) ? ` ${params.prompt}` : params.prompt;
  return [
    "-p", prompt,
    "--output-format", "stream-json",
    "--dangerously-skip-permissions",
    "--model", params.model,
    "--print-timeout", `${Math.max(1, Math.ceil(params.printTimeoutMs / 1000))}s`,
  ];
}

async function defaultRunAntigravityCommand(params: AntigravityCommandInvocation): Promise<AntigravityCommandResult> {
  // [@agents-focus] The prompt goes on agy's command line. runJsonlProcess starts a .cmd/.bat through cmd.exe, which joins the args unquoted (shell characters in the prompt run on the host, newlines cut it off) and kills only cmd.exe on abort, so refuse those launchers.
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(params.agentPath)) {
    throw new Error(`${AGY_PATH_ENV} points at a .cmd/.bat launcher (${params.agentPath}); agy must be started directly, so point ${AGY_PATH_ENV} at agy.exe`);
  }
  const result = await runJsonlProcess({
    command: params.agentPath,
    args: buildAntigravityArgs(params),
    cwd: params.cwd,
    env: params.env,
    ignoreStdin: true,
    signal: params.signal,
    timeoutMs: params.killAfterMs,
    // A process agy left behind can hold the output pipes open after agy itself has exited.
    exitDrainMs: 2000,
    onStderr: params.onStderr,
    onJson: (value) => {
      if (typeof value.event === "string") params.onEvent(value as AntigravityStreamEvent);
    },
  });
  return { exitCode: result.exitCode, stderr: result.stderrTail, timedOut: result.timedOut };
}

export async function executeAntigravityAgentNodeSession(
  params: AntigravityAgentNodeSessionParams,
  deps: ExecuteAntigravityAgentNodeSessionDeps = {},
): Promise<AntigravityAgentNodeSessionResult> {
  validateParams(params);

  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => new Date());
  const randomId = deps.randomId ?? (() => randomUUID().slice(0, 8));
  const runAntigravityCommand = deps.runAntigravityCommand ?? defaultRunAntigravityCommand;
  const nodeId = deps.nodeId ?? "antigravity.agent";
  const configuredAgentPath = env[AGY_PATH_ENV]?.trim() || "agy";
  // spawn looks up a relative path from the agent's cwd, so resolve one from ours; a bare name still goes through PATH.
  const agentPath = configuredAgentPath.includes("/") || configuredAgentPath.includes(path.sep)
    ? path.resolve(configuredAgentPath)
    : configuredAgentPath;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killAfterMs = timeoutMs + (deps.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  const streamWriter = deps.stream === true ? (deps.streamWriter ?? ((chunk: string) => process.stdout.write(chunk))) : undefined;

  const cwd = await assertDirectoryExists(params.cwd, "cwd");
  const artifactsRoot = await resolveArtifactsRoot(env, deps.observationRoot);
  const artifactDir = path.join(artifactsRoot, "antigravity-agent");
  await mkdir(artifactDir, { recursive: true });

  const startedDate = now();
  const startedAt = startedDate.toISOString();
  const fileBase = `${isoTimestampForFilename(startedDate)}__${sanitizeFilePart(nodeId)}__${randomId()}`;
  const textArtifactPath = path.join(artifactDir, `${fileBase}.md`);
  const metadataArtifactPath = path.join(artifactDir, `${fileBase}.json`);
  const observation = await beginNodeObservation(
    { runId: deps.runId, nodeId },
    { env: deps.observationRoot ? { ...env, [ARTIFACTS_ROOT_ENV]: artifactsRoot } : env, now, randomId },
  );
  const input = {
    provider: params.provider.trim(),
    model: params.model.trim(),
    thinkingLevel: params.thinkingLevel,
    allowedTools: params.allowedTools.map((tool) => tool.trim()).filter(Boolean),
    cwd,
  };
  await observation.writeText("prompt.md", params.prompt);
  await observation.writeJson("input.json", { ...input, agentPath, outputFormat: "stream-json", timeoutMs });

  const recorder = createRunEventRecorder({
    harness: "antigravity",
    now,
    sinks: [(event) => observation.appendNdjson("run-events.ndjson", event), deps.onRunEvent],
  });
  const stepTexts = new Map<number, string>();
  const toolSteps = new Set<number>();
  const pendingEventWrites: Array<Promise<unknown>> = [];
  // Spent so far, for runs that end without a usable total (a timeout reports zeros).
  let stepUsage = emptyTokenUsage();
  let finalResult: AntigravityResult | undefined;
  let sessionId: string | undefined;
  let streamedText = "";
  let eventCount = 0;
  let stderr = "";
  // True when the kept stderr tail was cut mid-line, so its first line is not a start of line.
  let stderrCutMidLine = false;
  let authRequired = false;
  let mirroredEndsWithNewline = true;

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort();
  deps.signal?.addEventListener("abort", onCallerAbort, { once: true });
  if (deps.signal?.aborted) controller.abort();

  const tokenUsage = (): AgentTokenUsage | undefined => {
    const total = parseAntigravityUsage(finalResult?.usage);
    const reported = total ? addTokenUsage(emptyTokenUsage(), total) : undefined;
    if (reported?.totalTokens) return reported;
    return stepUsage.totalTokens ? stepUsage : reported;
  };
  const failure = (reason: AgentRunErrorReason, message: string, exitCode?: number | null) =>
    new AgentRunError({
      message,
      harness: "antigravity",
      reason,
      observationDir: observation.artifactDir,
      exitCode,
      stderrTail: tail(redactSignInLink(stderr), 16000),
      tokenUsage: tokenUsage(),
      rawText: (finalResult?.response || streamedText).trim() || undefined,
    });
  const signInPromptOnStderr = () => {
    const newline = stderrCutMidLine ? stderr.indexOf("\n") : -1;
    if (stderrCutMidLine && newline < 0) return false;
    return AUTH_REQUIRED_STDERR.test(stderr.slice(newline + 1));
  };
  const authFailure = (exitCode?: number | null) =>
    new AntigravityAuthRequiredError({
      observationDir: observation.artifactDir,
      exitCode,
      stderrTail: tail(redactSignInLink(stderr), 16000),
    });

  try {
    const command = await runAntigravityCommand({
      agentPath,
      cwd,
      model: input.model,
      prompt: params.prompt,
      env,
      printTimeoutMs: timeoutMs,
      killAfterMs,
      signal: controller.signal,
      onStderr: (chunk) => {
        const joined = stderr + chunk;
        stderr = joined.slice(-16000);
        if (joined.length > stderr.length) stderrCutMidLine = joined[joined.length - stderr.length - 1] !== "\n";
        if (!authRequired && !finalResult && signInPromptOnStderr()) {
          authRequired = true;
          controller.abort();
        }
      },
      onEvent: (event) => {
        eventCount += 1;
        sessionId = event.conversation_id || sessionId;
        const step = event.step_update;
        if (step?.step_type === "tool") toolSteps.add(step.step_index ?? 0);
        const usage = parseAntigravityUsage(step?.usage);
        if (usage) stepUsage = addTokenUsage(stepUsage, usage);
        if (event.event === "result" && event.result) {
          finalResult = event.result;
          sessionId = event.result.conversation_id || sessionId;
        }
        if (step?.step_type === "agent_response" && step.text_delta) {
          streamedText += step.text_delta;
          mirroredEndsWithNewline = step.text_delta.endsWith("\n");
          tryMirrorStreamChunk(streamWriter, step.text_delta);
        } else {
          mirroredEndsWithNewline = true;
          tryMirrorStreamChunk(streamWriter, `\n${JSON.stringify(boundedDetail(event))}\n`);
        }
        for (const draft of projectAntigravityEvent(event, stepTexts)) recorder.emit(draft);
        pendingEventWrites.push(observation.appendNdjson("events.ndjson", { at: now().toISOString(), ...event }).catch(() => undefined));
      },
    });
    // An injected runner may only hand stderr back at the end.
    stderr ||= command.stderr;
    await Promise.allSettled(pendingEventWrites);

    // A SUCCESS result already in hand wins over a caller abort that lands during the exit-to-close drain.
    if (deps.signal?.aborted && finalResult?.status !== "SUCCESS") throw failure("aborted", "Antigravity run was cancelled", command.exitCode);
    if (authRequired || (!finalResult && signInPromptOnStderr())) throw authFailure(command.exitCode);
    if (finalResult?.status !== "SUCCESS" && AUTH_FAILED_RESULT.test(finalResult?.error ?? "")) throw authFailure(command.exitCode);
    if (command.exitCode === EXIT_PRINT_TIMEOUT || finalResult?.finished_reason === "print_timeout" || (command.timedOut && !finalResult)) {
      throw failure("timeout", `Antigravity reached the ${Math.round(timeoutMs / 1000)}s limit`, command.exitCode);
    }
    if (!finalResult) {
      const detail = redactSignInLink(stderr).trim();
      throw failure(
        command.exitCode === 0 ? "empty-output" : "exit",
        `Antigravity ended without a result (exit code ${command.exitCode ?? "none"})${detail ? `: ${tail(detail, 2000)}` : ""}`,
        command.exitCode,
      );
    }
    if (finalResult.status !== "SUCCESS") {
      throw failure(
        "exit",
        `Antigravity returned ${finalResult.status ?? "no status"}: ${finalResult.error?.trim() || "no error text"}`,
        command.exitCode,
      );
    }

    const rawText = (finalResult.response || streamedText).trim();
    const finishedDate = now();
    const finishedAt = finishedDate.toISOString();
    const totals = tokenUsage();
    const numTurns = finalResult.num_turns;
    const qualityStatus: NodeQualityStatus = rawText.length > 0 ? "success" : "failed";
    const result: AntigravityAgentNodeSessionResult = {
      ...input,
      prompt: params.prompt,
      rawText,
      artifactPath: textArtifactPath,
      observationDir: observation.artifactDir,
      startedAt,
      finishedAt,
      durationMs: finishedDate.getTime() - startedDate.getTime(),
      agentPath,
      outputFormat: "stream-json",
      ...(totals ? { usage: toPiUsage(totals), tokenUsage: totals } : {}),
      ...(numTurns !== undefined ? { numTurns } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
    recorder.emit({
      kind: "result",
      phase: "completed",
      summary: `Finished${totals ? ` · ${describeTokenUsage(totals)}` : ""}`,
      detail: { stopReason: finalResult.status, tokenUsage: totals },
    });
    await recorder.flush();

    await writeFile(textArtifactPath, rawText.length > 0 ? `${rawText}\n` : "", "utf8");
    await writeFile(metadataArtifactPath, `${JSON.stringify({ ...result, metadataArtifactPath }, null, 2)}\n`, "utf8");
    await observation.writeText("raw-output.md", rawText);
    await observation.finalize({
      executionStatus: "completed",
      qualityStatus,
      provider: result.provider,
      model: result.model,
      thinkingLevel: result.thinkingLevel,
      legacyArtifactPath: textArtifactPath,
      metadataArtifactPath,
      rawTextLength: rawText.length,
      toolExecutionCount: toolSteps.size,
      eventCount,
      stopReason: finalResult.status,
      agentPath,
      outputFormat: "stream-json",
      ...(result.usage ? { usage: result.usage, tokenUsage: totals } : {}),
      ...(numTurns !== undefined ? { numTurns } : {}),
      ...(sessionId ? { sessionId } : {}),
      runEventCount: recorder.count,
    });
    return result;
  } catch (error) {
    await Promise.allSettled(pendingEventWrites);
    const errorMessage = error instanceof Error ? error.message : String(error);
    const thrown = error instanceof AgentRunError ? error : failure("spawn", errorMessage);
    const kind = thrown instanceof AntigravityAuthRequiredError ? { kind: thrown.kind } : {};
    recorder.emit({ kind: "result", phase: "failed", summary: errorMessage });
    await recorder.flush();
    const finishedAt = now().toISOString();
    const failureArtifactPath = path.join(artifactDir, `${fileBase}__failed.json`);
    try {
      await writeFile(
        failureArtifactPath,
        `${JSON.stringify({ ok: false, nodeId, startedAt, finishedAt, error: errorMessage, ...kind, agentPath, input: { ...input, prompt: params.prompt } }, null, 2)}\n`,
        "utf8",
      );
      await observation.writeJson("failure.json", {
        error: errorMessage,
        ...kind,
        reason: thrown.reason,
        failureClass: thrown.failureClass,
        ...(thrown.rawText !== undefined ? { rawText: thrown.rawText } : {}),
        ...(thrown.stderrTail ? { stderrTail: thrown.stderrTail } : {}),
        startedAt,
        finishedAt,
        agentPath,
        input,
      });
      await observation.finalize({
        executionStatus: "failed",
        qualityStatus: "failed",
        errorMessage,
        ...(thrown instanceof AntigravityAuthRequiredError ? { failureKind: thrown.kind } : {}),
        failureReason: thrown.reason,
        failureClass: thrown.failureClass,
        legacyFailureArtifactPath: failureArtifactPath,
        eventCount,
        toolExecutionCount: toolSteps.size,
        rawTextLength: streamedText.length,
        agentPath,
        outputFormat: "stream-json",
        ...(thrown.tokenUsage ? { tokenUsage: thrown.tokenUsage } : {}),
        runEventCount: recorder.count,
      });
    } catch {
      // Best-effort failure artifact only.
    }
    throw thrown;
  } finally {
    deps.signal?.removeEventListener("abort", onCallerAbort);
    if (!mirroredEndsWithNewline) tryMirrorStreamChunk(streamWriter, "\n");
  }
}
