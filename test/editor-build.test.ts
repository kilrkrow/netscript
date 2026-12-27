import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUTPUTS = ["editor/netscript.js", "editor/netscript-editor.html"];
const lf = (s: string) => s.replace(/\r\n/g, "\n");

/** Run the editor build on a copy of its inputs that uses the given line ending. */
function build(eol: string): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), "netscript-build-"));
  try {
    mkdirSync(path.join(dir, "src"));
    mkdirSync(path.join(dir, "editor"));
    const sources = readdirSync(path.join(ROOT, "src")).filter((f) => f.endsWith(".ts")).map((f) => `src/${f}`);
    for (const f of [...sources, "editor/index.html"])
      writeFileSync(path.join(dir, f), lf(readFileSync(path.join(ROOT, f), "utf8")).replace(/\n/g, eol));
    execFileSync(process.execPath, [path.join(ROOT, "scripts/build-editor.mjs")], { cwd: dir, stdio: "pipe" });
    return OUTPUTS.map((f) => readFileSync(path.join(dir, f), "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [name, eol] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
  test(`building the editor from ${name} sources gives the committed files`, () => {
    build(eol).forEach((text, i) => {
      assert.ok(!text.includes("\r"), `${OUTPUTS[i]} contains carriage returns`);
      // A Windows checkout may hold the committed file with CRLF.
      const built = text.split("\n"), committed = lf(readFileSync(path.join(ROOT, OUTPUTS[i]), "utf8")).split("\n");
      const n = built.findIndex((line, k) => line !== committed[k]);
      assert.ok(n < 0 && built.length === committed.length,
        `${OUTPUTS[i]} is out of date: run \`npm run build:editor\`. First difference, line ${n + 1}:\n`
        + `  built:     ${JSON.stringify(built[n])}\n  committed: ${JSON.stringify(committed[n])}`);
    });
  });
}
