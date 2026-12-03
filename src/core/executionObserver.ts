import { Socket } from "node:net";
import { types } from "node:util";
import type { FlowRunnerEvent } from "./flow-runner/events";

const maxFrameBytes = 16 * 1024;
const defaultHeartbeatMs = 5_000;

function ownData(object: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !("value" in descriptor)) throw new TypeError("Expected own data property");
  return descriptor.value;
}

// JSON.stringify calls getters and toJSON *before* its replacer. Only hand it a
// detached snapshot of opt-in child data, never the original child object.
function snapshotChild(value: unknown): unknown {
  let nodesLeft = 256;
  let charsLeft = maxFrameBytes;
  function copy(v: unknown, depth: number): unknown {
    if (--nodesLeft < 0 || depth > 12) throw new RangeError("Child event too complex");
    if (typeof v === "string") {
      if ((charsLeft -= v.length) < 0) throw new RangeError("Child event too large");
      return v;
    }
    if (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) return v;
    if (typeof v !== "object" || types.isProxy(v)) throw new TypeError("Expected plain JSON data");

    const proto = Object.getPrototypeOf(v);
    const hook = Object.getOwnPropertyDescriptor(v, "toJSON");
    if (hook && (!("value" in hook) || typeof hook.value === "function")) throw new TypeError("Unsafe JSON hook");
    if (Array.isArray(v)) {
      if (proto !== Array.prototype || v.length > nodesLeft) throw new RangeError("Invalid child array");
      const result: unknown[] = [];
      Object.setPrototypeOf(result, null); // No inherited toJSON, even on arrays.
      for (let i = 0; i < v.length; i++) result[i] = copy(ownData(v, String(i)), depth + 1);
      return result;
    }
    if (proto !== null && proto !== Object.prototype) throw new TypeError("Expected plain record");
    const result: Record<string, unknown> = Object.create(null);
    for (const key in v) {
      if ((charsLeft -= key.length) < 0) throw new RangeError("Child event too large");
      result[key] = copy(ownData(v, key), depth + 1);
    }
    return result;
  }
  return copy(value, 0);
}

/** Lossy local telemetry, not a run record. Sequence gaps mean frames were dropped.
 * No replay or reconnect: a missing or disconnected observer never delays the flow.
 */
export function createExecutionObserver({ socketPath, executionId, heartbeatMs = defaultHeartbeatMs, childEventSources }: {
  socketPath?: string;
  executionId: string;
  heartbeatMs?: number;
  /** Exact child source names whose plain JSON events may leave the runner. Default: none. */
  childEventSources?: readonly string[];
}): { onEvent(event: FlowRunnerEvent): void; close(): void } {
  if (!socketPath || executionId.length > maxFrameBytes) return { onEvent() {}, close() {} };

  const sources = new Set(childEventSources);
  const socket = new Socket();
  let ready = false;
  let seq = 0;
  let timer: NodeJS.Timeout | undefined;

  function close(): void {
    ready = false;
    clearInterval(timer);
    socket.destroy(); // Do not flush or wait for a stalled peer.
  }

  function publish(event?: FlowRunnerEvent): void {
    ++seq;
    if (!ready || socket.destroyed || socket.writableNeedDrain) return;
    try {
      let wireEvent: unknown = event;
      if (event && types.isProxy(event)) return;
      if (event && ownData(event, "type") === "child-event") {
        if (!sources.size) return;
        const source = ownData(event, "source");
        if (typeof source !== "string" || source.length > maxFrameBytes || !sources.has(source)) return;
        wireEvent = snapshotChild(event);
      }
      // Reject large strings before JSON escaping copies them; also cap the final UTF-8 frame.
      let budget = maxFrameBytes;
      const line = JSON.stringify({ version: 1, executionId, seq, kind: event ? "event" : "heartbeat", event: wireEvent }, (key, value: unknown) => {
        budget -= 1 + key.length + (typeof value === "string" ? value.length : 0);
        if (budget < 0) throw new RangeError("Observer frame too large");
        return value;
      }) + "\n";
      if (Buffer.byteLength(line) <= maxFrameBytes) socket.write(line);
      // Once write crosses the socket high-water mark, writableNeedDrain gates all
      // subsequent frames before encoding. There is no application queue or drain listener.
    } catch {
      // Invalid telemetry or a failed write must not escape into flow execution.
    }
  }

  socket.on("error", close);
  socket.once("end", close);
  socket.once("close", close);
  try {
    socket.connect(socketPath, () => {
      if (socket.destroyed) return;
      ready = true;
      publish();
      const interval = Number.isInteger(heartbeatMs) && heartbeatMs > 0 && heartbeatMs <= 0x7fffffff
        ? heartbeatMs : defaultHeartbeatMs;
      timer = setInterval(publish, interval).unref();
    });
    socket.unref();
  } catch {
    close();
  }
  return { onEvent: publish, close };
}
