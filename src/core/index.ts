/**
 * bagelwerk Flow / Node core workspace.
 */
export * from "./nodes";
export * from "./flows";
// Curated agent-execution surface for external Work Orchestrator consumers (not a blanket `export *`,
// which would widen the public API and risk silently shadowing colliding names). Add more by name
// as real consumers need them.
export {
  executePiAgentNodeSession,
  executeClaudeCodeAgentNodeSession,
  executeCodexAgentNodeSession,
  executeOllamaChatNodeSession,
  openAntigravitySession,
  AntigravitySessionError,
  AgentRunError,
  classifyAgentFailure,
  failureClassForReason,
  readStructuredReply,
  runJsonlProcess,
} from "./agent-execution";
export type {
  AgentFailureClass,
  AgentRunErrorReason,
  StructuredReplyRead,
  OllamaChatNodeSessionParams,
  OllamaChatNodeSessionResult,
  OpenAntigravitySessionOptions,
  AntigravitySession,
  AntigravitySessionCapabilities,
  AntigravitySessionConfigOption,
  AntigravitySessionErrorKind,
  AntigravitySessionUpdate,
  AntigravityMcpServer,
  AntigravitySystemPrompt,
  AntigravityPromptOptions,
  AntigravityPromptResult,
} from "./agent-execution";
export * from "./flow-workbench";
export * from "./flow-runner";
export { createExecutionObserver } from "./executionObserver";
export * from "./flow-supervisor";
export * from "./graph-visualization";
export * from "./notifications";
export * from "./built-ins";
// Record Store, namespaced so its names cannot shadow Flow/Node exports: `import { records } from "bagelwerk"`.
export * as records from "./records";
