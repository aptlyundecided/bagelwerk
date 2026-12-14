/**
 * A Node declares a verdict by returning an object payload with a string `verdict` field:
 * `{ status: "completed", payload: { verdict: "blockers", ... } }`.
 * Nodes whose payload has no string `verdict` have no verdict, and edges that name a verdict never match them.
 */
export const NODE_VERDICT_FIELD = "verdict";

export function readNodeVerdict(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const value = (payload as Record<string, unknown>)[NODE_VERDICT_FIELD];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** True when an edge's declared verdict (a name or a list of names) accepts the node's verdict. */
export function edgeVerdictMatches(declared: string | string[], actual: string | undefined): boolean {
  if (actual === undefined) return false;
  return (Array.isArray(declared) ? declared : [declared]).includes(actual);
}
