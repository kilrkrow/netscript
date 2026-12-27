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
  const byId = new Map(m.devices.map((d) => [d.id, d]));
  const landsOn = t.flows.map((f) => `${f.to} ${JSON.stringify(t.resolved.get(f))}`);
  const found: string[] = [];

  const routed = t.flows.map((f, i) => {
    const pts = t.routes[i], tip = pts[pts.length - 1], r = t.resolved.get(f)!, d = byId.get(f.to)!;
    if (pts.some((p) => p.x < 0 || p.x > t.W || p.y < 0 || p.y > t.H)) found.push(`${f.from} -> ${f.to}: leaves the canvas`);
    if (r.svcId) {
      const row = t.rows.find((x) => x.device === f.to && x.svcId === r.svcId)!;
      if (Math.abs(tip.y - row.y) > 0.5) found.push(`${f.from} -> ${f.to}: misses row ${r.svcId}`);
      return { from: f.from, to: f.to, pts };
    }
    // The arrow stops at the socket chip; carry on through it to reach the card.
    if (!t.sockets.some((s) => s.device === f.to && Math.abs(s.at.x - tip.x) < 0.5 && tip.y > s.at.y)) found.push(`${f.from} -> ${f.to}: misses its socket`);
    return { from: f.from, to: f.to, pts: [...pts, { x: tip.x, y: d.y! + d.h! / 2 }] };
  });

  const shared = /^(shared port|lines overlap)/;
  found.push(...violations(m.devices, routed).filter((v) => !shared.test(v)));
  // Flows to one service converge on it by design. Any others must stay apart.
  routed.forEach((a, i) => routed.slice(i + 1).forEach((b, k) => {
    if (landsOn[i] !== landsOn[i + 1 + k]) found.push(...violations(m.devices, [a, b]).filter((v) => shared.test(v)));
  }));
  assert.deepEqual(found, []);
}

const example = (n: string) => readFileSync(new URL(`../examples/${n}`, import.meta.url), "utf8");
const hosts = [0, 1, 2, 3, 4, 5].map((i) => `h${i} server "h${i}"\n`).join("");

test("k8s-cluster example", () => check(example("k8s-cluster.net")));
test("prometheus-scrape example", () => check(example("prometheus-scrape.net")));
test("two flows between one pair", () => check(hosts + "flow h0 -> h1 : tcp/80\nflow h0 -> h1 : tcp/443\n"));
test("chain with level-skipping flows",
  () => check(hosts + "flow h0 -> h1 : tcp/1\nflow h1 -> h2 : tcp/2\nflow h2 -> h3 : tcp/3\nflow h0 -> h3 : tcp/4\nflow h0 -> h2 : tcp/5\nflow h1 -> h3 : tcp/6\n"));
test("replies down to the bottom row", () => check(hosts + "flow h0 -> h1 : tcp/1\nflow h1 -> h2 : tcp/2\nflow h2 -> h0 : tcp/3\nflow h1 -> h0 : icmp\n"));

test("random flows", () => {
  let seed = 11;
  const rnd = (n: number) => {   // mulberry32
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const failed: string[] = [];
  for (let run = 0; run < 150; run++) {
    const services = Array.from({ length: 2 + rnd(8) }, () => (rnd(3) ? 0 : 1 + rnd(5)));
    let src = services.map((n, i) => `h${i} server "h${i}"` + (n
      ? ` {\n${Array.from({ length: n }, (_, j) => `  service s${j} "s${j}" tcp/${100 + j}\n`).join("")}}\n` : "\n")).join("");
    for (let n = 1 + rnd(16); n > 0; n--) {
      const a = rnd(services.length), b = rnd(services.length);
      if (a !== b) src += services[b] && rnd(5) ? `flow h${a} -> h${b}.s${rnd(services[b])}\n` : `flow h${a} -> h${b} : tcp/${1 + rnd(5)}\n`;
    }
    try { check(src); } catch (e) { failed.push(`run ${run}: ${(e as Error).message}\n${src}`); }
  }
  assert.equal(failed.length, 0, `${failed.length} of 150 failed, first:\n${failed[0]}`);
});
