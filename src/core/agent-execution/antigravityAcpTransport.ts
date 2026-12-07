import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export type AntigravitySessionErrorKind =
  | "antigravity_auth_required" | "invalid_options" | "spawn" | "protocol" | "rpc"
  | "unsupported" | "session_not_found" | "busy" | "closed" | "disconnected" | "cancelled"
  | "timeout" | "limited" | "refusal" | "empty_result" | "permission";

/** SDK errors never carry agy's raw stdout, stderr, RPC message/data, or AbortSignal reason. */
export class AntigravitySessionError extends Error {
  readonly signInCommand?: string;
  readonly rpcCode?: number;
  readonly stopReason?: "cancelled" | "max_tokens" | "max_turn_requests" | "refusal" | "end_turn";

  constructor(
    readonly kind: AntigravitySessionErrorKind,
    message: string,
    details: Pick<AntigravitySessionError, "rpcCode" | "stopReason"> = {},
  ) {
    super(message);
    this.name = "AntigravitySessionError";
    this.rpcCode = details.rpcCode;
    this.stopReason = details.stopReason;
    if (kind === "antigravity_auth_required") this.signInCommand = "agy acp --login";
  }
}

type Obj = Record<string, unknown>;
type RpcId = string | number;
type ReplyHandlers = {
  onSettled?: () => void;
  onResult?: (result: Obj) => void;
};
type Pending = ReplyHandlers & { resolve: (result: Obj) => void; reject: (error: AntigravitySessionError) => void; method: string };
const MAX_FRAME_CHARS = 8 * 1024 * 1024;

export const asObject = (value: unknown): Obj | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Obj : undefined;

function rpcError(value: unknown, method: string): AntigravitySessionError {
  const code = asObject(value)?.code;
  if (typeof code !== "number" || !Number.isSafeInteger(code)) return protocolError();
  if (code === -32000) {
    return new AntigravitySessionError("antigravity_auth_required", "Antigravity needs you to sign in. Run `agy acp --login` in a terminal, then retry.", { rpcCode: code });
  }
  if (code === -32002) return new AntigravitySessionError("session_not_found", "Antigravity could not find the requested session resource.", { rpcCode: code });
  if (code === -32800) return new AntigravitySessionError("cancelled", "Antigravity cancelled the request.", { rpcCode: code });
  return new AntigravitySessionError("rpc", `Antigravity rejected ${method} (ACP error ${code}).`, { rpcCode: code });
}

const protocolError = () => new AntigravitySessionError("protocol", "Antigravity returned an invalid ACP message.");
export const closedError = () => new AntigravitySessionError("closed", "The Antigravity session is closed.");
const disconnected = () => new AntigravitySessionError("disconnected", "Antigravity disconnected before the ACP request completed.");

