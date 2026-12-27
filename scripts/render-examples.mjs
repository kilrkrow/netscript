/**
 * Render the examples that are tracked in the repo or built into the CLI.
 *
 *   npm run render:examples
 *
 * One line is printed per rendered file. The script stops with a non-zero
 * exit code on the first entry that fails (missing source, render error).
 *
 * Only tracked sources and the built-in three-rack example are listed here.
 * Other examples/*.net and examples/*.svg are gitignored local working
 * material (see examples/README.md) and must not be added to this list.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join("src", "cli.ts");

// `source` is either a path relative to the repo root or null for the
// built-in three-rack example. `out` is the SVG written by the CLI.
const ENTRIES = [
  { example: "three-rack", args: ["--theme", "blueprint"], out: "examples/three-rack-blueprint.svg" },
  { example: "three-rack", args: ["--theme", "clean"], out: "examples/three-rack-clean.svg" },
  { example: "three-rack", args: ["--theme", "blueprint", "--projection", "iso"], out: "examples/three-rack-iso.svg" },
  { source: "examples/k8s-cluster.net", args: ["--view", "traffic"], out: "examples/k8s-cluster.svg" },
  { source: "examples/prometheus-scrape.net", args: ["--view", "traffic", "--projection", "iso"], out: "examples/prometheus-scrape-iso.svg" },
];

function fail(msg) {
  console.error(`render:examples FAILED: ${msg}`);
  process.exit(1);
}

for (const entry of ENTRIES) {
  if (entry.source && !existsSync(path.join(ROOT, entry.source))) {
    fail(`missing source ${entry.source}`);
  }
  const input = entry.source ? [entry.source] : ["--example", entry.example];
  const res = spawnSync(
    process.execPath,
    [CLI, ...input, ...entry.args, "-o", entry.out],
    { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] },
  );
  if (res.error) fail(`${entry.out}: ${res.error.message}`);
  if (res.status !== 0) fail(`${entry.out}: cli exited with ${res.status}`);
  if (!existsSync(path.join(ROOT, entry.out))) fail(`${entry.out}: not written`);
  console.log(`rendered ${entry.out}`);
}
