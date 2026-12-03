/**
 * Checks the package exactly as npm would publish it: packs the tarball, refuses files that
 * must not ship, installs it into an empty consumer and runs consumer.mjs there. No model calls.
 * Pass --keep to leave the consumer folder in place for inspection.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const keep = process.argv.includes("--keep");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const work = mkdtempSync(join(os.tmpdir(), "bagelwerk-package-check-"));

try {
  const [pack] = JSON.parse(execFileSync(npm, ["pack", "--json", "--pack-destination", work], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  const files = pack.files.map((file) => file.path);
  const allowed = /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts)|dist\/core\/agent-execution\/skills\/.+\.md|dist\/tools\/flow-runner\/ink\/FlowRunnerInkView\.mjs)$/;
  const unexpected = files.filter((file) => !allowed.test(file) || /\.test\./.test(file));
  if (unexpected.length) throw new Error(`Tarball contains files that should not ship:\n${unexpected.join("\n")}`);
  // Loaded at runtime from beside compiled code; tsc does not emit them (scripts/copy-runtime-assets.mjs).
  const required = ["dist/core/agent-execution/skills/structured-output-repair/SKILL.md", "dist/tools/flow-runner/ink/FlowRunnerInkView.mjs"];
  const missing = required.filter((file) => !files.includes(file));
  if (missing.length) throw new Error(`Tarball is missing runtime files:\n${missing.join("\n")}`);
  console.log(`${pack.filename}: ${files.length} files, ${(pack.size / 1024).toFixed(0)} kB packed`);

  const consumer = join(work, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "bagelwerk-package-consumer", private: true, type: "module" }));
  copyFileSync(join(__dirname, "consumer.mjs"), join(consumer, "consumer.mjs"));
  execFileSync(npm, ["install", "--no-audit", "--no-fund", "--ignore-scripts", join(work, pack.filename)], { cwd: consumer, stdio: "inherit" });
  execFileSync(process.execPath, ["consumer.mjs"], { cwd: consumer, stdio: "inherit" });
  console.log("package check passed");
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
