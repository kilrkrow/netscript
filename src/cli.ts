#!/usr/bin/env node
/**
 * NetScript CLI (v0.1).
 *
 *   netscript <file.net> [--theme blueprint] [--view traffic] [--projection iso] [-o out.svg]
 *   netscript --example three-rack --theme clean -o out.svg
 *   netscript mcp                                    # start MCP server (stdio)
 *
 * Pass a `.net` file to render an authored diagram, or `--example` for a
 * bundled model. Theme precedence: --theme flag > frontmatter `theme:` > clean.
 *
 * `--view` picks WHAT is drawn (`topology` default, or `traffic` for the L4
 * flow view); `--projection` picks HOW (`flat` default, or `iso`). They are
 * independent — every combination is valid.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { parseNet } from "./parser.ts";
import { renderView, type View, type Projection } from "./views.ts";
import { threeRack, homelabLogical } from "./examples.ts";
import { THEMES } from "./themes.ts";
import type { NetModel } from "./model.ts";

const USAGE = `Usage: netscript <file.net> [options]
       netscript --example three-rack|homelab-logical [options]
       netscript mcp

Options:
  --view topology|traffic   what to draw (default: topology)
  --projection flat|iso     how to draw it (default: flat)
  --theme <name>            ${Object.keys(THEMES).join(", ")}
  -o, --out <path>          output file (default: netscript.svg)
  -h, --help                show this help`;

if (process.argv[2] === "mcp") {
  // Delegate to the MCP server entry point (dynamic import keeps the MCP SDK
  // out of the critical path for plain render invocations).
  await import("./mcp-server.ts");
} else {
  main();
}

function fail(message: string): never {
  console.error(`netscript: ${message}`);
  process.exit(1);
}

/** Why a file could not be read or written, in words. */
function fileError(err: unknown, folder: string): string {
  const { code, message } = err as NodeJS.ErrnoException;
  if (code === "ENOENT") return existsSync(folder) ? "no such file" : `folder "${folder}" does not exist`;
  if (code === "EISDIR") return "that is a folder";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  return message;
}

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        example: { type: "string" }, theme: { type: "string" },
        view: { type: "string", default: "topology" }, projection: { type: "string", default: "flat" },
        out: { type: "string", short: "o", default: "netscript.svg" }, help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    return fail(`${(err as Error).message}\n\n${USAGE}`);
  }
}

function main(): void {
  const { values, positionals } = readArgs();
  if (values.help) { console.log(USAGE); return; }
  if (positionals.length > 1) fail(`expected one .net file, got ${positionals.length}: ${positionals.join(", ")}`);
  const file = positionals[0], outFile = values.out;
  const view = values.view as View, projection = values.projection as Projection;

  let model: NetModel;
  let source: string;
  if (file !== undefined) {
    if (!file.endsWith(".net")) fail(`"${file}" is not a .net file`);
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch (err) { fail(`cannot read ${file}: ${fileError(err, dirname(file))}`); }
    try { model = parseNet(text); } catch (err) { return fail(`${file}: ${(err as Error).message}`); }
    source = file;
  } else {
    const models: Record<string, NetModel> = { "three-rack": threeRack, "homelab-logical": homelabLogical };
    const key = values.example ?? "three-rack";
    if (!Object.hasOwn(models, key)) fail(`unknown example "${key}" (have: ${Object.keys(models).join(", ")})`);
    model = models[key];
    source = `example:${key}`;
  }

  const theme = values.theme ?? model.theme ?? "clean";
  if (!Object.hasOwn(THEMES, theme)) fail(`unknown theme "${theme}" (have: ${Object.keys(THEMES).join(", ")})`);
  let svg = "";
  try { svg = renderView(model, { theme, view, projection }); } catch (err) { fail((err as Error).message); }
  try { writeFileSync(outFile, svg); } catch (err) { fail(`cannot write ${outFile}: ${fileError(err, dirname(outFile))}`); }
  const tally = view === "traffic"
    ? `${model.devices.length} nodes / ${model.flows!.length} flows`
    : `${model.devices.length} nodes / ${model.links.length} links`;
  console.error(`netscript: rendered ${source} [${theme} · ${view} · ${projection}] → ${outFile} · ${tally}`);
}
