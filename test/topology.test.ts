import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { parseNet } from "../src/parser.ts";
import { layoutModel } from "../src/layout.ts";
import { buildRoutes, offsetPts } from "../src/router.ts";
import { renderModel } from "../src/render.ts";
import { renderModelIso } from "../src/iso.ts";
import { threeRack, homelabLogical } from "../src/examples.ts";
import type { NetModel } from "../src/model.ts";
import { violations } from "./helpers/route-invariants.ts";

const file = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const range = (n: number) => Array.from({ length: n }, (_, i) => i);

function check(source: string | NetModel): NetModel {
  const m = typeof source === "string" ? parseNet(source) : structuredClone(source);
  layoutModel(m);
  const routes = buildRoutes(m);
  assert.deepEqual(violations(m.devices, m.links.map((l, i) => ({ from: l.a, to: l.b, pts: routes[i] }))), []);
  for (const svg of [renderModel(m, "clean"), renderModel(m, "blueprint"), renderModelIso(m, "clean")])
    assert.doesNotMatch(svg, /NaN|undefined/);
  return m;
}

const rack = (id: string, hosts: number, tors = 1) =>
  `rack ${id} "Rack ${id}" {\n`
  + range(tors).map((t) => `${id}t${t} switch "tor-${id}${t}"\n`).join("")
  + range(hosts).map((h) => `${id}h${h} server "host-${id}${h}"\n`).join("") + "}\n"
  + range(tors).map((t) => `${id}t${t} -> c1 : 25G\n${id}t${t} -> c2 : 25G\n`
    + range(hosts).map((h) => `${id}t${t} -> ${id}h${h} : 10G\n`).join("")).join("");
const FABRIC = `wan cloud "Internet"\nfw firewall "FW"\nc1 switch "core-1"\nc2 switch "core-2"\n`
  + "fw -> wan : WAN\nfw -> c1 : 10G\nfw -> c2 : 10G\nc1 -- c2 : 100G\n";
const TWO = FABRIC + rack("A", 3) + rack("B", 3);

const CASES: Record<string, string | NetModel> = {
  "three-rack example": threeRack,
  "homelab example": homelabLogical,
  "HA firewalls and cross-rack links": file("./fixtures/ha-cross-rack.net"),
  "hosts in different racks": TWO + "Ah0 -> Bh2 : 10G\n",
  "hosts in one rack": TWO + "Ah0 -> Ah2 : 10G\n",
  "top-of-rack peer": TWO + "At0 -- Bt0 : 40G\n",
  "top-of-rack peers past another rack": TWO + rack("C", 2) + "At0 -- Ct0 : 40G\n",
  "host straight to core": TWO + "Ah1 -> c1 : 10G\n",
  "host straight to firewall and internet": TWO + "Ah1 -> fw : 1G\nBh1 -> wan : WAN\n",
  "top-of-rack straight to firewall": TWO + "At0 -> fw : 1G\n",
  "parallel links": TWO + "At0 -> Ah0 : 10G\nAt0 -> Ah0 : 10G\nc1 -- c2 : 100G\n",
  "three cores in a ring": TWO + 'c3 switch "core-3"\nc2 -- c3 : 100G\nc1 -- c3 : 100G\nAt0 -> c3 : 25G\n',
  "two internet links": TWO + 'wan2 cloud "Backup"\nfw -> wan2 : WAN\n',
  "two top-of-rack switches per rack": FABRIC + rack("A", 3, 2) + rack("B", 2, 2) + "At0 -- At1 : 40G\n",
  "switch linked to itself": TWO + "At0 -> At0 : 1G\n",
  "long labels in every row": 'f1 firewall "Perimeter firewall, primary unit"\nf2 firewall "Perimeter firewall, standby unit"\n'
    + 's1 switch "Distribution switch, first floor" tier tor\ns2 switch "Distribution switch, second floor" tier tor\nf1 -- f2 : 1G\ns1 -- s2 : 1G\n',
  "unracked switches and hosts": FABRIC + 's1 switch "s1" tier tor\ns2 switch "s2" tier tor\nh1 server "h1"\nh2 server "h2"\n'
    + "s1 -> c1 : 10G\ns2 -> c2 : 10G\ns1 -> h1 : 1G\ns2 -> h1 : 1G\ns2 -> h2 : 1G\n",
  "48 hosts on one switch": FABRIC + rack("A", 48),
  "segment members joined by a cable": 'a server "a"\nb server "b"\nc server "c"\nsegment lan "LAN" {\nmember a\nmember b\n}\na -> b : 1G\nb -> c : 1G\n',
};
for (const n of [1, 2, 5, 8, 16]) CASES[`${n} dual-homed rack(s)`] = FABRIC + range(n).map((i) => rack(`R${i}_`, 3)).join("");

