import path from "node:path";

import {
  boundedDetail,
  describeTokenUsage,
  preview,
  type AgentRunEvent,
  type AgentRunEventDraft,
  type AgentRunEventKind,
  type AgentTokenUsage,
} from "./agentRunEvents";
import { AntigravityAcpTransport, AntigravitySessionError, asObject, closedError, settlesWithin } from "./antigravityAcpTransport";

export { AntigravitySessionError } from "./antigravityAcpTransport";
export type { AntigravitySessionErrorKind } from "./antigravityAcpTransport";

type NameValue = { name: string; value: string };
export type AntigravityMcpServer =
  | { type?: "stdio"; name: string; command: string; args: string[]; env: NameValue[] }
  | { type: "http" | "sse"; name: string; url: string; headers: NameValue[] };

/** Trusted host instructions, only sent when the CLI advertises the chosen mode. */
export type AntigravitySystemPrompt = {
  mode: "append" | "override";
  content: Array<{ type: "text"; text: string }>;
};

export type AntigravitySessionUpdate = AgentRunEvent & {
  /** Exact ACP text delta. `detail` carries the smaller timeline preview. */
  textDelta?: string;
};
type UpdateSink = (update: AntigravitySessionUpdate) => unknown;

export type OpenAntigravitySessionOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Explicit executable; otherwise env.AGY_PATH, then agy on PATH. No shell. */
  agyPath?: string;
  /** ACP model and thought_level value IDs, not print-mode model/tier aliases. */
  model?: string;
  thinkingLevel?: string;
  sessionId?: string;
  mcpServers?: readonly AntigravityMcpServer[];
  systemPrompt?: AntigravitySystemPrompt;
  /** Opt into agy's --process-per-session explicitly; no transport is inferred. */
  processPerSession?: boolean;
  /** Aborting this signal closes the whole handle, including during startup. */
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  turnTimeoutMs?: number;
  killGraceMs?: number;
  onUpdate?: UpdateSink;
};

export type AntigravitySessionCapabilities = {
  loadSession: boolean;
  resumeSession: boolean;
  closeSession: boolean;
  mcpHttp: boolean;
  mcpSse: boolean;
  appendSystemPrompt: boolean;
  overrideSystemPrompt: boolean;
};

export type AntigravitySessionConfigOption = {
  id: string;
  name: string;
  category?: string;
  currentValue: string;
  options: ReadonlyArray<Readonly<{ value: string; name: string }>>;
};

export type AntigravityPromptOptions = { signal?: AbortSignal; onUpdate?: UpdateSink };
export type AntigravityPromptResult = { text: string; stopReason: "end_turn"; usage?: AgentTokenUsage };
export type AntigravitySession = {
  readonly sessionId: string;
  readonly capabilities: Readonly<AntigravitySessionCapabilities>;
  readonly configOptions: ReadonlyArray<Readonly<AntigravitySessionConfigOption>>;
  prompt(text: string, options?: AntigravityPromptOptions): Promise<AntigravityPromptResult>;
  close(): Promise<void>;
};

type Obj = Record<string, unknown>;
type Turn = {
  accepting: boolean;
  chunks: string[];
  toolKinds: Map<string, AgentRunEventKind>;
  onUpdate?: UpdateSink;
  done: Promise<void>;
  cancelReason?: AntigravitySessionError;
  cancelTimer?: NodeJS.Timeout;
};

const DEFAULT_STARTUP_MS = 30_000;
const DEFAULT_TURN_MS = 30 * 60_000;
const DEFAULT_GRACE_MS = 2_000;
const cancelled = () => new AntigravitySessionError("cancelled", "The Antigravity turn was cancelled.", { stopReason: "cancelled" });
const unsupported = (message: string) => new AntigravitySessionError("unsupported", message);
const invalidOptions = (message: string) => new AntigravitySessionError("invalid_options", message);

function timeoutValue(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) throw invalidOptions(`${name} must be a positive timer value in milliseconds.`);
  return value;
}

