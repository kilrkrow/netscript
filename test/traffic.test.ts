/**
 * The traffic view breaks some of the same invariants today. These run as
 * `todo` so the gaps stay visible without failing the suite; drop the flag as
 * each one is fixed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseNet } from "../src/parser.ts";
import { layoutTraffic } from "../src/traffic.ts";
import { resolveTheme } from "../src/themes.ts";
import { violations } from "./helpers/route-invariants.ts";

function check(src: string): void {
  const m = parseNet(src);
  const t = layoutTraffic(m, resolveTheme("clean"));
  // Flows to one service deliberately converge on its row, so shared ports and
  // shared final runs are not violations here.
  const found = violations(m.devices, t.flows.map((f, i) => ({ from: f.from, to: f.to, pts: t.routes[i] })));
  assert.deepEqual(found.filter((v) => !/^(shared port|lines overlap)|does not end on/.test(v)), []);
}
const example = (n: string) => readFileSync(new URL(`../examples/${n}`, import.meta.url), "utf8");
const hosts = [0, 1, 2, 3, 4, 5].map((i) => `h${i} server "h${i}"\n`).join("");

test("k8s-cluster example", () => check(example("k8s-cluster.net")));
test("prometheus-scrape example", () => check(example("prometheus-scrape.net")));
test("two flows between one pair", { todo: "second flow doubles back through its target" },
  () => check(hosts + "flow h0 -> h1 : tcp/80\nflow h0 -> h1 : tcp/443\n"));
test("chain with level-skipping flows", { todo: "routes run through their own target" },
  () => check(hosts + "flow h0 -> h1 : tcp/1\nflow h1 -> h2 : tcp/2\nflow h2 -> h3 : tcp/3\nflow h0 -> h3 : tcp/4\nflow h0 -> h2 : tcp/5\nflow h1 -> h3 : tcp/6\n"));