export async function settlesWithin(task: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      task.then(() => true, () => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** One ACP-v1 newline-delimited JSON-RPC connection, exclusively owning the child and its pipes. */
export class AntigravityAcpTransport {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly exited: Promise<void>;
  private readonly posix = process.platform !== "win32";
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private partialLine = "";
  private processExited = false;
  private exitDrainTimer?: NodeJS.Timeout;
  private shutdownTask?: Promise<void>;
  private stopped?: AntigravitySessionError;

  get failure(): AntigravitySessionError | undefined { return this.stopped; }

  constructor(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    private readonly graceMs: number,
    private readonly onMethod: (method: string, params: Obj | undefined, id: RpcId | undefined) => void,
    private readonly onStop: () => void,
  ) {
    try {
      this.child = spawn(command, args, { cwd, env, shell: false, detached: this.posix, stdio: "pipe" });
    } catch {
      throw new AntigravitySessionError("spawn", "Could not start Antigravity. Check the agy executable and working directory.");
    }
    this.exited = new Promise((resolve) => {
      const exited = () => { this.processExited = true; resolve(); };
      this.child.once("exit", () => {
        exited();
        // Give buffered replies a chance to arrive, but a descendant may still hold a pipe open.
        if (!this.stopped) this.exitDrainTimer = setTimeout(() => { void this.shutdown(disconnected()); }, this.graceMs);
      });
      this.child.on("error", () => {
        if (this.child.pid === undefined) exited();
        void this.shutdown(new AntigravitySessionError("spawn", "Could not start or communicate with Antigravity. Check the agy executable and working directory."));
      });
    });
    this.child.stdin.on("error", () => { void this.shutdown(disconnected()); });
    this.child.stdout.on("error", () => { void this.shutdown(disconnected()); });
    this.child.stdout.on("end", () => {
      void this.shutdown(this.partialLine.trim() ? protocolError() : disconnected());
    });
    // Never mirror agy's diagnostics: they may contain login material or MCP secrets.
    this.child.stderr.on("error", () => { /* diagnostics are not part of ACP */ });
    this.child.stderr.resume();
    this.child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.consume(chunk));
  }

  request(method: string, params: Obj, handlers?: ReplyHandlers): Promise<Obj> {
    if (this.stopped) return Promise.reject(this.stopped);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method, ...handlers });
      this.send({ id, method, params });
    });
  }

  send(message: Obj): void {
    if (this.stopped) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    } catch {
      void this.shutdown(protocolError());
    }
  }

  shutdown(error: AntigravitySessionError, force = false): Promise<void> {
    if (this.shutdownTask) return this.shutdownTask;
    this.stopped = error;
    for (const pending of this.pending.values()) {
      pending.onSettled?.();
      pending.reject(error);
    }
    this.pending.clear();
    this.onStop();
    clearTimeout(this.exitDrainTimer);
    this.shutdownTask = this.endProcess(force);
    return this.shutdownTask;
  }

  private async endProcess(force: boolean): Promise<void> {
    this.child.stdin.end();
    if (!force && !this.processExited) await settlesWithin(this.exited, this.graceMs);
    if (this.child.pid !== undefined) {
      try {
        // A detached POSIX group belongs to this connection and can outlive its leader.
        if (this.posix) process.kill(-this.child.pid, "SIGKILL");
        else if (!this.processExited) this.child.kill("SIGKILL");
      } catch { /* already gone */ }
    }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    if (!this.processExited) await settlesWithin(this.exited, this.graceMs);
  }

  private consume(chunk: string): void {
    let start = 0;
    while (!this.stopped && start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const limit = end === -1 ? chunk.length : end;
      if (this.partialLine.length + limit - start > MAX_FRAME_CHARS) {
        void this.shutdown(protocolError());
        return;
      }
      this.partialLine += chunk.slice(start, limit);
      if (end === -1) return;
      const line = this.partialLine.trim();
      this.partialLine = "";
      if (line) this.receive(line);
      start = end + 1;
    }
  }

  private receive(line: string): void {
    let msg: Obj | undefined;
    try { msg = asObject(JSON.parse(line)); } catch { /* handled below, without echoing input */ }
    if (msg?.jsonrpc !== "2.0") {
      void this.shutdown(protocolError());
      return;
    }
    const id = typeof msg.id === "number" || typeof msg.id === "string" ? msg.id : undefined;
    if (typeof msg.method === "string") {
      this.onMethod(msg.method, asObject(msg.params), id);
      return;
    }
    const pending = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!pending || typeof id !== "number") return;
    this.pending.delete(id);
    // End turn collection and apply valid reply state before any later frame in this read.
    pending.onSettled?.();
    if ("error" in msg && !("result" in msg)) {
      pending.reject(rpcError(msg.error, pending.method));
      return;
    }
    const result = asObject(msg.result);
    if (!result || "error" in msg) {
      pending.reject(protocolError());
      return;
    }
    try {
      pending.onResult?.(result);
      pending.resolve(result);
    } catch (error) {
      pending.reject(error instanceof AntigravitySessionError ? error : protocolError());
    }
  }
}
