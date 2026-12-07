/**
 * Checks the package exactly as npm would publish it: packs the tarball, refuses files that
 * must not ship, installs it into an empty consumer and runs consumer.mjs there. No model calls.
 * Pass --keep to leave the consumer folder in place for inspection.
 *
 * Pass --published <version> to check a release already on npm instead: it installs
 * bagelwerk@<version> from the registry into an empty consumer and runs consumer.mjs there.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const keep = process.argv.includes("--keep");
const publishedFlag = process.argv.indexOf("--published");
const published = publishedFlag === -1 ? undefined : process.argv[publishedFlag + 1];
if (publishedFlag !== -1 && !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(published ?? "")) {
  console.error("Usage: npm run package:check -- --published <version>, for example --published 0.4.7");
  process.exit(1);
}
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const work = mkdtempSync(join(os.tmpdir(), "bagelwerk-package-check-"));

function installAndRunConsumer(installArgs, args = []) {
  const consumer = join(work, "consumer");
  mkdirSync(consumer);
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "bagelwerk-package-consumer", private: true, type: "module" }));
  copyFileSync(join(__dirname, "consumer.mjs"), join(consumer, "consumer.mjs"));
  execFileSync(npm, ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...installArgs], { cwd: consumer, stdio: "inherit" });
  execFileSync(process.execPath, ["consumer.mjs", ...args], { cwd: consumer, stdio: "inherit" });
}

try {
  if (published) {
    // --prefer-online: just after a publish, the local npm cache can still hold the old version list.
    installAndRunConsumer(["--prefer-online", `bagelwerk@${published}`]);
    console.log(`published package check passed: bagelwerk@${published} from the registry`);
  } else {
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

    installAndRunConsumer([join(work, pack.filename)], ["--check-antigravity"]);
    console.log("package check passed");
  }
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