function advertisesAntigravityAppend(caps: Obj | undefined): boolean {
  const vendor = asObject(asObject(caps?._meta)?.antigravity);
  return asObject(vendor?.systemPrompt)?.append === true;
}

function capabilityState(value: unknown): AntigravitySessionCapabilities {
  const caps = asObject(value);
  const session = asObject(caps?.sessionCapabilities);
  const mcp = asObject(caps?.mcpCapabilities);
  const system = asObject(session?.systemPrompt);
  return {
    loadSession: caps?.loadSession === true,
    resumeSession: !!asObject(session?.resume),
    closeSession: !!asObject(session?.close),
    mcpHttp: mcp?.http === true,
    mcpSse: mcp?.sse === true,
    appendSystemPrompt: !!system || advertisesAntigravityAppend(caps),
    overrideSystemPrompt: !!asObject(asObject(system?.mode)?.override),
  };
}

function readConfig(value: unknown): AntigravitySessionConfigOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const readChoices = (entries: unknown[]): Array<{ value: string; name: string }> => entries.flatMap((entry: unknown) => {
    const choice = asObject(entry);
    return typeof choice?.value === "string" && typeof choice.name === "string" ? [{ value: choice.value, name: choice.name }] : [];
  });
  return value.flatMap((entry: unknown) => {
    const option = asObject(entry);
    if (option?.type !== "select" || typeof option.id !== "string" || typeof option.name !== "string" ||
      typeof option.currentValue !== "string" || !Array.isArray(option.options)) return [];
    return [{
      id: option.id,
      name: option.name,
      ...(typeof option.category === "string" ? { category: option.category } : {}),
      currentValue: option.currentValue,
      options: option.options.flatMap((child: unknown) => {
        const grouped = asObject(child)?.options;
        return readChoices(Array.isArray(grouped) ? grouped : [child]);
      }),
    }];
  });
}

const tokenCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function readUsage(value: unknown): AgentTokenUsage | undefined {
  const usage = asObject(value);
  const inputTokens = tokenCount(usage?.inputTokens);
  const outputTokens = tokenCount(usage?.outputTokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const cacheWriteTokens = tokenCount(usage?.cachedWriteTokens) ?? 0;
  return {
    inputTokens,
    outputTokens,
    cachedInputTokens: tokenCount(usage?.cachedReadTokens) ?? 0,
    cacheWriteTokens,
    reasoningOutputTokens: tokenCount(usage?.thoughtTokens) ?? 0,
    totalTokens: tokenCount(usage?.totalTokens) ?? inputTokens + outputTokens + cacheWriteTokens,
  };
}

function toolKind(kind: unknown): AgentRunEventKind {
  if (kind === "execute") return "command";
  if (kind === "edit" || kind === "delete" || kind === "move") return "file_change";
  if (kind === "fetch") return "web_search";
  return "tool";
}

function deliver(sink: UpdateSink | undefined, event: AntigravitySessionUpdate): void {
  try { void Promise.resolve(sink?.(event)).catch(() => undefined); } catch { /* observation only */ }
}

/** Opens one official agy ACP child. The caller owns the handle and must close it. */
export async function openAntigravitySession(options: OpenAntigravitySessionOptions): Promise<AntigravitySession> {
  const startupTimeout = timeoutValue(options.startupTimeoutMs, DEFAULT_STARTUP_MS, "startupTimeoutMs");
  const turnTimeout = timeoutValue(options.turnTimeoutMs, DEFAULT_TURN_MS, "turnTimeoutMs");
  const graceMs = timeoutValue(options.killGraceMs, DEFAULT_GRACE_MS, "killGraceMs");
  if (options.signal?.aborted) throw cancelled();
  if (!options.cwd.trim()) throw invalidOptions("An Antigravity working directory is required.");
  if (options.sessionId !== undefined && !options.sessionId.trim()) throw invalidOptions("An Antigravity session ID cannot be blank.");
  if (options.systemPrompt && !options.systemPrompt.content.length) throw invalidOptions("An Antigravity system prompt needs at least one text block.");
  const cwd = path.resolve(options.cwd);
  const env = options.env ?? process.env;
  const executable = options.agyPath?.trim() || env.AGY_PATH?.trim() || "agy";
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(executable)) throw invalidOptions("AGY_PATH must point to agy.exe, not a shell launcher.");
  const command = /[/\\]/.test(executable) ? path.resolve(executable) : executable;
  const args = ["acp", "--dangerously-skip-permissions", ...(options.processPerSession ? ["--process-per-session"] : [])];
  let sessionId = options.sessionId ?? "";
  let capabilities: AntigravitySessionCapabilities;
  let configOptions: AntigravitySessionConfigOption[] = [];
  let turn: Turn | undefined;
  let closing: Promise<void> | undefined;
  let ready = false;
  let seq = 0;

  function emit(active: Turn, draft: AgentRunEventDraft, textDelta?: string): void {
    const event: AntigravitySessionUpdate = {
      seq: ++seq, at: new Date().toISOString(), harness: "antigravity", ...draft,
      ...(textDelta !== undefined ? { textDelta } : {}),
    };
    deliver(options.onUpdate, event);
    if (active.onUpdate !== options.onUpdate) deliver(active.onUpdate, event);
  }

  function updateTurn(active: Turn, update: Obj): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const content = asObject(update.content);
        if (content?.type !== "text" || typeof content.text !== "string") return;
        const kind = update.sessionUpdate === "agent_message_chunk" ? "message" : "reasoning";
        if (kind === "message") active.chunks.push(content.text);
        emit(active, { kind, phase: "updated", summary: preview(content.text, 300), detail: { text: boundedDetail(content.text, 0, 8000) } }, content.text);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        if (typeof update.toolCallId !== "string") return;
        const kind = update.kind === undefined ? active.toolKinds.get(update.toolCallId) ?? "tool" : toolKind(update.kind);
        active.toolKinds.set(update.toolCallId, kind);
        const status = update.status;
        const phase = status === "completed" ? "completed" : status === "failed" || status === "cancelled" ? "failed"
          : update.sessionUpdate === "tool_call" ? "started" : "updated";
        emit(active, { kind, phase, itemId: update.toolCallId, summary: typeof update.title === "string" ? preview(update.title) : `Antigravity ${kind} ${phase}` });
        return;
      }
      case "usage_update": {
        const used = tokenCount(update.used);
        const size = tokenCount(update.size);
        if (used === undefined || size === undefined) return;
        const cost = asObject(update.cost);
        const amount = cost?.amount;
        const currency = cost?.currency;
        emit(active, {
          kind: "usage", phase: "updated", summary: `${used} / ${size} context tokens`,
          detail: { used, size, ...(typeof amount === "number" && Number.isFinite(amount) && typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? { cost: { amount, currency } } : {}) },
        });
        return;
      }
      default: // Replay, user chunks, and optional ACP UI features are not part of a live reply.
    }
  }

  function cancelTurn(active: Turn, reason: AntigravitySessionError): void {
    if (!active.accepting || active.cancelReason) return;
    active.cancelReason = reason;
    transport.send({ method: "session/cancel", params: { sessionId } });
    active.cancelTimer = setTimeout(() => { void transport.shutdown(reason, true); }, graceMs);
  }

  const onAbort = () => {
    if (ready) void closeWith(cancelled());
    else void transport.shutdown(cancelled());
  };
  const transport = new AntigravityAcpTransport(command, args, cwd, env, graceMs, (method, params, id) => {
    if (id === undefined) {
      const update = asObject(params?.update);
      if (method !== "session/update" || !sessionId || params?.sessionId !== sessionId || !update) return;
      if (update.sessionUpdate === "config_option_update") configOptions = readConfig(update.configOptions) ?? configOptions;
      else if (turn?.accepting && !turn.cancelReason) updateTurn(turn, update);
      return;
    }
    if (method === "session/request_permission") {
      // Matches the full-access harness policy, without granting a persistent ACP permission.
      const active = turn;
      const sameTurn = active?.accepting && !active.cancelReason && params?.sessionId === sessionId;
      const choices = Array.isArray(params?.options) ? params.options : [];
      const allow = sameTurn ? choices.map(asObject).find((choice) => choice?.kind === "allow_once" && typeof choice.optionId === "string") : undefined;
      transport.send({ id, result: { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } } });
      if (active && sameTurn && !allow) cancelTurn(active, new AntigravitySessionError("permission", "Antigravity requested permission without an allow-once option."));
    } else {
      transport.send({ id, error: { code: -32601, message: "Method not found" } });
    }
  }, () => options.signal?.removeEventListener("abort", onAbort));
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  function closeWith(reason: AntigravitySessionError): Promise<void> {
    closing ??= (async () => {
      if (turn?.accepting) {
        const active = turn;
        cancelTurn(active, reason);
        await active.done;
      }
      if (!transport.failure && capabilities.closeSession) {
        await settlesWithin(transport.request("session/close", { sessionId }), graceMs);
      }
      await transport.shutdown(closedError());
    })();
    return closing;
  }

  async function prompt(text: string, promptOptions: AntigravityPromptOptions = {}): Promise<AntigravityPromptResult> {
    if (closing) throw closedError();
    if (transport.failure) throw transport.failure;
    if (turn) throw new AntigravitySessionError("busy", "An Antigravity turn is already running on this session.");
    if (promptOptions.signal?.aborted) throw cancelled();
    if (!text.trim()) throw invalidOptions("An Antigravity prompt cannot be blank.");
    let settle!: () => void;
    const done = new Promise<void>((resolve) => { settle = resolve; });
    const active: Turn = { accepting: true, chunks: [], toolKinds: new Map(), onUpdate: promptOptions.onUpdate, done };
    turn = active;
    const response = transport.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] }, {
      onSettled: () => { active.accepting = false; },
    });
    const onPromptAbort = () => cancelTurn(active, cancelled());
    promptOptions.signal?.addEventListener("abort", onPromptAbort, { once: true });
    const timer = setTimeout(() => cancelTurn(active, new AntigravitySessionError("timeout", "The Antigravity turn timed out.")), turnTimeout);
    if (promptOptions.signal?.aborted) onPromptAbort();
    try {
      const result = await response;
      if (active.cancelReason) {
        // No cancellation acknowledgement means we cannot guarantee the next turn is isolated.
        if (result.stopReason !== "cancelled") await transport.shutdown(active.cancelReason, true);
        throw active.cancelReason;
      }
      const stop = result.stopReason;
      if (stop === "cancelled") throw cancelled();
      if (stop === "max_tokens" || stop === "max_turn_requests") throw new AntigravitySessionError("limited", "Antigravity reached a turn limit.", { stopReason: stop });
      if (stop === "refusal") throw new AntigravitySessionError("refusal", "Antigravity refused to complete the turn.", { stopReason: stop });
      if (stop !== "end_turn") {
        const error = new AntigravitySessionError("protocol", "Antigravity did not return a recognized ACP stop reason.");
        await transport.shutdown(error);
        throw error;
      }
      const usage = readUsage(result.usage);
      if (usage) emit(active, { kind: "usage", phase: "completed", summary: describeTokenUsage(usage), detail: { usage } });
      const answer = active.chunks.join("");
      if (!answer.trim()) throw new AntigravitySessionError("empty_result", "Antigravity ended the turn without an agent text reply.", { stopReason: stop });
      return { text: answer, stopReason: stop, ...(usage ? { usage } : {}) };
    } catch (error) {
      if (active.cancelReason && active.cancelReason !== error) {
        await transport.shutdown(active.cancelReason, true);
        throw active.cancelReason;
      }
      if (transport.failure) await transport.shutdown(transport.failure);
      else if (error instanceof AntigravitySessionError && (
        error.kind === "antigravity_auth_required" || error.kind === "protocol" || error.kind === "session_not_found"
      )) await transport.shutdown(error);
      throw error;
    } finally {
      clearTimeout(timer);
      clearTimeout(active.cancelTimer);
      promptOptions.signal?.removeEventListener("abort", onPromptAbort);
      turn = undefined;
      settle();
    }
  }

  const timer = setTimeout(() => {
    void transport.shutdown(new AntigravitySessionError("timeout", "Antigravity did not finish ACP startup in time."), true);
  }, startupTimeout);
  try {
    const init = await transport.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    if (init.protocolVersion !== 1) throw unsupported("Antigravity did not negotiate ACP protocol version 1.");
    capabilities = capabilityState(init.agentCapabilities);
    const mcpServers = options.mcpServers ?? [];
    if (mcpServers.some((server) => server.type === "http" && !capabilities.mcpHttp)) throw unsupported("Antigravity does not advertise HTTP MCP support. Use a host-provided stdio bridge.");
    if (mcpServers.some((server) => server.type === "sse" && !capabilities.mcpSse)) throw unsupported("Antigravity does not advertise SSE MCP support. Use a host-provided stdio bridge.");
    const systemPrompt = options.systemPrompt;
    if (systemPrompt && !(systemPrompt.mode === "append" ? capabilities.appendSystemPrompt : capabilities.overrideSystemPrompt)) {
      throw unsupported("Antigravity does not advertise the requested ACP system prompt mode.");
    }
    const method = sessionId ? capabilities.resumeSession ? "session/resume" : capabilities.loadSession ? "session/load" : undefined : "session/new";
    if (!method) throw unsupported("Antigravity does not advertise ACP session resume or load.");
    const standardSystemPrompt = asObject(asObject(asObject(init.agentCapabilities)?.sessionCapabilities)?.systemPrompt);
    // agy 1.5.25 negotiates its vendor append extension rather than the standard ACP field.
    const promptParams = !systemPrompt ? {} : standardSystemPrompt ? { systemPrompt } : {
      _meta: { antigravity: { systemPrompt: { append: systemPrompt.content.map((block) => block.text).join("\n\n") } } },
    };
    await transport.request(method, { cwd, mcpServers, ...(sessionId ? { sessionId } : {}), ...promptParams }, {
      onResult(opened) {
        if (!sessionId && typeof opened.sessionId === "string" && opened.sessionId.trim()) sessionId = opened.sessionId;
        if (!sessionId || (opened.sessionId !== undefined && opened.sessionId !== sessionId)) {
          throw new AntigravitySessionError("protocol", "Antigravity did not return the expected ACP session ID.");
        }
        configOptions = readConfig(opened.configOptions) ?? configOptions;
      },
    });
    for (const [id, value] of [["model", options.model], ["thought_level", options.thinkingLevel]] as const) {
      if (value === undefined) continue;
      const option = configOptions.find((item) => item.id === id) ?? configOptions.find((item) => item.category === id);
      if (!option || !option.options.some((choice) => choice.value === value)) throw unsupported(`Antigravity does not advertise the requested ${id === "model" ? "model" : "thinking level"}.`);
      if (option.currentValue === value) continue;
      await transport.request("session/set_config_option", { sessionId, configId: option.id, value }, {
        onResult(result) {
          const next = readConfig(result.configOptions);
          if (!next?.some((item) => item.id === option.id && item.currentValue === value)) {
            throw new AntigravitySessionError("protocol", "Antigravity did not confirm the requested ACP configuration change.");
          }
          configOptions = next;
        },
      });
    }
    if (transport.failure) throw transport.failure;
    ready = true;
    return {
      sessionId,
      capabilities: Object.freeze(capabilities),
      get configOptions() { return configOptions.map((option) => ({ ...option, options: option.options.map((choice) => ({ ...choice })) })); },
      prompt,
      close: () => closeWith(cancelled()),
    };
  } catch (error) {
    const safe = error instanceof AntigravitySessionError ? error : new AntigravitySessionError("protocol", "Could not establish an Antigravity ACP session.");
    await transport.shutdown(safe);
    throw safe;
  } finally {
    clearTimeout(timer);
  }
}