for (const [name, source] of Object.entries(CASES)) test(name, () => { check(source); });

test("peer links are labelled with their own speed", () => {
  const svg = renderModel(parseNet('a switch "a"\nb switch "b"\na -- b : 40G\n'), "clean");
  assert.match(svg, />40G</);
  assert.doesNotMatch(svg, />100G</);
});

test("a route runs from the link's a end to its b end, whichever is higher", () => {
  const m = parseNet('c switch "c"\nrack A "r" {\nt switch "t"\n}\nc -> t : 10G\nt -> c : 10G\n');
  layoutModel(m);
  const [down, up] = buildRoutes(m);
  assert.ok(down[0].y < down[down.length - 1].y);
  assert.ok(up[0].y > up[up.length - 1].y);
});

test("random topologies hold every invariant", () => {
  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let run = 0; run < 150; run++) {
    const ids: string[] = [], add = (id: string, rest: string) => { ids.push(id); return `${id} ${rest}\n`; };
    let src = "";
    range(rnd(3)).forEach((i) => { src += add(`w${i}`, 'cloud "isp"'); });
    range(rnd(4)).forEach((i) => { src += add(`f${i}`, 'firewall "fw"'); });
    range(rnd(4)).forEach((i) => { src += add(`c${i}`, 'switch "core"'); });
    range(1 + rnd(4)).forEach((r) => {
      src += `rack r${r} "r" {\n`;
      range(rnd(3)).forEach((i) => { src += add(`t${r}_${i}`, 'switch "tor"'); });
      range(1 + rnd(5)).forEach((i) => { src += add(`h${r}_${i}`, 'server "host"'); });
      src += "}\n";
    });
    range(rnd(30)).forEach(() => { src += `${ids[rnd(ids.length)]} -> ${ids[rnd(ids.length)]} : 10G\n`; });
    try { check(src); } catch (e) { throw new Error(`run ${run}: ${(e as Error).message}\n${src}`); }
  }
});

test("the committed editor bundle matches the source", () => {
  const box: Record<string, any> = {};
  vm.runInNewContext(file("../editor/netscript.js"), box);
  const src = file("./fixtures/ha-cross-rack.net");
  assert.equal(box.NetScript.renderModel(box.NetScript.parseNet(src), "clean"), renderModel(parseNet(src), "clean"),
    "run `npm run build:editor`");
});

test("a LAG pair keeps its spacing round every corner", () => {
  const routes = [
    [[0, 0], [0, 40], [60, 40], [60, 90]],
    [[60, 0], [60, 40], [0, 40], [0, 90]],
    [[0, 90], [0, 40], [60, 40], [60, 90]],
    [[0, 0], [50, 0]],
  ].map((r) => r.map(([x, y]) => ({ x, y })));
  for (const pts of routes) {
    const [p, q] = [offsetPts(pts, 3), offsetPts(pts, -3)];
    for (let i = 1; i < pts.length; i++) {
      const flat = pts[i].y === pts[i - 1].y;
      for (const line of [p, q]) assert.equal(flat ? line[i].y - line[i - 1].y : line[i].x - line[i - 1].x, 0, "slanted");
      // Signed distance to the left of travel: a change of sign means the lines swapped sides.
      const dir = flat ? Math.sign(pts[i].x - pts[i - 1].x) : -Math.sign(pts[i].y - pts[i - 1].y);
      assert.equal(dir * (flat ? p[i].y - q[i].y : p[i].x - q[i].x), 6);
    }
  }
});
