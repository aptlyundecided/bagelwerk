/**
 * Copies files that compiled code loads at runtime but tsc does not emit into dist/.
 * Add an entry here when code reads a file beside itself through __dirname.
 */
import { cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const runtimeAssets = [
  "core/agent-execution/skills",
  "tools/flow-runner/ink/FlowRunnerInkView.mjs",
];

for (const asset of runtimeAssets) {
  cpSync(join(repoRoot, "src", asset), join(repoRoot, "dist", asset), { recursive: true });
}
